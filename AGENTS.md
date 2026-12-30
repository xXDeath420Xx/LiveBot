# AGENTS.md: how changes reach CertiFried production

Read this before you change, restart or deploy anything in `/home/death/CertiFriedUtility`.
It applies to every agent and every human working on the server `server.certifriedmultitool.com`.

## The rule

**Every change is committed, tested on staging, then deployed.** Production runs from this
working copy, so "deployed" means: the commit is in Forgejo, CI is green, staging passed its
smoke checks, and `scripts/deploy.sh promote` restarted the affected apps in a quiet window.

Never restart production apps by hand to "try" a change. Never kill processes by name.

## Where things are

| What | Where |
| --- | --- |
| Production working copy | `/home/death/CertiFriedUtility` (branch `main`) |
| Private git (internal history) | Forgejo `http://127.0.0.1:3300/certifried/CertiFriedUtility` (`https://git.certifriedmultitool.com` for the owner) |
| CI | Forgejo Actions, `.forgejo/workflows/ci.yml` (secret gate; DB-free tests + dependency check; MariaDB 11.8 from scratch + DB tests + boot test; see Tests), rootless-docker runner, 4 CPUs max |
| Staging | `/srv/staging/certifried`, user `cfstaging`, units `cf-staging-{bot,greenhouse,relay}`, dashboard `127.0.0.1:13001`, `https://staging.certifriedmultitool.com` (basic auth) |
| Deploy tool | `scripts/deploy.sh` |
| Deploy log | `/home/death/cf-deploy/logs/deploy.log` |
| Coordination locks | `/home/death/migration/state/LOCK.*` |

## The workflow

**Never edit, patch, stage or commit in `/home/death/CertiFriedUtility` itself** (2026-11-23). It changes
only through `deploy.sh` (`git pull --ff-only`). Work in a git worktree, push to Forgejo main, then `land`.
The full recipe is in [docs/agent-deploy.md](docs/agent-deploy.md).

```sh
P=/home/death/CertiFriedUtility
$P/scripts/deploy.sh doctor          # clean tree? lock holders + ages, train, CI, pending migrations
git -C $P worktree add /home/death/scratch/NAME -b NAME origin/main && cd /home/death/scratch/NAME
# 1. edit; run the tests that cover your change (see "Tests" below); commit YOUR files
# 2. take the ship lock (mkdir /home/death/cf-deploy/agent-ship.lock + an owner file), then:
git fetch -q origin main && git rebase origin/main && git push origin HEAD:main
# 3. production: pull --ff-only, wait for CI, staging, promote (quiet window, migration guard):
$P/scripts/deploy.sh land "$(git rev-parse HEAD)"     # or leave it to the next train (every 10 min)
#    "is queued: live from HH:MM UTC" = tested, NOT live yet: bot restarts are batched, 50 min apart. Urgent: land SHA --now
# if production misbehaves after a promote:
$P/scripts/deploy.sh rollback        # back to the previous prod-* tag at once
$P/scripts/deploy.sh status          # where production, HEAD, CI, staging and the locks are
```

- `ship -m "msg" PATH...` run from inside a worktree commits there, runs the secret gate, pushes to
  main, waits for CI and stages the commit. Then you `land` it. Run in the production tree, `ship` now
  refuses whenever that tree has changes, just like `staging`, `promote`, `train` and `land` (the tree
  guard).
- The secret gate is `scripts/internal-git/scan-check.sh`. Run it in your worktree before you push;
  CI runs it too. A new finding stops it. Review it; if it is not a secret, add its `file rule` line to
  `scripts/internal-git/scan-baseline.txt` in the same commit and say why in the message.
- `promote` refuses unless: the working copy HEAD is the commit, no tracked file has uncommitted
  changes, CI is green for it, staging passed it, and no other agent holds a `LOCK.*` file.
  It creates `state/LOCK.prod-switch` while it works and waits for the quiet window
  (`need_quiet && cf_quiet`: the owner is not live).
- `promote` restarts only the affected apps (main bot, greenhouse-tycoon, certifried-stream,
  cf-jellyfin-fed), runs `npm ci` first when a `package-lock.json` changed, then waits for
  `/api/health`: healthy, main bot + all custom bots connected (44 bots), DB ok. The details are for this
  machine only (`curl 127.0.0.1:3001/api/health`); from outside it says up or down and the time.
- `rollback` writes a forward commit on `main` that restores the previous tag's tree, restarts,
  tags it `prod-...-rollback` and waits for health. Fix forward afterwards from a worktree, then `land`.
  Migrations are forward-only: a rollback across a migration rolls back the code only.
- **Deploy train** (2026-11-22): `scripts/deploy.sh train` promotes Forgejo main's newest commit once its
  CI is green and staging passed it (it stages it in the queue if needed). One train promotes every ship
  since the last `prod-*` tag in a single restart, so you may simply `ship` and leave the promote to the
  next train. Only one train runs at a time (a second one exits at once). Production still runs from this
  shared tree, so a train can only promote HEAD; if HEAD's CI failed it promotes nothing.
  Since 2026-11-23 a train (and `land`) that is waiting for CI switches to main's new HEAD as soon as
  main moves, so it never waits on a superseded run. Its waits are capped: `CF_TRAIN_MAX_WAIT`, 1500 s,
  for CI plus the staging queue, and `CF_TRAIN_QUIET_WAIT`, 600 s, for the quiet window. When a cap runs
  out it promotes nothing and the next train carries on.
- **Tree guard + doctor** (2026-11-23): `ship` (in this tree), `staging`, `promote`, `train` and `land`
  refuse while this tree has tracked changes, an unfinished merge, rebase or cherry-pick, or is off
  `main`; the refusal names the files. `scripts/deploy.sh doctor` prints the tree state, every lock
  holder with its age, the train state, CI for HEAD and for production, and the pending production
  migrations. `status` and `doctor` mark a holder older than 45 min as STALE. That is a report only:
  nothing breaks a lock automatically.
- **Locks**: `LOCK.prod-switch` is now created atomically (two promotes cannot both take it; a lock left
  by a killed deploy.sh is cleared). Staging deploys queue on `/home/death/cf-deploy/staging.lock`
  (`staging.owner` names the holder) instead of racing; a commit that already passed staging is not
  staged again. The agents' ship lock `mkdir /home/death/cf-deploy/agent-ship.lock` is unchanged.
- **Migrations guard**: `promote` refuses while production's `migrations` table lacks a migration file
  above 477 of the commit (`.js` or `.sql`). Apply them with `scripts/deploy.sh prod-migrate`
  (`--dry-run` lists them; it takes the prod lock and waits for the quiet window), a `.sql` one by hand
  plus `node migrations/run.js NAME --record-only`; then promote. Owner override:
  `CF_DEPLOY_ALLOW_PENDING_MIGRATIONS=1`.

## Hard rules

- **Never push to GitHub from this working copy.** Its `.git` is internal (Forgejo only; a pre-push
  hook refuses any other remote). The public repo `xXDeath420Xx/LiveBot` is updated only by
  `scripts/publish-github.sh` from its separate publish clone, with its own scan. The pre-2026-11-21
  `.git` (unpurged history) is archived at `/home/death/git-archive/` and must never be pushed anywhere.
- Never commit `.env`, data, dumps, transcripts, member data. `.gitignore` plus
  `scripts/internal-git/exclude.txt` (installed as `.git/info/exclude`) keep them out.
- Staging must never reach Discord, Twitch, Kick, payment APIs or mail. It runs with
  `CF_OFFLINE_MODE=1`, a token-free `.env`, fresh encryption keys and a scrubbed DB copy,
  and an nft egress guard for uid `cfstaging` allows only MariaDB, DNS and its own ports.
  Do not add tokens to staging; a separate test bot would be the owner's decision.
- Use `127.0.0.1`, never `localhost`. Use they/them for people. Never touch CannaFriend code.
- A job that runs at set times uses `core/schedule.js`: the same call as `node-cron` plus a `name`. Never `node-cron` itself, which
  loses a run when the process is busy in that second (no server got its weekly backup on 2026-12-13). `tests/schedule.test.js` checks it.

## Production processes

The CertiFried apps run under pm2 as the dedicated user `certifried` (no sudo, no login shell,
`PM2_HOME=/var/lib/certifried/.pm2`). `death` is the admin and deploy user; death does not run the bot.
To look at or restart them use the wrapper (it is what `deploy.sh` uses):

```sh
sudo -n -u certifried /usr/local/bin/cf-pm2 ls
sudo -n -u certifried /usr/local/bin/cf-pm2 logs CertiFriedUtility --lines 50 --nostream
```

Restarts outside `deploy.sh` are for emergencies only, and only after the quiet-window check.
Code stays owned by death (group `certifried` reads it). The app writes only its runtime paths
(`logs/`, `data/`, `uploads/`, `temp_audio/`, `transcripts/`, `backups/`, `dashboard/data/`,
`dashboard/public/api/`, `cf-jellyfin/`, `.secrets/`). `.env` is a symlink to `.secrets/.env`.

Staging: `sudo -n systemctl restart cf-staging.target` (allowed for death), logs in
`/srv/staging/certifried/logs/`. Refresh its DB from production with
`sudo -n /usr/local/sbin/cf-staging-db-refresh` (dump, scrub secrets, atomic swap).

## Tests

- CI (`.forgejo/workflows/ci.yml`) runs on every push, and `deploy.sh ship` waits for every job:
  - `scan`: the secret gate.
  - `app`: `npm ci` in `. dashboard stream-relay cf-jellyfin`, `scripts/ci/check-deps.mjs` (every imported
    package is declared and installed), the syntax check, and the DB-free tests in `tests/ci-list.txt`.
  - `db`: a throwaway MariaDB 11.8 service. `scripts/ci/migrate-from-scratch.mjs` loads
    `tests/db/baseline-schema.sql` (tables no migration creates), runs EVERY migration in order, then
    `tests/db/ci-seed.sql`. A new migration that fails there fails CI; the old ones that cannot run from
    scratch are listed with reasons in `scripts/ci/migrations-known-broken.txt`. Then the DB tests in
    `tests/ci-db-list.txt` run one file at a time (Chrome and zip installed), `tests/ci-db-quarantine.txt`
    runs without blocking, and `scripts/ci/boot-test.mjs` imports `dashboard/server.js` and starts
    `index.js` offline (`CF_OFFLINE_MODE=1`) until `/api/health` and the main pages answer.
- After CI, `ship` deploys to staging and runs the curl smoke plus the Playwright browser smoke
  (`scripts/ci/staging-e2e.sh`, `tests/e2e-staging/`: public pages, signed-out dashboard redirects,
  Dark/Light/Sand, no console errors, no 5xx), then posts the `staging/smoke` commit status.
- New test: DB-free goes in `tests/ci-list.txt`; needs the database goes in `tests/ci-db-list.txt`.
  Run a DB test locally against a throwaway database, never staging's or production's.
- Tests that hang after passing usually hold a timer or a pool open; see the notes in `utils/db.js`
  (`NODE_TEST_CONTEXT`) before "fixing" with timeouts.

## Logs, alerts and the restore drill

- Logs reach Loki from the pm2 log files (`{owner="certifried", job="pm2", app="..."}`). An alert to #server-alerts is a
  distinctive log line plus a rule in `ops/logging/rules/fake/log-alerts.yaml`; validate with
  `bash ops/logging/install.sh --check`, then `bash ops/logging/install.sh`.
- Trace one request: every interaction, typed command and dashboard request has a correlation id (`core/correlation.js`).
  Lines logged while handling it carry `"cid":"<id>"` in their Context JSON (dashboard responses send it as `X-CF-Cid`),
  also across the bot bridge. Grafana: "Logs: trace by id", or ``{owner="certifried", job="pm2"} |= `"cid":"<id>"` ``.
  Do not log inside `logger` listeners; never put the id in message text.
- New kinds of errors: `jobs/new-error-alert.js` logs `[NewError] <signature> <message>` once per new signature
  (brand-new errors, or anything new within 2 h of a `prod-*` tag); rule NewErrorType.
- Feeds: a source that goes down first runs its own recovery (`core/feeds/self-heal.js`); `[FeedHealth] Self-heal
  ok/failed`, and only a failed heal alerts (FeedSourceDown).
- Backups (docs/backups.md): the only off-site copy is the owner's PC, which pulls age-encrypted copies nightly
  (`scripts/backup/remote.sh age db|files|extras|secrets|system`; secrets only in `secrets` and the root-built,
  root-encrypted `system` set from `offsite-stage.sh`; the age private key never goes on a server). Cloudflare R2 is
  no longer used (restic removed 2026-12-14): do not add R2 or another paid/limited store back without the owner.
  Weekly `scripts/db-backup.sh` is the local, unencrypted dump the drill uses. Dependency probe:
  `ops/logging/bin/probe.sh` (rule ProbeDown). The monthly drill
  `jobs/restore-drill.js` (by hand: `node scripts/backup/restore-drill.mjs`) restores the newest local dump into the scratch
  database `cert_restore_drill` only, compares it with production and drops it; rule RestoreDrillFailed. It needs
  ``GRANT ALL PRIVILEGES ON `cert_restore_drill`.* TO `cert_CertiFriedDB`@`127.0.0.1`;`` (root); without it the drill
  reports exactly that and stops.

## Dependency updates (Renovate)

- `scripts/renovate/run.sh` (death's crontab, daily 04:10 UTC) runs self-hosted Renovate as the Forgejo user
  `renovate-bot` on this repo (including `desktop/studio`) and `yourmafia-v3`. Policy in
  `scripts/renovate/config.cjs`: exact pins, releases at least 14 days old, minor+patch grouped weekly
  (Mondays), each major in its own PR. Renovate merges nothing. Small updates of harmless packages go to main by themselves:
  cron runs `scripts/deploy.sh small-updates` on Monday mornings (on since 30 December 2026, the owner's decision). It takes
  `agent-ship.lock` for a moment and pushes to main, so fetch before you push. All of it: docs/dependencies.md.
- To take a Renovate PR: wait for green CI, run `scripts/deploy.sh staging <PR head sha>` (posts
  `staging/smoke`), merge it in Forgejo (branch protection needs both). The next `ship` fast-forwards the
  working copy; production changes only with `promote`, which runs `npm ci` when a lockfile changed.
