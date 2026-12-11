import {
  ENSURE_MAX_ATTEMPTS,
  ENSURE_RETRY_AFTER_CAP_MS,
  ENSURE_RETRY_WINDOW_MS,
  SLUG_PATTERN,
} from './constants';
import type { BuiltBody } from './ensure-spec';
import { putUpsert, type AttemptOutcome } from './ensure-transport';
import type { EnsureResult } from './ensure-types';
import type { PingTarget, ResolvedConfig } from './internal';
import { backoffFor } from './transport';
import { errorMessage, scrubToken } from './util';

export type DeclarationKind = 'job' | 'check';

/**
 * Process-wide upsert queue: at most one PUT in flight, so a fleet booting
 * many declarations paces itself against the per-key rate limit. Retry waits
 * happen outside the queue, so one failing slug never blocks the others.
 */
let queueTail: Promise<unknown> = Promise.resolve();

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = queueTail.then(task, task);
  queueTail = run.catch(() => undefined);
  return run;
}

/** Test isolation: forget queued work ordering. */
export function resetEnsureQueue(): void {
  queueTail = Promise.resolve();
}

/**
 * Log label for a slug. A valid slug is shown in full (not a secret); an
 * invalid one may be a key passed by mistake, so at most an 8-char,
 * half-length prefix is shown.
 */
export function describeSlug(slug: string): string {
  if (typeof slug === 'string' && SLUG_PATTERN.test(slug)) {
    return `"${slug}"`;
  }
  const text = typeof slug === 'string' ? slug : '';
  return `"${text.slice(0, Math.min(8, Math.floor(text.length / 2)))}…" (invalid slug)`;
}

function usableKey(apiKey: string | undefined): { ok: true; key: string } | { ok: false; error: string } {
  if (apiKey === undefined) {
    return { ok: false, error: 'no API key: pass apiKey or set IONHOUR_API_KEY' };
  }
  if (/[\s\x00-\x1f\x7f]/.test(apiKey)) {
    return { ok: false, error: 'apiKey must not contain whitespace or control characters' };
  }
  return { ok: true, key: apiKey };
}

export interface DeclarationInput {
  kind: DeclarationKind;
  slug: string;
  built: BuiltBody;
  config: ResolvedConfig;
}

/**
 * One declared resource: runs the upsert (with background retries) and
 * resolves the ping target for declared jobs. Never throws; `ready` never
 * rejects. Logs at most one error line, plus at most one "still pending"
 * and one "recovered" warning.
 */
export class Declaration {
  readonly ready: Promise<EnsureResult>;
  private readonly label: string;
  private readonly fallback: PingTarget | undefined;
  private readonly deadline: Promise<void>;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private token: string | undefined;
  private settled = false;
  private deadlinePassed = false;
  private warnedPending = false;

  constructor(private readonly input: DeclarationInput) {
    const { kind, slug, built, config } = input;
    this.label = `${kind} ${describeSlug(slug)}`;
    const key = usableKey(config.apiKey);
    const slugValid = typeof slug === 'string' && SLUG_PATTERN.test(slug);
    this.fallback =
      kind === 'job' && slugValid && key.ok
        ? { mode: 'slug', slug, apiKey: key.key, create: false }
        : undefined;
    this.deadline = kind === 'job' ? this.startDeadline(config.ensureTimeout) : Promise.resolve();

    if (!slugValid) {
      this.ready = this.settle(this.failure(`slug must match ${SLUG_PATTERN.source}`));
    } else if (!key.ok) {
      this.ready = this.settle(this.failure(key.error));
    } else if (!built.ok) {
      this.ready = this.settle(this.failure(built.error));
    } else {
      this.ready = this.run(key.key, JSON.stringify(built.body)).then(
        (result) => this.settle(result),
        (error: unknown) => this.settle(this.failure(scrubToken(errorMessage(error), key.key))),
      );
    }
  }

  /**
   * Where a declared job's ping goes. Waits for the upsert until it settles
   * or `ensureTimeout` passes, then uses the token, else the slug fallback
   * (never `create=1`), else nothing.
   */
  async pingTarget(): Promise<PingTarget | undefined> {
    if (!this.settled && !this.deadlinePassed) {
      await Promise.race([this.ready, this.deadline]);
    }
    if (this.token !== undefined) {
      return { mode: 'token', token: this.token };
    }
    if (!this.settled && !this.warnedPending) {
      this.warnedPending = true;
      this.input.config.logger.warn(
        `[ionhour] ${this.label} is still being provisioned after ` +
          `${this.input.config.ensureTimeout}ms; ${this.fallbackText()} until it succeeds.`,
      );
    }
    return this.fallback;
  }

  private startDeadline(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      this.timer = setTimeout(() => {
        this.deadlinePassed = true;
        resolve();
      }, ms);
      this.timer.unref?.();
    });
  }

  private async run(apiKey: string, body: string): Promise<EnsureResult> {
    const { config, kind, slug } = this.input;
    const resource = kind === 'job' ? 'jobs' : 'checks';
    const windowEnd = config.now() + ENSURE_RETRY_WINDOW_MS;
    let outcome: AttemptOutcome = { kind: 'retry', error: 'not attempted' };
    for (let attempt = 1; attempt <= ENSURE_MAX_ATTEMPTS; attempt++) {
      outcome = await enqueue(() => putUpsert(config, { resource, slug, apiKey, body }));
      if (outcome.kind === 'success') {
        this.token = outcome.pingToken;
        return { ok: true, kind, slug, result: outcome.result, status: outcome.status, id: outcome.id };
      }
      if (outcome.kind === 'fatal') {
        break;
      }
      const wait =
        outcome.retryAfterMs !== undefined
          ? Math.min(outcome.retryAfterMs, ENSURE_RETRY_AFTER_CAP_MS)
          : backoffFor(config, attempt);
      if (attempt === ENSURE_MAX_ATTEMPTS || config.now() + wait > windowEnd) {
        break;
      }
      await config.sleep(wait);
    }
    const { status, code, error } = outcome;
    return this.failure(error, status, code);
  }

  private failure(error: string, status?: number, code?: string): EnsureResult {
    const { kind, slug } = this.input;
    return {
      ok: false,
      kind,
      slug,
      error,
      ...(status !== undefined ? { status } : {}),
      ...(code !== undefined ? { code } : {}),
      fallback: this.fallback ? 'slug' : 'none',
    };
  }

  private settle(result: EnsureResult): Promise<EnsureResult> {
    this.settled = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
    }
    const { logger } = this.input.config;
    if (!result.ok) {
      const tail = this.input.kind === 'job' ? ` ${this.capitalFallbackText()}.` : '';
      logger.error(`[ionhour] ${this.label} was not provisioned: ${result.error}.${tail}`);
    } else if (this.warnedPending) {
      logger.warn(`[ionhour] ${this.label} is now provisioned; pings use its ping token.`);
    }
    return Promise.resolve(result);
  }

  private fallbackText(): string {
    return this.fallback
      ? 'pings use the slug route without create=1'
      : 'pings are skipped';
  }

  private capitalFallbackText(): string {
    const text = this.fallbackText();
    return text.charAt(0).toUpperCase() + text.slice(1);
  }
}
