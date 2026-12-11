import { SCHEDULE_CRON_OPTIONS } from '@nestjs/schedule/dist/schedule.constants';
import { CronTime } from 'cron';
import { inferCronInterval, SCHEDULE_CRON_OPTIONS_KEY } from './cron-interval';

// Saturday 2026-10-31, so a weekday cron's first gap is the weekend.
const NOW = Date.parse('2026-10-31T12:00:00Z');
// Same ceiling cron-gap.spec.ts puts on a dense schedule's walk.
const MAX_FIRE_LOOKUPS = 4_000;
const utc = (cronTime: unknown) => ({ cronTime, timeZone: 'UTC' });

describe('inferCronInterval', () => {
  it('pins the metadata key to the real @nestjs/schedule constant', () => {
    expect(SCHEDULE_CRON_OPTIONS_KEY).toBe(SCHEDULE_CRON_OPTIONS);
  });

  it('0 2 * * * gives 86400', () => {
    expect(inferCronInterval(utc('0 2 * * *'), NOW)).toMatchObject({
      ok: true,
      seconds: 86400,
      irregular: false,
    });
  });

  it('0 9 * * 1-5 gives 259200 and is irregular', () => {
    expect(inferCronInterval(utc('0 9 * * 1-5'), NOW)).toMatchObject({
      ok: true,
      seconds: 259200,
      minSeconds: 86400,
      irregular: true,
    });
  });

  it('0 0 1 * * is above the 7 day maximum', () => {
    const result = inferCronInterval(utc('0 0 1 * *'), NOW);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain('above the 604800s (7 day) maximum');
  });

  it('every minute stays at 60 without walking every fire', () => {
    // Bounded work, not wall-clock time: a loaded CI runner cannot fail a call
    // count. Walking all 14 days would be 20,160 lookups; the capped walk plus
    // 15-minute samples needs about 1,800.
    const nextFireLookup = jest.spyOn(CronTime.prototype, 'getNextDateFrom');
    try {
      expect(inferCronInterval(utc('* * * * *'), NOW)).toMatchObject({ ok: true, seconds: 60 });
      expect(nextFireLookup.mock.calls.length).toBeLessThan(MAX_FIRE_LOOKUPS);
    } finally {
      nextFireLookup.mockRestore();
    }
  });

  it('a business-hours every-5-minutes cron covers the weekend gap', () => {
    // Friday 16:55 to Monday 09:00.
    expect(inferCronInterval(utc('*/5 9-16 * * 1-5'), NOW)).toMatchObject({
      ok: true,
      seconds: 2 * 86400 + 16 * 3600 + 5 * 60,
      irregular: true,
    });
  });

  it('clamps sub-10s schedules to the 10s floor', () => {
    expect(inferCronInterval(utc('*/5 * * * * *'), NOW)).toMatchObject({ ok: true, seconds: 10 });
  });

  it('evaluates in the cron time zone', () => {
    // Europe/Berlin leaves DST on 2026-10-25, so one daily gap is 25h.
    const result = inferCronInterval(
      { cronTime: '0 2 * * *', timeZone: 'Europe/Berlin' },
      Date.parse('2026-10-20T00:00:00Z'),
    );
    expect(result).toMatchObject({ ok: true, seconds: 90000 });
  });

  it('treats a Date cronTime as a one-shot', () => {
    const result = inferCronInterval(utc(new Date(NOW)), NOW);
    expect(!result.ok && result.error).toContain('one-shot');
  });

  it('reports a missing cron package', () => {
    const result = inferCronInterval(utc('0 2 * * *'), NOW, () => undefined);
    expect(!result.ok && result.error).toContain('"cron" package is not installed');
  });

  it('reports an unparseable expression without throwing', () => {
    const result = inferCronInterval(utc('not a cron'), NOW);
    expect(!result.ok && result.error).toContain('could not be evaluated');
  });

  it('reports missing metadata', () => {
    const result = inferCronInterval(undefined, NOW);
    expect(!result.ok && result.error).toContain('no @Cron schedule');
  });
});
