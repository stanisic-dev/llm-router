import { sleep, systemClock } from "./clock.js";
import { ProviderError } from "./errors.js";
/**
 * A provider that never leaves the process. Switch `mode` to simulate an outage, a slow
 * provider or rate limiting; `failNext` makes the next N calls fail with a 503.
 */
export class FakeProvider {
    id;
    timeoutMs;
    mode = "ok";
    failNext = 0;
    calls = 0;
    latencyMs;
    o;
    constructor(opts) {
        this.id = opts.id;
        this.timeoutMs = opts.timeoutMs;
        this.latencyMs = opts.latencyMs ?? 200;
        this.o = {
            clock: opts.clock ?? systemClock,
            jitterMs: opts.jitterMs ?? 0,
            slowLatencyMs: opts.slowLatencyMs ?? 10_000,
            errorLatencyMs: opts.errorLatencyMs ?? 30,
            retryAfterMs: opts.retryAfterMs ?? 1000,
            outputTokens: opts.outputTokens ?? 200,
            random: opts.random ?? Math.random,
        };
    }
    async call(req, signal) {
        this.calls++;
        const { clock } = this.o;
        if (this.failNext > 0) {
            this.failNext--;
            await sleep(clock, this.o.errorLatencyMs, signal);
            throw new ProviderError("server", `${this.id}: 503 service unavailable`, { status: 503 });
        }
        if (this.mode === "outage") {
            await sleep(clock, this.o.errorLatencyMs, signal);
            throw new ProviderError("server", `${this.id}: 503 service unavailable`, { status: 503 });
        }
        if (this.mode === "rate_limited") {
            await sleep(clock, this.o.errorLatencyMs, signal);
            throw new ProviderError("rate_limit", `${this.id}: 429 too many requests`, { status: 429, retryAfterMs: this.o.retryAfterMs });
        }
        const base = this.mode === "slow" ? this.o.slowLatencyMs : this.latencyMs;
        await sleep(clock, base + Math.floor(this.o.random() * this.o.jitterMs), signal);
        const input = req.input;
        return {
            output: `${this.id}/${req.model} answered ${input.length} chars`,
            usage: { inputTokens: Math.ceil(input.length / 4), outputTokens: Math.min(this.o.outputTokens, req.maxOutputTokens) },
        };
    }
}
/** Deterministic uniform random numbers in [0, 1) (mulberry32). */
export function seededRandom(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
