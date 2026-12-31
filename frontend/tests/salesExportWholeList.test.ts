// The "Export filtered time range" and "Export <status>" menu items save every sale the filters match, not the page on screen.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { exportIsCut } from '../src/utils/exportSteps.ts'

const sales = readFileSync(new URL('../src/components/sales/Sales.tsx', import.meta.url), 'utf8')
const menu = sales.slice(sales.indexOf('  const salesExportItems ='), sales.indexOf('  const salesFilterSections ='))
for (const key of ['export_filtered_status', 'export_filtered_time_range']) {
  const item = menu.split('\n').find((line) => line.includes(`'${key}'`))
  assert.ok(item, `${key} stays in the menu`)
  assert.match(item!, /openWholeExport\(/, `${key} reads every matching sale`)
  assert.doesNotMatch(item!, /exportVisibleSales|\(filtered,/, `${key} does not save the page on screen`)
}
assert.match(menu, /'export_visible_sales'.*exportVisibleSales\(filtered, 'sales-visible'\)/, '"Export visible sales" stays the page')
assert.match(sales, /const openWholeExport = [^]*?if \(!canExportSales\)/, 'the same export permission as before')
assert.match(sales, /canExport=\{\(\) => canExportSales\}/, 'the window asks the permission again before it saves')

const { readSalesExportList } = await import('../src/utils/salesExportList.ts')

type Sale = { id: number; created_at: string }
const sale = (id: number): Sale => ({ id, created_at: `2026-12-${String(1 + Math.floor(id / 20)).padStart(2, '0')} 08:00:${String(id % 20).padStart(2, '0')}` })
const all = Array.from({ length: 250 }, (_, index) => sale(index + 1))

function server(rows: Sale[], counted = rows.length) {
  const asked: URLSearchParams[] = []
  const get = async (path: string) => {
    const url = new URL(path, 'http://x')
    asked.push(url.searchParams)
    if (url.pathname === '/api/sales/stats') return { total_count: counted }
    const after = Number(url.searchParams.get('afterId'))
    return rows.filter((row) => row.id > after).slice(0, Number(url.searchParams.get('limit')))
  }
  return { get, asked }
}
const options = () => ({ signal: new AbortController().signal, onProgress: (_loaded: number, _total: number) => {} })

{
  const { get, asked } = server(all)
  const seen: string[] = []
  const answer = await readSalesExportList<Sale>(get, { status: 'completed', startDate: '2026-12-01', search: 'dara' }, 'desc', { ...options(), onProgress: (loaded, total) => seen.push(`${loaded}/${total}`) })
  assert.equal(answer.rows.length, 250, 'every sale, past the page on screen')
  assert.equal(exportIsCut(answer), false)
  assert.deepEqual([answer.rows[0].id, answer.rows[249].id], [250, 1], 'newest first, as the page')
  assert.deepEqual(seen, ['100/250', '200/250', '250/250'], 'the person sees how far it is')
  for (const query of asked) {
    assert.deepEqual([query.get('status'), query.get('startDate'), query.get('search')], ['completed', '2026-12-01', 'dara'], 'the count and every step carry the filters')
  }
  const oldest = await readSalesExportList<Sale>(server(all).get, {}, 'asc', options())
  assert.equal(oldest.rows[0].id, 1)
}
{
  const answer = await readSalesExportList<Sale>(server(all.slice(0, 120), 130).get, {}, 'desc', options())
  assert.equal(exportIsCut(answer), true, 'fewer sales than the server counted never pass as the whole')
}
{
  const answer = await readSalesExportList<Sale>(async (path) => (path.startsWith('/api/sales/stats') ? { total_count: 300 } : all.slice(0, 100)), {}, 'desc', options())
  assert.equal(answer.stopped, true, 'a server that ignores the place stops the walk instead of repeating rows')
}
{
  const stop = new AbortController()
  const { get, asked } = server(all)
  await assert.rejects(readSalesExportList<Sale>(get, {}, 'desc', { signal: stop.signal, onProgress: () => stop.abort() }))
  assert.equal(asked.length, 2, 'nothing more is asked after cancel')
}
console.log('salesExportWholeList: ok')
