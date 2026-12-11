import {
  ERROR_CODE_PATTERN,
  MAX_UPSERT_RESPONSE_BYTES,
  UPSERT_RESULT_HEADER,
} from './constants';
import type { UpsertResult } from './ensure-types';
import type { ResolvedConfig } from './internal';
import { readCappedText } from './transport';
import { errorMessage, isRetryableStatus, scrubToken } from './util';

/** One upsert attempt, classified for the retry loop. Never carries the key. */
export type AttemptOutcome =
  | {
      kind: 'success';
      status: number;
      result: UpsertResult;
      id?: number;
      /** Job ping token. Kept in memory only; never logged or returned to callers. */
      pingToken?: string;
    }
  | { kind: 'retry'; status?: number; code?: string; error: string; retryAfterMs?: number }
  | { kind: 'fatal'; status?: number; code?: string; error: string };

export interface UpsertRequest {
  resource: 'jobs' | 'checks';
  slug: string;
  apiKey: string;
  body: string;
}

const UPSERT_RESULTS: ReadonlySet<string> = new Set(['created', 'updated', 'unchanged']);
const TOKEN_SHAPE = /^\S{1,512}$/;

/**
 * `Retry-After` as delta-seconds or an HTTP-date, in milliseconds from `nowMs`.
 * `undefined` when absent or unparseable.
 */
export function parseRetryAfter(value: string | null, nowMs: number = Date.now()): number | undefined {
  if (value === null) {
    return undefined;
  }
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  // HTTP-dates (IMF-fixdate and the obsolete forms) start with a day name.
  const at = /^[A-Za-z]{3}/.test(trimmed) ? Date.parse(trimmed) : Number.NaN;
  return Number.isNaN(at) ? undefined : Math.max(0, at - nowMs);
}

async function readJsonObject(response: Response): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readCappedText(response, MAX_UPSERT_RESPONSE_BYTES));
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function wellFormedCode(value: unknown): string | undefined {
  return typeof value === 'string' && ERROR_CODE_PATTERN.test(value) ? value : undefined;
}

function upsertResultOf(response: Response): UpsertResult {
  const header = response.headers.get(UPSERT_RESULT_HEADER)?.trim().toLowerCase();
  if (header !== undefined && UPSERT_RESULTS.has(header)) {
    return header as UpsertResult;
  }
  return response.status === 201 ? 'created' : 'updated';
}

async function successOutcome(req: UpsertRequest, response: Response): Promise<AttemptOutcome> {
  const status = response.status;
  const body = await readJsonObject(response);
  if (!body) {
    return { kind: 'fatal', status, code: 'INVALID_RESPONSE', error: `HTTP ${status} INVALID_RESPONSE` };
  }
  const id = Number.isSafeInteger(body['id']) ? (body['id'] as number) : undefined;
  const result = upsertResultOf(response);
  if (req.resource === 'checks') {
    return { kind: 'success', status, result, id };
  }
  const token = body['pingToken'];
  if (typeof token !== 'string' || !TOKEN_SHAPE.test(token)) {
    // Contract: a null token is a failed upsert; pings must not guess.
    return { kind: 'fatal', status, error: `HTTP ${status} response carried no ping token` };
  }
  return { kind: 'success', status, result, id, pingToken: token };
}

async function failureOutcome(response: Response, nowMs: number): Promise<AttemptOutcome> {
  const status = response.status;
  const code = wellFormedCode((await readJsonObject(response))?.['code']);
  const error = code ? `HTTP ${status} ${code}` : `HTTP ${status}`;
  if (isRetryableStatus(status)) {
    const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'), nowMs);
    return { kind: 'retry', status, code, error, retryAfterMs };
  }
  return { kind: 'fatal', status, code, error };
}

/**
 * A single `PUT {apiBaseUrl}/v1/{jobs,checks}/slug:{slug}` with the Bearer
 * key. Never throws. The per-attempt timeout covers reading the body. Error
 * text is scrubbed of the API key.
 */
export async function putUpsert(config: ResolvedConfig, req: UpsertRequest): Promise<AttemptOutcome> {
  const url = `${config.apiBaseUrl}/v1/${req.resource}/slug:${encodeURIComponent(req.slug)}`;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, config.timeout);
  try {
    const response = await config.fetchImpl(url, {
      method: 'PUT',
      headers: {
        'user-agent': config.userAgent,
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${req.apiKey}`,
      },
      body: req.body,
      signal: controller.signal,
    });
    const outcome = response.ok
      ? await successOutcome(req, response)
      : await failureOutcome(response, Date.now());
    // A body read cut short by the timeout is a transport failure, not a bad body.
    return timedOut ? { kind: 'retry', error: `timed out after ${config.timeout}ms` } : outcome;
  } catch (error) {
    const reason = timedOut
      ? `timed out after ${config.timeout}ms`
      : scrubToken(errorMessage(error), req.apiKey);
    return { kind: 'retry', error: reason };
  } finally {
    clearTimeout(timer);
  }
}
