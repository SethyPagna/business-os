// A return, a cancel, an Undo or a Redo that brought a removed product back, or removed it again, says so by name on every screen: api/http.ts reads the answer of
// every write, AppContext shows the sentences. The answers themselves: cloudflare/scripts/test-removed-product-comes-back-pure.cjs.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const packs = Object.fromEntries(['en', 'km'].map((language) => [language, JSON.parse(fs.readFileSync(path.join(root, 'src/lang', `${language}.json`), 'utf8'))]))
const heard: unknown[] = []
const events = new EventTarget()
const storage = { get length() { return 0 }, clear() {}, key: () => null, getItem: () => null, setItem() {}, removeItem() {} }
Object.assign(globalThis, { window: Object.assign(events, { location: { origin: 'http://localhost', pathname: '/', search: '' }, localStorage: storage, sessionStorage: storage, setTimeout, clearTimeout }), localStorage: storage, sessionStorage: storage })

const { PRODUCT_NOTES_EVENT, productNotesOf, productNoteSentences } = await import('../src/api/productNotes.ts')
const { apiFetch } = await import('../src/api/http.ts')
events.addEventListener(PRODUCT_NOTES_EVENT, (event) => heard.push((event as CustomEvent).detail))

let answer: unknown = {}
globalThis.fetch = (async () => new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch

const back = { id: 7, products_back: ['Clay Mask', 'Rose $& Serum'] }
for (const [method, url] of [['POST', '/api/returns'], ['PATCH', '/api/sales/7/status'], ['POST', '/api/returns/bulk'], ['PATCH', '/api/action-history/9/undo']]) {
  answer = back
  heard.length = 0
  assert.deepEqual(await apiFetch(method, url, { client_request_id: `${method}${url}` }), back, 'the caller gets the whole answer')
  assert.deepEqual(heard, [{ products_back: back.products_back }], `${method} ${url}: heard once`)
}
answer = { id: 7, products_removed_again: ['Clay Mask'], products_kept: ['Oat Soap'] }
heard.length = 0
await apiFetch('POST', '/api/returns/bulk', { client_request_id: 'both' })
assert.deepEqual(heard, [{ products_removed_again: ['Clay Mask'], products_kept: ['Oat Soap'] }])
for (const quiet of [{ id: 7 }, { products_back: [] }, { products_back: null }, null, [1], 'text']) {
  answer = quiet
  heard.length = 0
  await apiFetch('POST', '/api/returns', { client_request_id: JSON.stringify(quiet) })
  assert.deepEqual([heard, productNotesOf(quiet)], [[], null], `nothing to say: ${JSON.stringify(quiet)}`)
}
answer = back
heard.length = 0
await apiFetch('GET', '/api/returns/7')
assert.deepEqual(heard, [], 'a read says nothing')
console.log('PASS every write that moved a removed product is heard once, a read and an ordinary write are not')

for (const [language, pack] of Object.entries(packs)) {
  const said = productNoteSentences({ products_back: back.products_back, products_removed_again: ['Clay Mask'], products_kept: ['Oat Soap'] }, (key) => pack[key])
  assert.equal(said.length, 3)
  assert.ok(said[0].endsWith('Clay Mask, Rose $& Serum') && said[1].endsWith('Clay Mask') && said[2].endsWith('Oat Soap'), `${language}: by name, letter for letter: ${said.join(' | ')}`)
  assert.ok(said.every((sentence) => !/[{}]/.test(sentence)), language)
  if (language === 'km') assert.ok(said.every((sentence) => /[ក-៿]/.test(sentence)))
}
assert.equal(new Set(['products_back_with_goods', 'products_removed_with_goods', 'products_kept_with_goods'].flatMap((key) => [packs.en[key], packs.km[key]])).size, 6)
console.log('PASS the three sentences name the products in both languages')

const context = fs.readFileSync(path.join(root, 'src/AppContext.tsx'), 'utf8')
assert.match(context, /addEventListener\(PRODUCT_NOTES_EVENT, onProductNotes\)/)
assert.match(context, /removeEventListener\(PRODUCT_NOTES_EVENT, onProductNotes\)/)
assert.match(context, /for \(const message of productNoteSentences\(eventDetail\(e\), t\)\) emitToast\(\{ message, type: 'info', duration: NOTIFICATION_ALERT_MS \}\)/, 'shown as a notice that stays long enough to read')
console.log('PASS AppContext shows them')
