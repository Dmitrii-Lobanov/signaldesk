const RETRY_DELAYS_MS = [5_000, 30_000, 120_000, 600_000] as const;

export const MAX_PROCESSING_ATTEMPTS = RETRY_DELAYS_MS.length + 1;

export function getRetryDelayMs(
  attempt: number,
  random: () => number = Math.random,
): number | null {
  if (
    !Number.isInteger(attempt) ||
    attempt < 1 ||
    attempt > MAX_PROCESSING_ATTEMPTS
  ) {
    throw new RangeError('Invalid processing attempt');
  }

  if (attempt === MAX_PROCESSING_ATTEMPTS) {
    return null;
  }

  const baseDelay = RETRY_DELAYS_MS[attempt - 1]!;
  const jitter = Math.floor(baseDelay * 0.2 * random());

  return baseDelay + jitter;
}
