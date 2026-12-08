export interface RetryOptions {
  /** Extra attempts on the same candidate after the first one. Default 2. */
  maxRetries?: number;
  /** Base of the exponential backoff. Default 250 ms. */
  baseDelayMs?: number;
  /** Upper bound of the backoff before jitter. Default 4 s. */
  maxDelayMs?: number;
}

/**
 * "Full jitter" backoff: a uniform random delay in [0, min(maxDelay, base · 2^retry)).
 * `retry` is 0 for the first retry. A provider's retry-after hint is a floor.
 */
export function backoffDelay(
  retry: number,
  opts: Required<RetryOptions>,
  random: () => number,
  retryAfterMs = 0,
): number {
  const ceiling = Math.min(opts.maxDelayMs, opts.baseDelayMs * 2 ** retry);
  const r = Math.min(Math.max(random(), 0), 1);
  return Math.max(retryAfterMs, Math.floor(r * ceiling));
}
