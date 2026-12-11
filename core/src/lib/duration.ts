/**
 * Declarative durations (`every`, `grace`) are strings like `30s`, `5m`, `2h`
 * or `1d`. Same pattern in every SDK that takes string durations (Node, PHP).
 */
export const DURATION_PATTERN = /^(\d+)(s|m|h|d)$/;

const UNIT_SECONDS: Readonly<Record<string, number>> = {
  s: 1,
  m: 60,
  h: 3_600,
  d: 86_400,
};

/**
 * Parse a duration string to whole seconds. Returns `null` for anything that
 * does not match `^\d+(s|m|h|d)$` or overflows the safe integer range. Never
 * throws: declarations degrade instead of crashing boot.
 */
export function parseDuration(input: string): number | null {
  if (typeof input !== 'string') {
    return null;
  }
  const match = DURATION_PATTERN.exec(input);
  if (!match) {
    return null;
  }
  const seconds = Number(match[1]) * UNIT_SECONDS[match[2]];
  return Number.isSafeInteger(seconds) ? seconds : null;
}
