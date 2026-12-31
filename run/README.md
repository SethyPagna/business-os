# Run Commands

Business OS runs entirely on Cloudflare now - there is no local server to
start or stop, and no Docker. This folder only holds:

- `run\release.bat` - **the release menu, for releasing without Claude.**
  Network check, choose a version (built in a clean `Worktrees\release`
  folder), every test, login check, restore point + row counts, database
  updates, publish, live checks, undo, the product-name export and the R2
  steps. Every production step asks first, and every run writes a log to
  `Records\Deploys\<date>-<commit>\`. Open **Windows Terminal from the Start
  menu** and run it there, not from inside Claude or Chrome: those go through
  the VPN, and Cloudflare blocks the VPN. `run\release.bat -DryRun` prints
  every command without running any. Setup, click by click:
  `..\docs\setup\release-setup-guide.md`. Details: `..\DEPLOY.md`,
  "Release without Claude".
- `run\full-automation.bat` - **first set-up of a new shop only.** It stops at
  once unless `BUSINESS_OS_FIRST_SETUP=1` is set. A running shop is released
  on GitHub (Actions, then **Deploy**) or with `run\release.bat`. The script
  typechecks and tests, builds, applies the database updates without a restore
  point, copies the integration keys from `cloudflare\.dev.vars` (never
  `APP_ENCRYPTION_KEY` or `PASSWORD_PEPPER`), publishes and checks
  `/health`. See `..\DEPLOY.md`.
- `run\verify-local.bat` - local-only check, no Cloudflare/wrangler steps:
  remove known stray files, install frontend + Cloudflare Worker
  dependencies, typecheck both, run the pure-logic test suites, build the
  frontend. Never touches D1, secrets, or deploy. Use this to confirm a
  change is good before a release. See
  `ops\scripts\powershell\verify-local.ps1`.
- `run\open-app.bat` - opens the live admin URL in a browser. That's the
  entire "start the app" step now; the Worker is always deployed and always on.

For install/deploy/redeploy instructions, see `..\DEPLOY.md`.

## Runtime secrets

Real credentials never go in this repo. Set them with `wrangler secret put`
or via the Cloudflare dashboard (Workers & Pages -> business-os -> Settings
-> Variables). If a secret was ever pasted into chat, a screenshot, or a
commit, rotate it immediately.
