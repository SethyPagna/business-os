// G37 phase 1: the client search index (src/api/productSearchIndex.ts),
// driven through its transport seam by a fake Worker that serves the real
// /search-index page contract (fixed id-range pages, ?have= -> unchanged,
// occupied buckets) over the committed real-catalog fixture.
//
// Covers: first load pages every bucket; a revalidation sends every held
// hash and receives "unchanged"; an edit re-downloads and rebuilds; a new
// id range adds a bucket and a vanished one is dropped; a stored index is
// used before the network answers; a 403 leaves the pickers on the server
// search; productSearchRequest hands ranked ids (or the text, when the
// index is not ready or found nothing).
//
// Run: node tests/productSearchIndex.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import {
  __productSearchIndexTest,
  ensureProductSearchIndex,
  markProductSearchIndexStale,
  productSearchIndexStatus,
  productSearchRequest,
  productSearchSendParams,
  rankedIdParams,
  searchProductIndex,
} from '../src/api/productSearchIndex.ts'

type Row = { id: number; name: string; brand: string | null; category: string | null; barcode: string | null; sku: string | null }
type Packed = [number, string, string, string, string, string]
const here = path.dirname(fileURLToPath(import.meta.url))
const fixture = path.join(here, '..', '..', 'cloudflare', 'scripts', 'fixtures', 'search-core-catalog-sample.json')
const rows = (JSON.parse(readFileSync(fixture, 'utf8')) as { rows: Row[] }).rows
const PAGE_IDS = 2000

const catalog = new Map(rows.map((row) => [row.id, { ...row }]))
function fnv(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}
function servePage(page: number, have?: string) {
  const ids = [...catalog.keys()].sort((a, b) => a - b)
  const buckets = [...new Set(ids.map((id) => Math.floor(id / PAGE_IDS)))]
  const packed: Packed[] = ids.filter((id) => Math.floor(id / PAGE_IDS) === page).map((id) => {
    const row = catalog.get(id) as Row
    return [id, row.name || '', row.brand || '', row.category || '', row.barcode || '', row.sku || '']
  })
  const hash = fnv(`1:${page}:${JSON.stringify(packed)}`)
  if (have && have === hash) return { format: 1, page, buckets, pageIds: PAGE_IDS, hash, unchanged: true }
  return { format: 1, page, buckets, pageIds: PAGE_IDS, hash, rows: packed }
}

const requests: Array<{ page: number; have?: string }> = []
let denied = false
let stored: unknown = null
const { transport } = __productSearchIndexTest
transport.fetchPage = async (page, have) => {
  requests.push({ page, have })
  if (denied) throw Object.assign(new Error('forbidden'), { status: 403 })
  return servePage(page, have)
}
transport.readStored = async () => stored
transport.writeStored = async (value) => { stored = JSON.parse(JSON.stringify(value)) }
const nameOf = (id: number): string => String(catalog.get(id)?.name || '')

const buckets = servePage(0).buckets
assert.ok(buckets.length >= 2, 'fixture spans several pages')

const textSearch = (text: string) => { const { params, label } = productSearchRequest(text); return [params, label] }

// 1. Not ready yet: the pickers keep the server text search.
assert.equal(searchProductIndex('Blush Palette'), null)
assert.deepEqual(textSearch('Blush Palette'), [{ query: 'Blush Palette' }, { searchFallback: 'unready' }])
assert.deepEqual(productSearchSendParams('Blush Palette'), { query: 'Blush Palette', searchFallback: 'unready' })

// 2. First load: page 0, then every other occupied bucket.
await ensureProductSearchIndex()
assert.equal(productSearchIndexStatus(), 'ready')
assert.deepEqual(requests.map((r) => r.page).sort((a, b) => a - b), buckets)
assert.ok(requests.every((r) => !r.have), 'nothing held yet')
const blush = searchProductIndex('Blush Palette')
assert.ok(blush && blush.hits.slice(0, 30).some((hit) => /evil eye/i.test(nameOf(hit.id))))
const request = productSearchRequest('Blush Palette')
assert.equal(request.params.rankIds.split(',').length, blush.total)
assert.equal(request.params.rankTiers.length, blush.total)
assert.deepEqual(rankedIdParams(blush, 3).rankIds.split(',').map(Number), blush.hits.slice(0, 3).map((hit) => hit.id))
assert.deepEqual(textSearch('zzzz'), [{ query: 'zzzz' }, { searchFallback: 'empty' }], 'nothing found: the server is asked, and says why')
assert.deepEqual(request.label, {}, 'ranked ids carry no label')
assert.deepEqual(productSearchRequest('   ').params, {})
assert.ok(stored, 'the index is stored for the next session')

// 3. Revalidation: every held page goes out with its hash, all unchanged.
requests.length = 0
markProductSearchIndexStale()
await ensureProductSearchIndex()
assert.equal(requests.length, buckets.length)
assert.ok(requests.every((r) => typeof r.have === 'string' && r.have.length === 8))
const generationBefore = __productSearchIndexTest.state.generation

// 4. An edit on another device re-downloads its page; the rename is searchable.
const target = rows.find((row) => /evil eye/i.test(row.name)) as Row
;(catalog.get(target.id) as Row).name = 'Zzyzx Renamed Essence'
markProductSearchIndexStale()
await ensureProductSearchIndex()
assert.ok(__productSearchIndexTest.state.generation > generationBefore)
assert.equal(searchProductIndex('zzyzx')?.hits[0].id, target.id)
assert.ok(!searchProductIndex('evil eye')?.hits.some((hit) => hit.id === target.id), 'the old name no longer matches')

// 5. A new id range brings a new bucket; a vanished one is dropped.
catalog.set(46001, { id: 46001, name: 'Brand New Blush Palette Qwerty', brand: 'Hourglass', category: null, barcode: null, sku: null })
markProductSearchIndexStale()
await ensureProductSearchIndex()
assert.equal(searchProductIndex('qwerty')?.hits[0].id, 46001)
catalog.delete(46001)
markProductSearchIndexStale()
await ensureProductSearchIndex()
assert.equal(searchProductIndex('qwerty')?.total, 0)

// 6. A new session starts from the stored index before the network answers.
__productSearchIndexTest.reset()
let release: () => void = () => {}
const gate = new Promise<void>((resolve) => { release = resolve })
const realFetch = transport.fetchPage
transport.fetchPage = async (page, have) => { await gate; return realFetch(page, have) }
const loading = ensureProductSearchIndex()
for (let i = 0; i < 200 && productSearchIndexStatus() !== 'ready'; i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
assert.equal(productSearchIndexStatus(), 'ready', 'ready from storage')
assert.ok((searchProductIndex('zzyzx')?.total ?? 0) >= 1)
release()
await loading
transport.fetchPage = realFetch

// 7. A denied account keeps the server search.
__productSearchIndexTest.reset()
stored = null
denied = true
await ensureProductSearchIndex()
assert.equal(productSearchIndexStatus(), 'unavailable')
assert.equal(searchProductIndex('Blush Palette'), null)
assert.deepEqual(textSearch('Blush Palette'), [{ query: 'Blush Palette' }, { searchFallback: 'unready' }])

// 8. One typed text is one server search: the label of why the server is asked is no part of what reloads a list or of the
// client's read cache. The text is typed while the index loads, then the loaded index finds nothing.
const storage = new Map<string, string>([['businessos_user', JSON.stringify({ id: 1 })]])
Object.assign(globalThis, { window: {
  location: { origin: 'https://fixture.test' },
  localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => { storage.set(key, value) } },
  sessionStorage: { getItem: () => null },
  setTimeout: (fn: () => void, ms: number) => (ms === 10000 ? 1 : setTimeout(fn, ms)),
  clearTimeout, dispatchEvent: () => true, addEventListener: () => {}, removeEventListener: () => {},
} })
const http = await import('../src/api/http.ts')
const readScopes = await import('../src/api/actorReadScope.ts')
const queryHelpers = await import('../src/api/query.ts')
http.setSyncServerUrl('https://fixture.test')
readScopes.resetActorReadSession()
http.cacheClearAll()
const transportExports: any = {}
const dependencies: Record<string, unknown> = {
  './actorReadScope.ts': readScopes, './http.ts': http, './query.ts': queryHelpers,
  './queryCache.ts': { readCachedQueryResult: async () => null, writeCachedQueryResult: async () => {} },
}
new Function('exports', 'require', ts.transpileModule(readFileSync(path.join(here, '..', 'src', 'api', 'productReadTransport.ts'), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText)(transportExports, (name: string) => dependencies[name])
const serverSearches: string[] = []
const realGlobalFetch = globalThis.fetch
globalThis.fetch = (async (url: unknown) => {
  if (String(url).includes('/api/products/search?')) serverSearches.push(String(url))
  return new Response(JSON.stringify({ items: [], total: 0 }), { status: 200, headers: { 'content-type': 'application/json' } })
}) as typeof fetch
try {
  __productSearchIndexTest.reset()
  denied = false
  stored = null
  const send = (request: any) => transportExports.searchProducts({ ...request.params, ...request.label })
  const whileLoading = productSearchRequest('zzzz')
  await send(whileLoading)
  await ensureProductSearchIndex()
  assert.equal(productSearchIndexStatus(), 'ready')
  const loaded = productSearchRequest('zzzz')
  assert.equal(loaded.result?.total, 0)
  await send(loaded)
  assert.equal(serverSearches.length, 1, `one typed text is one server search: ${serverSearches.join(' ')}`)
  assert.equal(JSON.stringify(loaded.params), JSON.stringify(whileLoading.params), 'the reload key is the same text before and after the index loads')
  assert.match(serverSearches[0], /[?&]searchFallback=unready(&|$)/, 'the request that went out still says why')
  assert.deepEqual([whileLoading.label, loaded.label], [{ searchFallback: 'unready' }, { searchFallback: 'empty' }])
} finally { globalThis.fetch = realGlobalFetch }

// The till and the Products page build their reload key from params alone and add the label where the request is built.
for (const [file, term] of [['pos/POS.tsx', 'debouncedProductSearch'], ['products/Products.tsx', 'cleanedSearchQuery']]) {
  const source = readFileSync(path.join(here, '..', 'src', 'components', file), 'utf8')
  assert.match(source, new RegExp(`const request = productSearchRequest\\(${term}, \\{ mode: searchMode \\}\\)\\s+searchLabelRef\\.current = request\\.label\\s+const key = JSON\\.stringify\\(request\\.params\\)`), `${file}: the key`)
  assert.match(source, /\.\.\.\(JSON\.parse\(productSearchParamsKey\) as Record<string, string>\),\s+\.\.\.searchLabelRef\.current,/, `${file}: the request`)
}

// Stock In, Promotions and the import picker send at once: each puts the label in the request, or the server counts that search as unlabelled.
for (const [file, sent] of [
  ['inventory/FastStockInModal.tsx', '...productSearchSendParams(text),'],
  ['promotions/PromotionsPage.tsx', 'searchProducts({ ...productSearchSendParams(query.trim()), pageSize: 12 })'],
  ['products/import/BulkImportModal.tsx', 'searchProducts?.({ ...productSearchSendParams(needle), pageSize: 8 })'],
]) {
  const source = readFileSync(path.join(here, '..', 'src', 'components', file), 'utf8')
  const sendsLabel = (text: string) => text.includes(sent)
  assert.ok(sendsLabel(source), `${file}: the search carries the label`)
  assert.ok(!sendsLabel(source.replace(/productSearchSendParams\(([^()]*(?:\(\))?)\)/, 'productSearchRequest($1).params')), `${file}: control, the label taken away is seen`)
}

console.log('PASS productSearchIndex')
