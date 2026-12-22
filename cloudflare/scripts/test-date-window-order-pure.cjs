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
console.log('PASS date window order: copies agree on every case and each writer and form applies it')
