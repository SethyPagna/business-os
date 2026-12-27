// A word that very many products share must not hide them. Above 1,500 matches the search kept only the names that START with the word: of 1,505 products with "serum" in the name the till listed 5 and
// counted 5. Every match is found and counted now; a list that is already on the page shows them all, and a request to the server carries the best of them with the true number beside it.
//
// Run: node tests/productSearchBroad.test.ts
import assert from 'node:assert/strict'
import { __productSearchIndexTest, BROAD_ID_COUNT, ensureProductSearchIndex, productSearchRequest, RANKED_ID_LIMIT, searchProductIndex } from '../src/api/productSearchIndex.ts'
import { createRowSearch } from '../src/utils/rowSearch.ts'

const PAGE_IDS = 2000
type Row = { id: number; name: string; barcode: string }
const catalogue = (inside: number, leading: number): Row[] => [
  ...Array.from({ length: inside }, (_, index) => ({ id: index + 1, name: `Brand ${index} night serum`, barcode: String(8850000000000 + index) })),
  ...Array.from({ length: leading }, (_, index) => ({ id: inside + index + 1, name: `Serum ${index}`, barcode: String(8860000000000 + index) })),
  { id: inside + leading + 1, name: 'Hand cream', barcode: '8870000000001' },
]
const { transport, reset } = __productSearchIndexTest
transport.readStored = async () => null
transport.writeStored = async () => {}

async function open(rows: Row[]) {
  reset()
  transport.fetchPage = async (page: number) => ({
    format: 1, page, pageIds: PAGE_IDS, hash: `${rows.length}:${page}`, buckets: [...new Set(rows.map((row) => Math.floor(row.id / PAGE_IDS)))],
    rows: rows.filter((row) => Math.floor(row.id / PAGE_IDS) === page).map((row): [number, string, string, string, string, string] => [row.id, row.name, '', '', row.barcode, '']),
  })
  await ensureProductSearchIndex(true)
}

for (const [inside, leading] of [[1494, 5], [1496, 5], [1500, 1], [1500, 5], [4000, 400], [19000, 1000], [200, 2000]]) {
  const rows = catalogue(inside, leading), all = inside + leading
  await open(rows)
  const result = searchProductIndex('serum')
  assert.ok(result)
  assert.equal(result.total, all, `${all} products carry the word`)
  assert.equal(result.broad, all > 1500)
  const expected = all > 1500 ? Math.max(BROAD_ID_COUNT, leading) : all
  assert.equal(result.hits.length, expected, `${all}: ${expected} are handed on`)
  assert.equal(new Set(result.hits.map((hit) => hit.id)).size, expected)
  assert.ok(result.hits.slice(0, leading).every((hit) => hit.id > inside), 'names that start with the word come first')
  const sent = productSearchRequest('serum').params
  assert.equal(sent.rankIds.split(',').length, Math.min(expected, RANKED_ID_LIMIT))
  assert.equal(sent.rankTiers.length, sent.rankIds.split(',').length)
  const wanted = rows[inside - 1]
  assert.deepEqual(searchProductIndex(wanted.name)?.hits[0].id, wanted.id, 'a second word finds any of them')
  assert.equal(searchProductIndex(wanted.barcode)?.hits[0].id, wanted.id)
  const loaded = createRowSearch(rows, (row) => row)
  assert.equal(loaded('serum').length, all, 'a list that is already loaded shows every match')
}

await open(catalogue(20000, 0))
const started = performance.now()
for (let turn = 0; turn < 5; turn += 1) searchProductIndex('se')
assert.ok((performance.now() - started) / 5 < 400, 'two letters over 20,000 products stay quick')
console.log(`ok  two letters over 20,000 products: ${((performance.now() - started) / 5).toFixed(0)} ms`)
console.log('productSearchBroad.test.ts passed')
