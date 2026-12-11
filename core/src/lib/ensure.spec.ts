import { configure, check, job, resetDefaultClient } from './default-client';
import { resetEnsureRegistry } from './managed';
import {
  API_KEY,
  captureLogger,
  clientFor,
  created,
  jobBody,
  pings,
  puts,
  startHosts,
  type Hosts,
} from './__testutils__/ensure-harness';

describe('job(slug, spec): ensure', () => {
  let hosts: Hosts | undefined;
  const originalKey = process.env['IONHOUR_API_KEY'];

  beforeEach(() => {
    resetEnsureRegistry();
    delete process.env['IONHOUR_API_KEY'];
  });

  afterEach(async () => {
    await hosts?.close();
    hosts = undefined;
    resetDefaultClient();
    if (originalKey === undefined) {
      delete process.env['IONHOUR_API_KEY'];
    } else {
      process.env['IONHOUR_API_KEY'] = originalKey;
    }
  });

  it('sends one PUT with the full declared state, Bearer key and client', async () => {
    hosts = await startHosts(() => created);
    const { logger, lines } = captureLogger();
    const handle = clientFor(hosts, { logger }).job('nightly', { every: '1d', grace: '30m', severity: 'P2' });

    await expect(handle.ready).resolves.toEqual({
      ok: true,
      kind: 'job',
      slug: 'nightly',
      result: 'created',
      status: 201,
      id: 456,
    });
    const [put] = puts(hosts.api);
    expect(puts(hosts.api)).toHaveLength(1);
    expect(put.path).toBe('/api/v1/jobs/slug:nightly');
    expect(put.headers['authorization']).toBe(`Bearer ${API_KEY}`);
    expect(put.headers['content-type']).toBe('application/json');
    expect(JSON.parse(put.body)).toEqual({
      intervalSeconds: 86400,
      graceSeconds: 1800,
      downSeverity: 'P2',
      client: 'node',
    });
    expect(lines).toEqual([]);
  });

  it('pings via the ping token on the signal host once the upsert landed', async () => {
    hosts = await startHosts(() => created);
    const handle = clientFor(hosts).job('nightly', { every: '1h' });
    await handle.ready;

    const result = await handle.success({ rid: 'r1' });

    expect(result).toEqual({ ok: true, status: 200 });
    expect(pings(hosts.api)).toHaveLength(0);
    const [ping] = pings(hosts.signal);
    expect(ping.path).toBe('/api/signals/ping/pt_9f8e7d6c5b4a39281706');
    expect(ping.query.get('rid')).toBe('r1');
    expect(ping.headers['authorization']).toBeUndefined();
  });

  it('makes an early ping wait for the in-flight upsert', async () => {
    hosts = await startHosts(() => ({ ...created, delayMs: 80 }));
    const handle = clientFor(hosts).job('nightly', { every: '1h' });

    const result = await handle.success();

    expect(result.ok).toBe(true);
    expect(pings(hosts.signal)).toHaveLength(1);
    expect(pings(hosts.api)).toHaveLength(0);
  });

  it('returns the first handle for a duplicate declaration and PUTs once', async () => {
    hosts = await startHosts(() => created);
    const { logger, lines } = captureLogger();
    const client = clientFor(hosts, { logger });

    const first = client.job('nightly', { every: '1h' });
    const same = client.job('nightly', { every: '1h' });
    const other = clientFor(hosts, { logger }).job('nightly', { every: '2h' });
    await first.ready;

    expect(same).toBe(first);
    expect(other).toBe(first);
    expect(puts(hosts.api)).toHaveLength(1);
    expect(JSON.parse(puts(hosts.api)[0].body).intervalSeconds).toBe(3600);
    expect(lines).toEqual([
      {
        level: 'warn',
        message:
          '[ionhour] job "nightly" is declared more than once with different specs; the first declaration wins.',
      },
    ]);
  });

  it.each([
    [403, 'FEATURE_DISABLED'],
    [404, 'NOT_FOUND'],
    [422, 'VALIDATION_FAILED'],
  ])('falls back to the slug route without create=1 on %d %s', async (status, code) => {
    hosts = await startHosts(() => ({ status, body: JSON.stringify({ statusCode: status, code, message: 'x' }) }));
    const { logger, lines } = captureLogger();
    const handle = clientFor(hosts, { logger }).job('nightly', { every: '1h' });

    const ready = await handle.ready;
    const result = await handle.success();

    expect(ready).toEqual({
      ok: false,
      kind: 'job',
      slug: 'nightly',
      error: `HTTP ${status} ${code}`,
      status,
      code,
      fallback: 'slug',
    });
    expect(puts(hosts.api)).toHaveLength(1);
    expect(result.ok).toBe(true);
    const [ping] = pings(hosts.api);
    expect(ping.path).toBe('/api/signals/s/nightly');
    expect(ping.query.get('create')).toBeNull();
    expect(ping.headers['authorization']).toBe(`Bearer ${API_KEY}`);
    expect(pings(hosts.signal)).toHaveLength(0);
    expect(lines).toEqual([
      {
        level: 'error',
        message: `[ionhour] job "nightly" was not provisioned: HTTP ${status} ${code}. Pings use the slug route without create=1.`,
      },
    ]);
  });

  it('retries 500 in the background up to 5 attempts, then falls back', async () => {
    hosts = await startHosts(() => ({ status: 500 }));
    const handle = clientFor(hosts, { logger: captureLogger().logger }).job('nightly', { every: '1h' });

    const ready = await handle.ready;

    expect(puts(hosts.api)).toHaveLength(5);
    expect(ready).toMatchObject({ ok: false, status: 500, error: 'HTTP 500', fallback: 'slug' });
    await handle.success();
    expect(pings(hosts.api)[0].path).toBe('/api/signals/s/nightly');
  });

  it('falls back when every attempt times out', async () => {
    hosts = await startHosts(() => ({ ...created, delayMs: 300 }));
    const handle = clientFor(hosts, { timeout: 30, logger: captureLogger().logger }).job('nightly', {
      every: '1h',
    });

    const ready = await handle.ready;

    expect(ready).toMatchObject({ ok: false, error: 'timed out after 30ms', fallback: 'slug' });
    expect(puts(hosts.api)).toHaveLength(5);
  });

  it('treats a 2xx without a ping token as a failed upsert', async () => {
    hosts = await startHosts(() => ({ status: 200, body: jobBody({ pingToken: null }) }));
    const handle = clientFor(hosts, { logger: captureLogger().logger }).job('nightly', { every: '1h' });

    const ready = await handle.ready;

    expect(ready).toMatchObject({ ok: false, fallback: 'slug', status: 200 });
    expect(puts(hosts.api)).toHaveLength(1);
  });

  it('honours Retry-After on 429 in the background and switches to the token later', async () => {
    hosts = await startHosts((_req, i) =>
      i === 0
        ? { status: 429, headers: { 'Retry-After': '3' }, body: JSON.stringify({ code: 'RATE_LIMIT_EXCEEDED_KEY' }) }
        : created,
    );
    let releaseSleep: () => void = () => undefined;
    const sleeps: number[] = [];
    const sleep = (ms: number) => {
      sleeps.push(ms);
      return new Promise<void>((resolve) => {
        releaseSleep = resolve;
      });
    };
    const { logger, lines } = captureLogger();
    const handle = clientFor(hosts, { sleep, ensureTimeout: 30, logger }).job('nightly', { every: '1h' });

    const early = await handle.success();
    expect(early.ok).toBe(true);
    expect(pings(hosts.api)[0].path).toBe('/api/signals/s/nightly');
    expect(sleeps).toEqual([3000]);

    releaseSleep();
    await expect(handle.ready).resolves.toMatchObject({ ok: true, result: 'created' });
    await handle.success();

    expect(pings(hosts.signal)).toHaveLength(1);
    expect(lines.map((l) => l.level)).toEqual(['warn', 'warn']);
    expect(lines[0].message).toContain('still being provisioned after 30ms');
    expect(lines[1].message).toContain('is now provisioned');
  });

  it('caps Retry-After at 60 seconds', async () => {
    hosts = await startHosts((_req, i) =>
      i === 0 ? { status: 429, headers: { 'Retry-After': '600' } } : created,
    );
    const sleeps: number[] = [];
    const handle = clientFor(hosts, {
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    }).job('nightly', { every: '1h' });

    await handle.ready;

    expect(sleeps).toEqual([60000]);
  });

  it('stops retrying once the 2 minute window would be exceeded', async () => {
    hosts = await startHosts(() => ({ status: 503, headers: { 'Retry-After': '50' } }));
    let clock = 0;
    const handle = clientFor(hosts, {
      now: () => clock,
      sleep: (ms) => {
        clock += ms;
        return Promise.resolve();
      },
      logger: captureLogger().logger,
    }).job('nightly', { every: '1h' });

    await handle.ready;

    // 0s, 50s, 100s; a fourth wait would end past 120s.
    expect(puts(hosts.api)).toHaveLength(3);
  });

  it('runs upserts sequentially, never in parallel', async () => {
    hosts = await startHosts(() => ({ ...created, delayMs: 20 }));
    let inFlight = 0;
    let maxInFlight = 0;
    const client = clientFor(hosts, {
      fetch: async (input, init) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          return await fetch(input, init);
        } finally {
          inFlight -= 1;
        }
      },
    });

    const handles = ['a', 'b', 'c', 'd'].map((slug) => client.job(slug, { every: '1h' }));
    await Promise.all(handles.map((h) => h.ready));

    expect(puts(hosts.api).map((r) => r.path)).toEqual([
      '/api/v1/jobs/slug:a',
      '/api/v1/jobs/slug:b',
      '/api/v1/jobs/slug:c',
      '/api/v1/jobs/slug:d',
    ]);
    expect(maxInFlight).toBe(1);
  });

  it('never throws for an invalid duration: logs once, no PUT, slug fallback', async () => {
    hosts = await startHosts(() => created);
    const { logger, lines } = captureLogger();
    const spec = Object.freeze({ every: 'daily' });

    const handle = clientFor(hosts, { logger }).job('nightly', spec);
    const ready = await handle.ready;
    await handle.success();

    expect(spec).toEqual({ every: 'daily' });
    expect(ready).toMatchObject({ ok: false, fallback: 'slug' });
    expect(puts(hosts.api)).toHaveLength(0);
    expect(pings(hosts.api)[0].path).toBe('/api/signals/s/nightly');
    expect(pings(hosts.api)[0].query.get('create')).toBeNull();
    expect(lines).toHaveLength(1);
    expect(lines[0].level).toBe('error');
    expect(lines[0].message).toContain('every must be a duration');
  });

  it('never throws without an API key: logs once, no request, pings skipped', async () => {
    hosts = await startHosts(() => created);
    const { logger, lines } = captureLogger();
    const onError = jest.fn();

    const handle = clientFor(hosts, { apiKey: undefined, logger, onError }).job('nightly', { every: '1h' });
    const ready = await handle.ready;
    const result = await handle.success();

    expect(ready).toMatchObject({ ok: false, fallback: 'none' });
    expect(result).toEqual({ ok: false, error: 'job "nightly" is not provisioned; ping skipped' });
    expect(onError).toHaveBeenCalledWith(expect.any(Error), { slug: 'nightly', fail: false });
    expect(hosts.api.requests).toHaveLength(0);
    expect(hosts.signal.requests).toHaveLength(0);
    expect(lines).toEqual([
      {
        level: 'error',
        message:
          '[ionhour] job "nightly" was not provisioned: no API key: pass apiKey or set IONHOUR_API_KEY. Pings are skipped.',
      },
    ]);
  });

  it('never throws for an invalid slug and shows at most a short prefix of it', async () => {
    hosts = await startHosts(() => created);
    const { logger, lines } = captureLogger();

    const keyLike = 'ionh_SECRET_KEY_value';
    const handle = clientFor(hosts, { logger }).job(keyLike, { every: '1h' });
    const ready = await handle.ready;

    expect(ready).toMatchObject({ ok: false, fallback: 'none' });
    expect(hosts.api.requests).toHaveLength(0);
    expect(lines).toHaveLength(1);
    expect(lines[0].message).toContain('"ionh_SEC…" (invalid slug)');
    expect(lines[0].message).not.toContain(keyLike);
  });

  it('sends the sdkName as client', async () => {
    hosts = await startHosts(() => created);
    await clientFor(hosts, { sdkName: 'express' }).job('nightly', { every: '1h' }).ready;
    expect(JSON.parse(puts(hosts.api)[0].body).client).toBe('express');
  });

  it('is reachable through the package-level job() and check() on the default client', async () => {
    hosts = await startHosts((req) =>
      req.path.includes('/checks/') ? { status: 200, body: '{"id":7}', headers: { 'Ionhour-Upsert-Result': 'unchanged' } } : created,
    );
    configure({ baseUrl: hosts.signal.baseUrl, apiBaseUrl: hosts.api.baseUrl, apiKey: API_KEY });

    const j = job('nightly', { every: '1h' });
    const c = check('web', { url: 'https://app.example.com/health', every: '1m' });

    await expect(j.ready).resolves.toMatchObject({ ok: true, result: 'created' });
    await expect(c.ready).resolves.toEqual({
      ok: true,
      kind: 'check',
      slug: 'web',
      result: 'unchanged',
      status: 200,
      id: 7,
    });
    const checkPut = puts(hosts.api).find((r) => r.path === '/api/v1/checks/slug:web');
    expect(JSON.parse(checkPut?.body ?? '{}')).toEqual({
      intervalSeconds: 60,
      client: 'node',
      config: { url: 'https://app.example.com/health' },
    });
  });
});
