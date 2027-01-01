// Typing the name of a new product asked the server to search the whole catalogue at every pause (about 12,000 rows each, and the largest single read of a day on which
// products are entered). The name is now looked up in the list on the device; the server is asked only for the products of exactly that name, by their ids, for a barcode,
// and whenever the list cannot vouch for "nothing found".
//
// Run: node tests/existingProductLookup.test.ts
import assert from 'node:assert/strict'
import { __productSearchIndexTest, ensureProductSearchIndex, markProductSearchIndexStale } from '../src/api/productSearchIndex.ts'
import { lookUpExistingProducts } from '../src/components/products/helpers/existingProductLookup.ts'
import { classifyCreateMatches } from '../src/components/products/helpers/productCreateMatch.ts'
import { buildProductNameSuggestions } from '../src/components/products/helpers/productNameSuggestions.ts'

type Product = { id: number; name: string; brand: string; barcode: string; selling_price_usd: number }
const PAGE_IDS = 2000
const { transport, state, reset } = __productSearchIndexTest
transport.readStored = async () => null
transport.writeStored = async () => {}

const SHADES = Array.from({ length: 23 }, (_, index): Product => ({ id: 4100 + index, name: index % 2 ? 'Velvet Tint' : 'velvet  TINT', brand: 'Romand', barcode: String(8809500000000 + index), selling_price_usd: 9 + index }))
const shop: Product[] = [
  ...Array.from({ length: 3000 }, (_, index): Product => ({ id: index + 1, name: `Brand ${index} night serum`, brand: `Brand ${index}`, barcode: String(8850000000000 + index), selling_price_usd: 5 })),
  ...SHADES,
  { id: 4196, name: 'Romand Juicy Oil Tint', brand: 'Romand', barcode: '8860000000004', selling_price_usd: 8 },
  { id: 4197, name: 'Romand Juicy Lasting Tint 24 Peeling Angmang', brand: 'Romand', barcode: '8860000000002', selling_price_usd: 8 },
  { id: 4198, name: 'Anua Primrose Toner 250ml', brand: 'Anua', barcode: '8860000000003', selling_price_usd: 8 },
  { id: 4199, name: 'Serum night', brand: 'Anua', barcode: '8860000000001', selling_price_usd: 6 },
  { id: 4200, name: 'ឡេលាបមុខ ម៉ាក', brand: '', barcode: '', selling_price_usd: 3 },
]
let asked: string[] = []
let pagesAsked = 0
let pageFault: Error | null = null
let nameless = false
transport.fetchPage = async (page: number, have: string | undefined) => {
  pagesAsked += 1
  if (pageFault) throw pageFault
  const rows = shop.filter((row) => Math.floor(row.id / PAGE_IDS) === page)
  const hash = JSON.stringify([rows.map((row) => [row.id, row.name]), nameless])
  const buckets = [...new Set(shop.map((row) => Math.floor(row.id / PAGE_IDS)))]
  if (have === hash) return { format: 1, page, buckets, hash, unchanged: true }
  return { format: 1, page, buckets, hash, rows: rows.map((row) => [row.id, nameless ? null : row.name, row.brand, '', row.barcode, ''] as unknown as [number, string, string, string, string, string]) }
}
const plain = (value: string) => value.trim().toLowerCase().replace(/\s+/g, ' ')
const reads = {
  async searchProducts(params: Record<string, string | number>) {
    asked.push(JSON.stringify(params))
    const words = plain(String(params.query)).split(' ')
    return { items: shop.filter((row) => words.every((word) => plain(`${row.name} ${row.barcode}`).includes(word))).slice(0, 30) }
  },
  async getProductsByIds(ids: number[]) {
    asked.push(`ids:${ids.length}`)
    return { items: shop.filter((row) => ids.includes(row.id)) }
  },
}
const look = async (name: string, barcode = '') => { asked = []; return lookUpExistingProducts(name, barcode, reads) }
const open = async () => { reset(); pageFault = null; nameless = false; await ensureProductSearchIndex(true); pagesAsked = 0 }

await open()
// A new product's name, typed in steps: the suggestions come with it and the server is asked nothing.
for (const text of ['Br', 'Brand', 'Brand 12', 'Brand 12 night', 'Brand 12 night cream', 'Brand 12 night cream 50ml', 'Zq cream']) {
  const found = await look(text)
  assert.deepEqual(asked, [], `"${text}" asks the server nothing`)
  assert.equal(found.length, text.startsWith('Zq') ? 0 : 10, text)
  assert.ok(found.every((row) => row.name && row.barcode && row.brand), 'a suggestion says which product it is')
  assert.equal(classifyCreateMatches({ name: text }, found).kind, null)
}
assert.equal(pagesAsked, 0, 'a list that was just confirmed is not asked for again')

// A shade or a size that is new: its likes are offered, as the server's search did (three words of four and more, and a word inside a word).
assert.deepEqual((await look('Romand Juicy Lasting Tint 26 Very Berry')).map((row) => row.id), [4197, 4196], 'the name that shares most words first')
for (const text of ['Anua Primrose Toner 500ml', 'rose']) assert.deepEqual((await look(text)).map((row) => row.id), [4198], text)
assert.deepEqual(asked, [])
assert.deepEqual(await look('Anua cream Toner'), [], 'of three words every one')

// A name that exists: every product of that name, live, as the group the save will join. The server's page stopped at its own size.
for (const text of ['Velvet Tint', ' velvet   tint ']) {
  const found = await look(text)
  assert.deepEqual(asked, [`ids:${SHADES.length}`])
  const verdict = classifyCreateMatches({ name: text, barcode: '8809999999999', selling_price_usd: 31 }, found)
  assert.deepEqual([verdict.kind, verdict.groupRows.length, verdict.priceMatches], ['name_match', SHADES.length, true])
  assert.equal(classifyCreateMatches({ name: text, barcode: SHADES[22].barcode }, found).primary?.id, SHADES[22].id, 'the twin is found whichever row it is')
}
for (const text of ['Velvet Tint', 'velvet  TINT']) assert.equal(classifyCreateMatches({ name: text, barcode: '8809999999999' }, await look(text)).canonicalName, text, 'a group of two spellings is named as typed')
assert.equal(buildProductNameSuggestions(await look('ឡេលាបមុខ ម៉ាក'))[0].value, 'ឡេលាបមុខ ម៉ាក')

assert.deepEqual((await look('serum')).slice(0, 2).map((row) => row.id), [4199, 1], 'the best match stands first, not the oldest product')

// A barcode is asked as before, whatever the name did, and a product found twice stands once.
const both = await look('Velvet Tint', SHADES[3].barcode)
assert.deepEqual(asked, [`ids:${SHADES.length}`, JSON.stringify({ query: SHADES[3].barcode, pageSize: 10 })])
assert.equal(both.length, new Set(both.map((row) => row.id)).size)
assert.equal(classifyCreateMatches({ name: 'Something else', barcode: SHADES[3].barcode }, await look('Something else', SHADES[3].barcode)).kind, 'barcode_match')

// A product another till made: the list hears of it, and the next look takes it in before it answers.
shop.push({ id: 4300, name: 'Brand 12 night cream', brand: 'Brand 12', barcode: '8870000000009', selling_price_usd: 7 })
markProductSearchIndexStale()
assert.equal(classifyCreateMatches({ name: 'Brand 12 night cream' }, await look('Brand 12 night cream')).kind, 'exact_twin')
assert.deepEqual(asked, ['ids:1'])
// One that is gone since is not offered as an existing product.
shop.pop()
assert.equal(classifyCreateMatches({ name: 'Brand 12 night cream' }, await look('Brand 12 night cream')).kind, null)

// An import saves products without telling anyone: a list older than a kept server answer is checked before it says "nothing found".
shop.push({ id: 4301, name: 'Brand 13 night cream', brand: 'Brand 13', barcode: '', selling_price_usd: 7 })
await look('Brand 13 night cream')
assert.deepEqual(asked, [], 'just confirmed: not asked again')
let told = state.generation
state.checkedAt = state.confirmedAt = Date.now() - 21_000
assert.equal(classifyCreateMatches({ name: 'Brand 13 night cream' }, await look('Brand 13 night cream')).kind, 'exact_twin')
assert.deepEqual(asked, ['ids:1'])
assert.equal(state.generation, told + 1, 'the pages hear of a change')
// A check that finds nothing new is not announced: a page under the form would send its search again and cancel this one.
told = state.generation
state.checkedAt = state.confirmedAt = Date.now() - 21_000
pagesAsked = 0
await look('Brand 13 night cream')
assert.deepEqual([pagesAsked > 0, state.generation], [true, told])
shop.pop()

// A list that cannot vouch for "nothing found" is not believed: the server is asked, as it always was.
const asBefore = [JSON.stringify({ query: 'Brand 12 night cream', pageSize: 10, searchFallback: 'unready' })]
const distrusted: Array<[string, () => Promise<void> | void]> = [
  ['a change not taken in', () => { pageFault = new Error('offline'); markProductSearchIndexStale() }],
  ['last confirmed too long ago', () => { pageFault = new Error('offline'); state.checkedAt = state.confirmedAt = Date.now() - 21_000 }],
  ['the same at the next pause', () => { pageFault = new Error('offline'); state.confirmedAt = Date.now() - 21_000; state.checkedAt = Date.now() }],
  ['an account without a list', () => { reset(); pageFault = Object.assign(new Error('no'), { status: 403 }) }],
  ['a list without its names', async () => { reset(); nameless = true; await ensureProductSearchIndex(true) }],
]
for (const [why, arrange] of distrusted) {
  await open()
  await arrange()
  await look('Brand 12 night cream')
  assert.deepEqual(asked, asBefore, why)
}
// A list that is not here yet does not hold the answer back, and one an account may not have is not asked for at every pause.
reset()
let arrive = () => {}
transport.fetchPage = () => new Promise((resolve) => { pagesAsked += 1; arrive = () => resolve({ format: 1, page: 0, buckets: [], hash: '', rows: [] }) })
await look('Brand 12 night cream')
assert.deepEqual(asked, asBefore)
arrive()
await ensureProductSearchIndex()
reset()
transport.fetchPage = async () => { pagesAsked += 1; throw Object.assign(new Error('no'), { status: 403 }) }
await look('Brand 12 night cream')
await ensureProductSearchIndex()
pagesAsked = 0
await look('Brand 12 night cream')
assert.deepEqual([asked, pagesAsked], [asBefore, 0])
console.log('ok  a new product\'s name is looked up in the list on the device')
