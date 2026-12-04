# 9cath2h-refresh

A small, public runner that refreshes the daily Yahoo snapshot data of [9cath2h.com](https://9cath2h.com) on GitHub
Actions and publishes it to Cloudflare Workers KV.

**This repository contains no site source code and no data.** The site's code lives in a private repository; the
workflows here check it out at run time (read-only, into a temporary `site/` folder on the runner), run its existing
build scripts there and send the result straight to Workers KV. Nothing is committed back, nothing is uploaded as an
artifact or cache, and the run logs only show counts.

Why public: public repositories get free GitHub Actions minutes, so the refresh no longer depends on a personal PC
or on a private repository's Actions minutes.

## Architecture

```
schedule (11:25 + 23:25 UTC) ─► refresh-yahoo.yml
  1. guard: all required secrets present?  no ─► warning, job ends green, nothing runs
  2. checkout this repo, Node 24, leak check (scripts/check-no-leaks.mjs)
  3. checkout the private site repo (main) into site/  (read-only token, credentials not persisted)
  4. in site/:  node scripts/build_trade_stats.mjs    (= npm run data:stats;   public Yahoo team pages)
                node scripts/build_yahoo_rosters.mjs  (= npm run data:rosters)
     all output piped through scripts/redact.mjs (counts only)
  5. scripts/validate.mjs     fresh, complete, sane sizes, or the job fails
  6. scripts/kv-put.mjs       PUT snap:trade_stats, then snap:yahoo_rosters  (TTL 23 h)
  7. scripts/kv-verify.mjs    read both keys back, compare size + fetched_at
  8. rm -rf site
                    │
                    ▼
Cloudflare Workers KV (namespace bound as SNAPSHOTS on the site's API worker) ─► served by the site
```

- The Yahoo data comes from **public** Yahoo Fantasy team pages. No Yahoo login or OAuth is involved.
- The data scripts need only Node built-ins (no `npm ci` in the checkout).
- The site's `package.json` is checked on every run: if `data:stats` / `data:rosters` no longer run the two scripts
  above, the job stops with an error instead of running something else.

### KV contract

| key                  | value                                     | metadata                       | TTL              |
|----------------------|-------------------------------------------|--------------------------------|------------------|
| `snap:trade_stats`   | raw JSON text of `public/trade_stats.json`   | `{"fetched_at": "<ISO>"}` | 82800 s (23 h) |
| `snap:yahoo_rosters` | raw JSON text of `public/yahoo_rosters.json` | `{"fetched_at": "<ISO>"}` | 82800 s (23 h) |

`metadata.fetched_at` is identical to `fetched_at` inside the JSON, and identical for both keys of one run.
The value is sent as a binary multipart part, so it is stored byte-for-byte.

**Write order:** `snap:trade_stats` first, then `snap:yahoo_rosters`. The rosters are derived from trade_stats in
the same run, so `yahoo_rosters` acts as the "commit marker": once a reader sees the new rosters, the matching
trade_stats is already stored. If the trade_stats write fails, the rosters are not written and the previous
(consistent) pair stays. Both writes happen within seconds; a mismatched pair is only visible for that moment (plus
KV's normal edge propagation, up to about a minute) or, if the second write fails after all retries, until the next
run. The site can detect a mismatch by comparing the two `fetched_at` values.

**24-hour rule:** Yahoo data must not be kept longer than 24 h. Each copy expires from KV after 23 h. Two runs a day
(the 23:25 run doubles as the retry for the 11:25 run) keep a fresh copy in KV; if both fail, the old copy simply
expires and the site falls back to live data.

## Files

| path | what it does |
|------|--------------|
| `.github/workflows/refresh-yahoo.yml` | the scheduled refresh (above) |
| `.github/workflows/keepalive.yml` | keeps the schedule alive (see below) |
| `.github/workflows/checks.yml` | tests + leak check on pull requests / manual runs; no secrets |
| `.github/workflows/seo-pages.yml` | optional, off by default (see below) |
| `scripts/redact.mjs` | log filter: passes only known count lines; strips URLs, ids, emails, token-like strings |
| `scripts/validate.mjs` | checks the snapshot pair before publishing |
| `scripts/kv-put.mjs` | publishes to Workers KV (REST API), `--dry-run` without network |
| `scripts/kv-verify.mjs` | reads the keys back and compares |
| `scripts/check-no-leaks.mjs` | fails on tokens, emails, Yahoo ids, data files, site folders, files > 200 KB |
| `tests/` | `node --test` suite (fixtures are generated at run time) |
| `.keepalive` | one-line date file written by the keepalive workflow |

### Validation rules (`scripts/validate.mjs`)

- both files are valid JSON, 100 KB < size < 20 MB;
- `trade_stats.fetched_at` parses, is not in the future and is less than 30 minutes old;
  `yahoo_rosters.fetched_at` is the same value;
- expected jobs = for every league in `yahoo_rosters.json`, teams × 4 windows (S, L14, L7, PSR), which is exactly
  what `build_trade_stats.mjs` fetches. At least 90 % of them must be present in `trade_stats.json` (so at most
  10 % failed requests), each with players, and no unexpected entries;
- every roster has players, and every team's roster was refreshed in this run (a team whose "S" page failed would
  keep an older roster, which may be older than 24 h). Override with `--allow-stale-rosters N` if ever needed;
- `--league <id>` is a relaxed single-league mode for local smoke tests.

## Required GitHub Secrets

Settings → Secrets and variables → Actions → **Secrets** → New repository secret. Names must match exactly.

| secret | used by | what it is / where to get it |
|--------|---------|------------------------------|
| `CLOUDFLARE_API_TOKEN` | refresh | Cloudflare dashboard → My Profile → API Tokens → Create Token → **Create Custom Token**. Permissions: **Account → Workers KV Storage → Edit** (nothing else). Account Resources: **Include → the one account** that hosts the site. |
| `CLOUDFLARE_ACCOUNT_ID` | refresh, seo-pages | Cloudflare dashboard → Workers & Pages → Overview, "Account ID" in the right sidebar (or `npx wrangler@4 whoami`). |
| `SNAPSHOTS_KV_NAMESPACE_ID` | refresh | The id of the KV namespace bound as `SNAPSHOTS` on the site's API worker. It is printed by `npx wrangler@4 kv namespace create SNAPSHOTS`; later visible under Storage & Databases → Workers KV, or with `npx wrangler@4 kv namespace list`. |
| `TRADE_ANALYZER_READ_TOKEN` | refresh, seo-pages | GitHub → Settings → Developer settings → Personal access tokens → **Fine-grained tokens** → Generate. Resource owner: **Dormedo**. Repository access: **Only select repositories → Trade-analyzer**. Repository permissions: **Contents: Read-only** (Metadata: Read-only is added automatically). Expiration: the longest offered; set a reminder to renew it. |
| `CLOUDFLARE_PAGES_TOKEN` | seo-pages only (optional) | Custom Cloudflare API token with only **Account → Cloudflare Pages → Edit**, restricted to the same account. |

Not needed: no Yahoo login/OAuth, no site API keys, no push-notification keys.

Secrets are never printed: the workflows pass them only as environment variables to the steps that need them, the
scripts send the Cloudflare token only in the `Authorization` header, and GitHub masks secret values in logs.
Workflows triggered by pull requests from forks never receive secrets (`checks.yml` uses none; nothing here uses
`pull_request_target`).

## One-time setup

1. Create the **public** repository `Dormedo/9cath2h-refresh` on GitHub (empty: no README, no license), then push
   this repository's `main` to it.
2. Make sure the KV namespace exists and is bound as `SNAPSHOTS` on the site's API worker (site-side change).
3. Create the tokens described above and add the four secrets `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`,
   `SNAPSHOTS_KV_NAMESPACE_ID`, `TRADE_ANALYZER_READ_TOKEN`.
4. Settings → Actions → General: Actions enabled; "Workflow permissions" can stay **Read repository contents**
   (the workflows request what they need themselves). Do not add branch protection that blocks the
   `github-actions[bot]` push to `main` (the keepalive needs it).
5. Actions → **Refresh Yahoo snapshot** → Run workflow.
6. Optional: Actions → **Keepalive** → Run workflow once (checks the bot can push).

## How to verify

- The **Refresh Yahoo snapshot** run is green and its log shows lines like `teams N of N fails 0 bytes …`,
  `rosters updated N kept 0`, `validate: OK`, `kv-put: … OK`, `kv-verify: OK`.
- Cloudflare dashboard → Workers KV → the namespace → keys `snap:trade_stats` and `snap:yahoo_rosters` exist with an
  expiration about 23 h ahead and metadata `fetched_at` from the run.
- The site shows the snapshot's date / uses the fresh copy.
- Locally: `npm test`, `npm run check`, and `npm run validate:dryrun` (needs a `site/public` folder with the two
  files; it validates and prints sizes without any network).

## How it stops or fails (visibly)

- **Secrets missing:** the job ends green with a warning annotation listing only the missing secret *names*.
  Nothing is checked out or fetched.
- **Yahoo fetch / build fails, data incomplete or stale:** the job fails (red) before anything is written to KV.
- **KV write or read-back fails:** the job fails (red). Cloudflare errors are shown as code + sanitised message only.
- GitHub sends a failure email for failed scheduled runs to the account that last changed the workflow's schedule.
- Whatever happens, the last good copy expires from KV after 23 h, so stale Yahoo data is never served past 24 h.
- To stop the refresh: Actions → Refresh Yahoo snapshot → "…" → Disable workflow (or delete a secret).

## Why the keepalive exists

GitHub automatically disables scheduled workflows in **public** repositories after 60 days without repository
activity. This repository rarely changes, so the daily refresh would silently stop. `keepalive.yml` runs on the 1st
and 16th of every month, writes the current UTC date to `.keepalive` and, if it changed, commits it to `main` as
`github-actions[bot]` (`chore: keepalive`) using the workflow's own `GITHUB_TOKEN` (`contents: write`). It then
calls the "enable workflow" API for `refresh-yahoo.yml` (`actions: write`) as a belt-and-braces re-enable; a failure
of that call is ignored.

## Optional: SEO pages (`seo-pages.yml`, off by default)

The site's English SEO pages (rankings, last night, schedule, …) are static HTML baked at build time; otherwise they
only change when the site is deployed normally. This optional weekly workflow (Monday 11:40 UTC + manual) rebuilds
them from the private repo's `main` and deploys **only** the Cloudflare Pages project `9cath2h`:

`npm ci` → `seo:players` → `seo:lastnight` (allowed to fail, like in the site's own workflow) → `seo:pages` →
the site's `npm test` → build `dist/` exactly like the site's local deploy script (copy `public/`, build the English
site, minify the app scripts except `qrgen.js`) → `npx wrangler@4 pages deploy dist --project-name 9cath2h --branch main`
(run from the checkout root so Pages Functions are bundled). It never deploys the API worker, never runs D1
migrations, never creates projects and never commits anything.

It runs only when the repository **variable** `DEPLOY_SEO_PAGES` is `true` (Settings → Secrets and variables →
Actions → Variables) **and** the secrets `TRADE_ANALYZER_READ_TOKEN`, `CLOUDFLARE_PAGES_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID` exist. It is safe to leave it off.

## Actions versions

Only official GitHub actions are used (`actions/checkout@v4`, `actions/setup-node@v4`), pinned to their major tags,
the same versions the site repository uses. They are not pinned to commit SHAs because the SHAs could not be
verified offline when this was written; pinning them is a good follow-up.
