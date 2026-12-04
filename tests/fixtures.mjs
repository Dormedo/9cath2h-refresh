// In-memory fixtures for the tests. Ids, names and tokens are generated at runtime; nothing here is real data.
import crypto from "node:crypto";

export const WINDOWS = ["S", "L14", "L7", "PSR"];

/** A clearly fake token, generated at runtime (never a real credential). */
export function fakeToken(prefix = "") {
  return prefix + "FAKE" + crypto.randomBytes(24).toString("hex").toUpperCase().slice(0, 20) + "x" + crypto.randomBytes(10).toString("hex");
}

export function fakeId(base = 1000) {
  return String(base + crypto.randomInt(0, 8000));
}

function player(i) {
  return { slot: "UTIL", name: `Test Player ${i}`, nba: "TST", positions: "PG,SG", injury: null, stats: { pts: 10 + i, reb: 5, ast: 3, stl: 1, blk: 1, tov: 2, fg: 0.45, ft: 0.8, tpm: 2 } };
}

/**
 * Build a consistent (trade_stats, yahoo_rosters) pair.
 * @param {object} o leagues, teams per league, players per team, missing (# trade_stats entries to drop),
 *   ageMin (age of fetched_at), emptyRoster (make one roster empty), dropS (drop the S entry of N teams)
 */
export function makePair({ leagues = 3, teams = 16, players = 13, missing = 0, ageMin = 1, emptyRoster = false, dropS = 0, now = Date.now() } = {}) {
  const fetched_at = new Date(now - ageMin * 60000).toISOString();
  const roster = { fetched_at, timezone: "UTC", source: "fixture", leagues: [] };
  const ts = { fetched_at, source: "fixture", teams: {} };
  const used = new Set();
  for (let l = 0; l < leagues; l++) {
    let id;
    do id = fakeId(10000); while (used.has(id));
    used.add(id);
    const L = { n: l + 1, id, name: `League ${l + 1}`, teams: [] };
    for (let t = 1; t <= teams; t++) {
      const ps = Array.from({ length: players }, (_, i) => player(i));
      L.teams.push({ id: String(t), name: `Team ${t}`, logo: "logo.png", url: "about:blank", roster: ps.map((p) => ({ slot: p.slot, name: p.name, nba: p.nba, positions: p.positions })) });
      for (const w of WINDOWS) ts.teams[`${id}|${t}|${w}`] = { team_name: `Team ${t}`, unavailable: false, estimated: [], players: ps };
    }
    roster.leagues.push(L);
  }
  if (emptyRoster) roster.leagues[0].teams[0].roster = [];
  const keys = Object.keys(ts.teams).filter((k) => !k.endsWith("|S"));
  for (let i = 0; i < missing; i++) delete ts.teams[keys[i]];
  for (let i = 0; i < dropS; i++) delete ts.teams[`${roster.leagues[0].id}|${i + 1}|S`];
  // pad the rosters file over the 100 KB minimum the way real logos/urls/names do
  roster.padding = "x".repeat(110 * 1024);
  return { tradeStatsText: JSON.stringify(ts), rostersText: JSON.stringify(roster, null, 2) + "\n", roster, ts, fetched_at };
}
