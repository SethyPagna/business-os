const productStockGuard = require('./harness/product_stock_guard.cjs')
// The Sep 6 2026 concision rules and the Sep 21 2026 sectioned layout, pinned
// as measurements rather than taste.
//
// The owner's Sep 6 review, verbatim: "for telegram message can be made more
// clearly, summary, less text, no explanation just arrange all reports more
// concise with breakdowns clearly. like i see shift report is so long, much
// more simpler so easy to understand at a glance" -- and, on the same
// message, "you didn't mention the registered cash dollar and khr in open vs
// end" -- and, on the credit figure, "just use credit ... instead of $-n ...
// just $n".
//
// On Sep 21 2026 the owner pasted the OLD POS's shift report as a LAYOUT
// reference -- information order only, never its wording or branding -- and
// said "Shift should look something like this... Of course. Khmer + english,
// option to choose one or the other language or both and both as default. In
// settings. just smarter and compact, same for other telegram report enough
// spacing and separations that it feels easy to read and clean, using
// dividers, numbered list, etc... title etc...".
//
// On Sep 23 2026 the shift sections lost their drawn rule and their number:
// "for shift instead of line. do ---------Invoices/វិក្កយបត្រ-------- use
// dash not line. and for inside each section do bullet points ·" (a hyphen
// section edge; CHANGED to `=` on 25 Sep 2026, unifying with every other
// report -- see telegramLang.ts SHIFT_SECTION_EDGE). Each section now opens
// with ONE line, `=====Invoices/វិក្កយបត្រ=====`, and every row inside it is
// a `·` row, the lists included. That line stays on one row: "for the header
// marks, make sure the line stays in one line/row. this means you can use
// less header marks if it pushes to next row for the telegram message" -- so
// `====Cash count/ការរាប់សាច់ប្រាក់====` (section 4b).
//
// The same day the top of the report took the owner's own sample:
// "🧑‍💼 Shift report/របាយការណ៍វេន: Open/បើក · 22/09/2026", "Open/បើក:
// 22/09/2026 08:07", "Close/បិទ: N/A", "Shop/ហាង: Leang Cosmetics",
// "Cashier/អ្នកគិតប្រាក់: Za", "ID សម្គាល់: S-20260922-0807-Za", and "also
// for open khmer just call បើក". A colon after the title, then Open, Close,
// Shop, Cashier and ID; the From and To rows are gone.
//
// What this file checks, each one of which the PRE-REDESIGN report fails:
//
//   1. A HARD LINE CAP. A shift with sales, both discount cuts, expenses, a
//      delivery cost, a refund, credit, a payment-method breakdown and a
//      courier breakdown must render in <= 38 lines. The pre-Sep-6 report
//      rendered a smaller fixture in 55.
//   2. THE EXACT LINES of the busy fixture, in all THREE language modes --
//      'both', 'en' and 'km' -- so "compact" cannot be met by deleting
//      figures the owner asked for, and a language mode cannot be met by
//      cutting a finished string in half (values contain " / " too).
//   3. THE STABLE SHAPE. An open shift, a cancelled shift and a shift that
//      took nothing still print the same six sections, in the same order,
//      with an empty section marked rather than missing.
//   4. THE ABSENCES. The verbose lines the owner called "so long" are named
//      one by one and must not come back: the five-part drawer formula, the
//      two assumption sentences, the itemised cost/average/discount-split
//      rows, "Unpaid credit", and any "shortage"/"must match" wording.
//
// Pure: it loads the REAL lib/telegram.ts and lib/telegramLang.ts with the D1
// handle stubbed, and renders both the shift report and the day summary
// without a database.
//
// Run (from cloudflare/): node scripts/test-telegram-shift-report-pure.cjs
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

const noDb = { getDb: () => { throw new Error('no DB in this test') } }
const businessDateWindow = loadReal('lib/businessDateWindow.ts')
const telegramLang = loadReal('lib/telegramLang.ts')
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
const nativeSaleChange = loadReal('lib/nativeSaleChange.ts', { './financialPrecision': financialPrecision, './saleTotals': saleTotals })
const schemaProbeReal = loadReal('lib/schemaProbe.ts')
const salesAnalytics = loadReal('lib/salesAnalytics.ts', { './saleStatusResolution': require('./harness/sale_status_resolution.cjs'), './schemaProbe': schemaProbeReal, './db': noDb, './removalLosses': loadReal('lib/removalLosses.ts'), './businessDateWindow': businessDateWindow, ...analyticsPrecision })
const lowStockRule = loadReal('lib/lowStockSettings.ts', { './db': noDb })
const lowStockStub = { ...lowStockRule, loadLowStockConfig: async () => lowStockRule.DEFAULT_LOW_STOCK_CONFIG }
// The drawer arithmetic is the REAL shared one (lib/shiftReconciliation.ts):
// the report must not grow a private second formula for the Difference line.
const shiftReconciliation = loadReal('lib/shiftReconciliation.ts', { './saleStatusResolution': require('./harness/sale_status_resolution.cjs'),
  './db': noDb, './salesAnalytics': salesAnalytics, './nativeSaleChange': nativeSaleChange,
  './paymentMethodRegistry': loadReal('lib/paymentMethodRegistry.ts'),
})
const telegram = loadReal('lib/telegram.ts', { './schemaObjectProbe': require('./harness/schema_object_probe.cjs'),
  './lowStockSettings': lowStockStub, './db': noDb, './businessDateWindow': businessDateWindow,
  './telegramLang': telegramLang, './salesAnalytics': salesAnalytics, './saleTotals': saleTotals,
  './nativeSaleChange': nativeSaleChange, './shiftReconciliation': shiftReconciliation,
})

let passed = 0
const check = (label, cond, detail) => { assert.ok(cond, detail ? `${label}\n${detail}` : label); passed += 1; console.log(`PASS ${label}`) }

const SEP = telegramLang.BILINGUAL_SEPARATOR
// The riel SIGN is Khmer script but it is a currency symbol, not a word: it
// stays in every language mode, so a "does this line carry Khmer TEXT" probe
// has to take it out first or an English-only report looks bilingual.
const KHMER = /[ក-៿]/
const khmerText = (value) => KHMER.test(String(value).replace(/៛/g, ''))
const RULE = '━'.repeat(18)
// A section title line: its name between two `=` marks. Originally the shift
// report's own family drew plain hyphen-minus edges (Sep 23 2026) while every
// OTHER report used `=`; CHANGED 25 Sep 2026 so every report -- the shift
// report included -- shares the one glyph (telegramLang.ts's
// SHIFT_SECTION_EDGE now equals REPORT_SECTION_EDGE). SHIFT_TITLE is kept as
// its own name, identical to REPORT_TITLE, so the rest of this file's
// two-pattern plumbing needs no further change. Five marks a side, or fewer
// when five would push the title onto a second row (owner, Sep 23 2026: "for
// the header marks, make sure the line stays in one line/row. this means you
// can use less header marks if it pushes to next row for the telegram
// message") -- and never none, and never a different count on each side.
// Spelled out, like the exact arrays below, so the checks judge the text the
// chat receives.
const REPORT_TITLE = /^(={1,5})([^=](?:.*[^=])?)(={1,5})$/
const SHIFT_TITLE = REPORT_TITLE
/** `[marks a side, name]` when `line` is a section title of that family. */
const titleParts = (line, pattern) => {
  const match = String(line).match(pattern)
  return match && match[1] === match[3] ? [match[1].length, match[2]] : null
}
const isShiftSection = (line) => titleParts(line, SHIFT_TITLE) !== null
const isReportSection = (line) => titleParts(line, REPORT_TITLE) !== null

/** Render one message in one language mode, then put the mode back. */
const render = (mode, build) => {
  const previous = telegramLang.getTelegramLanguage()
  telegramLang.setTelegramLanguage(mode)
  try { return build() } finally { telegramLang.setTelegramLanguage(previous) }
}

// ---- the fixture -----------------------------------------------------------
// A busy but ordinary closed shift: sales, both discount cuts, a profit, an
// expense in both currencies, a recorded courier payout, a refund, unpaid
// credit, two payment methods, one courier and both halves of the cash count.
// Every optional block is therefore ON, which is what makes the line cap below
// a real ceiling rather than a best case.
const shift = {
  shift_code: 'S-0906-01', scope_mode: 'per_account', user_id: 7, user_name: 'Za',
  branch_id: 1, branch_name: 'Shop', business_date: '2026-09-06',
  opened_at: '2026-09-06T01:15:00.000Z', opening_float_usd: 50, opening_float_khr: 100000,
  closed_at: '2026-09-06T13:02:00.000Z', closing_counted_usd: 182.5, closing_counted_khr: 240000,
  cancelled_at: null, cancelled_by_user_name: null, cancel_reason: null,
}
const figures = {
  invoices: 24, cancelled: 1, edited: 2,
  revenueUsd: 486.25, profitUsd: 142.6,
  itemDiscountUsd: 12.4, invoiceDiscountUsd: 5, grossSalesUsd: 503.65,
  deliveryFeeUsd: 12, deliveryCostUsd: 7.5, deliveryCostRecorded: 3,
  refundUsd: 15, creditUsd: 38,
  otherExpenseUsd: 9.5, otherExpenseKhr: 20000,
  cash: { usd: 160, khr: 160000, needsReview: false },
  paymentMethods: [{ method: 'Cash', count: 18, usd: 300 }, { method: 'ABA', count: 6, usd: 186.25 }],
  deliveries: [{ name: 'Grab', count: 3, feeUsd: 12, costUsd: 7.5 }],
  expenseDetails: [{ label: 'Rent', usd: 9.5, khr: 20000 }],
}
const NOW = Date.parse('2026-09-06T14:00:00.000Z')
const report = render('both', () => telegram.formatShiftReport('Sunrise Mart', shift, figures, NOW))
const lines = report.split('\n')
// A row too wide for a phone continues on the hanging indent (Sep 23 2026).
// It is still ONE row, so the at-a-glance measures below count rows -- what
// they counted when every row was one line.
const rowsOf = (text) => text.split('\n').filter((line) => !line.startsWith(telegramLang.HANGING_INDENT))

// ---- 1. the line cap -------------------------------------------------------
// The cap moved from 28 to 38 on Sep 21 2026 with the two breakdown sections
// and the two discount rows the owner's reference reinstated, and from 38 to
// 32 on Sep 23 2026, when the six drawn rules came off the sections (their
// titles are one dashed line each now), and from 32 to 33 on 13 Oct 2026, when
// the Added cash row became a permanent row of the Cash count
// section (owner: "we have the opening closing and additional used"). It is
// still a ceiling with the same one row of slack: this fixture, with every
// optional block on, renders in 32.
check(`the shift report stays at a glance (${rowsOf(report).length} rows, cap 33)`,
  rowsOf(report).length <= 33, report)
check('and the fixture really is a busy shift, not a quiet one',
  figures.invoices > 20 && figures.creditUsd > 0 && figures.refundUsd > 0
  && figures.deliveryCostRecorded > 0 && figures.otherExpenseKhr > 0
  && figures.paymentMethods.length > 1 && figures.deliveries.length > 0)
// Measured on the ENGLISH rendering: a bilingual line legitimately carries two
// labels, so counting words on it would measure the language pairing rather
// than prose. Prose would show up in either mode; this one is unambiguous.
const englishReport = render('en', () => telegram.formatShiftReport('Sunrise Mart', shift, figures, NOW))
check('no line is a sentence -- the longest is a label and a figure',
  englishReport.split('\n').every((line) => line.trim().split(' ').length <= 12),
  englishReport.split('\n').filter((line) => line.trim().split(' ').length > 12).join('\n'))

// ---- 2. the exact lines, in all three modes --------------------------------
assert.deepEqual(lines, [
  // The TITLE carries the state, the way the owner's reference does
  // ("Shift Report - Open or Closed"), then the business day -- after a
  // colon since Sep 23 2026. Then the owner's Sep 23 identity block: the
  // shift's two moments, the shop, the cashier and the id, in that order.
  '🧑‍💼 Shift report/របាយការណ៍វេន: Closed/បិទ · 06/09/2026',
  '· Open/បើក: 06/09/2026 08:15',
  '· Close/បិទ: 06/09/2026 20:02',
  '· Shop/ហាង: Sunrise Mart',
  '· Cashier/អ្នកគិតប្រាក់: Za',
  // The shift ID is the ONE label with no slash at all -- owner, 25 Sep
  // 2026: "`ID / សម្គាល់` becomes `ID សម្គាល់` (no slash)".
  '· ID សម្គាល់: S-0906-01',
  // Sep 23 2026: ONE section-header line opens each section -- no drawn rule
  // above it and no number in front of it. Since 25 Sep 2026 it is `=`, the
  // same glyph as every other report ("`====Title/ខ្មែរ====`, 4-5 marks a
  // side"), not a dash.
  '=====Invoices/វិក្កយបត្រ=====',
  '· Total/សរុប: 24 · Cancelled/បានបោះបង់: 1 · Edited/បានកែប្រែ: 2',
  '=====Sales/ការលក់=====',
  '· Revenue/ចំណូល: $486.25',
  '· Discount on items/ការបញ្ចុះតម្លៃលើទំនិញ: $12.40',
  '· Discount on invoices/ការបញ្ចុះតម្លៃលើវិក្កយបត្រ: $5.00',
  '· Gross sales/ការលក់សរុប: $503.65',
  '· Profit/ចំណេញ: $142.60',
  '· Delivery fee/ថ្លៃដឹក: $12.00',
  // POSITIVE, and the owner's own word. Never $-38.00, and never taken off
  // the Revenue or Profit lines above it.
  '· Still owed/ប្រាក់នៅជំពាក់: $38.00',
  '· Refunds/ការសងប្រាក់: $15.00',
  // The gap the owner named: registered opening and closing cash, both
  // currencies, then the expected drawer and ONE difference line. Four marks
  // a side, not five: five would push this title onto a second row (owner,
  // Sep 23 2026: "you can use less header marks if it pushes to next row").
  '====Cash count/ការរាប់សាច់ប្រាក់====',
  '· Opening cash/សាច់ប្រាក់ដើមវេន: 100,000៛ · $50.00',
  // Always a row, in the order the drawer moves (opening -> additional ->
  // closing; owner, 14 Sep 2026), even at zero: this fixture added no change,
  // and the message says so instead of leaving the line out (owner, 13 Oct
  // 2026: "for the shift i don't see additional used in telegram").
  '· Added cash/សាច់ប្រាក់បន្ថែម: 0៛ · $0.00',
  '· Closing cash/សាច់ប្រាក់បិទវេន: 240,000៛ · $182.50',
  '· Expected cash/សាច់ប្រាក់ត្រូវមាន: 240,000៛ · $178.00',
  '· Difference/ភាពខុសគ្នា: 0៛ · +$4.50',
  // Every row inside a section is a `·` row, the lists included (Sep 23
  // 2026: "for inside each section do bullet points ·"). No em dash anywhere
  // (owner, 25 Sep 2026): "name: count · money", a colon glued to the name.
  '=====Payment methods/វិធីទូទាត់=====',
  '· Cash: 18 · $300.0000',
  '· ABA: 6 · $186.2500',
  '=====Delivery/ការដឹកជញ្ជូន=====',
  // Sep 23 2026: a row too wide for a phone continues on the hanging indent.
  '· Grab: 3 · $12.0000 fee/ថ្លៃដឹក',
  `${telegramLang.HANGING_INDENT}· $7.5000 cost/ថ្លៃដើម`,
  // The courier payout is a ROW here, not just a figure inside the total:
  // the rows and the Total have to add up on the reader's own screen.
  '=====Expenses/ចំណាយ=====',
  '· Actual delivery cost/ថ្លៃដឹកដើម:',
  `${telegramLang.HANGING_INDENT}0៛ · $7.50`,
  '· Rent: 20,000៛ · $9.50',
  '· Total/សរុប: 20,000៛ · $17.00',
], report)
check('the exact owner sequence renders: title, identity, six `=====` sections', true)

// The Expenses total IS its two bullets, not a third figure: 9.50 + 7.50.
check('the Expenses total is exactly its two bullet rows',
  Math.round((figures.otherExpenseUsd + figures.deliveryCostUsd) * 100) / 100 === 17)
// One difference line, and it is a fact, not a verdict.
const difference = lines.filter((line) => line.startsWith('· Difference'))
check('there is exactly one difference line and it never calls the till short',
  difference.length === 1 && !/shortage|short|must match|expected to match/i.test(report), report)
// Reinstated Sep 21 2026 -- but still ONE line, not a per-return breakdown.
check('refunds are stated once, in the Sales section',
  lines.filter((line) => line.startsWith('· Refunds')).length === 1, report)

// --- 'en': the English report, with no Khmer word anywhere ------------------
assert.deepEqual(englishReport.split('\n'), [
  '🧑‍💼 Shift report: Closed · 06/09/2026',
  '· Open: 06/09/2026 08:15',
  '· Close: 06/09/2026 20:02',
  '· Shop: Sunrise Mart',
  '· Cashier: Za',
  '· ID: S-0906-01',
  '=====Invoices=====',
  '· Total: 24 · Cancelled: 1 · Edited: 2',
  '=====Sales=====',
  '· Revenue: $486.25',
  '· Discount on items: $12.40',
  '· Discount on invoices: $5.00',
  '· Gross sales: $503.65',
  '· Profit: $142.60',
  '· Delivery fee: $12.00',
  '· Still owed: $38.00',
  '· Refunds: $15.00',
  '=====Cash count=====',
  '· Opening cash: 100,000៛ · $50.00',
  '· Added cash: 0៛ · $0.00',
  '· Closing cash: 240,000៛ · $182.50',
  '· Expected cash: 240,000៛ · $178.00',
  '· Difference: 0៛ · +$4.50',
  '=====Payment methods=====',
  '· Cash: 18 · $300.0000',
  '· ABA: 6 · $186.2500',
  '=====Delivery=====',
  // 4-place courier figures (owner, 13 Oct 2026) no longer fit on the name's
  // row, so the figures continue on the hanging indent.
  '· Grab:',
  `${telegramLang.HANGING_INDENT}3 · $12.0000 fee · $7.5000 cost`,
  '=====Expenses=====',
  '· Actual delivery cost: 0៛ · $7.50',
  '· Rent: 20,000៛ · $9.50',
  '· Total: 20,000៛ · $17.00',
], englishReport)
check('the \'en\' mode report carries no Khmer word at all (the riel sign is a symbol, not a word)',
  !khmerText(englishReport), englishReport)

// --- 'km': the Khmer report. Values -- money, dates, the shop name, a
// payment method, a courier, an expense label -- are DATA and are never
// translated; only the label side changes.
const khmerReport = render('km', () => telegram.formatShiftReport('Sunrise Mart', shift, figures, NOW))
assert.deepEqual(khmerReport.split('\n'), [
  '🧑‍💼 របាយការណ៍វេន: បិទ · 06/09/2026',
  '· បើក: 06/09/2026 08:15',
  '· បិទ: 06/09/2026 20:02',
  '· ហាង: Sunrise Mart',
  '· អ្នកគិតប្រាក់: Za',
  '· សម្គាល់: S-0906-01',
  '=====វិក្កយបត្រ=====',
  '· សរុប: 24 · បានបោះបង់: 1 · បានកែប្រែ: 2',
  '=====ការលក់=====',
  '· ចំណូល: $486.25',
  '· ការបញ្ចុះតម្លៃលើទំនិញ: $12.40',
  '· ការបញ្ចុះតម្លៃលើវិក្កយបត្រ: $5.00',
  '· ការលក់សរុប: $503.65',
  '· ចំណេញ: $142.60',
  '· ថ្លៃដឹក: $12.00',
  '· ប្រាក់នៅជំពាក់: $38.00',
  '· ការសងប្រាក់: $15.00',
  '=====ការរាប់សាច់ប្រាក់=====',
  '· សាច់ប្រាក់ដើមវេន: 100,000៛ · $50.00',
  '· សាច់ប្រាក់បន្ថែម: 0៛ · $0.00',
  '· សាច់ប្រាក់បិទវេន: 240,000៛ · $182.50',
  '· សាច់ប្រាក់ត្រូវមាន: 240,000៛ · $178.00',
  '· ភាពខុសគ្នា: 0៛ · +$4.50',
  '=====វិធីទូទាត់=====',
  '· Cash: 18 · $300.0000',
  '· ABA: 6 · $186.2500',
  '=====ការដឹកជញ្ជូន=====',
  '· Grab: 3 · $12.0000 ថ្លៃដឹក',
  `${telegramLang.HANGING_INDENT}· $7.5000 ថ្លៃដើម`,
  '=====ចំណាយ=====',
  '· ថ្លៃដឹកដើម: 0៛ · $7.50',
  '· Rent: 20,000៛ · $9.50',
  '· សរុប: 20,000៛ · $17.00',
], khmerReport)
// A label position is everything before the first ': '. Product names,
// payment methods and couriers live on list rows too (`· name: figure`,
// same colon since the Sep 25 2026 em-dash removal) but their "label" is
// caller-supplied DATA -- a payment method, courier or expense name -- never
// translated, so those rows are excluded from the English-word sweep below.
const KHMER_DATA_ROW_NAMES = new Set(['Cash', 'ABA', 'Grab', 'Rent'])
const khmerLabelPositions = khmerReport.split('\n')
  .filter((line) => line.includes(': '))
  .map((line) => line.slice(0, line.indexOf(': ')).replace(/^· /, ''))
  .filter((labelPart) => !KHMER_DATA_ROW_NAMES.has(labelPart))
check(`no English word survives on a label position in 'km' mode (${khmerLabelPositions.length} labels)`,
  khmerLabelPositions.every((labelPart) => !/[A-Za-z]/.test(labelPart)),
  khmerLabelPositions.filter((labelPart) => /[A-Za-z]/.test(labelPart)).join('\n'))
check('...while the VALUES are untouched in every mode',
  khmerReport.includes('Sunrise Mart') && khmerReport.includes('· Cash: 18 · $300.0000')
  && khmerReport.includes('· Rent: 20,000៛ · $9.50'), khmerReport)
// Every mode is the SAME report: same number of rows, same section titles in
// the same places. That is what "one message, three renderings" means.
const titlePositions = (text) => rowsOf(text).map((line, index) => (isShiftSection(line) ? index : -1)).filter((index) => index >= 0)
check('all three modes render the same row count and the same section-title positions',
  rowsOf(report).length === rowsOf(englishReport).length && rowsOf(report).length === rowsOf(khmerReport).length
  && titlePositions(report).length === 6
  && JSON.stringify(titlePositions(report)) === JSON.stringify(titlePositions(englishReport))
  && JSON.stringify(titlePositions(report)) === JSON.stringify(titlePositions(khmerReport)))
check('the one exported mark is the plain equals sign the section titles carry (unified 25 Sep 2026)',
  telegramLang.SHIFT_SECTION_EDGE === '=')
// Sep 23 2026, in every mode: no drawn rule, no numbered title, no `•` row.
// The owner asked for dashes instead of the line and `·` inside the sections
// (unified to `=` on 25 Sep 2026 so a section title never wraps to a second
// row), and a language mode is not allowed to keep the old shape.
for (const [mode, text] of [['both', report], ['en', englishReport], ['km', khmerReport]]) {
  const rendered = text.split('\n')
  check(`'${mode}': the sections open with a marked title, never a rule or a number, and hold only · rows`,
    !rendered.includes(RULE) && !rendered.some((line) => /^\d+\.\s/.test(line)) && !text.includes('•')
    && rendered.slice(1).every((line) => isShiftSection(line) || line.startsWith('· ') || line.startsWith(telegramLang.HANGING_INDENT)), text)
}
// The mode is a module-level variable; leaving it set would poison the next
// message. render() restores it, and this is the check that says so.
check('rendering in another mode does not change the default',
  telegramLang.getTelegramLanguage() === 'both'
  && telegram.formatShiftReport('Sunrise Mart', shift, figures, NOW) === report)
// Unknown settings values fall back to the bilingual default rather than
// blanking a report.
check('an unknown or empty language setting falls back to both',
  render('klingon', () => telegram.formatShiftReport('Sunrise Mart', shift, figures, NOW)) === report
  && render('', () => telegram.formatShiftReport('Sunrise Mart', shift, figures, NOW)) === report)

// ---- 3. the shape is stable across shift states ----------------------------
const sectionTitles = (text) => text.split('\n').filter(isShiftSection)
const SIX_SECTIONS = [
  '=====Invoices/វិក្កយបត្រ=====', '=====Sales/ការលក់=====', '====Cash count/ការរាប់សាច់ប្រាក់====',
  '=====Payment methods/វិធីទូទាត់=====', '=====Delivery/ការដឹកជញ្ជូន=====', '=====Expenses/ចំណាយ=====',
]
assert.deepEqual(sectionTitles(report), SIX_SECTIONS, report)

// An OPEN shift has taken no closing count, so it shows the opening half and
// no difference at all -- printing one would read as a missing-cash alarm on
// every till still trading. The title says it: `Open/បើក` since Sep 23
// 2026 ("also for open khmer just call បើក"), never the longer កំពុងបើក.
const openShift = { ...shift, closed_at: null, closing_counted_usd: null, closing_counted_khr: null }
const openReport = render('both', () => telegram.formatShiftReport('Sunrise Mart', openShift, figures, NOW))
assert.deepEqual(sectionTitles(openReport), SIX_SECTIONS, openReport)
check('an open shift shows the opening count and no difference against a count nobody took',
  openReport.startsWith('🧑‍💼 Shift report/របាយការណ៍វេន: Open/បើក · 06/09/2026')
  && !openReport.includes('កំពុងបើក')
  && openReport.includes('· Opening cash/សាច់ប្រាក់ដើមវេន: 100,000៛ · $50.00')
  && !openReport.includes('Closing cash')
  && !openReport.includes('Difference'), openReport)
// A CLOSED shift's title takes the short Khmer too (Sep 24 2026), like the
// open shift's `បើក`: the Close row's own word, `បិទ`, never the longer
// បានបិទ -- read from the Close row's label, so the two cannot drift apart.
const closeKhmer = render('km', () => telegramLang.label('close'))
check(`a closed shift's title says Closed / ${closeKhmer}, the Close row's Khmer, in every mode, and nothing says បានបិទ`,
  closeKhmer === 'បិទ'
  && report.split('\n')[0] === `🧑‍💼 Shift report/របាយការណ៍វេន: Closed/${closeKhmer} · 06/09/2026`
  && englishReport.split('\n')[0] === '🧑‍💼 Shift report: Closed · 06/09/2026'
  && khmerReport.split('\n')[0] === `🧑‍💼 របាយការណ៍វេន: ${closeKhmer} · 06/09/2026`
  && khmerReport.split('\n').includes(`· ${closeKhmer}: 06/09/2026 20:02`)
  && ![report, englishReport, khmerReport].some((text) => text.includes('បានបិទ')), `${report}\n${khmerReport}`)
// FIXED Sep 22 2026, KEPT by the Sep 23 layout. The end of the window used to
// print `formatBusinessDateTime(now)`, which on a shift opened minutes ago
// rendered IDENTICAL to its start -- a window that reads as zero minutes
// long, which is what the owner pasted -- and on a long one rendered a
// closing time that never happened. An open shift's Close row says `N/A`
// (the owner's sample), so it cannot be misread as a timestamp at all.
check('an open shift says N/A on its Close row instead of a closing time that never happened',
  openReport.split('\n').includes('· Close/បិទ: N/A')
  && !/^· Close\/បិទ: \d/m.test(openReport), openReport)
// The defect in its own right: a shift opened one minute ago must not print
// the same value on both of its moments.
const justOpened = render('both', () => telegram.formatShiftReport('Sunrise Mart', { ...openShift, opened_at: '2026-09-06T13:59:00.000Z' }, figures, NOW))
const momentValues = justOpened.split('\n').filter((line) => /^· (Open|Close)\//.test(line)).map((line) => line.slice(line.indexOf(': ') + 2))
check('the Open and Close values of a just-opened shift are never the same',
  momentValues.length === 2 && momentValues[0] === '06/09/2026 20:59' && momentValues[1] !== momentValues[0], justOpened)
// A CLOSED shift still prints its real closing timestamp -- the N/A is scoped
// to the open case and nothing else.
check('a closed shift still prints its real closing time',
  report.split('\n').includes('· Close/បិទ: 06/09/2026 20:02'), report)
// From and To are RETIRED (Sep 23 2026), in every mode and every state: the
// shift's two moments are Open and Close now, and a second pair beside them
// would be the same fact twice.
for (const [mode, text] of [['both', report], ['en', englishReport], ['km', khmerReport], ['both, open', openReport]]) {
  check(`'${mode}': no From or To row, and the title takes a colon, never a dash`,
    !/^· (From|To|ពី|ទៅ)( \/|:)/m.test(text) && !text.split('\n')[0].includes(' — '), text)
}

// The owner's own Sep 23 2026 sample, line for line: the same shop, day,
// times, cashier and id, in the same order. (Single spaces where the sample
// has doubles, and a `/` on the ID row like every other pair -- both are
// typing in the sample, not layout.)
const ownerSample = render('both', () => telegram.formatShiftReport('Leang Cosmetics', {
  ...openShift, shift_code: 'S-20260922-0807-Za', business_date: '2026-09-22', opened_at: '2026-09-22T01:07:00.000Z',
}, figures, Date.parse('2026-09-22T03:00:00.000Z')))
assert.deepEqual(ownerSample.split('\n').slice(0, 7), [
  '🧑‍💼 Shift report/របាយការណ៍វេន: Open/បើក · 22/09/2026',
  '· Open/បើក: 22/09/2026 08:07',
  '· Close/បិទ: N/A',
  '· Shop/ហាង: Leang Cosmetics',
  '· Cashier/អ្នកគិតប្រាក់: Za',
  '· ID សម្គាល់: S-20260922-0807-Za',
  '=====Invoices/វិក្កយបត្រ=====',
], ownerSample)
check('the owner\'s Sep 23 2026 sample renders line for line', true)
// The ID row keeps 80 CHARACTERS (40 until Sep 23 2026). The sample's id
// carries the cashier's name after the time; the new ids keep up to 24
// characters of it and add `-2` when one cashier opens twice in a minute, and
// an id cut short is one nobody can search for. A character is a code point,
// never a UTF-16 unit: an emoji is two units, and 24 of them used to lose the
// suffix and end on half an emoji.
const idRowOf = (code) => render('both', () => telegram.formatShiftReport('Sunrise Mart', { ...shift, shift_code: code }, figures, NOW))
  .split('\n').find((line) => line.startsWith(telegramLang.labeled('shift', ''))) || '(no ID row)'
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
for (const code of [
  `S-20260922-0807-${'😀'.repeat(24)}-2`,
  'S-20260922-0807-សុខ-ដារ៉ា',
  'S-20260922-0807-Sok-Dara-2',
]) {
  check(`the ID row carries ${code} whole`, idRowOf(code) === telegramLang.labeled('shift', code), idRowOf(code))
}
// Still a cap: a longer code stops at 80 characters, and the cut falls
// between two of them even when every one is two units wide.
const longCode = `S-20260922-0807-${'😀'.repeat(70)}`
check('a code longer than 80 characters stops at 80, never inside an emoji',
  Array.from(longCode).length > 80 && idRowOf(longCode) === telegramLang.labeled('shift', Array.from(longCode).slice(0, 80).join(''))
  && !LONE_SURROGATE.test(idRowOf(longCode)), idRowOf(longCode))
const longLatin = `S-20260922-0807-${'Sokunthearith'.repeat(7)}`
check('a long Latin code stops at 80 characters too',
  longLatin.length > 80 && idRowOf(longLatin) === telegramLang.labeled('shift', longLatin.slice(0, 80)), idRowOf(longLatin))

const partiallyRegistered = render('both', () => telegram.formatShiftReport('Sunrise Mart', {
  ...openShift, opening_float_usd: null, opening_float_khr: 0,
}, figures, NOW))
check('blank opening cash stays unknown while explicit zero stays measured',
  partiallyRegistered.includes('Opening cash/សាច់ប្រាក់ដើមវេន: 0៛ · N/A'), partiallyRegistered)

// A cancelled shift is terminal, and says when, by whom and why it was
// cancelled. The state is in the title; the three provenance rows sit under
// the identity block. A shift cancelled while OPEN was never closed, so its
// Close row says N/A like any open shift's and the cancellation time has its
// own row -- it used to ride on the retired To row.
const cancelledReport = render('both', () => telegram.formatShiftReport('Sunrise Mart', {
  ...openShift, cancelled_at: '2026-09-06T04:30:00.000Z',
  cancelled_by_user_name: 'Manager', cancel_reason: 'Duplicate opening',
}, figures, NOW))
assert.deepEqual(sectionTitles(cancelledReport), SIX_SECTIONS, cancelledReport)
assert.deepEqual(cancelledReport.split('\n').slice(0, 10), [
  '🧑‍💼 Shift report/របាយការណ៍វេន: Cancelled/បានបោះបង់ · 06/09/2026',
  '· Open/បើក: 06/09/2026 08:15',
  '· Close/បិទ: N/A',
  '· Shop/ហាង: Sunrise Mart',
  '· Cashier/អ្នកគិតប្រាក់: Za',
  '· ID សម្គាល់: S-0906-01',
  '· Cancelled at/បោះបង់នៅ: 06/09/2026 11:30',
  '· Cancelled by/បោះបង់ដោយ: Manager',
  '· Reason/មូលហេតុ: Duplicate opening',
  '=====Invoices/វិក្កយបត្រ=====',
], cancelledReport)
check('a cancelled shift names the state in the title and keeps its when/by/reason rows', true)

// A quiet shift drops every zero line but still states the two totals the shop
// always wants -- a $0.00 day is a fact, not a blank -- and still prints all
// six sections, the empty ones marked. The owner's reference shows every
// section even when the shop took nothing.
const quiet = render('both', () => telegram.formatShiftReport('Sunrise Mart', { ...openShift, opening_float_usd: 0, opening_float_khr: 0 }, {
  invoices: 0, cancelled: 0, edited: 0, revenueUsd: 0, profitUsd: 0,
  deliveryFeeUsd: 0, deliveryCostUsd: 0, deliveryCostRecorded: 0,
  refundUsd: 0, creditUsd: 0, otherExpenseUsd: 0, otherExpenseKhr: 0,
  cash: { usd: 0, khr: 0, needsReview: false },
}, NOW))
assert.deepEqual(quiet.split('\n'), [
  '🧑‍💼 Shift report/របាយការណ៍វេន: Open/បើក · 06/09/2026',
  '· Open/បើក: 06/09/2026 08:15',
  '· Close/បិទ: N/A',
  '· Shop/ហាង: Sunrise Mart',
  '· Cashier/អ្នកគិតប្រាក់: Za',
  '· ID សម្គាល់: S-0906-01',
  '=====Invoices/វិក្កយបត្រ=====',
  '· Total/សរុប: 0',
  '=====Sales/ការលក់=====',
  // A shift that took nothing prints $0.00 and NOTHING in riel. The owner's
  // Sep 22 2026 paste showed `Revenue: $0.00 · 000៛` -- a riel figure with no
  // value, and a zero-padding no formatter in lib/telegram.ts produces. These
  // two rows are USD-only by construction; pinned here so an edit that adds a
  // riel equivalent has to face the zero case first.
  '· Revenue/ចំណូល: $0.00',
  '· Profit/ចំណេញ: $0.00',
  '====Cash count/ការរាប់សាច់ប្រាក់====',
  '· Opening cash/សាច់ប្រាក់ដើមវេន: 0៛',
  '· Added cash/សាច់ប្រាក់បន្ថែម: 0៛',
  '· Expected cash/សាច់ប្រាក់ត្រូវមាន: 0៛',
  '=====Payment methods/វិធីទូទាត់=====',
  // `N/A` since Sep 22 2026 (owner: "show n/a"). The bare `—` it replaced
  // read as a value that failed to render rather than as "nothing here".
  '· N/A',
  '=====Delivery/ការដឹកជញ្ជូន=====',
  '· N/A',
  '=====Expenses/ចំណាយ=====',
  '· N/A',
], quiet)
check(`a shift that took nothing keeps all six sections and marks the empty ones (${quiet.split('\n').length} lines)`,
  !quiet.includes('Still owed') && !quiet.includes('Delivery fee') && !quiet.includes('Refunds')
  && !quiet.includes('Cancelled') && !quiet.includes('Edited'), quiet)
check('the retired em-dash empty marker is gone from every section',
  !quiet.split('\n').includes('—') && quiet.split('\n').filter((line) => line === '· N/A').length === 3, quiet)
check('a zero row carries no empty riel figure',
  !/^· (Revenue|Profit)[^\n]*៛/m.test(quiet), quiet)

// An unrecorded courier cost is NULL, never $0.00 (deliveryActualCostExpr), so
// a courier with no payout recorded shows the fee alone rather than claiming
// the courier worked for free.
const noCourierCost = render('both', () => telegram.formatShiftReport('Sunrise Mart', shift, {
  ...figures, deliveries: [{ name: 'Grab', count: 3, feeUsd: 12, costUsd: 0 }],
}, NOW))
check('a courier with no recorded payout shows no $0.00 cost tail',
  noCourierCost.includes('· Grab: 3 · $12.0000 fee/ថ្លៃដឹក')
  && !noCourierCost.includes('$0.00 cost'), noCourierCost)

// p5/losses (Sep 15 2026, owner: "i see the report says row removed has 1 no
// cost price. this is impossible find issue and fix"): the Loss line's
// unvalued-count suffix must survive into the KHMER rendering too, not just
// the English one -- a regression that stripped it on one language path would
// slip through a check that only ever read the English text.
const lossFigures = { ...figures, removalLossUsd: 12.5, removalLossUnvaluedUnits: 1 }
const lossEn = render('en', () => telegram.formatShiftReport('Sunrise Mart', shift, lossFigures, NOW))
const lossKm = render('km', () => telegram.formatShiftReport('Sunrise Mart', shift, lossFigures, NOW))
check('the shift report Loss line says how many pieces have no cost, in English',
  lossEn.split('\n').includes('· Loss: $12.50, 1 pc without a cost'), lossEn)
check('...and the same words stand in the Khmer rendering of the same line',
  lossKm.split('\n').includes('· ខាតបង់: $12.50, 1 ឯកតាគ្មានថ្លៃដើម'), lossKm)
// Loss sits directly below Not Paid, the owner's "also add one row below
// unpaid in reports as well".
const lossBoth = render('both', () => telegram.formatShiftReport('Sunrise Mart', shift, lossFigures, NOW)).split('\n')
check('and Loss sits directly below Not Paid',
  lossBoth.findIndex((line) => line.startsWith('· Loss')) === lossBoth.findIndex((line) => line.startsWith('· Still owed')) + 1, lossBoth.join('\n'))

// The 8-row cap with an "Other" fold is applied in shiftFigures (it needs the
// kernel rows), so the formatter is pinned on the rows it is handed.
const many = render('both', () => telegram.formatShiftReport('Sunrise Mart', shift, {
  ...figures,
  paymentMethods: [...Array(7)].map((_, i) => ({ method: `M${i + 1}`, count: 1, usd: 1 }))
    .concat([{ method: 'Other/ផ្សេងទៀត', count: 5, usd: 5 }]),
}, NOW))
check('a capped payment breakdown prints its fold row like any other row',
  many.split('\n').filter((line) => line.startsWith('· M')).length === 7
  && many.includes('· Other/ផ្សេងទៀត: 5 · $5.0000'), many)

// ---- 4. the day summary, same treatment ------------------------------------
// One set of numbers, two reports. The Sales section is the SAME block of
// lines in both, byte for byte -- if either formatter ever computes a figure
// its own way again, these two strings stop matching. (The fixture carries no
// discounts, because DayStats has no discount fields to print: the shift's
// two extra rows come from ShiftReportFigures only.)
const dayStats = {
  date: '2026-09-06',
  sales: {
    count: 24, usd: 486.25, cancelled: 1, refundUsd: 15, profitUsd: 142.6,
    deliveryFeeUsd: 12, creditUsd: 38,
    // Same source as the shift's: getSalesTotals' delivery_actual_cost_usd /
    // _count. A NULL cost is "not recorded", never $0.00, which is what the
    // count is for.
    deliveryCostUsd: 7.5, deliveryCostRecorded: 3,
  },
  fees: { count: 2, usd: 9.5, khr: 20000 },
  stockIn: { count: 3, quantity: 120 },
  stockOut: { count: 1, quantity: 4 },
}
const daySummary = render('both', () => telegram.formatDaySummary(dayStats, [{ cashier: 'za01', count: 18, usd: 300 }, { cashier: 'sok', count: 6, usd: 186.25 }]))
const daySections = daySummary.split('\n')
// Sep 23 2026 (owner: "for telegram reports, instead of plain line ------we
// can do =====section name===== instead."): the day summary's sections open
// with `=====Name=====`, not the shift report's dashes, and its cashier list
// is `·` rows like every other row.
assert.deepEqual(daySections, [
  '📊 Business summary/សង្ខេបអាជីវកម្ម: 06/09/2026',
  '=====Sales/ការលក់=====',
  '· Revenue/ចំណូល: $486.25',
  '· Profit/ចំណេញ: $142.60',
  '· Delivery fee/ថ្លៃដឹក: $12.00',
  '· Still owed/ប្រាក់នៅជំពាក់: $38.00',
  '· Refunds/ការសងប្រាក់: $15.00',
  '=====Invoices/វិក្កយបត្រ=====',
  '· Total/សរុប: 24 · Cancelled/បានបោះបង់: 1',
  '=====Expenses/ចំណាយ=====',
  '· Actual delivery cost/ថ្លៃដឹកដើម: $7.50',
  '· Other expenses/ចំណាយផ្សេងទៀត: $9.50 · 20,000៛',
  '· Total/សរុប: $17.00 · 20,000៛',
  '=====Stock/ស្តុក=====',
  '· Stock in/ស្តុកចូល: 3 movement(s)/ចលនាស្តុក · 120 unit(s)/ឯកតា',
  '· Stock out/ស្តុកចេញ: 1 movement(s)/ចលនាស្តុក · 4 unit(s)/ឯកតា',
  '=====Cashiers/អ្នកគិតប្រាក់=====',
  '· za01: 18 · $300.0000',
  '· sok: 6 · $186.2500',
], daySummary)
check(`the day summary is titled and sectioned the same way (${daySections.length} lines)`, true)
// Since the 25 Sep 2026 unification, SHIFT_TITLE and REPORT_TITLE are the
// same `=`-only pattern -- there is no longer a separate "shift-style" header
// to rule out; the day summary and the shift report share one section family.
check('with the shared `=====` edge: no rule, no numbered title, no `•` row',
  telegramLang.REPORT_SECTION_EDGE === '='
  && daySections.filter(isReportSection).length === 5
  && !daySections.includes(RULE) && !daySections.some((line) => /^\d+\.\s/.test(line)) && !daySummary.includes('•'), daySummary)
// The day's Expenses total is arithmetic, exactly as the shift's is above: the
// fees table plus the courier money actually paid out, and nothing else. They
// print the same word, so they may not name two different sums -- they did
// until Sep 7 2026.
check('the day Expenses total is the fees table plus the recorded delivery cost',
  Math.round((9.5 + 7.5) * 100) / 100 === 17
  && daySummary.includes('Total/សរុប: $17.00 · 20,000៛'), daySummary)
// The cap keeps the two lines of slack it had over this fixture before
// Sep 23 2026, when each section's rule and numbered title (two lines) became
// one header line.
check('the day summary fits one phone screen too', daySections.length <= 21, daySummary)
check('and its cashier rows are name, receipts, money -- nothing else',
  daySections.includes('· za01: 18 · $300.0000') && daySections.includes('· sok: 6 · $186.2500'), daySummary)

// THE SHARED SALES SECTION, BYTE FOR BYTE. A section runs from its title line
// -- `=====Title=====` in the day summary, `-----Title-----` in the shift
// report -- to the next title, or to the rule between two whole shift reports.
const isAnyTitle = (line) => isReportSection(line) || isShiftSection(line)
const titleText = (line) => (titleParts(line, SHIFT_TITLE) || titleParts(line, REPORT_TITLE))[1]
const sectionBlock = (text, title) => {
  const rows = text.split('\n')
  const first = rows.findIndex((line) => isAnyTitle(line) && titleText(line) === title)
  assert.ok(first >= 0, `no "${title}" section:\n${text}`)
  const next = rows.findIndex((line, index) => index > first && (line === RULE || isAnyTitle(line)))
  return rows.slice(first + 1, next < 0 ? rows.length : next)
}
const shiftNoDiscounts = render('both', () => telegram.formatShiftReport('Sunrise Mart', shift, { ...figures, itemDiscountUsd: 0, invoiceDiscountUsd: 0 }, NOW))
check('one set of numbers renders a byte-identical Sales section in both reports',
  sectionBlock(shiftNoDiscounts, 'Sales/ការលក់').length === 5
  && sectionBlock(shiftNoDiscounts, 'Sales/ការលក់').join('\n') === sectionBlock(daySummary, 'Sales/ការលក់').join('\n'),
  `${sectionBlock(shiftNoDiscounts, 'Sales/ការលក់').join('\n')}\n---\n${sectionBlock(daySummary, 'Sales/ការលក់').join('\n')}`)

// The day summary honours the language mode through the same one variable.
const dayKm = render('km', () => telegram.formatDaySummary(dayStats, [{ cashier: 'za01', count: 18, usd: 300 }]))
check('the day summary renders in Khmer only when the shop chose km',
  dayKm.startsWith('📊 សង្ខេបអាជីវកម្ម: 06/09/2026')
  && dayKm.split('\n')[1] === '=====ការលក់=====' && dayKm.split('\n')[2] === '· ចំណូល: $486.25'
  && dayKm.split('\n').filter(isReportSection).every((line) => !/[A-Za-z]/.test(line)), dayKm)
// A category the owner switched off leaves no heading behind: the sections
// that do print close up.
const salesOff = render('both', () => telegram.formatDaySummary(dayStats, [], { sales: false, stock_in: false, stock_out: false }))
// UPDATED Sep 23 2026: Cashiers now appears, second, with `· N/A` under it.
// There is no category switch for cashiers, so an empty cashier list is
// "nobody rang anything up today", which is a fact the report states -- while
// Sales, Stock in and Stock out, switched OFF here, still leave nothing at
// all. That is the distinction the fix had to keep: off removes the section,
// empty prints N/A.
check('the sections close up when a switched-off category removes one',
  salesOff.split('\n').filter(isReportSection).join(' | ') === '=====Expenses/ចំណាយ===== | =====Cashiers/អ្នកគិតប្រាក់=====', salesOff)
check('a switched-off category leaves no N/A placeholder behind either',
  !salesOff.includes('Sales/ការលក់') && !salesOff.includes('Stock/ស្តុក'), salesOff)

// Sep 23 2026: `{ fees: false }` ALONE. The Expenses section used to survive
// this switch whenever Sales was on -- the gate read `fees !== false ||
// showSales` -- so a shop that had switched Expenses off was still sent the
// Expenses section, carrying either the courier money alone or, on a day
// with no deliveries, nothing but `· N/A`. Off must mean gone.
const feesOff = render('both', () => telegram.formatDaySummary(dayStats, [{ cashier: 'za01', count: 18, usd: 300 }], { fees: false }))
check('fees:false removes the Expenses section outright -- no heading, no N/A',
  !feesOff.includes('Expenses/ចំណាយ') && !feesOff.includes('ចំណាយ'), feesOff)
check('and the sections close up behind it, with no gap',
  feesOff.split('\n').filter(isReportSection).join(' | ')
  === '=====Sales/ការលក់===== | =====Invoices/វិក្កយបត្រ===== | =====Stock/ស្តុក===== | =====Cashiers/អ្នកគិតប្រាក់=====', feesOff)
// The courier money is not a fee -- it comes out of the day's deliveries --
// so switching the fees table off must not take it off the report. It moves
// to the Sales section it came from, beside the fee the customer paid.
check('the recorded delivery COST stays, under Sales, when Expenses is gone',
  sectionBlock(feesOff, 'Sales/ការលក់').join('\n') === [
    '· Revenue/ចំណូល: $486.25',
    '· Profit/ចំណេញ: $142.60',
    '· Delivery fee/ថ្លៃដឹក: $12.00',
    '· Actual delivery cost/ថ្លៃដឹកដើម: $7.50',
    '· Still owed/ប្រាក់នៅជំពាក់: $38.00',
    '· Refunds/ការសងប្រាក់: $15.00',
  ].join('\n'), sectionBlock(feesOff, 'Sales/ការលក់').join('\n'))
check('and the fees table\'s own money is gone with the section',
  !feesOff.includes('$9.50') && !feesOff.includes('20,000៛') && !feesOff.includes('$17.00'), feesOff)
// POSITIVE CONTROL: the same switch left ON prints the section with both its
// parts, so the check above is about the SWITCH and not about the fixture.
const feesOn = render('both', () => telegram.formatDaySummary(dayStats, [{ cashier: 'za01', count: 18, usd: 300 }], { fees: true }))
check('POSITIVE CONTROL: fees:true still prints Expenses, and Sales has no cost row',
  feesOn.split('\n').includes('=====Expenses/ចំណាយ=====') && feesOn.includes('· Total/សរុប: $17.00 · 20,000៛')
  && !sectionBlock(feesOn, 'Sales/ការលក់').some((line) => line.includes('ថ្លៃដឹកដើម')), feesOn)
// A day with no deliveries either: the section is still gone, and nothing is
// added to Sales in its place.
const feesOffQuiet = render('both', () => telegram.formatDaySummary(
  { ...dayStats, sales: { ...dayStats.sales, deliveryCostUsd: 0, deliveryCostRecorded: 0 } }, [], { fees: false }))
check('with no courier cost either, Expenses is simply absent and Sales gains nothing',
  !feesOffQuiet.includes('ចំណាយ') && !feesOffQuiet.includes('ថ្លៃដឹកដើម')
  && feesOffQuiet.split('\n').filter(isReportSection).length === 4, feesOffQuiet)

// ---- 4b. a section title stays on one row (Sep 23 2026) --------------------
// Owner: "for the header marks, make sure the line stays in one line/row.
// this means you can use less header marks if it pushes to next row for the
// telegram message." Five marks a side is the most, not a fixed count: a
// title takes the most marks, up to five, that keep it within one phone row
// -- 36, counted with `.length`, the width telegramRowLines breaks a list
// row at -- and never fewer than one. A name that fills the row on its own
// keeps one mark a side, because the marks are what make it a title.
const ROW_WIDTH = 36
/** Why `title` breaks that rule, or '' when it keeps it. */
const titleFault = (title, pattern) => {
  const parts = titleParts(title, pattern)
  if (!parts) return 'not a run of one to five marks, the name, and the same run again'
  const [marks, name] = parts
  if (title.length > ROW_WIDTH && marks > 1) return `${title.length} characters with ${marks} marks a side: it wraps, and fewer marks would not`
  if (marks < 5 && name.length + 2 * (marks + 1) <= ROW_WIDTH) return `${marks} marks a side where ${marks + 1} still fit one row`
  return ''
}
// POSITIVE CONTROL: the judge rejects the shapes it exists to reject -- the
// fixed five that wraps, a count thinner than the row needs, and uneven sides
// -- and accepts the right ones.
check('POSITIVE CONTROL: the title judge rejects a wrapping five, a needless cut and uneven sides',
  // A wrapping five: `Cash count/...` only fits at four marks a side (see the
  // valid case below); five pushes it onto a second row.
  titleFault('=====Cash count/ការរាប់សាច់ប្រាក់=====', SHIFT_TITLE) !== ''
  && titleFault('=Cash count/ការរាប់សាច់ប្រាក់=', SHIFT_TITLE) !== ''
  && titleFault('====Sales/ការលក់=====', SHIFT_TITLE) !== ''
  && titleFault('======Sales/ការលក់======', REPORT_TITLE) !== ''
  && titleFault('====Cash count/ការរាប់សាច់ប្រាក់====', SHIFT_TITLE) === ''
  && titleFault('=Latest receipts/វិក្កយបត្រចុងក្រោយ=', REPORT_TITLE) === ''
  && titleFault('=====Sales/ការលក់=====', REPORT_TITLE) === '')

// Every section lib/telegram.ts titles, found in its source rather than
// listed here, so a section added later is judged too -- in every language
// mode and with both families' marks.
const headerSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'telegram.ts'), 'utf8')
const titledKeys = [...new Set([...headerSource.matchAll(/\bsection(?:Header)?\('(\w+)'/g)].map((match) => match[1]))]
const EVERY_TITLED_KEY = ['sales', 'invoices', 'latestReceipts', 'expenses', 'eachExpense', 'stock', 'products', 'cashiers', 'cashCount', 'paymentMethods', 'delivery']
check(`the source scan finds every section title the reports print (${titledKeys.length} keys)`,
  EVERY_TITLED_KEY.every((key) => titledKeys.includes(key)), titledKeys.join(', '))
const titleFaults = []
for (const mode of ['both', 'en', 'km']) {
  for (const key of titledKeys) {
    for (const [mark, pattern] of [[telegramLang.SHIFT_SECTION_EDGE, SHIFT_TITLE], [telegramLang.REPORT_SECTION_EDGE, REPORT_TITLE]]) {
      const title = render(mode, () => telegram.sectionHeader(key, mark))
      const fault = titleFault(title, pattern)
      if (fault) titleFaults.push(`${mode} ${key}: ${title} -- ${fault}`)
      else if (titleParts(title, pattern)[1] !== render(mode, () => telegramLang.label(key))) titleFaults.push(`${mode} ${key}: ${title} -- the name is not the label`)
    }
  }
}
check(`every section title, in all three modes and both families, keeps to one row with the most marks that fit (${titledKeys.length * 6} titles)`,
  titleFaults.length === 0, titleFaults.join('\n'))
// Today's names all leave the row an even number of characters to spare, so
// they cannot tell rounding down from rounding up. A name of every length
// from 1 to 40 can: the same sectionHeader, over a language table that names
// a probe key after itself, so an odd spare character, a name exactly the
// row's width and a name longer than it are all judged too.
const probeTelegram = loadReal('lib/telegram.ts', { './schemaObjectProbe': require('./harness/schema_object_probe.cjs'),
  './lowStockSettings': lowStockStub, './db': noDb, './businessDateWindow': businessDateWindow,
  './telegramLang': { ...telegramLang, label: (key) => (/^n+$/.test(key) ? key : telegramLang.label(key)) },
  './salesAnalytics': salesAnalytics, './saleTotals': saleTotals,
  './nativeSaleChange': nativeSaleChange, './shiftReconciliation': shiftReconciliation,
})
const lengthFaults = []
for (let length = 1; length <= 40; length += 1) {
  for (const [mark, pattern] of [[telegramLang.SHIFT_SECTION_EDGE, SHIFT_TITLE], [telegramLang.REPORT_SECTION_EDGE, REPORT_TITLE]]) {
    const title = probeTelegram.sectionHeader('n'.repeat(length), mark)
    const fault = titleFault(title, pattern)
    if (fault) lengthFaults.push(`a ${length}-character name: ${title} -- ${fault}`)
  }
}
check('a name of every length from 1 to 40 gets the most marks, up to five, that keep it to one row, and at least one (80 titles)',
  lengthFaults.length === 0, lengthFaults.join('\n'))
check('Latest receipts in both languages fills the row by itself, so it keeps one mark a side',
  render('both', () => telegram.sectionHeader('latestReceipts', telegramLang.REPORT_SECTION_EDGE)) === '=Latest receipts/វិក្កយបត្រចុងក្រោយ=')
check('POSITIVE CONTROL: Sales has room, so it keeps all five a side in every mode',
  ['both', 'en', 'km'].every((mode) => titleParts(render(mode, () => telegram.sectionHeader('sales', telegramLang.REPORT_SECTION_EDGE)), REPORT_TITLE)[0] === 5))
check('in the shift report, Cash count takes four marks a side and the rest keep five',
  sectionTitles(report).map((title) => titleParts(title, SHIFT_TITLE)[0]).join(',') === '5,5,4,5,5,5', sectionTitles(report).join('\n'))

// And in the messages themselves: every line that opens with a mark is a
// title that keeps the rule, in every state and mode rendered above.
const dayEn = render('en', () => telegram.formatDaySummary(dayStats, [{ cashier: 'za01', count: 18, usd: 300 }]))
const composedTitleFaults = []
let composedTitles = 0
for (const [what, text] of [
  ['closed shift, both', report], ['closed shift, en', englishReport], ['closed shift, km', khmerReport],
  ['open shift', openReport], ['cancelled shift', cancelledReport], ['quiet shift', quiet],
  ['day summary, both', daySummary], ['day summary, en', dayEn], ['day summary, km', dayKm],
]) {
  for (const line of text.split('\n')) {
    if (!/^[-=]/.test(line)) continue
    composedTitles += 1
    const fault = titleFault(line, line.startsWith('-') ? SHIFT_TITLE : REPORT_TITLE)
    if (fault) composedTitleFaults.push(`${what}: ${line} -- ${fault}`)
  }
}
check(`every title the shift reports and day summaries print keeps to one row (${composedTitles} titles)`,
  composedTitles === 51 && composedTitleFaults.length === 0, composedTitleFaults.join('\n'))

// ---- 5. the absences -------------------------------------------------------
// Each string below is a line the PRE-REDESIGN report printed for this very
// fixture. They are the measurement of "so long".
//
// 'Payment method' and 'Delivery service' LEFT this list on Sep 21 2026: the
// owner's reference layout has a section for each, so they are reinstated --
// as two compact bulleted sections, not as the prose blocks they used to be.
const RETIRED = [
  'Cost of goods',            // an eleven-row money block, of which this was one
  'Avg order value',
  'Store discount',
  'Membership discount',
  // 'Gross sale' left this list on Sep 21 2026: the owner's reference layout
  // lists it under the two discount cuts (printed only when a cut exists).
  'Delivery margin',
  'Cash sales',               // the five printed drawer components...
  'Courier /',
  'Expected /',
  'Unpaid credit',            // ...and the credit line that sat under them
  'Fees /',
  'assumed paid from the drawer',   // the two explanatory sentences
  'not a cash-flow ledger',
]
for (const retired of RETIRED) {
  assert.ok(!report.includes(retired), `"${retired}" is back in the shift report:\n${report}`)
}
check(`all ${RETIRED.length} retired verbose lines stay out of the shift report`, true)
// The arithmetic rows the old message spelled out under Expected.
check('the five-part drawer formula is not spelled out any more',
  !/\$[\d.]+ \+ \$[\d.]+ − \$/.test(report) && !/៛ \+ [\d,]+៛ − /.test(report), report)
// The one thing that must NOT have been dropped: the drawer arithmetic still
// comes from the shared module, printed as one line instead of eight.
const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'telegram.ts'), 'utf8')
check('the Difference line is still the shared reconciliation, not a private formula',
  /computeShiftReconciliation\(/.test(source) && /loadShiftReconciliation(AsClosed)?\(/.test(source)
  && !/opening[^\n]*\+[^\n]*cashSales[^\n]*-[^\n]*expenses/.test(source))
// Reinstated Sep 21 2026: the two breakdowns are read from the SAME kernel
// entry points routes/reports.ts uses, never re-derived here.
check('the two breakdown sections read the kernel, not a private query',
  /getPaymentMethodBreakdown\(env, filters(, memo(, true)?)?\)/.test(source) && /getDeliveryContactTotals\(env, filters(, memo)?\)/.test(source)
  && !/SELECT[^;]*GROUP BY[^;]*payment_method/i.test(source))
// The language mode is applied at COMPOSITION. A post-hoc split on ' / ' would
// cut a value in half -- a note, a courier name or a fold label can contain it.
check('the language mode is applied while composing, never by splitting finished text',
  /withLanguage\(/.test(source) && !/split\(BILINGUAL_SEPARATOR/.test(source)
  && !/replace\([^\n]*BILINGUAL_SEPARATOR[^\n]*''\)/.test(source))

// A shift closed on a later day than it opened (owner A69.5): ONE line names who closed it late and the reason they typed, in every language mode.
const lateOptions = { timeReview: [{ code: 'closed_late', by: 'boss', reason: 'Forgot to close' }], closedBy: 'boss', closedById: 9 }
const lateRows = (mode, options) => render(mode, () => telegram.formatShiftReport('Sunrise Mart', shift, figures, NOW, options)).split('\n').filter((line) => /late|យឺត/i.test(line))
check('a late close adds one "Closed late by" row, with the reason, in en',
  JSON.stringify(lateRows('en', lateOptions)) === JSON.stringify(['· Closed late by boss: Forgot to close']), JSON.stringify(lateRows('en', lateOptions)))
check('and the same row in km',
  JSON.stringify(lateRows('km', lateOptions)) === JSON.stringify(['· បិទយឺតដោយ boss: Forgot to close']), JSON.stringify(lateRows('km', lateOptions)))
check('and in both languages, the label pair then the name and the reason',
  JSON.stringify(lateRows('both', lateOptions)) === JSON.stringify([`· Closed late by${SEP}បិទយឺតដោយ boss: Forgot to close`]), JSON.stringify(lateRows('both', lateOptions)))
check('the Closed by row is not repeated for the same account (the late row already names it)',
  !render('en', () => telegram.formatShiftReport('Sunrise Mart', shift, figures, NOW, lateOptions)).includes('Closed by'))
check('a shift closed on its own day carries no late row, and a late tag with no name or no reason never prints an empty label',
  lateRows('en', {}).length === 0 && lateRows('en', { timeReview: [{ code: 'closed_late', by: '', reason: 'x' }] }).length === 0
  && JSON.stringify(lateRows('en', { timeReview: [{ code: 'closed_late', by: 'boss' }] })) === JSON.stringify(['· Closed late by boss: N/A']))
check('the stale-drawer alert says to close it in the POS with a reason, in both languages, with no amount',
  (() => {
    const alert = render('both', () => telegram.formatStaleShiftAlert('Sunrise Mart', { ...shift, closed_at: null }, NOW))
    return alert.includes(`An earlier shift is still open. Close it in the POS with a reason.${SEP}វេនមុនមួយនៅបើក។ សូមបិទវានៅក្នុង POS ជាមួយមូលហេតុ។`) && !/[$៛]/.test(alert)
  })())

console.log(`\nALL ${passed} CHECKS PASSED`)
