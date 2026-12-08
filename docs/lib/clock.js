export const systemClock = {
    now: () => Date.now(),
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (h) => globalThis.clearTimeout(h),
};
/** Resolves after `ms` on the given clock; rejects with the signal's reason if it aborts first. */
export function sleep(clock, ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted)
            return reject(signal.reason);
        const onAbort = () => {
            clock.clearTimeout(handle);
            reject(signal.reason);
        };
        const handle = clock.setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}
/** Lets every pending promise callback run (one real macrotask). */
const flush = () => new Promise((r) => globalThis.setTimeout(r, 0));
/**
 * A clock you move by hand. Timers fire in time order when you `advance()` or `runAll()`;
 * between timers the pending promise callbacks are flushed, so async code sees a consistent world.
 */
export class ManualClock {
    t;
    seq = 0;
    timers = new Map();
    constructor(start = Date.UTC(2026, 0, 1)) {
        this.t = start;
    }
    now() {
        return this.t;
    }
    setTimeout(fn, ms) {
        const id = ++this.seq;
        this.timers.set(id, { at: this.t + Math.max(0, ms), fn });
        return id;
    }
    clearTimeout(handle) {
        this.timers.delete(handle);
    }
    /** Number of timers waiting to fire. */
    get pending() {
        return this.timers.size;
    }
    next(limit) {
        let best;
        for (const entry of this.timers) {
            if (entry[1].at > limit)
                continue;
            if (!best || entry[1].at < best[1].at || (entry[1].at === best[1].at && entry[0] < best[0]))
                best = entry;
        }
        return best;
    }
    /** Move time forward by `ms`, firing every timer that falls due on the way. */
    async advance(ms) {
        const target = this.t + ms;
        for (;;) {
            await flush();
            const n = this.next(target);
            if (!n)
                break;
            this.t = n[1].at;
            this.timers.delete(n[0]);
            n[1].fn();
        }
        this.t = target;
        await flush();
    }
    /** Fire timers until none are left. Throws after `maxTimers` to catch runaway loops. */
    async runAll(maxTimers = 10_000) {
        for (let i = 0; i < maxTimers; i++) {
            await flush();
            const n = this.next(Infinity);
            if (!n)
                return;
            this.t = n[1].at;
            this.timers.delete(n[0]);
            n[1].fn();
        }
        throw new Error(`ManualClock.runAll: more than ${maxTimers} timers`);
    }
}
