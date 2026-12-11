import { parseDuration } from './duration';
import type { CheckSpec, JobSpec, SdkName } from './ensure-types';

/**
 * Pure validation and body building for `PUT /v1/{jobs,checks}/slug:{slug}`.
 * Nothing here throws: an invalid spec yields `{ ok: false, error }` and the
 * declaration degrades. Error text names the field and the allowed range but
 * never echoes the rejected value.
 */
export type BuiltBody =
  | { ok: true; body: Readonly<Record<string, unknown>> }
  | { ok: false; error: string };

type Fields = ReadonlyArray<readonly [string, unknown]>;
type FieldResult = { ok: true; fields: Fields } | { ok: false; error: string };

const SEVERITIES: ReadonlySet<unknown> = new Set(['P1', 'P2', 'P3', 'P4']);
const HTTP_METHODS: ReadonlySet<unknown> = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH']);
const MAX_NAME_LENGTH = 255;

interface Range {
  min: number;
  max: number;
}

const JOB_LIMITS = { every: { min: 10, max: 604_800 }, grace: { min: 5, max: 86_400 } };
const CHECK_LIMITS = { every: { min: 10, max: 3_600 }, grace: { min: 5, max: 60 } };

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

function durationField(
  field: string,
  wire: string,
  value: unknown,
  range: Range,
): FieldResult {
  if (value === undefined) {
    return { ok: true, fields: [] };
  }
  const seconds = parseDuration(value as string);
  if (seconds === null) {
    return fail(`${field} must be a duration like "30s", "5m", "2h" or "1d"`);
  }
  if (seconds < range.min || seconds > range.max) {
    return fail(`${field} must be between ${range.min}s and ${range.max}s`);
  }
  return { ok: true, fields: [[wire, seconds]] };
}

/** Validates the fields jobs and checks share and maps them to wire names. */
function commonFields(spec: JobSpec | CheckSpec, limits: { grace: Range }): FieldResult {
  const grace = durationField('grace', 'graceSeconds', spec.grace, limits.grace);
  if (!grace.ok) {
    return grace;
  }
  if (spec.severity !== undefined && !SEVERITIES.has(spec.severity)) {
    return fail('severity must be one of P1, P2, P3, P4');
  }
  if (spec.lateSeverity !== undefined && !SEVERITIES.has(spec.lateSeverity)) {
    return fail('lateSeverity must be one of P1, P2, P3, P4');
  }
  if (
    spec.name !== undefined &&
    (typeof spec.name !== 'string' || spec.name.length < 1 || spec.name.length > MAX_NAME_LENGTH)
  ) {
    return fail(`name must be a string of 1-${MAX_NAME_LENGTH} characters`);
  }
  if (
    spec.projectId !== undefined &&
    !(Number.isSafeInteger(spec.projectId) && spec.projectId > 0)
  ) {
    return fail('projectId must be a positive integer');
  }
  if (spec.muteNotifications !== undefined && typeof spec.muteNotifications !== 'boolean') {
    return fail('muteNotifications must be a boolean');
  }
  const optional: Fields = [
    ['downSeverity', spec.severity],
    ['lateSeverity', spec.lateSeverity],
    ['name', spec.name],
    ['projectId', spec.projectId],
    ['muteNotifications', spec.muteNotifications],
  ];
  return { ok: true, fields: [...grace.fields, ...optional.filter(([, v]) => v !== undefined)] };
}

function isSpecObject(spec: unknown): spec is Record<string, unknown> {
  return spec !== null && typeof spec === 'object' && !Array.isArray(spec);
}

/** Body for `PUT /v1/jobs/slug:{slug}`: the full declared state plus `client`. */
export function buildJobBody(spec: JobSpec, client: SdkName): BuiltBody {
  if (!isSpecObject(spec)) {
    return fail('job spec must be an object with at least { every }');
  }
  if (spec.every === undefined) {
    return fail('every is required (e.g. "5m")');
  }
  const every = durationField('every', 'intervalSeconds', spec.every, JOB_LIMITS.every);
  if (!every.ok) {
    return every;
  }
  const common = commonFields(spec, JOB_LIMITS);
  if (!common.ok) {
    return common;
  }
  return {
    ok: true,
    body: Object.fromEntries([...every.fields, ...common.fields, ['client', client]]),
  };
}

type ConfigKind = 'int' | 'bool' | 'string';

const CHECK_CONFIG_KEYS: ReadonlyArray<readonly [keyof CheckSpec, ConfigKind]> = [
  ['timeoutMs', 'int'],
  ['expectedStatusMin', 'int'],
  ['expectedStatusMax', 'int'],
  ['followRedirects', 'bool'],
  ['maxRedirects', 'int'],
  ['blockHttpDowngrade', 'bool'],
  ['failAfterConsecutive', 'int'],
  ['resolveAfterConsecutiveSuccess', 'int'],
  ['latencyWarnMs', 'int'],
  ['sslExpiryWarnDays', 'int'],
  ['bodyContains', 'string'],
  ['bodyNotContains', 'string'],
];

const KIND_LABEL: Readonly<Record<ConfigKind, string>> = {
  int: 'an integer',
  bool: 'a boolean',
  string: 'a string',
};

function matchesKind(value: unknown, kind: ConfigKind): boolean {
  if (kind === 'int') {
    return Number.isSafeInteger(value);
  }
  return kind === 'bool' ? typeof value === 'boolean' : typeof value === 'string';
}

function isHttpUrl(value: unknown): boolean {
  if (typeof value !== 'string') {
    return false;
  }
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function isStringMap(value: unknown): value is Record<string, string> {
  return isSpecObject(value) && Object.values(value).every((v) => typeof v === 'string');
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

/** The nested `config` object. Copies every collection; never shares caller objects. */
type ConfigResult = { ok: true; config: Record<string, unknown> } | { ok: false; error: string };

function checkConfig(spec: CheckSpec): ConfigResult {
  if (!isHttpUrl(spec.url)) {
    return fail('url must be an absolute http(s) URL');
  }
  if (spec.method !== undefined && !HTTP_METHODS.has(spec.method)) {
    return fail('method must be one of GET, HEAD, POST, PUT, PATCH');
  }
  if (spec.customHeaders !== undefined && !isStringMap(spec.customHeaders)) {
    return fail('customHeaders must be an object of string values');
  }
  if (spec.regions !== undefined && !isStringList(spec.regions)) {
    return fail('regions must be an array of region ids');
  }
  const invalid = CHECK_CONFIG_KEYS.find(
    ([key, kind]) => spec[key] !== undefined && !matchesKind(spec[key], kind),
  );
  if (invalid) {
    const [key, kind] = invalid;
    return fail(`${key} must be ${KIND_LABEL[kind]}`);
  }
  const entries: Fields = [
    ['url', spec.url],
    ['method', spec.method],
    ['customHeaders', spec.customHeaders && { ...spec.customHeaders }],
    ['regions', spec.regions && [...spec.regions]],
    ...CHECK_CONFIG_KEYS.map(([key]) => [key, spec[key]] as const),
  ];
  return { ok: true, config: Object.fromEntries(entries.filter(([, v]) => v !== undefined)) };
}

/** Body for `PUT /v1/checks/slug:{slug}`: the full declared state plus `client`. */
export function buildCheckBody(spec: CheckSpec, client: SdkName): BuiltBody {
  if (!isSpecObject(spec)) {
    return fail('check spec must be an object with at least { url }');
  }
  const every = durationField('every', 'intervalSeconds', spec.every, CHECK_LIMITS.every);
  if (!every.ok) {
    return every;
  }
  const common = commonFields(spec, CHECK_LIMITS);
  if (!common.ok) {
    return common;
  }
  const config = checkConfig(spec);
  if (!config.ok) {
    return config;
  }
  return {
    ok: true,
    body: Object.fromEntries([
      ...every.fields,
      ...common.fields,
      ['client', client],
      ['config', config.config],
    ]),
  };
}

/** JSON with sorted object keys, so two equal specs compare equal. */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    const record = value as Record<string, unknown>;
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(record[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
