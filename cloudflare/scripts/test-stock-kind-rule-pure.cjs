'use strict'
// The one rule for a person who corrects a stock figure (lib/stockKindRule.ts), with the real rights code and the real list of reasons:
// lower asks a saved reason and a Note, higher asks a Note and the received date, a new date belongs to a person who may add stock with cost.
// Run (from cloudflare/): node scripts/test-stock-kind-rule-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

const lib = path.join(__dirname, '../src/lib')
const loaded = new Map()
function load(name) {
  if (loaded.has(name)) return loaded.get(name).exports
  const module = { exports: {} }
  loaded.set(name, module)
  const code = ts.transpileModule(fs.readFileSync(path.join(lib, name + '.ts'), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  new Function('exports', 'module', 'require', code)(module.exports, module, (request) => (request.startsWith('./') ? load(request.slice(2)) : require(request)))
  return module.exports
}
const { askStockCorrection, checkStockCorrection, chosenKind, mayAddReceivedDate } = load('stockKindRule')
const { REMOVAL_KINDS } = load('removalLosses')
const { STOCK_REASON_MAX_LENGTH, reasonOfText, savedReasons } = load('stockReason')

let passed = 0
const waiting = []
const check = (name, run) => { waiting.push(async () => { await run(); passed++; console.log(`PASS ${name}`) }) }

const person = (permissions) => ({ username: 'employee', role_code: 'user', permissions: JSON.stringify(permissions) })
const admin = { username: 'admin', role_code: 'admin', permissions: JSON.stringify({ all: true }) }
const counter = person({ inventory: true, product_cost_view: false, product_cost_edit: false })
const keeper = person({ inventory: true, product_cost_view: true, product_cost_edit: true })
const costOnly = person({ product_cost_view: true, product_cost_edit: true })
// The shop's list: four marked reasons and one nobody has marked yet. A reason for a transfer is no reason for a removal.
const STORED = JSON.stringify([{ type: 'adjust', label: 'Expired', counts_as: 'broken' }, { type: 'adjust', label: 'Missing', counts_as: 'lost' }, { type: 'adjust', label: 'Correction', counts_as: 'none' },
  { type: 'adjust', label: 'Missing from delivery', counts_as: 'broken' }, { type: 'adjust', label: 'Shelf 3' }, { type: 'transfer', label: 'Restock', counts_as: 'lost' }])
const reasons = savedReasons(STORED)
const lower = (more = {}, user = counter) => checkStockCorrection(user, { before: 6, after: 4, ...more }, reasons)
const higher = (more = {}, user = counter) => checkStockCorrection(user, { before: 6, after: 8, reason: 'Found behind the shelf', ...more }, reasons)
const refused = (answer, status, code) => { assert.deepEqual([answer.ok, answer.status, answer.body?.code], [false, status, code], JSON.stringify(answer)); return answer.body.error }

check('a lower figure asks the reason first, then the Note, for everybody; the list says what it counts as', () => {
  for (const user of [counter, keeper, admin]) {
    refused(lower({}, user), 400, 'stock_reason_required')
    refused(lower({ reason: 'Two bottles cracked' }, user), 400, 'stock_reason_required')
    refused(lower({ stock_reason: 'Expired' }, user), 400, 'stock_note_required')
    assert.deepEqual(lower({ stock_reason: 'Expired', reason: ' Two bottles ' }, user), { ok: true, removalKind: 'broken', text: 'Expired: Two bottles' })
  }
  for (const [label, kind] of [['Expired', 'broken'], ['Missing', 'lost'], ['Correction', 'count'], ['Shelf 3', null]]) assert.equal(lower({ stock_reason: label, reason: 'x' }).removalKind, kind, label)
})

check('only a saved reason is a reason; the group a page sends is never read', () => {
  for (const label of [null, '', ' ', 'Gone', 'Expired:', 'Restock', 'lost', 1, true, ['Missing'], { label: 'Missing' }]) refused(lower({ stock_reason: label, reason: 'Missing' }), 400, 'stock_reason_required')
  assert.deepEqual(lower({ stock_reason: ' missing ', reason: 'x' }), { ok: true, removalKind: 'lost', text: 'Missing: x' }, 'capitals and outer spaces do not matter, the saved spelling is stored')
  refused(lower({ removal_kind: 'count', reason: 'x' }), 400, 'stock_reason_required')
  assert.equal(lower({ stock_reason: 'Missing', removal_kind: 'count', reason: 'x' }).removalKind, 'lost')
})

check('an older page sends one text: it is taken when it is a saved reason or starts with one', () => {
  assert.deepEqual(lower({ reason: 'expired' }), { ok: true, removalKind: 'broken', text: 'expired' })
  assert.deepEqual(lower({ reason: 'Correction: counted twice' }), { ok: true, removalKind: 'count', text: 'Correction: counted twice' })
  assert.equal(lower({ reason: 'Missing from delivery: box 2' }).removalKind, 'broken', 'the longest saved reason, not the first that fits')
  for (const reason of ['Expired bottle', 'It is missing', 'Miss', 'Restock: 2']) refused(lower({ reason }), 400, 'stock_reason_required')
})

check('spaces and invisible characters are no Note, and the length limit counts the Note alone', () => {
  for (const reason of [undefined, null, '', '   ', '\n\t', '\u200b', ' \u200b\ufeff ', 7, {}]) refused(lower({ stock_reason: 'Missing', reason }), 400, 'stock_note_required')
  assert.equal(lower({ stock_reason: 'Missing', reason: 'ក'.repeat(STOCK_REASON_MAX_LENGTH) }).text.length, 'Missing: '.length + STOCK_REASON_MAX_LENGTH)
  refused(lower({ stock_reason: 'Missing', reason: 'x'.repeat(STOCK_REASON_MAX_LENGTH + 1) }), 400, 'reason_too_long')
})

check('a stored text names its reason in every form the writers give it', () => {
  for (const text of ['Shelf 3', 'shelf 3: old box', 'Shelf 3 (Set to 3)', 'Redo: Shelf 3: old box (Set to 3)', 'Redo: Redo: Shelf 3',
    'Inventory check approved: counted 4. Shelf 3: two fell. Both gone', 'Inventory check approved: modified to 4.5 (counted 5). Shelf 3']) assert.equal(reasonOfText(reasons, text)?.label, 'Shelf 3', text)
  for (const text of ['Shelf 30', 'Undo: Shelf 3', 'On shelf 3', 'Inventory check approved: counted 4', 'Inventory check approved: counted 4. Gone', '', null]) assert.equal(reasonOfText(reasons, text), null, String(text))
})

check('a higher figure asks the Note and the received date, never a reason', () => {
  refused(higher({ reason: '' }), 400, 'stock_note_required')
  for (const receivedDate of [undefined, null, 'any']) refused(higher({ receivedDate }, admin), 400, 'stock_date_required')
  assert.deepEqual(higher({ receivedDate: 'existing' }), { ok: true, removalKind: null, text: 'Found behind the shelf' })
  assert.deepEqual(higher({ receivedDate: 'existing', stock_reason: 'Missing' }), { ok: true, removalKind: null, text: 'Found behind the shelf' }, 'a raised row stores no group')
})

check('a new received date only from a person who may add stock with cost', () => {
  assert.deepEqual([counter, costOnly, null, keeper, admin].map(mayAddReceivedDate), [false, false, false, true, true])
  refused(higher({ receivedDate: 'new' }), 403, 'stock_new_date_not_allowed')
  refused(higher({ receivedDate: 'new' }, costOnly), 403, 'stock_new_date_not_allowed')
  assert.equal(higher({ receivedDate: 'new' }, keeper).ok, true)
  assert.equal(higher({ receivedDate: 'new' }, admin).ok, true)
})

check('stock a merge writes off needs a reason that is a loss, or one nobody has marked yet', () => {
  const merge = { mustBeLoss: true, reason: 'Twin product' }
  refused(lower(merge), 400, 'stock_reason_required')
  refused(lower({ ...merge, stock_reason: 'Correction' }), 400, 'stock_line_not_a_loss')
  assert.deepEqual(['Expired', 'Missing', 'Shelf 3'].map((label) => lower({ ...merge, stock_reason: label }).removalKind), ['broken', 'lost', null])
})

check('a screen with its own group asks the Note alone', () => {
  assert.deepEqual(lower({ fixedKind: 'broken', reason: 'Thrown away', stock_reason: 'Correction' }), { ok: true, removalKind: 'broken', text: 'Thrown away' })
  assert.equal(lower({ fixedKind: null, reason: 'Set aside' }).removalKind, null)
  for (const fixedKind of ['broken', 'count', null]) refused(lower({ fixedKind }), 400, 'stock_note_required')
})

check('an approved count keeps its own text, the reason only gives the group', () => {
  const text = 'Inventory check approved: counted 4. Expired: two bottles'
  assert.deepEqual(lower({ textAsSent: true, stock_reason: 'Expired', reason: text }), { ok: true, removalKind: 'broken', text })
  assert.deepEqual(lower({ textAsSent: true, reason: text }), { ok: true, removalKind: 'broken', text }, 'the counter\'s words name the reason')
  for (const other of ['Inventory check approved: counted 4', 'Inventory check approved: counted 4. two bottles']) refused(lower({ textAsSent: true, reason: other }), 400, 'stock_reason_required')
})

check('units moved between received dates are a count with a Note, a lower total asks the reason', () => {
  const moved = (after, more) => checkStockCorrection(counter, { before: 6, after, movesBetweenDates: true, receivedDate: 'existing', ...more }, reasons)
  refused(moved(6, {}), 400, 'stock_note_required')
  assert.equal(moved(6, { reason: 'Dates were mixed' }).removalKind, 'count')
  assert.equal(moved(8, { reason: 'Dates were mixed' }).removalKind, 'count')
  refused(moved(4, { reason: 'Dates were mixed' }), 400, 'stock_reason_required')
  assert.equal(moved(4, { reason: 'One is gone', stock_reason: 'Missing' }).removalKind, 'lost')
  assert.equal(moved(4, { reason: 'One is gone', stock_reason: 'Shelf 3' }).removalKind, null)
})

check('a figure that does not change asks nothing', () => {
  assert.deepEqual(checkStockCorrection(counter, { before: 6, after: 6 }), { ok: true, removalKind: null, text: '' })
})

check('the list is read only for a change that asks a reason', async () => {
  let reads = 0
  const db = { prepare: () => ({ get: async () => { reads += 1; return { value: STORED } } }) }
  const ask = (more) => askStockCorrection(db, counter, { before: 6, after: 4, reason: 'x', ...more })
  assert.equal((await ask({ stock_reason: 'Missing' })).removalKind, 'lost')
  assert.equal(reads, 1)
  for (const more of [{ after: 6 }, { after: 8, receivedDate: 'existing' }, { fixedKind: 'broken' }, { fixedKind: null }, { after: 6, movesBetweenDates: true }]) assert.equal((await ask(more)).ok, true)
  assert.equal(reads, 1)
})

check('the group an administrator gives an old loss is one of the three exact words', () => {
  for (const kind of REMOVAL_KINDS) assert.equal(chosenKind(kind), kind)
  for (const kind of [undefined, null, '', 'loss', 'Broken', ' lost', 'used', 1, ['lost']]) refused(chosenKind(kind), 400, 'stock_kind_required')
})

check('every refusal says what to do in English and in Khmer', () => {
  const texts = [lower(), lower({ stock_reason: 'Missing' }), higher({ receivedDate: null }), higher({ receivedDate: 'new' }), lower({ mustBeLoss: true, stock_reason: 'Correction' }), chosenKind('')].map((answer) => answer.body.error)
  for (const text of texts) { assert.match(text, /[\u1780-\u17ff]/); assert.match(text, /^[A-Z]/); assert.doesNotMatch(text, /\bkind\b/i) }
  assert.match(texts[0], /^Choose a reason from the list\..*ជ្រើសរើសមូលហេតុពីបញ្ជី។/)
})

;(async () => {
  for (const run of waiting) await run()
  console.log(`${passed} checks passed`)
})().catch((error) => { console.error(error); process.exit(1) })
