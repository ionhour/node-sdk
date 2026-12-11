import { IonhourUsageError, validateSlug } from '@ionhour/core';
import type { IonhourClient, IonhourJob as CoreJob, PingOptions } from '@ionhour/core';
import { getDeclaredHandle, recordDeclaration, slugLabel, type JobDeclaration } from './declarations';
import { defaultLogger } from './logger';
import { copyMethodMetadata } from './metadata';
import { getActiveIonhourClient, warnModuleNotInitializedOnce } from './registry';
import type {
  IonhourDeclaredJobTarget,
  IonhourJobDeclaration,
  IonhourJobOptions,
  IonhourSlugJobTarget,
} from './types';

type AnyMethod = (this: unknown, ...args: unknown[]) => unknown;

/** A job token, a slug-mode target, or a declarative object form. */
type JobRef = string | IonhourSlugJobTarget | IonhourDeclaredJobTarget;

const DECLARATIVE_KEYS = [
  'every',
  'grace',
  'severity',
  'lateSeverity',
  'name',
  'projectId',
  'muteNotifications',
] as const satisfies ReadonlyArray<keyof IonhourJobDeclaration>;

/** Max chars of a token shown in a log line: <= 8 and <= half the token. */
function redactToken(token: string): string {
  return `${token.slice(0, Math.min(8, Math.floor(token.length / 2)))}…`;
}

/** Log label for a legacy job: the slug in full (not a secret), a token prefix only. */
function describeJob(job: string | IonhourSlugJobTarget): string {
  return typeof job === 'string' ? `"${redactToken(job)}"` : `{ slug: "${job.slug}" }`;
}

function pickDeclaration(source: object | undefined): IonhourJobDeclaration {
  const record = (source ?? {}) as Record<string, unknown>;
  return Object.fromEntries(
    DECLARATIVE_KEYS.filter((key) => record[key] !== undefined).map((key) => [key, record[key]]),
  ) as IonhourJobDeclaration;
}

/**
 * The declarative spec when `job` or `options` carries a declarative key,
 * else `undefined` (legacy form). Object-form keys win over options keys.
 */
function declarativeSpec(job: JobRef, options: IonhourJobOptions): IonhourJobDeclaration | undefined {
  const merged = {
    ...pickDeclaration(options),
    ...pickDeclaration(typeof job === 'string' ? undefined : job),
  };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function registerOn(client: IonhourClient, job: string | IonhourSlugJobTarget): CoreJob {
  return typeof job === 'string'
    ? client.registerJob(job)
    : client.registerJobBySlug(job.slug, { create: job.create });
}

/**
 * Register a slug job, or return `undefined` when the module config makes slug
 * mode unusable (e.g. no `apiKey`). Monitoring must never stop the decorated
 * method from running, so that case is a one-time warning. Core usage-error
 * messages never contain the API key.
 */
function tryRegisterSlug(
  client: IonhourClient,
  target: IonhourSlugJobTarget,
  warnOnce: (message: string) => void,
): CoreJob | undefined {
  try {
    return registerOn(client, target);
  } catch (error) {
    if (!(error instanceof IonhourUsageError)) {
      throw error;
    }
    warnOnce(`[ionhour] @IonhourJob(${describeJob(target)}) pings disabled: ${error.message}`);
    return undefined;
  }
}

/** Resolves the core job for one call, or `undefined` to run without pings. */
type JobResolver = () => CoreJob | undefined;

function legacyResolver(job: string | IonhourSlugJobTarget, options: IonhourJobOptions): JobResolver {
  const logger = options.logger ?? defaultLogger;
  if (typeof job !== 'string') {
    validateSlug(job.slug);
  }
  let slugWarned = false;
  const warnSlugOnce = (message: string): void => {
    if (!slugWarned) {
      slugWarned = true;
      logger.warn(message);
    }
  };
  return () => {
    const client = getActiveIonhourClient();
    if (!client) {
      warnModuleNotInitializedOnce(logger, describeJob(job));
      return undefined;
    }
    return typeof job === 'string' ? registerOn(client, job) : tryRegisterSlug(client, job, warnSlugOnce);
  };
}

function declarativeResolver(
  declaration: () => JobDeclaration,
  options: IonhourJobOptions,
): JobResolver {
  const logger = options.logger ?? defaultLogger;
  return () => {
    const handle = getDeclaredHandle(declaration());
    if (handle === undefined) {
      warnModuleNotInitializedOnce(logger, slugLabel(declaration().slug));
      return undefined;
    }
    return handle ?? undefined;
  };
}

/**
 * Method decorator that wraps the method with `IonhourJob.run()` semantics:
 * a success ping (with duration) on completion, a fail ping (with the error)
 * on throw, and the original error rethrown. Composes with `@nestjs/schedule`'s
 * `@Cron` in either order: all `Reflect` metadata on the original method is
 * copied to the wrapper, so `@Cron` below `@IonhourJob` keeps its schedule.
 *
 * Forms:
 * - `@IonhourJob('token')`: legacy token job.
 * - `@IonhourJob({ slug, create? })`: legacy slug mode. An invalid slug throws
 *   `IonhourUsageError` at class definition.
 * - Declarative: `@IonhourJob('slug', { every?, grace?, severity?, ... })` or
 *   `@IonhourJob({ slug, grace, ... })`. Selected when any declarative key is
 *   present. The job is upserted in `IonhourModule.onApplicationBootstrap`;
 *   `every` is inferred from `@Cron` when omitted. Never throws: problems are
 *   logged and pings degrade to the slug route without `create=1`.
 *
 * If `IonhourModule` was never initialized the method still runs, pings no-op,
 * and a one-time warning is logged.
 *
 * IMPORTANT: the wrapped method is ALWAYS invoked asynchronously and returns
 * `Promise<T>`. Declare decorated methods `async` and `await` their result.
 */
export function IonhourJob(job: JobRef, options: IonhourJobOptions = {}) {
  const spec = declarativeSpec(job, options);
  // Explicit allowlist: only ping options reach run(); decorator-only keys
  // (logger, declarative keys) and anything an untyped caller adds never do.
  const pingOptions: PingOptions = {
    rid: options.rid,
    durationMs: options.durationMs,
    payload: options.payload,
    host: options.host,
    env: options.env,
    exitCode: options.exitCode,
  };
  let declaration: JobDeclaration | undefined;
  const resolve: JobResolver = spec
    ? declarativeResolver(() => declaration as JobDeclaration, options)
    : legacyResolver(job as string | IonhourSlugJobTarget, options);

  return function decorate(
    target: object,
    propertyKey: string | symbol,
    descriptor: PropertyDescriptor,
  ): void {
    const original = descriptor.value as AnyMethod;
    if (typeof original !== 'function') {
      return;
    }

    const wrapper = async function ionhourWrapped(this: unknown, ...args: unknown[]): Promise<unknown> {
      const coreJob = resolve();
      if (!coreJob) {
        return original.apply(this, args);
      }
      return coreJob.run(() => original.apply(this, args), pingOptions);
    };
    copyMethodMetadata(original, wrapper);
    descriptor.value = wrapper;

    if (spec) {
      declaration = {
        slug: typeof job === 'string' ? job : job.slug,
        spec,
        host: target,
        propertyKey,
        methods: [wrapper, original],
      };
      recordDeclaration(declaration);
    }
  };
}
