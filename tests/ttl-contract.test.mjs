// Grep-style check: one TTL value (85800 s = 23 h 50 min, the site's SNAPSHOT_MAX_AGE_S) everywhere in this repo,
// no leftovers of the old 23 h TTL or the old 11:25 / 23:25 schedule.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { listFiles } from "../scripts/check-no-leaks.mjs";
import { TTL } from "../scripts/kv-put.mjs";
import { EXPIRY_SLACK_S } from "../scripts/kv-verify.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SELF = "tests/ttl-contract.test.mjs";
const texts = listFiles(ROOT)
  .filter((f) => f !== SELF && /\.(?:mjs|js|ya?ml|md)$/.test(f))
  .map((f) => [f, fs.readFileSync(path.join(ROOT, f), "utf8")]);
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");

test("TTL constant is 85800 (23 h 50 min) and stays under 24 h", () => {
  assert.equal(TTL, 85800);
  assert.equal(TTL, 23 * 3600 + 50 * 60);
  assert.ok(TTL < 86400 && TTL + EXPIRY_SLACK_S < 86400);
});

test("no file mentions the old TTL, the old 23 h wording or the old schedule", () => {
  assert.ok(texts.length > 5);
  for (const [f, t] of texts) {
    assert.doesNotMatch(t, /82800/, f);
    assert.doesNotMatch(t, /\b23 h TTL|TTL 23 h\b|after 23 h\b|23 h ahead|\(23 h\)/, f);
    // tests/workflows.test.mjs asserts these strings are absent from the workflow, so it may contain them
    if (!f.startsWith("tests/")) assert.doesNotMatch(t, /\b11:25\b|\b23:25\b/, f);
  }
});

test("every TTL-like number in the repo is 85800", () => {
  // tests may contain computed TTLs (85800 minus an age), so only scripts, workflows and docs are checked
  for (const [f, t] of texts.filter(([f]) => !f.startsWith("tests/"))) {
    for (const m of t.matchAll(/(?:expiration_ttl|TTL)\s*[=:]?\s*(\d{4,6})\b/g)) assert.equal(m[1], "85800", `${f}: ${m[0]}`);
    for (const m of t.matchAll(/\b(8[0-9]{4})\s*s\b/g)) assert.ok(["85800", "85920", "86100", "86400"].includes(m[1]), `${f}: ${m[0]}`);
  }
  assert.match(read("scripts/kv-put.mjs"), /export const TTL = 85800;/);
  const readme = read("README.md");
  assert.match(readme, /85800/);
  assert.match(readme, /23 h 50 min/);
  assert.match(read(".github/workflows/refresh-yahoo.yml"), /85800 s = 23 h 50 min/);
});
