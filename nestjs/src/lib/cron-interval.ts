import { cronGapStats, type NextFrom } from './cron-gap';

/**
 * Metadata key `@nestjs/schedule` writes for `@Cron`. A string literal so the
 * SDK never imports `@nestjs/schedule` at runtime; a spec pins it to the real
 * constant.
 */
export const SCHEDULE_CRON_OPTIONS_KEY = 'SCHEDULE_CRON_OPTIONS';

/** Job interval bounds accepted by the v1 API. */
export const MIN_INTERVAL_SECONDS = 10;
export const MAX_INTERVAL_SECONDS = 604_800;

/** Above this max/min gap ratio the schedule is irregular and a warning is logged. */
const IRREGULAR_RATIO = 1.5;

/** The slice of the `cron` package the SDK uses (v3 and v4 share it). */
interface CronTimeLike {
  getNextDateFrom(start: Date, timeZone?: string): { toMillis(): number };
}
export interface CronModuleLike {
  CronTime: new (source: string, timeZone?: string | null, utcOffset?: null) => CronTimeLike;
}

export type CronInference =
  | { ok: true; seconds: number; irregular: boolean; minSeconds: number; expression: string }
  | { ok: false; error: string };

/** Lazily require the optional `cron` peer dependency. */
export function loadCronPackage(): CronModuleLike | undefined {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('cron') as CronModuleLike;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

/** The cron's zone: `timeZone`, else `utcOffset` (minutes) as a fixed zone. */
function zoneOf(options: Record<string, unknown>): string | undefined {
  const timeZone = options['timeZone'];
  if (typeof timeZone === 'string' && timeZone.length > 0) {
    return timeZone;
  }
  const raw = options['utcOffset'];
  const offset = Number(raw);
  if (raw === undefined || raw === null || !Number.isFinite(offset)) {
    return undefined;
  }
  const sign = offset < 0 ? '-' : '+';
  const abs = Math.abs(offset);
  return `UTC${sign}${Math.floor(abs / 60)}:${String(abs % 60).padStart(2, '0')}`;
}

/**
 * Infer `every` (seconds) from `@Cron` metadata: the MAX gap between
 * consecutive fires over 14 days in the cron's time zone, so the job never
 * false-alarms. Never throws.
 */
export function inferCronInterval(
  cronOptions: unknown,
  nowMs: number = Date.now(),
  loadCron: () => CronModuleLike | undefined = loadCronPackage,
): CronInference {
  if (!isRecord(cronOptions)) {
    return { ok: false, error: 'no "every" was given and no @Cron schedule was found to infer it from' };
  }
  const expression = cronOptions['cronTime'];
  if (typeof expression !== 'string') {
    return { ok: false, error: '@Cron with a Date or DateTime is a one-shot; pass "every" explicitly' };
  }
  const cron = loadCron();
  if (!cron) {
    return {
      ok: false,
      error: 'the optional "cron" package is not installed, so "every" cannot be inferred; pass "every"',
    };
  }
  const zone = zoneOf(cronOptions);
  let stats: { maxMs: number; minMs: number };
  try {
    const time = new cron.CronTime(expression, zone ?? null);
    const nextFrom: NextFrom = (ms) => time.getNextDateFrom(new Date(ms), zone).toMillis();
    stats = cronGapStats(nextFrom, nowMs);
  } catch {
    return { ok: false, error: `@Cron expression "${expression}" could not be evaluated` };
  }
  const maxSeconds = Math.round(stats.maxMs / 1000);
  const minSeconds = Math.round(stats.minMs / 1000);
  if (maxSeconds > MAX_INTERVAL_SECONDS) {
    return {
      ok: false,
      error:
        `@Cron "${expression}" can go ${maxSeconds}s between runs, above the ` +
        `${MAX_INTERVAL_SECONDS}s (7 day) maximum`,
    };
  }
  return {
    ok: true,
    seconds: Math.max(MIN_INTERVAL_SECONDS, maxSeconds),
    irregular: minSeconds > 0 && maxSeconds / minSeconds > IRREGULAR_RATIO,
    minSeconds,
    expression,
  };
}
