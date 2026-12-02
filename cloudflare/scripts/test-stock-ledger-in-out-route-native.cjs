'use strict'
// F29 b3e on the real Worker (Miniflare, counting D1 proxy, the production-sized seed): GET /api/products/stock-ledger with view=in / view=out, alone and with the branch
// filter, read switch ledger_keyset OFF, Free tier. The page the route answers (counted from the nearer end when the page lies there) is the plain instant order's page, row
// for row (ids and order), with the count and the number of pages unchanged, at the first, second, middle, second-to-last and last page; the rows read at the last page
// stay under the Free ceiling (90,000).
// Run (from cloudflare/): node scripts/test-stock-ledger-in-out-route-native.cjs
//   RUNNER_TEMP=<short dir> keeps the seed out of the system temp directory.
const assert = require('node:assert/strict')
const { bootWorld } = require('./read-budget/world.cjs')
const { measureGet } = require('./read-budget/runner.cjs')

const PAGE = 25
const FREE_ROWS = 90000
const OUT_LIST = "'remove','sale','supplier_return','return_reversal','transfer_out','row_move_out','move_out','write_off','damage_out','replacement_out','out'"
const INSTANT = "COALESCE(strftime('%Y-%m-%d %H:%M:%f', m.created_at), m.created_at)"

async function main() {
  const world = await bootWorld({ tier: 'free' })
  const results = []
  const check = (name, fn) => { try { fn(); results.push(true); console.log('PASS', name) } catch (error) { results.push(false); console.log('FAIL', name, '\n    ', String(error.message).split('\n').join('\n     ')) } }
  try {
    const sets = {
      'In': { query: 'view=in', where: `WHERE m.movement_type NOT IN (${OUT_LIST})` },
      'Out': { query: 'view=out', where: `WHERE m.movement_type IN (${OUT_LIST})` },
      'Branch 1 + In': { query: 'view=in&branchId=1', where: `WHERE m.branch_id = 1 AND m.movement_type NOT IN (${OUT_LIST})` },
      'Branch 1 + Out': { query: 'view=out&branchId=1', where: `WHERE m.branch_id = 1 AND m.movement_type IN (${OUT_LIST})` },
    }
    for (const [name, { query, where }] of Object.entries(sets)) {
      const total = Number((await world.all(`SELECT COUNT(*) AS n FROM inventory_movements m ${where}`))[0].n)
      const last = Math.ceil(total / PAGE)
      assert.ok(total > 5000, `the seed's ${name} list is large (${total})`)
      for (const page of [1, 2, Math.floor(last / 2), last - 1, last]) {
        const url = `/api/products/stock-ledger?page=${page}&pageSize=${PAGE}&${query}`
        await world.send('GET', url, undefined, { miss: true })
        const r = await world.send('GET', url, undefined, { miss: true })
        const expected = (await world.all(`SELECT m.id FROM inventory_movements m ${where} ORDER BY ${INSTANT} DESC, m.id DESC LIMIT ${PAGE} OFFSET ${(page - 1) * PAGE}`)).map((row) => row.id)
        check(`${name}, page ${page} of ${last}: the plain instant order's page, same total and page count`, () => {
          assert.equal(r.status, 200, r.text.slice(0, 200))
          assert.deepEqual(r.json.items.map((row) => row.id), expected)
          assert.equal(r.json.total, total)
          assert.equal(r.json.totalPages, last)
          assert.equal(r.json.page, page)
        })
      }
      const m = await measureGet(world, { id: `route-${name}`, url: `/api/products/stock-ledger?page=${last}&pageSize=${PAGE}&${query}`, switches: undefined }, { cold: true, statements: false })
      check(`${name}, last page ${last}: ${m.warm.rowsRead} rows read, under ${FREE_ROWS}`, () => assert.ok(m.warm.rowsRead < FREE_ROWS))
    }
  } finally { await world.dispose() }
  console.log(results.every(Boolean) ? `GREEN stock ledger In/Out route native: ${results.length}/${results.length} checks hold` : 'RED')
  process.exitCode = results.every(Boolean) ? 0 : 1
}
main().catch((e) => { console.error(e); process.exitCode = 1 })
