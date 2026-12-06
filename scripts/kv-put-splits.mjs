#!/usr/bin/env node
// Publish the "Starter OUT" splits doc (built by the site's scripts/build_without_splits.mjs) to Cloudflare Workers
// KV as snap:without_splits, but only when its content changed. Used by .github/workflows/starters-out.yml (every
// 15 min).
//
//   node scripts/kv-put-splits.mjs --file <without-splits.json>            (needs env, see below)
//   node scripts/kv-put-splits.mjs --file <without-splits.json> --dry-run  (validates, prints the hash prefix, no network)
//
// Env: CLOUDFLARE_API_TOKEN (Workers KV Storage > Edit on that namespace), CLOUDFLARE_ACCOUNT_ID, KV_NAMESPACE_ID.
//
// Contract (the site's worker/lib/snapshots.mjs validateExternalWrite("without_splits", ...)):
//   key       snap:without_splits
//   value     the raw JSON text of the doc (version 1, "fetched_at" as its second key, starters, schedule, ...)
//   metadata  {"fetched_at": "<the doc's fetched_at>", "hash": "<sha256 of the content without its timestamps>"}
//   lifetime  3 days (expiration_ttl of 3 * 24 * 3600 s); the site serves the copy while <= 3 days old and newer
//             than its deployed file. Not Yahoo data, so the 85800 s (23 h 50 min) Yahoo rule does not apply.
// Write only when needed (KV Free: 1000 writes a day for the whole account; this job runs up to ~96 times a day):
//   1. GET  .../metadata/snap:without_splits   (the value is never downloaded)
//   2. same hash AND that copy is younger than REFRESH_MIN (60 min)  -> no write ("unchanged")
//      otherwise (changed, older, missing, metadata unreadable)       -> PUT
// The hash leaves out fetched_at / generated_at / snapshot_status_at, so a run that only re-checked the same statuses
// and box scores does not write; the 60 min refresh keeps the page's "status last checked" time from drifting further.
// Output: one line (hash prefix, sizes, ages, OK / unchanged / FAIL with Cloudflare's sanitised error). Never the token,
// the account or namespace id, a URL or the document.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { API, readEnv, cfErrors, withRetries } from "./kv-put.mjs";
import { argValue } from "./validate.mjs";

export const KEY = "snap:without_splits";
export const SPLITS_TTL = 3 * 24 * 3600; // 3 days = the site's EXTERNAL_TTL_S.without_splits
export const REFRESH_MIN = 60;
export const MAX_AGE_MIN = 30; // a doc older than this is not published (the build runs right before)
export const FUTURE_SKEW_MIN = 10;
export const MIN_STARTERS = 50;
const YMD = /^\d{4}-\d{2}-\d{2}$/;

/** Problems with a splits doc (empty list = OK). */
export function validateSplitsDoc(doc, now = Date.now()) {
  const errors = [];
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return ["not an object"];
  if (doc.version !== 1) errors.push("version must be 1");
  const at = typeof doc.fetched_at === "string" && /^\d{4}-\d{2}-\d{2}T/.test(doc.fetched_at) ? Date.parse(doc.fetched_at) : NaN;
  if (!Number.isFinite(at)) errors.push("fetched_at missing or not ISO");
  else {
    if (at - now > FUTURE_SKEW_MIN * 60000) errors.push("fetched_at in the future");
    if (now - at > MAX_AGE_MIN * 60000) errors.push(`fetched_at older than ${MAX_AGE_MIN} min`);
  }
  const starters = doc.starters && typeof doc.starters === "object" && !Array.isArray(doc.starters) ? Object.values(doc.starters) : null;
  if (!starters) errors.push("starters missing");
  else {
    if (starters.length < MIN_STARTERS) errors.push(`too few starters: ${starters.length}`);
    if (starters.some((s) => !s || !s.id || typeof s.team !== "string" || !Array.isArray(s.beneficiaries))) errors.push("bad starter row");
  }
  if (!doc.schedule || typeof doc.schedule !== "object") errors.push("schedule missing");
  if (!YMD.test(String(doc.nights_through || ""))) errors.push("nights_through missing");
  if (!YMD.test(String(doc.slate || ""))) errors.push("slate missing");
  return errors;
}

/** sha256 of the doc without its timestamps (key order kept: the builder writes a stable order). */
export function contentHash(doc) {
  const { fetched_at, generated_at, snapshot_status_at, ...rest } = doc;
  return crypto.createHash("sha256").update(JSON.stringify(rest)).digest("hex");
}

function keyUrl({ accountId, namespaceId }, kind) {
  return `${API}/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces/${encodeURIComponent(namespaceId)}/${kind}/${encodeURIComponent(KEY)}`;
}

/** Current KV metadata: { meta } (null when the key does not exist) or { error } (sanitised). */
export async function readMeta(cfg, fetchImpl = fetch) {
  let res;
  try {
    res = await fetchImpl(keyUrl(cfg, "metadata"), { method: "GET", headers: { Authorization: `Bearer ${cfg.token}` } });
  } catch {
    return { error: "network error" };
  }
  if (res.status === 404) { try { await res.body?.cancel(); } catch { /* ignored */ } return { meta: null }; }
  if (!res.ok) { try { await res.body?.cancel(); } catch { /* ignored */ } return { error: `status ${res.status}` }; }
  try {
    const body = await res.json();
    if (body?.success !== true) return { error: "bad metadata" };
    const r = body.result && typeof body.result === "object" ? body.result : {};
    return { meta: { fetched_at: typeof r.fetched_at === "string" ? r.fetched_at : null, hash: typeof r.hash === "string" ? r.hash : null } };
  } catch {
    return { error: "bad metadata" };
  }
}

/** Write or not: { write: bool, why } */
export function decide(meta, hash, now = Date.now()) {
  if (!meta) return { write: true, why: "no copy in KV" };
  const age = (now - Date.parse(meta.fetched_at || "")) / 60000;
  if (!Number.isFinite(age)) return { write: true, why: "KV copy without fetched_at" };
  if (meta.hash !== hash) return { write: true, why: "content changed" };
  if (age >= REFRESH_MIN) return { write: true, why: `unchanged but KV copy ${Math.round(age)} min old` };
  return { write: false, why: `unchanged, KV copy ${Math.round(age)} min old` };
}

/** PUT the value. Returns { ok, status, error } (error sanitised). */
export async function putSplits(cfg, value, metadata, { fetchImpl = fetch, sleep, retries = 3, baseMs } = {}) {
  const url = `${keyUrl(cfg, "values")}?expiration_ttl=${SPLITS_TTL}`;
  let res;
  try {
    res = await withRetries(() => {
      const form = new FormData();
      form.append("value", new Blob([value], { type: "application/json" }));
      form.append("metadata", JSON.stringify(metadata));
      return fetchImpl(url, { method: "PUT", headers: { Authorization: `Bearer ${cfg.token}` }, body: form });
    }, { retries, sleep, baseMs });
  } catch {
    return { ok: false, status: 0, error: "network error" };
  }
  let body = null;
  try { body = await res.json(); } catch { /* never printed */ }
  const ok = res.ok && body?.success === true;
  let error = ok ? null : cfErrors(body);
  if (!ok && (res.status === 401 || res.status === 403)) error = `auth error (the token may not write this namespace): ${error}`;
  return { ok, status: res.status, error };
}

export async function main(argv, { env = process.env, fetchImpl = fetch, sleep, log = console.log, now = () => Date.now() } = {}) {
  const file = argValue(argv, "--file", "");
  const dry = argv.includes("--dry-run");
  let value, doc;
  try {
    value = fs.readFileSync(file, "utf8");
    doc = JSON.parse(value);
  } catch {
    log("kv-put-splits: FAIL (input file missing or not JSON)");
    return 1;
  }
  const errors = validateSplitsDoc(doc, now());
  if (errors.length) {
    for (const e of errors) log(`error: ${e}`);
    log("kv-put-splits: FAIL (validation)");
    return 1;
  }
  const hash = contentHash(doc);
  const bytes = Buffer.byteLength(value, "utf8");
  const n = Object.keys(doc.starters).length;
  if (dry) {
    log(`dry-run: would PUT ${KEY} bytes ${bytes} starters ${n} hash ${hash.slice(0, 12)} expiration_ttl ${SPLITS_TTL}`);
    log("kv-put-splits: DRY-RUN OK (no network)");
    return 0;
  }
  const { cfg, missing } = readEnv(env);
  if (missing.length) {
    log(`kv-put-splits: FAIL (missing env: ${missing.join(", ")})`);
    return 1;
  }
  const cur = await readMeta(cfg, fetchImpl);
  const d = cur.error ? { write: true, why: `metadata unreadable (${cur.error})` } : decide(cur.meta, hash, now());
  if (!d.write) {
    log(`kv-put-splits: ${KEY} ${d.why}, hash ${hash.slice(0, 12)}: no write`);
    return 0;
  }
  const r = await putSplits(cfg, value, { fetched_at: doc.fetched_at, hash }, { fetchImpl, sleep });
  if (!r.ok) {
    log(`kv-put-splits: ${KEY} FAIL status ${r.status} ${r.error}`);
    return 1;
  }
  log(`kv-put-splits: ${KEY} OK (${d.why}) bytes ${bytes} starters ${n} hash ${hash.slice(0, 12)} expiration_ttl ${SPLITS_TTL}`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
