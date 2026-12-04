#!/usr/bin/env node
// Read both keys back from Workers KV (REST API) and compare with the local files:
//   GET .../values/{key}    -> byte length must equal the local file, fetched_at inside must match
//   GET .../metadata/{key}  -> metadata.fetched_at must equal the local file's fetched_at
//   GET .../keys?prefix=snap: -> the key's expiration must be in the future and no later than
//                                fetched_at + TTL (85800 s = 23 h 50 min, see kv-put.mjs) + EXPIRY_SLACK_S of clock
//                                difference; so a stored copy never reaches 24 h after fetched_at
// Env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, KV_NAMESPACE_ID. Prints only OK/FAIL per key.
//   node scripts/kv-verify.mjs [--dir site/public]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { API, KEYS, TTL, fetchedAtOf, readEnv, withRetries } from "./kv-put.mjs";

// Allowed difference between the runner's clock and Cloudflare's when checking the stored expiration.
// TTL + slack = 85920 s, still well under 24 h (86400 s).
export const EXPIRY_SLACK_S = 120;
import { argValue } from "./validate.mjs";

function metaUrl({ accountId, namespaceId, key }) {
  return `${API}/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces/${encodeURIComponent(namespaceId)}/metadata/${encodeURIComponent(key)}`;
}
function listUrl({ accountId, namespaceId }) {
  return `${API}/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces/${encodeURIComponent(namespaceId)}/keys?prefix=${encodeURIComponent("snap:")}`;
}
function valUrl({ accountId, namespaceId, key }) {
  return `${API}/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces/${encodeURIComponent(namespaceId)}/values/${encodeURIComponent(key)}`;
}

/** expiration (epoch seconds) must be > now and <= fetched_at + TTL + slack. Returns "" or the reason. */
export function expiryProblem(expiration, fetchedAt, now = Date.now()) {
  if (!Number.isFinite(expiration)) return "no expiration";
  const t = Date.parse(fetchedAt);
  if (expiration * 1000 <= now) return "already expired";
  if (expiration * 1000 > t + (TTL + EXPIRY_SLACK_S) * 1000) return "expiration later than fetched_at + 23 h 50 min";
  return "";
}

/** One list call (names, expiration, metadata only; never values). Returns Map name -> expiration, or null. */
export async function listExpirations({ token, accountId, namespaceId, fetchImpl = fetch, sleep }) {
  try {
    const r = await withRetries(() => fetchImpl(listUrl({ accountId, namespaceId }), { headers: { Authorization: `Bearer ${token}` } }), { sleep });
    if (!r.ok) return null;
    const b = await r.json().catch(() => null);
    if (!b || !Array.isArray(b.result)) return null;
    return new Map(b.result.map((k) => [k.name, k.expiration]));
  } catch {
    return null;
  }
}

export async function verifyKey({ token, accountId, namespaceId, key, localText, fetchImpl = fetch, sleep }) {
  const headers = { Authorization: `Bearer ${token}` };
  const want = fetchedAtOf(localText);
  try {
    const vr = await withRetries(() => fetchImpl(valUrl({ accountId, namespaceId, key }), { headers }), { sleep });
    if (!vr.ok) return { ok: false, why: `value status ${vr.status}` };
    const buf = Buffer.from(await vr.arrayBuffer());
    if (buf.length !== Buffer.byteLength(localText, "utf8")) return { ok: false, why: "byte length differs" };
    let inner;
    try {
      inner = fetchedAtOf(buf.toString("utf8"));
    } catch {
      return { ok: false, why: "stored value is not the expected JSON" };
    }
    if (inner !== want) return { ok: false, why: "fetched_at inside value differs" };
    const mr = await withRetries(() => fetchImpl(metaUrl({ accountId, namespaceId, key }), { headers }), { sleep });
    if (!mr.ok) return { ok: false, why: `metadata status ${mr.status}` };
    const mb = await mr.json().catch(() => null);
    if (mb?.result?.fetched_at !== want) return { ok: false, why: "metadata.fetched_at differs" };
    return { ok: true };
  } catch {
    return { ok: false, why: "network error" };
  }
}

export async function main(argv, { env = process.env, fetchImpl = fetch, sleep, log = console.log, now = () => Date.now() } = {}) {
  const dir = argValue(argv, "--dir", "site/public");
  const { cfg, missing } = readEnv(env);
  if (missing.length) {
    log(`kv-verify: FAIL (missing env: ${missing.join(", ")})`);
    return 1;
  }
  let allOk = true;
  const exp = await listExpirations({ ...cfg, fetchImpl, sleep });
  for (const { key, file } of KEYS) {
    let localText;
    try {
      localText = fs.readFileSync(path.join(dir, file), "utf8");
    } catch {
      log(`kv-verify: ${key} FAIL (local file missing)`);
      allOk = false;
      continue;
    }
    let r = await verifyKey({ ...cfg, key, localText, fetchImpl, sleep });
    if (r.ok) {
      const why = exp ? expiryProblem(exp.get(key), fetchedAtOf(localText), now()) : "key list unavailable";
      if (why) r = { ok: false, why };
    }
    log(`kv-verify: ${key} ${r.ok ? "OK" : `FAIL (${r.why})`}`);
    if (!r.ok) allOk = false;
  }
  log(allOk ? "kv-verify: OK" : "kv-verify: FAIL");
  return allOk ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
