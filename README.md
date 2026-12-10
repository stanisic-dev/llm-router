<!-- llm-router · README styled per stanisic-dev README-STYLE.md -->
<p align="center">
  <a href="https://stanisic-dev.github.io/llm-router/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/media/banner-dark.png">
      <source media="(prefers-color-scheme: light)" srcset="docs/media/banner-light.png">
      <img alt="llm-router — Route LLM calls by cost, quality and health" src="docs/media/banner-dark.png" width="100%">
    </picture>
  </a>
</p>

<p align="center">
  <a href="https://github.com/stanisic-dev/llm-router/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/stanisic-dev/llm-router/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-2ea44f?style=flat-square"></a>
  <a href="https://github.com/stanisic-dev/llm-router/commits/main"><img alt="Version" src="https://img.shields.io/badge/version-0.1.0-ff8a3d?style=flat-square"></a>
  <a href="https://github.com/stanisic-dev/llm-router"><img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-strict-3178c6?style=flat-square&logo=typescript&logoColor=white"></a>
  <a href="https://stanisic-dev.github.io/llm-router/"><img alt="Live demo" src="https://img.shields.io/badge/demo-live-ff5a1f?style=flat-square&logo=googlechrome&logoColor=white"></a>
</p>

# llm-router

**Route LLM calls by cost, quality and health**

One call in front of several language-model providers. You describe each task as an ordered list of candidate models
with their prices; the router picks one from measured cost, latency, quality and success rate, retries what is worth
retrying, falls back when a provider is down, keeps a circuit breaker per provider, refuses calls a caller cannot pay
for today, deduplicates repeated requests and tells you about every step through events. Providers are small adapters
you write yourself. There is no SDK, no network code and no key handling inside, which is why every rule below is
tested against fake providers on a fake clock.

<p align="center">
  <a href="https://stanisic-dev.github.io/llm-router/"><img alt="Open the live demo" src="https://img.shields.io/badge/%E2%96%B6%20%20Live%20demo-stanisic--dev.github.io%2Fllm--router-ff5a1f?style=for-the-badge"></a>
</p>

Four fake providers you can break (outage, slow, rate
limited), a budget slider, and a live trace of what the router decides. It runs the real library in your browser.

![demo](docs/demo.png)

## Background

Vendreel, my AI video and content studio, and Formion, a trading platform, both call several model providers from
many places: script writing, captions, translations, support drafts, research summaries. Every one of those features
started with a direct call to one provider, and each learned the same lessons the hard way.

A provider going down for twenty minutes took every feature with it, so a fallback was added — and then a broken
provider was still hit on every request, each one waiting for a timeout before falling back, until a circuit breaker
stopped that. A batch job with a loop bug spent a day's budget in an hour and starved the interactive features that
shared the key, so spend became a cap **per caller**, checked before the call, with a global cap on top. A client
retrying on its own timeout produced two paid answers for one question, so requests got idempotency keys. And a
"cheapest first" order that looked right on paper turned out to send most traffic to a model whose answers were
thrown away, so the ranking moved from static prices to measured numbers.

Those rules ended up copied in slightly different shapes in too many places. This repository is the one version of
them, pulled out so it can be tested on its own.

## How it works

```text
route(req) ──► idempotency key? ── in flight / stored ──► same result
                    │
                    ▼
   rank candidates: warming up first (table order), then by score
                    │
   for each candidate ──► breaker open? ────────────► skip (fallback)
                    │──► estimate cost > budget? ────► skip (fallback)
                    ▼
         reserve estimate ─► call with timeout ─► ok ─► book real cost, update EWMAs, close breaker
                                   │
                                 error
                    retryable (429, 5xx, timeout) and breaker closed?
                         yes: wait full-jitter backoff, call again
                         no:  next candidate
   nothing left ──► BudgetExceededError (nothing was affordable) or AllCandidatesFailedError
```

- **Routing table.** `task → [{ provider, model, price }]`, price per 1000 tokens (one number, or separate input and
  output prices). The order is the tie-breaker and the warmup order.
- **Measured scores.** Per task and candidate the router keeps exponentially weighted averages of cost per call,
  latency, success (1 or 0 per attempt) and quality (0–1, reported by you with `feedback()`): `v ← α·x + (1−α)·v`,
  α configurable. Cost and latency are scored as `best / value` across the candidates, quality and success as they
  are. A policy is a set of weights; `cheapest`, `fastest`, `best` and `balanced` are built in, any other weights work.
- **Warmup.** A candidate with fewer than `minSamples` measured attempts is tried before the ranked ones, so a new
  model gets enough traffic to be measured at all instead of being stuck at the bottom forever.
- **Circuit breaker per provider.** Closed until N failures land inside a sliding window, then open: the provider is
  skipped without a call. After the cooldown it is half-open and lets exactly one probe through; success closes it,
  failure opens it again. Client errors (400 and friends) say something about the request, not the provider, so they
  neither count against the breaker nor get retried.
- **Timeouts.** Per provider, enforced with an `AbortSignal` the adapter receives. An adapter that ignores the signal
  still cannot hold the request: the router stops waiting at the deadline.
- **Budgets.** Daily caps per caller and globally, with the day boundary in a time zone of your choice (UTC by default).
  The estimated cost is reserved before the call, so twenty parallel calls cannot all squeeze under the cap at once,
  and replaced by the real cost from the reported token usage afterwards. A candidate that does not fit is skipped
  for a cheaper one; if nothing fits, the call is rejected with `BudgetExceededError` before any provider is called.
- **Retry.** Only for rate limits, 5xx and timeouts. Delay is "full jitter", uniform in `[0, min(max, base·2ⁿ))`,
  with a provider's retry-after hint as the floor. Clock and random source are injectable.
- **Idempotency.** Same caller + same key within the TTL returns the same result; a duplicate that arrives while the
  first call is still running joins it instead of starting a second paid call. Failures are not stored.
- **Events.** `route`, `attempt`, `retry`, `fallback`, `breaker`, `budget` (skip, reject, overrun, rollover),
  `success`, `failure` and `dedupe`, each with the request id, for logs and dashboards.

## Quick start

```bash
npm install
npm test            # 44 tests, node:test, fake providers on a fake clock
npm run coverage    # 100 % lines
npm run demo        # build and copy the library into docs/lib
```

```ts
import { Router, ProviderError, type ProviderAdapter } from "llm-router";

// An adapter is an id and a call. Throw ProviderError (or anything with a numeric `status`) on failure.
const acme: ProviderAdapter<string, string> = {
  id: "acme",
  timeoutMs: 20_000,
  async call(req, signal) {
    const res = await fetch("https://api.acme.example/v1/complete", {
      method: "POST",
      signal,
      body: JSON.stringify({ model: req.model, prompt: req.input, max_tokens: req.maxOutputTokens }),
    });
    if (!res.ok) throw new ProviderError(res.status === 429 ? "rate_limit" : res.status >= 500 ? "server" : "client", `acme ${res.status}`, { status: res.status });
    const body = await res.json();
    return { output: body.text, usage: { inputTokens: body.usage.input, outputTokens: body.usage.output } };
  },
};

const router = new Router<string, string>({
  providers: [acme, other],
  routes: {
    captions: [
      { provider: "acme", model: "acme-small", price: { input: 0.0005, output: 0.0015 } },
      { provider: "other", model: "other-mini", price: { input: 0.0008, output: 0.002 } },
    ],
    script: { candidates: [/* … */], policy: "best" },
  },
  policy: "balanced",
  breaker: { failureThreshold: 5, windowMs: 60_000, cooldownMs: 30_000 },
  retry: { maxRetries: 2, baseDelayMs: 250, maxDelayMs: 4_000 },
  budget: { timeZone: "Europe/Berlin", globalDailyCap: 40, callerDailyCaps: { "batch-translate": 5 }, defaultCallerDailyCap: 10 },
});

router.on("fallback", (e) => log.warn(`${e.requestId} ${e.from} → ${e.to}: ${e.reason}`));
router.on("breaker", (e) => log.warn(`${e.provider} ${e.from} → ${e.to}`));

const r = await router.route({ task: "captions", caller: "studio", input: transcript, maxOutputTokens: 800, idempotencyKey: jobId });
console.log(r.candidate, r.cost, r.latencyMs, r.attempts);
router.feedback(r, userAcceptedIt ? 1 : 0); // feeds the quality score
```

Errors are typed and carry a `code`: `NoRouteError`, `BudgetExceededError` (scope, cap, spent, needed),
`AllCandidatesFailedError` (one reason per candidate), `AbortedError` (your own signal fired).
`router.rank(task)`, `router.breakerStates()` and `router.budgetSnapshot()` show the current state.

For tests and simulations the package ships `ManualClock` (timers you advance by hand), `FakeProvider` (latency,
outage, slow and rate-limited modes, `failNext`) and `seededRandom`. The demo is built from exactly those.

## Architecture

```mermaid
flowchart LR
  RQ["route(req)"] --> ID["idempotency.ts"]
  ID --> RK["rank candidates<br/>ewma.ts scores · warmup"]
  RK --> BR{"breaker.ts<br/>open?"}
  BR -- no --> BU{"budget.ts<br/>affordable?"}
  BU -- yes --> CALL["call with timeout<br/>retry.ts full jitter"]
  BR -- yes --> NEXT["next candidate"]
  BU -- no --> NEXT
  CALL -- error --> NEXT
  CALL -- ok --> OUT["result + trace events"]
```


## Tech stack

- TypeScript 5 (strict), no SDKs and no network code
- Pluggable clock for deterministic tests
- `node:test`
- GitHub Actions, GitHub Pages simulation demo


## Project structure

```text
package.json
src/breaker.ts
src/budget.ts
src/clock.ts
src/emitter.ts
src/errors.ts
src/ewma.ts
src/idempotency.ts
src/index.ts
src/retry.ts
src/router.ts
src/simulate.ts
test/parts.test.ts
test/router.test.ts
tools/check-docs.mjs
docs/            the browser demo, served by GitHub Pages
```


## Testing

44 `node:test` tests on a fake clock: ranking, warmup, circuit breakers, budgets, retries, idempotency and fallback order.

```bash
npm test
```

## Limits

- All state lives in memory, in one process. Spend, breakers and scores start from zero after a restart, and two
  processes do not share caps. If you run several workers, put the ledger behind something shared, or give each worker
  its share of the cap.
- The pre-call estimate is characters / 4 plus `maxOutputTokens` unless you pass `inputTokens` or your own estimator.
  It only has to be roughly right: it decides whether a call may start, and the real usage is booked afterwards.
  A provider that does not report usage is booked at the estimate.
- Quality is only as good as the feedback you send. Without feedback every candidate sits at the prior (0.5) and the
  ranking runs on cost, latency and success.
- The breaker is per provider, not per model: when one model of a provider is overloaded, its siblings are skipped
  too. That has matched how outages actually looked for me, but it is a choice.
- Timeouts cover the whole call. Streaming responses need a timeout on the first token instead, which this does not do.

## Contributing

Issues and pull requests are welcome. Please keep changes small and run the tests before opening a PR; a bug report with a failing input is the most useful thing you can send me.

## License

MIT

---

<p align="center">
  <a href="https://github.com/stanisic-dev"><img alt="stanisic-dev" src="docs/media/banner-mark.svg" width="28" height="28"></a><br>
  <sub>Part of the <a href="https://github.com/stanisic-dev"><b>stanisic-dev</b></a> portfolio · built by Stanišić in Belgrade · <a href="mailto:stanisic.dev@gmail.com">stanisic.dev@gmail.com</a></sub>
</p>
