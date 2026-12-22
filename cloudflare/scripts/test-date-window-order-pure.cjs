const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

const root = path.resolve(__dirname, '../..')
const read = file => fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n')
function load(file, requires = {}) {
  const { outputText } = ts.transpileModule(read(file), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', outputText)(mod, mod.exports, id => {
    if (!(id in requires)) throw new Error('unexpected import ' + id + ' in ' + file)
    return requires[id]
  })
  return mod.exports
}

const copies = [load('cloudflare/src/lib/productDiscountGate.ts'), load('frontend/src/utils/dateWindowOrder.ts')]
const cases = [
  ['2026-12-20', '2026-12-25', false],
  ['2026-12-20', '2026-12-20', false],
  ['2026-12-20', '2026-12-19', true],
  ['20/12/2026', '19/12/2026', true],
  ['20/12/2026', '25/12/2026', false],
  ['2026-12-20', '19/12/2026', true],
  ['', '2026-12-19', false],
  ['2026-12-20', null, false],
  [undefined, undefined, false],
  ['2026-12-20', 'soon', false],
  ['2026-12-20T00:00:00.000Z', '2026-12-19T00:00:00.000Z', true],
  ['2026-12-20T09:00', '2026-12-20T08:00', true],
  ['2026-12-20T08:00', '2026-12-20T09:00', false],
  ['2026-12-20T09:00', '2026-12-20', false],
  ['2026-12-20T09:00', '2026-12-19', true],
]
for (const [start, end, expected] of cases) {
  for (const [index, copy] of copies.entries()) {
    assert.equal(copy.dateWindowReversed(start, end), expected, ['Worker', 'till'][index] + ' ' + JSON.stringify([start, end]))
  }
}
assert.equal(copies[0].DATE_WINDOW_REVERSED_CODE, copies[1].DATE_WINDOW_REVERSED_CODE)

// The product routes' two helpers: when the stored row must be read, and what is refused over it.
const { productDiscountWindowRefusal: refusalOf, productDiscountWindowNeedsStored: needsStored } = copies[0]
const from = 'discount_starts_at', to = 'discount_ends_at'
assert.equal(needsStored({ name: 'x' }), false, 'no date written: no read')
assert.equal(needsStored({ [from]: '2026-12-01', [to]: '2026-12-31' }), false, 'both written in order: no read')
assert.equal(needsStored({ [from]: null, [to]: null }), false, 'both cleared: no read')
assert.equal(needsStored({ [from]: '2026-12-01' }), true, 'start alone')
assert.equal(needsStored({ [to]: '2026-12-01' }), true, 'end alone')
assert.equal(needsStored({ [from]: '2026-12-31', [to]: '2026-12-01' }), true, 'reversed: unchanged-as-stored is allowed')
const stored = { [from]: '2026-12-10', [to]: '2026-12-20' }
assert.equal(refusalOf(stored, { name: 'x' }), null)
assert.equal(refusalOf(stored, { [to]: '2026-12-10' }), null, 'same day')
assert.deepEqual(refusalOf(stored, { [to]: '2026-12-09' }), { code: 'date_window_reversed', error: 'The end date is before the start date.', field: to })
assert.equal(refusalOf(stored, { [from]: '2026-12-21' }).code, 'date_window_reversed', 'start moved past the stored end')
assert.equal(refusalOf(stored, { [from]: null }), null, 'open start')
assert.equal(refusalOf(null, { [from]: '2026-12-21', [to]: '2026-12-20' }).code, 'date_window_reversed', 'a new product')
assert.equal(refusalOf(undefined, { [to]: '2026-12-20' }), null)
const reversedStored = { [from]: '2026-12-20', [to]: '2026-12-10' }
assert.equal(refusalOf(reversedStored, { ...reversedStored }), null, 'sent back as stored')
assert.equal(refusalOf(reversedStored, { [to]: '2026-12-11' }).code, 'date_window_reversed', 'still reversed and changed')

// Every writer of rule, announcement and product-discount dates applies it.
const uses = (file, pattern, count, why) => assert.equal((read(file).match(pattern) || []).length, count, file + ': ' + why)
uses('cloudflare/src/routes/promotions.ts', /dateWindowReversed\(/g, 3, 'rule writes, announcement create and announcement edit')
uses('cloudflare/src/routes/products.ts', /productDiscountWindowRefusal\(/g, 3, 'product create, edit and variant')
uses('cloudflare/src/routes/reviewQueue.ts', /dateWindowReversed\(/g, 1, 'an edited queued payload')
uses('cloudflare/src/lib/importEngine.ts', /dateWindowReversed\(/g, 1, 'product import rows')
uses('cloudflare/src/lib/stockSession.ts', /dateWindowReversed\(/g, 1, 'a new product made in a stock session')
uses('frontend/src/components/promotions/PromotionsPage.tsx', /dateWindowReversed\(/g, 2, 'rule form and product discount form')
for (const pack of ['frontend/src/lang/en.json', 'frontend/src/lang/km.json']) {
  const text = JSON.parse(read(pack)).date_window_reversed
  assert.ok(typeof text === 'string' && text.length > 0 && text.length < 60, pack + ' has the short refusal')
}
// Everywhere else the refusal reaches a person it is the same pack key: restated by code (product form, stock session,
// review queue, website editor) or read from the import row's "code: English" message.
assert.match(read('frontend/src/api/branchRefusalLanguage.ts'), /\bdate_window_reversed: 'date_window_reversed',/, 'a Khmer screen restates the refused request')
uses('frontend/src/components/products/import/ProductServerImportReviewScreen.tsx', /importRowMessage\(row\.message/g, 1, 'the import review table')
uses('frontend/src/components/products/import/ProductImportConflictsModal.tsx', /importRowMessage\(row\.message/g, 1, 'the import conflicts list')
uses('frontend/src/components/catalog/ManagePromotionsModal.tsx', /copy\('date_window_reversed'/g, 1, 'the website strip editor')
assert.match(read('cloudflare/src/lib/importEngine.ts'), /message: `\$\{DATE_WINDOW_REVERSED_CODE\}: \$\{DATE_WINDOW_REVERSED_MESSAGE\}`/, 'the import row shape the screens read')
const { importRowMessage, DATE_WINDOW_REVERSED_MESSAGE } = copies[1]
const khmer = JSON.parse(read('frontend/src/lang/km.json'))
const row = 'date_window_reversed: ' + DATE_WINDOW_REVERSED_MESSAGE
assert.equal(importRowMessage(row, key => khmer[key]), khmer.date_window_reversed)
assert.equal(importRowMessage(row, key => key), DATE_WINDOW_REVERSED_MESSAGE)
assert.equal(importRowMessage('Missing required field: name', key => khmer[key]), 'Missing required field: name')
assert.equal(importRowMessage(undefined, key => khmer[key]), '')

console.log('PASS date window order: copies agree on every case and each writer and form applies it')
