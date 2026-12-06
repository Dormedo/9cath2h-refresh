#!/usr/bin/env node
// stdin -> stdout log filter for everything the private site scripts print.
//
// The logs of a public repository are public. The private scripts may print URLs (with league/team ids),
// error stack traces (which can quote private source lines) or anything else. This filter:
//   1. passes through ONLY known coarse status lines (counts), after sanitising them;
//   2. turns per-request "fail <url> <message>" lines into "fail: <sanitised message>";
//   3. turns error lines ("SomeError: message") into "<ErrorName>: <sanitised, truncated message>";
//   4. suppresses every other line and prints how many lines were suppressed at the end.
// Usage: node ... 2>&1 | node scripts/redact.mjs
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const MAX = 160;

// Token-like material. Patterns are assembled from pieces so this file never contains a literal match.
const TOKEN_PATTERNS = [
  new RegExp("\\b(?:gh" + "[pousr]_|github" + "_pat_)[A-Za-z0-9_]{10,}", "g"),
  /\b[0-9a-fA-F]{24,}\b/g,
  /[A-Za-z0-9+/_=-]{32,}/g,
];

/** Replace URLs, Yahoo league/team ids, emails and token-like strings with placeholders. */
export function sanitize(input) {
  let s = String(input);
  s = s.replace(/\bBearer\s+\S+/gi, "Bearer <redacted>");
  s = s.replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "<email>");
  s = s.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)]+/gi, "<url>");
  s = s.replace(/\b(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|io|dev|hr)(?:\/[^\s"'<>)]*)?/gi, "<host>");
  s = s.replace(/\/nba\/\d+(?:\/\d+)?/gi, "/nba/<id>");
  s = s.replace(/\b\d+\|\d+\|[A-Z0-9]+\b/g, "<id>|<id>|<win>");
  for (const re of TOKEN_PATTERNS) s = s.replace(re, "<redacted>");
  s = s.replace(/\b(league|team|lid|tid)([=: ]+)\d+/gi, "$1$2<id>");
  return s;
}

// Known coarse status lines of build_trade_stats.mjs / build_yahoo_rosters.mjs / this repo's own steps.
const ALLOW = [
  /^teams \d+ of \d+ fails \d+ bytes \d+$/,
  /^rosters updated \d+ kept \d+$/,
  /^no team updated; leaving yahoo_rosters\.json untouched$/,
  // site scripts/build_without_splits.mjs (starters-out.yml): counts and dates only, or a fixed refusal reason
  /^without-splits: starters \d+ nights \d+ missing \d+ espn \d+ through (?:\d{4}-\d{2}-\d{2}|null) slate \d{4}-\d{2}-\d{2} out \d+ doubtful \d+ status (?:live|snapshot)$/,
  /^without-splits: FAIL [A-Za-z0-9 ().,:-]{1,80}$/,
  // node --test summaries (tap "# pass 12" or spec "ℹ pass 12")
  /^[#ℹ] (?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) [\d.]+$/,
];

function trunc(s) {
  return s.length > MAX ? s.slice(0, MAX) + "…" : s;
}

/** Map one raw line to its public form, or null to suppress it. */
export function redactLine(raw) {
  const line = String(raw).replace(/\r$/, "").trim();
  if (!line) return null;
  if (ALLOW.some((re) => re.test(line))) return line;
  const fail = /^fail\s+\S+\s+(.*)$/.exec(line);
  if (fail) return "fail: " + trunc(sanitize(fail[1]).replace(/\d{4,}/g, "<n>"));
  const err = /^(?:Uncaught\s+)?((?:[A-Z][A-Za-z]*)?(?:Error|Exception))(?:\s+\[([A-Z0-9_]+)\])?(?::\s*(.*))?$/.exec(line);
  if (err) return err[1] + (err[2] ? ` [${err[2]}]` : "") + ": " + trunc(sanitize(err[3] || "").replace(/\d{4,}/g, "<n>"));
  return null;
}

async function main() {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let suppressed = 0;
  for await (const raw of rl) {
    const out = redactLine(raw);
    if (out === null) {
      if (String(raw).trim()) suppressed++;
    } else process.stdout.write(out + "\n");
  }
  if (suppressed) process.stdout.write(`redact: suppressed ${suppressed} line(s)\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === (await import("node:path")).resolve(process.argv[1])) {
  await main();
}
