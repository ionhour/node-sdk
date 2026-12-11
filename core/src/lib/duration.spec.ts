import { parseDuration } from './duration';

describe('parseDuration', () => {
  it.each([
    ['30s', 30],
    ['5m', 300],
    ['2h', 7200],
    ['1d', 86400],
    ['0s', 0],
    ['007m', 420],
  ])('parses %s to %d seconds', (input, expected) => {
    expect(parseDuration(input)).toBe(expected);
  });

  it.each(['', '1', 'm', '1.5h', '-1m', '1w', '1H', ' 1m', '1m ', '1h30m', '1e3s'])(
    'rejects %p',
    (input) => {
      expect(parseDuration(input)).toBeNull();
    },
  );

  it('rejects non-string input from untyped callers', () => {
    expect(parseDuration(60 as unknown as string)).toBeNull();
    expect(parseDuration(undefined as unknown as string)).toBeNull();
  });

  it('rejects values beyond the safe integer range', () => {
    expect(parseDuration(`${'9'.repeat(20)}d`)).toBeNull();
  });
});
