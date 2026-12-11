import { IonhourClient } from '../client';
import type { IonhourLogger } from '../ensure-types';
import type { IonhourConfig } from '../types';
import { startTestServer, type Responder, type StubResponse, type TestServer } from './http-server';

/** A fake provisioning key and the ping token the fake API hands back. */
export const API_KEY = 'ionh_supersecretkey_0123456789';
export const PING_TOKEN = 'pt_9f8e7d6c5b4a39281706';

export interface CapturedLog {
  level: 'warn' | 'error';
  message: string;
}

export function captureLogger(): { logger: IonhourLogger; lines: CapturedLog[] } {
  const lines: CapturedLog[] = [];
  return {
    lines,
    logger: {
      warn: (message) => lines.push({ level: 'warn', message }),
      error: (message) => lines.push({ level: 'error', message }),
    },
  };
}

export function jobBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id: 456,
    slug: 'nightly',
    pingToken: PING_TOKEN,
    pingUrl: `https://signal.ionhour.com/api/signals/ping/${PING_TOKEN}`,
    ...overrides,
  });
}

export const created: StubResponse = {
  status: 201,
  body: jobBody(),
  headers: { 'Ionhour-Upsert-Result': 'created' },
};

/** Signal host plus API host, so tests can prove which host each call hit. */
export interface Hosts {
  signal: TestServer;
  api: TestServer;
  close: () => Promise<void>;
}

export async function startHosts(apiResponder: Responder): Promise<Hosts> {
  const signal = await startTestServer();
  const api = await startTestServer((req, i) =>
    req.method === 'PUT' ? apiResponder(req, i) : { status: 200 },
  );
  return {
    signal,
    api,
    close: async () => {
      await signal.close();
      await api.close();
    },
  };
}

export function clientFor(hosts: Hosts, extra: IonhourConfig = {}): IonhourClient {
  return new IonhourClient({
    baseUrl: hosts.signal.baseUrl,
    apiBaseUrl: hosts.api.baseUrl,
    apiKey: API_KEY,
    sleep: () => Promise.resolve(),
    ...extra,
  });
}

export function puts(server: TestServer) {
  return server.requests.filter((r) => r.method === 'PUT');
}

export function pings(server: TestServer) {
  return server.requests.filter((r) => r.method !== 'PUT');
}
