import { CircuitBreaker, type BreakerOptions, type BreakerState } from "./breaker.js";
import { BudgetLedger, type BudgetOptions, type BudgetSnapshot } from "./budget.js";
import { sleep, systemClock, type Clock } from "./clock.js";
import { Emitter } from "./emitter.js";
import {
  AbortedError,
  AllCandidatesFailedError,
  BudgetExceededError,
  classifyError,
  countsAgainstBreaker,
  isRetryable,
  NoRouteError,
  TimeoutError,
  type AttemptFailure,
  type ErrorKind,
} from "./errors.js";
import { CandidateStats } from "./ewma.js";
import { IdempotencyCache } from "./idempotency.js";
import { backoffDelay, type RetryOptions } from "./retry.js";

/** Static price in currency units per 1000 tokens. A single number means input and output cost the same. */
export type Price = number | { input: number; output: number };

export interface Candidate {
  provider: string;
  model: string;
  price: Price;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

export interface ProviderRequest<I = unknown> {
  requestId: string;
  task: string;
  caller: string;
  model: string;
  input: I;
  maxOutputTokens: number;
}

export interface ProviderResponse<O = unknown> {
  output: O;
  /** Real token usage. Without it the router books the pre-call estimate. */
  usage?: Usage;
}

/** One provider. `call` must honour the signal; the router aborts it on timeout. */
export interface ProviderAdapter<I = unknown, O = unknown> {
  id: string;
  call(req: ProviderRequest<I>, signal: AbortSignal): Promise<ProviderResponse<O>>;
  /** Per-provider timeout; overrides `RouterOptions.timeouts` and the default. */
  timeoutMs?: number;
}

export interface PolicyWeights {
  cost?: number;
  latency?: number;
  quality?: number;
  success?: number;
}

export type PolicyName = "cheapest" | "fastest" | "best" | "balanced";
export type Policy = PolicyName | PolicyWeights;

export const POLICIES: Record<PolicyName, Required<PolicyWeights>> = {
  cheapest: { cost: 0.7, latency: 0, quality: 0, success: 0.3 },
  fastest: { cost: 0, latency: 0.7, quality: 0, success: 0.3 },
  best: { cost: 0, latency: 0, quality: 0.7, success: 0.3 },
  balanced: { cost: 0.25, latency: 0.25, quality: 0.25, success: 0.25 },
};

export interface RouteConfig {
  candidates: Candidate[];
  policy?: Policy;
}

export interface RouterOptions<I = unknown, O = unknown> {
  providers: ProviderAdapter<I, O>[];
  /** task → ordered candidates (the order is the tie-breaker and the warmup order). */
  routes: Record<string, Candidate[] | RouteConfig>;
  /** Default ranking policy. Default "balanced". */
  policy?: Policy;
  /** EWMA smoothing for all measured scores. Default 0.2. */
  ewmaAlpha?: number;
  /** A candidate with fewer measured attempts than this is tried before the ranked ones. Default 5. */
  minSamples?: number;
  /** Quality assumed before any feedback arrives. Default 0.5. */
  priorQuality?: number;
  breaker?: BreakerOptions;
  retry?: RetryOptions;
  budget?: BudgetOptions;
  /** Default per-call timeout. Default 30 s. */
  defaultTimeoutMs?: number;
  /** Per-provider timeouts by provider id. */
  timeouts?: Record<string, number>;
  /** How long a finished idempotent result is replayed. Default 10 min. */
  idempotencyTtlMs?: number;
  /** Output tokens assumed when a request has no `maxOutputTokens`. Default 512. */
  defaultMaxOutputTokens?: number;
  /** Input token estimate. Default: characters / 4 of the input (JSON for non-strings). */
  estimateInputTokens?: (input: I) => number;
  clock?: Clock;
  /** Uniform random in [0, 1). Used only for retry jitter. */
  random?: () => number;
  /** Called when an event listener throws. Default console.error. */
  onListenerError?: (err: unknown) => void;
}

export interface RouteRequest<I = unknown> {
  task: string;
  caller: string;
  input: I;
  maxOutputTokens?: number;
  /** Known input size; skips the estimator. */
  inputTokens?: number;
  /** Same key from the same caller within the TTL returns the same result. */
  idempotencyKey?: string;
  signal?: AbortSignal;
  policy?: Policy;
}

export interface RouteResult<O = unknown> {
  requestId: string;
  task: string;
  caller: string;
  provider: string;
  model: string;
  /** "provider/model". */
  candidate: string;
  output: O;
  usage: Usage;
  cost: number;
  estimatedCost: number;
  latencyMs: number;
  /** Calls made for this request, over all candidates. */
  attempts: number;
  /** Candidates left behind before this one answered. */
  fallbacks: number;
}

export interface RankedCandidate {
  candidate: Candidate;
  key: string;
  /** Still in warmup: fewer than `minSamples` measured attempts. */
  cold: boolean;
  /** Weighted score in [0, 1]; undefined while cold. */
  score: number | undefined;
  samples: number;
  cost: number | undefined;
  latencyMs: number | undefined;
  quality: number;
  successRate: number;
  breaker: BreakerState;
}

export type SkipReason = ErrorKind | "breaker_open" | "over_budget";

export interface RouterEvents {
  route: { requestId: string; task: string; caller: string; policy: string; order: string[]; cold: string[] };
  attempt: { requestId: string; candidate: string; attempt: number; estimatedCost: number; timeoutMs: number };
  retry: { requestId: string; candidate: string; attempt: number; delayMs: number; kind: ErrorKind; message: string };
  fallback: { requestId: string; from: string; to: string | undefined; reason: SkipReason; message: string };
  breaker: { provider: string; from: BreakerState; to: BreakerState; at: number };
  budget:
    | { kind: "skip"; requestId: string; caller: string; candidate: string; scope: "caller" | "global"; needed: number; cap: number; spent: number }
    | { kind: "reject"; requestId: string; caller: string; scope: "caller" | "global"; needed: number; cap: number; spent: number }
    | { kind: "overrun"; requestId: string; caller: string; candidate: string; estimated: number; actual: number }
    | { kind: "rollover"; from: string; to: string };
  success: { requestId: string; task: string; caller: string; candidate: string; cost: number; latencyMs: number; attempts: number; fallbacks: number };
  failure: { requestId: string; task: string; caller: string; code: string; message: string };
  dedupe: { caller: string; key: string; mode: "inflight" | "cached" };
}

export const candidateKey = (c: Pick<Candidate, "provider" | "model">): string => `${c.provider}/${c.model}`;

const priceOf = (p: Price) => (typeof p === "number" ? { input: p, output: p } : p);

/** Cost of `usage` at `price` (per 1000 tokens). */
export function costOf(price: Price, usage: Usage): number {
  const p = priceOf(price);
  return (usage.inputTokens * p.input + usage.outputTokens * p.output) / 1000;
}

function defaultEstimate(input: unknown): number {
  const text = typeof input === "string" ? input : (JSON.stringify(input) ?? "");
  return Math.ceil(text.length / 4);
}

const policyWeights = (p: Policy): Required<PolicyWeights> =>
  typeof p === "string" ? POLICIES[p] : { cost: p.cost ?? 0, latency: p.latency ?? 0, quality: p.quality ?? 0, success: p.success ?? 0 };

const policyName = (p: Policy): string =>
  typeof p === "string"
    ? p
    : Object.entries(policyWeights(p))
        .map(([k, v]) => `${k}:${v}`)
        .join(",");

/** Lower is better: min/value, with 0 = best and unknown = worst. */
function lowerBetter(value: number | undefined, min: number): number {
  if (value === undefined) return 0;
  if (value <= 0) return 1;
  return min <= 0 ? 0 : min / value;
}

export class Router<I = unknown, O = unknown> {
  readonly budget: BudgetLedger;
  private readonly events: Emitter<RouterEvents>;
  private readonly clock: Clock;
  private readonly random: () => number;
  private readonly providers = new Map<string, ProviderAdapter<I, O>>();
  private readonly routes = new Map<string, RouteConfig>();
  private readonly stats = new Map<string, CandidateStats>();
  private readonly breakers = new Map<string, CircuitBreaker>();
  private readonly idem: IdempotencyCache<RouteResult<O>>;
  private readonly retry: Required<RetryOptions>;
  private readonly alpha: number;
  private readonly minSamples: number;
  private readonly priorQuality: number;
  private readonly policy: Policy;
  private seq = 0;

  constructor(private readonly opts: RouterOptions<I, O>) {
    this.clock = opts.clock ?? systemClock;
    this.random = opts.random ?? Math.random;
    this.events = new Emitter<RouterEvents>(opts.onListenerError);
    this.alpha = opts.ewmaAlpha ?? 0.2;
    if (!(this.alpha > 0 && this.alpha <= 1)) throw new RangeError(`ewmaAlpha must be in (0, 1], got ${this.alpha}`);
    this.minSamples = opts.minSamples ?? 5;
    this.priorQuality = opts.priorQuality ?? 0.5;
    this.policy = opts.policy ?? "balanced";
    this.retry = { maxRetries: 2, baseDelayMs: 250, maxDelayMs: 4000, ...opts.retry };
    for (const p of opts.providers) {
      if (this.providers.has(p.id)) throw new Error(`duplicate provider "${p.id}"`);
      this.providers.set(p.id, p);
    }
    for (const [task, r] of Object.entries(opts.routes)) {
      const cfg: RouteConfig = Array.isArray(r) ? { candidates: r } : r;
      if (cfg.candidates.length === 0) throw new Error(`route "${task}" has no candidates`);
      for (const c of cfg.candidates) {
        if (!this.providers.has(c.provider)) throw new Error(`route "${task}" uses unknown provider "${c.provider}"`);
        this.breakerFor(c.provider);
      }
      this.routes.set(task, cfg);
    }
    this.budget = new BudgetLedger(opts.budget, (from, to) => this.events.emit("budget", { kind: "rollover", from, to }));
    this.idem = new IdempotencyCache<RouteResult<O>>(opts.idempotencyTtlMs ?? 600_000, () => this.clock.now());
  }

  on<K extends keyof RouterEvents>(type: K, fn: (e: RouterEvents[K]) => void): () => void {
    return this.events.on(type, fn);
  }

  off<K extends keyof RouterEvents>(type: K, fn: (e: RouterEvents[K]) => void): void {
    this.events.off(type, fn);
  }

  private breakerFor(provider: string): CircuitBreaker {
    let b = this.breakers.get(provider);
    if (!b) {
      b = new CircuitBreaker(provider, this.opts.breaker, (from, to) =>
        this.events.emit("breaker", { provider, from, to, at: this.clock.now() }),
      );
      this.breakers.set(provider, b);
    }
    return b;
  }

  private statsFor(task: string, key: string): CandidateStats {
    const id = `${task}\u0000${key}`;
    let s = this.stats.get(id);
    if (!s) {
      s = new CandidateStats(this.alpha);
      this.stats.set(id, s);
    }
    return s;
  }

  private routeFor(task: string): RouteConfig {
    const r = this.routes.get(task);
    if (!r) throw new NoRouteError(task);
    return r;
  }

  /** Candidates of `task` in the order the next request would try them. */
  rank(task: string, policy?: Policy): RankedCandidate[] {
    const route = this.routeFor(task);
    const w = policyWeights(policy ?? route.policy ?? this.policy);
    const now = this.clock.now();
    const rows = route.candidates.map((candidate, index): RankedCandidate & { index: number } => {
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
    const minOf = (vals: (number | undefined)[]) => Math.min(...vals.filter((v): v is number => v !== undefined));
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
      if (a.cold !== b.cold) return a.cold ? -1 : 1;
      if (!a.cold && a.score !== b.score) return b.score! - a.score!;
      return a.index - b.index;
    });
    return rows.map(({ index: _index, ...r }) => r);
  }

  /** Report how good an answer was, 0 (useless) to 1 (perfect). Feeds the quality score. */
  feedback(result: Pick<RouteResult, "task" | "candidate">, quality: number): void {
    this.routeFor(result.task);
    this.statsFor(result.task, result.candidate).recordQuality(quality);
  }

  breakerStates(): Record<string, { state: BreakerState; recentFailures: number; retryAt: number | undefined }> {
    const now = this.clock.now();
    const out: Record<string, { state: BreakerState; recentFailures: number; retryAt: number | undefined }> = {};
    for (const [id, b] of this.breakers) {
      const state = b.state(now);
      out[id] = { state, recentFailures: b.recentFailures(now), retryAt: state === "open" ? b.retryAt() : undefined };
    }
    return out;
  }

  budgetSnapshot(): BudgetSnapshot {
    return this.budget.snapshot(this.clock.now());
  }

  /** Route one request. Rejects with a RouterError subclass; see errors.ts. */
  route(req: RouteRequest<I>): Promise<RouteResult<O>> {
    try {
      this.routeFor(req.task);
    } catch (err) {
      return Promise.reject(err);
    }
    if (req.idempotencyKey === undefined) return this.execute(req);
    const ns = `${req.caller}\u0000${req.idempotencyKey}`;
    const mode = this.idem.peek(ns);
    if (mode) this.events.emit("dedupe", { caller: req.caller, key: req.idempotencyKey, mode });
    return this.idem.run(ns, () => this.execute(req));
  }

  private estimateUsage(req: RouteRequest<I>): Usage {
    const inputTokens = req.inputTokens ?? (this.opts.estimateInputTokens ?? defaultEstimate)(req.input);
    return { inputTokens, outputTokens: req.maxOutputTokens ?? this.opts.defaultMaxOutputTokens ?? 512 };
  }

  private timeoutFor(adapter: ProviderAdapter<I, O>): number {
    return adapter.timeoutMs ?? this.opts.timeouts?.[adapter.id] ?? this.opts.defaultTimeoutMs ?? 30_000;
  }

  private async callOnce(
    adapter: ProviderAdapter<I, O>,
    preq: ProviderRequest<I>,
    timeoutMs: number,
    outer: AbortSignal | undefined,
  ): Promise<ProviderResponse<O>> {
    const ac = new AbortController();
    let handle: unknown;
    let onAbort: (() => void) | undefined;
    const guards = new Promise<never>((_, reject) => {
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
    } finally {
      this.clock.clearTimeout(handle);
      if (onAbort) outer!.removeEventListener("abort", onAbort);
    }
  }

  private async execute(req: RouteRequest<I>): Promise<RouteResult<O>> {
    const requestId = `r${++this.seq}`;
    const { task, caller, signal } = req;
    const fail = (err: Error & { code?: string }): never => {
      this.events.emit("failure", { requestId, task, caller, code: err.code ?? "error", message: err.message });
      throw err;
    };
    if (signal?.aborted) fail(new AbortedError(signal.reason));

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
    const failures: AttemptFailure[] = [];
    let firstBudgetError: BudgetExceededError | undefined;
    let attempts = 0;

    for (let i = 0; i < ranked.length; i++) {
      const { candidate, key } = ranked[i]!;
      const next = ranked[i + 1]?.key;
      const leave = (reason: SkipReason, message: string) => {
        failures.push({ candidate: key, kind: reason, message });
        this.events.emit("fallback", { requestId, from: key, to: next, reason, message });
      };
      const adapter = this.providers.get(candidate.provider)!;
      const breaker = this.breakerFor(candidate.provider);
      const stats = this.statsFor(task, key);
      const estimatedCost = costOf(candidate.price, usageEstimate);
      const timeoutMs = this.timeoutFor(adapter);

      if (!breaker.tryAcquire(this.clock.now())) {
        leave("breaker_open", `circuit for ${candidate.provider} is open`);
        continue;
      }

      for (let retry = 0; ; retry++) {
        const reservationOrError = (() => {
          try {
            return this.budget.reserve(caller, estimatedCost, this.clock.now());
          } catch (err) {
            return err as BudgetExceededError;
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
        let res: ProviderResponse<O>;
        try {
          res = await this.callOnce(
            adapter,
            { requestId, task, caller, model: candidate.model, input: req.input, maxOutputTokens: usageEstimate.outputTokens },
            timeoutMs,
            signal,
          );
        } catch (err) {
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
          } else {
            breaker.release();
          }
          if (isRetryable(kind) && retry < this.retry.maxRetries && breaker.tryAcquire(this.clock.now())) {
            const hint = (err as { retryAfterMs?: unknown }).retryAfterMs;
            const delayMs = backoffDelay(retry, this.retry, this.random, typeof hint === "number" ? hint : 0);
            this.events.emit("retry", { requestId, candidate: key, attempt: retry + 1, delayMs, kind, message });
            try {
              await sleep(this.clock, delayMs, signal);
            } catch (abortReason) {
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
        if (over > 0) this.events.emit("budget", { kind: "overrun", requestId, caller, candidate: key, estimated: estimatedCost, actual: cost });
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
