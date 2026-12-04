#!/usr/bin/env node
// Read both keys back from Workers KV (REST API) and compare with the local files:
//   GET .../values/{key}    -> byte length must equal the local file, fetched_at inside must match
//   GET .../metadata/{key}  -> metadata.fetched_at must equal the local file's fetched_at
// Env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, KV_NAMESPACE_ID. Prints only OK/FAIL per key.
//   node scripts/kv-verify.mjs [--dir site/public]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { API, KEYS, fetchedAtOf, readEnv, withRetries } from "./kv-put.mjs";
import { argValue } from "./validate.mjs";

function metaUrl({ accountId, namespaceId, key }) {
  return `${API}/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces/${encodeURIComponent(namespaceId)}/metadata/${encodeURIComponent(key)}`;
}
function valUrl({ accountId, namespaceId, key }) {
  return `${API}/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces/${encodeURIComponent(namespaceId)}/values/${encodeURIComponent(key)}`;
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

export async function main(argv, { env = process.env, fetchImpl = fetch, sleep, log = console.log } = {}) {
  const dir = argValue(argv, "--dir", "site/public");
  const { cfg, missing } = readEnv(env);
  if (missing.length) {
    log(`kv-verify: FAIL (missing env: ${missing.join(", ")})`);
    return 1;
  }
  let allOk = true;
  for (const { key, file } of KEYS) {
    let localText;
    try {
      localText = fs.readFileSync(path.join(dir, file), "utf8");
    } catch {
      log(`kv-verify: ${key} FAIL (local file missing)`);
      allOk = false;
      continue;
    }
    const r = await verifyKey({ ...cfg, key, localText, fetchImpl, sleep });
    log(`kv-verify: ${key} ${r.ok ? "OK" : `FAIL (${r.why})`}`);
    if (!r.ok) allOk = false;
  }
  log(allOk ? "kv-verify: OK" : "kv-verify: FAIL");
  return allOk ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
