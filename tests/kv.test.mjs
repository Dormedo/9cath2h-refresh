import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { putValue, main as putMain, TTL, MIN_TTL, ttlFor } from "../scripts/kv-put.mjs";
import { main as verifyMain, expiryProblem, EXPIRY_SLACK_S } from "../scripts/kv-verify.mjs";
import { makePair, fakeToken, fakeId } from "./fixtures.mjs";

const noSleep = async () => {};

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** Fake Cloudflare KV REST API: records every request, stores values + metadata. */
function fakeKv({ token, failures = [], now = () => Date.now() } = {}) {
  const store = new Map();
  const calls = [];
  const queue = [...failures];
  const fetchImpl = async (url, init = {}) => {
    const req = new Request(url, init);
    const u = new URL(req.url);
    const call = { method: req.method, url: u, headers: Object.fromEntries(req.headers) };
    calls.push(call);
    if (queue.length) return queue.shift();
    if (req.headers.get("authorization") !== `Bearer ${token}`) return json(403, { success: false, errors: [{ code: 10000, message: "Authentication error" }] });
    if (/\/storage\/kv\/namespaces\/[^/]+\/keys$/.test(u.pathname)) {
      const prefix = u.searchParams.get("prefix") || "";
      const result = [...store].filter(([k]) => k.startsWith(prefix)).map(([name, e]) => ({ name, expiration: e.expiration, metadata: e.metadata }));
      return json(200, { success: true, result });
    }
    const m = /\/storage\/kv\/namespaces\/[^/]+\/(values|metadata)\/(.+)$/.exec(u.pathname);
    const key = decodeURIComponent(m[2]);
    if (req.method === "PUT") {
      const fd = await req.formData();
      const v = fd.get("value");
      call.form = { value: typeof v === "string" ? v : await v.text(), isFile: typeof v !== "string", metadata: fd.get("metadata"), contentType: req.headers.get("content-type") };
      const ttl = Number(u.searchParams.get("expiration_ttl"));
      store.set(key, { value: call.form.value, metadata: JSON.parse(fd.get("metadata")), expiration: ttl ? Math.floor(now() / 1000) + ttl : undefined });
      return json(200, { success: true, errors: [], messages: [], result: null });
    }
    const e = store.get(key);
    if (!e) return json(404, { success: false, errors: [{ code: 10009, message: "key not found" }] });
    return m[1] === "values" ? new Response(e.value, { status: 200 }) : json(200, { success: true, result: e.metadata });
  };
  return { fetchImpl, calls, store };
}

function writePair(p) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kv-"));
  fs.writeFileSync(path.join(dir, "trade_stats.json"), p.tradeStatsText);
  fs.writeFileSync(path.join(dir, "yahoo_rosters.json"), p.rostersText);
  return dir;
}

function envFor(token) {
  return { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: fakeId(100000), KV_NAMESPACE_ID: "ns" + fakeId() };
}

test("putValue sends multipart value + metadata, expiration_ttl <= 85800, Authorization only", async () => {
  const token = fakeToken();
  const kv = fakeKv({ token });
  const r = await putValue({ accountId: "acc", namespaceId: "ns", token, key: "snap:trade_stats", value: '{"fetched_at":"2026-01-01T00:00:00.000Z"}', metadata: { fetched_at: "2026-01-01T00:00:00.000Z" }, fetchImpl: kv.fetchImpl, sleep: noSleep });
  assert.equal(r.ok, true);
  assert.equal(kv.calls.length, 1);
  const c = kv.calls[0];
  assert.equal(c.method, "PUT");
  assert.equal(c.url.origin, "https://api.cloudflare.com");
  assert.equal(c.url.pathname, "/client/v4/accounts/acc/storage/kv/namespaces/ns/values/snap%3Atrade_stats");
  assert.equal(c.url.searchParams.get("expiration_ttl"), String(TTL));
  assert.equal(TTL, 85800);
  assert.ok(TTL < 86400, "always under 24 h");
  assert.ok(!c.url.href.includes(token), "token never in URL");
  assert.match(c.form.contentType, /^multipart\/form-data; boundary=/);
  assert.equal(c.form.value, '{"fetched_at":"2026-01-01T00:00:00.000Z"}');
  assert.equal(c.form.isFile, true, "value sent as a binary part (no CRLF normalisation)");
  assert.deepEqual(JSON.parse(c.form.metadata), { fetched_at: "2026-01-01T00:00:00.000Z" });
  assert.deepEqual(Object.keys(c.headers).sort(), ["authorization", "content-type"]);
});

test("retries on 5xx/429 with backoff, not on 4xx", async () => {
  const token = fakeToken();
  const slept = [];
  const sleep = async (ms) => { slept.push(ms); };
  let kv = fakeKv({ token, failures: [json(503, {}), json(429, {})] });
  let r = await putValue({ accountId: "a", namespaceId: "n", token, key: "k", value: "{}", metadata: {}, fetchImpl: kv.fetchImpl, sleep });
  assert.equal(r.ok, true);
  assert.equal(kv.calls.length, 3);
  assert.deepEqual(slept, [1000, 2000]);

  kv = fakeKv({ token, failures: [json(500, {}), json(502, {}), json(503, {}), json(504, { success: false, errors: [{ code: 1, message: "down" }] })] });
  r = await putValue({ accountId: "a", namespaceId: "n", token, key: "k", value: "{}", metadata: {}, fetchImpl: kv.fetchImpl, sleep: noSleep });
  assert.equal(r.ok, false);
  assert.equal(kv.calls.length, 4, "1 try + 3 retries");

  kv = fakeKv({ token, failures: [json(400, { success: false, errors: [{ code: 10011, message: `bad value Bearer ${token}` }] })] });
  r = await putValue({ accountId: "a", namespaceId: "n", token, key: "k", value: "{}", metadata: {}, fetchImpl: kv.fetchImpl, sleep: noSleep });
  assert.equal(r.ok, false);
  assert.equal(kv.calls.length, 1);
  assert.match(r.error, /^10011 /);
  assert.ok(!r.error.includes(token), "error message sanitised");
});

test("main publishes trade_stats first, then yahoo_rosters, with matching metadata; verify OK; no token in output", async () => {
  const token = fakeToken();
  const p = makePair();
  const dir = writePair(p);
  const logs = [];
  const log = (s) => logs.push(String(s));
  try {
    const kv = fakeKv({ token });
    const env = envFor(token);
    assert.equal(await putMain(["--dir", dir], { env, fetchImpl: kv.fetchImpl, sleep: noSleep, log }), 0);
    assert.deepEqual(kv.calls.map((c) => decodeURIComponent(c.url.pathname.split("/").pop())), ["snap:trade_stats", "snap:yahoo_rosters"]);
    assert.equal(kv.store.get("snap:trade_stats").value, p.tradeStatsText);
    assert.equal(kv.store.get("snap:yahoo_rosters").value, p.rostersText);
    assert.deepEqual(kv.store.get("snap:trade_stats").metadata, { fetched_at: p.fetched_at });
    assert.deepEqual(kv.store.get("snap:yahoo_rosters").metadata, { fetched_at: p.fetched_at });
    assert.equal(await verifyMain(["--dir", dir], { env, fetchImpl: kv.fetchImpl, sleep: noSleep, log }), 0);
    // tamper -> verify FAIL
    kv.store.get("snap:yahoo_rosters").value += " ";
    assert.equal(await verifyMain(["--dir", dir], { env, fetchImpl: kv.fetchImpl, sleep: noSleep, log }), 1);
    kv.store.get("snap:yahoo_rosters").value = p.rostersText;
    kv.store.get("snap:trade_stats").metadata = { fetched_at: new Date(0).toISOString() };
    assert.equal(await verifyMain(["--dir", dir], { env, fetchImpl: kv.fetchImpl, sleep: noSleep, log }), 1);
    const all = logs.join("\n");
    for (const v of Object.values(env)) assert.ok(!all.includes(v), "no env value in output");
    assert.ok(!all.includes("api.cloudflare.com"));
    assert.ok(!all.includes("Test Player"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("main stops before yahoo_rosters when the trade_stats write fails", async () => {
  const token = fakeToken();
  const dir = writePair(makePair());
  const logs = [];
  try {
    const kv = fakeKv({ token, failures: [json(400, { success: false, errors: [{ code: 10001, message: "nope" }] })] });
    assert.equal(await putMain(["--dir", dir], { env: envFor(token), fetchImpl: kv.fetchImpl, sleep: noSleep, log: (s) => logs.push(s) }), 1);
    assert.equal(kv.calls.length, 1);
    assert.equal(kv.store.size, 0);
    assert.match(logs.join("\n"), /snap:trade_stats FAIL status 400 10001 nope/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("dry-run: no network, no env, sizes only; missing env fails by name", async () => {
  const p = makePair();
  const dir = writePair(p);
  const logs = [];
  try {
    const noFetch = async () => { throw new Error("network used"); };
    assert.equal(await putMain(["--dir", dir, "--dry-run"], { env: {}, fetchImpl: noFetch, log: (s) => logs.push(s) }), 0);
    assert.match(logs.join("\n"), /would PUT snap:trade_stats bytes \d+/);
    assert.match(logs.join("\n"), /DRY-RUN OK/);
    assert.ok(!logs.join("\n").includes(p.fetched_at));
    logs.length = 0;
    assert.equal(await putMain(["--dir", dir], { env: {}, fetchImpl: noFetch, log: (s) => logs.push(s) }), 1);
    assert.match(logs.join("\n"), /missing env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, KV_NAMESPACE_ID/);
    // stale snapshot is refused in a real run
    const old = writePair(makePair({ ageMin: 120 }));
    try {
      assert.equal(await putMain(["--dir", old], { env: envFor(fakeToken()), fetchImpl: noFetch, log: () => {} }), 1);
    } finally {
      fs.rmSync(old, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("TTL: counted from fetched_at, so a copy never outlives fetched_at + 23 h 50 min (< 24 h)", async () => {
  const t0 = Date.parse("2026-12-05T08:00:00.000Z");
  const at = new Date(t0).toISOString();
  assert.equal(ttlFor(at, t0), 85800);
  assert.equal(ttlFor(at, t0 - 60000), 85800, "never more than TTL, even with a slightly future fetched_at");
  assert.equal(ttlFor(at, t0 + 5 * 60000), 85800 - 300);
  assert.equal(ttlFor(at, t0 + 30 * 60000), 85800 - 1800);
  assert.equal(ttlFor("nope", t0), 0);
  for (const late of [0, 1, 7, 29, 600, 1400]) {
    const t = t0 + late * 60000 + 123, ttl = ttlFor(at, t);
    assert.ok(t + ttl * 1000 <= t0 + TTL * 1000 && t + ttl * 1000 < t0 + 24 * 3600e3);
  }
  // putValue refuses a TTL outside [60, 85800]
  const token = fakeToken();
  const kv = fakeKv({ token });
  for (const bad of [86400, 85801, 59, 0, 1.5]) {
    const r = await putValue({ accountId: "a", namespaceId: "n", token, key: "k", value: "{}", metadata: {}, ttl: bad, fetchImpl: kv.fetchImpl, sleep: noSleep });
    assert.equal(r.ok, false, String(bad));
  }
  assert.equal(kv.calls.length, 0);
  assert.equal(MIN_TTL, 60);
});

test("main sends expiration_ttl = 85800 minus the age of fetched_at; verify checks the stored expiration", async () => {
  const token = fakeToken();
  const T = Date.parse("2026-12-05T08:20:00.000Z");
  const p = makePair({ now: T, ageMin: 20 });
  const dir = writePair(p);
  const logs = [];
  const log = (s) => logs.push(String(s));
  try {
    const clock = { t: T };
    const kv = fakeKv({ token, now: () => clock.t });
    const env = envFor(token);
    assert.equal(await putMain(["--dir", dir], { env, fetchImpl: kv.fetchImpl, sleep: noSleep, log, now: () => clock.t }), 0);
    const ttls = kv.calls.filter((c) => c.method === "PUT").map((c) => Number(c.url.searchParams.get("expiration_ttl")));
    assert.deepEqual(ttls, [85800 - 1200, 85800 - 1200]);
    for (const k of ["snap:trade_stats", "snap:yahoo_rosters"]) assert.ok(kv.store.get(k).expiration * 1000 <= Date.parse(p.fetched_at) + TTL * 1000);
    assert.match(logs.join("\n"), /snap:trade_stats OK bytes \d+ expiration_ttl 84600/);
    assert.equal(await verifyMain(["--dir", dir], { env, fetchImpl: kv.fetchImpl, sleep: noSleep, log, now: () => clock.t }), 0);
    // a stored copy that would outlive fetched_at + 23 h 50 min (e.g. written with the full TTL late) -> FAIL
    kv.store.get("snap:yahoo_rosters").expiration = Math.floor(Date.parse(p.fetched_at) / 1000) + 86400;
    logs.length = 0;
    assert.equal(await verifyMain(["--dir", dir], { env, fetchImpl: kv.fetchImpl, sleep: noSleep, log, now: () => clock.t }), 1);
    assert.match(logs.join("\n"), /snap:yahoo_rosters FAIL \(expiration later than fetched_at \+ 23 h 50 min\)/);
    kv.store.get("snap:yahoo_rosters").expiration = undefined;
    logs.length = 0;
    assert.equal(await verifyMain(["--dir", dir], { env, fetchImpl: kv.fetchImpl, sleep: noSleep, log, now: () => clock.t }), 1);
    assert.match(logs.join("\n"), /no expiration/);
    const all = logs.join("\n");
    for (const v of Object.values(env)) assert.ok(!all.includes(v));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const at = "2026-12-05T08:00:00.000Z", t = Date.parse(at);
  assert.equal(expiryProblem(t / 1000 + TTL, at, t), "");
  assert.equal(expiryProblem(t / 1000 + TTL + EXPIRY_SLACK_S, at, t), "");
  assert.match(expiryProblem(t / 1000 + TTL + EXPIRY_SLACK_S + 1, at, t), /later than/);
  assert.match(expiryProblem(t / 1000 + 10, at, t + 20000), /already expired/);
  assert.ok(TTL + EXPIRY_SLACK_S < 86400);
});
