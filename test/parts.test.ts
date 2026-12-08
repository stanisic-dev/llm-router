import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AbortedError,
  backoffDelay,
  BudgetLedger,
  CandidateStats,
  CircuitBreaker,
  classifyError,
  countsAgainstBreaker,
  dayKey,
  Emitter,
  Ewma,
  IdempotencyCache,
  isRetryable,
  ManualClock,
  ProviderError,
  seededRandom,
  sleep,
  systemClock,
  TimeoutError,
  type BreakerState,
} from "../src/index.js";

const near = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test("ewma: first sample is taken as is, then alpha·x + (1−alpha)·v", () => {
  const e = new Ewma(0.25);
  assert.equal(e.value, undefined);
  assert.equal(e.update(100), 100);
  near(e.update(200), 125); // 0.25·200 + 0.75·100
  near(e.update(0), 93.75); // 0.25·0 + 0.75·125
  assert.equal(e.count, 3);
  const one = new Ewma(1);
  one.update(5);
  assert.equal(one.update(9), 9);
  assert.throws(() => new Ewma(0), RangeError);
  assert.throws(() => new Ewma(1.5), RangeError);
  assert.throws(() => e.update(Number.NaN), RangeError);
});

test("ewma: converges geometrically to a new level", () => {
  const e = new Ewma(0.2);
  e.update(0);
  for (let i = 0; i < 10; i++) e.update(1);
  near(e.value!, 1 - 0.8 ** 10);
});

test("candidate stats: success, failure and quality", () => {
  const s = new CandidateStats(0.5);
  s.recordSuccess(0.01, 300);
  s.recordFailure();
  assert.equal(s.samples, 2);
  near(s.success.value!, 0.5);
  near(s.cost.value!, 0.01);
  near(s.latency.value!, 300);
  s.recordQuality(0.8);
  s.recordQuality(0.4);
  near(s.quality.value!, 0.6);
  assert.throws(() => s.recordQuality(1.2), RangeError);
  assert.throws(() => s.recordQuality(Number.NaN), RangeError);
});

test("breaker: closed → open after N failures inside the window", () => {
  const changes: [BreakerState, BreakerState][] = [];
  const b = new CircuitBreaker("p", { failureThreshold: 3, windowMs: 1000, cooldownMs: 5000 }, (f, t) => changes.push([f, t]));
  assert.equal(b.state(0), "closed");
  b.onFailure(0);
  b.onFailure(100);
  assert.equal(b.recentFailures(100), 2);
  assert.equal(b.state(100), "closed");
  b.onFailure(200);
  assert.equal(b.state(200), "open");
  assert.equal(b.retryAt(), 5200);
  assert.equal(b.tryAcquire(300), false);
  b.onFailure(400); // ignored while open
  assert.deepEqual(changes, [["closed", "open"]]);
});

test("breaker: old failures fall out of the window", () => {
  const b = new CircuitBreaker("p", { failureThreshold: 3, windowMs: 1000 });
  b.onFailure(0);
  b.onFailure(500);
  b.onFailure(1200); // the one at 0 is outside the window
  assert.equal(b.state(1200), "closed");
  assert.equal(b.recentFailures(1200), 2);
  assert.equal(b.recentFailures(5000), 0);
});

test("breaker: half-open lets exactly one probe through; success closes, failure re-opens", () => {
  const changes: string[] = [];
  const b = new CircuitBreaker("p", { failureThreshold: 1, cooldownMs: 1000 }, (f, t) => changes.push(`${f}>${t}`));
  b.onFailure(0);
  assert.equal(b.tryAcquire(999), false);
  assert.equal(b.tryAcquire(1000), true); // probe
  assert.equal(b.state(1000), "half-open");
  assert.equal(b.tryAcquire(1000), false); // second request waits for the probe
  b.onFailure(1100); // probe failed
  assert.equal(b.state(1100), "open");
  assert.equal(b.retryAt(), 2100);
  assert.equal(b.tryAcquire(2100), true);
  b.release(); // probe never ran
  assert.equal(b.tryAcquire(2100), true);
  b.onSuccess();
  assert.equal(b.state(2200), "closed");
  assert.deepEqual(changes, ["closed>open", "open>half-open", "half-open>open", "open>half-open", "half-open>closed"]);
  assert.throws(() => new CircuitBreaker("x", { failureThreshold: 0 }), RangeError);
});

test("breaker: defaults", () => {
  const b = new CircuitBreaker("p");
  assert.equal(b.failureThreshold, 5);
  assert.equal(b.windowMs, 60_000);
  assert.equal(b.cooldownMs, 30_000);
  b.onSuccess(); // no change from closed
  assert.equal(b.state(0), "closed");
});

test("backoff: full jitter stays in [0, min(max, base·2^n)) and honours retry-after", () => {
  const opts = { maxRetries: 5, baseDelayMs: 100, maxDelayMs: 1000 };
  const rnd = seededRandom(7);
  for (let n = 0; n < 8; n++) {
    const ceiling = Math.min(1000, 100 * 2 ** n);
    for (let i = 0; i < 500; i++) {
      const d = backoffDelay(n, opts, rnd);
      assert.ok(d >= 0 && d < ceiling, `retry ${n}: ${d} not in [0, ${ceiling})`);
    }
  }
  assert.equal(backoffDelay(0, opts, () => 0), 0);
  assert.equal(backoffDelay(0, opts, () => 0.999999), 99);
  assert.equal(backoffDelay(3, opts, () => 0.5), 400);
  assert.equal(backoffDelay(9, opts, () => 0.5), 500); // capped at maxDelay
  assert.equal(backoffDelay(0, opts, () => 0.5, 2000), 2000); // retry-after is a floor
  assert.equal(backoffDelay(0, opts, () => 7), 100); // a bad random source is clamped
  assert.equal(backoffDelay(0, opts, () => -1), 0);
});

test("seeded random: deterministic and uniform enough", () => {
  const a = seededRandom(42);
  const b = seededRandom(42);
  const xs = Array.from({ length: 2000 }, () => a());
  assert.deepEqual(xs.slice(0, 5), Array.from({ length: 5 }, () => b()));
  assert.ok(xs.every((x) => x >= 0 && x < 1));
  const mean = xs.reduce((s, x) => s + x, 0) / xs.length;
  assert.ok(Math.abs(mean - 0.5) < 0.03, `mean ${mean}`);
});

test("errors: classification, retryability and breaker relevance", () => {
  assert.equal(classifyError(new ProviderError("rate_limit", "x")), "rate_limit");
  assert.equal(classifyError(new TimeoutError("p", 10)), "timeout");
  assert.equal(classifyError(new AbortedError()), "aborted");
  assert.equal(classifyError({ status: 429 }), "rate_limit");
  assert.equal(classifyError({ status: 408 }), "timeout");
  assert.equal(classifyError({ status: 502 }), "server");
  assert.equal(classifyError({ status: 400 }), "client");
  assert.equal(classifyError({ status: 200 }), "unknown");
  assert.equal(classifyError(new Error("boom")), "unknown");
  assert.equal(classifyError(null), "unknown");
  assert.equal(classifyError("text"), "unknown");
  for (const k of ["rate_limit", "server", "timeout"] as const) assert.ok(isRetryable(k) && countsAgainstBreaker(k));
  assert.ok(!isRetryable("client") && !countsAgainstBreaker("client"));
  assert.ok(!isRetryable("unknown") && countsAgainstBreaker("unknown"));
  assert.ok(!countsAgainstBreaker("aborted"));
  const e = new ProviderError("rate_limit", "slow down", { status: 429, retryAfterMs: 500 });
  assert.equal(e.code, "provider_error");
  assert.equal(e.name, "ProviderError");
  assert.equal(e.retryAfterMs, 500);
  assert.equal(new AbortedError(new Error("user left")).message, "user left");
  assert.equal(new AbortedError("x").message, "request aborted");
});

test("dayKey: day boundary follows the configured time zone", () => {
  const t = Date.UTC(2026, 2, 10, 23, 30); // 23:30 UTC
  assert.equal(dayKey(t), "2026-03-10");
  assert.equal(dayKey(t, "UTC"), "2026-03-10");
  assert.equal(dayKey(t, "Europe/Berlin"), "2026-03-11"); // already past midnight there
  assert.equal(dayKey(t, "America/New_York"), "2026-03-10");
  assert.throws(() => new BudgetLedger({ timeZone: "Not/AZone" }), RangeError);
});

test("budget: reserve, commit, release and caps per caller and in total", () => {
  const b = new BudgetLedger({ globalDailyCap: 1, callerDailyCaps: { a: 0.5 }, defaultCallerDailyCap: 0.3 });
  const t = Date.UTC(2026, 0, 5, 12);
  const r1 = b.reserve("a", 0.4, t);
  assert.equal(b.check("a", 0.2, t)?.scope, "caller");
  assert.equal(b.commit(r1, 0.1, t), 0);
  assert.equal(b.check("a", 0.2, t), undefined);
  const r2 = b.reserve("b", 0.3, t);
  assert.throws(() => b.reserve("b", 0.01, t), (e: unknown) => (e as { code: string }).code === "budget_exceeded");
  b.release(r2);
  b.release(r2); // twice is harmless
  assert.equal(b.commit(r2, 0.3, t), 0); // already released: nothing booked
  const r3 = b.reserve("c", 0.2, t);
  assert.equal(b.commit(r3, 0.25, t), 0.25 - 0.2); // overrun is reported
  const snap = b.snapshot(t);
  assert.equal(snap.day, "2026-01-05");
  near(snap.global.spent, 0.35);
  assert.equal(snap.global.reserved, 0);
  assert.deepEqual(Object.keys(snap.callers), ["a", "b", "c"]);
  assert.equal(snap.callers.c!.cap, 0.3);
  // global cap
  const g = new BudgetLedger({ globalDailyCap: 0.5 });
  g.reserve("x", 0.3, t);
  const err = g.check("y", 0.3, t)!;
  assert.equal(err.scope, "global");
  assert.equal(err.cap, 0.5);
  near(err.spent, 0.3);
  assert.match(err.message, /global daily budget/);
  assert.match(b.check("a", 9, t)!.message, /caller "a"/);
});

test("budget: caps can be changed at runtime; no cap means unlimited", () => {
  const b = new BudgetLedger();
  const t = 0;
  assert.equal(b.check("x", 1e9, t), undefined);
  b.setCallerCap("x", 1);
  b.setGlobalCap(2);
  assert.equal(b.capFor("x"), 1);
  assert.equal(b.globalCap, 2);
  assert.equal(b.check("x", 1.5, t)?.scope, "caller");
  b.setCallerCap("x", undefined);
  assert.equal(b.check("x", 1.5, t), undefined);
  assert.equal(b.check("x", 2.5, t)?.scope, "global");
  b.setGlobalCap(undefined);
  assert.equal(b.check("x", 2.5, t), undefined);
});

test("budget: day rollover wipes spend and drops stale reservations", () => {
  const rolls: string[] = [];
  const b = new BudgetLedger({ callerDailyCaps: { a: 1 }, timeZone: "Europe/Berlin" }, (f, t) => rolls.push(`${f}>${t}`));
  const evening = Date.UTC(2026, 5, 1, 21, 0); // 23:00 in Berlin (summer time)
  const r = b.reserve("a", 0.9, evening);
  b.commit(b.reserve("a", 0.05, evening), 0.05, evening);
  assert.ok(b.check("a", 0.1, evening));
  const after = Date.UTC(2026, 5, 1, 22, 1); // 00:01 next day in Berlin, still 1 June in UTC
  assert.equal(b.check("a", 0.9, after), undefined);
  assert.deepEqual(rolls, ["2026-06-01>2026-06-02"]);
  assert.equal(b.commit(r, 0.9, after), 0); // yesterday's reservation is forgotten
  assert.equal(b.snapshot(after).callers.a!.spent, 0);
});

test("idempotency: concurrent duplicates share one call; results expire after the TTL; failures are not kept", async () => {
  let now = 0;
  const c = new IdempotencyCache<number>(1000, () => now);
  let calls = 0;
  let resolve!: (v: number) => void;
  const fn = () => {
    calls++;
    return new Promise<number>((r) => (resolve = r));
  };
  const p1 = c.run("k", fn);
  const p2 = c.run("k", fn);
  assert.equal(p1, p2);
  assert.equal(c.peek("k"), "inflight");
  resolve(7);
  assert.equal(await p1, 7);
  assert.equal(c.peek("k"), "cached");
  assert.equal(await c.run("k", fn), 7);
  assert.equal(calls, 1);
  now = 1000;
  assert.equal(c.peek("k"), undefined);
  const p3 = c.run("k", fn);
  resolve(8);
  assert.equal(await p3, 8);
  assert.equal(calls, 2);
  const failing = c.run("bad", () => Promise.reject(new Error("no")));
  await assert.rejects(failing, /no/);
  assert.equal(c.peek("bad"), undefined);
  assert.deepEqual(c.size, { inflight: 0, cached: 1 });
});

test("idempotency: bounded size evicts expired, then oldest", async () => {
  let now = 0;
  const c = new IdempotencyCache<string>(100, () => now, 2);
  await c.run("a", async () => "a");
  now = 50;
  await c.run("b", async () => "b");
  await c.run("c", async () => "c"); // full: evicts the oldest (a)
  assert.equal(c.peek("a"), undefined);
  assert.equal(c.peek("b"), "cached");
  now = 120; // b expired, c still valid
  await c.run("d", async () => "d");
  assert.equal(c.peek("b"), undefined);
  assert.equal(c.peek("c"), "cached");
  assert.equal(c.peek("d"), "cached");
});

test("manual clock: timers fire in time order on advance and runAll", async () => {
  const clock = new ManualClock(1000);
  const fired: string[] = [];
  clock.setTimeout(() => fired.push("b"), 200);
  clock.setTimeout(() => fired.push("a"), 100);
  const h = clock.setTimeout(() => fired.push("never"), 150);
  clock.setTimeout(() => fired.push("c"), 200);
  clock.clearTimeout(h);
  assert.equal(clock.pending, 3);
  await clock.advance(150);
  assert.deepEqual(fired, ["a"]);
  assert.equal(clock.now(), 1150);
  await clock.runAll();
  assert.deepEqual(fired, ["a", "b", "c"]);
  assert.equal(clock.now(), 1200);
  clock.setTimeout(() => fired.push("neg"), -5);
  await clock.advance(0);
  assert.equal(fired.at(-1), "neg");
  const loop = () => clock.setTimeout(loop, 1);
  loop();
  await assert.rejects(clock.runAll(20), /more than 20 timers/);
  assert.equal(new ManualClock().now(), Date.UTC(2026, 0, 1));
});

test("sleep: resolves on the clock, rejects on abort", async () => {
  const clock = new ManualClock(0);
  let done = false;
  const p = sleep(clock, 500).then(() => (done = true));
  await clock.advance(499);
  assert.equal(done, false);
  await clock.advance(1);
  await p;
  assert.equal(done, true);
  const ac = new AbortController();
  const q = sleep(clock, 500, ac.signal);
  ac.abort(new Error("stop"));
  await assert.rejects(q, /stop/);
  assert.equal(clock.pending, 0);
  await assert.rejects(sleep(clock, 1, ac.signal), /stop/);
  const real = await Promise.race([sleep(systemClock, 1).then(() => "slept"), new Promise((r) => setTimeout(() => r("late"), 500))]);
  assert.equal(real, "slept");
  assert.ok(Math.abs(systemClock.now() - Date.now()) < 50);
});

test("emitter: unsubscribe, once, and a throwing listener does not stop the rest", () => {
  const errors: unknown[] = [];
  const em = new Emitter<{ x: number }>((e) => errors.push(e));
  const seen: number[] = [];
  const off = em.on("x", (n) => seen.push(n));
  em.on("x", () => {
    throw new Error("bad listener");
  });
  em.once("x", (n) => seen.push(n * 10));
  em.emit("x", 1);
  em.emit("x", 2);
  off();
  em.emit("x", 3);
  assert.deepEqual(seen, [1, 10, 2]);
  assert.equal(errors.length, 3);
  assert.equal(em.listenerCount("x"), 1);
  em.clear();
  assert.equal(em.listenerCount("x"), 0);
  em.emit("x", 4);
});
