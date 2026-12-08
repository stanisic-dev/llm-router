import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AbortedError,
  AllCandidatesFailedError,
  BudgetExceededError,
  candidateKey,
  costOf,
  FakeProvider,
  ManualClock,
  NoRouteError,
  ProviderError,
  Router,
  type Candidate,
  type ProviderAdapter,
  type RouterEvents,
  type RouterOptions,
} from "../src/index.js";

const near = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const T0 = Date.UTC(2026, 0, 10, 12);

/** Run the fake clock until nothing is pending, then hand back the promise (rejections stay observable). */
async function settle<T>(clock: ManualClock, p: Promise<T>): Promise<T> {
  p.catch(() => {});
  await clock.runAll();
  return p;
}

function setup(over: Partial<RouterOptions<string, string>> = {}, n = 3) {
  const clock = new ManualClock(T0);
  const fakes = Array.from({ length: n }, (_, i) => new FakeProvider({ id: `p${i}`, clock, latencyMs: 100 * (i + 1) }));
  const cands: Candidate[] = fakes.map((f, i) => ({ provider: f.id, model: `m${i}`, price: { input: 1 * (i + 1), output: 2 * (i + 1) } }));
  const router = new Router<string, string>({
    providers: fakes,
    routes: { chat: cands },
    clock,
    random: () => 0.5,
    minSamples: 0,
    ...over,
  });
  const log: { type: keyof RouterEvents; e: unknown }[] = [];
  for (const t of ["route", "attempt", "retry", "fallback", "breaker", "budget", "success", "failure", "dedupe"] as const) {
    router.on(t, (e) => log.push({ type: t, e }));
  }
  const run = <T>(p: Promise<T>) => settle(clock, p);
  const types = () => log.map((l) => l.type);
  const of = <K extends keyof RouterEvents>(t: K) => log.filter((l) => l.type === t).map((l) => l.e as RouterEvents[K]);
  return { clock, fakes, cands, router, log, run, types, of };
}

const req = (input = "x".repeat(400), extra: object = {}) => ({ task: "chat", caller: "app", input, maxOutputTokens: 100, ...extra });

test("routes to the first candidate and books the real cost", async () => {
  const { router, run, types, clock, of } = setup();
  const r = await run(router.route(req()));
  assert.equal(r.candidate, "p0/m0");
  assert.equal(r.provider, "p0");
  assert.equal(r.model, "m0");
  assert.equal(r.output, "p0/m0 answered 400 chars");
  assert.deepEqual(r.usage, { inputTokens: 100, outputTokens: 100 });
  near(r.cost, (100 * 1 + 100 * 2) / 1000);
  near(r.estimatedCost, r.cost);
  assert.equal(r.latencyMs, 100);
  assert.equal(r.attempts, 1);
  assert.equal(r.fallbacks, 0);
  assert.equal(clock.now(), T0 + 100);
  assert.deepEqual(types(), ["route", "attempt", "success"]);
  assert.deepEqual(of("route")[0]!.order, ["p0/m0", "p1/m1", "p2/m2"]);
  assert.equal(of("route")[0]!.policy, "balanced");
  near(router.budgetSnapshot().callers.app!.spent, 0.3);
});

test("constructor validation and unknown tasks", async () => {
  const p = new FakeProvider({ id: "a" });
  const c = { provider: "a", model: "m", price: 1 };
  assert.throws(() => new Router({ providers: [p, p], routes: {} }), /duplicate provider/);
  assert.throws(() => new Router({ providers: [p], routes: { t: [] } }), /no candidates/);
  assert.throws(() => new Router({ providers: [p], routes: { t: [{ ...c, provider: "zz" }] } }), /unknown provider "zz"/);
  assert.throws(() => new Router({ providers: [p], routes: { t: [c] }, ewmaAlpha: 0 }), RangeError);
  const r = new Router({ providers: [p], routes: { t: { candidates: [c], policy: "cheapest" } } });
  await assert.rejects(r.route({ task: "nope", caller: "x", input: "" }), NoRouteError);
  assert.throws(() => r.rank("nope"), NoRouteError);
  assert.throws(() => r.feedback({ task: "nope", candidate: "a/m" }, 1), NoRouteError);
  assert.equal(candidateKey(c), "a/m");
  assert.equal(costOf(2, { inputTokens: 500, outputTokens: 500 }), 2);
});

test("retries a retryable failure on the same candidate with backoff", async () => {
  const { router, fakes, run, of, clock } = setup({ retry: { maxRetries: 2, baseDelayMs: 200, maxDelayMs: 5000 } });
  fakes[0]!.failNext = 2;
  const r = await run(router.route(req()));
  assert.equal(r.candidate, "p0/m0");
  assert.equal(r.attempts, 3);
  const retries = of("retry");
  assert.deepEqual(
    retries.map((x) => [x.attempt, x.delayMs, x.kind]),
    [
      [1, 100, "server"], // 0.5 · 200
      [2, 200, "server"], // 0.5 · 400
    ],
  );
  // 30 ms error + 100 + 30 + 200 + 100 ms answer
  assert.equal(clock.now(), T0 + 460);
  assert.equal(r.latencyMs, 100);
  assert.equal(fakes[0]!.calls, 3);
});

test("rate limit: the retry-after hint is a floor for the backoff", async () => {
  const { router, fakes, run, of } = setup({ minSamples: 1000, retry: { maxRetries: 1 } });
  fakes[0]!.mode = "rate_limited";
  const r = await run(router.route(req()));
  assert.equal(of("retry")[0]!.delayMs, 1000);
  assert.equal(of("retry")[0]!.kind, "rate_limit");
  assert.equal(r.candidate, "p1/m1");
  assert.equal(of("fallback")[0]!.reason, "rate_limit");
});

test("falls back when a candidate keeps failing, and says why", async () => {
  const { router, fakes, run, of } = setup({ minSamples: 1000, retry: { maxRetries: 0 } });
  fakes[0]!.mode = "outage";
  const r = await run(router.route(req()));
  assert.equal(r.candidate, "p1/m1");
  assert.equal(r.fallbacks, 1);
  assert.equal(r.attempts, 2);
  const fb = of("fallback")[0]!;
  assert.equal(fb.from, "p0/m0");
  assert.equal(fb.to, "p1/m1");
  assert.equal(fb.reason, "server");
  assert.match(fb.message, /503/);
});

test("client errors are not retried and do not hurt the breaker", async () => {
  const clock = new ManualClock(T0);
  let calls = 0;
  const bad: ProviderAdapter<string, string> = {
    id: "bad",
    async call() {
      calls++;
      throw Object.assign(new Error("400 context too long"), { status: 400 });
    },
  };
  const good = new FakeProvider({ id: "good", clock });
  const router = new Router<string, string>({
    providers: [bad, good],
    routes: { t: [{ provider: "bad", model: "x", price: 1 }, { provider: "good", model: "y", price: 1 }] },
    clock,
    breaker: { failureThreshold: 1 },
  });
  const p = router.route({ task: "t", caller: "c", input: "hi" });
  p.catch(() => {});
  await clock.runAll();
  const r = await p;
  assert.equal(r.candidate, "good/y");
  assert.equal(calls, 1);
  assert.equal(router.breakerStates().bad!.state, "closed");
  assert.equal(router.rank("t").find((x) => x.key === "bad/x")!.samples, 0);
});

test("timeout: a slow provider is aborted and the next one answers", async () => {
  const { router, fakes, run, of, clock } = setup({ minSamples: 1000, retry: { maxRetries: 0 }, timeouts: { p0: 1000 } });
  fakes[0]!.mode = "slow";
  let sawAbort = false;
  const orig = fakes[0]!.call.bind(fakes[0]!);
  fakes[0]!.call = (r, signal) => {
    signal.addEventListener("abort", () => (sawAbort = signal.reason instanceof Error && /within 1000 ms/.test(signal.reason.message)));
    return orig(r, signal);
  };
  const r = await run(router.route(req()));
  assert.equal(r.candidate, "p1/m1");
  assert.equal(of("attempt")[0]!.timeoutMs, 1000);
  assert.equal(of("fallback")[0]!.reason, "timeout");
  assert.ok(sawAbort, "provider saw the abort");
  assert.equal(clock.now(), T0 + 1000 + 200);
});

test("timeout: an adapter that ignores the signal still cannot hold the request", async () => {
  const clock = new ManualClock(T0);
  const stuck: ProviderAdapter<string, string> = { id: "stuck", timeoutMs: 50, call: () => new Promise(() => {}) };
  const ok = new FakeProvider({ id: "ok", clock, latencyMs: 10 });
  const router = new Router<string, string>({
    providers: [stuck, ok],
    routes: { t: [{ provider: "stuck", model: "a", price: 0 }, { provider: "ok", model: "b", price: 0 }] },
    clock,
    retry: { maxRetries: 0 },
    defaultTimeoutMs: 99_999,
  });
  const p = router.route({ task: "t", caller: "c", input: "" });
  p.catch(() => {});
  await clock.runAll();
  assert.equal((await p).candidate, "ok/b");
  assert.equal(clock.now(), T0 + 60);
});

test("all candidates failing gives a typed error with every reason", async () => {
  const { router, fakes, run, of } = setup({ minSamples: 1000, retry: { maxRetries: 0 } });
  fakes[0]!.mode = "outage";
  fakes[1]!.mode = "rate_limited";
  fakes[2]!.call = async () => {
    throw new Error("socket hang up");
  };
  const err = await run(router.route(req())).catch((e: unknown) => e);
  assert.ok(err instanceof AllCandidatesFailedError);
  assert.equal(err.code, "all_failed");
  assert.deepEqual(
    err.failures.map((f) => [f.candidate, f.kind]),
    [
      ["p0/m0", "server"],
      ["p1/m1", "rate_limit"],
      ["p2/m2", "unknown"],
    ],
  );
  assert.equal(of("fallback").at(-1)!.to, undefined);
  assert.equal(of("failure")[0]!.code, "all_failed");
});

test("breaker: opens after N failures, skips the provider, probes after the cooldown and closes again", async () => {
  const { router, fakes, run, of, clock } = setup({ minSamples: 1000,     retry: { maxRetries: 0 },
    breaker: { failureThreshold: 2, windowMs: 10_000, cooldownMs: 5_000 },
  });
  fakes[0]!.mode = "outage";
  await run(router.route(req()));
  assert.equal(router.breakerStates().p0!.state, "closed");
  assert.equal(router.breakerStates().p0!.recentFailures, 1);
  await run(router.route(req()));
  const st = router.breakerStates().p0!;
  assert.equal(st.state, "open");
  assert.equal(st.retryAt, clock.now() - 200 + 5_000);
  assert.deepEqual(of("breaker").map((b) => `${b.provider}:${b.from}>${b.to}`), ["p0:closed>open"]);

  const callsBefore = fakes[0]!.calls;
  const r = await run(router.route(req()));
  assert.equal(fakes[0]!.calls, callsBefore, "open breaker: provider not called");
  assert.equal(r.candidate, "p1/m1");
  assert.equal(of("fallback").at(-1)!.reason, "breaker_open");

  fakes[0]!.mode = "ok";
  await clock.advance(5_000);
  assert.equal(router.breakerStates().p0!.state, "half-open");
  const probe = await run(router.route(req()));
  assert.equal(probe.candidate, "p0/m0");
  assert.equal(router.breakerStates().p0!.state, "closed");
  assert.deepEqual(of("breaker").map((b) => `${b.from}>${b.to}`), ["closed>open", "open>half-open", "half-open>closed"]);
});

test("breaker: a failed probe re-opens it; only one probe at a time", async () => {
  const { router, fakes, run, clock, of } = setup({ minSamples: 1000,     retry: { maxRetries: 0 },
    breaker: { failureThreshold: 1, cooldownMs: 1_000 },
  });
  fakes[0]!.mode = "outage";
  await run(router.route(req()));
  await clock.advance(1_000);
  // two requests at once in half-open: only the first may probe
  const a = router.route(req());
  const b = router.route(req());
  b.catch(() => {});
  await clock.runAll();
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(ra.candidate, "p1/m1"); // probe failed, fell back
  assert.equal(rb.candidate, "p1/m1");
  assert.equal(fakes[0]!.calls, 2, "exactly one probe call");
  assert.equal(router.breakerStates().p0!.state, "open");
  assert.deepEqual(
    of("breaker").map((x) => `${x.from}>${x.to}`),
    ["closed>open", "open>half-open", "half-open>open"],
  );
});

test("breaker opening in the middle of retries stops retrying and falls back", async () => {
  const { router, fakes, run, of } = setup({ minSamples: 1000, retry: { maxRetries: 5 }, breaker: { failureThreshold: 2 } });
  fakes[0]!.mode = "outage";
  const r = await run(router.route(req()));
  assert.equal(fakes[0]!.calls, 2);
  assert.equal(of("retry").length, 1);
  assert.equal(r.candidate, "p1/m1");
});

test("budget: skip, reject and the typed error", async () => {
  const { router, run, of } = setup({ budget: { callerDailyCaps: { app: 0.7 } } });
  await run(router.route(req())); // p0: 0.3 → 0.4 left
  await run(router.route(req("x".repeat(40)))); // p0 small request: (10·1 + 100·2)/1000 = 0.21 → 0.19 left
  const err = await run(router.route(req())).catch((e: unknown) => e);
  assert.ok(err instanceof BudgetExceededError);
  assert.equal(err.scope, "caller");
  assert.equal(err.caller, "app");
  near(err.cap, 0.7);
  near(err.spent, 0.51);
  near(err.needed, 0.3);
  assert.deepEqual(
    of("budget").map((b) => b.kind),
    ["skip", "skip", "skip", "reject"],
  );
  assert.equal(of("failure").at(-1)!.code, "budget_exceeded");
  // another caller is not affected
  const other = await run(router.route(req("x".repeat(400), { caller: "batch" })));
  assert.equal(other.candidate, "p0/m0");
});

test("budget: over the cap on the first choice falls to a cheaper candidate", async () => {
  const clock = new ManualClock(T0);
  const big = new FakeProvider({ id: "big", clock });
  const small = new FakeProvider({ id: "small", clock });
  const router = new Router<string, string>({
    providers: [big, small],
    routes: { t: [{ provider: "big", model: "xl", price: 10 }, { provider: "small", model: "s", price: 0.1 }] },
    clock,
    minSamples: 0,
    budget: { defaultCallerDailyCap: 1 },
  });
  const skips: string[] = [];
  router.on("budget", (b) => skips.push(b.kind === "skip" ? `${b.candidate}:${b.scope}` : b.kind));
  const p = router.route({ task: "t", caller: "u", input: "y".repeat(400), maxOutputTokens: 100 });
  p.catch(() => {});
  await clock.runAll();
  const r = await p;
  assert.equal(r.candidate, "small/s");
  assert.equal(big.calls, 0);
  assert.deepEqual(skips, ["big/xl:caller"]);
});

test("budget: the global cap applies across callers; overrun is reported; the day rolls over", async () => {
  const clock = new ManualClock(Date.UTC(2026, 0, 10, 22, 30)); // 23:30 in Berlin
  const p = new FakeProvider({ id: "p", clock, outputTokens: 1000 });
  const router = new Router<string, string>({
    providers: [p],
    routes: { t: [{ provider: "p", model: "m", price: 1 }] },
    clock,
    budget: { globalDailyCap: 1.5, timeZone: "Europe/Berlin" },
    defaultMaxOutputTokens: 1000,
  });
  const ev: string[] = [];
  router.on("budget", (b) => ev.push(b.kind === "rollover" ? `rollover ${b.from}>${b.to}` : b.kind));
  const go = async (caller: string, maxOutputTokens?: number) => {
    const pr = router.route({ task: "t", caller, input: "", maxOutputTokens });
    pr.catch(() => {});
    await clock.runAll();
    return pr;
  };
  // estimate 0.1 (100 tokens), real usage 0.1 → fine
  await go("a", 100);
  // no maxOutputTokens: estimate 1.0 with the default; fits (1.1 ≤ 1.5)
  await go("b");
  const err = await go("c").catch((e: unknown) => e);
  assert.ok(err instanceof BudgetExceededError);
  assert.equal(err.scope, "global");
  // provider answers with more tokens than estimated → overrun event
  const over = new FakeProvider({ id: "q", clock, outputTokens: 1000 });
  const r2 = new Router<string, string>({ providers: [over], routes: { t: [{ provider: "q", model: "m", price: 1 }] }, clock });
  const kinds: string[] = [];
  r2.on("budget", (b) => kinds.push(b.kind));
  over.call = async () => ({ output: "long", usage: { inputTokens: 0, outputTokens: 3000 } });
  const pr = r2.route({ task: "t", caller: "z", input: "", maxOutputTokens: 1000 });
  pr.catch(() => {});
  await clock.runAll();
  near((await pr).cost, 3);
  assert.deepEqual(kinds, ["overrun"]);
  // midnight in Berlin
  await clock.advance(31 * 60_000);
  const after = await go("c");
  assert.equal(after.candidate, "p/m");
  assert.deepEqual(ev, ["skip", "reject", "rollover 2026-01-10>2026-01-11"]);
  assert.equal(router.budgetSnapshot().day, "2026-01-11");
});

test("missing usage books the estimate; custom and default token estimators", async () => {
  const clock = new ManualClock(T0);
  const p: ProviderAdapter<unknown, string> = { id: "p", call: async () => ({ output: "ok" }) };
  const r1 = new Router<unknown, string>({ providers: [p], routes: { t: [{ provider: "p", model: "m", price: 1 }] }, clock });
  const a = await r1.route({ task: "t", caller: "c", input: { messages: ["a".repeat(38)] }, maxOutputTokens: 0 });
  // JSON is {"messages":["aaa…"]} = 54 chars → 14 tokens
  assert.deepEqual(a.usage, { inputTokens: 14, outputTokens: 0 });
  const b = await r1.route({ task: "t", caller: "c", input: undefined, inputTokens: 7 });
  assert.deepEqual(b.usage, { inputTokens: 7, outputTokens: 512 });
  const c = await r1.route({ task: "t", caller: "c", input: undefined });
  assert.equal(c.usage.inputTokens, 0);
  const r2 = new Router<unknown, string>({
    providers: [p],
    routes: { t: [{ provider: "p", model: "m", price: 1 }] },
    clock,
    estimateInputTokens: () => 1000,
  });
  near((await r2.route({ task: "t", caller: "c", input: "x", maxOutputTokens: 0 })).cost, 1);
});

test("warmup: candidates under minSamples are tried first, in table order", async () => {
  const { router, run, of } = setup({ minSamples: 2, policy: "cheapest" });
  // healthy providers: the first cold candidate answers until it is warm, then the next cold one
  const picks: string[] = [];
  for (let i = 0; i < 6; i++) picks.push((await run(router.route(req()))).candidate);
  assert.deepEqual(picks.slice(0, 2), ["p0/m0", "p0/m0"]);
  // p0 is warm now; p1 and p2 are still cold, so they come first
  assert.deepEqual(picks.slice(2, 4), ["p1/m1", "p1/m1"]);
  assert.deepEqual(picks.slice(4, 6), ["p2/m2", "p2/m2"]);
  // everybody warm → cheapest wins
  assert.equal((await run(router.route(req()))).candidate, "p0/m0");
  assert.deepEqual(of("route")[2]!.cold, ["p1/m1", "p2/m2"]);
  assert.deepEqual(of("route")[6]!.cold, []);
});

test("ranking: scores follow the policy weights exactly", async () => {
  const { router, run } = setup({ minSamples: 1 });
  for (let i = 0; i < 3; i++) await run(router.route(req())); // warm all three (p0 then p1 then p2)
  // costs 0.3 / 0.6 / 0.9, latencies 100 / 200 / 300, quality prior 0.5, success 1
  const cheap = router.rank("chat", "cheapest");
  assert.deepEqual(cheap.map((c) => c.key), ["p0/m0", "p1/m1", "p2/m2"]);
  near(cheap[0]!.score!, 0.7 * 1 + 0.3);
  near(cheap[1]!.score!, 0.7 * 0.5 + 0.3);
  near(cheap[2]!.score!, 0.7 * (1 / 3) + 0.3);
  const bal = router.rank("chat");
  near(bal[1]!.score!, (0.5 + 0.5 + 0.5 + 1) / 4);
  // quality feedback can flip "best"
  router.feedback({ task: "chat", candidate: "p2/m2" }, 1);
  router.feedback({ task: "chat", candidate: "p0/m0" }, 0.2);
  const best = router.rank("chat", "best");
  assert.equal(best[0]!.key, "p2/m2");
  near(best[0]!.score!, 0.7 * 1 + 0.3);
  near(best.at(-1)!.score!, 0.7 * 0.2 + 0.3);
  // custom weights; zero weights fall back to table order
  assert.equal(router.rank("chat", { latency: 1 })[0]!.key, "p0/m0");
  assert.deepEqual(router.rank("chat", {}).map((c) => c.key), ["p0/m0", "p1/m1", "p2/m2"]);
  assert.ok(router.rank("chat", {}).every((c) => c.score === 0));
  assert.equal(router.rank("chat")[0]!.breaker, "closed");
});

test("ranking: success rate pulls a failing candidate down; zero cost and unmeasured values", async () => {
  const clock = new ManualClock(T0);
  const flaky = new FakeProvider({ id: "flaky", clock, latencyMs: 10 });
  const free = new FakeProvider({ id: "free", clock, latencyMs: 50 });
  const router = new Router<string, string>({
    providers: [flaky, free],
    routes: { t: [{ provider: "flaky", model: "a", price: 0.001 }, { provider: "free", model: "b", price: 0 }] },
    clock,
    minSamples: 1,
    ewmaAlpha: 0.5,
    retry: { maxRetries: 0 },
    breaker: { failureThreshold: 100 },
    policy: "fastest",
  });
  const go = async () => {
    const p = router.route({ task: "t", caller: "c", input: "z" });
    p.catch(() => {});
    await clock.runAll();
    return p;
  };
  flaky.failNext = 1;
  await go(); // flaky fails (sample, no latency), free answers
  let r = router.rank("t");
  const fl = r.find((x) => x.key === "flaky/a")!;
  assert.equal(fl.latencyMs, undefined);
  assert.equal(fl.successRate, 0);
  assert.equal(r[0]!.key, "free/b");
  near(fl.score!, 0); // unknown latency counts as worst
  await go();
  // cheapest: free costs 0 → normalised 1
  r = router.rank("t", "cheapest");
  assert.equal(r[0]!.key, "free/b");
  near(r[0]!.score!, 1);
  // flaky recovers: success EWMA climbs 0 → 0.5 → 0.75
  router.feedback({ task: "t", candidate: "flaky/a" }, 0.5);
  const p = router.route({ task: "t", caller: "c", input: "z", policy: { success: 1, latency: 0.0001 } });
  p.catch(() => {});
  await clock.runAll();
  assert.equal((await p).candidate, "free/b");
});

test("idempotency: concurrent duplicates coalesce into one call; replay within the TTL; per caller", async () => {
  const { router, fakes, clock, of } = setup({ idempotencyTtlMs: 60_000 });
  const a = router.route(req("x".repeat(400), { idempotencyKey: "job-1" }));
  const b = router.route(req("x".repeat(400), { idempotencyKey: "job-1" }));
  assert.equal(a, b);
  await clock.runAll();
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(ra, rb);
  assert.equal(fakes[0]!.calls, 1);
  const c = await router.route(req("x".repeat(400), { idempotencyKey: "job-1" }));
  assert.equal(c.requestId, ra.requestId);
  assert.deepEqual(of("dedupe").map((d) => d.mode), ["inflight", "cached"]);
  // same key, other caller: separate
  const d = router.route(req("x".repeat(400), { idempotencyKey: "job-1", caller: "other" }));
  d.catch(() => {});
  await clock.runAll();
  assert.notEqual((await d).requestId, ra.requestId);
  // after the TTL it runs again
  await clock.advance(60_000);
  const e = router.route(req("x".repeat(400), { idempotencyKey: "job-1" }));
  e.catch(() => {});
  await clock.runAll();
  assert.notEqual((await e).requestId, ra.requestId);
  near(router.budgetSnapshot().callers.app!.spent, 0.6, 1e-9);
});

test("idempotency: a failed request is not stored", async () => {
  const { router, fakes, run } = setup({ retry: { maxRetries: 0 } }, 1);
  fakes[0]!.mode = "outage";
  await assert.rejects(run(router.route(req("q", { idempotencyKey: "k" }))), AllCandidatesFailedError);
  fakes[0]!.mode = "ok";
  const r = await run(router.route(req("q", { idempotencyKey: "k" })));
  assert.equal(r.candidate, "p0/m0");
});

test("abort: before the start, during a call, and during backoff", async () => {
  const { router, fakes, clock, of } = setup({ retry: { maxRetries: 3, baseDelayMs: 1000 } });
  const ac0 = new AbortController();
  ac0.abort();
  await assert.rejects(router.route(req("x", { signal: ac0.signal })), AbortedError);

  const ac1 = new AbortController();
  const p1 = router.route(req("x", { signal: ac1.signal }));
  await clock.advance(50);
  ac1.abort(new Error("user closed the tab"));
  await assert.rejects(p1, /user closed the tab/);
  assert.equal(router.breakerStates().p0!.recentFailures, 0);

  fakes[0]!.failNext = 1;
  const ac2 = new AbortController();
  const p2 = router.route(req("x", { signal: ac2.signal }));
  await clock.advance(40); // the 503 came back, now sleeping 500 ms
  assert.equal(of("retry").length, 1);
  ac2.abort(new Error("stop retrying"));
  await assert.rejects(p2, /stop retrying/);
  assert.equal(of("failure").filter((f) => f.code === "aborted").length, 3);
  assert.equal(fakes[0]!.calls, 2);
});

test("abort: an adapter that throws an abort-ish error after the caller aborted", async () => {
  const clock = new ManualClock(T0);
  const ac = new AbortController();
  const p: ProviderAdapter<string, string> = {
    id: "p",
    call: async () => {
      ac.abort();
      throw new Error("aborted by fetch");
    },
  };
  const router = new Router<string, string>({ providers: [p], routes: { t: [{ provider: "p", model: "m", price: 1 }] }, clock });
  await assert.rejects(router.route({ task: "t", caller: "c", input: "", signal: ac.signal }), AbortedError);
});

test("a listener that throws is reported and does not break routing", async () => {
  const errors: unknown[] = [];
  const { router, run } = setup({ onListenerError: (e) => errors.push(e) });
  const off = router.on("success", () => {
    throw new Error("logger down");
  });
  const r = await run(router.route(req()));
  assert.equal(r.candidate, "p0/m0");
  assert.equal(errors.length, 1);
  off();
  const fn = () => {
    throw new Error("x");
  };
  router.on("route", fn);
  router.off("route", fn);
  await run(router.route(req()));
  assert.equal(errors.length, 1);
});

test("per-route and per-request policy, and a custom provider error object", async () => {
  const clock = new ManualClock(T0);
  const fast = new FakeProvider({ id: "fast", clock, latencyMs: 10 });
  const cheap = new FakeProvider({ id: "cheap", clock, latencyMs: 500 });
  let n = 0;
  const odd: ProviderAdapter<string, string> = {
    id: "odd",
    call: async () => {
      n++;
      throw new ProviderError("server", "custom", { status: 500, retryAfterMs: 5 });
    },
  };
  const router = new Router<string, string>({
    providers: [fast, cheap, odd],
    routes: {
      t: {
        candidates: [{ provider: "fast", model: "f", price: 5 }, { provider: "cheap", model: "c", price: 0.5 }],
        policy: "cheapest",
      },
      o: [{ provider: "odd", model: "o", price: 1 }],
    },
    clock,
    minSamples: 1,
    retry: { maxRetries: 1, baseDelayMs: 1 },
    random: () => 0,
  });
  const go = async (task: string, policy?: "fastest") => {
    const p = router.route({ task, caller: "c", input: "z", policy });
    p.catch(() => {});
    await clock.runAll();
    return p;
  };
  await go("t");
  await go("t"); // fast warm, cheap cold → cheap
  assert.equal((await go("t")).candidate, "cheap/c");
  assert.equal((await go("t", "fastest")).candidate, "fast/f");
  const retries: number[] = [];
  router.on("retry", (r) => retries.push(r.delayMs));
  await assert.rejects(go("o"), AllCandidatesFailedError);
  assert.deepEqual(retries, [5]);
  assert.equal(n, 2);
});
