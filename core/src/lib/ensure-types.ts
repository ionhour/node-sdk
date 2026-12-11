/**
 * Public types for the declarative "ensure" surface: `job(slug, spec)` and
 * `check(slug, spec)`. Wire shapes follow
 * `specs/036-sdk-resource-upsert/contracts/v1-upsert.md`.
 */

/** A duration string matching `^\d+(s|m|h|d)$`, e.g. `30s`, `5m`, `2h`, `1d`. */
export type Duration = string;

/** Incident severity. `severity` maps to the server's `downSeverity`. */
export type Severity = 'P1' | 'P2' | 'P3' | 'P4';

/** Which SDK declared a resource. Sent as `client`, stored as `managedByClient`. */
export type SdkName = 'node' | 'nestjs' | 'express';

/** Minimal logger for declaration problems. Defaults to `console`. */
export interface IonhourLogger {
  warn(message: string): void;
  error(message: string): void;
}

/** Fields shared by job and check declarations. */
interface MonitorSpecBase {
  /** Grace period before the monitor goes LATE. Omitted resets to the server default. */
  grace?: Duration;
  /** Severity of the DOWN incident (`downSeverity`). Omitted resets to P1. */
  severity?: Severity;
  /** Severity of the LATE incident. Omitted resets to P3. */
  lateSeverity?: Severity;
  /** Display name. Declared-only: omitted leaves an existing name untouched. */
  name?: string;
  /** Project id. Declared-only: omitted leaves an existing project untouched. */
  projectId?: number;
  /** Mute notifications. Omitted resets to `false`. */
  muteNotifications?: boolean;
}

/** Declared state of an inbound heartbeat Job. */
export interface JobSpec extends MonitorSpecBase {
  /** Expected ping interval, 10s to 7d. */
  every: Duration;
}

/** HTTP methods an outbound check may use. */
export type CheckHttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH';

/**
 * Declared state of an outbound HTTP Check. Config keys use the v1 wire
 * names; every config key omitted resets to its server default.
 */
export interface CheckSpec extends MonitorSpecBase {
  /** Probed URL. Immutable once the check exists (a change is a 422). */
  url: string;
  /** Probe interval, 10s to 1h. Omitted resets to 300s. */
  every?: Duration;
  method?: CheckHttpMethod;
  customHeaders?: Record<string, string>;
  timeoutMs?: number;
  expectedStatusMin?: number;
  expectedStatusMax?: number;
  regions?: string[];
  followRedirects?: boolean;
  maxRedirects?: number;
  blockHttpDowngrade?: boolean;
  failAfterConsecutive?: number;
  resolveAfterConsecutiveSuccess?: number;
  latencyWarnMs?: number;
  sslExpiryWarnDays?: number;
  bodyContains?: string;
  bodyNotContains?: string;
}

/** Server verdict carried by the `Ionhour-Upsert-Result` header. */
export type UpsertResult = 'created' | 'updated' | 'unchanged';

/** What a declared ping falls back to when the ensure failed. */
export type EnsureFallback = 'slug' | 'none';

/**
 * Outcome of a declaration. `handle.ready` resolves to this and never rejects.
 * It never carries the API key or the ping token.
 */
export type EnsureResult =
  | {
      ok: true;
      kind: 'job' | 'check';
      slug: string;
      result: UpsertResult;
      status: number;
      id?: number;
    }
  | {
      ok: false;
      kind: 'job' | 'check';
      slug: string;
      /** Redacted, human-readable reason, e.g. `HTTP 403 FEATURE_DISABLED`. */
      error: string;
      status?: number;
      code?: string;
      /** `slug`: pings use the slug route without `create=1`. `none`: pings are skipped. */
      fallback: EnsureFallback;
    };
