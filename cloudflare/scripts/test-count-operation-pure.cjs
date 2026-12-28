'use strict'
// A count below stock says why (A274): the counter gives a saved reason and a note, the approver may change them, and every lowered row the approval writes stores what
// the reason counts as. More than stock, or a swap between dates, asks the note alone. A total counted above stock goes to the received date a person named.
// Whole Worker, full schema. Run (from cloudflare/): node scripts/test-count-operation-pure.cjs
const { createDamagedLineShop, SERUM, SHOP, assert } = require('./harness/damaged-line-shop.cjs')

// `counter` sees stock, so is told a count is short and asked what happened; the harness clerk counts blind and is asked nothing.
const COUNTER = { inventory: true, products: true, branches: true, inventory_checks: true, inventory_check_show_stock: true }

;(async () => {
  const shop = await createDamagedLineShop({ bindings: { PLAN_TIER: 'free' }, accounts: { counter: { permissions: COUNTER } } })
  const { world } = shop
  world.raw.prepare("INSERT OR REPLACE INTO system_flags(key,value) VALUES('read_switches',?)")
    .run(JSON.stringify({ epoch: 1, set_at: '2026-11-03T00:00:00.000Z', set_by: 1, switches: { ic_simple: 'on', ic_fix_stock: 'on', ic_wired: 'on', ic_lot_counts: 'on' } }))
  await world.run(async () => {
    const stock = () => shop.stock(SERUM, SHOP)
    const lot = (batch) => shop.lot(batch, SHOP)
    const submit = (line, as = 'counter') => shop.call('POST', '/api/inventory-checks/submissions', { branchId: SHOP, requestId: shop.key('count'), lines: [line] }, { as })
    const total = (change, more = {}) => ({ productId: SERUM, countedQuantity: stock() + change, seenQuantity: stock(), checked: false, note: 'Seen on the shelf', ...more })
    const made = async (line, at) => { const answer = await submit(line); assert.equal(answer.status, 201, `${at}: ${JSON.stringify(answer.json)}`); return answer.json.item.id }
    const approve = async (id, choices) => {
      const requestId = shop.key('approve')
      for (let turn = 0; turn < 16; turn += 1) {
        const answer = await shop.call('POST', `/api/inventory-checks/sessions/${id}/approval`, { decision: 'approve', requestId, ...(choices ? { choices } : {}) })
        if (answer.status !== 200 || answer.json.done) return answer
      }
      throw new Error('the approval never ended')
    }
    const rows = (mark) => world.rows('SELECT movement_type,batch_id,quantity,removal_kind,reason FROM inventory_movements WHERE id>? ORDER BY id', mark).map((row) => ({ ...row }))
    const units = (list, kind) => list.filter((row) => row.removal_kind === kind).reduce((sum, row) => sum + row.quantity, 0)

    // Below stock with no saved reason: refused, and nothing is stored. Above stock with no note: refused as before the reasons.
    const before = world.row('SELECT COUNT(*) AS n FROM inventory_check_sessions').n
    const unsaid = await submit(total(-2))
    assert.equal(unsaid.status, 400, JSON.stringify(unsaid.json))
    assert.equal(unsaid.json.code, 'stock_reason_required')
    assert.deepEqual(unsaid.json.productIds, [SERUM])
    assert.equal((await submit(total(-2, { stock_reason: 'Missing', note: undefined }))).json.code, 'stock_note_required')
    assert.equal((await submit(total(+2, { note: undefined }))).json.code, 'inventory_check_reason_required')
    assert.equal(world.row('SELECT COUNT(*) AS n FROM inventory_check_sessions').n, before, 'a refused count stores nothing')

    // A count the screen showed as a match, below the stock of now, is a stale screen: it is read again, not asked for a reason.
    const staleScreen = await submit({ productId: SERUM, countedQuantity: stock() - 1, seenQuantity: stock() - 1, checked: false, note: 'Seen on the shelf' })
    assert.equal(staleScreen.status, 409, JSON.stringify(staleScreen.json))
    assert.equal(staleScreen.json.code, 'inventory_check_stock_changed')

    // The approver sees the counter's reason and may change it; the note goes into the movement.
    let id = await made(total(-2, { stock_reason: 'Correction', note: 'Miscounted' }), 'lower')
    assert.equal(world.row('SELECT reason FROM inventory_check_items WHERE session_id=?', id).reason, 'Correction: Miscounted')
    let held = stock(), mark = shop.movementMark()
    let answer = await approve(id, [{ productId: SERUM, stock_reason: 'Broken', note: 'Bottle cracked' }])
    assert.equal(answer.status, 200, JSON.stringify(answer.json))
    assert.equal(stock(), held - 2)
    assert.equal(units(rows(mark), 'broken'), 2, JSON.stringify(rows(mark)))
    assert.ok(rows(mark).every((row) => row.reason.startsWith('Inventory check approved: counted') && row.reason.includes('Broken: Bottle cracked')), JSON.stringify(rows(mark)))

    // Without a choice the counter's own stands.
    id = await made(total(-1, { stock_reason: 'Missing', note: 'Not found' }), 'lost')
    mark = shop.movementMark()
    assert.equal((await approve(id)).status, 200)
    assert.equal(units(rows(mark), 'lost'), 1, JSON.stringify(rows(mark)))

    // A total above stock with no date named: refused, then written to the date the approver names.
    id = await made(total(+4), 'higher')
    held = stock(); mark = shop.movementMark()
    answer = await approve(id)
    assert.equal(answer.status, 409, JSON.stringify(answer.json))
    assert.equal(answer.json.code, 'stock_date_required')
    assert.equal(stock(), held, 'a refused line writes nothing')
    const oldest = lot(1011)
    answer = await approve(id, [{ productId: SERUM, found_batch_id: 1011 }])
    assert.equal(answer.status, 200, JSON.stringify(answer.json))
    assert.equal(lot(1011), oldest + 4, 'the units went to the named date, not to the newest')
    assert.ok(rows(mark).every((row) => row.removal_kind === null), 'a raised row has no kind')

    // The counter's own date is used; another product's date is refused at submit.
    assert.equal((await submit(total(+1, { found_batch_id: 1021 }))).status, 409)
    id = await made(total(+1, { found_batch_id: 1011 }), 'found')
    const older = lot(1011)
    assert.equal((await approve(id)).status, 200)
    assert.equal(lot(1011), older + 1)

    // By date: 5 gone from one date, 3 extra on the other. Only 2 left the branch.
    const first = lot(1011), second = lot(1012)
    id = await made({ productId: SERUM, lots: [{ batchId: 1011, scope: 'lot', counted: first - 5, seen: first }, { batchId: 1012, scope: 'lot', counted: second + 3, seen: second }], checked: false, note: 'Mixed up', stock_reason: 'Missing' }, 'dated')
    mark = shop.movementMark()
    answer = await approve(id)
    assert.equal(answer.status, 200, JSON.stringify(answer.json))
    assert.equal(lot(1011), first - 5)
    assert.equal(lot(1012), second + 3)
    assert.equal(units(rows(mark), 'lost'), 2, `only the units that left are lost: ${JSON.stringify(rows(mark))}`)
    assert.equal(units(rows(mark), 'count'), 3, 'the units that moved between dates are a count')

    // A label at the start of the note is the reason (a page from before the choice).
    id = await made(total(-1, { note: 'Expired: two days past' }), 'label in the note')
    mark = shop.movementMark()
    assert.equal((await approve(id)).status, 200)
    assert.equal(units(rows(mark), 'broken'), 1, JSON.stringify(rows(mark)))

    // A waiting count with no saved reason in its text: the approver must choose one.
    id = await made(total(-1, { stock_reason: 'Correction', note: 'Old count' }), 'old')
    world.raw.prepare("UPDATE inventory_check_items SET reason='Old count' WHERE session_id=?").run(id)
    held = stock(); mark = shop.movementMark()
    answer = await approve(id)
    assert.equal(answer.status, 409, JSON.stringify(answer.json))
    assert.equal(answer.json.code, 'stock_reason_required')
    assert.equal(stock(), held)
    assert.equal((await approve(id, [{ productId: SERUM, stock_reason: 'Correction' }])).status, 200)
    assert.equal(stock(), held - 1)
    assert.equal(units(rows(mark), 'count'), 1)
    assert.ok(rows(mark).every((row) => row.reason.includes('Correction: Old count')), `the counter's note stays: ${JSON.stringify(rows(mark))}`)

    // One with no note of its own (the sentence the server writes by itself): the approver gives both.
    id = await made(total(-1, { stock_reason: 'Correction' }), 'no note')
    world.raw.prepare("UPDATE inventory_check_items SET reason='Count differs from stock' WHERE session_id=?").run(id)
    held = stock()
    assert.equal((await approve(id)).json.code, 'stock_reason_required')
    assert.equal((await approve(id, [{ productId: SERUM, stock_reason: 'Missing' }])).json.code, 'stock_note_required')
    assert.equal(stock(), held)
    assert.equal((await approve(id, [{ productId: SERUM, stock_reason: 'Missing', note: 'Checked twice' }])).status, 200)
    assert.equal(stock(), held - 1)

    // A counter who cannot see stock is asked nothing (the question would say it differs): the approver says both the reason and the note.
    const blind = await submit({ productId: SERUM, countedQuantity: stock() - 1, seenQuantity: stock(), checked: false }, 'clerk')
    assert.equal(blind.status, 201, JSON.stringify(blind.json))
    id = blind.json.item.id
    held = stock(); mark = shop.movementMark()
    assert.equal((await approve(id)).json.code, 'stock_reason_required')
    assert.equal((await approve(id, [{ productId: SERUM, stock_reason: 'Missing' }])).json.code, 'stock_note_required')
    assert.equal(stock(), held, 'nothing written while either is missing')
    assert.equal((await approve(id, [{ productId: SERUM, stock_reason: 'Missing', note: 'Gone from the shelf' }])).status, 200)
    assert.equal(units(rows(mark), 'lost'), 1, JSON.stringify(rows(mark)))

    // What the counter said travels with the units of the Set that follows an approval.
    id = await made(total(-1, { stock_reason: 'Broken', note: 'Seal broken' }), 'units')
    const read = await shop.call('GET', `/api/inventory-checks/sessions/${id}/units`)
    assert.equal(read.status, 200, JSON.stringify(read.json))
    assert.deepEqual(read.json.units.map((unit) => [unit.stock_reason, unit.note]), [['Broken', 'Seal broken']])
    shop.checkFigures('end')

    // A person who does not see stock reads a colleague's words without the saved reason, which would tell the count was lower: the list, the overlay, the count and its history.
    id = await made(total(-1, { stock_reason: 'Missing', note: 'two gone' }), 'blind readers')
    const read4 = async (as) => {
      const get = async (path) => { const answer = await shop.call('GET', path, undefined, { as }); assert.equal(answer.status, 200, `${path}: ${JSON.stringify(answer.json)}`); return answer.json }
      return {
        list: (await get(`/api/inventory-checks/products?branchId=${SHOP}`)).items.find((row) => row.id === SERUM).check_note,
        overlay: (await get(`/api/inventory-checks/overlay?branchId=${SHOP}&ids=${SERUM}`)).items[0].check.note,
        count: (await get(`/api/inventory-checks/sessions/${id}`)).items[0],
        history: JSON.stringify(await get(`/api/inventory-checks/sessions/${id}/history`)),
      }
    }
    const blindly = await read4('clerk')
    assert.deepEqual([blindly.list, blindly.overlay, blindly.count.reason, blindly.count.stock_reason, blindly.count.note], ['two gone', 'two gone', 'two gone', null, 'two gone'])
    assert.ok(blindly.history.includes('two gone') && !blindly.history.includes('Missing'), blindly.history)
    const sighted = await read4('counter')
    assert.deepEqual([sighted.list, sighted.overlay, sighted.count.reason, sighted.count.stock_reason, sighted.count.note], ['Missing: two gone', 'Missing: two gone', 'Missing: two gone', 'Missing', 'two gone'])
    assert.ok(sighted.history.includes('Missing: two gone'), sighted.history)
    assert.equal((await approve(id)).status, 200)

    // Moved units are given by the date with the smallest shortage, as one Set of the dates gives them: the loss stays on the date really counted lower.
    const receive = (batch, quantity) => world.stockWrite(() => {
      world.raw.prepare('INSERT OR IGNORE INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(?,?,0)').run(batch, SHOP)
      world.raw.prepare('UPDATE branch_batch_stock SET quantity=quantity+? WHERE batch_id=? AND branch_id=?').run(quantity, batch, SHOP)
      world.raw.prepare('UPDATE branch_stock SET quantity=quantity+? WHERE product_id=? AND branch_id=?').run(quantity, SERUM, SHOP)
      world.raw.prepare('UPDATE products SET stock_quantity=stock_quantity+? WHERE id=?').run(quantity, SERUM)
    })
    world.stockWrite(() => world.raw.prepare("INSERT INTO product_batches(id,variant_product_id,batch_key,batch_number,lot_code,received_at,unit_cost_usd,is_active) VALUES(1013,?,'third',3,'L-3','2026-10-20',8,1)").run(SERUM))
    receive(1013, 5); receive(1011, 10); receive(1012, 10)
    const exact = (batch, change) => ({ batchId: batch, scope: 'lot', counted: lot(batch) + change, seen: lot(batch) })
    id = await made({ productId: SERUM, lots: [exact(1011, -6), exact(1013, -2), exact(1012, +2)], checked: false, note: 'Counted', stock_reason: 'Missing' }, 'order')
    mark = shop.movementMark()
    answer = await approve(id)
    assert.equal(answer.status, 200, JSON.stringify(answer.json))
    const lostOn = (batch) => units(rows(mark).filter((row) => row.batch_id === batch), 'lost')
    assert.deepEqual([lostOn(1011), lostOn(1013)], [6, 0], JSON.stringify(rows(mark)))

    // An approval the earlier release half wrote (a whole lowered date, no moved part): it is finished without taking that date's units again. Built here as that release's
    // first request left it: the date written whole while the other date was still planned, and the other date then a raise.
    const low = lot(1011), high = lot(1012)
    id = await made({ productId: SERUM, lots: [exact(1011, -6), exact(1012, -1), exact(1013, 0)], checked: false, note: 'Counted', stock_reason: 'Missing' }, 'half')
    const requestId = shop.key('approve')
    const step = () => shop.call('POST', `/api/inventory-checks/sessions/${id}/approval`, { decision: 'approve', requestId })
    const opening = await step()
    assert.equal(opening.status, 200, JSON.stringify(opening.json))
    assert.equal(opening.json.done, false, 'one date a request')
    assert.deepEqual([lot(1011), lot(1012)], [low - 6, high], 'the first date is written whole')
    world.exec('DROP TRIGGER inventory_check_lot_lines_no_update')
    world.raw.prepare('UPDATE inventory_check_lot_lines SET counted_quantity=seen_quantity+3 WHERE session_id=? AND batch_id=1012').run(id)
    let last = opening
    for (let turn = 0; turn < 6 && !last.json.done; turn += 1) { last = await step(); assert.equal(last.status, 200, JSON.stringify(last.json)) }
    assert.deepEqual([lot(1011), lot(1012)], [low - 6, high + 3])
  })
  console.log('PASS a count below stock says why, and the approval writes it')
  world.dispose()
})().catch((error) => { console.error(error); process.exit(1) })
