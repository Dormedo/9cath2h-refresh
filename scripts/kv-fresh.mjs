#!/usr/bin/env node
// Is a fresh Yahoo pair already in Workers KV? Used only by the 10:00 UTC fallback run of refresh-yahoo.yml, which
// skips the work (green) when the 08:00 UTC main run already succeeded.
//
//   node scripts/kv-fresh.mjs [--max-age-min 360]
//
// For BOTH keys (snap:trade_stats, snap:yahoo_rosters) one request each to the metadata endpoint
//   GET https://api.cloudflare.com/client/v4/accounts/{account}/storage/kv/namespaces/{ns}/metadata/{key}
// (the value itself is never downloaded). Fresh only if both metadata.fetched_at exist, parse, are identical (a
// consistent pair: kv-put writes trade_stats first, so a mismatch means the main run stopped half-way), are at most
// FUTURE_SKEW_MIN in the future and younger than --max-age-min (default 360 = 6 h).
// Any error (404, 5xx, network, unparsable body, missing env) counts as NOT fresh, so the fallback does the work.
//
// Env: CLOUDFLARE_API_TOKEN (sent only in the Authorization header), CLOUDFLARE_ACCOUNT_ID, KV_NAMESPACE_ID,
//      GITHUB_OUTPUT (optional: `fresh=true|false` is appended there).
// Output: one line with ages in minutes or a sanitised reason (HTTP status / "network error" / "bad metadata").
// Never headers, tokens, ids, URLs or response bodies. Always exits 0.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { API, KEYS, readEnv } from "./kv-put.mjs";
import { argValue } from "./validate.mjs";

export const DEFAULT_MAX_AGE_MIN = 360;
export const FUTURE_SKEW_MIN = 5;

function metaUrl({ accountId, namespaceId, key }) {
  return `${API}/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces/${encodeURIComponent(namespaceId)}/metadata/${encodeURIComponent(key)}`;
}

/** fetched_at from the metadata endpoint, or { error } with a sanitised reason. */
async function readFetchedAt({ token, accountId, namespaceId, key, fetchImpl }) {
  let res;
  try {
    res = await fetchImpl(metaUrl({ accountId, namespaceId, key }), { method: "GET", headers: { Authorization: `Bearer ${token}` } });
  } catch {
    return { error: "network error" };
  }
  if (!res || !res.ok) {
    try { await res?.body?.cancel(); } catch { /* ignored */ }
    return { error: `status ${Number(res?.status) || 0}` };
  }
  let body;
  try {
    body = await res.json();
  } catch {
    return { error: "bad metadata" };
  }
  const at = body?.success === true ? body?.result?.fetched_at : undefined;
  if (typeof at !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(at) || !Number.isFinite(Date.parse(at))) return { error: "bad metadata" };
  return { at };
}

/**
 * @returns {Promise<{ fresh: boolean, ages: Record<string, number>, reason: string }>} ages in whole minutes
 */
export async function checkFresh({ token, accountId, namespaceId, fetchImpl = fetch, now = Date.now(), maxAgeMin = DEFAULT_MAX_AGE_MIN }) {
  const ages = {};
  const ats = [];
  for (const { key } of KEYS) {
    const r = await readFetchedAt({ token, accountId, namespaceId, key, fetchImpl });
    if (r.error) return { fresh: false, ages, reason: `${key} ${r.error}` };
    const ageMin = (now - Date.parse(r.at)) / 60000;
    ages[key] = Math.round(ageMin);
    ats.push(r.at);
    if (ageMin < -FUTURE_SKEW_MIN) return { fresh: false, ages, reason: `${key} fetched_at in the future` };
    if (!(ageMin < maxAgeMin)) return { fresh: false, ages, reason: `${key} older than ${maxAgeMin} min` };
  }
  if (ats[0] !== ats[1]) return { fresh: false, ages, reason: "fetched_at differs between the two keys" };
  return { fresh: true, ages, reason: "" };
}

export async function main(argv, { env = process.env, fetchImpl = fetch, log = console.log, now = () => Date.now() } = {}) {
  const raw = Number(argValue(argv, "--max-age-min", String(DEFAULT_MAX_AGE_MIN)));
  const maxAgeMin = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_AGE_MIN;
  const { cfg, missing } = readEnv(env);
  let result;
  if (missing.length) result = { fresh: false, ages: {}, reason: `missing env: ${missing.join(", ")}` };
  else {
    try {
      result = await checkFresh({ ...cfg, fetchImpl, now: now(), maxAgeMin });
    } catch {
      result = { fresh: false, ages: {}, reason: "error" };
    }
  }
  const ages = KEYS.map(({ key }) => `${key.replace(/^snap:/, "")} ${key in result.ages ? result.ages[key] + " min" : "-"}`).join(", ");
  log(`kv-fresh: fresh=${result.fresh} (${ages}; limit ${maxAgeMin} min)${result.reason ? ` ${result.reason}` : ""}`);
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `fresh=${result.fresh}\n`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
