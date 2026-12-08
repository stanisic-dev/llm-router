/**
 * Request-key cache. While a call with a key is in flight, a second call with the same key
 * gets the same promise. After it succeeds the result is kept for `ttlMs`. Failures are not kept,
 * so a retry by the caller really retries.
 */
export class IdempotencyCache {
    ttlMs;
    now;
    maxEntries;
    inflight = new Map();
    done = new Map();
    constructor(ttlMs, now, maxEntries = 10_000) {
        this.ttlMs = ttlMs;
        this.now = now;
        this.maxEntries = maxEntries;
    }
    /** "inflight", "cached" or undefined; does not start anything. */
    peek(key) {
        if (this.inflight.has(key))
            return "inflight";
        const d = this.done.get(key);
        if (d && d.expiresAt > this.now())
            return "cached";
        return undefined;
    }
    run(key, fn) {
        const running = this.inflight.get(key);
        if (running)
            return running;
        const d = this.done.get(key);
        if (d) {
            if (d.expiresAt > this.now())
                return Promise.resolve(d.value);
            this.done.delete(key);
        }
        const p = fn().then((value) => {
            this.inflight.delete(key);
            this.store(key, value);
            return value;
        }, (err) => {
            this.inflight.delete(key);
            throw err;
        });
        this.inflight.set(key, p);
        return p;
    }
    store(key, value) {
        const now = this.now();
        if (this.done.size >= this.maxEntries) {
            for (const [k, v] of this.done)
                if (v.expiresAt <= now)
                    this.done.delete(k);
            while (this.done.size >= this.maxEntries)
                this.done.delete(this.done.keys().next().value);
        }
        this.done.set(key, { value, expiresAt: now + this.ttlMs });
    }
    get size() {
        return { inflight: this.inflight.size, cached: this.done.size };
    }
}
