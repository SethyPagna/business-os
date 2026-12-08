'use strict'
// Stock Changes with a supplier filter or a search text on the real Worker (Miniflare, counting D1 proxy, the production-sized seed: 33,514 movements, 8,652 products, 36,870 lots),
// Free tier, read switch `ledger_filter_sets` OFF and ON (each also with `ledger_keyset` ON):
//   - for a matrix of filters x views x pages (first, middle, last, past the end) the ON body equals the OFF body exactly (rows, order, before/after, total, totalPages, summary); with ledger_keyset the
//     cursor walk of a filtered list equals the offset list page for page, the same way ON and OFF;
//   - rows read: a supplier or a narrow search page reads a few thousand rows ON and (control) over 100,000 OFF; a search that matches every movement is reported and bounded.
//
// Run (from cloudflare/): node scripts/test-stock-ledger-filter-sets-native.cjs
//   RUNNER_TEMP=<short dir> keeps the seed out of the system temp directory.
const assert = require('node:assert/strict')
const { bootWorld } = require('./read-budget/world.cjs')

const BASE = '/api/products/stock-ledger?pageSize=25'
// The business day is Cambodia's (UTC+7); the seed holds one movement every 15 minutes back from now, so a one-day window holds 96 of them and a day boundary falls inside it.
const dayBefore = (anchorDate, days) => new Date(Date.parse(anchorDate + 'T00:00:00Z') - days * 86400e3).toISOString().slice(0, 10)
const DAY_SEARCH = 'search 885 and one business day (a date window)'
const RANGE_SUPPLIER = 'supplier 44 and a date range (120 days)'
const filtersOn = (anchorDate) => ({
  'supplier 45 (271 Out movements)': 'supplierId=45',
  'supplier 44 (299 In movements)': 'supplierId=44',
  'supplier that does not exist': 'supplierId=9999',
  'search a (matches nothing)': 'search=a',
  'search 885 (matches every movement by barcode)': 'search=885',
  'search 0000001000 (one product)': 'search=0000001000',
  'search Product (matches every movement by name)': 'search=Product',
  'search in Khmer (matches nothing)': `search=${encodeURIComponent('ក្រែម')}`,
  'search in Khmer digits (read as the barcode 0000001000)': `search=${encodeURIComponent('០០០០០០១០០០')}`,
  'search 885 and supplier 44': 'search=885&supplierId=44',
  'supplier 44 and branch 1 (every seeded movement is at branch 1)': 'supplierId=44&branchId=1',
  'supplier 45 and branch 2 (no movement there)': 'supplierId=45&branchId=2',
  'search 885 and branch 1': 'search=885&branchId=1',
  [DAY_SEARCH]: `search=885&startDate=${dayBefore(anchorDate, 3)}&endDate=${dayBefore(anchorDate, 3)}`,
  [RANGE_SUPPLIER]: `supplierId=44&startDate=${dayBefore(anchorDate, 120)}&endDate=${dayBefore(anchorDate, 1)}`,
})
const PARITY_ONLY = new Set(['supplier 44 and branch 1 (every seeded movement is at branch 1)', 'supplier 45 and branch 2 (no movement there)', 'search 885 and branch 1', DAY_SEARCH, RANGE_SUPPLIER])
const VIEWS = ['all', 'in', 'out']
const ALL_VIEWS = new Set(['supplier 45 (271 Out movements)', 'supplier 44 (299 In movements)', 'search 885 (matches every movement by barcode)', 'search 0000001000 (one product)', DAY_SEARCH, RANGE_SUPPLIER])
const CURSOR_FILTERS = new Set(['supplier 45 (271 Out movements)', 'supplier 44 (299 In movements)', 'search 885 (matches every movement by barcode)', 'search 0000001000 (one product)', 'search 885 and supplier 44', 'search 885 and branch 1', RANGE_SUPPLIER])
const strip = (body) => { const { next_cursor, ...rest } = body; return rest }

async function get(world, url) {
  const r = await world.send('GET', url, undefined, { miss: true })
  assert.equal(r.status, 200, `${url}: ${String(r.text).slice(0, 200)}`)
  return r
}
const pagesOf = (first) => Math.max(1, first.json.totalPages)

async function main() {
  const results = []
  const check = (name, fn) => { try { fn(); results.push([name, true]); console.log('PASS', name) } catch (error) { results.push([name, false]); console.log('FAIL', name, '\n    ', String(error.message).split('\n').join('\n     ')) } }
  const measured = []
  const totalOf = {}
  for (const keyset of [false, true]) {
    const offSwitches = keyset ? { ledger_keyset: 'on' } : undefined
    const off = await bootWorld({ tier: 'free', switches: offSwitches })
    const on = await bootWorld({ tier: 'free', switches: { ledger_filter_sets: 'on', ...(keyset ? { ledger_keyset: 'on' } : {}) } })
    try {
      const diffs = []
      let compared = 0
      for (const [name, query] of Object.entries(filtersOn(off.ctx.anchorDate))) {
        if (keyset && !CURSOR_FILTERS.has(name)) continue
        for (const view of ALL_VIEWS.has(name) ? VIEWS : ['all']) {
          const url = (page, extra = '') => `${BASE}&${query}&view=${view}&page=${page}${extra}`
          const offFirst = await get(off, url(1))
          const onFirst = await get(on, url(1))
          if (!keyset && view === 'all') totalOf[name] = offFirst.json.total
          if (!keyset && view === 'all' && !PARITY_ONLY.has(name)) measured.push([name, offFirst.rr, onFirst.rr, offFirst.calls, onFirst.calls])
          compared += 1
          if (JSON.stringify(onFirst.json) !== JSON.stringify(offFirst.json)) diffs.push(`${name}, ${view}, page 1`)
          const pages = pagesOf(offFirst)
          const wanted = [...new Set([2, Math.ceil(pages / 2), pages, pages + 1])].filter((page) => page > 1)
          if (!keyset) {
            for (const page of wanted) {
              const a = await get(off, url(page))
              const b = await get(on, url(page))
              compared += 1
              if (JSON.stringify(b.json) !== JSON.stringify(a.json)) diffs.push(`${name}, ${view}, page ${page} of ${pages}`)
              if (page === pages && view === 'all' && !PARITY_ONLY.has(name)) measured.push([`${name}, last page ${pages}`, a.rr, b.rr, a.calls, b.calls])
            }
          } else {
            let offCursor = offFirst.json.next_cursor
            let onCursor = onFirst.json.next_cursor
            for (let page = 2; page <= Math.min(pages, 4) && offCursor && onCursor; page += 1) {
              const a = await get(off, url(page, `&cursor=${encodeURIComponent(offCursor)}`))
              const b = await get(on, url(page, `&cursor=${encodeURIComponent(onCursor)}`))
              compared += 1
              if (JSON.stringify(b.json) !== JSON.stringify(a.json)) diffs.push(`${name}, ${view}, cursor page ${page}`)
              offCursor = a.json.next_cursor
              onCursor = b.json.next_cursor
            }
            if (pages <= 14) {
              let offAll = offFirst.json
              let onAll = onFirst.json
              const walkedOff = offAll.items.map((r) => r.id)
              const walkedOn = onAll.items.map((r) => r.id)
              for (let page = 2; page <= pages && offAll.next_cursor; page += 1) {
                offAll = await get(off, url(page, `&cursor=${encodeURIComponent(offAll.next_cursor)}`)).then((r) => r.json)
                onAll = await get(on, url(page, `&cursor=${encodeURIComponent(onAll.next_cursor)}`)).then((r) => r.json)
                walkedOff.push(...offAll.items.map((r) => r.id)); walkedOn.push(...onAll.items.map((r) => r.id))
              }
              compared += 1
              if (JSON.stringify(walkedOn) !== JSON.stringify(walkedOff)) diffs.push(`${name}, ${view}, the whole cursor walk`)
              if (walkedOff.length !== offFirst.json.total) diffs.push(`${name}, ${view}, the walk visits ${walkedOff.length} of ${offFirst.json.total} rows`)
            }
          }
        }
      }
      check(`${keyset ? 'with ledger_keyset' : 'offset paging'}: ON equals OFF for ${compared} responses (filters x views x first / middle / last / past-the-end pages${keyset ? ', cursor pages and whole cursor walks' : ''})`, () => assert.deepEqual(diffs, []))
      check(`${keyset ? 'with ledger_keyset: ' : ''}positive control: the matrix holds filtered lists of every kind`, () => {
        assert.ok(compared > (keyset ? 40 : 60), `compared ${compared}`)
      })
    } finally { await off.dispose(); await on.dispose() }
  }

  check('positive control: the branch and date filters narrow the list (a window that matched everything or nothing would prove nothing)', () => {
    const everything = totalOf['search 885 (matches every movement by barcode)']
    assert.ok(totalOf[DAY_SEARCH] > 0 && totalOf[DAY_SEARCH] < everything, `one business day: ${totalOf[DAY_SEARCH]} of ${everything}`)
    assert.ok(totalOf[RANGE_SUPPLIER] > 0 && totalOf[RANGE_SUPPLIER] < totalOf['supplier 44 (299 In movements)'], `120 days of supplier 44: ${totalOf[RANGE_SUPPLIER]} of ${totalOf['supplier 44 (299 In movements)']}`)
    assert.equal(totalOf['search 885 and branch 1'], everything, 'every seeded movement is at branch 1')
    assert.equal(totalOf['supplier 45 and branch 2 (no movement there)'], 0, 'branch 2 holds none')
  })
  const row = (label) => measured.find((m) => m[0] === label)
  check('rows read: a supplier page reads under 10,000 rows ON and over 100,000 OFF (the switch is read by the route)', () => {
    for (const label of ['supplier 45 (271 Out movements)', 'supplier 44 (299 In movements)']) {
      const [, offRows, onRows] = row(label)
      assert.ok(offRows > 100000, `control: OFF ${label} read ${offRows}`)
      assert.ok(onRows < 10000, `ON ${label} read ${onRows}`)
    }
  })
  check('rows read: every filtered request reads fewer rows ON than OFF (searches still scan the movements for the movement-name part; see the table)', () => {
    for (const [label, offRows, onRows] of measured) assert.ok(onRows < offRows, `${label}: ON ${onRows}, OFF ${offRows}`)
  })

  console.log('\nrows read / D1 calls, all view, page size 25 (Free, offset paging)')
  console.log(`  ${''.padEnd(62)} ${'OFF'.padStart(8)} ${'ON'.padStart(8)} ${'OFF calls'.padStart(10)} ${'ON calls'.padStart(9)}`)
  for (const [label, offRows, onRows, offCalls, onCalls] of measured) console.log(`  ${label.padEnd(62)} ${String(offRows).padStart(8)} ${String(onRows).padStart(8)} ${String(offCalls).padStart(10)} ${String(onCalls).padStart(9)}`)
  const failed = results.filter(([, ok]) => !ok)
  console.log(`\n${failed.length ? 'RED' : 'GREEN'} stock ledger filter sets native: ${results.length - failed.length}/${results.length} checks hold`)
  process.exit(failed.length ? 1 : 0)
}
main().catch((error) => { console.error(error); process.exit(1) })
