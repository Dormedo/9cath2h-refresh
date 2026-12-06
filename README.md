# 9cath2h-refresh

A small, public runner that refreshes the daily Yahoo snapshot data of [9cath2h.com](https://9cath2h.com) on GitHub
Actions and publishes it to Cloudflare Workers KV. Every 15 minutes it also rebuilds the site's "Starter OUT" splits
(`starters-out.yml`, see below; no Yahoo data).

**This repository contains no site source code and no data.** The site's code lives in a private repository; the
workflows here check it out at run time (read-only, into a temporary `site/` folder on the runner), run its existing
build scripts there and send the result straight to Workers KV. Nothing is committed back, nothing is uploaded as an
artifact or cache, and the run logs only show counts.

Why public: public repositories get free GitHub Actions minutes, so the refresh no longer depends on a personal PC
or on a private repository's Actions minutes.

## Architecture

```
schedule (08:00 UTC main, 10:00 UTC fallback) ─► refresh-yahoo.yml
  1. guard: all required secrets present?  no ─► warning, job ends green, nothing runs
  2. checkout this repo, Node 24, leak check (scripts/check-no-leaks.mjs)
  2b. 10:00 UTC fallback only: scripts/kv-fresh.mjs  fresh pair in KV? yes ─► notice, job ends green, nothing else
  3. checkout the private site repo (main) into site/  (read-only token, credentials not persisted)
  4. in site/:  node scripts/build_trade_stats.mjs    (= npm run data:stats;   public Yahoo team pages)
                node scripts/build_yahoo_rosters.mjs  (= npm run data:rosters)
     all output piped through scripts/redact.mjs (counts only)
  5. scripts/validate.mjs     fresh, complete, sane sizes, or the job fails
  6. scripts/kv-put.mjs       PUT snap:trade_stats, then snap:yahoo_rosters  (expires fetched_at + 23 h 50 min)
  7. scripts/kv-verify.mjs    read both keys back, compare size + fetched_at, check the stored expiration
  8. rm -rf site
                    │
                    ▼
Cloudflare Workers KV (namespace bound as SNAPSHOTS on the site's API worker) ─► served by the site
```

- The Yahoo data comes from **public** Yahoo Fantasy team pages. No Yahoo login or OAuth is involved.
- The data scripts need only Node built-ins (no `npm ci` in the checkout).
- The site's `package.json` is checked on every run: if `data:stats` / `data:rosters` no longer run the two scripts
  above, the job stops with an error instead of running something else.

### Schedule

| workflow | when (UTC) | what |
|----------|------------|------|
| `refresh-yahoo.yml` | `0 8 * * *` = 08:00 UTC (09:00 CET, 10:00 CEST) | main run, after the night's NBA games are final; always does the work |
| `refresh-yahoo.yml` | `0 10 * * *` = 10:00 UTC | fallback: does the work only if KV has no fresh pair (the main run failed) |
| `refresh-yahoo.yml` | manual (Run workflow) | always does the work |
| `keepalive.yml` | `17 4 1,16 * *` (1st and 16th, 04:17) | unchanged, see below |
| `seo-pages.yml` | `40 11 * * 1` (Monday 11:40) | optional, off by default |

GitHub may start scheduled runs some minutes late (more at busy times such as the top of the hour); the times
above are the earliest start.

**How the fallback works:** only for the `0 10 * * *` schedule (`github.event.schedule`), right after the secrets
guard and before the private repo is checked out, `scripts/kv-fresh.mjs` reads the KV **metadata** of both keys
(`GET …/metadata/snap:trade_stats` and `…/metadata/snap:yahoo_rosters`; the values are never downloaded). If both
`fetched_at` exist, are identical, are not more than 5 minutes in the future and are younger than 6 h
(`--max-age-min 360`), it writes `fresh=true`; the step then sets `skip=true`, logs the notice
"fresh copy already in KV, fallback skipped" and every later step is skipped, so the run ends green. Any error
(404, 5xx, network, unreadable metadata, mismatched pair) counts as not fresh, so the fallback then does the full
refresh. Its log is one line with the two ages in minutes (or the HTTP status / "network error"), nothing else.
The 08:00 run and manual runs never call it.

### KV contract

| key                  | value                                     | metadata                       | TTL              |
|----------------------|-------------------------------------------|--------------------------------|------------------|
| `snap:trade_stats`   | raw JSON text of `public/trade_stats.json`   | `{"fetched_at": "<ISO>"}` | ≤ 85800 s (23 h 50 min) after `fetched_at` |
| `snap:yahoo_rosters` | raw JSON text of `public/yahoo_rosters.json` | `{"fetched_at": "<ISO>"}` | ≤ 85800 s (23 h 50 min) after `fetched_at` |

`metadata.fetched_at` is identical to `fetched_at` inside the JSON, and identical for both keys of one run.
The value is sent as a binary multipart part, so it is stored byte-for-byte.

**Write order:** `snap:trade_stats` first, then `snap:yahoo_rosters`. The rosters are derived from trade_stats in
the same run, so `yahoo_rosters` acts as the "commit marker": once a reader sees the new rosters, the matching
trade_stats is already stored. If the trade_stats write fails, the rosters are not written and the previous
(consistent) pair stays. Both writes happen within seconds; a mismatched pair is only visible for that moment (plus
KV's normal edge propagation, up to about a minute) or, if the second write fails after all retries, until the next
run. The site can detect a mismatch by comparing the two `fetched_at` values.

**24-hour rule and TTL:** Yahoo data (cached copies) must be replaced within 24 h. The contract with the site is one
number, 85800 s = 23 h 50 min (`TTL` in `scripts/kv-put.mjs`, `SNAPSHOT_MAX_AGE_S` in the site's
`worker/lib/snapshots.mjs`), always measured from `fetched_at` (set when the build starts, before any page is fetched):

- **Stored:** KV counts `expiration_ttl` from the PUT, so `kv-put.mjs` sends `85800 − seconds since fetched_at`
  (never more than 85800, at least 60, else nothing is written). The copy is deleted by Cloudflare no later than
  `fetched_at + 23 h 50 min`; `kv-verify.mjs` checks the stored expiration after every write.
- **Served:** the site serves a KV copy only while its `metadata.fetched_at` is at most 23 h 50 min old (checked on
  every request in the worker and again in the Pages middleware), whatever the TTL. Responses carry
  `Cache-Control: public, max-age=0, must-revalidate` and an ETag built from `fetched_at`, so browsers revalidate each
  time and an old ETag never gets a `304` once the copy is too old; the service worker does not cache these files.
- **The short daily gap:** one run a day replaces the copy about 24 h after the previous one, but the old copy stops
  being served at 23 h 50 min. So every day there is a gap of about 10 minutes + GitHub's cron delay (the difference
  between yesterday's and today's start delay) + the build time (a few minutes), around 08:00 UTC, before the new copy
  is in KV (plus up to ~1 min of KV / worker caching). During the gap `/trade_stats.json` and `/yahoo_rosters.json`
  answer with the file shipped in the site's last deploy, which is older still, so it is served **stripped of all
  Yahoo player rows** (same JSON shape, `"expired": true`: `trade_stats` with `teams: {}`, `yahoo_rosters` with every
  `roster: []`, league/team names kept); the page then uses live data where it can. Exactly the same happens if both
  daily runs fail, until the next successful run.
- The gap is the price of a single daily run with a hard < 24 h limit; it cannot be closed without a second run
  before the copy ages out (e.g. a run before 07:50 UTC).

## Files

| path | what it does |
|------|--------------|
| `.github/workflows/refresh-yahoo.yml` | the scheduled refresh (above) |
| `.github/workflows/keepalive.yml` | keeps the schedule alive (see below) |
| `.github/workflows/checks.yml` | tests + leak check on pull requests / manual runs; no secrets |
| `.github/workflows/seo-pages.yml` | optional, off by default (see below) |
| `.github/workflows/starters-out.yml` | every 15 min: "Starter OUT" splits -> KV `snap:without_splits` (see below) |
| `scripts/kv-put-splits.mjs` | validates the splits doc, compares its content hash with the KV metadata, PUTs only when changed |
| `scripts/redact.mjs` | log filter: passes only known count lines; strips URLs, ids, emails, token-like strings |
| `scripts/validate.mjs` | checks the snapshot pair before publishing |
| `scripts/kv-put.mjs` | publishes to Workers KV (REST API), `--dry-run` without network |
| `scripts/kv-verify.mjs` | reads the keys back and compares; checks the stored expiration (≤ `fetched_at` + 23 h 50 min) |
| `scripts/kv-fresh.mjs` | fallback only: is a fresh pair already in KV? (metadata only, prints `fresh=true/false`) |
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
  expiration at most 23 h 50 min after the run's `fetched_at` and metadata `fetched_at` from the run.
- A 10:00 UTC run after a successful 08:00 run is green with the notice "fresh copy already in KV, fallback skipped".
- The site shows the snapshot's date / uses the fresh copy.
- Locally: `npm test`, `npm run check`, and `npm run validate:dryrun` (needs a `site/public` folder with the two
  files; it validates and prints sizes without any network).

## How it stops or fails (visibly)

- **Secrets missing:** the job ends green with a warning annotation listing only the missing secret *names*.
  Nothing is checked out or fetched.
- **Yahoo fetch / build fails, data incomplete or stale:** the job fails (red) before anything is written to KV.
- **KV write or read-back fails:** the job fails (red). Cloudflare errors are shown as code + sanitised message only.
- GitHub sends a failure email for failed scheduled runs to the account that last changed the workflow's schedule.
- Whatever happens, the last good copy expires from KV at most 23 h 50 min after its `fetched_at` and the site stops
  serving it at that age, so Yahoo data is never served or stored 24 h after it was fetched.
- **Main run fails:** the 10:00 UTC fallback finds no fresh pair and does the full refresh.
- To stop the refresh: Actions → Refresh Yahoo snapshot → "…" → Disable workflow (or delete a secret).

## Why the keepalive exists

GitHub automatically disables scheduled workflows in **public** repositories after 60 days without repository
activity. This repository rarely changes, so the daily refresh (08:00 + 10:00 UTC) would silently stop. `keepalive.yml` runs on the 1st
and 16th of every month, writes the current UTC date to `.keepalive` and, if it changed, commits it to `main` as
`github-actions[bot]` (`chore: keepalive`) using the workflow's own `GITHUB_TOKEN` (`contents: write`). It then
calls the "enable workflow" API for `refresh-yahoo.yml` and `starters-out.yml` (`actions: write`) as a
belt-and-braces re-enable; a failure of that call is ignored.

## "Starter OUT" splits every 15 minutes (`starters-out.yml`)

The site's "Starter OUT" page (`/en/starters-out`, `/starteri-van`) shows tonight's OUT / Doubtful starters and the
teammates who get their minutes, from this season's box scores. Computing those with / without splits does not fit
the site worker's free CPU limit, so this job does it. No Yahoo data is involved.

```
every 15 min (*/15 * * * *) + manual ─► starters-out.yml   (concurrency group: never two runs at once; 10 min timeout)
  1. guard (same four secrets as the Yahoo refresh)  2. checkout this repo, Node 24, leak check
  3. checkout the private site repo (main) into site/  (no npm ci; if it has no scripts/build_without_splits.mjs yet:
     green notice, nothing else)
  4. in site/: node scripts/build_without_splits.mjs --out $RUNNER_TEMP/without-splits.json | scripts/redact.mjs
     (public data only: the site's own JSON files + ESPN box scores and injury statuses; one count line in the log;
     refuses on too few starters / nights, then nothing is published)
  5. scripts/kv-put-splits.mjs: validate, read the KV metadata of snap:without_splits (never the value),
     PUT only when the content hash changed or the KV copy is older than 60 min
  6. rm -rf site and the temp file
```

- KV: key `snap:without_splits`, value = the raw JSON doc, metadata `{"fetched_at", "hash"}`, expiration 3 days. The
  site serves it at `/data/without-splits.json` while it is newer than the deployed file and at most 3 days old
  (contract: the site's `worker/lib/snapshots.mjs`, "external non-Yahoo writer contract").
- KV writes: at most one per run (~96 a day), usually far fewer (only on a change or hourly); KV Free allows 1000 a day.
- If the Cloudflare token is not allowed to write the namespace the run fails with `auth error` (status 401/403);
  the site keeps serving its deployed file.
- To stop it: disable the workflow. To roll back the data: delete the KV key `snap:without_splits` (the site then
  serves its deployed file and its static page).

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
