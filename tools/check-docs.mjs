// CI guard: the demo in docs/ runs exactly the code `npm run build` produces, and that code still routes.
import { readFileSync, readdirSync, existsSync } from "node:fs";
let bad = 0;
const fail = (msg) => {
  console.error(msg);
  bad++;
};
for (const f of readdirSync("dist").filter((f) => f.endsWith(".js"))) {
  if (!existsSync(`docs/lib/${f}`) || readFileSync(`dist/${f}`, "utf8") !== readFileSync(`docs/lib/${f}`, "utf8")) {
    fail(`docs/lib/${f} is out of date, run npm run demo`);
  }
}
const html = readFileSync("docs/index.html", "utf8");
const app = readFileSync("docs/app.js", "utf8");
if (!html.includes('src="app.js"')) fail("docs/index.html does not load app.js");
if (!app.includes('from "./lib/index.js"')) fail("docs/app.js does not import ./lib/index.js");
if (/\b(alert|confirm|prompt)\(/.test(html + app)) fail("docs use a native dialog");
if (/<script[^>]+src="https?:/.test(html)) fail("docs load a third-party script");
if (!existsSync("docs/.nojekyll")) fail("docs/.nojekyll is missing");

// Smoke run of the library the demo ships: an outage must fall back and open the breaker.
const { Router, FakeProvider, ManualClock } = await import("../docs/lib/index.js");
const clock = new ManualClock();
const a = new FakeProvider({ id: "a", clock, latencyMs: 100 });
const b = new FakeProvider({ id: "b", clock, latencyMs: 100 });
a.mode = "outage";
const router = new Router({
  providers: [a, b],
  routes: { t: [{ provider: "a", model: "x", price: 1 }, { provider: "b", model: "y", price: 1 }] },
  clock,
  minSamples: 100,
  retry: { maxRetries: 0 },
  breaker: { failureThreshold: 2 },
});
for (let i = 0; i < 3; i++) {
  const p = router.route({ task: "t", caller: "ci", input: "hello" });
  await clock.runAll();
  const r = await p;
  if (r.candidate !== "b/y") fail(`smoke: expected fallback to b/y, got ${r.candidate}`);
}
if (router.breakerStates().a.state !== "open") fail("smoke: breaker for a did not open");
if (bad) process.exit(1);
console.log("docs ok");
