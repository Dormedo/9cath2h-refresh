#!/usr/bin/env node
// Publish the snapshot pair to Cloudflare Workers KV through the REST API.
//
//   node scripts/kv-put.mjs [--dir site/public]            (needs env, see below)
//   node scripts/kv-put.mjs [--dir site/public] --dry-run  (validates, prints sizes, no network, no env needed)
//
// Env: CLOUDFLARE_API_TOKEN (Account > Workers KV Storage > Edit), CLOUDFLARE_ACCOUNT_ID, KV_NAMESPACE_ID.
// Request per key:
//   PUT https://api.cloudflare.com/client/v4/accounts/{account}/storage/kv/namespaces/{ns}/values/{key}?expiration_ttl=<n>
//   multipart/form-data: value = raw JSON text, metadata = {"fetched_at": "<fetched_at from inside the JSON>"}
//   Authorization header only; the token is never logged.
//
// TTL contract (the site's SNAPSHOT_MAX_AGE_S): a Yahoo copy may live at most 85800 s = 23 h 50 min after its
// fetched_at, always < 24 h (Yahoo: cached copies must be replaced within 24 h). KV counts expiration_ttl from the
// PUT, not from fetched_at, so each PUT sends n = 85800 - (seconds since fetched_at) (ttlFor), never more than 85800
// and never less than KV's 60 s minimum (then nothing is written). The site serves a copy only while its
// metadata.fetched_at is <= 23 h 50 min old, independent of the TTL.
//
// Write order: snap:trade_stats FIRST, then snap:yahoo_rosters.
//   - build_yahoo_rosters.mjs derives the rosters from trade_stats and copies its fetched_at, so the pair is
//     consistent exactly when both metadata.fetched_at values are equal; the site can check that.
//   - yahoo_rosters is written last and acts as the "commit marker": a reader that sees the new rosters
//     can rely on the matching trade_stats already being stored.
//   - If the trade_stats write fails, the rosters are NOT written, so the old (consistent) pair stays.
//   - The two writes happen within seconds; a mismatched pair can only be visible for that window
//     (plus KV's normal edge propagation delay, up to ~60 s) or, if the second write fails after all
//     retries, until the next run / until the old value expires (fetched_at + 23 h 50 min). Either way the job
//     fails visibly.
// Output: key, byte size, OK/FAIL and Cloudflare's sanitised error code/message only.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sanitize } from "./redact.mjs";
import { validateSnapshots, argValue, readPair } from "./validate.mjs";

export const API = "https://api.cloudflare.com/client/v4";
export const TTL = 85800; // 23 h 50 min: the maximum expiration_ttl = the site's SNAPSHOT_MAX_AGE_S (< 86400)
export const MIN_TTL = 60; // Cloudflare KV minimum

/** Seconds the copy may still live: until fetched_at + TTL, capped at TTL. 0 when fetched_at does not parse. */
export function ttlFor(fetchedAt, now = Date.now()) {
  const t = Date.parse(fetchedAt);
  if (!Number.isFinite(t)) return 0;
  return Math.min(TTL, Math.floor((t + TTL * 1000 - now) / 1000));
}
export const KEYS = [
  { key: "snap:trade_stats", file: "trade_stats.json" },
  { key: "snap:yahoo_rosters", file: "yahoo_rosters.json" },
];

export function valueUrl({ accountId, namespaceId, key }) {
  return `${API}/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces/${encodeURIComponent(namespaceId)}/values/${encodeURIComponent(key)}`;
}

export function fetchedAtOf(text) {
  const v = JSON.parse(text).fetched_at;
  if (typeof v !== "string" || Number.isNaN(Date.parse(v))) throw new Error("fetched_at missing");
  return v;
}

/** Cloudflare `errors` -> "code message; code message" (sanitised, short). Never the whole body. */
export function cfErrors(body) {
  const list = body && Array.isArray(body.errors) ? body.errors : [];
  if (!list.length) return "no error details";
  return list
    .slice(0, 3)
    .map((e) => `${Number.isFinite(e?.code) ? e.code : "?"} ${sanitize(String(e?.message ?? "")).slice(0, 120)}`)
    .join("; ");
}

const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const RETRYABLE = (status) => status === 429 || status >= 500;

/**
 * Run `attempt` with up to `retries` retries on network errors / 429 / 5xx, exponential backoff.
 * `attempt` resolves to a Response. Returns the last Response, or throws the last network error.
 */
export async function withRetries(attempt, { retries = 3, baseMs = 1000, sleep = realSleep } = {}) {
  let lastErr = null;
  for (let i = 0; i <= retries; i++) {
    if (i > 0) await sleep(baseMs * 2 ** (i - 1));
    try {
      const res = await attempt();
      if (!RETRYABLE(res.status) || i === retries) return res;
      lastErr = null;
    } catch (e) {
      lastErr = e;
      if (i === retries) throw new Error("network error");
    }
  }
  throw lastErr || new Error("retries exhausted");
}

/** PUT one value. Returns { ok, status, error } (error is sanitised). */
export async function putValue({ accountId, namespaceId, token, key, value, metadata, ttl = TTL, fetchImpl = fetch, sleep, retries = 3, baseMs }) {
  if (!Number.isInteger(ttl) || ttl < MIN_TTL || ttl > TTL) return { ok: false, status: 0, error: `expiration_ttl ${ttl} outside [${MIN_TTL}, ${TTL}]` };
  const url = `${valueUrl({ accountId, namespaceId, key })}?expiration_ttl=${ttl}`;
  let res;
  try {
    res = await withRetries(
      () => {
        const form = new FormData();
        // a Blob part is sent byte-for-byte (string parts would get their line breaks normalised to CRLF)
        form.append("value", new Blob([value], { type: "application/json" }));
        form.append("metadata", JSON.stringify(metadata));
        return fetchImpl(url, { method: "PUT", headers: { Authorization: `Bearer ${token}` }, body: form });
      },
      { retries, sleep, baseMs },
    );
  } catch {
    return { ok: false, status: 0, error: "network error" };
  }
  let body = null;
  try {
    body = await res.json();
  } catch {
    /* non-JSON body: ignored, never printed */
  }
  const ok = res.ok && body?.success === true;
  return { ok, status: res.status, error: ok ? null : cfErrors(body) };
}

export function readEnv(env = process.env) {
  const need = { token: "CLOUDFLARE_API_TOKEN", accountId: "CLOUDFLARE_ACCOUNT_ID", namespaceId: "KV_NAMESPACE_ID" };
  const out = {};
  const missing = [];
  for (const [k, name] of Object.entries(need)) {
    if (env[name]) out[k] = env[name];
    else missing.push(name);
  }
  return { cfg: out, missing };
}

export async function main(argv, { env = process.env, fetchImpl = fetch, sleep, log = console.log, now = () => Date.now() } = {}) {
  const dir = argValue(argv, "--dir", "site/public");
  const dry = argv.includes("--dry-run");
  let pair;
  try {
    pair = readPair(dir);
  } catch {
    log("kv-put: FAIL (input files missing)");
    return 1;
  }
  const v = validateSnapshots({ ...pair, now: now(), maxAgeMin: Number(argValue(argv, "--max-age-min", dry ? "1e12" : "30")) });
  if (!v.ok) {
    for (const e of v.errors) log(`error: ${e}`);
    log("kv-put: FAIL (validation)");
    return 1;
  }
  const items = KEYS.map(({ key, file }) => {
    const value = fs.readFileSync(path.join(dir, file), "utf8");
    return { key, value, bytes: Buffer.byteLength(value, "utf8"), metadata: { fetched_at: fetchedAtOf(value) } };
  });
  if (items[0].metadata.fetched_at !== items[1].metadata.fetched_at) {
    log("kv-put: FAIL (fetched_at differs between the two files)");
    return 1;
  }
  if (dry) {
    for (const it of items) log(`dry-run: would PUT ${it.key} bytes ${it.bytes} metadata.fetched_at <set> expiration_ttl <= ${TTL}`);
    log("kv-put: DRY-RUN OK (no network)");
    return 0;
  }
  const { cfg, missing } = readEnv(env);
  if (missing.length) {
    log(`kv-put: FAIL (missing env: ${missing.join(", ")})`);
    return 1;
  }
  for (const it of items) {
    // computed right before each PUT, so the copy never outlives fetched_at + 23 h 50 min
    const ttl = ttlFor(it.metadata.fetched_at, now());
    if (ttl < MIN_TTL) {
      log(`kv-put: ${it.key} FAIL (fetched_at too old for a ${MIN_TTL} s TTL)`);
      return 1;
    }
    const r = await putValue({ ...cfg, key: it.key, value: it.value, metadata: it.metadata, ttl, fetchImpl, sleep });
    if (!r.ok) {
      log(`kv-put: ${it.key} FAIL status ${r.status} ${r.error}`);
      return 1;
    }
    log(`kv-put: ${it.key} OK bytes ${it.bytes} expiration_ttl ${ttl}`);
  }
  log("kv-put: OK");
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
