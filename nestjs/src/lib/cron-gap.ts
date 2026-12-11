/**
 * Max and min gap between consecutive fire times of a schedule, over a
 * lookahead window. Pure: the schedule is a `nextFrom(ms)` function returning
 * the first fire strictly after `ms` (second resolution, like `cron`).
 *
 * Phase 1 walks fires exactly, up to a cap, and stops once a fire lands past
 * the horizon (so the gap spanning it counts; a monthly cron yields a full
 * month even inside a 14-day window). A cron that fires more often than the
 * cap allows switches to phase 2: it samples `nextFrom` every 15 minutes and,
 * where a sample sees a wait longer than the max so far, bisects back to the
 * exact predecessor fire. This keeps a business-hours every-minute cron
 * honest about its weekend gap without walking 20,000 fires. A phase-2 gap is
 * found when it exceeds the phase-1 max by more than one sample step.
 */
export type NextFrom = (ms: number) => number;

export interface GapStats {
  maxMs: number;
  minMs: number;
}

export const LOOKAHEAD_MS = 14 * 86_400_000;
const EXACT_FIRE_CAP = 500;
const SAMPLE_STEP_MS = 15 * 60_000;
const SECOND_MS = 1_000;

/** The last fire before `fire`, searched in `[lo, hi]` where `nextFrom(hi) === fire`. */
function predecessor(nextFrom: NextFrom, lo: number, hi: number, fire: number): number {
  if (nextFrom(lo) === fire) {
    return lo;
  }
  let below = lo;
  let above = hi;
  while (above - below > SECOND_MS) {
    const mid = below + Math.floor((above - below) / 2);
    if (nextFrom(mid) === fire) {
      above = mid;
    } else {
      below = mid;
    }
  }
  // At most one fire fits in (below, above] at second resolution.
  return nextFrom(below);
}

function sampledMax(nextFrom: NextFrom, from: number, end: number, exactMax: number): number {
  let max = exactMax;
  let lastNext = from;
  for (let t = from + SAMPLE_STEP_MS; t < end; t += SAMPLE_STEP_MS) {
    const next = nextFrom(t);
    if (next !== lastNext) {
      if (next - t > max) {
        max = Math.max(max, next - predecessor(nextFrom, lastNext, t, next));
      }
      lastNext = next;
    }
  }
  return max;
}

export function cronGapStats(
  nextFrom: NextFrom,
  startMs: number,
  horizonMs: number = LOOKAHEAD_MS,
): GapStats {
  const end = startMs + horizonMs;
  let previous = nextFrom(startMs);
  let maxMs = 0;
  let minMs = Number.POSITIVE_INFINITY;
  for (let fires = 1; fires < EXACT_FIRE_CAP; fires++) {
    const next = nextFrom(previous);
    const gap = next - previous;
    maxMs = Math.max(maxMs, gap);
    minMs = Math.min(minMs, gap);
    previous = next;
    if (next > end) {
      return { maxMs, minMs };
    }
  }
  return { maxMs: sampledMax(nextFrom, previous, end, maxMs), minMs };
}
