import { createHash } from 'node:crypto';
import { inspect } from 'node:util';
import { Declaration, describeSlug, resetEnsureQueue, type DeclarationKind } from './ensure';
import { buildCheckBody, buildJobBody, stableStringify, type BuiltBody } from './ensure-spec';
import type { CheckSpec, EnsureResult, JobSpec } from './ensure-types';
import type { ResolvedConfig } from './internal';
import { IonhourJob } from './job';

/**
 * A Job declared with `job(slug, spec)`. Pings like any job; its target is
 * the ping token once the upsert lands, else the slug route without
 * `create=1`. `ready` resolves when the upsert settles and never rejects.
 */
export class IonhourManagedJob extends IonhourJob {
  /** @internal Construct via `IonhourClient.job`. */
  constructor(
    readonly slug: string,
    private readonly declaration: Declaration,
    config: ResolvedConfig,
  ) {
    super({ mode: 'deferred', slug, resolve: () => declaration.pingTarget() }, config);
  }

  /** Settles with the upsert outcome. Never rejects. */
  get ready(): Promise<EnsureResult> {
    return this.declaration.ready;
  }
}

/**
 * An outbound HTTP Check declared with `check(slug, spec)`. Checks are probed
 * by Ionhour, so the handle only reports the provisioning outcome.
 */
export class IonhourCheck {
  /** @internal Construct via `IonhourClient.check`. */
  constructor(
    readonly slug: string,
    private readonly declaration: Declaration,
    private readonly apiBaseUrl: string,
  ) {}

  /** Settles with the upsert outcome. Never rejects. */
  get ready(): Promise<EnsureResult> {
    return this.declaration.ready;
  }

  toJSON(): Record<string, unknown> {
    return { slug: this.slug, apiBaseUrl: this.apiBaseUrl };
  }

  [inspect.custom](): Record<string, unknown> {
    return this.toJSON();
  }
}

interface Entry<H> {
  fingerprint: string;
  handle: H;
}

/** One handle per (kind, API host, key, slug) per process. */
const jobs = new Map<string, Entry<IonhourManagedJob>>();
const checks = new Map<string, Entry<IonhourCheck>>();

/** The key is hashed so the registry never holds it as a map key. */
function registryKey(kind: DeclarationKind, slug: string, config: ResolvedConfig): string {
  const keyId = config.apiKey
    ? createHash('sha256').update(config.apiKey).digest('hex').slice(0, 16)
    : '-';
  return [kind, config.apiBaseUrl, keyId, String(slug)].join('\u0000');
}

function fingerprintOf(built: BuiltBody): string {
  return built.ok ? stableStringify(built.body) : `invalid:${built.error}`;
}

function declareOnce<H>(
  registry: Map<string, Entry<H>>,
  kind: DeclarationKind,
  slug: string,
  built: BuiltBody,
  config: ResolvedConfig,
  create: (declaration: Declaration) => H,
): H {
  const key = registryKey(kind, slug, config);
  const fingerprint = fingerprintOf(built);
  const existing = registry.get(key);
  if (existing) {
    if (existing.fingerprint !== fingerprint) {
      config.logger.warn(
        `[ionhour] ${kind} ${describeSlug(slug)} is declared more than once with different ` +
          'specs; the first declaration wins.',
      );
    }
    return existing.handle;
  }
  const handle = create(new Declaration({ kind, slug, built, config }));
  registry.set(key, { fingerprint, handle });
  return handle;
}

export function declareJob(config: ResolvedConfig, slug: string, spec: JobSpec): IonhourManagedJob {
  const built = buildJobBody(spec, config.sdkName);
  return declareOnce(jobs, 'job', slug, built, config, (d) => new IonhourManagedJob(slug, d, config));
}

export function declareCheck(config: ResolvedConfig, slug: string, spec: CheckSpec): IonhourCheck {
  const built = buildCheckBody(spec, config.sdkName);
  return declareOnce(
    checks,
    'check',
    slug,
    built,
    config,
    (d) => new IonhourCheck(slug, d, config.apiBaseUrl),
  );
}

/**
 * Test helper: forget every declaration so the next `job()` / `check()`
 * upserts again. In-flight upserts still settle on their old handles.
 */
export function resetEnsureRegistry(): void {
  jobs.clear();
  checks.clear();
  resetEnsureQueue();
}
