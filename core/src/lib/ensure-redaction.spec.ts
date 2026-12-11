import { inspect } from 'node:util';
import { resetEnsureRegistry } from './managed';
import type { FetchLike } from './types';
import {
  API_KEY,
  PING_TOKEN,
  captureLogger,
  clientFor,
  created,
  startHosts,
  type Hosts,
} from './__testutils__/ensure-harness';

/** Every surface a secret could leak through, flattened to one string. */
function surfaces(parts: unknown[]): string {
  return parts
    .map((part) => (typeof part === 'string' ? part : `${JSON.stringify(part)} ${inspect(part, { depth: 5 })}`))
    .join('\n');
}

describe('ensure redaction', () => {
  let hosts: Hosts | undefined;

  beforeEach(() => resetEnsureRegistry());
  afterEach(async () => {
    await hosts?.close();
    hosts = undefined;
  });

  it('keeps the API key out of logs and results when the transport error echoes it', async () => {
    hosts = await startHosts(() => created);
    const { logger, lines } = captureLogger();
    const leakyFetch: FetchLike = (input, init) => {
      const auth = (init?.headers as Record<string, string>)['authorization'];
      return Promise.reject(new Error(`connect ECONNRESET ${input} (${auth}) ${encodeURIComponent(API_KEY)}`));
    };
    const client = clientFor(hosts, { logger, fetch: leakyFetch });

    const handle = client.job('nightly', { every: '1h' });
    const ready = await handle.ready;
    const check = client.check('web', { url: 'https://x.test' });
    const checkReady = await check.ready;

    expect(ready.ok).toBe(false);
    const text = surfaces([...lines.map((l) => l.message), ready, checkReady, handle, check, client]);
    expect(text).toContain('ECONNRESET');
    expect(text).not.toContain(API_KEY);
    expect(text).not.toContain(encodeURIComponent(API_KEY));
  });

  it('never logs the key even when the server error message echoes it', async () => {
    hosts = await startHosts(() => ({
      status: 401,
      body: JSON.stringify({ statusCode: 401, code: 'INVALID_KEY', message: `bad key ${API_KEY}` }),
    }));
    const { logger, lines } = captureLogger();

    const ready = await clientFor(hosts, { logger }).job('nightly', { every: '1h' }).ready;

    expect(ready).toMatchObject({ ok: false, error: 'HTTP 401 INVALID_KEY' });
    expect(surfaces([...lines.map((l) => l.message), ready])).not.toContain(API_KEY);
  });

  it('keeps the ping token out of results, logs, hooks and debug output', async () => {
    hosts = await startHosts(() => created);
    const { logger, lines } = captureLogger();
    const hookMessages: string[] = [];
    const signalUrl = hosts.signal.baseUrl;
    const fetchImpl: FetchLike = (input, init) =>
      input.startsWith(signalUrl)
        ? Promise.reject(new Error(`request to ${input} failed`))
        : fetch(input, init);
    const handle = clientFor(hosts, {
      logger,
      fetch: fetchImpl,
      retries: 1,
      onError: (error) => hookMessages.push(error.message),
    }).job('nightly', { every: '1h' });

    const ready = await handle.ready;
    const ping = await handle.success();

    expect(ready.ok).toBe(true);
    expect(ping.ok).toBe(false);
    expect(ping.error).toContain('request to');
    const text = surfaces([...lines.map((l) => l.message), ...hookMessages, ready, ping, handle]);
    expect(text).not.toContain(PING_TOKEN);
  });
});
