import { IonhourUsageError } from '@ionhour/core';
import type { IonhourClient, IonhourJob as CoreJob, IonhourLogger, JobSpec } from '@ionhour/core';
import { inferCronInterval, SCHEDULE_CRON_OPTIONS_KEY } from './cron-interval';
import type { IonhourJobDeclaration } from './types';

/**
 * Declarative `@IonhourJob` registrations. Decorators run at class definition,
 * before any DI exists, so they only record what was declared. The module
 * ensures every declaration in `onApplicationBootstrap`, once `@Cron` metadata
 * is final, and stores the resulting handle for the wrapper to use.
 */
export interface JobDeclaration {
  readonly slug: string;
  readonly spec: Readonly<IonhourJobDeclaration>;
  /** Prototype (or constructor, for static methods) that owns the method. */
  readonly host: object;
  readonly propertyKey: string | symbol;
  /** The functions the decorator saw, in lookup order for `@Cron` metadata. */
  readonly methods: ReadonlyArray<object>;
}

const declarations: JobDeclaration[] = [];

const SLUG_SHAPE = /^[a-z0-9_-]{1,64}$/;

/** A slug for log lines; an invalid one may be a key passed by mistake, so only a short prefix shows. */
export function slugLabel(slug: string): string {
  if (typeof slug === 'string' && SLUG_SHAPE.test(slug)) {
    return `"${slug}"`;
  }
  const text = typeof slug === 'string' ? slug : '';
  return `"${text.slice(0, Math.min(8, Math.floor(text.length / 2)))}…"`;
}

export function declarationLabel(slug: string): string {
  return `@IonhourJob(${slugLabel(slug)})`;
}

/** `null` = bootstrapped but pings disabled; absent = not bootstrapped yet. */
const handles = new Map<JobDeclaration, CoreJob | null>();

export function recordDeclaration(declaration: JobDeclaration): void {
  declarations.push(declaration);
}

export function getDeclaredHandle(declaration: JobDeclaration): CoreJob | null | undefined {
  return handles.get(declaration);
}

/** Forget bootstrap results; declarations (made at class definition) stay. */
export function clearDeclaredHandles(): void {
  handles.clear();
}

function readCronMetadata(declaration: JobDeclaration): unknown {
  if (typeof Reflect.getMetadata !== 'function') {
    return undefined;
  }
  const current = (declaration.host as Record<string | symbol, unknown>)[declaration.propertyKey];
  const candidates = [current, ...declaration.methods].filter(
    (fn): fn is object => typeof fn === 'function',
  );
  for (const fn of candidates) {
    const meta: unknown = Reflect.getMetadata(SCHEDULE_CRON_OPTIONS_KEY, fn);
    if (meta !== undefined) {
      return meta;
    }
  }
  return undefined;
}

type SpecResult = { ok: true; spec: JobSpec } | { ok: false; error: string };

/** The core spec: explicit `every`, else the max gap of the method's `@Cron`. */
function resolveSpec(declaration: JobDeclaration, logger: IonhourLogger, label: string): SpecResult {
  const { every, ...rest } = declaration.spec;
  if (every !== undefined) {
    return { ok: true, spec: { ...rest, every } };
  }
  const inferred = inferCronInterval(readCronMetadata(declaration));
  if (!inferred.ok) {
    return inferred;
  }
  if (inferred.irregular) {
    logger.warn(
      `[ionhour] ${label}: @Cron "${inferred.expression}" fires irregularly ` +
        `(gaps from ${inferred.minSeconds}s to ${inferred.seconds}s); "every" is set to the ` +
        `longest gap, so lateness detection is coarse. Pass "every" to override.`,
    );
  }
  return { ok: true, spec: { ...rest, every: `${inferred.seconds}s` } };
}

/** Slug fallback without `create=1`, or `null` when slug mode is unusable. */
function fallbackHandle(client: IonhourClient, slug: string): CoreJob | null {
  try {
    return client.registerJobBySlug(slug);
  } catch (error) {
    if (error instanceof IonhourUsageError) {
      return null;
    }
    throw error;
  }
}

function ensureOne(
  declaration: JobDeclaration,
  client: IonhourClient,
  logger: IonhourLogger,
): CoreJob | null {
  const label = declarationLabel(declaration.slug);
  const resolved = resolveSpec(declaration, logger, label);
  if (resolved.ok) {
    return client.job(declaration.slug, resolved.spec);
  }
  const fallback = fallbackHandle(client, declaration.slug);
  logger.error(
    `[ionhour] ${label} was not ensured: ${resolved.error}. ` +
      (fallback ? 'Pings use the slug route without create=1.' : 'Pings are skipped.'),
  );
  return fallback;
}

/**
 * Ensure every recorded declaration on `client`. Never throws: a failing
 * declaration is logged and its pings degrade, other declarations proceed.
 * Upserts are queued by the core client and run sequentially.
 */
export function ensureDeclaredJobs(client: IonhourClient, logger: IonhourLogger): void {
  for (const declaration of declarations) {
    if (handles.has(declaration)) {
      continue;
    }
    try {
      handles.set(declaration, ensureOne(declaration, client, logger));
    } catch (error) {
      handles.set(declaration, null);
      const reason = error instanceof Error ? error.message : 'unexpected error';
      logger.error(`[ionhour] ${declarationLabel(declaration.slug)} was not ensured: ${reason}.`);
    }
  }
}
