// scripts/kv-fresh.mjs with an injected fetch (no network).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkFresh, main, DEFAULT_MAX_AGE_MIN } from "../scripts/kv-fresh.mjs";
import { fakeToken, fakeId } from "./fixtures.mjs";

const NOW = Date.parse("2026-12-05T10:00:30.000Z");
const iso = (minAgo) => new Date(NOW - minAgo * 60000).toISOString();
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** meta: key -> Response factory (or undefined -> 404). Records every request. */
function fakeApi(token, meta) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const req = new Request(url, init);
    const u = new URL(req.url);
    calls.push({ method: req.method, url: u, headers: Object.fromEntries(req.headers) });
    if (req.headers.get("authorization") !== `Bearer ${token}`) return json(403, { success: false, errors: [{ code: 10000, message: "Authentication error" }] });
    const m = /\/storage\/kv\/namespaces\/[^/]+\/metadata\/(.+)$/.exec(u.pathname);
    if (!m) return json(400, { success: false, errors: [{ code: 1, message: "unexpected endpoint" }] });
    const f = meta[decodeURIComponent(m[1])];
    if (f === undefined) return json(404, { success: false, errors: [{ code: 10009, message: "key not found" }] });
    return typeof f === "function" ? f() : json(200, { success: true, errors: [], messages: [], result: f });
  };
  return { fetchImpl, calls };
}

function setup(meta) {
  const token = fakeToken();
  const env = { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: fakeId(100000), KV_NAMESPACE_ID: "ns" + fakeId() };
  const api = fakeApi(token, meta);
  const cfg = { token, accountId: env.CLOUDFLARE_ACCOUNT_ID, namespaceId: env.KV_NAMESPACE_ID, fetchImpl: api.fetchImpl, now: NOW };
  return { token, env, api, cfg };
}

const both = (a, b = a) => ({ "snap:trade_stats": { fetched_at: a }, "snap:yahoo_rosters": { fetched_at: b } });

test("fresh: both keys present, identical fetched_at, younger than 6 h; metadata endpoint only, Authorization only", async () => {
  const { api, cfg, token } = setup(both(iso(120)));
  const r = await checkFresh(cfg);
  assert.deepEqual(r, { fresh: true, ages: { "snap:trade_stats": 120, "snap:yahoo_rosters": 120 }, reason: "" });
  assert.equal(DEFAULT_MAX_AGE_MIN, 360);
  assert.equal(api.calls.length, 2);
  for (const c of api.calls) {
    assert.equal(c.method, "GET");
    assert.match(c.url.pathname, /^\/client\/v4\/accounts\/[^/]+\/storage\/kv\/namespaces\/[^/]+\/metadata\/snap%3A(trade_stats|yahoo_rosters)$/);
    assert.ok(!c.url.pathname.includes("/values/"), "never downloads the value");
    assert.ok(!c.url.href.includes(token), "token never in the URL");
    assert.deepEqual(Object.keys(c.headers), ["authorization"]);
  }
});

test("not fresh: 404, 5xx, network error, bad JSON, missing/unparsable fetched_at, mismatch, too old, future", async () => {
  const cases = [
    ["404 (key missing)", { "snap:trade_stats": { fetched_at: iso(10) } }, /yahoo_rosters status 404/],
    ["500", { "snap:trade_stats": () => json(500, { success: false }), "snap:yahoo_rosters": { fetched_at: iso(10) } }, /trade_stats status 500/],
    ["network", { "snap:trade_stats": () => { throw new Error("ECONNRESET secret-detail"); } }, /trade_stats network error/],
    ["not json", { "snap:trade_stats": () => new Response("<html>oops</html>", { status: 200 }) }, /bad metadata/],
    ["no fetched_at", { "snap:trade_stats": {}, "snap:yahoo_rosters": {} }, /bad metadata/],
    ["null metadata", { "snap:trade_stats": null, "snap:yahoo_rosters": null }, /bad metadata/],
    ["unparsable", both("yesterday"), /bad metadata/],
    ["success false", { "snap:trade_stats": () => json(200, { success: false, result: { fetched_at: iso(1) } }) }, /bad metadata/],
    ["mismatch", both(iso(30), iso(31)), /differs/],
    ["older than 6 h", both(iso(361)), /older than 360 min/],
    ["exactly 6 h", both(iso(360)), /older than 360 min/],
    ["yesterday's copy", both(iso(24 * 60 - 5)), /older than/],
    ["future", both(iso(-10)), /in the future/],
  ];
  for (const [label, meta, why] of cases) {
    const { cfg } = setup(meta);
    const r = await checkFresh(cfg);
    assert.equal(r.fresh, false, label);
    assert.match(r.reason, why, label);
    assert.ok(!r.reason.includes("secret-detail") && !r.reason.includes("oops"), "no raw error / body text");
  }
  // a little clock skew is fine; a custom threshold works
  assert.equal((await checkFresh(setup(both(iso(-3))).cfg)).fresh, true);
  assert.equal((await checkFresh({ ...setup(both(iso(90))).cfg, maxAgeMin: 60 })).fresh, false);
  assert.equal((await checkFresh({ ...setup(both(iso(50))).cfg, maxAgeMin: 60 })).fresh, true);
});

test("main: writes only fresh=true|false to GITHUB_OUTPUT, one count-level log line, exit 0, nothing secret", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kvfresh-"));
  try {
    for (const [meta, want, argv] of [
      [both(iso(115)), "true", []],
      [both(iso(115)), "false", ["--max-age-min", "60"]],
      [{}, "false", []],
      [{ "snap:trade_stats": () => json(503, { success: false, errors: [{ code: 1, message: "down" }] }) }, "false", []],
    ]) {
      const out = path.join(dir, "out-" + Math.random().toString(36).slice(2));
      const { env, api } = setup(meta);
      const logs = [];
      const code = await main(argv, { env: { ...env, GITHUB_OUTPUT: out }, fetchImpl: api.fetchImpl, now: () => NOW, log: (s) => logs.push(String(s)) });
      assert.equal(code, 0);
      assert.equal(fs.readFileSync(out, "utf8"), `fresh=${want}\n`);
      assert.equal(logs.length, 1);
      assert.match(logs[0], new RegExp(`^kv-fresh: fresh=${want} \\(trade_stats (\\d+ min|-), yahoo_rosters (\\d+ min|-); limit \\d+ min\\)`));
      for (const v of Object.values(env)) assert.ok(!logs[0].includes(v), "no env value in the log");
      assert.doesNotMatch(logs[0], /api\.cloudflare\.com|Bearer|authorization|fetched_at|success|down/i);
    }
    // missing env -> not fresh (the fallback then works), names only
    const out = path.join(dir, "missing");
    const logs = [];
    const noFetch = async () => { throw new Error("network used"); };
    assert.equal(await main([], { env: { GITHUB_OUTPUT: out }, fetchImpl: noFetch, log: (s) => logs.push(s) }), 0);
    assert.equal(fs.readFileSync(out, "utf8"), "fresh=false\n");
    assert.match(logs[0], /missing env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, KV_NAMESPACE_ID/);
    // a bad --max-age-min falls back to the default
    const logs2 = [];
    const { env, api } = setup(both(iso(10)));
    await main(["--max-age-min", "abc"], { env, fetchImpl: api.fetchImpl, now: () => NOW, log: (s) => logs2.push(s) });
    assert.match(logs2[0], /limit 360 min/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
