import { cronGapStats, type NextFrom } from './cron-gap';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
// Monday 2026-11-02 00:00:00 UTC.
const MONDAY = Date.parse('2026-11-02T00:00:00Z');

/** Fires every `stepMs` from the epoch. */
const every = (stepMs: number): NextFrom => (ms) => (Math.floor(ms / stepMs) + 1) * stepMs;

/** Fires every minute 09:00-16:59 UTC, Monday to Friday. */
const businessMinutes: NextFrom = (ms) => {
  let t = (Math.floor(ms / MINUTE) + 1) * MINUTE;
  for (;;) {
    const d = new Date(t);
    const weekday = d.getUTCDay() >= 1 && d.getUTCDay() <= 5;
    const hour = d.getUTCHours();
    if (weekday && hour >= 9 && hour < 17) {
      return t;
    }
    const dayStart = t - (t % DAY);
    t = weekday && hour < 9 ? dayStart + 9 * HOUR : dayStart + DAY + 9 * HOUR;
  }
};

describe('cronGapStats', () => {
  it('returns the exact gap of a regular schedule', () => {
    expect(cronGapStats(every(DAY), MONDAY)).toEqual({ maxMs: DAY, minMs: DAY });
  });

  it('includes the gap spanning the horizon, so sparse schedules are not hidden', () => {
    const monthly = every(30 * DAY);
    expect(cronGapStats(monthly, MONDAY).maxMs).toBe(30 * DAY);
  });

  it('switches to sampling for dense schedules and still finds the weekend gap exactly', () => {
    const calls = { n: 0 };
    const counted: NextFrom = (ms) => {
      calls.n += 1;
      return businessMinutes(ms);
    };

    const stats = cronGapStats(counted, MONDAY);

    // Friday 16:59 to Monday 09:00.
    expect(stats.maxMs).toBe(2 * DAY + 16 * HOUR + MINUTE);
    expect(stats.minMs).toBe(MINUTE);
    expect(calls.n).toBeLessThan(4_000);
  });

  it('keeps a dense regular schedule at its true gap', () => {
    expect(cronGapStats(every(MINUTE), MONDAY)).toEqual({ maxMs: MINUTE, minMs: MINUTE });
  });
});
