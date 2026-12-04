#!/usr/bin/env node
// Fails if this repository contains anything that must never be in a public repo:
//   - token-like strings: GitHub tokens (classic / fine-grained), "Bearer <value>", long hex strings,
//     long base64/base64url strings that mix digits, upper and lower case (e.g. Cloudflare API tokens);
//   - email addresses (GitHub's users.noreply.github.com bot addresses excepted);
//   - Yahoo league/team ids: /nba/<4+ digits> and "<league>|<team>|<window>" snapshot keys;
//   - forbidden paths: site/, public/, worker/, functions/, dist/, node_modules/, .env*, *.log,
//     any *.json other than package.json (no data files);
//   - any file larger than 200 KB.
// Files scanned: `git ls-files --cached --others --exclude-standard` (tracked + not-ignored new files) when
// run inside a git work tree; otherwise (e.g. a temp copy) every file below the root except .git/.
//   node scripts/check-no-leaks.mjs [--root <dir>]
// Output: path + rule name only (never the matched text).
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const MAX_BYTES = 200 * 1024;

// Patterns are assembled from pieces so that this file does not match itself.
export const RULES = [
  { name: "github-token", re: new RegExp("\\b(?:gh" + "[pousr]_[A-Za-z0-9]{30,}|github" + "_pat_[A-Za-z0-9_]{30,})") },
  { name: "bearer-token", re: new RegExp("Bear" + "er\\s+[A-Za-z0-9._~+/=-]{16,}") },
  { name: "long-hex", re: /\b[0-9a-fA-F]{32,}\b/ },
  {
    name: "long-base64",
    re: /[A-Za-z0-9+/_=-]{40,}/g,
    test: (m) => /[0-9]/.test(m) && /[A-Z]/.test(m) && /[a-z]/.test(m),
  },
  { name: "email", re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g, test: (m) => !/@users\.noreply\.github\.com$/i.test(m) },
  { name: "yahoo-id", re: new RegExp("/nb" + "a/\\d{4,}", "i") },
  { name: "snapshot-key", re: new RegExp("\\b\\d{4,}\\|\\d+\\|(?:S|L14|L7|PSR)\\b") },
];

export function forbiddenPath(rel) {
  const p = rel.replace(/\\/g, "/");
  const top = p.split("/")[0];
  if (["site", "public", "worker", "functions", "dist", "node_modules", "tmp"].includes(top)) return "forbidden-dir";
  const base = path.posix.basename(p);
  if (/^\.env/i.test(base) || /\.dev\.vars$/i.test(base)) return "env-file";
  if (/\.log$/i.test(base)) return "log-file";
  if (/\.json$/i.test(base) && p !== "package.json") return "data-json";
  return null;
}

export function scanText(text) {
  const hits = [];
  for (const r of RULES) {
    if (r.test) {
      const re = new RegExp(r.re.source, r.re.flags.includes("g") ? r.re.flags : r.re.flags + "g");
      for (const m of text.matchAll(re)) if (r.test(m[0])) { hits.push(r.name); break; }
    } else if (r.re.test(text)) hits.push(r.name);
  }
  return hits;
}

function walk(root, dir = root, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === ".git") continue;
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) walk(root, abs, out);
    else out.push(path.relative(root, abs).replace(/\\/g, "/"));
  }
  return out;
}

export function listFiles(root) {
  if (fs.existsSync(path.join(root, ".git"))) {
    const out = execFileSync("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { encoding: "utf8" });
    return out.split("\0").filter(Boolean).filter((f) => fs.existsSync(path.join(root, f)));
  }
  return walk(root);
}

export function checkTree(root) {
  const problems = [];
  const files = listFiles(root);
  for (const rel of files) {
    const fp = forbiddenPath(rel);
    if (fp) problems.push({ file: rel, rule: fp });
    const abs = path.join(root, rel);
    const st = fs.statSync(abs);
    if (st.size > MAX_BYTES) {
      problems.push({ file: rel, rule: "file-too-large" });
      continue;
    }
    for (const rule of scanText(fs.readFileSync(abs, "utf8"))) problems.push({ file: rel, rule });
  }
  return { files: files.length, problems };
}

function main(argv) {
  const i = argv.indexOf("--root");
  const root = path.resolve(i >= 0 ? argv[i + 1] : path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
  const { files, problems } = checkTree(root);
  for (const p of problems) console.log(`leak-check: ${p.file}: ${p.rule}`);
  console.log(`leak-check: ${files} files scanned, ${problems.length} problem(s)`);
  console.log(problems.length ? "leak-check: FAIL" : "leak-check: OK");
  return problems.length ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
