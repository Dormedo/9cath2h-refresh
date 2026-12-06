// scripts/kv-put-splits.mjs: the "Starter OUT" splits doc -> KV snap:without_splits, only when its content changed.
// Fake Cloudflare KV REST API; fake token / ids generated at runtime; the doc is generated here (no data files).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { main, validateSplitsDoc, contentHash, decide, readMeta, putSplits, KEY, SPLITS_TTL, REFRESH_MIN, MIN_STARTERS } from "../scripts/kv-put-splits.mjs";
import { redactLine } from "../scripts/redact.mjs";
import { fakeToken, fakeId } from "./fixtures.mjs";

const MIN = 60000;
const noSleep = async () => {};
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function makeDoc({ now = Date.now(), ageMin = 1, starters = 60, status = "OUT" } = {}) {
  const at = new Date(now - ageMin * MIN).toISOString();
  const s = {};
  for (let i = 1; i <= starters; i++) s[`test-player-${i}`] = { id: i, name: `Test Player ${i}`, team: "TST", games: 10, starts: 10, team_games: 12, games_without: 2, insufficient: false, snapshot_status: i === 1 ? status : "", beneficiaries: [] };
  return { version: 1, fetched_at: at, generated_at: at, snapshot_status_at: at, season: 2027, nights_through: "2026-12-05", slate: "2026-12-06", status_source: "espn-live", rules: {}, schedule: { TST: { "2026-12-06": "OPP" } }, starters: s };
}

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
    const m = /\/storage\/kv\/namespaces\/[^/]+\/(values|metadata)\/(.+)$/.exec(u.pathname);
    const key = decodeURIComponent(m[2]);
    if (req.method === "PUT") {
      const fd = await req.formData();
      const v = fd.get("value");
      call.form = { value: typeof v === "string" ? v : await v.text(), metadata: fd.get("metadata") };
      const ttl = Number(u.searchParams.get("expiration_ttl"));
      store.set(key, { value: call.form.value, metadata: JSON.parse(fd.get("metadata")), expiration: Math.floor(now() / 1000) + ttl });
      return json(200, { success: true, errors: [], messages: [], result: null });
    }
    const e = store.get(key);
    if (!e) return json(404, { success: false, errors: [{ code: 10009, message: "key not found" }] });
    return m[1] === "values" ? new Response(e.value) : json(200, { success: true, result: e.metadata });
  };
  return { fetchImpl, calls, store };
}

function writeDoc(doc) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "splits-"));
  const file = path.join(dir, "doc.txt");
  fs.writeFileSync(file, JSON.stringify(doc));
  return file;
}
const envFor = (token) => ({ CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: fakeId(100000), KV_NAMESPACE_ID: "ns" + fakeId() });

test("validate: version 1, fresh ISO fetched_at, enough starters, schedule, nights_through, slate", () => {
  const now = Date.now();
  assert.deepEqual(validateSplitsDoc(makeDoc({ now }), now), []);
  assert.ok(validateSplitsDoc({ ...makeDoc({ now }), version: 2 }, now).includes("version must be 1"));
  assert.ok(validateSplitsDoc(makeDoc({ now, ageMin: 31 }), now).some((e) => /older than 30 min/.test(e)));
  assert.ok(validateSplitsDoc(makeDoc({ now, ageMin: -20 }), now).includes("fetched_at in the future"));
  assert.ok(validateSplitsDoc(makeDoc({ now, starters: MIN_STARTERS - 1 }), now).some((e) => /too few starters/.test(e)));
  assert.ok(validateSplitsDoc({ ...makeDoc({ now }), starters: [] }, now).includes("starters missing"));
  assert.ok(validateSplitsDoc({ ...makeDoc({ now }), slate: null }, now).includes("slate missing"));
  assert.ok(validateSplitsDoc({ ...makeDoc({ now }), nights_through: "x" }, now).includes("nights_through missing"));
  assert.ok(validateSplitsDoc({ ...makeDoc({ now }), schedule: null }, now).includes("schedule missing"));
  const bad = makeDoc({ now }); bad.starters["test-player-2"].beneficiaries = null;
  assert.ok(validateSplitsDoc(bad, now).includes("bad starter row"));
  assert.deepEqual(validateSplitsDoc(null, now), ["not an object"]);
});

test("hash ignores the timestamps only; decide writes on a change, a missing copy or every 60 min", () => {
  const now = Date.now();
  const a = makeDoc({ now, ageMin: 1 }), b = makeDoc({ now, ageMin: 5 });
  assert.equal(contentHash(a), contentHash(b), "same content, other timestamps");
  assert.notEqual(contentHash(a), contentHash(makeDoc({ now, status: "DOUBTFUL" })), "a status changed");
  assert.notEqual(contentHash(a), contentHash({ ...a, slate: "2026-12-07" }));
  assert.match(contentHash(a), /^[0-9a-f]{64}$/);
  const h = contentHash(a), at = (m) => new Date(now - m * MIN).toISOString();
  assert.deepEqual(decide(null, h, now), { write: true, why: "no copy in KV" });
  assert.equal(decide({ fetched_at: at(10), hash: h }, h, now).write, false);
  assert.equal(decide({ fetched_at: at(10), hash: "other" }, h, now).write, true);
  assert.equal(decide({ fetched_at: at(REFRESH_MIN), hash: h }, h, now).write, true);
  assert.equal(decide({ fetched_at: null, hash: h }, h, now).write, true);
});

test("main: first run PUTs value + metadata {fetched_at, hash} with expiration_ttl 259200; the same content again is not written", async () => {
  const token = fakeToken();
  const kv = fakeKv({ token });
  const env = envFor(token);
  const now = Date.now();
  const doc = makeDoc({ now });
  const logs = [];
  assert.equal(await main(["--file", writeDoc(doc)], { env, fetchImpl: kv.fetchImpl, sleep: noSleep, log: (l) => logs.push(l), now: () => now }), 0);
  const put = kv.calls.find((c) => c.method === "PUT");
  assert.equal(put.url.origin, "https://api.cloudflare.com");
  assert.match(put.url.pathname, /\/storage\/kv\/namespaces\/[^/]+\/values\/snap%3Awithout_splits$/);
  assert.equal(put.url.searchParams.get("expiration_ttl"), String(SPLITS_TTL));
  assert.equal(SPLITS_TTL, 3 * 24 * 3600);
  assert.equal(put.form.value, JSON.stringify(doc), "byte-for-byte");
  assert.deepEqual(JSON.parse(put.form.metadata), { fetched_at: doc.fetched_at, hash: contentHash(doc) });
  assert.deepEqual(Object.keys(put.headers).sort(), ["authorization", "content-type"]);
  assert.equal(kv.calls[0].method, "GET", "metadata read first");
  assert.match(kv.calls[0].url.pathname, /\/metadata\/snap%3Awithout_splits$/);
  assert.match(logs.join("\n"), /kv-put-splits: snap:without_splits OK \(no copy in KV\) bytes \d+ starters 60 hash [0-9a-f]{12} expiration_ttl 259200/);
  // 15 min later, same content (new timestamps): metadata only, no PUT
  const later = now + 15 * MIN;
  const again = makeDoc({ now: later });
  kv.calls.length = 0; logs.length = 0;
  assert.equal(await main(["--file", writeDoc(again)], { env, fetchImpl: kv.fetchImpl, sleep: noSleep, log: (l) => logs.push(l), now: () => later }), 0);
  assert.deepEqual(kv.calls.map((c) => c.method), ["GET"]);
  assert.match(logs.join("\n"), /unchanged, KV copy 16 min old, hash [0-9a-f]{12}: no write/);
  // a status changed: written
  const changed = makeDoc({ now: later, status: "DOUBTFUL" });
  kv.calls.length = 0;
  assert.equal(await main(["--file", writeDoc(changed)], { env, fetchImpl: kv.fetchImpl, sleep: noSleep, log: () => {}, now: () => later }), 0);
  assert.deepEqual(kv.calls.map((c) => c.method), ["GET", "PUT"]);
  assert.equal(kv.store.get(KEY).metadata.hash, contentHash(changed));
  for (const l of logs) for (const v of Object.values(env)) assert.ok(!l.includes(v), "no token / id in the output");
});

test("main: auth error is reported (not retried), unreadable metadata still writes, invalid docs never reach KV", async () => {
  const token = fakeToken();
  const env = envFor(token);
  const now = Date.now();
  let logs = [];
  // wrong token -> 403 on the metadata read and the PUT
  const kv = fakeKv({ token: fakeToken() });
  assert.equal(await main(["--file", writeDoc(makeDoc({ now }))], { env, fetchImpl: kv.fetchImpl, sleep: noSleep, log: (l) => logs.push(l), now: () => now }), 1);
  assert.match(logs.join("\n"), /kv-put-splits: snap:without_splits FAIL status 403 auth error \(the token may not write this namespace\): 10000 Authentication error/);
  assert.equal(kv.calls.filter((c) => c.method === "PUT").length, 1, "4xx is not retried");
  assert.ok(!logs.join("\n").includes(token));
  // metadata 500 -> write anyway
  const kv2 = fakeKv({ token, failures: [json(500, { success: false })] });
  assert.equal(await main(["--file", writeDoc(makeDoc({ now }))], { env, fetchImpl: kv2.fetchImpl, sleep: noSleep, log: () => {}, now: () => now }), 0);
  assert.ok(kv2.store.has(KEY));
  // invalid doc / missing file / missing env: no request at all
  const kv3 = fakeKv({ token });
  logs = [];
  assert.equal(await main(["--file", writeDoc(makeDoc({ now, starters: 3 }))], { env, fetchImpl: kv3.fetchImpl, log: (l) => logs.push(l), now: () => now }), 1);
  assert.match(logs.join("\n"), /too few starters: 3[\s\S]*kv-put-splits: FAIL \(validation\)/);
  assert.equal(await main(["--file", path.join(os.tmpdir(), "nope-" + fakeId())], { env, fetchImpl: kv3.fetchImpl, log: () => {}, now: () => now }), 1);
  logs = [];
  assert.equal(await main(["--file", writeDoc(makeDoc({ now }))], { env: {}, fetchImpl: kv3.fetchImpl, log: (l) => logs.push(l), now: () => now }), 1);
  assert.match(logs.join("\n"), /missing env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, KV_NAMESPACE_ID/);
  assert.equal(kv3.calls.length, 0);
  // dry run: no network
  logs = [];
  assert.equal(await main(["--file", writeDoc(makeDoc({ now })), "--dry-run"], { env: {}, fetchImpl: kv3.fetchImpl, log: (l) => logs.push(l), now: () => now }), 0);
  assert.match(logs.join("\n"), /DRY-RUN OK/);
  assert.equal(kv3.calls.length, 0);
  // the helpers on their own
  assert.deepEqual(await readMeta({ token, accountId: "a", namespaceId: "n" }, fakeKv({ token }).fetchImpl), { meta: null });
  assert.deepEqual(await readMeta({ token, accountId: "a", namespaceId: "n" }, async () => { throw new Error("x"); }), { error: "network error" });
  assert.deepEqual(await putSplits({ token, accountId: "a", namespaceId: "n" }, "{}", {}, { fetchImpl: async () => { throw new Error("x"); }, sleep: noSleep }), { ok: false, status: 0, error: "network error" });
});

test("redact: the site builder's count line and refusal pass, anything else from it is suppressed", () => {
  const ok = "without-splits: starters 168 nights 45 missing 0 espn 1 through 2026-12-05 slate 2026-12-06 out 25 doubtful 2 status live";
  assert.equal(redactLine(ok), ok);
  assert.equal(redactLine("without-splits: FAIL too few starters 10 (need 101)"), "without-splits: FAIL too few starters 10 (need 101)");
  assert.equal(redactLine("without-splits: FAIL error TypeError"), "without-splits: FAIL error TypeError");
  assert.equal(redactLine("without-splits: FAIL fetch failed https://example.com/x"), null, "a URL never passes");
  assert.equal(redactLine("without-splits: starters 1 nights 2 through https://x"), null);
});
