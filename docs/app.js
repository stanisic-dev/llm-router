import { FakeProvider, Router, systemClock } from "./lib/index.js";

const $ = (id) => document.getElementById(id);
const root = document.documentElement;
const hashTheme = (location.hash.match(/theme=(dark|light)/) || [])[1]; // set when the demo is embedded
root.dataset.theme = hashTheme || localStorage.getItem("llmr-theme") || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
$("theme").onclick = () => {
  root.dataset.theme = root.dataset.theme === "dark" ? "light" : "dark";
  localStorage.setItem("llmr-theme", root.dataset.theme);
};

// Real time, plus an offset so "Next day" can jump the router's clock to midnight.
let offset = 0;
const clock = {
  now: () => Date.now() + offset,
  setTimeout: (fn, ms) => systemClock.setTimeout(fn, ms),
  clearTimeout: (h) => systemClock.clearTimeout(h),
};

// Made-up providers. `truth` is the quality the simulated caller reports back (plus noise).
const SPECS = [
  { id: "atlas", model: "atlas-large", latencyMs: 1050, jitterMs: 300, price: { input: 0.012, output: 0.06 }, truth: 0.92 },
  { id: "nimbus", model: "nimbus-pro", latencyMs: 520, jitterMs: 250, price: { input: 0.004, output: 0.016 }, truth: 0.82 },
  { id: "swift", model: "swift-mini", latencyMs: 180, jitterMs: 120, price: { input: 0.001, output: 0.004 }, truth: 0.7 },
  { id: "ember", model: "ember-8b", latencyMs: 380, jitterMs: 160, price: { input: 0.0003, output: 0.0009 }, truth: 0.55 },
];
const MODES = [
  ["ok", "OK", '<path d="M3 8.5 6.5 12 13 4.5" fill="none" stroke="currentColor" stroke-width="1.8"/>'],
  ["outage", "Outage", '<path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" stroke-width="1.8"/>'],
  ["slow", "Slow", '<circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 4.5V8l2.5 1.5" fill="none" stroke="currentColor" stroke-width="1.5"/>'],
  ["rate_limited", "429", '<path d="M2 13h2.5V9H2zm4.75 0h2.5V6h-2.5zM11.5 13H14V3h-2.5z"/>'],
];
const STATE_ICON = {
  closed: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M5.3 8.2 7.2 10l3.5-4"/></svg>',
  open: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4"/></svg>',
  "half-open": '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M8 2a6 6 0 0 1 0 12z" fill="currentColor"/></svg>',
};
const ICON_USER = '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="8" cy="5" r="3"/><path d="M2.5 14a5.5 5.5 0 0 1 11 0z"/></svg>';
const ICON_GLOBE = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M2 8h12M8 2c2 2.2 2 9.8 0 12M8 2c-2 2.2-2 9.8 0 12"/></svg>';

let fakes, router, unsub = [];
let seq = 0, okCount = 0, failCount = 0;
const decisions = new Map();
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const usd = (x) => (x >= 0.1 ? `$${x.toFixed(2)}` : `$${x.toFixed(4)}`);
const pct = (x) => `${Math.round(x * 100)}%`;

function build() {
  for (const off of unsub) off();
  unsub = [];
  fakes = SPECS.map((s) => new FakeProvider({ id: s.id, clock, latencyMs: s.latencyMs, jitterMs: s.jitterMs, slowLatencyMs: 4000, retryAfterMs: 800, outputTokens: 500, timeoutMs: 1500 }));
  router = new Router({
    providers: fakes,
    routes: { chat: SPECS.map((s) => ({ provider: s.id, model: s.model, price: s.price })) },
    clock,
    policy: $("policy").value,
    minSamples: 3,
    ewmaAlpha: 0.25,
    retry: { maxRetries: 1, baseDelayMs: 300, maxDelayMs: 2000 },
    breaker: { failureThreshold: 3, windowMs: 20_000, cooldownMs: 8_000 },
    budget: { globalDailyCap: +$("gcap").value, defaultCallerDailyCap: +$("cap").value },
    idempotencyTtlMs: 30_000,
  });
  for (const t of ["route", "attempt", "retry", "fallback", "breaker", "budget", "success", "failure", "dedupe"]) {
    unsub.push(router.on(t, (e) => onEvent(t, e)));
  }
  seq = okCount = failCount = 0;
  decisions.clear();
  $("decisions").innerHTML = "";
  $("trace").innerHTML = "";
  buildProviders();
  render();
}

function buildProviders() {
  $("providers").innerHTML = SPECS.map(
    (s) => `<div class="prov">
      <div class="prov-head"><strong>${s.id}</strong><span class="model">${s.model}</span><span class="state closed" id="st-${s.id}"></span></div>
      <div class="modes" role="group" aria-label="${s.id} mode">${MODES.map(
        ([m, label, svg]) => `<button type="button" data-p="${s.id}" data-mode="${m}" aria-pressed="${m === "ok"}"><svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">${svg}</svg>${label}</button>`,
      ).join("")}</div>
      <div class="pstats" id="ps-${s.id}"></div>
    </div>`,
  ).join("");
  for (const b of $("providers").querySelectorAll("button[data-mode]")) {
    b.onclick = () => {
      const f = fakes.find((x) => x.id === b.dataset.p);
      f.mode = b.dataset.mode;
      for (const o of $("providers").querySelectorAll(`button[data-p="${f.id}"]`)) o.setAttribute("aria-pressed", String(o === b));
      trace("mode", `${f.id} → ${b.textContent.trim()}`);
    };
  }
}

function trace(type, msg) {
  const ul = $("trace");
  const stick = ul.scrollTop + ul.clientHeight >= ul.scrollHeight - 8;
  const li = document.createElement("li");
  const d = new Date(clock.now());
  li.innerHTML = `<span class="t">${d.toISOString().slice(11, 23)}</span><span class="ev ${type}">${type}</span><span class="msg">${esc(msg)}</span>`;
  ul.append(li);
  while (ul.children.length > 400) ul.firstChild.remove();
  if (stick) ul.scrollTop = ul.scrollHeight;
}

function decision(id, html, cls = "") {
  let li = decisions.get(id);
  if (!li) {
    li = document.createElement("li");
    decisions.set(id, li);
    $("decisions").prepend(li);
    while ($("decisions").children.length > 80) {
      const last = $("decisions").lastChild;
      for (const [k, v] of decisions) if (v === last) decisions.delete(k);
      last.remove();
    }
  }
  li.className = cls;
  li.innerHTML = html;
}

function onEvent(type, e) {
  switch (type) {
    case "route":
      trace(type, `${e.requestId} ${e.caller} · ${e.policy} · ${e.order.join(" > ")}${e.cold.length ? ` · warming: ${e.cold.join(", ")}` : ""}`);
      decision(e.requestId, `<span class="id">${e.requestId}</span><span class="what">${esc(e.caller)} → ${esc(e.order[0])} …</span><span class="meta">in flight</span>`);
      break;
    case "attempt":
      trace(type, `${e.requestId} ${e.candidate} #${e.attempt} est ${usd(e.estimatedCost)} timeout ${e.timeoutMs} ms`);
      break;
    case "retry":
      trace(type, `${e.requestId} ${e.candidate} ${e.kind} → wait ${e.delayMs} ms`);
      break;
    case "fallback":
      trace(type, `${e.requestId} ${e.from} (${e.reason}) → ${e.to ?? "nothing left"}`);
      break;
    case "breaker":
      trace(type, `${e.provider}: ${e.from} → ${e.to}`);
      break;
    case "budget":
      if (e.kind === "rollover") trace(type, `new day ${e.to}, spend reset`);
      else if (e.kind === "overrun") trace(type, `${e.requestId} ${e.candidate} cost ${usd(e.actual)} over estimate ${usd(e.estimated)}`);
      else trace(type, `${e.requestId} ${e.kind} ${e.candidate ?? ""} ${e.scope} cap ${usd(e.cap)}, used ${usd(e.spent)}, needs ${usd(e.needed)}`);
      break;
    case "success": {
      okCount++;
      trace(type, `${e.requestId} ${e.candidate} ${e.latencyMs} ms ${usd(e.cost)} (${e.attempts} attempt${e.attempts > 1 ? "s" : ""})`);
      const fb = e.fallbacks ? ` <span class="warn">${e.fallbacks} fallback${e.fallbacks > 1 ? "s" : ""}</span>` : "";
      decision(e.requestId, `<span class="id">${e.requestId}</span><span class="what ok">${esc(e.caller)} → ${esc(e.candidate)}${fb}</span><span class="meta">${e.latencyMs} ms · ${usd(e.cost)}</span>`);
      // the simulated caller grades the answer
      const spec = SPECS.find((s) => e.candidate.startsWith(`${s.id}/`));
      const q = Math.min(1, Math.max(0, spec.truth + (Math.random() - 0.5) * 0.16));
      router.feedback({ task: e.task, candidate: e.candidate }, q);
      break;
    }
    case "failure":
      failCount++;
      trace(type, `${e.requestId} ${e.code}: ${e.message}`);
      decision(e.requestId, `<span class="id">${e.requestId}</span><span class="what bad">${esc(e.caller)} failed: ${esc(e.code)}</span><span class="meta">${esc(e.message.slice(0, 60))}</span>`);
      break;
    case "dedupe":
      trace(type, `${e.caller} key "${e.key}" → ${e.mode === "inflight" ? "joined the call in flight" : "replayed stored result"}`);
      break;
  }
}

function send(key) {
  const n = 6000 + Math.floor(Math.random() * 4000);
  return router
    .route({ task: "chat", caller: $("caller").value, input: "x".repeat(n), maxOutputTokens: 500, idempotencyKey: key })
    .catch(() => {}); // failures are shown through the "failure" event
}

$("send1").onclick = () => send();
$("send20").onclick = () => {
  for (let i = 0; i < 20; i++) setTimeout(() => send(), i * 150);
};
$("dupe").onclick = () => {
  const key = `job-${++seq}`;
  for (let i = 0; i < 3; i++) send(key);
};
$("reset").onclick = () => build();
$("policy").onchange = () => build();
$("cap").oninput = () => {
  $("capv").textContent = `$${(+$("cap").value).toFixed(2)}`;
  router.budget.setCallerCap("studio", +$("cap").value);
  router.budget.setCallerCap("batch", +$("cap").value);
};
$("gcap").oninput = () => {
  $("gcapv").textContent = `$${(+$("gcap").value).toFixed(2)}`;
  router.budget.setGlobalCap(+$("gcap").value);
};
$("tomorrow").onclick = () => {
  const now = clock.now();
  const midnight = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate() + 1);
  offset += midnight - now + 1000;
  router.budgetSnapshot(); // rolls the ledger and emits the rollover event
};

function spendRow(icon, name, line) {
  const cap = line.cap ?? 0;
  const w = (x) => (cap > 0 ? Math.min(100, (x / cap) * 100) : 0);
  const hot = cap > 0 && line.spent + line.reserved >= cap * 0.9;
  return `<div class="spend-row"><div class="lbl"><span>${icon}${esc(name)}</span><span>${usd(line.spent)}${line.reserved > 1e-9 ? ` + ${usd(line.reserved)} reserved` : ""} / ${line.cap === undefined ? "no cap" : usd(cap)}</span></div>
    <div class="track${hot ? " hot" : ""}"><i style="width:${w(line.spent)}%"></i><i class="res" style="left:${w(line.spent)}%;width:${w(line.reserved)}%"></i></div></div>`;
}

function render() {
  const now = clock.now();
  const states = router.breakerStates();
  const ranked = router.rank("chat");
  for (const s of SPECS) {
    const b = states[s.id];
    const el = $(`st-${s.id}`);
    const wait = b.state === "open" ? ` ${Math.max(0, Math.ceil((b.retryAt - now) / 1000))} s` : "";
    el.className = `state ${b.state}`;
    el.innerHTML = `${STATE_ICON[b.state]}${b.state}${wait}`;
    el.title = `${b.recentFailures} failure(s) in the window`;
    const r = ranked.find((x) => x.candidate.provider === s.id);
    $(`ps-${s.id}`).innerHTML =
      `<span>calls <b>${r.samples}</b></span><span>success <b>${pct(r.successRate)}</b></span><span>quality <b>${r.quality.toFixed(2)}</b></span>` +
      `<span>latency <b>${r.latencyMs === undefined ? "–" : `${Math.round(r.latencyMs)} ms`}</b></span><span>cost <b>${r.cost === undefined ? "–" : usd(r.cost)}</b></span><span>fails <b>${b.recentFailures}</b></span>`;
  }
  $("rankpolicy").textContent = $("policy").value;
  $("rank").innerHTML =
    `<tr><th>#</th><th>candidate</th><th>score</th><th class="num">calls</th><th>breaker</th></tr>` +
    ranked
      .map(
        (r, i) => `<tr><td>${i + 1}</td><td>${esc(r.key)}</td><td>${
          r.cold ? '<span class="tag">warming up</span>' : `<span class="scorebar"><i style="width:${(r.score * 100).toFixed(0)}%"></i></span>${r.score.toFixed(2)}`
        }</td><td class="num">${r.samples}</td><td class="${r.breaker === "closed" ? "ok" : r.breaker === "open" ? "bad" : "warn"}">${r.breaker}</td></tr>`,
      )
      .join("");
  const snap = router.budgetSnapshot();
  $("day").textContent = `UTC day ${snap.day}`;
  $("spend").innerHTML =
    spendRow(ICON_GLOBE, "all callers", snap.global) +
    ["studio", "batch"].map((c) => spendRow(ICON_USER, c, snap.callers[c] ?? { spent: 0, reserved: 0, cap: router.budget.capFor(c) })).join("");
  $("counts").textContent = `${okCount} answered · ${failCount} failed`;
}

build();
setInterval(render, 250);
// a short warm-up so the decision list, trace and ranking show real routing on first load
if (!matchMedia("(prefers-reduced-motion: reduce)").matches) for (let i = 0; i < 6; i++) setTimeout(() => send(), 400 + i * 350);
