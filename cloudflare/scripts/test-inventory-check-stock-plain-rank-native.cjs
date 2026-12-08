'use strict'
// The Inventory Check list ranks and filters by stock on the PLAIN branch stock shown on each row (the branch's units plus its held units there), not on the verified figure.
// The verified figure and its flag are read for the page rows only, so a row that has none still shows `quantity: null` and its diagnostic, but sits where its units put it
// (owner, 2 Dec 2026). Fixture on the read-budget world (ic_simple on), written under a stock permit in one batch:
//   A: no units in branch 1 while its dated lots there hold stock (lot_exceeds_ordinary: verified NULL), renamed so it sorts first among the zero-stock families.
//   B: 400,000 units plus 200,000 held in branch 1 plus a held lot of no branch (unallocated_damaged: verified NULL in every branch); X: 500,000 units, nothing wrong.
//        B ranks first only because its held units count (600,000 against X's 500,000).
//   C: 3 units (low) with lots above them (verified NULL); C2: same name, 100,000 units (not low): a sibling that must not show on a low-stock page.
// A, B, X and the C pair each get a name no other product has: a family ranks by the SUM of its rows, so a seed twin sharing a name would add its units to the family
// (the seed names repeat, and B's family once took C's and C2's 100,003 units, which hid the held-units mutant).
// Before the writes the same requests give the ordinary answers (the positive control: the fixture is what moves them).
//
// Run: node scripts/test-inventory-check-stock-plain-rank-native.cjs
const assert = require('node:assert/strict')
const path = require('node:path')
const RB = path.join(__dirname, 'read-budget')
const { bootWorld } = require(path.join(RB, 'world.cjs'))
const { prepareWorld, getSwitches } = require(path.join(RB, 'runner.cjs'))
const { loadBudgets, passOf } = require(path.join(RB, 'budgets.cjs'))

const BASE = '/api/inventory-checks/products?branchId=1'
const LEAF = `p.is_active=1 AND p.is_group=0 AND p.parent_id IS NULL AND NOT EXISTS (SELECT 1 FROM products c WHERE c.parent_id=p.id)
  AND p.barcode IS NOT NULL AND p.barcode<>'' AND NOT EXISTS (SELECT 1 FROM damaged_stock_lots d WHERE d.product_id=p.id)`

async function main() {
  const budgets = loadBudgets()
  const world = await bootWorld({ tier: passOf(budgets, 'free').tier, switches: getSwitches(budgets) })
  try {
    await prepareWorld(world)
    await world.addSwitches(['ic_simple'], { without: [] })
    const get = async url => {
      await world.restart()
      const r = await world.send('GET', url, undefined, { miss: true })
      assert.equal(r.status, 200, `${url} -> ${r.status} ${String(r.text).slice(0, 200)}`)
      return r.json
    }
    const rows = json => json.items.filter(item => item.checkable)
    const firstId = json => rows(json)[0] && rows(json)[0].id
    const withLot = (await world.all(`SELECT p.id,p.barcode,p.name FROM products p JOIN product_batches b ON b.variant_product_id=p.id
      JOIN branch_batch_stock s ON s.batch_id=b.id AND s.branch_id=1 AND s.quantity>0 WHERE ${LEAF} GROUP BY p.id ORDER BY p.id LIMIT 2`))
    const others = (await world.all(`SELECT p.id,p.barcode FROM products p WHERE ${LEAF} AND p.id NOT IN (${withLot.map(x => x.id).join(',')}) ORDER BY p.id LIMIT 3`))
    assert.equal(withLot.length + others.length, 5, 'the world has the products the fixture needs')
    const [A, C] = withLot, [B, X, C2] = others
    const aUrl = `${BASE}&stockState=out_of_stock&query=${encodeURIComponent(A.barcode)}`
    const CNAME = 'pin c'
    const cUrl = `${BASE}&stockState=low_stock&query=${encodeURIComponent(CNAME)}`
    const desc = `${BASE}&sortBy=stock&sortDirection=desc&page=1&pageSize=20`, asc = `${BASE}&sortBy=stock&sortDirection=asc&page=1&pageSize=20`

    const before = { out: await get(aUrl), desc: await get(desc), asc: await get(asc) }
    assert.ok(!rows(before.out).some(item => item.id === A.id), 'control: A holds stock, so it is not out of stock before the fixture')
    assert.notEqual(firstId(before.desc), B.id, 'control: B is not first by stock before the fixture')
    assert.notEqual(firstId(before.asc), A.id, 'control: A is not first by ascending stock before the fixture')

    const permit = "INSERT INTO system_flags(key,value,updated_at) SELECT 'stock_transaction_permit',value,CURRENT_TIMESTAMP FROM system_flags WHERE key='stock_schema_epoch'"
    const run = (sql, ...values) => world.db.prepare(sql).bind(...values)
    const UPSERT = 'INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(?,1,?) ON CONFLICT(product_id,branch_id) DO UPDATE SET quantity=excluded.quantity'
    await world.db.batch([run(permit),
      run("UPDATE products SET name='!!! pin a' WHERE id=?", A.id), run('UPDATE branch_stock SET quantity=0 WHERE product_id=? AND branch_id=1', A.id),
      run("UPDATE products SET name='pin b' WHERE id=?", B.id), run(UPSERT, B.id, 400000),
      run("INSERT INTO damaged_stock_lots(product_id,branch_id,quantity,quantity_remaining,reason) VALUES(?,NULL,1,1,'pin'),(?,1,200000,200000,'pin')", B.id, B.id),
      run("UPDATE products SET name='pin x' WHERE id=?", X.id), run(UPSERT, X.id, 500000),
      run('UPDATE branch_stock SET quantity=3 WHERE product_id=? AND branch_id=1', C.id), run('UPDATE products SET low_stock_threshold=5 WHERE id=?', C.id),
      run('UPDATE products SET name=? WHERE id IN (?,?)', CNAME, C.id, C2.id), run(UPSERT, C2.id, 100000),
      run("DELETE FROM system_flags WHERE key='stock_transaction_permit'")])

    const plain = async id => (await world.all('SELECT COALESCE((SELECT SUM(quantity) FROM branch_stock WHERE product_id=?1 AND branch_id=1),0)+COALESCE((SELECT SUM(quantity_remaining) FROM damaged_stock_lots WHERE product_id=?1 AND branch_id=1),0) AS n', id))[0].n
    assert.deepEqual([await plain(B.id), await plain(X.id)], [600000, 500000], 'fixture: B 400,000 units plus 200,000 held, X 500,000')
    const out = await get(aUrl)
    const aRow = rows(out).find(item => item.id === A.id)
    assert.ok(aRow, '1: out of stock includes A, which has no verified figure')
    assert.equal(aRow.quantity, null, '1: its row still shows no verified figure')
    assert.equal(aRow.stock_consistent, false, '1: and its flag')
    assert.match(String(aRow.stock_diagnostics), /lot_exceeds_ordinary/, '1: and its diagnostic')

    const high = await get(desc)
    assert.equal(firstId(high), B.id, '2: B (no verified figure, 600,000 units with its held ones) is first by stock, not on the last page')
    assert.equal(rows(high)[0].quantity, null, '2: B still shows no verified figure')
    assert.ok(rows(high).some(item => item.id === X.id), '2: X is on the first page')
    const top = rows(await get(desc.replace('pageSize=20', 'pageSize=1')))
    assert.equal(top[0] && top[0].id, B.id, '2: a page of one family holds B alone (its held units put it above X)')
    const beforeX = rows(high).slice(0, rows(high).findIndex(item => item.id === X.id))
    const family = item => String(item.name).trim().toLowerCase()
    assert.ok(beforeX.length > 0 && beforeX.every(item => family(item) === family(rows(high)[0])), '2: held units count: only B and its family rows (400,000 + 200,000) come before X (500,000)')

    const low = await get(cUrl)
    const ids = rows(low).map(item => item.id)
    assert.ok(ids.includes(C.id), '3: low stock includes C, which has no verified figure')
    assert.ok(!ids.includes(C2.id), '3: and not its sibling that is not low (the page rows re-test the stock condition)')

    const low1 = await get(asc)
    assert.equal(firstId(low1), A.id, '4: A (0 units, no verified figure) is first by ascending stock, not on the last page')
    const lastPage = await get(asc.replace('page=1', `page=${low1.totalPages}`))
    assert.ok(!rows(lastPage).some(item => item.id === A.id) && rows(lastPage).some(item => item.id === B.id), '4: the last ascending page ends with B, the most stock, and no longer holds A')

    const searched = rows(await get(`${desc.replace('pageSize=20', 'pageSize=1')}&query=${encodeURIComponent(C.barcode)}`))
    assert.deepEqual(searched.map(item => item.id), [C.id], '5: a stock sort with a search ranks only the searched rows (C has 3 units, far below the top rows)')
  } finally { await world.dispose() }
  console.log('PASS the stock sort and the stock filters rank by the plain branch stock; rows keep the verified figure and flag')
}
main().catch(error => { console.error(error); process.exit(1) })
