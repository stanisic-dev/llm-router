export type BreakerState = "closed" | "open" | "half-open";

export interface BreakerOptions {
  /** Failures inside `windowMs` that open the breaker. Default 5. */
  failureThreshold?: number;
  /** Sliding window for counting failures. Default 60 s. */
  windowMs?: number;
  /** How long the breaker stays open before letting one probe through. Default 30 s. */
  cooldownMs?: number;
}

/**
 * closed ──N failures in window──► open ──cooldown──► half-open ──probe ok──► closed
 *                                    ▲                    │
 *                                    └────probe fails─────┘
 * In half-open exactly one request (the probe) is let through at a time.
 */
export class CircuitBreaker {
  readonly failureThreshold: number;
  readonly windowMs: number;
  readonly cooldownMs: number;
  private s: BreakerState = "closed";
  private failures: number[] = [];
  private openedAt = 0;
  private probing = false;

  constructor(
    readonly id: string,
    opts: BreakerOptions = {},
    private onChange: (from: BreakerState, to: BreakerState) => void = () => {},
  ) {
    this.failureThreshold = opts.failureThreshold ?? 5;
    this.windowMs = opts.windowMs ?? 60_000;
    this.cooldownMs = opts.cooldownMs ?? 30_000;
    if (this.failureThreshold < 1) throw new RangeError("failureThreshold must be at least 1");
  }

  private set(to: BreakerState): void {
    const from = this.s;
    if (from === to) return;
    this.s = to;
    this.onChange(from, to);
  }

  /** State as of `now`; moves open → half-open once the cooldown is over. */
  state(now: number): BreakerState {
    if (this.s === "open" && now - this.openedAt >= this.cooldownMs) this.set("half-open");
    return this.s;
  }

  /** Ask before calling. In half-open this claims the single probe slot. */
  tryAcquire(now: number): boolean {
    const st = this.state(now);
    if (st === "closed") return true;
    if (st === "open" || this.probing) return false;
    this.probing = true;
    return true;
  }

  /** Give back a claimed slot without an outcome (for example the call never started). */
  release(): void {
    this.probing = false;
  }

  onSuccess(): void {
    this.probing = false;
    this.failures = [];
    this.set("closed");
  }

  onFailure(now: number): void {
    if (this.s === "half-open") {
      this.probing = false;
      this.trip(now);
      return;
    }
    if (this.s === "open") return;
    this.failures.push(now);
    this.failures = this.failures.filter((t) => now - t < this.windowMs);
    if (this.failures.length >= this.failureThreshold) this.trip(now);
  }

  /** Failures currently counted in the window. */
  recentFailures(now: number): number {
    return this.failures.filter((t) => now - t < this.windowMs).length;
  }

  /** When the breaker will let a probe through (only meaningful while open). */
  retryAt(): number {
    return this.openedAt + this.cooldownMs;
  }

  private trip(now: number): void {
    this.openedAt = now;
    this.failures = [];
    this.set("open");
  }
}
