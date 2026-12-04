import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sanitize, redactLine } from "../scripts/redact.mjs";
import { fakeToken, fakeId } from "./fixtures.mjs";

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "redact.mjs");

test("sanitize removes URLs, Yahoo ids, emails and token-like strings", () => {
  const lid = fakeId(10000), tid = "7";
  const tok = fakeToken("gh" + "p_");
  const hex = "ab12".repeat(10);
  const email = "someone" + "@" + "example.org";
  const s = sanitize(`GET https://basketball.fantasysports.yahoo.com/nba/${lid}/${tid}?stat1=S Bearer ${tok} ${hex} ${email} key ${lid}|${tid}|PSR`);
  assert.ok(!s.includes(lid), "league id removed");
  assert.ok(!s.includes(tok), "token removed");
  assert.ok(!s.includes(hex), "hex removed");
  assert.ok(!s.includes(email), "email removed");
  assert.ok(!s.includes("yahoo.com"), "host removed");
  assert.match(s, /<url>/);
  assert.match(s, /Bearer <redacted>/);
});

test("sanitize removes bare /nba/<id> paths and long base64", () => {
  const lid = fakeId(10000);
  const b64 = Buffer.from(fakeToken()).toString("base64");
  const s = sanitize(`path /nba/${lid}/3 blob ${b64}`);
  assert.ok(!s.includes(lid));
  assert.ok(!s.includes(b64));
});

test("redactLine passes only known count lines", () => {
  assert.equal(redactLine("teams 192 of 192 fails 0 bytes 1296593"), "teams 192 of 192 fails 0 bytes 1296593");
  assert.equal(redactLine("rosters updated 48 kept 0"), "rosters updated 48 kept 0");
  assert.equal(redactLine("# pass 12"), "# pass 12");
  assert.equal(redactLine("ℹ fail 0"), "ℹ fail 0");
  assert.equal(redactLine("some random output with a name"), null);
  assert.equal(redactLine("    at parseTeamStatsPage (file:///home/runner/work/site/worker/x.js:10:5)"), null);
  assert.equal(redactLine("const secret = process.env.X;"), null);
  assert.equal(redactLine(""), null);
});

test("redactLine turns fail lines into sanitised messages", () => {
  const lid = fakeId(10000);
  const out = redactLine(`fail https://basketball.fantasysports.yahoo.com/nba/${lid}/3?stat1=S&stat2=AS_2026 no players`);
  assert.equal(out, "fail: no players");
  const err = redactLine(`TypeError: cannot read league ${lid} from https://example.com/x`);
  assert.ok(err.startsWith("TypeError: "));
  assert.ok(!err.includes(lid));
  assert.ok(!err.includes("example.com"));
  assert.equal(redactLine("Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/home/runner/x.js'"), "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/home/runner/x.js'");
});

test("CLI filters stdin and reports suppressed lines, never a token", () => {
  const tok = fakeToken("github" + "_pat_");
  const lid = fakeId(10000);
  const input = [
    `fail https://basketball.fantasysports.yahoo.com/nba/${lid}/1?stat1=S fetch failed`,
    `Authorization: Bearer ${tok}`,
    `debug ${tok}`,
    "teams 10 of 12 fails 2 bytes 400000",
    `Error: boom ${tok}`,
  ].join("\n");
  const r = spawnSync(process.execPath, [script], { input, encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.ok(!r.stdout.includes(tok));
  assert.ok(!r.stdout.includes(lid));
  assert.match(r.stdout, /^fail: fetch failed$/m);
  assert.match(r.stdout, /^teams 10 of 12 fails 2 bytes 400000$/m);
  assert.match(r.stdout, /^Error: boom <redacted>$/m);
  assert.match(r.stdout, /redact: suppressed 2 line\(s\)/);
});
