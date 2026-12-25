# progress.md — Business OS live ledger

*Read it every session. State only: narrative goes to the [session log](docs/history/session-log.md). Never put customer names, phone numbers or other personal data in this file or any tracked file.*

**Contents:** [Status](#status-snapshot--24-dec-2026-cambodia-utc7) · [8 Dec snapshot](#earlier-snapshot--8-dec-2026-cambodia-utc7-history) · [21 Nov snapshot](#earlier-snapshot--21-nov-2026-0916-cambodia-utc7-history) · [Fixed in 10a](#fixed-in-deploy-10a-translation-defect) · [Deploy 10](#deploy-10-history) · [Lanes](#current-status) · [Owner questions](#open-owner-questions) · [Release process](#release-process) · [Golden Rules](#golden-rules) · [Queue](#queue) — elsewhere: [owner decisions](docs/owner-decisions.md) · [queue details](docs/queue-details.md) · [releases, holds, history](docs/history/releases.md) · [session log](docs/history/session-log.md)

Ending a session: update the Status snapshot, Current status and Queue here, reserve versions in the private version register, and write narrative to `docs/history/session-log.md`. Superseded snapshots move to the session log.

## Status snapshot — 24 Dec 2026 (Cambodia, UTC+7)

*Written 24 Dec 2026 from the lead's release record and checked against `git log`: every commit below is a commit and an ancestor of release 35. The repository proves each commit and its date. Release times and switch states come from the lead's record, not from this repository.*

- **Production IS release 35:** `4e44df21e2bb68e6995c1cf7507f43030f0400cc` (6.0.3725), `main`, released 24 Dec 2026 at about 04:07 Cambodia time. It adds the code for moving the database to Turso, switched off: with the switch off the shop makes the same database calls as before. 257 migrations applied, the last `0336_accounts_get_the_one_organization.sql`. The next free migration number is 0337.
- **The ten releases since deploy 25:**

| release | commit | released (Cambodia) | what it held | migrations |
| --- | --- | --- | --- | --- |
| 35 | `4e44df21e2bb68e6995c1cf7507f43030f0400cc` (6.0.3725) | 24 Dec 2026, about 04:07 | database-move code, second part, switched off | none |
| 34 | `86ef065a77c29db2e83e64c2e618b29ab83c5c46` (6.0.3722) | 24 Dec 2026, about 01:05 | errors as a light red box with short dark words; compact notices at sign-in; print buttons fold into a "..." menu on narrow screens; white public website in light mode; database-move code, first part, switched off | none |
| 33 | `4755b781def53d7ac3da3d9bc9cee66b9b92e2d2` (6.0.3708) | 23 Dec 2026, about 20:09 | rule fixes and two data fixes: stock Undo and Redo apply once; a customer or supplier with history cannot be deleted | none |
| 32 | `ec0d613c2a2417341b9809b6afd99fed311e8bf0` (6.0.3694) | 23 Dec 2026, about 02:12 | receipt screen margins; the shop name flags query. The same commits carry the home page under `site/`, which is deployed separately | none |
| 31 | `c97f89a8a096f0d0d180ca1a102d10457a24d4d3` (6.0.3616) | 20 Dec 2026, about 22:27 | plan engine, first part: no change for a shop without a plan grant | none |
| 30 | `bc1d26bbf059aa77882f64a475209dd727b40b82` (6.0.3592) | 19 Dec 2026, about 20:10 | count approval follow-ups; the count drafts census query | none |
| 29 | `95df6fe0982d0b9dc24f6116c6696ecc00b8045c` (6.0.3562) | 19 Dec 2026, about 04:55 | every account joins the one organisation; hidden counts fix; steadier release tests | 0336 |
| 28 | `0a345440272fa0e5ce0aa5632a437eed30e32c2f` (6.0.3521) | 10 Dec 2026, about 01:11 | Shift history people level; daily allowance governor, fourth round, switched off | none |
| 27 | `504b66691c9fba3e2638933ba375dbc957e42408` (6.0.3511) | 9 Dec 2026, about 08:01 | daily allowance governor, switched off | none |
| 26 | `081b4ea3b1f79ea660a869b91cae1005ad57bee2` (6.0.3483) | 9 Dec 2026, about 00:25 | count-task server follow-ups and Telegram alerts; lean order for the till's typed search; screen follow-ups | none |

- **Read switches:** the lead reads the stored switches from production before any release plan. The list of 8 Dec is in the earlier snapshot below and was not re-read for this snapshot.
- **Every release passes:** the full release tests (`gate.yml`) green on the exact commit with every job green, an independent review and a secrets scan. Migrations apply before the Worker. At most two deploys per Cambodia date, outside trading hours.
- **Standing goal:** fit the Cloudflare Free plan. The paid plan is kept through January 2027 (owner, 19 Dec 2026).
- **Two tracks (owner, 23 Dec 2026):** the first shop (its releases, its public website, its database move) and the product for other shops (home page, plans, sign-up, marketplace, the owner's admin). One lead integrates `main` and deploys.
- **Work in progress on 24 Dec, not released:**
  - wording follow-ups and a sweep of button rows at phone width;
  - sign-in hardening and two contact-name fixes, in review;
  - the database move: repeat protection, capture, tests against a real test database (all switched off);
  - plan engine guards and the plan editor; clean set-up steps for a new shop; home page demo spacing.
- **The lanes, owner questions and queue sections below date from 8 Dec or earlier** unless a line carries a later date.

## Earlier snapshot — 8 Dec 2026 (Cambodia, UTC+7), history

*Superseded 24 Dec 2026 by the snapshot above. Kept as written; "production" and "today" below mean 8 Dec.*

*Written 8 Dec 2026 from the lead's release record and checked against `git log` for every commit below. The repository proves each commit and its date. It does not prove release times, switch states or gate run numbers: those are marked "not confirmed here" where nothing in the repository shows them.*

- **Production IS deploy 25:** `cbc93b553db312c93d11a272fc7d1ce07131101e` (6.0.3441), `main`, released 8 Dec 2026 at about 04:48 Cambodia time. It holds the count-task changes: a short task number (T-n), half-done counts that survive Back, a fully counted task that waits for approval, an administrator who approves and is then asked to confirm setting stock through the existing Set quantity path (per received date or branch total), task details, and tasks visible to every account that can open Inventory. Migration `0335_count_task_number_and_approval.sql` is applied: 256 migrations applied in total. Gate run, review and secrets-scan ids of this release: not confirmed here.
- **The last four deploys** (every sha checked with `git cat-file -t`: all are commits, and the first three are ancestors of deploy 25):

| deploy | commit | released (Cambodia) | what it held | migrations |
| --- | --- | --- | --- | --- |
| 25 | `cbc93b553db312c93d11a272fc7d1ce07131101e` (6.0.3441) | 8 Dec 2026, about 04:48 | count tasks, as above | 0335 |
| 24 | `2667ff70dc8a6c80e0dabd82ada71f3ac8b5ef04` (6.0.3430) | 8 Dec 2026, about 03:45 | public website header: Saved, Account, Language and Theme in the top row; section links with icons, the current section highlighted, My List among them; Contact with Visit and Message per account; no card behind the header; opening a section keeps the shop-name row | none |
| 23 | `00928076c848633d0f20a0c3067577d61976941b` (6.0.3377) | 4 Dec 2026, about 22:38 | optional sales columns on the Inventory page list (Net sold, Revenue, COGS, Profit; off by default; 30, 90 or 365 days) | 0334 `catalog_card_store` (new tables, its switch off) |
| 22 | `fc611a0fc8402e6187bd426acbeeebd282c92216` (6.0.3350) | 3 Dec 2026 (time not confirmed here) | migrations 0324 to 0333; the read switch `report_atomic_long` was turned on that day | 0324 to 0333 |

- **Read switches ON in production:** `report_atomic`, `report_atomic_long`, `ic_simple`, `ic_wired`, `ic_lot_counts`, `catalog_ranked_scope`. All others are off, among them `inventory_seek`, `sales_daily`, `catalog_cards` and `ic_fix_stock`. The switch states are read from production by the lead, not from this repository: not confirmed here.
- **Every release passes:** the full release tests (`gate.yml`) green on the exact commit, an independent review and a secrets scan. Migrations apply before the Worker. At most two deploys per Cambodia date.
- **Standing goal:** fit the Cloudflare Free plan. Every read shape reads at most 90,000 rows by 20 Dec 2026.
- **Work in progress on 8 Dec, not released:**
  - count-task follow-ups: Worker guards and cache, and Telegram alerts for "waiting for approval" and "approved";
  - screen follow-ups: the sign-in update bar wording, the Tasks row details and two website nits;
  - review of the supplier-filter read (`lane/f29-l1-ledger-filters`);
  - a design for short searches and a public search limit.
- **Releases between deploy 10a and deploy 22.** The history shows these commits for them; a compose or merge commit names a deploy but does not prove which commit went live. For every deploy not listed here, and for the live commit of every deploy listed, provenance is not recorded in the repository.
  - Deploy 11: composed 21 Nov as `1fdacee43`, `64c2d668a`, `30c008251`, `beee89090` (lot-insert guard, bell catch-up, small website fixes, legal hedge scan). Live commit: provenance not recorded in the repository.
  - Deploy 12: composed 21 Nov, last compose commit `27ccac698`. Live commit: provenance not recorded in the repository.
  - Deploy 13: named by `05f10c547` (24 Nov, "merge main (deploy 13)"). Live commit: provenance not recorded in the repository.
  - Deploy 16: composed 25 Nov as `0534f1cd7`, `33d3c77fa`, `c8b5386e7`, `dfc3cd852` onto deploy 15. Live commits of deploys 15 and 16: provenance not recorded in the repository.
  - Deploy 21: composed 30 Nov as `c179801b5` and `d7662d6bc`. Live commit: provenance not recorded in the repository.
  - Deploys 14, 17, 18, 19 and 20: no commit in the history names them; provenance not recorded in the repository.
- **Standing limits and roles** of 21 Nov (the Plan tier, standing limits and roles bullets of the earlier snapshot below) stay in force unless a later owner decision changes them.

## Earlier snapshot — 21 Nov 2026, 09:16 (Cambodia, UTC+7), history

*Superseded 8 Dec 2026 by the snapshot above. Kept as written; "production" and "today" below mean 21 Nov.*

- **Production IS deploy 10a:** `8f8912099bddaaa623c855141ea9ef3b0d9f0bad` (6.0.2857), live since 21 Nov 09:12 Cambodia time. Deploy run 44854252098 on exact-sha gate 44850487796 (green, 14 of 14 jobs); independent delta and security review: GO. `/api/runtime/version` shows revision `8f8912099bdd`, tier paid. Migrations: 242 applied, last 0319 (deploy 10 and 10a added none). `main` is that commit on the public and the private repository. Both deploy slots of Cambodia date 21 Nov are used: no further deploy today.
- **Deploy 10 (history):** `ba3666906ad34b9c2f50183ed904f961c7abe8cd` (6.0.2835), live 21 Nov 07:09 to 09:12 Cambodia time; deploy run 44841500388 on exact-sha gate 44836347688 (green, 14 of 14 jobs). It is the rollback target for 10a if the live checks ever fail.
- **Deploy 9 (history):** `90ad75aa09055adbc2c125876081976a996c8426` (6.0.2688), live 20 Nov 20:29 until deploy 10; deploy run 44744182601 on exact-sha gate 44737956175. It is the rollback target if one is ever needed: nothing in D1 to undo, tills download the search index once, the alert pop-up may show once more. Never roll back to a Worker older than `0ecf871d` after the old bucket is expired (not done yet).
- **Fixed in deploy 10a:** the machine-translation defect of deploy 10 (see the next section). Postflight of 10a (migrations applied, recent sale money) was running at 09:16.
- **Postflight of deploy 10: clean** (10a added no migration and no Worker or D1 change). Nine read-only checks (see the Postflight section below). One information line: one shift opened before 21 Nov is still open.
- **Deploy 9 delivered** the count-task cost and polish round on top of count tasks (live since deploy 7, 19 Nov) and the reopen rule (deploy 8, 20 Nov): the task board cold read 73,737 → 31,669 rows (30 tasks × 300 products); a task closed by hand keeps its close-time figures, flagged `at_close` by the Worker and labelled "counted at close"; the Free cap of 10 open tasks per branch × 100 products (Paid unchanged, a reopen is never capped); issue-by-filter 6.4 ms at 6K products; refusals carry the task figures; the Khmer at-close cell fits at 1280 px. Postflight clean: 8 read-only d1-export runs (44745217942 to 44748953228), 0 drift in stock ledgers, sale money, returns, shift cash and prepared figures.
- **Reads, measured** (metrics run 44723661766, 14–19 Nov trading hours): about **16.2M D1 rows a day against Free's 5M**. `GET /api/products/search` 8.1M (600 requests × 13.5K rows), products/filters 1.6M, sales/stats 1.45M, products/possible-duplicates 1.18M, inventory-checks/products 0.77M, notifications/summary 0.65M, sales list 0.54M, dashboard/startup 0.49M. Background jobs about 4.7K read and 1.6K written a day. Root cause of the biggest: every sale advances the products cache namespace that the till's search index also uses, so the till falls back to server text search.
- **Expected effect of deploy 10 on rows a day (review estimates from the composition review, not measurements):** catalogue about −4.7M from the till search index and −0.6 to −0.9M from duplicates, plus up to about 60K rows and 5K requests per active till; the bell falls toward one recompute per section per 300 s (Free: 0.65M a day now); count-list reads, refund credit and the rest are neutral. The roadmap (read and write cuts, Opus, 21 Nov) puts the path at about 10.3M a day after deploy 10 and the owner's switches, then about 8.8M (deploy 11), 6.9M (deploy 12), 5.1M and 3.5M (deploy 13); all of it is plan, not measured.
- **Plan tier:** Workers Paid kept to the end of December as the safety net (owner 20 Nov). The goal stays Cloudflare Free permanently. A Turso (libSQL, Singapore) track runs in parallel and waits on the owner's account and tokens.
- **Standing limits:** at most two deploys per Cambodia date, at any hour; open shifts do not block a deploy (owner 12 Nov). Native tests run one at a time under the shared native-tests lock, taken with a plain `mkdir` that must succeed; no agent runs a browser test on the laptop (the gate runs them). One writer per lane, each in its own worktree. Remote D1 only through the ops workflows. Every agent brief carries the Forbidden list inline and forbids deleting or moving anything outside the agent's own worktree and scratch folder.
- **Roles (owner 21 Nov):** the lead session decides (order, options, go/no-go, owner questions) and does only the crucial reviews and architecture; Opus agents review, design and compose; Sonnet agents build.

## Fixed in deploy 10a (translation defect)

**What it was.** Machine translation (the Google-translated languages: Chinese, French, Spanish) cancelled itself about 10 seconds after a shopper picked it: the page translated, then reloaded once and returned to the language before. A second fault: on a translated page the Account sheet did not reopen. English and Khmer were not affected. No data, sign-in, till or admin effect. It was live from 07:09 to 09:12 on 21 Nov. It was new in deploy 10 (production had no machine translation before), so there was nothing to roll back to and no rollback was done.

- **Cause, proven on Google's real script:** the compact widget layout the code asked for renders no dropdown; the code waited for one, gave up after 10 seconds, restored the previous language and removed the script with one reload. The Account fault: a state initializer consumed the reopen flag twice before the first commit.
- **The three fixes** (`lane/web-translate-combo-fix`, merged at `d237b9ca7`):
  1. Translation stays: the default layout is used so the dropdown exists, and the pick counts as done only when the page is translated into the asked language.
  2. The Account sheet reopens: the reopen flag is answered once per document.
  3. No reload loop: at most one guard reload per opening of the sheet; if something of ours is still there after that, the sheet closes rather than reloading again.
- **Also in 10a** (`lane/web-translate-guard` @ `10b1a306e`): the guard's storage fix (a refused marker write blocks translation, like unreadable storage) and the plainer cookie wording.
- **What was proven:** real Google on a production build, by the website session (French and Simplified Chinese at 320 and 1280 px, one page load, survives a reload; Account gives one reload with Google off; a loop stand-in went from 13 loads to 2 with the breaker). The lead's guest check on the live site after the deploy: French at 18 s and at 58 s with no reload; Account gave exactly one reload, the sheet stayed open and Google was absent 18 s later; after closing the sheet French came back within 8 s with no reload.
- **What was NOT proven:** real phones (iOS Safari, Android Chrome); the browser's own page translator was only simulated.
- **Residuals of 10a:** (1) a signed-in shopper with something that re-inserts our script each load could still reload repeatedly: unreachable today (zero shopper accounts, sign-up off) and must be closed before shoppers can register again (a per-tab counter; deploy 11 queue, and a precondition of shopper Telegram sign-in); (2) a browser without navigation timing is not bounded; (3) Account might open and close at once on a phone with a real browser translator (unproven).
- **Seen after deploy 10 (still open):** on the first load after a deploy the public site served the old page from the service worker while the new worker waited, with no update prompt; the second load was the new page. Whether this is by design is open (see the Queue).

## Postflight of deploy 10

Nine read-only d1-export runs (44842077061 to 44844269887), all exit 0 and clean:

- Migrations: 242 applied, last 0319.
- Count-list approvals: 0 pending without a line set; 0 items with an approval time.
- Population token: 0 problem rows.
- Stock ledgers: 40 pairs, 0 drift, 0 unlotted.
- Sale money: 19 sales, 38 lines, every check 0.
- Returns: 0 checked, every check 0.
- Shift cash: 7 shifts, 6 closes, 18 events, every check 0.
- Prepared figures: 40 products, 0 drift.
- Refund-credit relabelled count (first run of this census): 0 rows (2 rows read: almost no exchange credits exist). No repair is needed.
- Rows read by the whole postflight: about 4,300.
- Information, not a deploy effect: one shift opened before 21 Nov was still open. It blocks nothing; the owner is told.

## Deploy 10 (history)

**What it held** (live 21 Nov 07:09 to 09:12, now inside deploy 10a), in plain words, with the lane name. No migration.

- Old-bucket retire tooling, ops only; it changes nothing in the app (`lane/ops-r2-retire`).
- Public website redesign and its fixes: one Contact button, no title bars, solid light-mode surfaces, six languages, less text (`lane/public-web-overhaul`).
- Pinned admin alerts: an alert stays in the bell until it is resolved, and a one-time "N alerts need attention" pop-up shows after the update (`lane/admin-notify-pin`).
- Deploy 10 tidy: comments and one dead test removed (`lane/deploy-10-tidy`).
- Catalogue quick wins: the till's search index survives sales, duplicates without the stock join, one filters entry for every branch (`lane/catalogue-quick-wins`).
- Count-list read cut: the "Last checked" read costs fewer rows in a one-branch shop (`lane/ic-reads-r0b`).
- Refund-credit rules: a refund credit keeps its payment method (`lane/pay-p0`).
- Bell cache: bell sections are kept for up to 5 minutes; your own action triggers an immediate re-read of the section it changed, and one catch-up reload follows (`lane/bell-cache`, the second round, `ef36b2a09`).
- The pinned-alert browser spec: 10 cases, three of them for the bell re-read after your own write (`lane/admin-notify-e2e-bell`).
- The Google Translate guard: translation in Chinese, French and Spanish pauses while a shopper is signed in or the account panel is open (`lane/web-translate-guard`, merged at `e7a14673c`, gate 44823256862). The later guard tip `43ba108d4` failed its gate and was not taken.

**Storefront size.** In deploy 10 the catalogue products closure was 984,169 bytes in 31 chunks against a ceiling of 984,977. The ceiling includes a named growth constant of 1,772 bytes for the guard (commit `80fd65e77`, `performanceBudgets.test.ts`). In deploy 10a (live) it is 984,262 bytes in 31 chunks: 715 bytes left. The deploy 11 lanes change it: the bell lane 532 fewer, the small website fixes 112 fewer; the estimate is about 1,350 bytes of headroom for deploy 11 (an estimate, to be measured at compose). Every storefront lane measures before it builds.

**Known gaps shipped on purpose (bell).** Told to the owner; the bell is still better than production, where the inventory sections have the same staleness with no catch-up at all.

- A second event during a pending catch-up can leave another admin's device stale until the next event, a tab focus or the 2-hour idle read.
- A slow read can bring a resolved alert back for up to 5 minutes.
- All devices reload at the same moment (worst case +0.65M rows a day on Free).
- Fix for deploy 11: an uncovered-events list with one timer on the device and a start-time rule in the section cache (built, in review and gate; see the Queue). Not live.

**Conditions from the reviews, none blocking.** The rollback workflow has no storage-binding check: it must exist before the old bucket is expired, and never roll back to a Worker older than `0ecf871d` after the expire. No lint yet refuses a writing BEFORE trigger (needed before the next trigger migration; 0320 only drops one).

## Current status

*8 Dec 2026: the rows below are the claims of 21 Nov and are not re-checked. Deploys 11 to 25 have gone out since; which lane went into which deploy is not recorded here. Read each row against `git log` before relying on it.*

States: built · review · gate · ready (gate green and review GO) · live. Lanes already live are in the [release history](docs/history/releases.md) and in the deploy 10 list above; the compose lanes of 10 and 10a and the merged lanes are released.

| lane | branch @ tip | state | what blocks it |
| --- | --- | --- | --- |
| Translation fix and guard storage fix (deploy 10a) | `lane/web-translate-combo-fix` @ `d237b9ca7`, `lane/web-translate-guard` @ `10b1a306e`, composed as `lane/compose-deploy-10a` @ `8f8912099` | live (deploy 10a, 09:12 on 21 Nov) | nothing: lanes merged and released |
| Small website fixes (deploy 11) | `lane/web-small-fixes-d11` @ `508ba765d` | handed over: gate green, reviewed (Opus GO) | compose into deploy 11 |
| Bell catch-up (deploy 11) | `lane/bell-catchup` @ `21749c9e9` | built, twice reviewed; gate 44854366952 running | the gate; compose into deploy 11 |
| Lot-insert guard (deploy 11) | `lane/lot-insert-guard` @ `9ce2d6071` | reviewed, review conditions done (rollback safe); gate 44854378655 running | the gate; compose into deploy 11 |
| Count list as a Products view, spike S0a | `lane/ic-view-s0a` @ `27068b7a2` | stopped at its budget; awaiting design | two design changes before any build (see the Queue) |
| Count list, paired-event test S1 | `lane/ic-view-s1` @ `34042d6da` | built, pure test green | rides with the count-list view |
| Bell cache, third round | `lane/bell-cache` @ `0258a92b9` | NOT shipped: review found a regression against the second round | reference only; never compose it. `lane/bell-catchup` replaces it |
| Count-list reads round 0, later steps | `lane/ic-reads-r0` @ `bb76444d0` | PARKED from step 3 on | the Products-view design replaces those statements |
| Stats-search semi-joins (Q1) | `c747cff5b` on `lane/money-quick-wins` | PARKED, never ships | measured saving only about 9% |
| Weekly copy, health checks on the copy | `lane/ops-weekly-copy` @ `b8eab9043` | stopped mid-build: S5, S1, S2, S6 and the cost pins uncommitted in the lane's worktree | a fresh builder; natives under the lock |
| "Weekly backup missing" bell | `lane/backup-weekly-bell` @ `f252d7a4e` | built; pure tests green | 6 backup natives and 5 screenshots |
| Count-task Worker tests | `lane/count-tasks-tests-cf` @ `2ac77bd34` | built, tests only | S-J harness speed; a later compose |
| Deploy kit | `lane/deploy-speed` @ `b9d71aa3c` | in use: `deploy.yml` and `gate.yml` run from this ref | the deploy-kit work in the Queue; not on main |
| KHQR online checkout | `lane/khqr` @ `1e686586a` | not started on main: 110 ahead, 1,108 behind, 42 conflicts, 7 migrations to renumber | its own lane from main, shipped switched off; the owner's PayWay keys |
| Shopper Telegram sign-in (G38) | `refs/archive/2026-10-21/local/claude/g38-telegram-20261006` @ `ced8593f8` | built 6 Oct, parked, never merged; revival plan ready | the owner's go (T1 below) |
| This ledger | `lane/progress-ledger` | review | the lead merges it into `main` |

## Open owner questions

Only questions open today. Every ruling is in [docs/owner-decisions.md](docs/owner-decisions.md); never re-ask a settled one.

**Shopper sign-in (Telegram), asked 21 Nov.** Sign-up has been off on the live shop since 6 Oct and the shop has zero shopper accounts, so nobody can sign in to the public website today.

- **T1.** Revive Telegram sign-in as the first job after deploy 10? (yes / not now)
- **T2.** Does phone and password sign-up reopen after Telegram works? (no / yes)
- **T3.** Telegram accounts with an anonymous +888 number: refuse or accept?
- **T4.** Do shoppers go live one deploy before the staff Members tab? (yes / wait)
- **T5.** The write cost, about 2,000 to 2,400 rows a day at 100 sign-ins: accept, or a leaner design first?
- **T6.** Does the 5 Oct customer bot still exist? (the owner only; no agent handles a token)

**Earlier questions.**

1. **Live check of the Translate guard:** a local copy with a test shopper is enough, or the owner signs in once accounts exist? (Agents may not type passwords or codes on the live site.)
2. **Golden Rules wording:** proposed changes, none made: the "Verify for real" rule names the GitHub gate; add the model rule (the lead decides; Opus and Sonnet build). Go ahead, or show first? The Golden Rules stay untouched until the owner answers.
3. **Device last-seen:** update hourly instead of every 15 minutes (saves up to 300 writes a day), or keep 15 minutes?
4. **Count as a mode on the Products page:** build counting as a Count mode on the Products page itself (yes), or keep a separate page?
5. **Combined filter** "low or out of stock AND not checked or differs" in the count list (about 30K rows per use): drop or keep?
6. **Public site, phones under 400 px:** the Saved button left the header. Fine as built, or must it stay in the top bar?
7. **Translate in the Beauty Assistant boxes:** its three free-text boxes stay translatable while translation is on (the "concerns" box is the one most likely to hold health-related text). Pause translation there, or keep?

**Also open, unchanged.**

8. **Public site, title bars:** confirm the reading: no title-bar row on the account, language and list floats, and List and Saved as one full page; "pinned" alerts mean pinned in the bell, not an on-screen strip.
9. **Public site Khmer:** the owner's native-Khmer check of the new public texts.
10. **KHQR:** the ABA PayWay merchant ID and API key ("I will add that later", 20 Nov).
11. **Turso:** create the account, the databases and the tokens (owner only); allow an emergency upgrade at 95% or not.
12. **Two limited Cloudflare tokens** (owner chose both, 2 Nov): analytics for the governor's outside alarm, backup for off-site backups.
13. **Payment-method rename (lead decision, 21 Nov):** a rename that keeps the drawer kind renames the refund credit too; one that changes the kind leaves the credit alone. The owner has not yet been told in plain words and may object.
14. **Alert memory after sign-out:** a signed-out admin's remembered alert ids stay on the device, and imports alerts pop once but are not pinned: keep, or change?
15. **Older questions, maybe answered in chat (check before re-asking):** approving a rename (6.0.985) and its Undo; the password for other money settings (6.0.986); returns export limits (6.0.989); keeping Conflict marks forever (6.0.988); the customers index (6.0.983); Review-tier multi-select delete; returns:bulk without returns:edit; the About-blocks media box; Paid memo 5 s or 15 s; the IC Review entry; editor Q1–Q3 and Khmer wording; database space, release rules on Free, which expiry date counts, sign-in after a rewind; the loyalty redeem step (loyalty is off).
16. **Real devices:** iOS, Android and installed-PWA acceptance (photos, keyboards, camera prompt, Google Translate on the public site).


## Release process

Checked against deploy 9 (20 Nov); deploy 10 followed it.

- **Candidate:** an Opus composer merges the ready lanes onto the production commit in a fresh worktree; the exact SHA passes the full `gate.yml` on GitHub (shards, browser suites, verdict); one independent Opus review of the composed delta says GO; a secrets scan of the delta and its commit messages is clean; the lead gives the final go/no-go. Follow the [deploy-provenance skill](.claude/skills/deploy-provenance/SKILL.md); never infer that main is deployed.
- **Deploy:** `deploy.yml` from `lane/deploy-speed` with `ref=<sha> plan=paid run_migrations=true gate_run_id=<the green gate> confirm=DEPLOY`. It reuses the gate result and waits for the live Worker version.
- **After:** check the Worker version and `/api/runtime/version`; run the light postflight (read-only d1-export queries: migrations applied, IC approvals, population token, stock ledgers, sale money, returns, shift cash, prepared figures); fast-forward `main` on the public and private repositories. Heavy health checks move to the weekly copy once `lane/ops-weekly-copy` lands.
- **Limits:** at most two deploys per Cambodia date, any hour; open shifts do not block (owner 12 Nov); keep one slot spare when possible.
- **Database:** remote D1 only through the ops workflows, never `wrangler --remote` from an agent. Migrations are append-only, LF-only, with pre/post assertions. 0320 is reserved for the lot-insert guard (it drops one trigger only); the next free number is 0321, checked against `d1_migrations` and every ref.
- **Repositories:** `business-os-private` mirrors the public repository with the same SHAs and its Actions off; the gate runs on the public repository. No data in git.
- **Commits:** versions reserved in the private version register; titles `6.0.N — concise description`; never rewrite pushed history. Holds and production-only actions: [docs/history/releases.md](docs/history/releases.md#holds-and-production-only-actions).

## Golden Rules

*Permanent. Read every session. Never traded against each other.*

### The Core Rule

*Set by the owner on 14 Nov 2026. It never changes and is never relaxed. It binds every person, session and agent, for every change: code, data, tests, workflows and docs. No deadline, convenience or smaller diff outweighs it. Every other rule in this file applies it.*

Every change meets the highest standard on all six points at once:

1. **Quality.** It is correct in every edge case and fixes the root cause, not the symptom. A write either fully succeeds or is reported as failed or partial. The code is readable and maintainable (the Golden Rules priority order in progress.md).
2. **Quality control.**
   - The writer never certifies their own work; an independent reviewer does.
   - A test only counts if it would fail on the wrong implementation.
   - Every claim is verified on the committed commit, in both packages, and the evidence is recorded.
   - A deploy needs a green full gate on the exact commit.
   - "Should work" is never evidence.
3. **Standards and concepts.** It follows the project's conventions and the owner's recorded decisions (`docs/owner-decisions.md`, the decision hubs). It keeps the established concepts the same on every sibling surface:
   - the one revenue definition;
   - product identity by barcode;
   - batch + branch stock;
   - the Cambodia business day;
   - both language packs.
4. **Requirements.** It delivers exactly what the owner asked, fully, with no dead ends or trapping flows. Anything inferred is flagged, not shipped.
5. **Efficiency, targeted and scalable.** It is the smallest correct change at the right layer, using the fewest D1 reads, writes, calls and CPU that are still correct:
   - indexed seeks, not scans;
   - batched writes;
   - load on demand, summary first;
   - a cost that stays flat as data grows;
   - within Cloudflare Free limits, every number taken from `getPlanLimits(env)`.

   Efficiency never ships wrong data.
6. **Process efficiency.**
   - Work never idles: while one task waits (a deploy, a gate), the next proceeds.
   - Nothing proven is re-done.
   - Use the fewest round trips.
   - Finish what is running before starting more.

When two points seem to conflict, correctness wins, then the order above. A change that misses any point is not done.

- **Priority order when writing or editing any code, frontend or
  backend, in this order and never traded against each other**:
  1. **Correctness** — every edge case is actually handled and the code
     runs without errors; a write either fully succeeds or fully fails
     and is reported as such (no silent partial writes, no swallowed
     errors, no fake/optimistic success toasts ahead of a confirmed
     response).
  2. **Readability** — another engineer (including a future session of
     this same assistant) understands what the code is doing and why in
     under 10 seconds, without having to trace call sites.
  3. **Maintainability** — changing one feature later is a localized
     change and does not silently break an unrelated page/consumer (this
     is the same "find every reader/writer first" method Tracks A/F use,
     applied while writing code, not just while auditing it).
  4. **Brevity** — the fewest lines that don't compromise the three
     rules above; never the first thing optimized for.
- **The Goldilocks calibration for how much code to write**: too long
  is repetitive/copy-pasted boilerplate that hides the actual business
  logic (the fix is to extract the shared part, as `renderFilterFields()`
  did for the portal filter rail); too short is a clever/cryptic one-liner
  that costs the reader more time to decode than a plain version would
  have taken to write; just right is idiomatic code with self-documenting
  names and clear step-by-step logic — boring on purpose.
- **No shortcuts on writes/mutations, either side of the stack**:
  backend routes don't return a success response before a D1 write is
  actually committed; frontend code doesn't optimistically mark an action
  done before the network response confirms it; a partial failure in a
  multi-step operation (bulk action, import, transfer, backup/restore) is
  surfaced as partial, not swallowed into an overall "success."
- **Diff before trusting an uploaded update package.** Every
  `update_code` merge in this project's history that skipped a real
  content diff against the destination file (matching by content, not
  just filename) shipped a real bug at least once (Part 273's
  content-vs-filename misroute, Part 240's missing-file broken import).
  Always diff every incoming file against its actual destination before
  copying it in, and never assume a same-named file in an update package
  targets the same-named file at the obvious path — confirm via imports/
  relative-path depth like Part 273's `ProductDetailModal.tsx` case.
- **Verify for real, every session, both packages, before claiming
  anything works.** `tsc --noEmit` in both `frontend/` and `cloudflare/`,
  every relevant frontend test file run individually (not just the
  chained `npm run test:utils`, which stops at the first failure and
  hides everything after it — including the one pre-existing, unrelated
  `assetCompression.test.ts` icon-budget failure that should NOT block
  the other 96), every backend `test-*.cjs` script, and a real `vite
  build` (not just a type-check) — a clean typecheck alone is not proof
  the app builds or runs. Report exactly what ran and what its real
  result was; never say "should work" or "this looks right" in place of
  an actual run.
- **No zombie/orphaned code.** A new symbol, file, or component that
  nothing imports, an old one nothing calls anymore, or a duplicate
  parallel implementation of something that already exists elsewhere
  (the same class of bug as Part 251's `BulkAddStockModal` running its
  own smaller copy of `BranchStockAdjuster`'s Add/Remove/Set UI) gets
  found and either wired in or removed in the same session it's noticed
  — not left for a future session to rediscover.
- **Scope discipline: build what's confirmed, flag what's guessed.**
  When a request spans multiple files/surfaces and the exact intended
  behavior isn't fully determinable from what's already in source (an
  ambiguous ask, a missing screenshot, a design decision with more than
  one reasonable shape), write the concrete finding/design option into
  progress.md and flag it back rather than guessing and shipping the
  wrong thing — matches this project's established pattern (Part 271's
  import-mode question, Part 276's unidentified items 8/5/4).

## Queue

### Next, in order

*8 Dec 2026: superseded as a plan. Items 1 to 3 below date from 21 Nov: deploy 10a and deploy 11 are long past and production is deploy 25 (see the status snapshot). The next free migration number is not 0321 any more: 0335 is applied. Items are kept as written for their detail; check each against `git log` first.*

1. **Deploy 10a: live** (21 Nov 09:12). Done; no item left here. The live check was done by the lead on the real site (see the section above). A check against real phones is open (owner question 16).
2. **Production steps after deploy 10:** the refund-credit census ran once after `main` was fast-forwarded and returned 0 rows, so no repair is needed; the old-bucket retire sequence (plan, reference query must be 0, expire, next day delete the bucket, then the R2 inventory), where expire waits for the rollback safety check in item 3E; switch `dash_overview_5m` ON (the owner allowed a 5-minute-old overview, 27 Oct) and keep the report_atomic shadow.
3. **Deploy 11, grouped:**
   - **A. Bell catch-up (built, twice reviewed, gate running).** `lane/bell-catchup` @ `21749c9e9`. Device rule: the device keeps the times of events no read has covered, with one timer at the oldest plus the lifetime plus 25 s plus 0 to 20 s of jitter; when it fires, a plain read drops the covered events and re-arms for the oldest left (a resetting timer bounds only the last event of a burst; this list bounds every event). Worker write rule: the stored entry carries the start time of the computation in a header (`x-bell-at`; the body is never parsed in the write path; an entry without the header counts as older); a put is preceded by a match and is skipped only when the stored entry started later; no KV, no D1. Merge window measured from the start of the cluster (review finding: measured from the last event, a merge chain slid for ever). Section lifetime 245 s on both plans, pin refuses 248 and above; worst staleness 299 s. Closure 983,637 bytes, 532 fewer than deploy 10's 984,169. Still open from the earlier list: bell sections that hit LIMIT 50/20 report "truncated"; the imports section gets its own version namespace; import cancel, delete and retry bump products only when the job was in the bell's set; import completion bumps before the final status; supplier and delivery import warnings reach the bell only within the lifetime; CPU per summary on Free is not measured; the acting device switching data centres (Cache API is per data centre) is not in this lane.
   - **B. Lot-insert guard, migration 0320.** `lane/lot-insert-guard` @ `9ce2d6071` (reviewed GO WITH CONDITIONS, conditions done: a single-quoted table name bypassed the guard and is now refused, the ops ceiling is pinned at 80,000, the 0320 recovery note quotes the exact 0155 trigger; rollback is safe because no code at 10 or 9 makes a replacing write to `product_batches`; gate 44854378655 running): the Worker refuses REPLACE on `product_batches`, a gate sweep test, and migration 0320 drops only the insert-orphan trigger of the 0155 check. Measured on the local test database, rows read before and after 0320: a fast stock-in of 1 line 8,269 to 313; 3 lines 16,506 to 588; a 50-lot import 408,600 to 9,900; a 200-lot import 1,784,216 to 189,416 (the rest is the importer's own batch-number subselect, item D); product create with stock 16,467 to 8,495; transfers and returns unchanged. Write calls on the session path are back to production's 17. The ops query ceiling is an estimate (80,000); replace it after the first production run. No daily cron (lead decision): the orphan-lot query runs in the light pack and the weekly check. Next free migration number after it: 0321. The 200-lot import residue is the cost trigger `catalog_cost_on_hand_lot_insert_0195` recomputing the product cost on every insert, not the importer's subselect (next lane).
   - **C. Count list as a Products view.** Spike S0a finished its measuring (tip `27068b7a2`, stopped at its budget). It is not a clean go. Measured: snapshot cold = 7 rows for each counted product id, saturated (60,643 rows at 8,650 ids; crosses 60K at about 8,570 ids and 100K at about 14,290), bounded and accepted; after a 20-line submit the changes answer is about 220 rows plus about 1.1 per waiting line, and nothing caps pending approvals (a submission may carry 500 lines), so the real bound is one waiting line per product, about 9,300 rows a read; rows a day for 100 submits with other devices paying: 44K (3 devices) or 88K (5) at 0 waiting lines, 88K or 176K at 200, 264K or 528K at 1,000, 1.87M or 3.74M at 8,306; SQL engine time on the laptop 20.3 ms for a page of 2,000 ids and 13.7 ms for a changes answer of 500 events, which on Cloudflare is D1 time, not Worker CPU. Two design changes first: (1) submit and approve events carry their own line ids and new waiting state, so devices need no waiting-lines read except on a cold snapshot; (2) measure the Worker-side CPU on its own for a 2,000-id page (row mapping, hash, JSON) and choose the page size from it (1,000 if 2,000 is over about 3 ms). Not done in the spike: W2, W10, W11, the merge and header parts of W13, the I9 native half, the budget pins and the full rows-a-day formula. Targets: snapshot at most 60K rows cold, page CPU under 5 ms, an empty-change call at most 4 rows, a 20-line submit at most 900, at most 0.6M rows a day. Switch `ic_marks` stays off. Owner questions 4 and 5 above.
   - **D. Smaller items.** The census SQL twin of the payment-kind rule drifts from the TypeScript on tabs, non-breaking spaces and non-ASCII capitals (ops only, read-only); the count-list screen in a one-branch shop makes a no-branch call and discards it (3,900 wasted rows per open in production, 1,207 after deploy 10): skip it when exactly one branch is active; explicit `no-store` on the shopper session check (`/api/portal/auth/me`); the importer's own batch-number subselect (the rest of the 200-lot import's reads); the unregistered-methods check scans all sales (about 16,126 rows) whenever an admin opens Settings: cache it or keep a methods-in-use table; narrow the stored-daily-totals kernel fingerprint to the plan-limit fields it reads; catalogue: the image-only facet cache keyed on versions it does not depend on, delete the old `products:search-index:v1` row on each till, a stock write elsewhere costs a full `?have=` wave; one shared refund-credit row check; two spellings of "active branch"; a D1 failure doubles KV puts; remove the copy and top-up paths after the old bucket is deleted; a lint that refuses a writing BEFORE trigger before the next trigger migration; CPU time and a cache-status label in the metrics; one index per facet column for categories, units and filters (about 1.25M rows a day, not measured); the product-search bypass path (2.04M a day).
   - **E. Deploy-kit lane (`lane/deploy-speed`).** Wire the legacy preflight test into the gate's test list (it runs only the Worker `test-*.cjs` and frontend `*.test.*` files today); the orphan-lot query into the light pack and the weekly check; the rollback safety check (storage-binding check and data-epoch rotation) before the old bucket is expired.
   - **F. Website session's list.** The small website fixes lane (`lane/web-small-fixes-d11` @ `508ba765d`, handed over; one plain line under Sign in when a shop has no contact entries, the Contact menu phone uses `contactHref`, and `contactHref` trims; it touches one conditional line in `CatalogAccountSection.tsx`, which the Telegram sign-in builders must know); when a new service worker waits, the public site should say so or update, because a returning shopper can get the old page once (whether the first-load behaviour is by design is open with the website session); the Worker's cart and wishlist mirror keeps the shop line (`cloudflare/src/routes/portal.ts`); the About block passes the shop e-mail untrimmed; an address with an apostrophe gets no link; on tab return the pop-up uses the summary from before the tab was hidden (a resolved alert can pop once for 10 s); a bell item with neither label nor text is recorded as shown and draws nothing; the audit items PW7, PW8, PW10, PW11 and AN6–AN11; a browser-level test of the Translate guard against a faithful stand-in for Google's script; a separate official-name field (column, form, import, search, Khmer; backend lane not started). Also: the public-site update when a new service worker waits; the signed-in loop counter (per-tab, a storage key and a policy row; a precondition of shopper Telegram sign-in); a notice when the page stays English because Google's translation request is blocked; the Khmer hedge-word scan in `publicLegalNoHedges` matches only one hedge word; the percent-encoded `tel` value and the 6-digit rule that counts "+".
   - **G. Shopper Telegram sign-in (G38), not in deploy 11.** The earlier ledger text that it was never built or not started is wrong. It was built on 6 Oct 2026 and parked in the archive refs (`refs/archive/2026-10-21/local/claude/g38-telegram-20261006`, tip `ced8593f8`; 29 commits, 55 files, about 7,900 lines; two sibling refs hold the staff Members tab and the backend), and never merged. Sign-up has been off on the live shop since 6 Oct and the shop has zero shopper accounts, so nobody can sign in to the public website today. The revival plan is ready: rebuild slice by slice on the deploy 10 code with the archive as donor (a merge conflicts in 22 files, and the 6 Oct code misses 12 owner rules made since). Migration numbers start at 0321 (0320 belongs to the lot-insert guard); the signed-in loop counter is a precondition. Six slices: S1 member schema and member code (M, about 900 lines) alone first; S2 member links and staff API (L, about 3,000) and S3 Telegram Worker route and migration (L, about 2,300) in parallel; S4 storefront button and waiting state (M, about 700) and S5 staff Members tab (L, about 3,500) in parallel; S6 privacy text and consent bump (S, about 150) any time. The password sign-up rewrite, link requests and the 180-day purge are deferred. Migrations are renumbered above 0320 and rewritten. The start step is stateless (a signed deep-link token; a challenge row is written only when a real Telegram user taps Start). The feature is on only with the secret AND an owner switch in settings (`customer_portal_telegram_signin_enabled`, default off); secrets `PORTAL_TELEGRAM_BOT_TOKEN` and `PORTAL_TELEGRAM_WEBHOOK_SECRET`, var `PORTAL_TELEGRAM_BOT_USERNAME`, Leang Worker only; BM Shop stays dark. Phone proof: only a contact card whose user id equals the sender id is accepted. Go-live about deploy 12, 12 to 16 agent rounds, 3 to 4 working days. Cost: about 2,000 to 2,400 writes a day at 100 sign-ins. Risks: the lane never had an independent review or a browser test (S3 needs a full security review). Waiting for the owner's go and T1 to T6 above; no builder starts before then.
   - **Parked, not queued:** `lane/ic-reads-r0` steps 3 onward, the Q1 stats-search commit `c747cff5b`, and the third bell round `0258a92b9` (reference only).
4. **Deploy 9 review follow-ups:** legacy closed tasks read "All counted" (open-task wording); the contract clause on the first-page refusal; a native for reopen plus a second close with other figures; the differential must confirm the ids-only path; a warm-up open in the layout test.
5. **Payments P1–P10** (design of 20 Nov, owner answers of 20 Nov): payment events and return refund corrections, then the Telegram "received" figure counts money received that day, sale-line paid/unpaid tags, return edits. Replaces Q001, Q021 and Q022 below.
6. **Read cuts after deploy 11:** catalogue option C (C3–C7, token table allowed by the owner); money option C (sales search index; stored daily totals phase B S0–S6, which wires the kernel: today the totals are seeded, not wired); identity index on `productIdentity.ts`; the owner switches `stock_bump_narrow` and `products_typed_order_js`.
7. **Weekly copy and backup:** finish `lane/ops-weekly-copy` (S5, S1, S2, S6, cost pins), then the restore drill and the switch-on, which need the owner's keys; the weekly-bell natives.
8. **Turso (Singapore):** T1 database layer, T2 fewer round trips, T3 Turso client; cutover night with writes frozen planned 19–20 Dec. Waits on the owner's account and tokens.
9. **Customer search:** the phone index also holds the 0-prefixed local form (migration after 0320), the guard fold, and the till list scrolls past 6 results.
10. **Security:** action history has no organisation fence (latent while each deployment has one organisation).
11. **Count-list safety:** the 503 "saved, refresh" branch in the IC middleware is unreachable (a strict bump with fault-injection tests, or delete it and its test claims).
12. **KHQR:** a new lane from main after deploy 10, shipped switched off until the owner adds the keys.
13. **R2 storage:** clear folder names; confirm the 14 Nov old-format backup set was evicted by retention.
14. **Ledger housekeeping:** record the owner's 27 Oct return answers ("option 1 ... No ... No ... Yes, count today") and the 20 Oct status rule ("not paid and completed only this two statuses, the rest are tags") in `docs/owner-decisions.md`; give each `docs/queue-details.md` heading its title so the backlog list below can move there.

### Backlog carried from 27 Oct

Not re-verified since 27 Oct. One line per item: `Q### [area] title — state — details`. **owner-decided** = the owner has ruled on what to build; **needs owner** = at least one part waits on an owner answer, action, data approval or device check; **ready** = workable without owner input (not a claim that it is done). Full text is in [docs/queue-details.md](docs/queue-details.md); done or superseded items move to the session log.

#### Sales & money
- Q001 [sales] Paid basket growth (CONSOL-F): added items on a paid sale; S4 is 6.0.982 — owner-decided (superseded by payments P1–P10, Next item 5) — [details](docs/queue-details.md#q001)
- Q002 [sales] POS: payment method on completing unpaid, receipt times, unit price, AR panel — needs owner — [details](docs/queue-details.md#q002)
- Q003 [sales] Sales timestamps, POS print queue, admin crash recovery, precision-review key — needs owner — [details](docs/queue-details.md#q003)
- Q004 [sales] Show-all paging, revenue allocation, pricing/sale-return kernels, tax on added line — needs owner — [details](docs/queue-details.md#q004)
- Q005 [sales] Verify S4R4/S4R5 legacy sale-detail items closed by the 10–11 Sep releases — ready — [details](docs/queue-details.md#q005)
- Q006 [sales] Loyalty redeem step, forward-only rates with a test and editor note — needs owner — [details](docs/queue-details.md#q006)
- Q007 [sales] Courier cost on receipts, delivery-fee authority, delivery reports — needs owner — [details](docs/queue-details.md#q007)
- Q008 [sales] Data forensics: riel-twin refunds, inflated lots, fake undo, header-only sales — needs owner — [details](docs/queue-details.md#q008)
- Q009 [sales] Data forensics: driver links, settlement repairs, identity census, N45–N54 — needs owner — [details](docs/queue-details.md#q009)
- Q010 [sales] BH-1 bug hunt fix lanes (27 Sep) — ready — [details](docs/queue-details.md#q010)
- Q011 [sales] Status-update actor (S4-11b), cancelled receipts in /report, 0115 window check — ready — [details](docs/queue-details.md#q011)
- Q012 [sales] money-surfaces-r2 leftovers: courier on /records, rounding on cards, $0.00 strip — ready — [details](docs/queue-details.md#q012)
- Q013 [sales] Report Center breadth, two-version reports, 5xx edge message — ready — [details](docs/queue-details.md#q013)
- Q014 [sales] Discount report port, export options, UTC export filenames — needs owner — [details](docs/queue-details.md#q014)
- Q015 [sales] Receipt paper sizes on a real printer, print/reprint scroll — needs owner — [details](docs/queue-details.md#q015)
- Q016 [sales] Statement exports, date semantics, Sep 3 sale-detail asks (KHR toggle) — needs owner — [details](docs/queue-details.md#q016)
- Q017 [sales] Receipt KHR defaults: owner toggles or approves a one-time normalisation — needs owner — [details](docs/queue-details.md#q017)
- Q018 [sales] 22 zero-subtotal legacy sales repair (staged, not run); delivery fields UI — needs owner — [details](docs/queue-details.md#q018)
- Q019 [sales] P581 leftovers incl. user-gated production forward fixes — needs owner — [details](docs/queue-details.md#q019)
- Q020 [sales] Revenue definition drift: compat.ts copies and Dashboard tiles — ready — [details](docs/queue-details.md#q020)
- Q021 [sales] Sale payments S5–S8 and the five flagged old short sales — owner-decided (superseded by payments P1–P10, Next item 5) — [details](docs/queue-details.md#q021)
- Q022 [sales] 6.0.982 P3 follow-ups: credit-only sale in linked rename; count tests — ready (superseded by payments P1–P10, Next item 5) — [details](docs/queue-details.md#q022)
- Q023 [sales] Normalise past sale statuses to Completed / Not Paid plus tags — owner-decided — [details](docs/queue-details.md#q023)
- Q024 [sales] Exchange replacement loyalty follows the switch; SELECT-only postflight audits — ready — [details](docs/queue-details.md#q024)
#### Stock & products
- Q025 [stock] Unknown cost and empty barcode in Conflicts; sweep every cost reader (6.0.988) — owner-decided — [details](docs/queue-details.md#q025)
- Q026 [stock] Import approve ~2,170 statements vs Paid 1,000 limit: verify before large imports — ready — [details](docs/queue-details.md#q026)
- Q027 [stock] 150-row CSV Add makes a 301-statement batch: fold into the import lane — ready — [details](docs/queue-details.md#q027)
- Q028 [stock] Multilot deploy-window revert and the 0250 runbook gaps — ready — [details](docs/queue-details.md#q028)
- Q029 [stock] Release-2 follow-ups: multilot revert lots, import-returns, ui-polish-r2 — ready — [details](docs/queue-details.md#q029)
- Q030 [stock] Return restock raises received_quantity; stock_revert audit order (N5) — ready — [details](docs/queue-details.md#q030)
- Q031 [stock] Worker default received date is the UTC day; triage 38 sites (N6) — ready — [details](docs/queue-details.md#q031)
- Q032 [stock] Product cluster undismiss; same-day supplier lots (BC-Q6); FIFO mirror (N8) — needs owner — [details](docs/queue-details.md#q032)
- Q033 [stock] Counted-stock family: HOLD, ships in slices (root chain only) — owner-decided — [details](docs/queue-details.md#q033)
- Q034 [stock] Stock reason codes, session retry handle, pin refetch, merge cost warning — ready — [details](docs/queue-details.md#q034)
- Q035 [stock] Undated lot word, batch number on TEXT, cost-forked twins, session defaults (BC-Q16) — needs owner — [details](docs/queue-details.md#q035)
- Q036 [stock] Stock stats scope (BC-Q20), labels manage (BC-Q19), no-supplier lots, batch view — needs owner — [details](docs/queue-details.md#q036)
- Q037 [stock] Bulk discount/expiry (BC-Q18), transfer example, two-branch writer, stock kernel — needs owner — [details](docs/queue-details.md#q037)
- Q038 [stock] G1 filter/preview — ready — [details](docs/queue-details.md#q038)
- Q039 [stock] Product detail movement filters, supplier search, date row — ready — [details](docs/queue-details.md#q039)
- Q040 [stock] Rename cascade preview, regroup on rename, auto-merge evidence, edit layout — needs owner — [details](docs/queue-details.md#q040)
- Q041 [stock] Mobile descriptions, duplicate click acceptance, excision leftovers, POS price tiers — ready — [details](docs/queue-details.md#q041)
- Q042 [stock] Edit-form section jumps (K7) — ready — [details](docs/queue-details.md#q042)
- Q043 [stock] Official names Excel, duplicate correction remainder — needs owner — [details](docs/queue-details.md#q043)
- Q044 [stock] Adjust sibling identity; Sep 1–3 legacy sales stay un-deducted (HOLD) — owner-decided — [details](docs/queue-details.md#q044)
- Q045 [stock] Two legacy invoices one line short; Program 3 defaults — needs owner — [details](docs/queue-details.md#q045)
- Q046 [stock] Verify catalog integrity items 2–5 and the batches set-sign bug — ready — [details](docs/queue-details.md#q046)
- Q047 [stock] Verify duplicates reopen and the 2x similar-cost guard — ready — [details](docs/queue-details.md#q047)
- Q048 [stock] Sep 4 measured merges; placeholder product delete; confirm 0112 ran — owner-decided — [details](docs/queue-details.md#q048)
- Q049 [stock] 2 Sep production apply leftovers: zeroed RECON lots, Delivery contact (data) — needs owner — [details](docs/queue-details.md#q049)
- Q050 [stock] Unverified corruption claims wait for a concrete record from the owner — needs owner — [details](docs/queue-details.md#q050)
- Q051 [stock] Main Inventory page (Inventory lanes shipped from 21 Oct: verify against live) — owner-decided — [details](docs/queue-details.md#q051)
- Q052 [stock] Resumable count sessions (verify against live) — owner-decided — [details](docs/queue-details.md#q052)
- Q053 [stock] Image-only upload received-date filters (verify against live) — owner-decided — [details](docs/queue-details.md#q053)
- Q054 [stock] Configurable Inventory permissions (verify against live) — owner-decided — [details](docs/queue-details.md#q054)
- Q055 [stock] Inventory acceptance: EN/KM, widths, keyboards, devices, Free/Paid, tests — owner-decided — [details](docs/queue-details.md#q055)
- Q056 [stock] Import retries, re-import adds stock, calculation choices, one entry point — ready — [details](docs/queue-details.md#q056)
- Q057 [stock] Inventory ADD import columns, wholesale through import, M6 historical ledgers — ready — [details](docs/queue-details.md#q057)
- Q058 [stock] Legacy barcode normaliser, CSV replace wizard, CSV cost tolerance — needs owner — [details](docs/queue-details.md#q058)
- Q059 [stock] Import review parity (BC-Q26), gallery choice, live import checks — needs owner — [details](docs/queue-details.md#q059)
- Q060 [stock] Sales/returns import search fold, adjust kernel, commission rule — needs owner — [details](docs/queue-details.md#q060)
- Q061 [stock] Untranslated XLSX/CSV mode tabs and import row codes — ready — [details](docs/queue-details.md#q061)
- Q062 [stock] Legacy barcode key bound; 0106 alias migration HOLD — ready — [details](docs/queue-details.md#q062)
- Q063 [stock] Parked migrations 0185–0191; consistent sibling reports — ready — [details](docs/queue-details.md#q063)
- Q064 [stock] 31 Aug day report import never recorded applied (commission BC-Q22) — needs owner — [details](docs/queue-details.md#q064)
- Q065 [stock] Import verdict drift 500; UTC-dated import lots — ready — [details](docs/queue-details.md#q065)
- Q066 [stock] 6.0.991 P3 follow-ups: scanner test, residual race, expiry seeks — ready — [details](docs/queue-details.md#q066)
#### Returns
- Q067 [returns] Findings C/D/E: imported qty capacity, Not Paid partial return, replacement as Cash — owner-decided — [details](docs/queue-details.md#q067)
- Q068 [returns] Findings F/G/M: paid sale growth, restore after reprice (6.0.989), id collision — owner-decided — [details](docs/queue-details.md#q068)
- Q069 [returns] Not Paid returns, atomic create/edit, replacement chooser, cancel policy — needs owner — [details](docs/queue-details.md#q069)
- Q070 [returns] Sale/return id equality, v0 N+1 reads, mixed CREATE budget, edit asymmetries — ready — [details](docs/queue-details.md#q070)
- Q071 [returns] Returns endpoint integration, row caps, Precision v1 rulings — needs owner — [details](docs/queue-details.md#q071)
- Q072 [returns] F-register F69–F73 and U16–U20 — ready — [details](docs/queue-details.md#q072)
- Q073 [returns] Exchange budget headroom: number-probe retries (6.0.994 E1) — ready — [details](docs/queue-details.md#q073)
#### Contacts
- Q074 [contacts] Blank gender, General customer membership, cleanup, duplicate-phone pairs — needs owner — [details](docs/queue-details.md#q074)
- Q075 [contacts] Membership prefix, compare/bulk review, identity index, Khmer for duplicates — needs owner — [details](docs/queue-details.md#q075)
- Q076 [contacts] Unknown phone (BC-Q14), supplier invoice residual, lot backfills (data) — needs owner — [details](docs/queue-details.md#q076)
#### Shift, receipts, Telegram
- Q077 [shift] Shift-cash leftovers: opened_at amend, sales between close and reopen, time edits — ready — [details](docs/queue-details.md#q077)
- Q078 [shift] Receipt TIN and licence fields (Khmer and English) — owner-decided — [details](docs/queue-details.md#q078)
- Q079 [shift] Per-cashier shift report — owner-decided — [details](docs/queue-details.md#q079)
- Q080 [shift] Telegram full phone only to a verified admin-only audience — owner-decided — [details](docs/queue-details.md#q080)
- Q081 [shift] Shift 20 count, Sep 4 shift close, expense note (data) — needs owner — [details](docs/queue-details.md#q081)
- Q082 [shift] Shift open/close cash semantics and field sizing (N43/N44) — ready — [details](docs/queue-details.md#q082)
- Q083 [shift] Fees K backlog: label replace, sale cancel fees, contact-merge repoint — ready — [details](docs/queue-details.md#q083)
- Q084 [shift] Review audit best-effort, device naming, action-history flip, K8b migration — ready — [details](docs/queue-details.md#q084)
- Q085 [shift] Khmer wording unification (stock-in session, audit labels, "sale") — ready — [details](docs/queue-details.md#q085)
- Q086 [shift] Telegram topic ids write, live shift close, status actor, astral fixture, queue errors — needs owner — [details](docs/queue-details.md#q086)
- Q087 [shift] /settopic broadcast, Telegram settings permission (BP-10), old status actor — needs owner — [details](docs/queue-details.md#q087)
- Q088 [shift] /report date input must accept day-first — owner-decided — [details](docs/queue-details.md#q088)
#### Permissions
- Q089 [perms] Admin one-time reset code — owner-decided — [details](docs/queue-details.md#q089)
- Q090 [perms] Neutral forced password-change copy — owner-decided — [details](docs/queue-details.md#q090)
- Q091 [perms] Before/after record for every action and a record viewer — owner-decided — [details](docs/queue-details.md#q091)
- Q092 [perms] review-r3 F1/F2/F4/F6 (F3 and F5 are in 6.0.985) — ready — [details](docs/queue-details.md#q092)
- Q093 [perms] Merged-alert false positive, alert rate limit, create-fold needs merge permission — owner-decided — [details](docs/queue-details.md#q093)
- Q094 [perms] Retention drift-guard hardening — ready — [details](docs/queue-details.md#q094)
- Q095 [perms] Stock Set undo/redo audit row; retention owner questions — needs owner — [details](docs/queue-details.md#q095)
- Q096 [perms] sale_refused vocabulary and Khmer label, Server page text, rate limit — ready — [details](docs/queue-details.md#q096)
- Q097 [perms] Courier cost write-side gate — ready — [details](docs/queue-details.md#q097)
- Q098 [perms] actorReadScope org field shape (NOTE C) — ready — [details](docs/queue-details.md#q098)
- Q099 [perms] Non-aborting product/import/avatar uploads — ready — [details](docs/queue-details.md#q099)
- Q100 [perms] Account isolation 2: server switch resets the account; pending keys carry the server — ready — [details](docs/queue-details.md#q100)
- Q101 [perms] Fee/Branch draft keys recomputed per render — ready — [details](docs/queue-details.md#q101)
- Q102 [perms] Profile page, server-side drafts, persistent callbacks outside the HTTP fence — needs owner — [details](docs/queue-details.md#q102)
- Q103 [perms] Permission refresh coalescing, OTP live check (mail domain owner-confirmed) — ready — [details](docs/queue-details.md#q103)
- Q104 [perms] Customer self-service password reset (Telegram share + Resend email) — owner-decided — [details](docs/queue-details.md#q104)
- Q105 [perms] Post-upload permission recheck; drain then remove offline code — owner-decided — [details](docs/queue-details.md#q105)
- Q106 [perms] Optional Settings entry for wiring images — ready — [details](docs/queue-details.md#q106)
- Q107 [perms] Frontend cache freshness fixes not integrated (archive-only SHAs) — ready — [details](docs/queue-details.md#q107)
- Q108 [perms] Review-queue slice A approve-performs-merge (6.0.985 in RC2b) — ready — [details](docs/queue-details.md#q108)
- Q109 [perms] Permission catalog copy and the open owner calls Q1–Q12 — needs owner — [details](docs/queue-details.md#q109)
- Q110 [perms] R2 security conditions F3–F5 (unlockPricing mirror, role editor, picker photo) — ready — [details](docs/queue-details.md#q110)
- Q111 [perms] Create-fold barcode spelling (BC-Q8); English review refusal codes — needs owner — [details](docs/queue-details.md#q111)
- Q112 [perms] Branch-scoped visibility, cashier visibility, undo broadcasts, review preview — needs owner — [details](docs/queue-details.md#q112)
- Q113 [perms] Audit per record, audit filter cap, server undo/redo appliers — ready — [details](docs/queue-details.md#q113)
- Q114 [perms] Per-action editor (BC-Q12), custom permissions, security settings key, repair gate — needs owner — [details](docs/queue-details.md#q114)
- Q115 [perms] Library fallback, import contradiction, review source sections, import step 2 — ready — [details](docs/queue-details.md#q115)
- Q116 [perms] Records cascades, permission deep-walk, organisation concept removal — needs owner — [details](docs/queue-details.md#q116)
- Q117 [perms] Approved discount rounding (H3); false "account changed" lock (H7) — ready — [details](docs/queue-details.md#q117)
- Q118 [perms] Dead SQL tails in grouped totals and sales ranking (H6) — ready — [details](docs/queue-details.md#q118)
#### Public site
- Q119 [public] Returns policy page (7 days, unopened, receipt) — owner-decided — [details](docs/queue-details.md#q119)
- Q120 [public] Storefront minimum age 16 — owner-decided — [details](docs/queue-details.md#q120)
- Q121 [public] Public zoom only, retailer line, EN/KM overhaul, admin landing design — owner-decided — [details](docs/queue-details.md#q121)
- Q122 [public] Stale policy text, assistant first, front-page ranks (BC-Q23b), forgot password — needs owner — [details](docs/queue-details.md#q122)
- Q123 [public] Public rows per page, editor preview promotions/page size, portal shop name — needs owner — [details](docs/queue-details.md#q123)
- Q124 [public] Portal details, preferences scope (BC-Q23a), sticky page size, guest accounts — needs owner — [details](docs/queue-details.md#q124)
- Q125 [public] Shopper scanner, old-domain DNS, stories and promotions editor (deferred) — needs owner — [details](docs/queue-details.md#q125)
- Q126 [public] Website Editor sign-up toggle — owner-decided — [details](docs/queue-details.md#q126)
#### Platform & ops
- Q127 [ops] Full task ledger reconciliation (CONSOL-RECONCILE; register re-verified 26 Oct) — ready — [details](docs/queue-details.md#q127)
- Q128 [ops] Executor authority and import recovery (CONSOL-J) — ready — [details](docs/queue-details.md#q128)
- Q129 [ops] SheetJS 0.20.3: rework the reader, re-run parity — owner-decided — [details](docs/queue-details.md#q129)
- Q130 [ops] LICENSE file: All rights reserved — Leang Cosmetics — owner-decided — [details](docs/queue-details.md#q130)
- Q131 [ops] Offline queue removal slices S0, S5, S6 — owner-decided — [details](docs/queue-details.md#q131)
- Q132 [ops] Free-plan paths over 50 statements; E-* efficiency lanes — ready — [details](docs/queue-details.md#q132)
- Q133 [ops] Comments sweep and small shared helpers — ready — [details](docs/queue-details.md#q133)
- Q134 [ops] fees-k leftovers and storefront leftovers — ready — [details](docs/queue-details.md#q134)
- Q135 [ops] K8b migration number — ready — [details](docs/queue-details.md#q135)
- Q136 [ops] Privacy purge of history; repository private later — owner-decided (private copy `business-os-private` created 20 Nov; the history purge is still open) — [details](docs/queue-details.md#q136)
- Q137 [ops] DU-C daily-use UI and remaining sole-branch chip sites — owner-decided — [details](docs/queue-details.md#q137)
- Q138 [ops] Physical iOS/Android photo, keyboard and installed-PWA acceptance — needs owner — [details](docs/queue-details.md#q138)
- Q139 [ops] Owner-UI umbrella, responsive pass, live verification after deploy — ready — [details](docs/queue-details.md#q139)
- Q140 [ops] Universal minimize, Save at page end, Discard/Back contract (QuickAdd guard done) — ready — [details](docs/queue-details.md#q140)
- Q141 [ops] Khmer line height, scan button, stats sweep, palette, toolbar chip row — needs owner — [details](docs/queue-details.md#q141)
- Q142 [ops] Currency contrast, receipt settings, spacing, selection columns — needs owner — [details](docs/queue-details.md#q142)
- Q143 [ops] Touch targets (BC-Q24), pager and theme visual checks — needs owner — [details](docs/queue-details.md#q143)
- Q144 [ops] Viewer locale survivors, backup path input, short ids (BC-Q15), i18n keys — needs owner — [details](docs/queue-details.md#q144)
- Q145 [ops] Native dialog sweep, unmount timers (contacts hiding #128 done in 6.0.987) — ready — [details](docs/queue-details.md#q145)
- Q146 [ops] Stat fold persistence, unnamed defaults, U1 backlog — needs owner — [details](docs/queue-details.md#q146)
- Q147 [ops] Service-worker residuals, storefront console 404 — ready — [details](docs/queue-details.md#q147)
- Q148 [ops] Device smokes (upgrade, End Shift, print, iOS lag); Khmer duplicate key check — needs owner — [details](docs/queue-details.md#q148)
- Q149 [ops] Khmer workbook HOLD, Playwright expected reds, compact public polish — ready — [details](docs/queue-details.md#q149)
- Q150 [ops] Sep 7 owner adds, browser API warning, tell staff about day-first typing — needs owner — [details](docs/queue-details.md#q150)
- Q151 [ops] Dead i18n keys list, retained UI requests, Sales/Returns scan live check — ready — [details](docs/queue-details.md#q151)
- Q152 [ops] Parity sweep across surfaces (Track F) — ready — [details](docs/queue-details.md#q152)
- Q153 [ops] Infra live checks (wrangler tail, real device, two-tab race): owner or ops run — needs owner — [details](docs/queue-details.md#q153)
- Q154 [ops] Aug 25–27 request batches: verify closure — ready — [details](docs/queue-details.md#q154)
- Q155 [ops] Mobile card description, reports hub visual, amendment dates day-first — ready — [details](docs/queue-details.md#q155)
- Q156 [ops] Layering: InfoHint under Modal, buried modals, inline overlays — ready — [details](docs/queue-details.md#q156)
- Q157 [ops] UTC-midnight date sites and locale digit grouping — ready — [details](docs/queue-details.md#q157)
- Q158 [ops] Unguarded fetch-then-setState, timers, native dialogs, POS settings reload — ready — [details](docs/queue-details.md#q158)
- Q159 [ops] Storefront native confirm; import review parity; failed job "Queued 0%" — ready — [details](docs/queue-details.md#q159)
- Q160 [ops] Efficiency W1–W3: product PUT reads, v0 return N+1, Telegram snapshot rereads — ready — [details](docs/queue-details.md#q160)
- Q161 [ops] Efficiency W4–W5 and A1–A5 cleanups — ready — [details](docs/queue-details.md#q161)
- Q162 [ops] C3v2 A0 metrics, A1 hygiene, A2 retention — owner-decided — [details](docs/queue-details.md#q162)
- Q163 [ops] C3v2 A3–A7: catalog scan, dashboard cache, search, thumbnails, R2 lifecycle — ready — [details](docs/queue-details.md#q163)
- Q164 [ops] C3v2 read models, offline snapshot loop, polling, backups bucket decision — needs owner (backups bucket: see Q184) — [details](docs/queue-details.md#q164)
- Q165 [ops] Sale-create round trips, production counts, analytics token, location check — needs owner — [details](docs/queue-details.md#q165)
- Q166 [ops] Duplicate receipt numbers possible without UNIQUE — ready — [details](docs/queue-details.md#q166)
- Q167 [ops] Release-3 efficiency lanes E-TG, E-RET, E-ECHO, E-SNAP, E-PUT, E-STOCKIN, E-CLEAN — ready — [details](docs/queue-details.md#q167)
- Q168 [ops] SW fallback limits, Free CPU measurement, non-sargable and unpaged reads — ready — [details](docs/queue-details.md#q168)
- Q169 [ops] Movement search diacritics, Paid cpu_ms, live R2 staging, Sentry — ready — [details](docs/queue-details.md#q169)
- Q170 [ops] K7 performance, media umbrella, storage baseline, Sentry events — ready — [details](docs/queue-details.md#q170)
- Q171 [ops] Sentry decision, deferred bloat GC, Free budgets near 50 — needs owner — [details](docs/queue-details.md#q171)
- Q172 [ops] Free capacity and readiness; Free measurement rulings — needs owner — [details](docs/queue-details.md#q172)
- Q173 [ops] Sync coalescing (U-SYNC) and C3v4 new items — ready — [details](docs/queue-details.md#q173)
- Q174 [ops] P4 wave 2 round trips; stop pre-downloading routes (CP3B1-F3) — ready — [details](docs/queue-details.md#q174)
- Q175 [ops] D1 bloat and non-sargable date sites — ready — [details](docs/queue-details.md#q175)
- Q176 [ops] audit_logs indexes, unpaged reads and N+1 — ready — [details](docs/queue-details.md#q176)
- Q177 [ops] Frontend chunk policy candidate (archive-only) — ready — [details](docs/queue-details.md#q177)
- Q178 [ops] Security audit and licence audit follow-ups (THIRD_PARTY_NOTICES etc.) — owner-decided — [details](docs/queue-details.md#q178)
- Q179 [ops] Compliance gap review remediation — ready — [details](docs/queue-details.md#q179)
- Q180 [ops] Public-repo customer data: scrub the session log, purge history later, private copy — owner-decided (private copy created 20 Nov; scrub and purge still open) — [details](docs/queue-details.md#q180)
- Q181 [ops] 5xx message redaction, admin Vary header, image validation parity — ready — [details](docs/queue-details.md#q181)
- Q182 [ops] Image cap race, abuse bindings (BC-Q25), AI quota, CSP rollout, metrics — needs owner — [details](docs/queue-details.md#q182)
- Q183 [ops] Origin admission; owner security checklist (admin user, 2FA, old zone) — needs owner — [details](docs/queue-details.md#q183)
- Q184 [ops] Cloudinary secret, malformed secret name, build-state evidence, old R2 bucket — needs owner (old R2 bucket: owner approved the delete 20 Nov, `lane/ops-r2-retire`) — [details](docs/queue-details.md#q184)
- Q185 [ops] SEC-SALES donor (cashier LIKE filter, timestamp bound) — ready — [details](docs/queue-details.md#q185)
- Q186 [ops] Dead portal schema cleanup (portal findings already done) — ready — [details](docs/queue-details.md#q186)
- Q187 [ops] Branch cleanup: revalidate before any further deletion — ready — [details](docs/queue-details.md#q187)
- Q188 [ops] PR9, P-public merge, unmerged candidates, parked lanes, private main repo — needs owner — [details](docs/queue-details.md#q188)
- Q189 [ops] rc/* lines and 24 Sep branch deletions — needs owner — [details](docs/queue-details.md#q189)
- Q190 [ops] Website posts API branch needs its frontend (HOLD) — ready — [details](docs/queue-details.md#q190)
- Q191 [ops] CP-3d held lanes: re-check each against the cleanup manifest — needs owner — [details](docs/queue-details.md#q191)
- Q192 [ops] Documentation debt, hygiene, zombie routes, debloat lists, per-lane checklist — ready — [details](docs/queue-details.md#q192)
- Q193 [ops] Zombie/orphan cleanup lane (list for the owner, never delete on sight) — ready — [details](docs/queue-details.md#q193)
- Q194 [ops] Orphaned language keys; session-log backfill; stale test — ready — [details](docs/queue-details.md#q194)
- Q195 [ops] Dataset lifecycle (N7): unbounded listObjects, reset text, growing tables — ready — [details](docs/queue-details.md#q195)
- Q196 [ops] Restore UI and dry run (replace with the backup); Drive owner-managed — owner-decided — [details](docs/queue-details.md#q196)
- Q197 [ops] Drive asset mirror, R2 finalized sets, live reset/restore checks, migration recovery — ready — [details](docs/queue-details.md#q197)
- Q198 [ops] Video pipeline, image variants, A2 live checklist — ready — [details](docs/queue-details.md#q198)
- Q199 [ops] POS live receipt check; month-first stored lots rewrite (data job) — ready — [details](docs/queue-details.md#q199)
- Q200 [ops] Dataset lifecycle legacy; never apply 0188 remotely — ready — [details](docs/queue-details.md#q200)
- Q201 [ops] Restore TOCTOU, restore confirm and Free capacity — ready — [details](docs/queue-details.md#q201)
- Q202 [ops] A2 live verification and A3 Google Drive (owner) — needs owner — [details](docs/queue-details.md#q202)
- Q203 [ops] Owner statements of 8 Sep; image-rights and market facts register — needs owner — [details](docs/queue-details.md#q203)
- Q204 [ops] Owner-only actions (DNS, secrets, Sentry, portal fields, token scope, zone) — needs owner — [details](docs/queue-details.md#q204)
- Q205 [ops] 5–6 Oct rulings not in code: changed-fields saves, returns link a sale, Not Paid return — owner-decided — [details](docs/queue-details.md#q205)
- Q206 [ops] 5–6 Oct rulings: day-first import dates, crossing alerts (6.0.991), phone sign-ups off — owner-decided — [details](docs/queue-details.md#q206)
- Q207 [ops] 5–6 Oct rulings: sale corner tag, shop closing time, Main - Sub import, stock-in edit — owner-decided — [details](docs/queue-details.md#q207)
- Q208 [ops] Cheap safe list (both batches) — ready — [details](docs/queue-details.md#q208)
- Q209 [ops] G40–G64 triage groups and the obligation index (re-check, stale) — ready — [details](docs/queue-details.md#q209)
- Q210 [ops] Run the 6.0.995 returns.created_at census via ops — ready — [details](docs/queue-details.md#q210)
- Q211 [ops] Multi-client template renders the 6.0.984 crons — ready — [details](docs/queue-details.md#q211)
- Q212 [ops] test-branch-review-state-pure hangs at check 9 (pre-existing) — ready — [details](docs/queue-details.md#q212)
