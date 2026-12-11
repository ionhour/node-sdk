import type { IonhourLogger, SdkName } from './ensure-types';
import type { FetchLike, PingErrorContext } from './types';

/**
 * Fully-resolved configuration shared by a client and every job it registers.
 * All defaults and env fallbacks are applied by the time this exists.
 */
export interface ResolvedConfig {
  baseUrl: string;
  /** API host for slug-mode pings. */
  apiBaseUrl: string;
  /** Trimmed slug-mode key, or `undefined` when absent/blank. Never logged. */
  apiKey?: string;
  timeout: number;
  retries: number;
  userAgent: string;
  onError?: (error: Error, context: PingErrorContext) => void;
  fetchImpl: FetchLike;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  backoff: readonly number[];
  randomUUID: () => string;
  logger: IonhourLogger;
  ensureTimeout: number;
  sdkName: SdkName;
}

/**
 * What a ping is sent to. Token jobs hit the signal host with no credential; slug
 * jobs hit the API host with `Authorization: Bearer <apiKey>`.
 */
export type PingTarget =
  | { readonly mode: 'token'; readonly token: string }
  | {
      readonly mode: 'slug';
      readonly slug: string;
      readonly apiKey: string;
      readonly create: boolean;
    };

/**
 * What a job pings: a fixed ping target, or a declared job whose target is
 * resolved at dispatch time (the upsert token once it lands, else the slug
 * fallback without `create=1`, else nothing).
 */
export type JobTarget =
  | PingTarget
  | {
      readonly mode: 'deferred';
      readonly slug: string;
      readonly resolve: () => Promise<PingTarget | undefined>;
    };
