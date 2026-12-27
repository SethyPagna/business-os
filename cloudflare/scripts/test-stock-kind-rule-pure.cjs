'use strict'
// The one rule for a person who corrects a stock figure (lib/stockKindRule.ts), with the real rights code:
// lower asks Operation and Note, higher asks Note and received date, a new date belongs to a person who may add stock with cost.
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
const { checkStockCorrection, mayAddReceivedDate } = load('stockKindRule')
const { REMOVAL_KINDS } = load('removalLosses')
const { STOCK_REASON_MAX_LENGTH } = load('stockReason')

let passed = 0
const check = (name, run) => { run(); passed++; console.log(`PASS ${name}`) }

const person = (permissions) => ({ username: 'employee', role_code: 'user', permissions: JSON.stringify(permissions) })
const admin = { username: 'admin', role_code: 'admin', permissions: JSON.stringify({ all: true }) }
const counter = person({ inventory: true, product_cost_view: false, product_cost_edit: false })
const keeper = person({ inventory: true, product_cost_view: true, product_cost_edit: true })
const costOnly = person({ product_cost_view: true, product_cost_edit: true })
const lower = (more = {}, user = counter) => checkStockCorrection(user, { before: 6, after: 4, ...more })
const higher = (more = {}, user = counter) => checkStockCorrection(user, { before: 6, after: 8, reason: 'Found behind the shelf', ...more })
const refused = (answer, status, code) => { assert.deepEqual([answer.ok, answer.status, answer.body?.code], [false, status, code], JSON.stringify(answer)); return answer.body.error }

check('a lower figure asks the Operation first, then the Note, for everybody', () => {
  for (const user of [counter, keeper, admin]) {
    refused(lower({}, user), 400, 'stock_kind_required')
    refused(lower({ reason: 'Two bottles cracked' }, user), 400, 'stock_kind_required')
    refused(lower({ removal_kind: 'broken' }, user), 400, 'stock_note_required')
    assert.deepEqual(lower({ removal_kind: 'broken', reason: ' Two bottles cracked ' }, user), { ok: true, removalKind: 'broken', note: 'Two bottles cracked' })
  }
  for (const kind of REMOVAL_KINDS) assert.equal(lower({ removal_kind: kind, reason: 'x' }).removalKind, kind)
})

check('only the exact values are an Operation, and nothing is guessed from the Note', () => {
  for (const kind of [undefined, null, '', 'loss', 'Broken', ' lost', 'used', 1, true, ['lost'], { kind: 'lost' }]) refused(lower({ removal_kind: kind, reason: 'lost' }), 400, 'stock_kind_required')
})

check('spaces and invisible characters are no Note, and a Note keeps the shared length limit', () => {
  for (const reason of [undefined, null, '', '   ', '\n\t', '\u200b', ' \u200b\ufeff ', 7, {}]) refused(lower({ removal_kind: 'lost', reason }), 400, 'stock_note_required')
  assert.equal(lower({ removal_kind: 'lost', reason: 'ក'.repeat(STOCK_REASON_MAX_LENGTH) }).ok, true)
  refused(lower({ removal_kind: 'lost', reason: 'x'.repeat(STOCK_REASON_MAX_LENGTH + 1) }), 400, 'reason_too_long')
})

check('a higher figure asks the Note and the received date, never an Operation', () => {
  refused(higher({ reason: '' }), 400, 'stock_note_required')
  for (const receivedDate of [undefined, null, 'any']) refused(higher({ receivedDate }, admin), 400, 'stock_date_required')
  assert.deepEqual(higher({ receivedDate: 'existing' }), { ok: true, removalKind: null, note: 'Found behind the shelf' })
  assert.equal(higher({ receivedDate: 'existing', removal_kind: 'lost' }).removalKind, null, 'a raised row stores no kind')
})

check('a new received date only from a person who may add stock with cost', () => {
  assert.deepEqual([counter, costOnly, null, keeper, admin].map(mayAddReceivedDate), [false, false, false, true, true])
  refused(higher({ receivedDate: 'new' }), 403, 'stock_new_date_not_allowed')
  refused(higher({ receivedDate: 'new' }, costOnly), 403, 'stock_new_date_not_allowed')
  assert.equal(higher({ receivedDate: 'new' }, keeper).ok, true)
  assert.equal(higher({ receivedDate: 'new' }, admin).ok, true)
})

check('a screen that offers fewer kinds, or has its own, is held to them', () => {
  const merge = { offers: ['broken', 'lost'], reason: 'Twin product' }
  assert.match(refused(lower({ ...merge, removal_kind: 'count' }), 400, 'stock_kind_required'), /^Choose Broken or Lost\./)
  assert.equal(lower({ ...merge, removal_kind: 'lost' }).removalKind, 'lost')
  assert.equal(lower({ fixedKind: 'broken', reason: 'Thrown away', removal_kind: 'count' }).removalKind, 'broken')
  assert.equal(lower({ fixedKind: null, reason: 'Set aside' }).removalKind, null)
  for (const fixedKind of ['broken', 'count', null]) refused(lower({ fixedKind }), 400, 'stock_note_required')
})

check('units moved between received dates are a count with a Note, a lower total asks the Operation', () => {
  const moved = (after, more) => checkStockCorrection(counter, { before: 6, after, movesBetweenDates: true, receivedDate: 'existing', ...more })
  refused(moved(6, {}), 400, 'stock_note_required')
  assert.equal(moved(6, { reason: 'Dates were mixed' }).removalKind, 'count')
  assert.equal(moved(8, { reason: 'Dates were mixed' }).removalKind, 'count')
  refused(moved(4, { reason: 'Dates were mixed' }), 400, 'stock_kind_required')
  assert.equal(moved(4, { reason: 'One is gone', removal_kind: 'lost' }).removalKind, 'lost')
})

check('a figure that does not change asks nothing', () => {
  assert.deepEqual(checkStockCorrection(counter, { before: 6, after: 6 }), { ok: true, removalKind: null, note: '' })
})

check('every refusal says what to do in English and in Khmer, and never "Kind" or an English word alone', () => {
  const texts = [lower(), lower({ removal_kind: 'lost' }), higher({ receivedDate: null }), higher({ receivedDate: 'new' }), lower({ offers: ['broken', 'lost'] })].map((answer) => answer.body.error)
  for (const text of texts) { assert.match(text, /[\u1780-\u17ff]/); assert.match(text, /^[A-Z]/); assert.doesNotMatch(text, /\bkind\b/i) }
  assert.match(texts[0], /^Choose Count, Broken or Lost\..*ជ្រើសរើស រាប់, ខូច ឬ បាត់។/)
})

console.log(`${passed} checks passed`)
