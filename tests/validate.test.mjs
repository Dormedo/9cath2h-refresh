import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { validateSnapshots } from "../scripts/validate.mjs";
import { makePair } from "./fixtures.mjs";

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "validate.mjs");

test("a good pair passes", () => {
  const p = makePair();
  const r = validateSnapshots(p);
  assert.deepEqual(r.errors, []);
  assert.equal(r.ok, true);
  assert.equal(r.counts.expected_jobs, 3 * 16 * 4);
  assert.equal(r.counts.teams_in_trade_stats, 192);
});

test("small failure ratio passes, >10 % missing fails", () => {
  assert.equal(validateSnapshots(makePair({ missing: 10 })).ok, true);
  const r = validateSnapshots(makePair({ missing: 25 }));
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /teams/.test(e)));
});

test("old or missing fetched_at fails", () => {
  assert.equal(validateSnapshots(makePair({ ageMin: 45 })).ok, false);
  const p = makePair();
  const ts = JSON.parse(p.tradeStatsText);
  delete ts.fetched_at;
  assert.equal(validateSnapshots({ ...p, tradeStatsText: JSON.stringify(ts) }).ok, false);
  assert.equal(validateSnapshots(makePair({ ageMin: -60 })).ok, false, "future");
});

test("invalid JSON fails", () => {
  const p = makePair();
  assert.equal(validateSnapshots({ ...p, tradeStatsText: p.tradeStatsText.slice(0, -5) }).ok, false);
  assert.equal(validateSnapshots({ ...p, rostersText: "{" + p.rostersText }).ok, false);
});

test("empty roster, stale roster and fetched_at mismatch fail", () => {
  assert.equal(validateSnapshots(makePair({ emptyRoster: true })).ok, false);
  assert.equal(validateSnapshots(makePair({ dropS: 1 })).ok, false);
  assert.equal(validateSnapshots({ ...makePair({ dropS: 1 }), allowStaleRosters: 1 }).ok, true);
  const p = makePair();
  const r = JSON.parse(p.rostersText);
  r.fetched_at = new Date(0).toISOString();
  assert.equal(validateSnapshots({ ...p, rostersText: JSON.stringify(r) + " ".repeat(1) }).ok, false);
});

test("size bounds", () => {
  const p = makePair({ leagues: 1, teams: 2, players: 2 });
  const r = validateSnapshots(p);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /size/.test(e)));
});

test("league mode checks one league only", () => {
  const p = makePair();
  const ts = JSON.parse(p.tradeStatsText);
  const lid = p.roster.leagues[0].id;
  for (const k of Object.keys(ts.teams)) if (!k.startsWith(lid + "|")) delete ts.teams[k];
  ts.fetched_at = new Date().toISOString();
  const res = validateSnapshots({ tradeStatsText: JSON.stringify(ts), rostersText: p.rostersText, league: lid });
  assert.deepEqual(res.errors, []);
  assert.equal(res.counts.expected_jobs, 64);
  // full mode rejects the same single-league file
  assert.equal(validateSnapshots({ tradeStatsText: JSON.stringify(ts), rostersText: p.rostersText }).ok, false);
});

test("CLI prints counts only and exits non-zero on failure", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "val-"));
  try {
    const p = makePair();
    fs.writeFileSync(path.join(dir, "trade_stats.json"), p.tradeStatsText);
    fs.writeFileSync(path.join(dir, "yahoo_rosters.json"), p.rostersText);
    let r = spawnSync(process.execPath, [script, "--dir", dir], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout);
    assert.match(r.stdout, /validate: OK/);
    for (const L of p.roster.leagues) assert.ok(!r.stdout.includes(L.id), "no league id in output");
    assert.ok(!r.stdout.includes("Test Player"));
    fs.writeFileSync(path.join(dir, "trade_stats.json"), "not json");
    r = spawnSync(process.execPath, [script, "--dir", dir], { encoding: "utf8" });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /validate: FAIL/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
