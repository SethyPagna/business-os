const productStockGuard = require('./harness/product_stock_guard.cjs')
// S4-7. The shift report message: its shape, its arithmetic, and the two
// places it must refuse to guess. No D1, no bot token, no network.
//
// REDESIGNED Sep 6 2026 (N42/N38), then RE-SECTIONED Sep 21 2026. The owner's
// Sep 6 review: "for telegram message can be made more clearly, summary, less
// text, no explanation just arrange all reports more concise with breakdowns
// clearly. like i see shift report is so long, much more simpler so easy to
// understand at a glance", and separately "you didn't mention the registered
// cash dollar and khr in open vs end", and on credit "just use credit ...
// instead of $-n ... just $n". On Sep 21 2026 the owner pasted the old POS's
// shift report as a LAYOUT reference (information order only, never its
// wording or branding) and asked for "dividers, numbered list, etc... title
// etc...", which turned the flat line set from Sep 6 into SIX numbered
// sections -- Invoices, Sales, Cash count, Payment methods, Delivery,
// Expenses -- each opened by a rule and a title, with two reinstated
// breakdown sections (payment methods, delivery) as bullets rather than the
// prose blocks the pre-Sep-6 report used.
//
// On Sep 23 2026 the rule and the number came off each section: "for shift
// instead of line. do ---------Invoices/វិក្កយបត្រ-------- use dash not line.
// and for inside each section do bullet points ·". A section now opens with
// ONE line, `-----Invoices/វិក្កយបត្រ-----`, and every row inside it -- the
// payment, delivery and expense lists too -- is a `·` row.
//
// What this file guards AFTER the Sep 21 layout:
//
//   * The ORDER the redesign fixed, at two levels: the identity block
//     (Open, Close, Shop, Cashier, ID -- the owner's Sep 23 2026 sample,
//     which replaced From and To) before the six sections, and the six
//     sections themselves in their fixed sequence. Order is content here --
//     a cashier reads this on a phone at closing time -- so it is asserted,
//     not just membership, and a positive control (a deliberately swapped
//     pair of lines) proves the assertion actually rejects a reordering
//     rather than passing vacuously.
//   * Registered OPENING and CLOSING cash, both currencies, side by side, in
//     the Cash count section. That block is the owner's named gap and it is
//     a FACTUAL readout: nothing here compares it against a target, and the
//     words "shortage" and "must match" appear nowhere.
//   * Not Paid prints as a positive memo and is NOT subtracted from
//     anything above it. Unpaid credit was never collected, so it is not in
//     the drawer figure to begin with; subtracting it would take the money
//     out twice. Asserted directly, on the value.
//   * Exactly ONE difference line, from the ONE shared formula in
//     lib/shiftReconciliation.ts -- the five-part formula the message used to
//     print is gone, but the number it produced is not, and the components
//     (refunds, courier, expenses) still move it. Asserted with a
//     reconciliation whose parts are all distinct.
//   * An OPEN shift renders. Migration 0116 refuses to close a shift on a
//     timer, so a till left running overnight is a normal state, and the
//     report must not print a closing count that never happened or a
//     "difference" that reads as a missing-cash alarm.
//   * Every label is bilingual, via the same dictionary every other Telegram
//     message uses.
//   * The wiring: /shift binds the shift window into every sales query, sees
//     cancelled receipts, and every figure reads the kernel column it claims.
//
// The LAYOUT budget of the redesign (line cap, exact rendered lines including
// the Khmer text, bilingual structure parity, retired-string sweep) is pinned
// separately in scripts/test-telegram-shift-report-pure.cjs. This file is the
// wiring and the arithmetic; that one is the shape, which is why the checks
// below read section and field labels through lang.label()/lang.labeled()
// rather than re-typing the Khmer.
//
// Run (from cloudflare/): node scripts/test-shift-report-pure.cjs
const fs = require('fs')
const path = require('path')
const ts = require('typescript')
const assert = require('assert')
const Module = require('module')

function loadReal(relPath, requireOverrides = {}) {
  const sourcePath = path.join(__dirname, '..', 'src', relPath)
  const { outputText } = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }, fileName: sourcePath,
  })
  const originalLoad = Module._load
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === './productStockGuard') return productStockGuard
    if (request in requireOverrides) return requireOverrides[request]
    return originalLoad.call(this, request, parent, isMain)
  }
  const moduleObj = { exports: {} }
  try {
    new Function('exports', 'require', 'module', '__filename', '__dirname', outputText)(moduleObj.exports, require, moduleObj, sourcePath, path.dirname(sourcePath))
  } finally { Module._load = originalLoad }
  return moduleObj.exports
}

// saleTotals is a pure module with no imports of its own, so it is loaded for
// real rather than stubbed. telegram.ts does not import it on this branch, but
// the receipt lane adds that import (a shop-absorbed delivery fee must not be
// billed into the alert Total); a stub returning a plausible shape would let
// that regress invisibly, and a missing key makes loadReal throw on merge.
// Put another way: telegram.ts asks saleTotals who was billed for a delivery
// fee, so the message and the stored total_usd cannot disagree about it.
// Both lanes added this binding independently; keep exactly ONE.
const moneyPrecision = loadReal('lib/moneyPrecision.ts')
const reportMoneyPrecision = loadReal('lib/reportMoneyPrecision.ts', { './moneyPrecision': moneyPrecision })
const windowRules = loadReal('lib/businessDateWindow.ts')
const promotionRules = loadReal('lib/promotionRules.ts', { './moneyPrecision': moneyPrecision, './businessDateWindow': windowRules })
const saleItemPricing = loadReal('lib/saleItemPricing.ts', { './moneyPrecision': moneyPrecision, './promotionRules': promotionRules, './businessDateWindow': windowRules })
const saleMoneyPrecision = loadReal('lib/saleMoneyPrecision.ts', { './moneyPrecision': moneyPrecision })
const refundMoneyPrecision = loadReal('lib/refundMoneyPrecision.ts', { './moneyPrecision': moneyPrecision, './saleMoneyPrecision': saleMoneyPrecision })
const customerReturnEntitlement = loadReal('lib/customerReturnEntitlement.ts', { './moneyPrecision': moneyPrecision, './refundMoneyPrecision': refundMoneyPrecision, './saleItemPricing': saleItemPricing, './saleMoneyPrecision': saleMoneyPrecision })
const analyticsPrecision = { './saleMoneyPrecision': saleMoneyPrecision, './reportMoneyPrecision': reportMoneyPrecision, './customerReturnEntitlement': customerReturnEntitlement, './refundMoneyPrecision': refundMoneyPrecision }
const saleTotals = loadReal('lib/saleTotals.ts', { './moneyPrecision': moneyPrecision, './saleMoneyPrecision': saleMoneyPrecision })
const financialPrecision = loadReal('lib/financialPrecision.ts')
// salesAnalytics asks the one coverage answer for what a Not Paid sale still owes (6.0.982, riel rule).
const saleStatusResolution = loadReal('lib/saleStatusResolution.ts', { './financialPrecision': financialPrecision })
analyticsPrecision['./saleStatusResolution'] = saleStatusResolution
const nativeSaleChange = loadReal('lib/nativeSaleChange.ts', {
  './financialPrecision': financialPrecision,
  './saleTotals': saleTotals,
})
const lang = loadReal('lib/telegramLang.ts')
const businessDateWindow = loadReal('lib/businessDateWindow.ts')
const schemaProbeReal = loadReal('lib/schemaProbe.ts')
const analytics = loadReal('lib/salesAnalytics.ts', { './schemaProbe': schemaProbeReal,
  './db': { getDb: () => { throw new Error('no DB in this test') } },
  './removalLosses': loadReal('lib/removalLosses.ts'), './businessDateWindow': businessDateWindow,
  ...analyticsPrecision,
})
let mappingTotalsCalls = 0
// Sep 6 2026: the owner's low-stock alert setting reaches this module through
// lib/lowStockSettings.ts. The SQL builder is the REAL one -- the clauses
// asserted below are the ones it composes -- while the settings READ answers
// the shipped default, there being no settings row in this harness. The rule
// itself is proven in scripts/test-low-stock-settings-pure.cjs.
const lowStockRule = loadReal('lib/lowStockSettings.ts', { './db': { getDb: () => { throw new Error('no DB in this test') } } })
const lowStockStub = { ...lowStockRule, loadLowStockConfig: async () => lowStockRule.DEFAULT_LOW_STOCK_CONFIG }

// The drawer arithmetic lives in lib/shiftReconciliation.ts and is shared with
// the close routes and the app. Loaded REAL: this file's whole point is that
// the message's numbers are the same numbers, so a stub would test the stub.
// scripts/test-shift-reconciliation-pure.cjs drives it against SQLite.
const paymentMethodRegistry = loadReal('lib/paymentMethodRegistry.ts')
const reconciliationFor = (getDb, salesAnalytics) => loadReal('lib/shiftReconciliation.ts', { './saleStatusResolution': require('./harness/sale_status_resolution.cjs'),
  './db': { getDb },
  './nativeSaleChange': nativeSaleChange,
  './salesAnalytics': salesAnalytics,
  './paymentMethodRegistry': paymentMethodRegistry,
})
const shiftReconciliation = reconciliationFor(() => { throw new Error('no DB in this test') }, analytics)
const telegram = loadReal('lib/telegram.ts', { './schemaObjectProbe': require('./harness/schema_object_probe.cjs'),
  './lowStockSettings': lowStockStub,
  './db': { getDb: () => { throw new Error('no DB in this test') } },
  './businessDateWindow': businessDateWindow,
  './telegramLang': lang,
  './saleTotals': saleTotals,
  './nativeSaleChange': nativeSaleChange,
  './salesAnalytics': analytics,
  './shiftReconciliation': shiftReconciliation,
})

const KHMER = /[ក-៿]/
const SEP = lang.BILINGUAL_SEPARATOR
// A section with no rows still prints, marked rather than missing (the
// owner's Sep 21 2026 reference shows every section, empty ones included).
// `N/A` since Sep 22 2026 (owner: "show n/a"): the bare em dash it replaced
// read as a value that had failed to render, not as "nothing to report".
const EMPTY_SECTION_MARKER = `${lang.ROW_BULLET}N/A`

// A closed shift: opened 08:15 local (01:15Z), counted 17:02 local (10:02Z).
const CLOSED = {
  scope_mode: 'per_account',
  shift_code: 'S-20260904-0815',
  user_id: 7,
  user_name: 'Za',
  branch_id: 2,
  branch_name: 'Shop',
  business_date: '2026-09-04',
  opened_at: '2026-09-04T01:15:00.000Z',
  opening_float_usd: 50,
  opening_float_khr: 100000,
  additional_cash_usd: 10,
  additional_cash_khr: 5000,
  closed_at: '2026-09-04T10:02:00.000Z',
  closing_counted_usd: 256,
  closing_counted_khr: 100000,
}

// The post-redesign figure set. Every field here is printed somewhere; there
// is no longer a tax / gross-sale / avg-order / discount-split / margin half
// of this shape, because there are no longer lines for them.
const FIGURES = {
  invoices: 12,
  cancelled: 1,
  edited: 2,
  revenueUsd: 210,
  profitUsd: 93,
  refundUsd: 12,
  deliveryFeeUsd: 6,
  deliveryCostUsd: 3.5,
  deliveryCostRecorded: 2,
  creditUsd: 18,
  otherExpenseUsd: 4,
  otherExpenseKhr: 0,
  cash: { usd: 210, khr: 0, needsReview: false },
}

// 2026-09-04 12:00Z, well after the shift closed.
const NOW = Date.parse('2026-09-04T12:00:00.000Z')

const report = telegram.formatShiftReport('Sok Meng Shop', CLOSED, FIGURES, NOW)
const lines = report.split('\n')
// A row too wide for a phone continues on the hanging indent (Sep 23 2026).
// Those lines are the same row, so a reader that judges a whole row rejoins them.
const rowsOf = (text) => text.split('\n').reduce((joined, line) => {
  if (joined.length && line.startsWith(lang.HANGING_INDENT)) joined[joined.length - 1] += ` ${line.trim()}`
  else joined.push(line)
  return joined
}, [])
const rows = rowsOf(report)
const lineWith = (english) => {
  // The ID row is space-joined, not SEP-joined (owner, 25 Sep 2026: no slash).
  const prefix = english === 'ID' ? `${lang.ROW_BULLET}${lang.label('shift')}` : `${lang.ROW_BULLET}${english}${SEP}`
  const found = lines.find((line) => line.startsWith(prefix))
  assert.ok(found, `the report has no "${english}" line:\n${report}`)
  return found
}
const valueOf = (english) => lineWith(english).slice(lineWith(english).indexOf(': ') + 2)
// A list row reads `· Label/ស្លាក: value` (a colon glued to the name, never
// an em dash -- retired 25 Sep 2026), so the expense/delivery/payment
// breakdown rows need their own reader.
const bulletValue = (english) => {
  const prefix = `${lang.ROW_BULLET}${english}${SEP}`
  const found = rows.find((row) => row.startsWith(prefix) && row.includes(': '))
  assert.ok(found, `the report has no "${english}" list row:\n${report}`)
  return found.slice(found.indexOf(': ') + 2)
}
// A section opens with ONE line: its name between two `=` edges (owner, Sep
// 23 2026: "do ---------Invoices/វិក្កយបត្រ-------- use dash not line",
// unified to `=` on 25 Sep 2026 with every other report), five a side, or
// fewer when five would push the line onto a second row (the owner, the same
// day: "you can use less header marks if it pushes to next row"). Spelled out
// here rather than read from lang.SHIFT_SECTION_EDGE, so these checks judge
// the text the chat receives; the mark is pinned below.
const SECTION_TITLE = /^(={1,5})([^=](?:.*[^=])?)(={1,5})$/
/** The section name a title row carries, or null for any other row. */
const titleName = (row) => {
  const match = String(row).match(SECTION_TITLE)
  return match && match[1] === match[3] ? match[2] : null
}
const isSectionTitle = (row) => titleName(row) !== null
// Found by NAME, so a title with fewer marks is still its section's title.
const titleIndexOf = (rows, key) => rows.findIndex((row) => titleName(row) === lang.label(key))
// The rows between a section's title and the next title (or the end) -- one
// section's own lines, so a label that repeats across sections ("Total" is
// both the invoice-count row and the expense total) can be read at its own
// occurrence instead of the first one anywhere in the message.
const sectionBlock = (text, key) => {
  const rows = rowsOf(text)
  const title = titleIndexOf(rows, key)
  assert.ok(title >= 0, `the report has no "${key}" section:\n${text}`)
  const next = rows.findIndex((row, index) => index > title && isSectionTitle(row))
  return rows.slice(title + 1, next < 0 ? rows.length : next)
}

// --- 1. the sectioned layout, in its fixed order -----------------------------
// The owner's Sep 21 2026 reference: identity block, then six sections --
// Invoices, Sales, Cash count, Payment methods, Delivery, Expenses. Both levels
// of order are content: a cashier reads top to bottom on a phone at closing
// time.

const SECTION_KEYS = ['invoices', 'sales', 'cashCount', 'paymentMethods', 'delivery', 'expenses']
const sectionTitleLines = (text) => text.split('\n').filter(isSectionTitle)
const sectionNames = (text) => sectionTitleLines(text).map(titleName)
assert.deepEqual(sectionNames(report), SECTION_KEYS.map((key) => lang.label(key)),
  `the six sections are not in the Sep 21 2026 order:\n${report}`)

// Sep 23 2026, the section title's own shape. The name between two edge
// marks, on ONE line: no drawn rule above it and no number in front of it --
// the two things the owner asked to replace. Unified to `=` on 25 Sep 2026,
// the same glyph as every other report. Five a side where the row has room;
// Cash count, in both languages, has room for only four.
assert.deepEqual(sectionTitleLines(report), [
  '=====Invoices/វិក្កយបត្រ=====', '=====Sales/ការលក់=====', '====Cash count/ការរាប់សាច់ប្រាក់====',
  '=====Payment methods/វិធីទូទាត់=====', '=====Delivery/ការដឹកជញ្ជូន=====', '=====Expenses/ចំណាយ=====',
], report)
assert.ok(sectionTitleLines(report).every((title) => title.length <= 36), `a section title is wider than one phone row:\n${report}`)
assert.equal(lang.SHIFT_SECTION_EDGE, '=', 'the exported shift section mark is the plain equals sign the chat receives (unified 25 Sep 2026)')
assert.ok(!lines.includes(lang.RULE), `a shift section still opens with the drawn rule:\n${report}`)
assert.ok(!lines.some((line) => /^\d+\.\s/.test(line)), `a shift section is still numbered:\n${report}`)
// And every row inside every section is a `·` row -- the lists included
// ("for inside each section do bullet points ·"). A row too wide for a phone
// continues on the hanging indent, so rows are judged rejoined.
assert.ok(!report.includes('•'), `a shift list row still opens with •:\n${report}`)
for (const row of rows.slice(1)) {
  if (isSectionTitle(row)) continue
  assert.ok(row.startsWith(lang.ROW_BULLET), `"${row}" is inside a shift section but is not a · row`)
}
console.log('PASS sections: one marked title line each, no rule, no number, every row a · row')

// Inside the identity block and inside each section, the field order the
// layout fixed. Matched strictly AFTER the previous hit (not from the top of
// the message) so the repeated "Total" label -- once for the invoice counts,
// once for the expense sum -- is checked at its own occurrence each time.
const ORDER = [
  // The identity block in the owner's Sep 23 2026 order: the shift's two
  // moments, then the shop, the cashier and the id.
  'Open', 'Close', 'Shop', 'Cashier', 'ID',
  // 1. Invoices -- the one compact counts row.
  'Total',
  // 2. Sales -- Not Paid is the last of the header totals and is a positive
  // figure, never a deduction.
  'Revenue', 'Profit', 'Delivery fee', 'Still owed', 'Refunds',
  // 3. Cash count -- opening, the change used, closing, then the one
  // informational expected/difference pair.
  'Opening cash', 'Added cash', 'Closing cash', 'Expected cash', 'Difference',
  // 6. Expenses -- the total, after its own bullets.
  'Total',
]
// The ID row is the ONE label with no slash at all (owner, 25 Sep 2026: "`ID /
// សម្គាល់` becomes `ID សម្គាល់` (no slash)") -- space-joined instead of the
// SEP every other bilingual label uses.
let cursor = -1
for (const english of ORDER) {
  const prefix = english === 'ID' ? `${lang.ROW_BULLET}${lang.label('shift')}` : `${lang.ROW_BULLET}${english}${SEP}`
  const at = lines.findIndex((line, index) => index > cursor && line.startsWith(prefix))
  assert.ok(at > cursor, `"${english}" is out of order (index ${at}, previous ${cursor}) -- the Sep 21 2026 layout fixed this sequence:\n${report}`)
  cursor = at
}
// And nothing else labelled: a line with ': ' that is not on the list (and is
// not the continuation of a row above it) is a line the layout did not budget
// for. The list rows carry the same `·` since Sep 23 2026, so they are
// counted too -- none of this fixture's names contains ': '. The title is
// not a row: since Sep 23 2026 it carries a colon of its own (`Shift report
///របាយការណ៍វេន: Closed/បិទ`), and it is judged on its own below.
const labelled = lines.slice(1).filter((line) => line.includes(': ') && !line.startsWith('  '))
assert.equal(labelled.length, ORDER.length, `the report grew a labelled line the layout did not budget for:\n${report}`)
console.log(`PASS order: the six Sep 21 2026 sections, and ${ORDER.length} lines within them, in the fixed sequence`)

// A positive control: prove the order loop above actually discriminates
// rather than passing on any input. Swapping the Shop/ID lines in a LOCAL
// copy of the already-rendered text (never the source) must make the same
// loop fail -- if it did not, the loop above would be checking membership,
// not order.
{
  const swapped = [...lines]
  const shopAt = swapped.findIndex((line) => line.startsWith(`${lang.ROW_BULLET}Shop${SEP}`))
  const idAt = swapped.findIndex((line) => line.startsWith(`${lang.ROW_BULLET}${lang.label('shift')}`));
  [swapped[shopAt], swapped[idAt]] = [swapped[idAt], swapped[shopAt]]
  let brokenCursor = -1
  let rejected = false
  for (const english of ORDER) {
    const prefix = english === 'ID' ? `${lang.ROW_BULLET}${lang.label('shift')}` : `${lang.ROW_BULLET}${english}${SEP}`
    const at = swapped.findIndex((line, index) => index > brokenCursor && line.startsWith(prefix))
    if (!(at > brokenCursor)) { rejected = true; break }
    brokenCursor = at
  }
  assert.ok(rejected, 'the order check does not discriminate: a swapped Shop/ID pair still passed it')
}
console.log('PASS order is a real discriminator: a swapped Shop/ID pair fails the same check')

// --- 2. every label is bilingual --------------------------------------------

// The ID row is the ONE label with no slash at all (owner, 25 Sep 2026), so
// it is space-joined instead of SEP-joined; every other label still pairs.
for (const line of labelled) {
  const labelPart = line.slice(0, line.indexOf(': '))
  assert.ok(KHMER.test(labelPart), `label "${labelPart}" shipped English-only`)
  const isIdRow = labelPart === `${lang.ROW_BULLET}${lang.label('shift')}`
  assert.ok(isIdRow || labelPart.includes(SEP), `label "${labelPart}" is not a bilingual pair`)
}
assert.ok(KHMER.test(lines[0]), 'the title is not bilingual')
console.log(`PASS bilingual: ${labelled.length} labelled lines carry both languages`)

// --- 3. the figures land on the right lines ---------------------------------

assert.equal(valueOf('Shop'), 'Sok Meng Shop')
assert.equal(valueOf('ID'), 'S-20260904-0815')
assert.equal(valueOf('Revenue'), '$210.00')
assert.equal(valueOf('Profit'), '$93.00')
assert.equal(valueOf('Delivery fee'), '$6.00')
// The two Expenses-section bullets: the recorded courier payout, and (since
// this fixture has no per-expense rows) the fallback "Other expenses" bullet.
assert.equal(bulletValue('Actual delivery cost'), '0៛ · $3.50')
assert.equal(bulletValue('Other expenses'), '0៛ · $4.00')
// The Invoices section is ONE row: the total, and the two counts that
// qualify it, joined by ' · ' rather than printed on their own lines.
const invoicesRow = sectionBlock(report, 'invoices')[0]
// ONE bullet opens the row; the pairs inside it are joined, not re-bulleted.
assert.equal(invoicesRow, `${lang.ROW_BULLET}${lang.label('total')}: 12 · ${lang.label('cancelled')}: 1 · ${lang.label('edited')}: 2`)

// THE EXPENSE TOTAL is the sum of the two bullets that explain it, and only
// of those two -- a section total that does not equal its own breakdown is
// the failure this file exists for.
const expensesTotal = sectionBlock(report, 'expenses').at(-1)
assert.equal(expensesTotal, lang.labeled('total', '0៛ · $7.50'))
assert.equal(Math.round((FIGURES.otherExpenseUsd + FIGURES.deliveryCostUsd) * 100) / 100, 7.5)

// THE CREDIT RULING, on the value: positive, the word "credit", and NOT
// removed from any total above it. Revenue stays $210.00 with an $18.00
// credit in the window; a report that subtracted credit would print $192.00.
assert.equal(valueOf('Still owed'), '$18.00')
assert.ok(!/-\$|\$-/.test(report), `credit (or anything else) rendered as a negative dollar amount:\n${report}`)
assert.notEqual(valueOf('Revenue'), '$192.00', 'credit was subtracted from revenue -- it is revenue, it was simply not collected')
assert.ok(!/\bCredit\b|ឥណទាន/.test(report), 'the superseded Credit wording must not render')

// Both currencies, never folded together -- the drawer holds dollars and riel
// side by side and merging them would invent an exchange rate.
assert.equal(valueOf('Opening cash'), '100,000៛ · $50.00')
assert.equal(valueOf('Closing cash'), '100,000៛ · $256.00')

// Open and Close are the shift's own two moments in the project's dd/mm/yyyy
// 24-hour convention, rendered in business local time (UTC+7): 01:15Z is
// 08:15 local.
assert.equal(valueOf('Open'), '04/09/2026 08:15')
assert.equal(valueOf('Close'), '04/09/2026 17:02')
console.log('PASS figures: money, both currencies, dd/mm/yyyy 24-hour local times, and credit as a positive figure')

// --- 3b. the registered-cash block is a readout, not a check ----------------
// The owner's model: the shift's cash registration is a breakdown FOR THE
// REPORT. Nothing here is an "expected must match" gate, and the difference
// line is informational. A regression that reintroduces alarm wording would
// turn a factual readout into an accusation.
for (const banned of ['shortage', 'short by', 'must match', 'mismatch', 'Final amount', 'discrepanc']) {
  assert.ok(!new RegExp(banned, 'i').test(report), `the report reintroduced "${banned}" -- the cash block is a readout, not a check:\n${report}`)
}
// And no explanatory sentence anywhere: every line is a label and a figure, a
// list row (a name, a colon, a figure -- no em dash since 25 Sep 2026), a
// section title, an empty-section marker, or the report's own title line.
for (const line of rows.slice(1)) {
  if (isSectionTitle(line) || line === EMPTY_SECTION_MARKER) continue
  assert.ok(line.includes(': '), `"${line}" is prose, not a labelled figure`)
  assert.ok(!/\. /.test(line), `"${line}" reads as a sentence`)
}
console.log('PASS readout: registered opening and closing cash, no alarm wording, no explanatory sentences')

// --- 3c. THE HONESTY RULE ----------------------------------------------------
// delivery_actual_cost_usd is NULL when nothing was recorded, never 0 -- so a
// shift whose deliveries recorded no courier cost must print NEITHER a $0.00
// cost line NOR that zero inside the expense total, which together would read
// as "delivery was free". Measured Sep 4 2026: 12 of 15,044 sales carry a
// cost, so this is the COMMON case, not the edge one.
const noCost = telegram.formatShiftReport('Shop', CLOSED, {
  ...FIGURES, deliveryCostUsd: 0, deliveryCostRecorded: 0,
}, NOW)
assert.ok(!noCost.includes('Actual delivery cost'), 'a shift with no recorded courier cost must not print a $0.00 cost')
const noCostLines = noCost.split('\n')
assert.ok(noCostLines.some((line) => line.startsWith(`${lang.ROW_BULLET}Delivery fee${SEP}`) && line.endsWith(': $6.00')), 'the charged fee is still reported')
assert.deepEqual(sectionBlock(noCost, 'expenses'), [`${lang.ROW_BULLET}${lang.label('expensesOther')}: 0៛ · $4.00`, lang.labeled('total', '0៛ · $4.00')],
  'an unrecorded courier cost must not be folded into the expense total as a zero, nor as its own bullet')
console.log('PASS honesty: an unrecorded courier cost prints no line and enters no total')

// --- 4. the difference is the shared formula's number, once ------------------

// Exactly one difference line, and it is signed.
assert.equal(lines.filter((line) => line.startsWith(`${lang.ROW_BULLET}Difference${SEP}`)).length, 1)
// opening 50 + cash 210 - refunds 12 - expenses 4 - courier 3.50 = 240.50,
// counted 256 -> +15.50. Riel: 100,000 in, 100,000 counted -> 0.
assert.equal(valueOf('Added cash'), '5,000៛ · $10.00')
assert.equal(valueOf('Expected cash'), '105,000៛ · $250.50')
assert.equal(valueOf('Difference'), '−5,000៛ · +$5.50')
assert.equal(50 + 210 - 12 - 4 - 3.5, 240.5)
// And the credit was NOT taken out of it a second time: it was never
// collected, so it is not in the drawer to remove.
assert.notEqual(valueOf('Difference'), '−5,000៛ · +$23.50', 'credit was subtracted from the drawer -- it was never collected')

// A short drawer shows the sign in front of the currency symbol.
const short = telegram.formatShiftReport('Shop', { ...CLOSED, closing_counted_usd: 235 }, FIGURES, NOW)
const shortDiff = short.split('\n').find((line) => line.startsWith(`${lang.ROW_BULLET}Difference${SEP}`))
assert.ok(shortDiff.endsWith(': −5,000៛ · −$15.50'), `a short drawer must read as a negative amount, got: ${shortDiff}`)
const level = telegram.formatShiftReport('Shop', { ...CLOSED, closing_counted_usd: 240.5 }, FIGURES, NOW)
assert.ok(level.split('\n').find((line) => line.startsWith(`${lang.ROW_BULLET}Difference${SEP}`)).endsWith(': −5,000៛ · −$10.00'),
  'a drawer below expected cash is signed')
console.log('PASS difference: one line, signed in front of the currency symbol, credit not double-counted')

// --- 4b. the riel drawer, and the tender summary ----------------------------
// User's 04/09/2026 drawer: shortage already removed before registration.
const expenses = [30000, 20000, 14000, 50000, 30000, 6000]
assert.equal(expenses.reduce((sum, n) => sum + n, 0), 150000)
const rielReport = telegram.formatShiftReport('Shop', {
  ...CLOSED, additional_cash_usd: 0, additional_cash_khr: 0, opening_float_usd: 0, opening_float_khr: 300000 - 16300,
  closing_counted_usd: 0, closing_counted_khr: 133700,
}, {
  ...FIGURES, cash: { usd: 0, khr: 0, needsReview: false },
  refundUsd: 0, deliveryCostUsd: 0, deliveryCostRecorded: 0,
  otherExpenseUsd: 0, otherExpenseKhr: 150000,
}, NOW)
const rielLines = rielReport.split('\n')
assert.ok(rielLines.find((line) => line.startsWith(`${lang.ROW_BULLET}Opening cash${SEP}`)).endsWith(': 283,700៛'))
assert.ok(rielLines.find((line) => line.startsWith(`${lang.ROW_BULLET}Closing cash${SEP}`)).endsWith(': 133,700៛'))
assert.equal(sectionBlock(rielReport, 'expenses').at(-1), lang.labeled('total', '150,000៛'))
assert.ok(rielLines.find((line) => line.startsWith(`${lang.ROW_BULLET}Difference${SEP}`)).endsWith(': 0៛'))
// The per-expense list is gone: the section total and its single fallback
// bullet are the breakdown the owner asked for, and six bullets under them is
// the length he asked us to cut.
assert.ok(!rielReport.includes('30,000៛'), 'the report re-grew a per-expense list')

const cashOnly = telegram.summarizeShiftCash([
  { payment_method: 'Cash', amount_paid_usd: 10, amount_paid_khr: 2000, exchange_rate: 4000 },
  { payment_method: 'ABA', amount_paid_usd: 50, amount_paid_khr: 0 },
  { payment_method: 'Cash + ABA', amount_paid_usd: 20, amount_paid_khr: 0,
    payment_details: JSON.stringify([{ method: 'Cash', amount_usd: 5 }, { method: 'ABA', amount_usd: 15 }]) },
])
assert.deepEqual(cashOnly, { usd: 15, khr: 2000, needsReview: false })
assert.equal(telegram.summarizeShiftCash([{ payment_method: 'Cash', amount_paid_usd: 20, change_usd: 5, change_khr: 20000 }]).needsReview, true)
assert.deepEqual(telegram.summarizeShiftCash([{
  payment_method: 'Cash', amount_paid_usd: 20, amount_paid_khr: 0, total_usd: 15, exchange_rate: 4100,
  change_usd: 5, change_khr: 0, change_is_actual: 1, change_exchange_rate: 4000,
}]), { usd: 15, khr: 0, needsReview: false })
assert.deepEqual(telegram.summarizeShiftCash([{
  payment_method: 'Cash', amount_paid_usd: 0, amount_paid_khr: 82000, total_usd: 15, exchange_rate: 4100,
  change_usd: 0, change_khr: 20000, change_is_actual: 1, change_exchange_rate: 4000,
}]), { usd: 0, khr: 62000, needsReview: false })
assert.deepEqual(telegram.summarizeShiftCash([{
  payment_method: 'Cash', amount_paid_usd: 20, amount_paid_khr: 4100, total_usd: 19.5, exchange_rate: 4100,
  change_usd: 1, change_khr: 2000, change_is_actual: 1, change_exchange_rate: 4000,
}]), { usd: 19, khr: 2100, needsReview: false })
assert.deepEqual(telegram.summarizeShiftCash([{
  payment_method: 'Cash', amount_paid_usd: 20, amount_paid_khr: 0, total_usd: 22, exchange_rate: 4100,
  change_usd: 5, change_khr: 0, change_is_actual: 1, change_exchange_rate: 4000,
}]), { usd: 15, khr: 0, needsReview: false }, 'later mutable totals do not erase physical change')
assert.deepEqual(telegram.summarizeShiftCash([{
  payment_method: 'Cash', amount_paid_usd: 20, total_usd: 15, exchange_rate: 4100,
  change_usd: 5, change_khr: 0, change_is_actual: 0, change_exchange_rate: null,
}]), { usd: 20, khr: 0, needsReview: true }, 'legacy dual change remains review-only')
assert.deepEqual(telegram.summarizeShiftCash([{
  payment_method: 'Cash', amount_paid_usd: 20, total_usd: 15, exchange_rate: 4100,
  change_usd: 5, change_khr: 0, change_is_actual: 1, change_exchange_rate: null,
}]), { usd: 20, khr: 0, needsReview: true }, 'actual marker without its captured rate fails closed')
for (const change of ['invalid', -1]) assert.equal(telegram.summarizeShiftCash([{ payment_method: 'Cash', amount_paid_usd: 20, change_usd: change }]).needsReview, true)
assert.equal(telegram.summarizeShiftCash([{ payment_method: 'Cash', amount_paid_usd: 20, total_usd: 15 }]).needsReview, true)
assert.equal(telegram.summarizeShiftCash([{ payment_method: '', amount_paid_usd: 20 }]).needsReview, true)
assert.equal(telegram.summarizeShiftCash([{ payment_details: '{broken', amount_paid_usd: 20 }]).needsReview, true)
assert.equal(telegram.summarizeShiftCash([{ amount_paid_usd: 20, payment_details: '[{"method":"Cash","amount_usd":10}]' }]).needsReview, true)
assert.equal(telegram.summarizeShiftCash([{ sale_status:'awaiting_payment', amount_paid_usd:0, change_usd:1 }]).needsReview, true)
assert.equal(telegram.summarizeShiftCash([{ sale_status:'awaiting_payment', amount_paid_usd:0, payment_details:'[{"method":"Cash","amount_usd":10}]' }]).needsReview, true)
assert.equal(telegram.summarizeShiftCash([{ sale_status:'awaiting_payment', amount_paid_usd:0, total_usd:10 }]).needsReview, false)
// When the tender needs review, the server still supplies its recorded-cash
// difference. The number and the separate warning must both survive.
const unknownCash = telegram.formatShiftReport('Shop', CLOSED, { ...FIGURES, cash: { ...cashOnly, needsReview: true } }, NOW)
assert.ok(unknownCash.includes(lang.labeled('difference', '−7,000៛ · +$200.50')),
  'a review flag stays beside the computed recorded-cash difference instead of erasing it')
assert.ok(unknownCash.includes(lang.labeled('cashReview', lang.label('reviewTender'))),
  'the reason for review is a separate bilingual warning')
assert.ok(unknownCash.includes(lang.labeled('cashEnd', '100,000៛ · $256.00')), 'a closing drawer is still reported when the tender is ambiguous')
console.log('PASS cash: user riel example, separate tender currencies, bank exclusion, split payment and ambiguity guards')

// --- 4c. refunds and courier payouts still move the difference --------------
// The formula is no longer printed, but it is still the formula: a supplied
// reconciliation with five distinct parts must land on the difference line.
const RECONCILED = {
  opening: { usd: 50, khr: 100000 },
  cash_sales: { usd: 210, khr: 0 },
  refunds: { usd: 12, khr: 0 },
  expenses: { usd: 4, khr: 20000 },
  courier: { usd: 3.5, khr: 0 },
  expected: { usd: 240.5, khr: 80000 },
  counted: { usd: 256, khr: 100000 },
  difference: { usd: 15.5, khr: 20000 },
  needs_review: false,
  review_codes: [],
}
const full = telegram.formatShiftReport('Shop', CLOSED, { ...FIGURES, reconciliation: RECONCILED }, NOW)
const fullLines = full.split('\n')
const fullValue = (english) => {
  const line = fullLines.find((row) => row.startsWith(`${lang.ROW_BULLET}${english}${SEP}`))
  assert.ok(line, `no "${english}" line:\n${full}`)
  return line.slice(line.indexOf(': ') + 2)
}
assert.equal(fullValue('Difference'), '+20,000៛ · +$15.50')
assert.notEqual(fullValue('Difference'), 'N/A', 'a shift with a refund must still get a number, not N/A')
assert.equal(50 + 210 - 12 - 4 - 3.5, 240.5)
// A review code is reported separately and never erases a computed figure.
const flagged = telegram.formatShiftReport('Shop', CLOSED, {
  ...FIGURES,
  reconciliation: { ...RECONCILED, needs_review: true, review_codes: ['cash_method_unresolved'] },
}, NOW)
assert.ok(flagged.includes(lang.labeled('difference', '+20,000៛ · +$15.50')))
assert.ok(flagged.includes(lang.labeled('cashReview', lang.label('reviewCashMethod'))))
const partialDifference = telegram.formatShiftReport('Shop', CLOSED, {
  ...FIGURES,
  reconciliation: { ...RECONCILED, difference: { usd: 0, khr: null } },
}, NOW)
assert.ok(partialDifference.includes(lang.labeled('difference', 'N/A · $0.00')),
  'one missing currency stays unknown without hiding the other currency\'s valid zero')
const missingDifference = telegram.formatShiftReport('Shop', CLOSED, {
  ...FIGURES,
  reconciliation: { ...RECONCILED, difference: { usd: null, khr: null } },
}, NOW)
assert.ok(missingDifference.includes(lang.labeled('difference', 'N/A')),
  'both missing currencies remain one truthful unknown')
// Cash recognition is the shared module's, by KIND: renaming the method must
// not empty the drawer (the old code compared against two exact spellings).
assert.deepEqual(telegram.summarizeShiftCash([{ payment_method: 'Cash USD', amount_paid_usd: 30, total_usd: 30 }]),
  { usd: 30, khr: 0, needsReview: false }, 'a renamed cash method is still cash')
assert.deepEqual(telegram.summarizeShiftCash([{ payment_method: 'Drawer', amount_paid_usd: 30, total_usd: 30 }],
  { kinds: { drawer: 'cash' } }), { usd: 30, khr: 0, needsReview: false }, 'an explicit kind map settles any name')
console.log('PASS reconciliation: shared figures survive review, each missing currency stays independently unknown')

const longMessage = 'Cash សាច់ប្រាក់ 🍋‍🟩\n'.repeat(400)
const parts = telegram.splitTelegramMessage(longMessage)
assert.ok(parts.length > 1 && parts.every((part) => part.length <= 3900))
assert.equal(parts.join(''), longMessage)
assert.ok(parts.every((part) => !/[\uD800-\uDBFF]$/.test(part)))
console.log('PASS long reports: all text retained across bounded Telegram messages')
for (const length of [0,1,3899,3900,3901,7800]) {
 const text='x'.repeat(length);const chunks=telegram.splitTelegramMessage(text)
 assert.equal(chunks.join(''),text);assert.ok(chunks.every(part=>part.length>0&&part.length<=3900))
}

// --- 5. an open shift ---------------------------------------------------------

const OPEN = { ...CLOSED, closed_at: null, closing_counted_usd: null, closing_counted_khr: null }
const openReport = telegram.formatShiftReport('Sok Meng Shop', OPEN, FIGURES, NOW)
const openLines = openReport.split('\n')
const openClose = openLines.find((line) => line.startsWith(`${lang.ROW_BULLET}Close${SEP}`))
const openOpen = openLines.find((line) => line.startsWith(`${lang.ROW_BULLET}Open${SEP}`))
// UPDATED Sep 22 2026, and again Sep 23. The end of the window used to render
// `formatBusinessDateTime(now)` -- "reported up to now" -- and the owner's
// paste showed what that means on a shift opened minutes ago: an end
// identical to the start, a window that reads as zero minutes long. An open
// shift has NO close, so its Close row says N/A (the owner's Sep 23 sample:
// "Close/បិទ: N/A") instead of a timestamp, and cannot be read as one.
assert.equal(openClose, lang.labeled('close', 'N/A'), `an open shift has no close, so its Close row says N/A, got: ${openClose}`)
assert.ok(!/\d{2}\/\d{2}\/\d{4}/.test(openClose), 'no timestamp may appear on an open shift\'s Close row')
assert.equal(openOpen, lang.labeled('open', '04/09/2026 08:15'), 'an open shift still states when it opened')
// The closed report still prints a real closing timestamp -- the change is
// scoped to the open case.
assert.ok(/\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}$/.test(lineWith('Close')), `a closed shift still ends on a timestamp: ${lineWith('Close')}`)
// UPDATED Sep 21 2026: "still open" used to be a tag appended to the end-of-
// window line; the sectioned layout states the shift's state ONCE, in the
// title, so repeating it here would be the redundant fact the redesign
// removed. The exact rendered title (English, Khmer and both) is pinned in
// scripts/test-telegram-shift-report-pure.cjs; this only checks that an open
// shift's title says so, in the owner's short Khmer, and stays bilingual.
assert.ok(!openClose.includes('still open'), 'the open state moved to the title -- it must not still be repeated on the Close row')
assert.ok(openLines[0].includes(`: ${lang.label('open')} · `), `an open shift must say so in the title, got: ${openLines[0]}`)
assert.ok(KHMER.test(openLines[0]), 'the title is not bilingual')
// No closing count exists yet, so neither line may appear -- a "Difference" of
// -$256.00 on every open till would read as an alarm.
assert.ok(!openLines.some((line) => line.startsWith(`${lang.ROW_BULLET}Closing cash${SEP}`)), 'an open shift must not print a closing count that has not been taken')
assert.ok(!openReport.includes('Difference'), 'an open shift must not print a difference against a count that does not exist')
assert.ok(openLines.some((line) => line.startsWith(`${lang.ROW_BULLET}Expected cash${SEP}`)), 'an open shift still reports expected cash')
// The registered-cash block still carries its open half: that is the whole
// point of showing open vs end.
assert.ok(openLines.some((line) => line.startsWith(`${lang.ROW_BULLET}Opening cash${SEP}`)), 'an open shift still reports its registered opening cash')
// Everything else still renders: this is a real report, not a placeholder.
// (De-duplicated: ORDER lists "Total" twice, once per section it labels.)
const stillExpected = [...new Set(ORDER)].filter((entry) => entry !== 'Closing cash' && entry !== 'Difference')
for (const english of stillExpected) {
  const prefix = english === 'ID' ? `${lang.ROW_BULLET}${lang.label('shift')}` : `${lang.ROW_BULLET}${english}${SEP}`
  assert.ok(openLines.some((line) => line.startsWith(prefix)), `open shift dropped the "${english}" line`)
}
assert.deepEqual(sectionTitleLines(openReport), sectionTitleLines(report),
  'an open shift still renders all six sections, in order')
console.log(`PASS open shift: renders ${stillExpected.length} lines up to now, without inventing a closing count`)

// --- 6. a shift with nothing in it -------------------------------------------
// The first POS use of a day registers the float; the report can legitimately
// be asked for before a single sale. Zeroes, not blanks or NaN -- and the
// zero-valued context lines drop out, which is what makes a quiet shift short.

const empty = telegram.formatShiftReport('Shop', { ...CLOSED, closing_counted_usd: 50, closing_counted_khr: 100000 }, {
  invoices: 0, cancelled: 0, edited: 0,
  revenueUsd: 0, profitUsd: 0, refundUsd: 0,
  deliveryFeeUsd: 0, deliveryCostUsd: 0, deliveryCostRecorded: 0,
  creditUsd: 0, otherExpenseUsd: 0, otherExpenseKhr: 0,
  cash: { usd: 0, khr: 0, needsReview: false },
}, NOW)
const emptyLines = empty.split('\n')
assert.ok(!/NaN|undefined|null/.test(empty), `an empty shift produced a broken value:\n${empty}`)
// Revenue and Profit print even at zero -- a day that took nothing is a fact
// -- while every optional line is gone.
assert.ok(emptyLines.find((line) => line.startsWith(`${lang.ROW_BULLET}Revenue${SEP}`)).endsWith(': $0.00'))
assert.ok(emptyLines.find((line) => line.startsWith(`${lang.ROW_BULLET}Profit${SEP}`)).endsWith(': $0.00'))
for (const dropped of ['Delivery fee', 'Still owed', 'Refunds']) {
  assert.ok(!emptyLines.some((line) => line.startsWith(`${lang.ROW_BULLET}${dropped}${SEP}`)), `a quiet shift still printed a zero "${dropped}" line`)
}
// The Invoices row drops its zero-valued Cancelled/Edited qualifiers but
// still states the total -- a day with nothing is a fact, not a blank.
assert.equal(sectionBlock(empty, 'invoices')[0], lang.labeled('total', 0))
// All six sections still print, the ones with nothing marked rather than
// missing (the owner's reference shows every section, empty ones included).
assert.deepEqual(sectionTitleLines(empty), sectionTitleLines(report))
assert.deepEqual(sectionBlock(empty, 'expenses'), [EMPTY_SECTION_MARKER],
  'a quiet shift must mark the Expenses section empty rather than print a $0.00 bullet or total')
// The retired em-dash marker (Sep 22 2026) must not survive on ANY of the
// three sections that can be empty -- a bare `—` read as a value that had
// failed to render rather than as "nothing to report".
assert.ok(!empty.split('\n').includes('—'), `the retired em-dash empty marker is still shipping:\n${empty}`)
for (const key of ['paymentMethods', 'delivery', 'expenses']) {
  assert.deepEqual(sectionBlock(empty, key), [EMPTY_SECTION_MARKER], `${key} must mark itself N/A`)
}
// The float is still in the drawer and nothing was taken out of it.
assert.ok(emptyLines.find((line) => line.startsWith(`${lang.ROW_BULLET}Opening cash${SEP}`)).endsWith(': 100,000៛ · $50.00'))
assert.ok(emptyLines.find((line) => line.startsWith(`${lang.ROW_BULLET}Expected cash${SEP}`)).endsWith(': 105,000៛ · $60.00'))
assert.ok(emptyLines.find((line) => line.startsWith(`${lang.ROW_BULLET}Difference${SEP}`)).endsWith(': −5,000៛ · −$10.00'))
assert.ok(emptyLines.length < lines.length, 'a quiet shift must be shorter than a busy one')
console.log(`PASS empty shift: ${emptyLines.length} lines, zero-valued lines dropped, the float is still the drawer`)

// --- 7. the command is wired and documented ----------------------------------

const doc = lang.TELEGRAM_COMMANDS.find((entry) => entry.command === '/shift')
assert.ok(doc, '/shift is not in the command reference')
assert.ok(KHMER.test(doc.km) && !KHMER.test(doc.en), '/shift descriptions are in the wrong scripts')
assert.ok(doc.dated, '/shift must accept a day argument like the other reports')
assert.ok(lang.telegramCommandReference().includes('/shift'), 'the help message does not mention /shift')
console.log('PASS command: /shift is documented in the bilingual command reference')

// --- 8. /shift end to end, over a stub D1 ------------------------------------
// The formatter above is pure, so this half is what proves the command is
// actually wired and that the queries it fires are the ones intended: the
// shift window reaches the SQL as bound parameters, and cancelled receipts are
// counted through a path that does NOT go through the kernel's
// hide-cancelled guard (they would be invisible if it did).

const statements = []
const stubDb = {
  prepare(sql) {
    const entry = { sql, params: null }
    statements.push(entry)
    const answer = () => {
      if (/FROM shift_sessions/.test(sql)) return [CLOSED]
      return []
    }
    return {
      async all(params) { entry.params = params; return answer() },
      async get(params) {
        entry.params = params
        if (/FROM settings/.test(sql)) return { value: 'Sok Meng Shop' }
        if (/FROM shift_sessions/.test(sql)) return CLOSED
        return { invoices: 12, cancelled: 1, edited: 2, usd: 4, khr: 0, cost_usd: 0, item_discount_usd: 5 }
      },
    }
  },
}
const stubAnalytics = loadReal('lib/salesAnalytics.ts', { './schemaProbe': schemaProbeReal,
  './db': { getDb: () => stubDb }, './removalLosses': loadReal('lib/removalLosses.ts'), './businessDateWindow': businessDateWindow, ...analyticsPrecision,
})
// The Sep 21 2026 reference REINSTATED the payment-method and delivery
// sections, read through the same two kernel entry points routes/reports.ts
// uses. Counted at the function boundary: the kernel answers them from a
// report snapshot when one exists, so the SQL text is not a reliable witness.
const breakdownCalls = { payments: 0, couriers: 0 }
const analyticsForShift = {
  ...stubAnalytics,
  async getPaymentMethodBreakdown(env, filters) { breakdownCalls.payments += 1; return stubAnalytics.getPaymentMethodBreakdown(env, filters) },
  async getDeliveryContactTotals(env, filters) { breakdownCalls.couriers += 1; return stubAnalytics.getDeliveryContactTotals(env, filters) },
}
const wired = loadReal('lib/telegram.ts', { './schemaObjectProbe': require('./harness/schema_object_probe.cjs'),
  './lowStockSettings': lowStockStub,
  './db': { getDb: () => stubDb },
  './businessDateWindow': businessDateWindow,
  './telegramLang': lang,
  './saleTotals': saleTotals,
  './nativeSaleChange': nativeSaleChange,
  './salesAnalytics': analyticsForShift,
  './shiftReconciliation': reconciliationFor(() => stubDb, stubAnalytics),
})

wired.telegramCommandReply({}, '/shift 04/09/2026', NOW).then((reply) => {
  assert.ok(reply.includes('Sok Meng Shop'), `/shift did not render a report:\n${reply}`)
  assert.ok(reply.includes('S-20260904-0815'), '/shift lost the shift code')
  assert.ok(KHMER.test(reply), '/shift replied in English only')

  // The day argument reached the shift lookup as a bound parameter.
  const lookup = statements.find((s) => /FROM shift_sessions/.test(s.sql))
  assert.equal(lookup.params.date, '2026-09-04', 'the dd/mm/yyyy argument did not reach the shift query as an ISO day')

  // Every sales query carries the shift window, normalised, and bound.
  const windowed = statements.filter((s) => s.sql.includes('@createdFrom'))
  assert.ok(windowed.length >= 4, `expected the kernel, the counts and the reconciliation legs to be windowed, got ${windowed.length}`)
  for (const statement of windowed) {
    assert.equal(statement.params.createdFrom, '2026-09-04 01:15:00', 'a shift query bound a raw ISO timestamp')
    assert.equal(statement.params.createdTo, '2026-09-04 10:02:00')
  }

  // The invoice counts must SEE cancelled receipts. The kernel's default
  // guard excludes them, so this query deliberately does not use it.
  const counts = statements.find((s) => /AS cancelled/.test(s.sql))
  assert.ok(counts, 'no invoice-count query was issued')
  assert.ok(!/<> 'cancelled'/.test(counts.sql), 'the count query inherited the hide-cancelled guard, so it can only ever report 0 cancelled')
  assert.ok(/sale_amendments/.test(counts.sql), '"edited" is not counted from the amendment ledger')
  // Sections 4 and 5 (payment methods, delivery) come from the kernel's two
  // breakdown readers, once each per shift -- the Sep 6 redesign had dropped
  // them; the Sep 21 reference put them back.
  assert.equal(breakdownCalls.payments, 1, '/shift must read the payment-method breakdown exactly once per shift')
  assert.equal(breakdownCalls.couriers, 1, '/shift must read the delivery-contact breakdown exactly once per shift')
  console.log(`PASS wiring: /shift issued ${statements.length} statements, ${windowed.length} of them window-bound, counts see cancelled receipts, both breakdown readers called once`)

  const shopWide = { ...CLOSED, scope_mode: 'shop_wide' }
  assert.equal(telegram.shiftFilters(shopWide, NOW).cashierId, null, 'shop-wide reports do not narrow sales to the opener')
  // The policy lives with the query that enforces it, which is now the shared
  // reconciliation module rather than this message builder.
  const reconSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'shiftReconciliation.ts'), 'utf8')
  assert.match(reconSource, /if \(shift\.scope_mode !== 'shop_wide'\)[\s\S]{0,180}fees\.created_by = @createdBy/, 'shop-wide expenses do not narrow to the opener')
  assert.match(reconSource, /fees\.branch_id = @branchId OR fees\.branch_id IS NULL/, 'a NULL-branch expense must count against the open drawer')
  assert.ok(!/=== 'cash'/.test(fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'telegram.ts'), 'utf8')),
    'the report must not compare a payment method against a literal name again')

  // An unknown day answers, rather than rendering an empty skeleton.
  statements.length = 0
  const emptyDb = { prepare: (sql) => ({ async all() { return [] }, async get() { return {} } }) }
  const wiredEmpty = loadReal('lib/telegram.ts', { './schemaObjectProbe': require('./harness/schema_object_probe.cjs'),
    './lowStockSettings': lowStockStub,
    './db': { getDb: () => emptyDb },
    './businessDateWindow': businessDateWindow,
    './telegramLang': lang,
    './saleTotals': saleTotals,
    './nativeSaleChange': nativeSaleChange,
    './salesAnalytics': loadReal('lib/salesAnalytics.ts', { './schemaProbe': schemaProbeReal, './db': { getDb: () => emptyDb }, './removalLosses': loadReal('lib/removalLosses.ts'), './businessDateWindow': businessDateWindow, ...analyticsPrecision }),
    './shiftReconciliation': reconciliationFor(() => emptyDb, loadReal('lib/salesAnalytics.ts', { './schemaProbe': schemaProbeReal, './db': { getDb: () => emptyDb }, './removalLosses': loadReal('lib/removalLosses.ts'), './businessDateWindow': businessDateWindow, ...analyticsPrecision })),
  })
  return wiredEmpty.telegramCommandReply({}, '/shift 03/09/2026', NOW)
}).then((reply) => {
  assert.ok(reply.includes('No shift was registered'), `a day with no shift must say so:\n${reply}`)
  assert.ok(KHMER.test(reply), 'the empty-day answer is English-only')
  console.log('PASS empty day: a day with no registered shift is answered bilingually, not with a blank report')

  // --- 9. every figure comes from the kernel column it claims to ------------
  //
  // Sections 1-4 drive formatShiftReport directly, so they pin the LAYOUT and
  // the arithmetic but not the wiring: shiftFigures could read refund_usd into
  // the credit line and every one of them would still pass. The stub in
  // section 8 answers all its money queries with the same shape, so it cannot
  // tell two kernel columns apart either.
  //
  // This one gives every column a DISTINCT value and reads the rendered
  // message back. A crossed source shows up as the wrong number on the line,
  // which is exactly how this defect would reach the owner's phone.
  const kernelRow = {
    tx_count: 12,
    cancelled_tx_count: 1,
    revenue_usd: 210,
    cost_usd: 120,
    profit_usd: 92.5,
    gross_sales_usd: 218,
    store_discount_usd: 2,
    membership_discount_usd: 1,
    tax_usd: 7,
    delivery_usd: 6,
    store_delivery_usd: 0,
    delivery_actual_cost_usd: 3.5,
    delivery_actual_cost_count: 2,
    delivery_sale_count: 2,
    recognized_net_usd: 222,
    pending_revenue_usd: 18, not_paid_owed_usd: 18,
    recognized_tax_usd: 7,
    recognized_delivery_usd: 6,
    recognized_store_delivery_usd: 0,
    recognized_delivery_cost_usd: 3.5,
    refund_usd: 12,
    refund_paid_out_usd: 12,
  }
  const mappingDb = {
    prepare(sql) {
      const answerGet = () => {
        if (/FROM settings/.test(sql)) return { value: 'Sok Meng Shop' }
        if (/FROM shift_sessions/.test(sql)) return CLOSED
        if (/AS gross_sales_usd/.test(sql)) return kernelRow
        if (/AS cost_usd/.test(sql)) return { cost_usd: 120 }
        if (/AS returned_cost_usd/.test(sql)) return { returned_cost_usd: 0 }
        if (/AS item_discount_usd/.test(sql)) return { item_discount_usd: 5 }
        if (/AS cancelled/.test(sql)) return { invoices: 12, cancelled: 1, edited: 2 }
        // Refunds issued in the window, and courier payouts, each from its own
        // query -- distinct values so a crossed source shows on the line.
        if (/FROM returns/.test(sql)) return { usd: 12, khr: 0 }
        if (/delivery_actual_cost_khr/.test(sql)) return { usd: 3.5, khr: 0 }
        // The delivery-typed half of the fees (shiftDeliveryFeeExpenses, read
        // since H-io #2). None here: this stub's one fee is "Example expense";
        // the split itself is pinned by test-telegram-shift-delivery-split-pure.cjs.
        if (/fee_type, ''\) = 'delivery'/.test(sql)) return { usd: 0, khr: 0 }
        // The dated report's sale_items id band (salesAnalytics readReportSaleItems,
        // I4-4). This stub's .all() returns no item rows, so the band is empty too.
        if (/MIN\(si\.id\) AS lo, MAX\(si\.id\) AS hi/.test(sql)) return { lo: null, hi: null }
        throw new Error(`unexpected .get in the mapping stub:\n${sql}`)
      }
      return {
        async get(params) { void params; return answerGet() },
        async all(params) {
          void params
          if (/FROM shift_sessions/.test(sql)) return [CLOSED]
          if (/SUM\(SUM\(amount_usd\)\) OVER/.test(sql)) return [{label:'Example expense',usd:4,khr:0,overall_usd:4,overall_khr:0}]
          return []
        },
      }
    },
  }
  const mappingAnalyticsReal = loadReal('lib/salesAnalytics.ts', { './schemaProbe': schemaProbeReal,
    './db': { getDb: () => mappingDb },
    './removalLosses': loadReal('lib/removalLosses.ts'), './businessDateWindow': businessDateWindow,
    ...analyticsPrecision,
  })
  mappingTotalsCalls = 0
  const mappingAnalytics = {
    ...mappingAnalyticsReal,
    getSalesTotals: async () => { mappingTotalsCalls += 1; return { ...kernelRow } },
  }
  const wiredMapping = loadReal('lib/telegram.ts', { './schemaObjectProbe': require('./harness/schema_object_probe.cjs'),
    './lowStockSettings': lowStockStub,
    './db': { getDb: () => mappingDb },
    './businessDateWindow': businessDateWindow,
    './telegramLang': lang,
    './saleTotals': saleTotals,
    './nativeSaleChange': nativeSaleChange,
    './salesAnalytics': mappingAnalytics,
    './shiftReconciliation': reconciliationFor(() => mappingDb, mappingAnalytics),
  })
  return wiredMapping.telegramCommandReply({}, '/shift 04/09/2026', NOW)
}).then((reply) => {
  assert.ok(mappingTotalsCalls >= 1, 'the mapped figure oracle must be consumed through getSalesTotals')
  const mapped = reply.split('\n')
  const mappedValue = (english) => {
    const found = mapped.find((line) => line.trimStart().startsWith(`${lang.ROW_BULLET}${english}${SEP}`))
    assert.ok(found, `the report has no "${english}" line:\n${reply}`)
    return found.slice(found.indexOf(': ') + 2)
  }
  // A list row's label is either a lang.label() pair (deliveryCost) or a raw
  // DB row label (the expense query's own "Example expense"), so this takes
  // the already-rendered prefix rather than a TelegramLabelKey.
  const mappedRows = rowsOf(reply)
  const mappedBulletValue = (renderedPrefix) => {
    const prefix = `${lang.ROW_BULLET}${renderedPrefix}: `
    const found = mappedRows.find((row) => row.startsWith(prefix))
    assert.ok(found, `the report has no "${renderedPrefix}" list row:\n${reply}`)
    return found.slice(prefix.length)
  }
  const mappedSection = (key) => {
    const title = titleIndexOf(mappedRows, key)
    assert.ok(title >= 0, `the report has no "${key}" section:\n${reply}`)
    const next = mappedRows.findIndex((row, index) => index > title && isSectionTitle(row))
    return mappedRows.slice(title + 1, next < 0 ? mappedRows.length : next)
  }
  // Each of these is a DIFFERENT number, so a line reading from the wrong
  // kernel column cannot coincidentally match.
  assert.equal(mappedValue('Revenue'), '$210.00', 'revenue is recognized net sales minus refunds')
  // revenue 210 - cost 120 + delivery net (6 - 3.5) = 92.50, the kernel's own
  // profit definition. Asserted as a VALUE so a second profit rule invented
  // here would show up as a different number.
  assert.equal(mappedValue('Profit'), '$92.50', 'profit is the kernel definition, not one computed in the message')
  assert.equal(mappedBulletValue('Example expense'), '0៛ · $4.00', 'the per-expense bullet comes from the grouped query, by its own label')
  assert.equal(mappedValue('Still owed'), '$18.00', 'credit must read not_paid_owed_usd (owner, 21 Oct 2026), not the refund')
  assert.equal(mappedValue('Delivery fee'), '$6.00', 'the customer-paid delivery fee')
  assert.equal(mappedBulletValue(lang.label('deliveryCost')), '0៛ · $3.50', 'the courier money actually paid out')
  // 4.00 other + 3.50 courier, the two bullets above it.
  assert.equal(mappedSection('expenses').at(-1), lang.labeled('total', '0៛ · $7.50'), 'the section total is its own two bullets')
  assert.equal(mappedSection('invoices')[0], `${lang.ROW_BULLET}${lang.label('total')}: 12 · ${lang.label('cancelled')}: 1 · ${lang.label('edited')}: 2`)
  assert.equal(mappedValue('Opening cash'), '100,000៛ · $50.00', 'the registered opening cash is the shift row, both currencies')
  assert.equal(mappedValue('Closing cash'), '100,000៛ · $256.00', 'and the closing cash is the shift row too')
  // opening 50 + cash 0 - refunds 12 - expenses 4 - courier 3.50 = 30.50,
  // counted 256 -> +225.50. Riel: 100,000 in, 100,000 counted -> 0.
  assert.equal(mappedValue('Expected cash'), '105,000៛ · $40.50', 'expected cash includes the additional cash movement')
  assert.equal(mappedValue('Difference'), '−5,000៛ · +$215.50', 'the difference includes additional cash and the five other components this stub supplied')
  console.log('PASS sources: every figure reads the kernel column it claims, proved with distinct values end to end')
  console.log('OK test-shift-report-pure')
}).then(async () => {
  const sender = loadReal('lib/telegram.ts', { './schemaObjectProbe': require('./harness/schema_object_probe.cjs'),
    './db': { getDb: () => ({prepare:()=>({all:async()=>[
      {key:'telegram_chat_id',value:'123'}, {key:'telegram_automation_enabled',value:'1'},
    ]})}) },
    './businessDateWindow':businessDateWindow,'./telegramLang':lang,'./saleTotals':saleTotals,'./nativeSaleChange':nativeSaleChange,'./salesAnalytics':analytics,'./lowStockSettings':lowStockStub,
    './shiftReconciliation': shiftReconciliation,
  })
  const originalFetch=global.fetch; const sent=[]
  try {
    global.fetch=async(_url,options)=>{sent.push(JSON.parse(options.body));return {ok:true}}
    await sender.sendTelegramEvent({TELEGRAM_BOT_TOKEN:'local-test-only'}, {type:'sales',lines:Array.from({length:80},(_,i)=>`Line ${i} ${'ដារ៉ា'.repeat(20)}`)})
    assert.ok(sent.length>1)
    assert.ok(sent.every(part=>part.chat_id==='123'&&part.text.length>0&&part.text.length<=3900))
    assert.ok(sent.map(part=>part.text).join('').includes('Line 79'), 'last line must be sent, not truncated')
    global.fetch=async()=>({ok:false,status:429,text:async()=>''})
    await assert.rejects(sender.sendTelegramEvent({TELEGRAM_BOT_TOKEN:'local-test-only'}, {type:'sales',lines:['test']}), /429/)
    console.log('PASS Telegram sender: multiple bounded nonempty requests retain last line; rejected delivery is not reported as success; fetch stub only')
  } finally { global.fetch=originalFetch }
}).catch((error) => {
  console.error(error)
  process.exit(1)
})
