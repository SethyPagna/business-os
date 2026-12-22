'use strict'
// The count-list row after approval (a126, owner 10 Dec 2026): the three moments of a product row, read from the product's LATEST count at the branch.
//   not counted | waiting (that count's session is waiting) | checked (approved, or NULL = an old count)
// A Set-made record (scope.closes / scope.reopens) is looked through one step to the count it closed or reopened. Pinned over the real routes and migrations (harness/inv-app.cjs):
//   overlay   approval and before_quantity of the latest count; before_quantity only with the stock field; a Set's record shows the COUNT's baseline and approval
//   chips     summary.waiting = rows whose latest count waits; tapping checkState=waiting lists exactly those; ok / issue still answer 200
//   version   the count approve route and the task approve batch move inventory_checks, so a cached summary is read again
//   cost      the overlay batch statement count is unchanged
// Run: node scripts/test-inventory-check-count-row-native.cjs
const assert = require('node:assert/strict')
const { createInvApp } = require('./harness/inv-app.cjs')

let checks = 0
function check(label, cond, detail) { if (!cond && detail) console.log(typeof detail === 'function' ? detail() : detail); assert.ok(cond, `FAIL: ${label}`); checks++; console.log(`  ok  ${label}`) }

const MOUNT = { '/api/products': 'routes/products.ts', '/api/inventory-checks/products': 'routes/inventoryCheckProducts.ts', '/api/inventory-checks': 'routes/inventoryChecks.ts' }
const T = (n) => `2026-12-${String(1 + Math.floor(n / 24)).padStart(2, '0')}T${String(n % 24).padStart(2, '0')}:00:00.000Z`
const PRODUCTS = [1, 2, 3, 4, 5, 6, 7]
// [session id, product, state, counted, baseline, time, approval_state, scope]
const COUNTS = [
  ['c-wait', 2, 'done', 8, 8, T(1), 'waiting', '{"membership":"submission"}'],
  ['c-diff-wait', 3, 'issue', 5, 8, T(2), 'waiting', '{"membership":"submission"}'],
  ['c-ok', 4, 'done', 8, 8, T(3), 'approved', '{"membership":"submission"}'],
  ['c-old', 5, 'issue', 5, 8, T(4), null, '{}'],
  // product 6: an approved count, then a newer waiting one
  ['c-6-old', 6, 'done', 8, 8, T(5), 'approved', '{"membership":"submission"}'],
  ['c-6-new', 6, 'done', 9, 8, T(6), 'waiting', '{"membership":"submission"}'],
  // product 7: a waiting count, then a Set from Inventory made the stock match: the latest record is the Set's
  ['c-7', 7, 'issue', 5, 8, T(7), 'waiting', '{"membership":"submission"}'],
]
const SETS = [['set-7', 7, 'done', 5, 5, T(8), null, '{"membership":"stock_set","operation":"op-7","closes":"c-7"}']]

function load(raw, seedStockFixture, extra = []) {
  seedStockFixture(raw.db, () => {
    for (const table of ['inventory_check_approvals', 'inventory_check_items', 'inventory_check_sessions', 'branch_stock', 'products']) raw.prepare(`DELETE FROM ${table}`).run()
    for (const id of PRODUCTS) {
      raw.prepare(`INSERT INTO products(id,name,sku,barcode,stock_quantity,selling_price_usd,selling_price_khr,cost_price_usd,cost_price_khr,brand,category,is_active,created_at,updated_at)
        VALUES(?,?,?,?,8,9.5,38000,4,16000,'Brand','Cat',1,'2026-09-01 00:00:00','2026-09-01 00:00:00')`).run([id, `Product ${id}`, `SKU${id}`, `88500${id}`])
      raw.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(?,1,8)').run([id])
    }
    for (const [sid, product, state, counted, baseline, at, approval, scope] of [...COUNTS, ...SETS, ...extra]) {
      raw.prepare(`INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,status,scope_json,started_at,updated_at,closed_at,approval_state,waiting_at) VALUES(?,NULL,1,72,?,'closed',?,?,?,?,?,?)`)
        .run([sid, sid, scope, at, at, at, approval, approval === 'waiting' ? at : null])
      raw.prepare(`INSERT INTO inventory_check_items(session_id,product_id,branch_id,product_snapshot_json,baseline_quantity,baseline_json,state,counted_quantity,reason,revision,updated_by,updated_at)
        VALUES(?,?,1,'{}',?,'{}',?,?,?,1,72,?)`).run([sid, product, baseline, state, counted, state === 'issue' ? 'Short' : null, at])
    }
  })
}
const make = (sourceEdits = {}, extra = []) => {
  const app = createInvApp({ mount: MOUNT, seed: (raw, seed) => load(raw, seed, extra), sourceEdits })
  app.setSwitch('ic_wired', 'on'); app.setSwitch('ic_fix_stock', 'off')
  return app
}
const fresh = (app, who) => { app.setUser(app.users[who]); app.clearCaches(); app.kv.clear() }
const overlay = async (app, who) => { fresh(app, who); const r = await app.get(`/api/inventory-checks/overlay?branchId=1&ids=${PRODUCTS.join(',')}`); assert.equal(r.status, 200, JSON.stringify(r.json)); return new Map(r.json.items.map((e) => [e.product_id, e])) }
const ids = (r) => ((r.json && r.json.items) || []).map((x) => x.id).sort((a, b) => a - b)

;(async () => {
  const app = make()
  const stock = await overlay(app, 'checker')
  const pick = (map, id) => map.get(id).check && { approval: map.get(id).check.approval, before: map.get(id).check.before_quantity }
  check('1 never counted: no count entry at all', stock.get(1).check === undefined)
  check('2 a waiting count: approval waiting', pick(stock, 2).approval === 'waiting')
  check('3 a differing waiting count: approval waiting, the figure counted is sent', pick(stock, 3).approval === 'waiting' && stock.get(3).check.counted_quantity === 5)
  check('4 an approved count: approval approved, Before is the stock at the count', JSON.stringify(pick(stock, 4)) === JSON.stringify({ approval: 'approved', before: 8 }))
  check('5 an old count (no approval state), even a differing one: approval null (shown as checked)', pick(stock, 5).approval === null && pick(stock, 5).before === 8)
  check('10 a newer waiting count over an approved one: the newest decides (waiting)', pick(stock, 6).approval === 'waiting' && stock.get(6).check.counted_quantity === 9)
  check('8 a Set from Inventory over a still-waiting count: waiting, looked through to the count it closed; Before is the COUNT baseline (8), not the Set figure (5)', JSON.stringify(pick(stock, 7)) === JSON.stringify({ approval: 'waiting', before: 8 }), () => JSON.stringify(stock.get(7)))
  check('8b the Set record keeps its own counted figure and seen figure (Fix stock reads seen_quantity)', stock.get(7).check.counted_quantity === 5 && stock.get(7).check.seen_quantity === 5)

  const blind = await overlay(app, 'blind')
  check('12/20 a viewer without the stock field gets approval but never before_quantity or seen_quantity', [2, 3, 4, 5, 7].every((id) => blind.get(id).check.approval !== undefined && !('before_quantity' in blind.get(id).check) && !('seen_quantity' in blind.get(id).check)), () => JSON.stringify([...blind.values()]))

  // undo of the Set: its undo copy reopens the count; the count's baseline and approval show
  const undone = make({}, [['set-7-undo', 7, 'done', 5, 5, T(9), null, '{"membership":"stock_set_undo","operation":"op-7","reopens":"c-7"}']])
  const undoneStock = await overlay(undone, 'checker')
  check('9 undo of a Set: Before is the count baseline and the moment follows the count (waiting)', JSON.stringify(pick(undoneStock, 7)) === JSON.stringify({ approval: 'waiting', before: 8 }))

  // chips: summary.waiting and the tap
  fresh(app, 'checker')
  const summary = (await app.get('/api/inventory-checks/list?branchId=1')).json.summary
  check('15 the chip counts: waiting = rows whose latest count waits (products 2, 3, 6 and 7 through its Set)', summary.waiting === 4 && summary.total === 7 && summary.not_checked === 1, () => JSON.stringify(summary))
  const tapped = ids(await app.get('/api/inventory-checks/list?branchId=1&checkState=waiting&pageSize=100'))
  check('15b tapping Waiting lists exactly those rows', JSON.stringify(tapped) === '[2,3,6,7]', () => JSON.stringify(tapped))
  const blindSummary = (await (async () => { fresh(app, 'blind'); return app.get('/api/inventory-checks/list?branchId=1') })()).json.summary
  check('15c the Waiting count is known to a viewer without the stock field too', blindSummary.waiting === 4)
  for (const state of ['ok', 'issue', 'not_checked']) { fresh(app, 'checker'); const r = await app.get(`/api/inventory-checks/list?branchId=1&checkState=${state}&pageSize=100`); check(`17 checkState=${state} from an open tab still answers 200`, r.status === 200, () => JSON.stringify(r.json)) }
  fresh(app, 'checker')
  check('17b an unknown state is still refused', (await app.get('/api/inventory-checks/list?branchId=1&checkState=bogus')).status === 400)

  // 19: the overlay still reads in one batch of the same statements (counts, pending, last change): no new statement
  fresh(app, 'checker')
  const batchesBefore = app.batches.length
  await app.get(`/api/inventory-checks/overlay?branchId=1&ids=${PRODUCTS.join(',')}`)
  const mine = app.batches.slice(batchesBefore).filter((b) => /inventory_check_items/.test(b.sql))
  check('19 the overlay count read is one statement and names its two joins on the Set-closed count', mine.length === 1 && /inventory_check_items c ON/.test(mine[0].sql) && /inventory_check_sessions cs ON/.test(mine[0].sql), () => String(mine.length))
  // 21: an open count (a person still counting the product) never replaces the count that waits: it is a draft until it is submitted
  // The rule (owner, 19 Dec 2026): the latest count is the newest CLOSED one; an open, unsubmitted session is a draft and decides nothing. Driven through the real routes, which move the version the chip sets are cached on.
  const rowsChipFilter = async () => {
    app.setUser(app.users.checker)
    const o = await app.get(`/api/inventory-checks/overlay?branchId=1&ids=${PRODUCTS.join(',')}`); assert.equal(o.status, 200, JSON.stringify(o.json))
    const l = await app.get('/api/inventory-checks/list?branchId=1&pageSize=100'); assert.equal(l.status, 200, JSON.stringify(l.json))
    const f = await app.get('/api/inventory-checks/list?branchId=1&checkState=waiting&pageSize=100')
    const entry = o.json.items.find((x) => x.product_id === 2)
    return { approval: entry.check && entry.check.approval, counted: entry.check && entry.check.counted_quantity, chip: l.json.summary.waiting, filter: ids(f) }
  }
  const baseline = await rowsChipFilter()
  check('21a before any draft: product 2 waits, the chip counts 4 and the filter lists 2, 3, 6, 7', baseline.approval === 'waiting' && baseline.chip === 4 && JSON.stringify(baseline.filter) === '[2,3,6,7]', () => JSON.stringify(baseline))
  app.setSwitch('ic_simple', 'off')
  const draft = await app.send('POST', '/api/inventory-checks/sessions', { branchId: 1, requestId: 'draft-21', title: 'draft', productIds: [2], scope: {} }); assert.equal(draft.status, 201, JSON.stringify(draft.json))
  const draftId = draft.json.item.id
  const saved = await app.send('PATCH', `/api/inventory-checks/sessions/${draftId}/items/2`, { expectedRevision: 0, expectedSessionRevision: 0, requestId: 'draft-21-obs', state: 'issue', counted_quantity: 5, reason: 'Short' }); assert.equal(saved.status, 200, JSON.stringify(saved.json))
  const whileOpen = await rowsChipFilter()
  check('21b a newer OPEN session that observed product 2 hides nothing: row, chip and filter still show the waiting count', JSON.stringify(whileOpen) === JSON.stringify(baseline), () => JSON.stringify({ baseline, whileOpen }))
  const closedDraft = await app.send('PATCH', `/api/inventory-checks/sessions/${draftId}`, { expectedRevision: 0, requestId: 'draft-21-close', action: 'close' }); assert.equal(closedDraft.status, 200, JSON.stringify(closedDraft.json))
  const afterClose = await rowsChipFilter()
  check('21c once that session is closed (submitted) the newest closed count decides: its own figure, waiting, and the chip and filter agree with the row', afterClose.counted === 5 && afterClose.approval === 'waiting' && afterClose.chip === 4 && JSON.stringify(afterClose.filter) === '[2,3,6,7]', () => JSON.stringify(afterClose))
  console.log(`DONE ${checks} checks`)
})().catch((error) => { console.error(error); process.exit(1) })
