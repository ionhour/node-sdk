import { buildCheckBody, buildJobBody, stableStringify } from './ensure-spec';
import type { CheckSpec, JobSpec } from './ensure-types';

describe('buildJobBody', () => {
  it('maps durations to seconds, severity to downSeverity, and adds client', () => {
    const built = buildJobBody(
      {
        every: '1d',
        grace: '30m',
        severity: 'P2',
        lateSeverity: 'P4',
        name: 'Nightly backup',
        projectId: 12,
        muteNotifications: true,
      },
      'nestjs',
    );
    expect(built).toEqual({
      ok: true,
      body: {
        intervalSeconds: 86400,
        graceSeconds: 1800,
        downSeverity: 'P2',
        lateSeverity: 'P4',
        name: 'Nightly backup',
        projectId: 12,
        muteNotifications: true,
        client: 'nestjs',
      },
    });
  });

  it('omits undeclared optional fields so the server resets or keeps them', () => {
    expect(buildJobBody({ every: '5m' }, 'node')).toEqual({
      ok: true,
      body: { intervalSeconds: 300, client: 'node' },
    });
  });

  it('never forwards keys outside the allowlist (untyped callers)', () => {
    const spec = { every: '5m', slug: 'x', create: true } as unknown as JobSpec;
    const built = buildJobBody(spec, 'node');
    expect(built.ok && Object.keys(built.body).sort()).toEqual(['client', 'intervalSeconds']);
  });

  it('does not mutate the caller spec', () => {
    const spec = Object.freeze({ every: '1h', grace: '5m' }) as JobSpec;
    expect(() => buildJobBody(spec, 'node')).not.toThrow();
    expect(spec).toEqual({ every: '1h', grace: '5m' });
  });

  it.each<[string, unknown]>([
    ['every is required', {}],
    ['every', { every: '1.5h' }],
    ['every', { every: '5s' }],
    ['every', { every: '8d' }],
    ['grace', { every: '1h', grace: '2s' }],
    ['grace', { every: '1h', grace: '2d' }],
    ['severity', { every: '1h', severity: 'P9' }],
    ['lateSeverity', { every: '1h', lateSeverity: 'high' }],
    ['name', { every: '1h', name: '' }],
    ['projectId', { every: '1h', projectId: 1.5 }],
    ['muteNotifications', { every: '1h', muteNotifications: 'yes' }],
  ])('rejects an invalid spec naming %s', (field, spec) => {
    const built = buildJobBody(spec as JobSpec, 'node');
    expect(built.ok).toBe(false);
    expect(!built.ok && built.error).toContain(field);
  });

  it('rejects a missing spec without throwing', () => {
    const built = buildJobBody(undefined as unknown as JobSpec, 'node');
    expect(built.ok).toBe(false);
  });
});

describe('buildCheckBody', () => {
  it('nests url and config keys under config and maps the top level', () => {
    const spec: CheckSpec = {
      url: 'https://app.example.com/health',
      every: '1m',
      grace: '10s',
      severity: 'P2',
      method: 'HEAD',
      customHeaders: { 'X-Probe': '1' },
      regions: ['eu-central-1'],
      timeoutMs: 5000,
      followRedirects: false,
      bodyContains: 'ok',
    };
    expect(buildCheckBody(spec, 'node')).toEqual({
      ok: true,
      body: {
        intervalSeconds: 60,
        graceSeconds: 10,
        downSeverity: 'P2',
        client: 'node',
        config: {
          url: 'https://app.example.com/health',
          method: 'HEAD',
          customHeaders: { 'X-Probe': '1' },
          timeoutMs: 5000,
          regions: ['eu-central-1'],
          followRedirects: false,
          bodyContains: 'ok',
        },
      },
    });
  });

  it('copies headers and regions instead of sharing caller objects', () => {
    const headers = { a: '1' };
    const regions = ['eu-central-1'];
    const built = buildCheckBody({ url: 'https://x.test', customHeaders: headers, regions }, 'node');
    if (!built.ok) throw new Error('expected ok');
    const config = built.body['config'] as Record<string, unknown>;
    expect(config['customHeaders']).not.toBe(headers);
    expect(config['regions']).not.toBe(regions);
  });

  it.each<[string, unknown]>([
    ['url', {}],
    ['url', { url: 'ftp://x.test' }],
    ['url', { url: 'not a url' }],
    ['every', { url: 'https://x.test', every: '2h' }],
    ['grace', { url: 'https://x.test', grace: '2m' }],
    ['timeoutMs', { url: 'https://x.test', timeoutMs: '5s' }],
    ['regions', { url: 'https://x.test', regions: 'eu-central-1' }],
    ['customHeaders', { url: 'https://x.test', customHeaders: { a: 1 } }],
    ['method', { url: 'https://x.test', method: 'DELETE' }],
    ['followRedirects', { url: 'https://x.test', followRedirects: 1 }],
    ['bodyContains', { url: 'https://x.test', bodyContains: 3 }],
  ])('rejects an invalid spec naming %s', (field, spec) => {
    const built = buildCheckBody(spec as CheckSpec, 'node');
    expect(built.ok).toBe(false);
    expect(!built.ok && built.error).toContain(field);
  });
});

describe('stableStringify', () => {
  it('is insensitive to key order', () => {
    expect(stableStringify({ a: 1, b: { d: 1, c: [2, 1] } })).toBe(
      stableStringify({ b: { c: [2, 1], d: 1 }, a: 1 }),
    );
  });
});
