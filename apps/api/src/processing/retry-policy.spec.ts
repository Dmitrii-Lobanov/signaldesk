import { describe, expect, it } from 'vitest';
import { getRetryDelayMs, MAX_PROCESSING_ATTEMPTS } from './retry-policy.js';

describe('getRetryDelayMs', () => {
  it.each([
    [1, 5_000],
    [2, 30_000],
    [3, 120_000],
    [4, 600_000],
  ])('returns the base delay for attempt %i', (attempt, delay) => {
    expect(getRetryDelayMs(attempt, () => 0)).toBe(delay);
  });

  it('adds bounded jitter', () => {
    expect(getRetryDelayMs(1, () => 0.5)).toBe(5_500);
    expect(getRetryDelayMs(1, () => 0.9999)).toBeLessThan(6_000);
  });

  it('stops retrying after five attempts', () => {
    expect(MAX_PROCESSING_ATTEMPTS).toBe(5);
    expect(getRetryDelayMs(5)).toBeNull();
  });

  it.each([0, -1, 1.5, 6, NaN, Infinity])(
    'rejects invalid attempt %s',
    (attempt) => {
      expect(() => getRetryDelayMs(attempt)).toThrow(RangeError);
    },
  );
});
