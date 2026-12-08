/**
 * Request-key cache. While a call with a key is in flight, a second call with the same key
 * gets the same promise. After it succeeds the result is kept for `ttlMs`. Failures are not kept,
 * so a retry by the caller really retries.
 */
export class IdempotencyCache<T> {
  private inflight = new Map<string, Promise<T>>();
  private done = new Map<string, { value: T; expiresAt: number }>();

  constructor(
    readonly ttlMs: number,
    private now: () => number,
    private maxEntries = 10_000,
  ) {}

  /** "inflight", "cached" or undefined; does not start anything. */
  peek(key: string): "inflight" | "cached" | undefined {
    if (this.inflight.has(key)) return "inflight";
    const d = this.done.get(key);
    if (d && d.expiresAt > this.now()) return "cached";
    return undefined;
  }

  run(key: string, fn: () => Promise<T>): Promise<T> {
    const running = this.inflight.get(key);
    if (running) return running;
    const d = this.done.get(key);
    if (d) {
      if (d.expiresAt > this.now()) return Promise.resolve(d.value);
      this.done.delete(key);
    }
    const p = fn().then(
      (value) => {
        this.inflight.delete(key);
        this.store(key, value);
        return value;
      },
      (err: unknown) => {
        this.inflight.delete(key);
        throw err;
      },
    );
    this.inflight.set(key, p);
    return p;
  }

  private store(key: string, value: T): void {
    const now = this.now();
    if (this.done.size >= this.maxEntries) {
      for (const [k, v] of this.done) if (v.expiresAt <= now) this.done.delete(k);
      while (this.done.size >= this.maxEntries) this.done.delete(this.done.keys().next().value as string);
    }
    this.done.set(key, { value, expiresAt: now + this.ttlMs });
  }

  get size(): { inflight: number; cached: number } {
    return { inflight: this.inflight.size, cached: this.done.size };
  }
}
