import { CircuitBreaker } from "./breaker.js";
import { BudgetLedger } from "./budget.js";
import { sleep, systemClock } from "./clock.js";
import { Emitter } from "./emitter.js";
import { AbortedError, AllCandidatesFailedError, BudgetExceededError, classifyError, countsAgainstBreaker, isRetryable, NoRouteError, TimeoutError, } from "./errors.js";
import { CandidateStats } from "./ewma.js";
import { IdempotencyCache } from "./idempotency.js";
import { backoffDelay } from "./retry.js";
export const POLICIES = {
    cheapest: { cost: 0.7, latency: 0, quality: 0, success: 0.3 },
    fastest: { cost: 0, latency: 0.7, quality: 0, success: 0.3 },
    best: { cost: 0, latency: 0, quality: 0.7, success: 0.3 },
    balanced: { cost: 0.25, latency: 0.25, quality: 0.25, success: 0.25 },
};
export const candidateKey = (c) => `${c.provider}/${c.model}`;
const priceOf = (p) => (typeof p === "number" ? { input: p, output: p } : p);
/** Cost of `usage` at `price` (per 1000 tokens). */
export function costOf(price, usage) {
    const p = priceOf(price);
    return (usage.inputTokens * p.input + usage.outputTokens * p.output) / 1000;
}
function defaultEstimate(input) {
    const text = typeof input === "string" ? input : (JSON.stringify(input) ?? "");
    return Math.ceil(text.length / 4);
}
const policyWeights = (p) => typeof p === "string" ? POLICIES[p] : { cost: p.cost ?? 0, latency: p.latency ?? 0, quality: p.quality ?? 0, success: p.success ?? 0 };
const policyName = (p) => typeof p === "string"
    ? p
    : Object.entries(policyWeights(p))
        .map(([k, v]) => `${k}:${v}`)
        .join(",");
/** Lower is better: min/value, with 0 = best and unknown = worst. */
function lowerBetter(value, min) {
    if (value === undefined)
        return 0;
    if (value <= 0)
        return 1;
    return min <= 0 ? 0 : min / value;
}
export class Router {
    opts;
    budget;
    events;
    clock;
    random;
    providers = new Map();
    routes = new Map();
    stats = new Map();
    breakers = new Map();
    idem;
    retry;
    alpha;
    minSamples;
    priorQuality;
    policy;
    seq = 0;
    constructor(opts) {
        this.opts = opts;
        this.clock = opts.clock ?? systemClock;
        this.random = opts.random ?? Math.random;
        this.events = new Emitter(opts.onListenerError);
        this.alpha = opts.ewmaAlpha ?? 0.2;
        if (!(this.alpha > 0 && this.alpha <= 1))
            throw new RangeError(`ewmaAlpha must be in (0, 1], got ${this.alpha}`);
        this.minSamples = opts.minSamples ?? 5;
        this.priorQuality = opts.priorQuality ?? 0.5;
        this.policy = opts.policy ?? "balanced";
        this.retry = { maxRetries: 2, baseDelayMs: 250, maxDelayMs: 4000, ...opts.retry };
        for (const p of opts.providers) {
            if (this.providers.has(p.id))
                throw new Error(`duplicate provider "${p.id}"`);
            this.providers.set(p.id, p);
        }
        for (const [task, r] of Object.entries(opts.routes)) {
            const cfg = Array.isArray(r) ? { candidates: r } : r;
            if (cfg.candidates.length === 0)
                throw new Error(`route "${task}" has no candidates`);
            for (const c of cfg.candidates) {
                if (!this.providers.has(c.provider))
                    throw new Error(`route "${task}" uses unknown provider "${c.provider}"`);
                this.breakerFor(c.provider);
            }
            this.routes.set(task, cfg);
        }
        this.budget = new BudgetLedger(opts.budget, (from, to) => this.events.emit("budget", { kind: "rollover", from, to }));
        this.idem = new IdempotencyCache(opts.idempotencyTtlMs ?? 600_000, () => this.clock.now());
    }
    on(type, fn) {
        return this.events.on(type, fn);
    }
    off(type, fn) {
        this.events.off(type, fn);
    }
    breakerFor(provider) {
        let b = this.breakers.get(provider);
        if (!b) {
            b = new CircuitBreaker(provider, this.opts.breaker, (from, to) => this.events.emit("breaker", { provider, from, to, at: this.clock.now() }));
            this.breakers.set(provider, b);
        }
        return b;
    }
    statsFor(task, key) {
        const id = `${task}\u0000${key}`;
        let s = this.stats.get(id);
        if (!s) {
            s = new CandidateStats(this.alpha);
            this.stats.set(id, s);
        }
        return s;
    }
    routeFor(task) {
        const r = this.routes.get(task);
        if (!r)
            throw new NoRouteError(task);
        return r;
    }
    /** Candidates of `task` in the order the next request would try them. */
    rank(task, policy) {
        const route = this.routeFor(task);
        const w = policyWeights(policy ?? route.policy ?? this.policy);
        const now = this.clock.now();
        const rows = route.candidates.map((candidate, index) => {
            const key = candidateKey(candidate);
            const s = this.statsFor(task, key);
            return {
                index,
                candidate,
                key,
                cold: s.samples < this.minSamples,
                score: undefined,
                samples: s.samples,
                cost: s.cost.value,
                latencyMs: s.latency.value,
                quality: s.quality.value ?? this.priorQuality,
                successRate: s.success.value ?? 1,
                breaker: this.breakerFor(candidate.provider).state(now),
            };
        });
        const warm = rows.filter((r) => !r.cold);
        const minOf = (vals) => Math.min(...vals.filter((v) => v !== undefined));
        const minCost = minOf(warm.map((r) => r.cost));
        const minLat = minOf(warm.map((r) => r.latencyMs));
        const total = w.cost + w.latency + w.quality + w.success || 1;
        for (const r of warm) {
            r.score =
                (w.cost * lowerBetter(r.cost, minCost) +
                    w.latency * lowerBetter(r.latencyMs, minLat) +
                    w.quality * r.quality +
                    w.success * r.successRate) /
                    total;
        }
        rows.sort((a, b) => {
            if (a.cold !== b.cold)
                return a.cold ? -1 : 1;
            if (!a.cold && a.score !== b.score)
                return b.score - a.score;
            return a.index - b.index;
        });
        return rows.map(({ index: _index, ...r }) => r);
    }
    /** Report how good an answer was, 0 (useless) to 1 (perfect). Feeds the quality score. */
    feedback(result, quality) {
        this.routeFor(result.task);
        this.statsFor(result.task, result.candidate).recordQuality(quality);
    }
    breakerStates() {
        const now = this.clock.now();
        const out = {};
        for (const [id, b] of this.breakers) {
            const state = b.state(now);
            out[id] = { state, recentFailures: b.recentFailures(now), retryAt: state === "open" ? b.retryAt() : undefined };
        }
        return out;
    }
    budgetSnapshot() {
        return this.budget.snapshot(this.clock.now());
    }
    /** Route one request. Rejects with a RouterError subclass; see errors.ts. */
    route(req) {
        try {
            this.routeFor(req.task);
        }
        catch (err) {
            return Promise.reject(err);
        }
        if (req.idempotencyKey === undefined)
            return this.execute(req);
        const ns = `${req.caller}\u0000${req.idempotencyKey}`;
        const mode = this.idem.peek(ns);
        if (mode)
            this.events.emit("dedupe", { caller: req.caller, key: req.idempotencyKey, mode });
        return this.idem.run(ns, () => this.execute(req));
    }
    estimateUsage(req) {
        const inputTokens = req.inputTokens ?? (this.opts.estimateInputTokens ?? defaultEstimate)(req.input);
        return { inputTokens, outputTokens: req.maxOutputTokens ?? this.opts.defaultMaxOutputTokens ?? 512 };
    }
    timeoutFor(adapter) {
        return adapter.timeoutMs ?? this.opts.timeouts?.[adapter.id] ?? this.opts.defaultTimeoutMs ?? 30_000;
    }
    async callOnce(adapter, preq, timeoutMs, outer) {
        const ac = new AbortController();
        let handle;
        let onAbort;
        const guards = new Promise((_, reject) => {
            handle = this.clock.setTimeout(() => {
                const e = new TimeoutError(adapter.id, timeoutMs);
                ac.abort(e);
                reject(e);
            }, timeoutMs);
            if (outer) {
                onAbort = () => {
                    ac.abort(outer.reason);
                    reject(new AbortedError(outer.reason));
                };
                outer.addEventListener("abort", onAbort, { once: true });
            }
        });
        try {
            return await Promise.race([adapter.call(preq, ac.signal), guards]);
        }
        finally {
            this.clock.clearTimeout(handle);
            if (onAbort)
                outer.removeEventListener("abort", onAbort);
        }
    }
    async execute(req) {
        const requestId = `r${++this.seq}`;
        const { task, caller, signal } = req;
        const fail = (err) => {
            this.events.emit("failure", { requestId, task, caller, code: err.code ?? "error", message: err.message });
            throw err;
        };
        if (signal?.aborted)
            fail(new AbortedError(signal.reason));
        const route = this.routeFor(task);
        const policy = req.policy ?? route.policy ?? this.policy;
        const ranked = this.rank(task, policy);
        this.events.emit("route", {
            requestId,
            task,
            caller,
            policy: policyName(policy),
            order: ranked.map((r) => r.key),
            cold: ranked.filter((r) => r.cold).map((r) => r.key),
        });
        const usageEstimate = this.estimateUsage(req);
        const failures = [];
        let firstBudgetError;
        let attempts = 0;
        for (let i = 0; i < ranked.length; i++) {
            const { candidate, key } = ranked[i];
            const next = ranked[i + 1]?.key;
            const leave = (reason, message) => {
                failures.push({ candidate: key, kind: reason, message });
                this.events.emit("fallback", { requestId, from: key, to: next, reason, message });
            };
            const adapter = this.providers.get(candidate.provider);
            const breaker = this.breakerFor(candidate.provider);
            const stats = this.statsFor(task, key);
            const estimatedCost = costOf(candidate.price, usageEstimate);
            const timeoutMs = this.timeoutFor(adapter);
            if (!breaker.tryAcquire(this.clock.now())) {
                leave("breaker_open", `circuit for ${candidate.provider} is open`);
                continue;
            }
            for (let retry = 0;; retry++) {
                const reservationOrError = (() => {
                    try {
                        return this.budget.reserve(caller, estimatedCost, this.clock.now());
                    }
                    catch (err) {
                        return err;
                    }
                })();
                if (reservationOrError instanceof BudgetExceededError) {
                    breaker.release();
                    const e = reservationOrError;
                    firstBudgetError ??= e;
                    this.events.emit("budget", {
                        kind: "skip",
                        requestId,
                        caller,
                        candidate: key,
                        scope: e.scope,
                        needed: e.needed,
                        cap: e.cap,
                        spent: e.spent,
                    });
                    leave("over_budget", e.message);
                    break;
                }
                const reservation = reservationOrError;
                attempts++;
                this.events.emit("attempt", { requestId, candidate: key, attempt: retry + 1, estimatedCost, timeoutMs });
                const started = this.clock.now();
                let res;
                try {
                    res = await this.callOnce(adapter, { requestId, task, caller, model: candidate.model, input: req.input, maxOutputTokens: usageEstimate.outputTokens }, timeoutMs, signal);
                }
                catch (err) {
                    this.budget.release(reservation);
                    const kind = classifyError(err);
                    const message = err instanceof Error ? err.message : String(err);
                    if (kind === "aborted" || signal?.aborted) {
                        breaker.release();
                        return fail(err instanceof AbortedError ? err : new AbortedError(signal?.reason));
                    }
                    if (countsAgainstBreaker(kind)) {
                        stats.recordFailure();
                        breaker.onFailure(this.clock.now());
                    }
                    else {
                        breaker.release();
                    }
                    if (isRetryable(kind) && retry < this.retry.maxRetries && breaker.tryAcquire(this.clock.now())) {
                        const hint = err.retryAfterMs;
                        const delayMs = backoffDelay(retry, this.retry, this.random, typeof hint === "number" ? hint : 0);
                        this.events.emit("retry", { requestId, candidate: key, attempt: retry + 1, delayMs, kind, message });
                        try {
                            await sleep(this.clock, delayMs, signal);
                        }
                        catch (abortReason) {
                            breaker.release();
                            return fail(new AbortedError(abortReason));
                        }
                        continue;
                    }
                    leave(kind, message);
                    break;
                }
                const now = this.clock.now();
                const latencyMs = now - started;
                const usage = res.usage ?? usageEstimate;
                const cost = costOf(candidate.price, usage);
                const over = this.budget.commit(reservation, cost, now);
                if (over > 0)
                    this.events.emit("budget", { kind: "overrun", requestId, caller, candidate: key, estimated: estimatedCost, actual: cost });
                stats.recordSuccess(cost, latencyMs);
                breaker.onSuccess();
                const fallbacks = failures.length;
                this.events.emit("success", { requestId, task, caller, candidate: key, cost, latencyMs, attempts, fallbacks });
                return {
                    requestId,
                    task,
                    caller,
                    provider: candidate.provider,
                    model: candidate.model,
                    candidate: key,
                    output: res.output,
                    usage,
                    cost,
                    estimatedCost,
                    latencyMs,
                    attempts,
                    fallbacks,
                };
            }
        }
        if (attempts === 0 && firstBudgetError) {
            const e = firstBudgetError;
            this.events.emit("budget", { kind: "reject", requestId, caller, scope: e.scope, needed: e.needed, cap: e.cap, spent: e.spent });
            return fail(e);
        }
        return fail(new AllCandidatesFailedError(task, failures));
    }
}
