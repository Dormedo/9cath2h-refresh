// Text-level lint of .github/workflows/*.yml (no YAML dependency).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".github", "workflows");
const files = fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort();
const read = (f) => fs.readFileSync(path.join(dir, f), "utf8");
const REPO_GUARD = "if: github.repository == 'Dormedo/9cath2h-refresh'";
const SCHEDULED = ["keepalive.yml", "refresh-yahoo.yml", "seo-pages.yml"];
const SECRET_NAMES = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "SNAPSHOTS_KV_NAMESPACE_ID", "TRADE_ANALYZER_READ_TOKEN", "CLOUDFLARE_PAGES_TOKEN"];

function topBlock(text, key) {
  const lines = text.split("\n");
  const i = lines.findIndex((l) => l.startsWith(key + ":"));
  if (i < 0) return null;
  const out = [lines[i]];
  for (let j = i + 1; j < lines.length && (lines[j] === "" || /^[\s#]/.test(lines[j])); j++) out.push(lines[j]);
  return out.join("\n");
}

function steps(text) {
  return text.split(/\n(?=      - )/).slice(1);
}

test("expected workflow set", () => {
  assert.deepEqual(files, ["checks.yml", "keepalive.yml", "refresh-yahoo.yml", "seo-pages.yml"]);
});

for (const f of files) {
  test(`${f}: triggers, permissions, no push`, () => {
    const t = read(f);
    const on = topBlock(t, "on");
    assert.ok(on, "has on:");
    assert.doesNotMatch(on, /^\s+push:/m, "no push trigger");
    assert.match(on, /workflow_dispatch:/);
    if (SCHEDULED.includes(f)) assert.match(on, /schedule:\s*\n\s+- cron: "[^"]+"/);
    else assert.doesNotMatch(on, /schedule:/);
    if (f === "checks.yml") assert.match(on, /pull_request:/);
    else assert.doesNotMatch(on, /pull_request/);
    assert.ok(topBlock(t, "permissions"), "top-level permissions set");
    assert.match(t, /timeout-minutes: \d+/);
  });

  test(`${f}: no set -x, no artifacts, no caches, no env dumps`, () => {
    const t = read(f);
    assert.doesNotMatch(t, /set -[a-z]*x/);
    assert.doesNotMatch(t, /upload-artifact|download-artifact|actions\/cache|^\s+cache:/m);
    assert.doesNotMatch(t, /^\s+(?:run:\s*)?(?:env|printenv|export -p)\s*$/m);
    assert.doesNotMatch(t, /toJSON\(\s*secrets|secrets\[/i);
    // every checkout that is given a token must not persist it
    for (const step of steps(t).filter((x) => /actions\/checkout@/.test(x) && /\btoken:/.test(x))) assert.match(step, /persist-credentials: false/);
  });

  test(`${f}: secrets only via secrets.*`, () => {
    const t = read(f);
    for (const m of t.matchAll(/\$\{\{([^}]*)\}\}/g)) {
      const expr = m[1];
      for (const name of SECRET_NAMES) if (expr.includes(name)) assert.match(expr, new RegExp(`secrets\\.${name}\\b`), expr);
      if (/secrets/.test(expr)) assert.match(expr.trim(), /^secrets\.[A-Z_]+$/, expr);
    }
    if (f === "checks.yml") assert.doesNotMatch(t, /secrets\./);
  });

  test(`${f}: third-party actions are official actions/* only`, () => {
    for (const m of read(f).matchAll(/uses:\s*([^\s@]+)@/g)) assert.match(m[1], /^actions\//);
  });
}

for (const f of SCHEDULED) {
  test(`${f}: repository guard`, () => {
    assert.ok(read(f).includes(REPO_GUARD));
  });
}

for (const f of ["refresh-yahoo.yml", "seo-pages.yml"]) {
  test(`${f}: missing-secret guard runs first and gates every later step`, () => {
    const t = read(f);
    const s = steps(t);
    assert.match(s[0], /id: guard/);
    assert.match(s[0], /::warning::/);
    assert.match(s[0], /ready=false/);
    assert.doesNotMatch(s[0], /exit 1/);
    for (const step of s.slice(1)) assert.match(step, /if: (?:always\(\) && )?steps\.guard\.outputs\.ready == 'true'/, step.split("\n")[0]);
    assert.match(t, /cancel-in-progress: false/);
    // the leak check runs before the private repo is checked out
    const leak = s.findIndex((x) => /check-no-leaks\.mjs/.test(x));
    const priv = s.findIndex((x) => /repository: Dormedo\/Trade-analyzer/.test(x));
    assert.ok(leak > 0 && priv > leak);
    assert.match(s[priv], /persist-credentials: false/);
    assert.match(s[priv], /token: \$\{\{ secrets\.TRADE_ANALYZER_READ_TOKEN \}\}/);
    // every command run inside site/ is filtered through redact.mjs with pipefail
    for (const step of s.filter((x) => /working-directory: site/.test(x) && /node scripts\/|npm /.test(x) && !/node -e/.test(x))) {
      assert.match(step, /set -o pipefail/);
      assert.match(step, /\| node \.\.\/scripts\/redact\.mjs/);
    }
  });
}

test("refresh-yahoo.yml: data scripts, validate, KV publish + verify", () => {
  const t = read("refresh-yahoo.yml");
  assert.match(t, /permissions:\n  contents: read\n/);
  assert.match(t, /node scripts\/build_trade_stats\.mjs 2>&1 \| node \.\.\/scripts\/redact\.mjs/);
  assert.match(t, /node scripts\/build_yahoo_rosters\.mjs 2>&1 \| node \.\.\/scripts\/redact\.mjs/);
  const order = ["build_trade_stats", "build_yahoo_rosters", "validate.mjs", "kv-put.mjs", "kv-verify.mjs"].map((x) => t.indexOf(x));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.match(t, /KV_NAMESPACE_ID: \$\{\{ secrets\.SNAPSHOTS_KV_NAMESPACE_ID \}\}/);
  assert.match(t, /node-version: 24/);
});

test("keepalive.yml: commits .keepalive and re-enables refresh", () => {
  const t = read("keepalive.yml");
  assert.match(t, /contents: write/);
  assert.match(t, /chore: keepalive/);
  assert.match(t, /github-actions\[bot\]/);
  assert.match(t, /actions\/workflows\/refresh-yahoo\.yml\/enable/);
  assert.match(t, /git push origin HEAD:main/);
});

test("seo-pages.yml: off unless DEPLOY_SEO_PAGES, Pages project 9cath2h only, never the worker", () => {
  const t = read("seo-pages.yml");
  assert.match(t, /vars\.DEPLOY_SEO_PAGES == 'true'/);
  assert.match(t, /wrangler@4 pages deploy dist --project-name 9cath2h --branch main/);
  assert.doesNotMatch(t, /wrangler@4 deploy|wrangler-9cath2h\.toml|pilsner/);
  assert.doesNotMatch(t, /git (commit|push)/);
});
