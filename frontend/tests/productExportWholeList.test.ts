// "Full product list" and "Current filtered results" save every product of the list, not the page on screen.
import assert from 'node:assert/strict'
import { exportIsCut } from '../src/utils/exportSteps.ts'
import { buildProductExportScopes } from '../src/components/products/helpers/productMenuHelpers.ts'
import { buildProductExportRows } from '../src/components/products/helpers/productExport.ts'

const tr = (_key: string, fallback?: string) => fallback || _key
const product = (id: number) => ({ id, name: `P${String(id).padStart(3, '0')}`, stock_quantity: id % 7, selling_price_usd: 1 + (id % 3), branch_stock: [{ branch_id: 1, quantity: id % 7 }] })
const all = Array.from({ length: 250 }, (_, index) => product(index + 1))
const page = all.slice(0, 100)

{
  const plain = buildProductExportScopes({ filtered: page, morePages: true, tr })
  assert.deepEqual(plain.map((scope) => [scope.id, Boolean(scope.whole), scope.rows.length]), [['full', true, 0], ['visible', false, 100]], 'with no filter "full" is the first choice and is read whole; "visible" is the page')
  const ticked = buildProductExportScopes({ filtered: page, selectedProducts: page.slice(0, 2), selectedIds: [1, 2], morePages: true, tr })
  assert.deepEqual(ticked.map((scope) => scope.id), ['selected', 'full', 'visible'], 'ticked rows stay first')
  assert.deepEqual([ticked[0].rows.length, Boolean(ticked[0].whole)], [2, false])
  const over = buildProductExportScopes({ filtered: page, selectedProducts: page.slice(0, 2), selectedIds: [1, 2, 150, 220], morePages: true, tr })
  assert.deepEqual([over[0].id, over[0].whole, over[0].ids], ['selected', true, [1, 2, 150, 220]], 'a product ticked on another page is read too')
  assert.deepEqual(buildProductExportScopes({ filtered: page, selectedIds: [220], morePages: true, tr })[0].ids, [220], 'also when no ticked product is on this page')
  const filtered = buildProductExportScopes({ filtered: page, stockFilter: 'low', tr })
  assert.deepEqual(filtered.map((scope) => [scope.id, Boolean(scope.whole), scope.filePrefix]), [['filtered', true, 'products-filtered'], ['full', true, 'products-all']], 'a choice that names a filter is read whole')
  assert.deepEqual(buildProductExportScopes({ filtered: page, otherFiltersActive: true, tr }).map((scope) => scope.id), ['filtered', 'full'], 'a search or an issue filter is a filter too')
  assert.deepEqual(buildProductExportScopes({ filtered: page, tr }).map((scope) => scope.id), ['visible'], 'one unfiltered page is the whole list')
}

const { readProductExportList } = await import('../src/utils/productExportList.ts')
type Server = { ids?: number[]; idsLater?: number[]; lose?: number; failAt?: number }
function server({ ids = all.map((row) => row.id), idsLater = ids, lose, failAt }: Server = {}) {
  const asked: URLSearchParams[] = []
  let named = 0
  let parts = 0
  const get = async (path: string) => {
    const query = new URL(path, 'http://x').searchParams
    asked.push(query)
    if (query.get('exportIds')) return { ids: named++ ? idsLater : ids }
    if (++parts === failAt) throw new Error('offline')
    // The server answers in its own family order, not the asked one.
    return { items: String(query.get('ids')).split(',').map(Number).filter((id) => id !== lose).reverse().map((id) => product(id)) }
  }
  return { get, asked }
}
const options = () => ({ signal: new AbortController().signal, onProgress: (_loaded: number, _total: number) => {} })
const read = (world: { get: (path: string) => Promise<unknown>; asked?: URLSearchParams[] }, extra = options()) => readProductExportList(world.get, { brand: 'Acme', sort: 'name_asc', branchId: '' }, 'changed', extra)

{
  const world = server()
  const seen: string[] = []
  const answer = await read(world, { ...options(), onProgress: (loaded, total) => seen.push(`${loaded}/${total}`) })
  assert.equal(exportIsCut(answer), false)
  assert.deepEqual(answer.rows.map((row) => Number(row.id)), all.map((row) => row.id), 'three pages, each product once, in the order the server named')
  const rows = buildProductExportRows(answer.rows)
  assert.equal(rows.length, 250)
  assert.equal(rows.reduce((sum, row) => sum + Number(row.Stock_Quantity), 0), all.reduce((sum, row) => sum + row.stock_quantity, 0), 'the stock of the file is the stock of the list')
  assert.deepEqual(seen, ['100/250', '200/250', '250/250'])
  assert.equal(world.asked.length, 5, 'the names twice and three parts')
  assert.deepEqual([world.asked[0].get('brand'), world.asked[0].get('sort'), world.asked[0].has('branchId')], ['Acme', 'name_asc', false])
}
await assert.rejects(read(server({ failAt: 2 })), /offline/, 'a part that fails in the middle gives no file')
assert.equal(exportIsCut(await read(server({ lose: 150 }))), true, 'a product merged away before it was read gives no file')
{
  const added = await read(server({ idsLater: [...all.map((row) => row.id), 251] }))
  assert.equal(exportIsCut(added), false)
  assert.equal(added.rows.length, 251, 'a product added meanwhile is in the file')
  const sold = await read(server({ idsLater: all.map((row) => row.id).filter((id) => id !== 3) }))
  assert.deepEqual([exportIsCut(sold), sold.rows.length], [false, 250], 'a sale that takes a product out of the filter does not drop the file')
}
{
  const world = server({ idsLater: all.map((row) => row.id).filter((id) => id !== 3) })
  let gone = false
  const get = async (path: string) => {
    const answer = await world.get(path) as { items?: Array<{ id: number }> }
    if (new URL(path, 'http://x').searchParams.get('exportIds') && world.asked.length > 1) gone = true
    return gone && answer.items ? { items: answer.items.filter((row) => row.id !== 3) } : answer
  }
  await assert.rejects(read({ get, asked: world.asked }), /changed/, 'a product merged away after it was read gives no file')
}
{
  const stop = new AbortController()
  const world = server()
  await assert.rejects(read(world, { signal: stop.signal, onProgress: () => stop.abort() }))
  assert.equal(world.asked.length, 2, 'nothing more is asked after cancel')
}
assert.deepEqual((await read(server({ ids: [] }))).rows, [])
{
  const picked = [240, 5, 130]
  const world = server()
  const answer = await readProductExportList(world.get, {}, 'changed', options(), picked)
  assert.deepEqual([exportIsCut(answer), answer.rows.map((row) => Number(row.id))], [false, picked], 'the ticked products, and only they')
  assert.equal(world.asked.some((query) => query.has('exportIds')), false)
  assert.equal(exportIsCut(await readProductExportList(server({ lose: 130 }).get, {}, 'changed', options(), picked)), true, 'a ticked product that is gone gives no file')
}
console.log('productExportWholeList: ok')
