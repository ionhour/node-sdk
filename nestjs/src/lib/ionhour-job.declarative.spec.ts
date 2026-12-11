import 'reflect-metadata';
import type { INestApplication, Type } from '@nestjs/common';
import { Injectable } from '@nestjs/common';
import { Cron, ScheduleModule, SchedulerRegistry } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import { IonhourJob } from './ionhour-job.decorator';
import { IonhourModule } from './ionhour.module';
import { IonhourService } from './ionhour.service';
import { resetIonhourRegistry } from './registry';
import { startTestServer, type CapturedRequest, type TestServer } from './__testutils__/http-server';

const API_KEY = 'ionh_nestsecretkey_0123456789';
const PING_TOKEN = 'pt_nest_0a1b2c3d4e5f60718';

interface Lines {
  warn: string[];
  error: string[];
}

describe('@IonhourJob declarative form', () => {
  let signal: TestServer;
  let api: TestServer;
  let app: INestApplication | undefined;
  let lines: Lines;

  beforeEach(async () => {
    resetIonhourRegistry();
    lines = { warn: [], error: [] };
    signal = await startTestServer();
    api = await startTestServer((req) =>
      req.method === 'PUT'
        ? {
            status: 201,
            headers: { 'Ionhour-Upsert-Result': 'created' },
            body: JSON.stringify({ id: 1, pingToken: PING_TOKEN }),
          }
        : { status: 200 },
    );
  });

  afterEach(async () => {
    if (app) {
      await app.close();
      app = undefined;
    }
    await signal.close();
    await api.close();
  });

  async function boot(providers: Type[], apiKey: string | undefined = API_KEY): Promise<INestApplication> {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ScheduleModule.forRoot(),
        IonhourModule.forRoot({
          baseUrl: signal.baseUrl,
          apiBaseUrl: api.baseUrl,
          apiKey,
          sleep: () => Promise.resolve(),
          logger: {
            warn: (m) => lines.warn.push(m),
            error: (m) => lines.error.push(m),
          },
        }),
      ],
      providers,
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    return app;
  }

  const putsFor = (slug: string): CapturedRequest[] =>
    api.requests.filter((r) => r.method === 'PUT' && r.path === `/api/v1/jobs/slug:${slug}`);

  /** Waits for the bootstrap upsert of `slug` and a tick for its response to land. */
  async function settled(slug: string): Promise<CapturedRequest> {
    const started = Date.now();
    while (putsFor(slug).length === 0) {
      if (Date.now() - started > 2_000) {
        throw new Error(`no PUT for ${slug}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    return putsFor(slug)[0];
  }

  it('@IonhourJob above @Cron keeps the schedule and infers every', async () => {
    @Injectable()
    class Above {
      @IonhourJob('above-cron', { grace: '10m' })
      @Cron('0 2 * * *', { name: 'above', timeZone: 'UTC' })
      async run(): Promise<void> {
        return undefined;
      }
    }

    const nest = await boot([Above]);
    const put = await settled('above-cron');

    expect(nest.get(SchedulerRegistry).getCronJob('above')).toBeDefined();
    expect(JSON.parse(put.body)).toEqual({ intervalSeconds: 86400, graceSeconds: 600, client: 'nestjs' });
  });

  it('@Cron above @IonhourJob keeps the schedule and infers every', async () => {
    @Injectable()
    class Below {
      @Cron('0 2 * * *', { name: 'below', timeZone: 'UTC' })
      @IonhourJob({ slug: 'below-cron', severity: 'P2' })
      async run(): Promise<void> {
        return undefined;
      }
    }

    const nest = await boot([Below]);
    const put = await settled('below-cron');

    expect(nest.get(SchedulerRegistry).getCronJob('below')).toBeDefined();
    expect(JSON.parse(put.body)).toEqual({ intervalSeconds: 86400, downSeverity: 'P2', client: 'nestjs' });
  });

  it('a weekday cron infers 259200 and warns that detection is coarse', async () => {
    @Injectable()
    class Weekday {
      @IonhourJob('weekday-cron', { grace: '1h' })
      @Cron('0 9 * * 1-5', { timeZone: 'UTC' })
      async run(): Promise<void> {
        return undefined;
      }
    }

    await boot([Weekday]);
    const put = await settled('weekday-cron');

    expect(JSON.parse(put.body).intervalSeconds).toBe(259200);
    expect(lines.warn.filter((m) => m.includes('weekday-cron'))).toEqual([
      '[ionhour] @IonhourJob("weekday-cron"): @Cron "0 9 * * 1-5" fires irregularly (gaps from ' +
        '86400s to 259200s); "every" is set to the longest gap, so lateness detection is coarse. ' +
        'Pass "every" to override.',
    ]);
  });

  it('a monthly cron is not ensured, logs an error, and pings use the slug route', async () => {
    @Injectable()
    class Monthly {
      @IonhourJob('monthly-cron', { grace: '1h' })
      @Cron('0 0 1 * *', { timeZone: 'UTC' })
      async run(): Promise<string> {
        return 'done';
      }
    }

    const nest = await boot([Monthly]);

    expect(putsFor('monthly-cron')).toHaveLength(0);
    expect(lines.error.filter((m) => m.includes('monthly-cron'))).toHaveLength(1);
    expect(lines.error.find((m) => m.includes('monthly-cron'))).toContain('above the 604800s (7 day) maximum');

    await expect(nest.get(Monthly).run()).resolves.toBe('done');
    const slugPings = api.requests.filter((r) => r.path.startsWith('/api/signals/s/monthly-cron'));
    expect(slugPings.length).toBeGreaterThan(0);
    for (const ping of slugPings) {
      expect(ping.query.get('create')).toBeNull();
    }
  });

  it('explicit every wins over @Cron inference', async () => {
    @Injectable()
    class Explicit {
      @IonhourJob('explicit-every', { every: '2h' })
      @Cron('0 2 * * *', { timeZone: 'UTC' })
      async run(): Promise<void> {
        return undefined;
      }
    }

    await boot([Explicit]);
    const put = await settled('explicit-every');

    expect(JSON.parse(put.body).intervalSeconds).toBe(7200);
  });

  it('pings via the ping token on the signal host after bootstrap', async () => {
    @Injectable()
    class Pinger {
      @IonhourJob('token-pings', { every: '1h' })
      async run(): Promise<number> {
        return 42;
      }
    }

    const nest = await boot([Pinger]);
    await settled('token-pings');

    await expect(nest.get(Pinger).run()).resolves.toBe(42);
    expect(signal.requests.map((r) => r.path)).toEqual([
      `/api/signals/ping/${PING_TOKEN}/start`,
      `/api/signals/ping/${PING_TOKEN}`,
    ]);
    for (const request of signal.requests) {
      expect(request.headers['authorization']).toBeUndefined();
    }
  });

  it('never throws at bootstrap for an invalid slug or a missing apiKey', async () => {
    @Injectable()
    class Broken {
      @IonhourJob('Not A Slug', { every: '1h' })
      async a(): Promise<string> {
        return 'a';
      }

      @IonhourJob({ slug: 'no-key-job', every: 'soon' })
      async b(): Promise<string> {
        return 'b';
      }

      @IonhourJob('no-schedule', { grace: '5m' })
      async c(): Promise<string> {
        return 'c';
      }
    }

    const nest = await boot([Broken], undefined);
    const worker = nest.get(Broken);

    await expect(worker.a()).resolves.toBe('a');
    await expect(worker.b()).resolves.toBe('b');
    await expect(worker.c()).resolves.toBe('c');
    expect(lines.error.some((m) => m.includes('no "every" was given'))).toBe(true);
    expect(lines.error.join('\n')).not.toContain('Not A Slug');
    expect(lines.error.join('\n')).not.toContain(API_KEY);
  });

  it('runs the method without pings and warns once when the module never booted', async () => {
    const warn = jest.fn();
    class Orphan {
      @IonhourJob('orphan-job', { every: '1h', logger: { warn } })
      async run(): Promise<string> {
        return 'ran';
      }
    }

    await expect(new Orphan().run()).resolves.toBe('ran');
    await expect(new Orphan().run()).resolves.toBe('ran');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('@IonhourJob("orphan-job")');
  });

  it('IonhourService.job() and check() delegate to core with client nestjs', async () => {
    await boot([]);
    const service = app?.get(IonhourService);

    await service?.job('service-job', { every: '5m' }).ready;
    await service?.check('service-check', { url: 'https://app.example.com/health' }).ready;

    expect(JSON.parse(putsFor('service-job')[0].body).client).toBe('nestjs');
    const checkPut = api.requests.find((r) => r.path === '/api/v1/checks/slug:service-check');
    expect(JSON.parse(checkPut?.body ?? '{}')).toEqual({
      client: 'nestjs',
      config: { url: 'https://app.example.com/health' },
    });
  });
});
