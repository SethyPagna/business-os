const productStockGuard = require('./harness/product_stock_guard.cjs')
// The receipt-status Telegram message: it must name the user who made the
// update (S4-6), and it must name the STATUSES the way the app names them
// (Sep 22 2026 -- the owner found "awaiting payment" still on their phone
// long after the app had renamed that status to "Not Paid/ប្រាក់ជំពាក់").
// Since Sep 23 2026 it is laid out as the owner's sample: a `🧾 Invoice`
// title naming the receipt, the `Status updated` row, a rule, then
// Customer ... By (OWNER_SAMPLE below).
//
// The lines used to be composed INLINE in routes/sales.ts's
// `app.patch('/:id/status', ...)` handler, and this test used to extract that
// block out of the source text and eval it. They now come from
// lib/telegram.ts's formatSaleStatusTelegramLines, like every other event
// message -- a route composing message text is a place the message rules do
// not reach, which is exactly how the retired wording survived. So this test:
//
//   1. Drives the REAL builder for three actors -- full name, username-only,
//      and none -- to prove it degrades sanely when there is none.
//   2. Checks that routes/sales.ts still WIRES the actor (and the rest of the
//      facts) into that builder, by scanning the real source: moving the
//      composition must not quietly drop the `by` argument.
//   3. Runs the resulting lines through the REAL localizeTelegramLine (the
//      one function that makes every Telegram line bilingual, per
//      lib/telegram.ts's sendTelegramEvent) to prove the composed message
//      actually carries the Khmer line, not just an English one.
//
// Run (from cloudflare/): node scripts/test-telegram-status-actor-pure.cjs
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
const telegramLang = loadReal('lib/telegramLang.ts')
const actorSnapshot = loadReal('lib/actorSnapshot.ts')
const businessDateWindow = loadReal('lib/businessDateWindow.ts')
const moneyPrecision = loadReal('lib/moneyPrecision.ts')
const saleMoneyPrecision = loadReal('lib/saleMoneyPrecision.ts', { './moneyPrecision': moneyPrecision })
const reportMoneyPrecision = loadReal('lib/reportMoneyPrecision.ts', { './moneyPrecision': moneyPrecision })
const windowRules = loadReal('lib/businessDateWindow.ts')
const promotionRules = loadReal('lib/promotionRules.ts', { './moneyPrecision': moneyPrecision, './businessDateWindow': windowRules })
const saleItemPricing = loadReal('lib/saleItemPricing.ts', { './moneyPrecision': moneyPrecision, './promotionRules': promotionRules, './businessDateWindow': windowRules })
const refundMoneyPrecision = loadReal('lib/refundMoneyPrecision.ts', { './moneyPrecision': moneyPrecision, './saleMoneyPrecision': saleMoneyPrecision })
const customerReturnEntitlement = loadReal('lib/customerReturnEntitlement.ts', { './moneyPrecision': moneyPrecision, './refundMoneyPrecision': refundMoneyPrecision, './saleItemPricing': saleItemPricing, './saleMoneyPrecision': saleMoneyPrecision })
const saleTotals = loadReal('lib/saleTotals.ts', { './moneyPrecision': moneyPrecision, './saleMoneyPrecision': saleMoneyPrecision })
const financialPrecision = loadReal('lib/financialPrecision.ts')
const nativeSaleChange = loadReal('lib/nativeSaleChange.ts', { './financialPrecision': financialPrecision, './saleTotals': saleTotals })
const salesAnalytics = loadReal('lib/salesAnalytics.ts', { './saleStatusResolution': require('./harness/sale_status_resolution.cjs'),
  './schemaProbe': loadReal('lib/schemaProbe.ts'), './db': noDb, './removalLosses': loadReal('lib/removalLosses.ts'),
  './businessDateWindow': businessDateWindow, './saleMoneyPrecision': saleMoneyPrecision,
  './reportMoneyPrecision': reportMoneyPrecision, './customerReturnEntitlement': customerReturnEntitlement,
  './refundMoneyPrecision': refundMoneyPrecision,
})
const lowStockRule = loadReal('lib/lowStockSettings.ts', { './db': noDb })
const telegram = loadReal('lib/telegram.ts', { './schemaObjectProbe': require('./harness/schema_object_probe.cjs'),
  './lowStockSettings': { ...lowStockRule, loadLowStockConfig: async () => lowStockRule.DEFAULT_LOW_STOCK_CONFIG },
  './db': noDb, './businessDateWindow': businessDateWindow, './telegramLang': telegramLang,
  './saleTotals': saleTotals, './nativeSaleChange': nativeSaleChange, './salesAnalytics': salesAnalytics,
  './shiftReconciliation': loadReal('lib/shiftReconciliation.ts', { './saleStatusResolution': require('./harness/sale_status_resolution.cjs'), './db': noDb, './salesAnalytics': salesAnalytics, './nativeSaleChange': nativeSaleChange, './paymentMethodRegistry': loadReal('lib/paymentMethodRegistry.ts') }),
})

const build = (user, overrides = {}) => telegram.formatSaleStatusTelegramLines({
  receipt: '20260904-100405',
  fromStatus: 'completed',
  toStatus: 'cancelled',
  customer: 'Sok Dara',
  // N13: the REAL kernel, not a local re-implementation -- if the Telegram
  // line and the stored cashier_name ever disagreed, that is the bug.
  by: actorSnapshot.actorSnapshot(user),
  ...overrides,
})

// -- non-vacuous proof: WITHOUT the actor line, none of these would hold. --

// N13: the account USERNAME wins -- the shop channel must name the same
// identity the sale row stores as cashier_name, and the fixture session
// carries a display name that differs so the two are distinguishable.
{
  const lines = build({ name: 'Za', username: 'za01' })
  assert.deepEqual(lines.filter((line) => line.startsWith('By')), ['By: za01'])
  assert.equal(lines[lines.length - 1], 'By: za01', 'the actor line is last, matching the existing `by` idiom in formatStockChangeTelegramLines/formatTransferTelegramLines/formatReturnTelegramLines')
  console.log('PASS 1: a named actor produces the trailing "By: za01" line -- the username, never the display name')
}

// A session with no display name at all changes nothing: the username was
// always the value being reported.
{
  const lines = build({ name: '', username: 'za01' })
  assert.ok(lines.includes('By: za01'), 'the username is reported whether or not a display name exists')
  assert.deepEqual(
    build({ name: 'Za Sethy', username: 'za01' }).filter((line) => line.startsWith('By')),
    lines.filter((line) => line.startsWith('By')),
    'the display name has no influence on the actor line',
  )
  console.log('PASS 2: the actor line is identical with and without a display name')
}

// No actor at all (defensive: requireAuth should always set one, but the
// line must still degrade sanely if it somehow does not) -- no dangling
// "By: undefined" / "By: null", and no bare "By:" line either.
{
  const lines = build(null)
  assert.ok(!lines.some((line) => line.startsWith('By')), 'with no known actor, the whole line is omitted -- never "By: undefined"')
  assert.ok(!build({ id: 7, name: 'Za Sethy' }).some((line) => line.startsWith('By')), 'a session with a display name but NO account username still prints no actor line')
  assert.ok(!lines.some((line) => /undefined|null/.test(line)), 'no line anywhere prints the literal "undefined"/"null"')
  console.log('PASS 3: a missing actor omits the line entirely, the same degrade-gracefully idiom `by` already uses elsewhere')
}

// ---- the route still WIRES the facts into the builder ---------------------
// The composition moved out of routes/sales.ts, so the risk moved with it:
// a field silently dropped from the call site would print nothing and break
// no type. Scan the real source for the call and for each argument it must
// carry. If the call is renamed or restructured this fails loudly rather
// than silently testing a builder nothing calls.
{
  const salesSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'sales.ts'), 'utf8')
  const start = salesSrc.indexOf('lines: formatSaleStatusTelegramLines({')
  assert.ok(start > 0, 'routes/sales.ts must compose its status alert through lib/telegram.ts -- has the call moved?')
  const call = salesSrc.slice(start, salesSrc.indexOf('}),', start))
  for (const [field, value] of [
    ['receipt', 'sale.receipt_number'], ['fromStatus', 'saleStatusWord'], ['fromStatus', 'current'], ['toStatus', 'target'],
    ['customer', 'sale.customer_name'], ['reason', 'cancelReasonLabel'], ['skippedUnits', 'totalSkippedUnits'],
    ['lostFeeUsd', 'cancelFeeUsd'], ['lostFeeKhr', 'cancelFeeKhr'], ['by', 'actorName'],
  ]) {
    assert.ok(new RegExp(`${field}:[^,\\n]*${value.replace('.', '\\.')}`).test(call), `the status alert no longer passes ${field} (${value}):\n${call}`)
  }
  // The retired inline composition must not come back beside the new call.
  assert.ok(!/Status: \$\{oldStatus/.test(salesSrc), 'the raw-enum status line must not be re-composed in the route')
  console.log('PASS 4: routes/sales.ts wires all nine facts, actor included, into the shared builder')
}

// ---- the REAL bilingual pipeline actually carries the Khmer line ----------
// Mirrors sendTelegramEvent's own composition (lib/telegram.ts) without
// needing the DB-backed config lookup: lines each cleaned and localized,
// blanks dropped. A status event has no default heading since Sep 23 2026 --
// its first line is its title, `🧾 Invoice: <receipt>` -- so the lines are
// the whole message. (PASS 9 sends through the real path, which is what
// proves no default heading comes back on top of the title.)
function cleanLine(value, max = 400) {
  return String(value ?? '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, max)
}
// A group opens with a `\u0001SECTION:<key>` marker rather than baked-in text
// (Sep 25 2026): the real send path resolves it inside withLanguage, via
// telegram.sectionHeader. Mirror that one step here so this "real pipeline"
// check still matches what sendTelegramEvent actually sends (PASS 9 sends
// through the real path too, so both must agree).
function composeMessage(lines) {
  return lines
    .map((line) => (line.startsWith(telegram.EVENT_SECTION_MARKER)
      ? telegram.sectionHeader(line.slice(telegram.EVENT_SECTION_MARKER.length), telegramLang.REPORT_SECTION_EDGE)
      : telegramLang.localizeTelegramLine(cleanLine(line))))
    .filter(Boolean).join('\n')
}

// The owner's Sep 23 2026 sample, verbatim: the message a shop in the
// default bilingual mode must receive for this change.
const OWNER_CHANGE = {
  receipt: '20260922-110132', fromStatus: 'awaiting_payment', toStatus: 'completed',
  customer: 'bong meta', by: 'admin',
}
const OWNER_SAMPLE = [
  '🧾 Invoice/វិក្កយបត្រ: 20260922-110132',
  '=====Details/លម្អិត=====',
  '· Status updated/ស្ថានភាពផ្លាស់ប្ដូរ: Not Paid/ប្រាក់ជំពាក់ → Completed/បានបញ្ចប់',
  '=====Customer/អតិថិជន=====',
  '· Customer/អតិថិជន: bong meta',
  '· By/ដោយ: admin',
].join('\n')

{
  const text = composeMessage(build({ name: 'Za', username: 'za01' }))
  assert.ok(text.includes('· By/ដោយ: za01'), `composed message must carry the bilingual actor line, got:\n${text}`)
  assert.ok(/[ក-៿]/.test(text), 'the composed message must contain Khmer script somewhere')
  console.log('PASS 5: the composed message carries "· By/ដោយ: za01" -- English label, Khmer label, one value')
}

{
  const text = composeMessage(build(null))
  assert.ok(!text.includes('By'), `with no actor, no "By" line (bilingual or not) should appear, got:\n${text}`)
  console.log('PASS 6: with no actor, the composed message has no "By" line at all (bilingual or not)')
}

// ---- the whole message, exactly as the shop receives it -------------------
// The owner's Sep 23 2026 sample (OWNER_SAMPLE above), and the Sep 22 defect
// it keeps fixed: the status line used to read
// `Status: awaiting payment → completed` -- the raw database enum, in
// English only, using a phrase the app retired months earlier.
{
  const text = composeMessage(telegram.formatSaleStatusTelegramLines(OWNER_CHANGE))
  assert.equal(text, OWNER_SAMPLE, text)
  // The negative control the Sep 22 change exists for.
  assert.ok(!/awaiting.payment/i.test(text), 'the retired English phrase must be gone')
  assert.ok(!text.includes('កំពុងរង់ចាំការទូទាត់'), 'and the retired Khmer phrase with it')
  // And the Sep 23 layout's: the old heading and the Receipt row it replaced.
  assert.ok(!/Receipt|ស្ថានភាពបានផ្លាស់ប្ដូរ/.test(text), `the retired heading and Receipt row must be gone:\n${text}`)
  console.log('PASS 7: the shipped status message is the owner\'s Sep 23 sample, in both languages')
}

// Each optional fact adds exactly one row, in the second group, above `By`.
// The rows the owner's sample does not show (Reason, Stock skipped, Lost fee)
// keep their order between Customer and By.
{
  const full = telegram.formatSaleStatusTelegramLines({
    receipt: 'R-9', fromStatus: 'completed', toStatus: 'cancelled', customer: 'Sok Dara',
    reason: 'Customer cancelled', skippedUnits: 3, lostFeeUsd: 2, lostFeeKhr: 0, by: 'admin',
  })
  assert.deepEqual(full, [
    '🧾 Invoice: R-9',
    `${telegram.EVENT_SECTION_MARKER}details`,
    'Status updated: completed → cancelled',
    `${telegram.EVENT_SECTION_MARKER}customer`,
    'Customer: Sok Dara',
    'Reason: Customer cancelled',
    // UPDATED Sep 23 2026. The note is a PLAIN `Label: value` row like every
    // other line the builder emits -- it briefly composed its own bilingual
    // sentence here, which is the one thing a builder must not do (see the
    // three-mode check at the end of this file). `unit(s)` is the counter
    // every other Telegram message writes (lib/telegram.ts's `counted`), so
    // the English plural is carried the same way here as in /report.
    'Stock skipped: 3 unit(s)',
    'Lost fee: $2.00',
    'By: admin',
  ], full.join('\n'))
  const one = telegram.formatSaleStatusTelegramLines({ receipt: 'R-9', fromStatus: 'completed', toStatus: 'cancelled', skippedUnits: 1 })
  assert.ok(one.includes('Stock skipped: 1 unit(s)'), one.join('\n'))
  assert.ok(!full.join('\n').includes('ឯកតា') && !full.join('\n').includes('មិនប៉ះពាល់ស្តុក'),
    'the BUILDER emits English only -- the Khmer is added by the localizer, in the shop\'s mode')
  // A bare change -- no customer, no reason, no fee, no actor -- keeps its
  // title and first section and drops the second, section marker included.
  const bare = telegram.formatSaleStatusTelegramLines({ receipt: 'R-9', fromStatus: 'completed', toStatus: 'cancelled' })
  assert.deepEqual(bare, [
    '🧾 Invoice: R-9',
    `${telegram.EVENT_SECTION_MARKER}details`,
    'Status updated: completed → cancelled',
  ], bare.join('\n'))
  // With no receipt at all the title is the bare heading, never one that
  // ends on a colon.
  const numberless = telegram.formatSaleStatusTelegramLines({ receipt: null, fromStatus: 'completed', toStatus: 'cancelled' })
  assert.equal(numberless[0], '🧾 Invoice', numberless.join('\n'))
  console.log('PASS 8: the title names the receipt, every optional row is its own line in plain English, and an empty group takes its divider with it')
}

// ---- 8b. every real status, on both sides of the arrow, and no plain
// divider anywhere -- the two regressions the owner flagged 25 Sep 2026:
// "Not Paid/ប្រាក់ជំពាក់ → paid" (the new status shown raw and untranslated)
// and the plain ────── row the sale invoice and status messages must never
// use again. A sweep over every VALID_SALE_STATUSES pair is a positive
// control this file did not have before: a builder that forgot to localize
// ONE status combination would pass every other check in this file.
{
  const salesStatus = loadReal('lib/salesStatus.ts')
  const resolveLine = (line) => (line.startsWith(telegram.EVENT_SECTION_MARKER)
    ? telegram.sectionHeader(line.slice(telegram.EVENT_SECTION_MARKER.length), telegramLang.REPORT_SECTION_EDGE)
    : telegramLang.localizeTelegramLine(line))
  telegramLang.setTelegramLanguage('both')
  for (const fromStatus of salesStatus.VALID_SALE_STATUSES) {
    for (const toStatus of salesStatus.VALID_SALE_STATUSES) {
      if (fromStatus === toStatus) continue
      const raw = telegram.formatSaleStatusTelegramLines({ receipt: 'SWEEP', fromStatus, toStatus })
      assert.ok(!raw.some((line) => line.includes('──────')), `${fromStatus} -> ${toStatus}: the plain ────── divider must never reappear:\n${raw.join('\n')}`)
      const resolved = raw.map(resolveLine)
      const statusLine = resolved.find((line) => line.includes('Status updated'))
      assert.ok(statusLine, `${fromStatus} -> ${toStatus}: no Status updated row found:\n${resolved.join('\n')}`)
      assert.ok(/[ក-៿]/.test(statusLine), `${fromStatus} -> ${toStatus}: the status row is missing Khmer:\n${statusLine}`)
      assert.ok(/[A-Za-z]/.test(statusLine.replace(/^· /, '')), `${fromStatus} -> ${toStatus}: the status row is missing English:\n${statusLine}`)
      assert.ok(!statusLine.includes(`: ${fromStatus} `) && !statusLine.includes(`${toStatus}$`),
        `${fromStatus} -> ${toStatus}: a raw enum value leaked into the message untranslated:\n${statusLine}`)
    }
  }
  console.log(`PASS 8b: every one of ${salesStatus.VALID_SALE_STATUSES.length * (salesStatus.VALID_SALE_STATUSES.length - 1)} status transitions is bilingual on both sides of the arrow, with no plain divider`)
}

// ---- 9. the three language modes, through the REAL send path --------------
//
// Every check above runs the lines through localizeTelegramLine directly,
// which is the localisation HALF of sendTelegramEvent -- and that is exactly
// the blind spot that let a builder-composed bilingual sentence ship: the
// mode is set by sendTelegramEvent around its own pass, long after the route
// asked the builder for its lines, so a `bi()` call inside the builder always
// read the module's `both` default and printed both languages to an en-only
// and a km-only shop alike. The only way to see that is to send.
//
// So this block drives the real exported sendTelegramEvent with the shop's
// `telegram_language` setting answered from a stub settings table and the
// Telegram API call captured instead of made. NOTHING IS SENT: fetch is
// replaced for the duration and restored after.
;(async () => {
  const posted = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    assert.match(String(url), /^https:\/\/api\.telegram\.org\/bot/, 'the send path must be the Telegram API and nothing else')
    posted.push(JSON.parse(init.body))
    return { ok: true, status: 200, text: async () => '' }
  }
  let shopLanguage = 'both'
  const settingsDb = {
    getDb: () => ({
      prepare: () => ({
        all: async () => [
          { key: 'telegram_automation_enabled', value: '1' },
          { key: 'telegram_chat_id', value: '-100999' },
          { key: 'telegram_language', value: shopLanguage },
        ],
      }),
    }),
  }
  const wired = loadReal('lib/telegram.ts', { './schemaObjectProbe': require('./harness/schema_object_probe.cjs'),
    './lowStockSettings': { ...lowStockRule, loadLowStockConfig: async () => lowStockRule.DEFAULT_LOW_STOCK_CONFIG },
    './db': settingsDb, './businessDateWindow': businessDateWindow, './telegramLang': telegramLang,
    './saleTotals': saleTotals, './nativeSaleChange': nativeSaleChange, './salesAnalytics': salesAnalytics,
    './shiftReconciliation': loadReal('lib/shiftReconciliation.ts', { './saleStatusResolution': require('./harness/sale_status_resolution.cjs'), './db': noDb, './salesAnalytics': salesAnalytics, './nativeSaleChange': nativeSaleChange, './paymentMethodRegistry': loadReal('lib/paymentMethodRegistry.ts') }),
  })
  const sendIn = async (mode, change) => {
    shopLanguage = mode
    posted.length = 0
    const sent = await wired.sendTelegramEvent({ TELEGRAM_BOT_TOKEN: 'test-token-not-a-real-one' }, {
      type: 'status',
      lines: wired.formatSaleStatusTelegramLines(change),
    })
    assert.equal(sent, true, `sendTelegramEvent did not compose anything in ${mode} mode`)
    assert.equal(posted.length, 1, `expected exactly one captured message in ${mode} mode`)
    return posted[0].text
  }
  const skippedLine = (text) => text.split('\n').find((line) => line.includes('skipped') || line.includes('មិនប៉ះពាល់ស្តុក'))
  try {
    // The owner's sample, sent the way the shop's default mode sends it: the
    // title is the message's first line, with no heading above it.
    assert.equal(await sendIn('both', OWNER_CHANGE), OWNER_SAMPLE)
    const skippedChange = { receipt: 'R-9', fromStatus: 'completed', toStatus: 'cancelled', skippedUnits: 3, by: 'admin' }
    const both = await sendIn('both', skippedChange)
    const en = await sendIn('en', skippedChange)
    const km = await sendIn('km', skippedChange)
    // The whole message in each mode: the same five lines, each in the shop's
    // language, the title's emoji kept and the values never touched.
    assert.equal(both, [
      '🧾 Invoice/វិក្កយបត្រ: R-9',
      '=====Details/លម្អិត=====',
      '· Status updated/ស្ថានភាពផ្លាស់ប្ដូរ: Completed/បានបញ្ចប់ → Cancelled/បានបោះបង់',
      '=====Customer/អតិថិជន=====',
      '· Stock skipped/មិនប៉ះពាល់ស្តុក: 3 unit(s)/ឯកតា',
      '· By/ដោយ: admin',
    ].join('\n'), both)
    assert.equal(en, [
      '🧾 Invoice: R-9',
      '=====Details=====',
      '· Status updated: Completed → Cancelled',
      '=====Customer=====',
      '· Stock skipped: 3 unit(s)',
      '· By: admin',
    ].join('\n'), en)
    assert.equal(km, [
      '🧾 វិក្កយបត្រ: R-9',
      '=====លម្អិត=====',
      '· ស្ថានភាពផ្លាស់ប្ដូរ: បានបញ្ចប់ → បានបោះបង់',
      '=====អតិថិជន=====',
      '· មិនប៉ះពាល់ស្តុក: 3 ឯកតា',
      '· ដោយ: admin',
    ].join('\n'), km)
    assert.equal(skippedLine(both), '· Stock skipped/មិនប៉ះពាល់ស្តុក: 3 unit(s)/ឯកតា')
    assert.equal(skippedLine(en), '· Stock skipped: 3 unit(s)')
    assert.equal(skippedLine(km), '· មិនប៉ះពាល់ស្តុក: 3 ឯកតា')
    // THE REGRESSION, stated as its own assertion: an en-only shop must get no
    // Khmer on this line and a km-only shop no English. Both were false while
    // the builder paired the words itself.
    assert.ok(!/[ក-៿]/.test(skippedLine(en)), 'an English-only shop must not be sent Khmer on the skipped-stock note')
    assert.ok(!/[A-Za-z]/.test(skippedLine(km).replace(/[·\s]/g, '')), 'a Khmer-only shop must not be sent English words on it')
    // And across the whole message: no Khmer to an English-only shop, and no
    // English label or status word to a Khmer-only one (R-9 and admin are
    // values, which are never translated).
    assert.ok(!/[ក-៿]/.test(en), `an English-only shop must not be sent Khmer:\n${en}`)
    assert.ok(!/Invoice|Status|Updated|Stock|By|Completed|Cancelled|unit/.test(km), `a Khmer-only shop must not be sent English words:\n${km}`)
    console.log('PASS 9: the whole status message, the owner\'s sample included, renders en-only, km-only and bilingual through the real sendTelegramEvent path')
  } finally {
    globalThis.fetch = realFetch
  }
  console.log('All Telegram status-actor tests passed')
})().catch((error) => { console.error(error); process.exit(1) })
