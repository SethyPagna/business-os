# Migrations for more than one client

Decided 22 Oct 2026: one clean codebase deploys uniformly to every client. The first client (Leang) is on
its own Cloudflare account; every later client is on a separate one. A fix to one client's data never goes
through the shared code; it runs per account.

The shared chain (`cloudflare/migrations`, 215 files through 0269) was written for the first client.
Replayed on an empty database it leaves that client's loyalty shutdown behind, and on a populated database
of another client several files rewrite data on first apply. Until 22 Oct 2026 it also left that client's
organization name (0030) and 4,240 of its expense rows (0064), and stopped at 0098 on D1 (see the last section). This page is the rule that stops that growing, and the way a new client avoids it.

## The three classes

Every file is classified in `cloudflare/migrations-manifest.json` with its sha256 and a one-line reason.

| Class | Meaning | Files 0001-0269 |
|---|---|---|
| `SCHEMA` | DDL only: tables, indexes, triggers, views, FTS, guard selects. No INSERT, UPDATE, DELETE, REPLACE. | 137 |
| `GENERIC-DATA` | Writes rows by a rule that is correct on any database: derived-column backfills, table rebuilds that copy rows, schema-invariant reconciliations, defaults inserted only if absent. | 57 |
| `CLIENT-SPECIFIC-DATA` | Carries one client's rows, ids or names, or rewrites a populated database by a decision only that client made. Legacy only. | 21 |

`SCHEMA` means no row is written, and the test checks it both ways: a file that writes rows cannot be
`SCHEMA`, and a file that writes none cannot be `GENERIC-DATA`. The 21 client-specific files are
pinned by number in the test; reclassifying one is an edit to that list.

## Shared migrations from 0270 on

They are `SCHEMA` or `GENERIC-DATA`. `CLIENT-SPECIFIC-DATA` is refused from 0270 unless the entry carries a
`clientPolicy` line naming the owner ruling the file forces on every database. Only 0310 does (below).

To add a migration, add the file and its manifest entry in the same commit. The test prints the exact
entry to paste (name, sha256, class, reason) when one is missing. Once merged, the bytes are frozen:
the sha256 makes editing or deleting an applied migration a red test. Changing an applied file changes
nothing on a database that already applied it (and 0243 and 0258 are also pinned by the deploy kit); add a
new migration instead. The one owner-approved exception is described in the last section.

`cloudflare/scripts/test-migration-client-neutral-pure.cjs` runs the lint on every file numbered 270
or later:

| Rule | Refuses |
|---|---|
| `literal-id` | An integer literal of 1000 or more in a WHERE, ON, HAVING, WHEN, an IN list, a BETWEEN or a VALUES list of a data statement. |
| `pinned-id` | An id column (`id`, `*_id`) compared with `=` or `IN` to a literal id of any size, however it is written: `42 = id`, `id = 0x2A`, `id = '42'`, `CASE id WHEN 41 ...`. 0164 and 0183 pin ids below 1000. |
| `literal-rows` | An INSERT whose rows are literals (VALUES, or a FROM-less SELECT), or another write that carries two or more literal rows, also inside a CTE or a UNION ALL. Stricter than "multi-row": 0030 seeds one row, an organization. Also counted as rows: a `json_each` / `json_tree` over a literal JSON text, the literal rows of all statements that fill one table the file created (a staged table copied into a real one; a guard row computed from the database does not count), and VALUES or FROM-less rows in a trigger body (rows built from `NEW` / `OLD` do not count), in a `SCHEMA` file too. `system_flags` may take several constants in one insert-if-absent statement. |
| `identity-literal` | A name, phone, e-mail, barcode, SKU or label column (`name`, `*_name`, `phone`, `email`, `barcode`, `sku`, `label`, `nickname`) compared with, or set to, a string literal in a data write or a trigger body: a row picked or written by its name. Catalog lookups (`sqlite_master`, `pragma_*`) and tables the file created are not checked. |
| `settings-value` | A write to `settings` that carries a string value: a client's own configuration. A default every client must have is exempted line by line with its reason. `system_flags` (internal fences) is not covered. |
| `unconditional-write` | UPDATE or DELETE with no WHERE (or `WHERE 1`), `REPLACE INTO`, `INSERT OR REPLACE`, `ON CONFLICT DO UPDATE` with no WHERE. A backfill needs a real predicate such as `WHERE col IS NULL`. |
| `check-literal-id` | A CHECK in CREATE TABLE or ALTER that names a literal id (`col = 16951`, `col IN (...)`). Bounds such as `<= 65536` are fine. |
| `denylist` | Any literal from the client deny-list anywhere in the file, comments included. |
| `class-understated` | A file declared `SCHEMA` that writes rows. |

Strings, comments and quoted identifiers are skipped, so an id inside a comment or a string is not a
finding. Triggers, views and indexes are schema: only `pinned-id` is checked in them (a guard that names one row is
pinned data), because their bodies legitimately carry large numeric bounds.

**What the lint cannot see.** A policy rewrite with an honest-looking WHERE passes every rule:
0110, 0111, 0117 and 0178 all do, and the test pins them as the four the lint is blind to
(the identity-literal rule now sees 0072, 0099 and 0166). The class gate and the review of each reason line are the other half. A `GENERIC-DATA`
reason has to say why the statement is correct on a database that is not the client the file was written for.

**Exemptions.** A file numbered 270 or later may list `exemptions: [{ "rule": "...", "lines": [n, ...], "reason": "..." }]`
in its manifest entry, for example the singleton settings row whose id is 1 on every client. It covers the
named rule on the named lines only: the same rule on another line, or another rule on that line, still fails,
and an exemption with no `lines`, or for a line that carries no such finding, fails the test. The reason
must be at least 20 characters and `denylist` and `class-understated` cannot be exempted. Five files written before the lint existed carry one, each with its reason in the manifest: 0308 line 85, 0310 lines 38 and 75, 0323 line 20 (a `system_flags` bookkeeping upsert), 0313 lines 97 to 112 (guard ceilings, not ids) and 0317 lines 28, 34 and 41 (the singleton token row, id 1). The test pins those files and lines.

**0310 forces a role policy.** `0310_dashboard_for_staff_roles.sql` is classed `CLIENT-SPECIFIC-DATA`
(with `clientPolicy`) because it is not a default: on every manager and employee role it sets
`dashboard` to true (even where the client stored false) and sets an employee's `dashboard_export` to false
(overwriting an explicit true). Only `sales:view_courier_cost` and a manager's `dashboard_export` are written
where absent. It reflects the first client's owner ruling of Nov 2026. A new client gets no effect from it:
a database provisioned from the baseline reaches 0310 with no roles, so it changes nothing, and the runtime then seeds the same
values from `lib/roleDefaults.ts` as that client's own starting point. An already populated second client that
has not applied 0310 yet has its staff Dashboard settings forced at its next migrate, so confirm with that
client's owner before its next deploy.

**0313 aborts a large database.** `0313_cost_4dp_repair.sql` stops with an error, and so stops the deploy, when more
than 500 products or more than 5000 lots or cost entries need rounding to 4 decimals. It is a no-op on a clean or
empty database. A new client provisioned from the baseline reaches 0313 with empty `products`, `product_batches` and
`product_cost_entries`, so it passes; `provision-database.mjs` refuses any database that is not empty and
prints the check. An existing populated client above the ceilings must first round its costs in smaller
batches by its own per-account repair (outside this repository, with the same pre and post counts) and then
apply the migration. The file is applied and frozen, so the ceilings cannot be raised here.

**Deny-list.** Names of other clients must never be committed. The lint reads them at run time from
`BOS_CLIENT_DENYLIST` (comma or newline separated) or from `cloudflare/scripts/.client-denylist.local`
(gitignored; one term per line, `#` comments, or point `BOS_CLIENT_DENYLIST_FILE` elsewhere). In CI the
list is empty unless the gate supplies it. Run it locally before proposing a migration.

## Client repairs live outside the shared repo

A one-time repair for one client (merge these suppliers, mark those invoices paid, renumber memberships)
is not a migration. It lives with that client, outside this repository, and runs against that client's
account through the approved ops route, with pre and post assertions and a recorded recovery bookmark.
It is never recorded in `d1_migrations`. Settings that differ per client (loyalty, membership prefix,
branch names, business name) come from the client's configuration, not from a migration.

## Provisioning a new client

The chain is not used for a new client's database. The chain can build one from empty (that is the
disaster-recovery path, `cloudflare/scripts/test-fresh-d1-chain-native.cjs`), but its 21 client-specific
files would still leave the first client's loyalty shutdown behind. A new database gets the schema baseline and
a ledger stamp, and then only the migrations numbered 0270 and later run on it.

1. Create the empty D1 database in the client's own Cloudflare account.
2. Rehearse once on a throwaway D1 database in that account (create, provision, verify, delete). The
   baseline is proven on local SQLite and against the installed wrangler's local runner, not yet on D1.
3. Apply `cloudflare/baseline/schema-0269.sql`: 159 tables (the nine FTS5 virtual tables create their own
   shadow tables), 208 indexes and 220 triggers, then the three seed rows below. It contains no business row.
4. Stamp `d1_migrations` with the 215 file names 0001 to 0269, in file order, and store the read switches row
   (both are in the one stamp file, see below).
5. Verify the `sqlite_master` fingerprint equals the baseline's, the ledger count is 215, and every
   business table is empty.
6. `wrangler d1 migrations apply` now sees 0270 and later as the only pending files: the 43 files 0270 to 0337 (29 SCHEMA, 13 GENERIC-DATA, and 0310 which forces a role policy but changes nothing on an empty `roles` table; all pass the lint) and anything newer. They write the generic rows listed in `test-migration-fresh-chain-rows-pure.cjs` (six `system_flags` keys and the count-population stamp).

Locally, one command does 3 to 5 and refuses anything but an empty database:

```
node ops/scripts/client/provision-database.mjs --local <file.sqlite>
```

For a real D1 database the same script prints the plan and runs nothing:

```
node ops/scripts/client/provision-database.mjs --remote --database <name> --config <wrangler.toml>
node ops/scripts/client/provision-database.mjs --emit-stamp-sql          # the stamp as SQL
node ops/scripts/client/provision-database.mjs --verify-schema-json <f>  # compares a saved read-only export
node ops/scripts/client/provision-database.mjs --verify-flags-json <f>   # compares the saved system_flags rows
node ops/scripts/client/provision-database.mjs --emit-switches-sql       # the read switches row alone
```

**What the stamp file refuses.** Its first statement fails in a database that holds a branch, an account or a
product, so the file writes nothing into a shop in use. The error reads `UNIQUE constraint failed: system_flags.key`:
the database is not new, stop.

**The flags check.** Before the first account or branch exists, and before the later migrations, save
`SELECT key, value FROM system_flags` and run `--verify-flags-json`. It says MATCH only for exactly the three seed
rows and the read switches of a new shop (the time they were set is not compared). A missing, different or extra key
is a MISMATCH, and a failed or empty read says so.

**Repairing a missing row.** Only when the one difference is `read_switches is missing` (the upload lost the file's
last line): send the output of `--emit-switches-sql` as a file, then run the check again. It refuses a filled shop
like the stamp file and never overwrites a row. For any other difference, do not use the database.

`--config` must name the client's own wrangler file: without it wrangler uses the folder's config, which points at a different account and database.
A relative path is read from the `cloudflare/` directory, where the D1 commands run. In the stamp and schema steps,
write `<tmp>` as an absolute path.
Run every line that uses `>` in Git Bash or PowerShell 7: Windows PowerShell 5.1 writes such a file as UTF-16, which the next command cannot read.

The script prints no command, and exits 1, when:

| It refuses | Why |
|---|---|
| A `--database` that is not 1 to 63 of `A-Z a-z 0-9 _ -`, or starts with `-` | The commands are pasted into a shell. |
| A `--config` that is empty, starts with `-`, or holds anything but letters, digits and `. _ - / \ :` | The same. A space or `~` is refused too. |
| `--database=x`, `--config=x`, or either one given twice | One clear value each. |
| `--through` or `--baseline` with `--remote` | The plan is for the shipped baseline only; the printed stamp command takes neither. |
| A `--config` that does not end in lower-case `.toml` | wrangler reads any other file as empty. |
| A config file that does not exist or cannot be read | It cannot be checked. |
| Any `wrangler*.toml` in `cloudflare/` or `cloudflare/console/` | These are the repository's own files. Give a client's file another name or folder. |
| A `--database` that is a database name in the repository's own wrangler files | A new client has its own database. |
| A config with no `account_id` above its first `[` table header | Without it the credentials choose the account. |
| An `account_id` anywhere in the config that is not 32 hex characters in plain quotes | It may not be read as wrangler reads it. |
| An `account_id` that any of the repository's own wrangler files holds | A new client never lives in that account. |
| A `database_id` or `database_name` that is not one plain quoted value on its own line | The same. An inline table is refused too. |
| Triple quotes, or a `\u` or `\x` escape, outside comments | The same. |
| A `database_id` or `database_name` that the repository's own wrangler files hold | A new client has its own database. |
| A config that does not list the `--database` name as a `database_name` | The name and the file must belong together. |
| Any quoted value holding an email address or email domain of the repository's own wrangler files | One client's identity never appears in another's set-up. Public mail providers do not count as a domain. |
| Any quoted value holding a host of their URLs, routes, mail domain or error-tracking address | The same. Another path on the host counts; shared platforms such as `accounts.google.com` or another `workers.dev` name do not. |
| Any quoted value holding a name under one of those hosts | A subdomain is the same identity. A `workers.dev` name is compared whole, and the parent of their subdomain is not refused. |
| A value of theirs under a key naming the organisation or shop (`ORGANIZATION`, `ORGANISATION`, `SHOP_NAME`, `MEMBERSHIP_PREFIX` in the key) | A new client has its own name and address word. Worker and binding names are not compared. |
| Any quoted value holding a Google client id of theirs, unless it is their Drive client id under `GOOGLE_DRIVE_CLIENT_ID` | The same. The plan shows a notice for the shared Drive client. |

A new client must set `BUSINESS_OS_ADMIN_URL` and `BUSINESS_OS_PUBLIC_URL` to its own addresses: the Worker needs both. It also sets its own organisation name and address word, sender address, sign-in client and error tracking, or leaves those keys out. A commented-out line is not checked.
The Drive client (`GOOGLE_DRIVE_CLIENT_ID`) may be shared by the owner's decision, because each shop connects its own Drive.

Put the client's own `account_id` at the top of its file.
Backslashes in the path are printed as forward slashes.

wrangler looks for the migrations folder beside the config file, so a client config kept outside `cloudflare/`
needs `migrations_dir` pointing back to `cloudflare/migrations`.

Every step it prints is marked READ or WRITE. A WRITE is a production change and needs the owner's explicit
approval in that account. The baseline goes in with `wrangler d1 execute --remote --file`, which uploads the
whole file and lets D1 parse it. Do not apply it with `wrangler d1 execute --local --file`: the local
splitter in wrangler 4.116.0 turns the 590 statements into 353 pieces and strips the comments from 13 objects,
so the stored schema text no longer equals the chain's (the fingerprint check then fails). Locally use the
script above.

**The read switches.** The set-up also stores the `system_flags` row `read_switches`, with a state for every
switch the Worker knows (`NEW_SHOP_SWITCHES` in `cloudflare/scripts/harness/client_baseline.cjs`). A switch that
is absent is off, so without the row a new shop would start on every older read path. It is written in the same
file as the stamp (`--emit-stamp-sql`), and by the `--local` run in the same transaction as the baseline. Flip it
afterwards like on any shop.

**The only seeded rows** besides that one are three `system_flags` constants. They are what 0243 and 0250 install on any empty
database, and the stock triggers refuse every stock write without the first:

| Key | Value | Why |
|---|---|---|
| `stock_schema_epoch` | `legacy-separate-pool-v1` | the triggers compare it with the transaction permit; absent, `stock_transaction_required` |
| `stock_schema_receipt_boundary` | `0` | MAX(stock_mutation_receipts.id) on an empty database |
| `multilot_revert_watermark` | `0` | MAX(inventory_movements.id) on an empty database |

**Not seeded, and why.** The organization (0030) is not needed: the runtime creates the configured organization,
group and branch itself. `user_aliases` (0103) bind the first client's staff names. The
loyalty switch (0179, 0251) is its shutdown: with no `loyalty_points_enabled` setting the triggers and
`loyaltyPointsEnabled()` already read "off", so a new client starts with loyalty off without any row. Whether that
is the right default for a new client is the owner's call. The two shift defaults (0118) equal the code defaults
and need no row. The built-in roles and their permissions (0024, 0172, 0259 only add keys to roles that already
exist) are created by the runtime from `DEFAULT_ROLE_PERMISSIONS`, and 0032 backfills lots for products that do
not exist yet, so none of the five leaves anything for a baseline to carry.

**Residue the baseline keeps on purpose.** The baseline is the schema the chain produces, so a fingerprint
comparison with the first client's database holds. That schema carries two things of the first client's that hold
no data: one trigger (`trg_legacy_inventory_effect_apply`) writes the literal user name `Old system`, and two tables
(`sale_incident_recovery_members`, `sale_not_paid_stock_recovery_members`) have CHECKs naming pinned sale ids.
They are dead on any other client. The test pins this list so it cannot grow unnoticed.

## Why the first client's existing history needs no change

The ledger tracks file names, not content. Its database already holds 0001 to 0269 in `d1_migrations`;
nothing there is re-run or renamed.

Three applied files were edited on 22 Oct 2026, owner-approved, so the chain builds a new D1 again and carries
none of the first client's rows. 0098 lost its seed of that client's cashier nicknames, whose 7-term compound
SELECT stopped every new D1 (D1 allows 5; the seed inserted nothing there anyway, as users is empty while
migrations run). 0064 lost the 4,240 expense rows and keeps a no-op `SELECT 1`. 0030 seeds a neutral
organization that the runtime renames (`leang-cosmetics` joined PREVIOUS_IDENTITIES for databases built
before). The original files are kept byte for byte in that client's private data pack, outside this repository. The manifest and the
baseline are additions. The baseline is the same schema its chain produced (the test replays the chain and
compares the fingerprint), so a new client and the first client differ only in their rows. The first client keeps
applying 0270 and later exactly as before. The 21 remaining client-specific files stay in the chain because removing them
would break the sha pins and every test that reads them.

## Keeping the baseline honest

- `node ops/scripts/client/build-baseline.mjs --check` fails if the file on disk is not what the current chain
  produces. Rebuilding is the same command without `--check`. The baseline is frozen at 0269 and never needs a
  rebuild unless a file numbered 0269 or lower changes, which the sha256 forbids. The 22 Oct 2026 edits
  changed no schema: only the baseline's chain-digest line moved.
- A later baseline (for example `schema-0300.sql`) is cut the same way: set `DEFAULT_THROUGH` in
  `cloudflare/scripts/harness/client_baseline.cjs` and `baselineThrough` in the manifest together, then rebuild.
- The release gate runs four tests: `test-migration-client-neutral-pure.cjs` (manifest, lint, positive controls,
  calibration on the 215 existing files), `test-client-baseline-provision-pure.cjs` (baseline equals the chain minus
  data, provisioning, refusal of non-empty databases, baseline + stamp + a dummy 0270 equals chain + 0270),
  `test-migration-fresh-chain-rows-pure.cjs` (the exact rows the chain leaves on an empty database, and that the
  baseline leaves none of them) and `test-client-baseline-wrangler-native.cjs` (the installed wrangler's own
  `migrations list` and `apply --local` accept the stamp and run 0270 and later only).
- `test-fresh-d1-chain-native.cjs` replays both chains (including `cloudflare/migrations-import`) on workerd,
  which enforces D1's 5-term compound SELECT limit, then boots the real Worker as a new client and as the first
  client's rebuild. `--wrangler` runs the real `wrangler d1 migrations apply --local` instead (5 to 10 minutes).
- The baseline does not cover the import database (`cloudflare/migrations-import`, one staging migration).
