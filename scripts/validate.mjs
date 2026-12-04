#!/usr/bin/env node
// Sanity checks on the freshly built snapshot pair before anything is published to KV.
//
//   node scripts/validate.mjs [--dir site/public] [--max-age-min 30] [--min-ratio 0.9] [--allow-stale-rosters 0]
//   node scripts/validate.mjs --dir <tmp>/public --league <id>     (single-league smoke test, see README)
//
// Full mode (the scheduled refresh) fails unless:
//   - both files are valid JSON and within the size bounds (100 KB < size < 20 MB);
//   - trade_stats.fetched_at parses, is not in the future and is < --max-age-min minutes old;
//   - yahoo_rosters.fetched_at is identical to trade_stats.fetched_at (build_yahoo_rosters copies it);
//   - expected jobs = sum over leagues in yahoo_rosters of (teams x 4 windows S,L14,L7,PSR), exactly what
//     build_trade_stats.mjs enqueues; teams present in trade_stats >= --min-ratio x expected (so the
//     failure ratio is <= 10 %), and every present entry has players;
//   - every roster in yahoo_rosters has players, and at most --allow-stale-rosters (default 0) teams kept
//     an older roster because their "S" page failed (an older roster may be older than 24 h).
// League mode (--league <id>) checks trade_stats against that league only (expected = its teams x 4),
// relaxes the minimum size to 10 KB and does not require yahoo_rosters to be fresh (build_yahoo_rosters
// is not run in the smoke test).
// Output: counts only. Never ids, names or URLs.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const WINDOWS = ["S", "L14", "L7", "PSR"];
const KB = 1024;
const MB = 1024 * KB;

function parse(text, label, errors) {
  try {
    return JSON.parse(text);
  } catch {
    errors.push(`${label}: not valid JSON`);
    return null;
  }
}

/**
 * Validate the pair. Inputs are raw texts so tests can build fixtures in memory.
 * @returns {{ ok: boolean, errors: string[], counts: Record<string, number> }}
 */
export function validateSnapshots({
  tradeStatsText,
  rostersText,
  now = Date.now(),
  maxAgeMin = 30,
  minRatio = 0.9,
  allowStaleRosters = 0,
  league = null,
}) {
  const errors = [];
  const counts = {};
  const tsBytes = Buffer.byteLength(tradeStatsText ?? "", "utf8");
  const rBytes = Buffer.byteLength(rostersText ?? "", "utf8");
  counts.trade_stats_bytes = tsBytes;
  counts.yahoo_rosters_bytes = rBytes;
  const minBytes = league ? 10 * KB : 100 * KB;
  const maxBytes = 20 * MB;
  if (!(tsBytes > minBytes && tsBytes < maxBytes)) errors.push(`trade_stats: size ${tsBytes} outside (${minBytes}, ${maxBytes})`);
  if (!(rBytes > (league ? 1 * KB : 100 * KB) && rBytes < maxBytes)) errors.push(`yahoo_rosters: size ${rBytes} outside bounds`);

  const ts = parse(tradeStatsText, "trade_stats", errors);
  const yr = parse(rostersText, "yahoo_rosters", errors);
  if (!ts || !yr) return { ok: false, errors, counts };

  // fetched_at
  const t = Date.parse(ts.fetched_at);
  if (typeof ts.fetched_at !== "string" || Number.isNaN(t)) errors.push("trade_stats: fetched_at missing or not a date");
  else {
    const ageMin = (now - t) / 60000;
    counts.age_minutes = Math.round(ageMin * 10) / 10;
    if (ageMin < -5) errors.push("trade_stats: fetched_at is in the future");
    if (ageMin >= maxAgeMin) errors.push(`trade_stats: fetched_at is ${Math.round(ageMin)} min old (limit ${maxAgeMin})`);
  }
  if (!league && yr.fetched_at !== ts.fetched_at) errors.push("yahoo_rosters: fetched_at differs from trade_stats.fetched_at");

  // structure
  if (!ts.teams || typeof ts.teams !== "object") {
    errors.push("trade_stats: no teams object");
    return { ok: false, errors, counts };
  }
  if (!Array.isArray(yr.leagues) || !yr.leagues.length) {
    errors.push("yahoo_rosters: no leagues");
    return { ok: false, errors, counts };
  }

  const leagues = league ? yr.leagues.filter((L) => String(L.id) === String(league)) : yr.leagues;
  if (!leagues.length) errors.push("league: not found in yahoo_rosters");
  counts.leagues = leagues.length;
  let rosterTeams = 0, emptyRosters = 0, staleRosters = 0;
  const expectedKeys = new Set();
  for (const L of leagues) {
    for (const team of L.teams || []) {
      rosterTeams++;
      if (!Array.isArray(team.roster) || !team.roster.length) emptyRosters++;
      const s = ts.teams[`${L.id}|${team.id}|S`];
      if (!s || !Array.isArray(s.players) || !s.players.length) staleRosters++;
      for (const w of WINDOWS) expectedKeys.add(`${L.id}|${team.id}|${w}`);
    }
  }
  counts.teams_in_rosters = rosterTeams;
  counts.expected_jobs = expectedKeys.size;

  const keys = Object.keys(ts.teams);
  let present = 0, unexpected = 0, noPlayers = 0;
  for (const k of keys) {
    if (!expectedKeys.has(k)) {
      if (!league) unexpected++;
      continue;
    }
    present++;
    const e = ts.teams[k];
    if (!e || !Array.isArray(e.players) || !e.players.length) noPlayers++;
  }
  counts.teams_in_trade_stats = present;
  counts.failed_jobs = expectedKeys.size - present;
  counts.unexpected_entries = unexpected;
  counts.entries_without_players = noPlayers;
  counts.empty_rosters = emptyRosters;
  counts.stale_rosters = staleRosters;

  if (!expectedKeys.size) errors.push("expected jobs is 0");
  else if (present < minRatio * expectedKeys.size) errors.push(`trade_stats: ${present} of ${expectedKeys.size} teams (< ${minRatio * 100} %)`);
  if (noPlayers) errors.push(`trade_stats: ${noPlayers} entries without players`);
  if (unexpected) errors.push(`trade_stats: ${unexpected} entries not in yahoo_rosters`);
  if (emptyRosters) errors.push(`yahoo_rosters: ${emptyRosters} rosters without players`);
  if (!league && staleRosters > allowStaleRosters) errors.push(`yahoo_rosters: ${staleRosters} rosters not refreshed (allowed ${allowStaleRosters})`);

  return { ok: errors.length === 0, errors, counts };
}

export function argValue(argv, name, def) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : def;
}

export function readPair(dir) {
  return {
    tradeStatsText: fs.readFileSync(path.join(dir, "trade_stats.json"), "utf8"),
    rostersText: fs.readFileSync(path.join(dir, "yahoo_rosters.json"), "utf8"),
  };
}

function main(argv) {
  const dir = argValue(argv, "--dir", "site/public");
  let pair;
  try {
    pair = readPair(dir);
  } catch {
    console.log("validate: FAIL (trade_stats.json or yahoo_rosters.json missing)");
    return 1;
  }
  const res = validateSnapshots({
    ...pair,
    maxAgeMin: Number(argValue(argv, "--max-age-min", "30")),
    minRatio: Number(argValue(argv, "--min-ratio", "0.9")),
    allowStaleRosters: Number(argValue(argv, "--allow-stale-rosters", "0")),
    league: argValue(argv, "--league", null),
  });
  for (const [k, v] of Object.entries(res.counts)) console.log(`${k} ${v}`);
  for (const e of res.errors) console.log(`error: ${e}`);
  console.log(res.ok ? "validate: OK" : "validate: FAIL");
  return res.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
