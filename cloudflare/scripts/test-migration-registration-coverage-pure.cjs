// Guards against the exact defect fixed by
// test-migration-0167-removal-cost-backfill-pure.cjs: a migration whose
// verification script exists but is never picked up by the sweep in
// AGENTS.md/CLAUDE.md ("for f in test-*.cjs; do node "$f" ...") because its
// filename doesn't start with test-migration-<NNNN> or isn't listed in the
// ALLOWLIST below with a stated reason.
//
// Rule: every cloudflare/migrations/NNNN_*.sql from 0165 upward must have a
// companion cloudflare/scripts/test-migration-<NNNN>*-pure.cjs (a single
// test file may cover more than one number, e.g. test-migration-0165-0166-
// pure.cjs covers both 0165 and 0166 -- the migration number just has to
// appear in the filename), a verified NAMED_COMPANIONS entry, OR an explicit
// ALLOWLIST entry with a reason.
// 0165 is the floor because it is the oldest migration already under this
// convention: earlier migrations (0164 and below) are pinned by
// differently-named scripts (verify-0164-supplier-clusters.cjs etc.) that
// predate this guard and are out of scope here.
//
// Run: node scripts/test-migration-registration-coverage-pure.cjs
const fs = require('fs')
const path = require('path')
const assert = require('assert')

const MIGRATIONS_DIR = path.join(__dirname, '..', 'migrations')
const SCRIPTS_DIR = __dirname
const FLOOR = 165

// Migration numbers >= FLOOR that are deliberately exempt from needing a
// test-migration-<NNNN>*-pure.cjs companion, with the reason recorded here
// instead of left as a silent gap. Empty today -- every migration from 0165
// up has real coverage (see the assertion below).
const ALLOWLIST = {
  // Example shape, not a real exemption:
  // 9999: 'covered instead by scripts/test-something-else-pure.cjs because ...',
}

// These are real test-*.cjs sweep companions, not coverage exemptions.
// Require the named file to exist so deleting/renaming it fails this guard.
const NAMED_COMPANIONS = {
  242: 'test-product-active-stock-invariant-sqlite.cjs',
  243: 'test-stock-schema-epoch-native.cjs',
  255: 'test-catalog-cost-validated-native.cjs',
  256: 'test-catalog-cost-validated-native.cjs',
  257: 'test-product-cost-review-confirm-native.cjs',
  258: 'test-catalog-cost-admission-native.cjs',
  259: 'test-inventory-check-sessions.cjs',
  260: 'test-migration-0260-return-refund-tender-native.cjs',
  261: 'test-migration-0261-trigger-index-plans-native.cjs',
  262: 'test-portal-consent-renewal-pure.cjs',
  263: 'test-migration-0263-sale-return-tags-native.cjs',
  267: 'test-migration-0267-fees-credit-indexes-native.cjs',
  268: 'test-migration-0268-restore-history-carveout-native.cjs',
  269: 'test-migration-0269-cost-mirror-native.cjs',
  270: 'test-migration-0270-permission-extras-native.cjs',
  271: 'test-migration-0271-sale-payment-events-native.cjs',
  // 0272 creates stock_crossing_alerts, the once-per-crossing claim and the bell's alert list. Its companion applies
  // the real chain and drives detection, claim, restock, race, undo/redo, out-of-stock and the bell.
  272: 'test-stock-crossing-alert-pure.cjs',
  273: 'test-migration-0273-conflict-marks-native.cjs',
  // 0292 creates the expense label and type catalogs and the partial index on sales that carry a courier cost; its companion applies the real chain.
  292: 'test-migration-0292-expense-catalogs-native.cjs',
  // 0285 is the index the simplified Inventory Check (ic_simple) reads each product's latest observation through; schema only.
  285: 'test-migration-0285-inventory-check-items-latest-native.cjs',
  // 0286 is the approval row a submitted Inventory Check count waits for (ic_fix_stock); a new table, no existing row changes.
  286: 'test-migration-0286-inventory-check-approvals-native.cjs',
  // 0294 adds the received-date lines of an Inventory Check count (ic_lot_counts); its companion applies the real chain and pins the table, its constraints and the index.
  294: 'test-migration-0294-inventory-check-lot-lines-native.cjs',
  // 0300 is the partial index on sales(delivery_contact_id) behind the delivery-person delete guard; its companion applies the real chain and pins the plan, PRE/POST and LF.
  300: 'test-migration-0300-sales-delivery-contact-index-native.cjs',
  // 0302 indexes the digits of every customer's phones (customers_phone_digits_fts) so a typed number is an index search; its companion applies the real chain, pins the drift triggers and measures the writes.
  302: 'test-migration-0302-customers-phone-digits-fts-native.cjs',
  // 0303 (the 11 Nov D1 audit) adds the customer-picker and audit-retention partial indexes and drops the duplicate idx_settings_key_unique; its companion applies the real chain and pins the EXPLAIN plans, PRE/POST and LF.
  303: 'test-migration-0303-d1-queries-indexes-native.cjs',
  // 0305 gives the Telegram shift report its own send row (the close no longer sends it from its own invocation); its companion applies the real chain and pins the table, the unique key, the sets and the index.
  305: 'test-migration-0305-telegram-shift-report-sends-pure.cjs',
  // 0345 adds how a refund was paid back to returns; its companion applies the real chain, drives the return routes and pins the rules of the four columns.
  345: 'test-refund-parts-pure.cjs',
  // 0348 lets three insert guards rest while a restore holds the shop; its companion applies the real chain and pins the three, word for word (the restore itself: test-restore-used-shop-pure.cjs).
  348: 'test-restore-asks-every-guard-pure.cjs',
  // 0250 stores the multi-lot Revert watermark; its companion applies the real chain and pins the stored value.
  250: 'test-migration-0250-multilot-watermark-sqlite.cjs',
  251: 'test-loyalty-reset-watermark-native.cjs',
  // 0317 is the Inventory membership token (table, three guarded triggers, partial index); its companion applies the real chain and pins LF, rowid, the seeded row, the guard, the iff property and the covering count.
  317: 'test-inventory-population-token-native.cjs',
  184: 'test-product-cost-previous-migration-native.cjs',
  // 0188/0190/0191 are unapplied, unwired foundations (transfer receipt
  // retirement, dataset operation journal and its generation transition); their
  // schema and triggers are exercised by these native/pure companions.
  188: 'test-transfer-receipt-retirement-native.cjs',
  190: 'test-dataset-operation-native.cjs',
  191: 'test-dataset-operation-transition-native.cjs',
  // 0192 creates stock_mutation_receipts, the per-line idempotency table for
  // the two single-line stock kernels. Its companion applies the real
  // migration chain and drives runAdjustAction / runReceiveBatchAction
  // through a repeat, a control and the no-table fallback.
  192: 'test-stock-mutation-receipt-pure.cjs',
  // 0193 creates stock_lot_adjustment_operations, the undo/idempotency record
  // of the scoped Set. Its companion applies the real chain, proves the
  // migration schema-only on populated rows, and drives the Set, its
  // undo/redo, the loss rule, the no-0193 fallback and a backup round-trip.
  193: 'test-stock-lot-adjustment-pure.cjs',
  // 0194 creates telegram_scheduled_sends, the one-send-per-shift record for
  // T10's Reports overview. Its companion applies the real migration and
  // drives schedule / queue delivery / drain through duplicates, races,
  // retries, reopen + reclose and the toggle.
  194: 'test-telegram-shift-overview-pure.cjs',
  223: 'test-branch-review-state-pure.cjs',
  224: 'test-branch-cutover-journal-native.cjs',
  225: 'test-branch-cutover-journal-native.cjs',
  226: 'test-branch-history-labels-native.cjs',
  // 0228 adds the Dashboard expiry partial index. Its companion applies the
  // chain without and with it, pins both plans, identical rows, idempotency,
  // the documented recovery and LF-only.
  228: 'test-dashboard-stock-overview-pure.cjs',
  // Cutover lane LA: the identity backfill and the remaining history labels.
  229: 'test-branch-identity-backfill-native.cjs',
  236: 'test-branch-label-columns-native.cjs',
  // 0237 creates shift_close_figures, the figures a shift closed on. Its
  // companion applies the real chain, proves the header's pre/post assertions,
  // idempotency, immutability outside restore and the documented recovery,
  // then drives the close/report routes that write and read it.
  237: 'test-shift-close-figures-pure.cjs',
  // 0240 recreates the product_batches update trigger so a label-only write (received_branch_name) is revision-neutral.
  240: 'test-stock-revision-ignores-batch-label-native.cjs',
}

function listMigrationNumbers() {
  return fs.readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .map((f) => {
      const m = f.match(/^(\d{4})_/)
      return m ? Number(m[1]) : null
    })
    .filter((n) => n !== null && n >= FLOOR)
    .sort((a, b) => a - b)
}

function listCoveredNumbers() {
  const files = fs.readdirSync(SCRIPTS_DIR).filter((f) => /^test-migration-.*-pure\.cjs$/.test(f))
  const covered = new Set()
  for (const [number, file] of Object.entries(NAMED_COMPANIONS)) {
    assert.match(file, /^test-.*\.cjs$/, 'companion must be picked up by the Worker sweep')
    assert.ok(fs.existsSync(path.join(SCRIPTS_DIR, file)), `missing migration ${number} companion: ${file}`)
    const source = fs.readFileSync(path.join(SCRIPTS_DIR, file), 'utf8')
    assert.ok(source.includes(`${String(number).padStart(4, '0')}_`), `companion must reference migration ${number}`)
    covered.add(Number(number))
  }
  for (const file of files) {
    // Pull every 4-digit run out of the filename, e.g.
    // "test-migration-0165-0166-pure.cjs" -> [165, 166].
    const matches = file.match(/\d{4}/g) || []
    for (const m of matches) covered.add(Number(m))
  }
  return covered
}

function findUncovered(migrationNumbers, coveredNumbers) {
  return migrationNumbers.filter((n) => !coveredNumbers.has(n) && !(n in ALLOWLIST))
}

// --- Positive control -------------------------------------------------
// A guard that always reports "all covered" is worthless. Prove the
// detector actually fires: fabricate a migration number nothing covers and
// nothing allowlists, and assert findUncovered() flags exactly it.
{
  const fakeNumbers = [9601, 9602]
  const fakeCovered = new Set([9601]) // 9602 is deliberately left uncovered
  const flagged = findUncovered(fakeNumbers, fakeCovered)
  assert.deepStrictEqual(flagged, [9602], 'positive control: the detector must flag an uncovered fake migration number')
  console.log('PASS positive control -- an uncovered fake migration number (9602) is correctly flagged')
}

// --- Real sweep ---------------------------------------------------------
const migrationNumbers = listMigrationNumbers()
assert.ok(migrationNumbers.length > 0, 'expected at least one migration numbered >= 0165 in migrations/')
const coveredNumbers = listCoveredNumbers()
const uncovered = findUncovered(migrationNumbers, coveredNumbers)

assert.deepStrictEqual(
  uncovered,
  [],
  `migration(s) ${uncovered.map((n) => String(n).padStart(4, '0')).join(', ')} have no test-migration-<NNNN>*-pure.cjs companion and no ALLOWLIST entry -- add a test file or an allowlist reason`,
)
console.log(`PASS every migration from 0${FLOOR} up (${migrationNumbers.length} migrations) has a numbered or verified named companion, or an allowlisted reason`)
