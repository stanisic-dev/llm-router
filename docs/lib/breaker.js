/**
 * closed ──N failures in window──► open ──cooldown──► half-open ──probe ok──► closed
 *                                    ▲                    │
 *                                    └────probe fails─────┘
 * In half-open exactly one request (the probe) is let through at a time.
 */
export class CircuitBreaker {
    id;
    onChange;
    failureThreshold;
    windowMs;
    cooldownMs;
    s = "closed";
    failures = [];
    openedAt = 0;
    probing = false;
    constructor(id, opts = {}, onChange = () => { }) {
        this.id = id;
        this.onChange = onChange;
        this.failureThreshold = opts.failureThreshold ?? 5;
        this.windowMs = opts.windowMs ?? 60_000;
        this.cooldownMs = opts.cooldownMs ?? 30_000;
        if (this.failureThreshold < 1)
            throw new RangeError("failureThreshold must be at least 1");
    }
    set(to) {
        const from = this.s;
        if (from === to)
            return;
        this.s = to;
        this.onChange(from, to);
    }
    /** State as of `now`; moves open → half-open once the cooldown is over. */
    state(now) {
        if (this.s === "open" && now - this.openedAt >= this.cooldownMs)
            this.set("half-open");
        return this.s;
    }
    /** Ask before calling. In half-open this claims the single probe slot. */
    tryAcquire(now) {
        const st = this.state(now);
        if (st === "closed")
            return true;
        if (st === "open" || this.probing)
            return false;
        this.probing = true;
        return true;
    }
    /** Give back a claimed slot without an outcome (for example the call never started). */
    release() {
        this.probing = false;
    }
    onSuccess() {
        this.probing = false;
        this.failures = [];
        this.set("closed");
    }
    onFailure(now) {
        if (this.s === "half-open") {
            this.probing = false;
            this.trip(now);
            return;
        }
        if (this.s === "open")
            return;
        this.failures.push(now);
        this.failures = this.failures.filter((t) => now - t < this.windowMs);
        if (this.failures.length >= this.failureThreshold)
            this.trip(now);
    }
    /** Failures currently counted in the window. */
    recentFailures(now) {
        return this.failures.filter((t) => now - t < this.windowMs).length;
    }
    /** When the breaker will let a probe through (only meaningful while open). */
    retryAt() {
        return this.openedAt + this.cooldownMs;
    }
    trip(now) {
        this.openedAt = now;
        this.failures = [];
        this.set("open");
    }
}
