// A person who may add stock but not see or edit costs adds units to an EXISTING received date: a count correction
// (type add, attribution 'correction', batchId) that takes the date's own cost. Over the real Worker (scripts/harness/db_backend_world.cjs)
// on the D1 double and on the Turso stand-in. MUTANT=<json of {"routes/inventory.ts": text}> runs the same against other source.
// Run: node scripts/test-add-without-cost-pure.cjs
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const { bootBackendWorld } = require('./harness/db_backend_world.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const sources = process.env.MUTANT ? JSON.parse(fs.readFileSync(process.env.MUTANT, 'utf8')) : {}
const LOT_COST = 7.3791, PRODUCT_COST = 6.1937
const COSTS = [String(LOT_COST), String(PRODUCT_COST), '36.8955']
const COMMIT = '/api/inventory/fast-stock-in/commit'

async function shop(backend) {
  const world = await bootBackendWorld({ backend, sources })
  await world.send('GET', '/api/inventory/reasons')
  const person = async (id, name, roleCode, permissions = {}) => {
    const role = (await world.all('SELECT id FROM roles WHERE code=?', roleCode))[0]
    await world.db.prepare('INSERT INTO users(id,username,name,password,role_id,permissions,is_active,organization_id,must_change_password) VALUES(?,?,?,?,?,?,1,?,0)')
      .bind(id, name, name, 'x', role.id, JSON.stringify(permissions), world.orgId).run()
    const token = `tok-${name}`
    await world.db.prepare("INSERT INTO user_sessions(user_id,token_hash,device_name,device_tz,expires_at,last_seen_at) VALUES(?,?,'Test Device','Asia/Phnom_Penh','2099-01-01T00:00:00.000Z',datetime('now'))")
      .bind(id, crypto.createHash('sha256').update(token).digest('hex')).run()
    return `bos_session=${token}`
  }
  // The seeded roles, unchanged: Manager adds stock and has no cost right; Employee has no right to add.
  const manager = await person(902, 'manager', 'manager')
  const employee = await person(903, 'employee', 'employee')
  const review = await person(904, 'reviewer', 'manager', { inventory: 'review' })

  // Products with units on their newest date at the branch; every date of each gets the made-up cost.
  const picks = await world.all(`SELECT bbs.batch_id AS batch, b.variant_product_id AS product FROM branch_batch_stock bbs JOIN product_batches b ON b.id=bbs.batch_id
    JOIN products p ON p.id=b.variant_product_id WHERE bbs.branch_id=1 AND bbs.quantity>0 AND p.is_active=1 AND b.is_active=1 GROUP BY b.variant_product_id ORDER BY b.variant_product_id LIMIT 8`)
  // A fixture's own write to stock tables needs the permit a real writer takes.
  const fixture = (sql, ...values) => seedStockFixture(world.data, () => world.data.prepare(sql).run(...values))
  for (const pick of picks) {
    fixture('UPDATE product_batches SET unit_cost_usd=? WHERE variant_product_id=?', LOT_COST, pick.product)
    fixture('UPDATE products SET cost_price_usd=?, purchase_price_usd=? WHERE id=?', LOT_COST, LOT_COST, pick.product)
  }

  const figures = async ({ product, batch }) => ({
    branch: Number((await world.all('SELECT quantity FROM branch_stock WHERE product_id=? AND branch_id=1', product))[0].quantity),
    date: Number((await world.all('SELECT quantity FROM branch_batch_stock WHERE batch_id=? AND branch_id=1', batch))[0].quantity),
    total: Number((await world.all('SELECT stock_quantity AS n FROM products WHERE id=?', product))[0].n),
  })
  // Everything of the date and the product that stands for money, and the supplier's invoices.
  const money = async ({ product, batch }) => [
    await world.all('SELECT unit_cost_usd,received_quantity,received_cost_usd,supplier_id,supplier_name,payment_status,credit_due_date FROM product_batches WHERE id=?', batch),
    await world.all('SELECT cost_price_usd,cost_price_khr,purchase_price_usd,selling_price_usd FROM products WHERE id=?', product),
    await world.all('SELECT COUNT(*) AS n FROM product_batches WHERE variant_product_id=?', product),
    await world.all('SELECT COUNT(*) AS n FROM supplier_invoices'),
  ]
  const movements = async ({ product }) => world.all("SELECT movement_type,quantity,reason,user_id,batch_id,total_cost_usd FROM inventory_movements WHERE product_id=? AND user_id IN (902,903,904) ORDER BY id", product)

  let serial = 0
  const id = () => `addqty-${String(++serial).padStart(8, '0')}`
  // The request the stock window sends for such a line.
  const body = (pick, over = {}) => ({ productId: pick.product, type: 'add', quantity: 5, attribution: 'correction', batchId: pick.batch, branchId: 1, reason: 'Found behind the shelf', sessionId: 71, client_request_id: id(), ...over })
  const send = async (request, cookie = manager) => {
    const answer = await world.send('POST', COMMIT, { lines: [{ key: 'k', wire: 'adjust', body: request }] }, { cookie })
    for (const cost of COSTS) assert.ok(!answer.text.includes(cost), `the raw answer holds a cost: ${answer.text}`)
    return { status: answer.status, ...(answer.json.results?.[0] ?? answer.json) }
  }
  return { world, picks, figures, money, movements, id, body, send, fixture, person, manager, employee, review }
}

async function adds(backend) {
  const { world, picks, figures, money, movements, id, body, send, fixture, manager, employee, review } = await shop(backend)
  try {
    const [first] = picks
    const before = await figures(first), moneyBefore = await money(first)
    const lots = await world.send('GET', `/api/batches?productId=${first.product}&branchId=1`, undefined, { cookie: manager })
    assert.equal(lots.status, 200, lots.text.slice(0, 200))
    for (const cost of COSTS) assert.ok(!lots.text.includes(cost), 'the list of received dates holds no cost')
    const request = body(first)
    const saved = await send(request)
    assert.equal(saved.ok, true, JSON.stringify(saved))
    assert.equal(saved.movementType, 'adjustment')
    const after = { branch: before.branch + 5, date: before.date + 5, total: before.total + 5 }
    assert.deepEqual(await figures(first), after)
    assert.deepEqual(await money(first), moneyBefore, 'no cost, received figure, supplier figure or date changes')
    const [row, ...more] = await movements(first)
    assert.deepEqual([row.movement_type, Number(row.quantity), row.reason, row.user_id, row.batch_id, more.length], ['adjustment', 5, 'Found behind the shelf', 902, first.batch, 0])
    assert.equal(Number(row.total_cost_usd), 36.8955, "the date's own cost, kept on the server")
    // The answer was lost and the line is sent again: saved once, answered the same.
    const again = await send(request)
    assert.equal(again.ok, true, JSON.stringify(again))
    assert.deepEqual(await figures(first), after)
    assert.equal((await movements(first)).length, 1)

    // A session with the payment block holds a paid receipt and such a line: the line owes no payment, both are saved.
    const [paid, counted] = [picks[6], picks[7]]
    const [paidWas, countedWas] = [await figures(paid), await figures(counted)]
    const mixedSession = await world.send('POST', COMMIT, { session: { supplierTotalUsd: 5, paymentStatus: 'paid' }, lines: [
      { key: 'r', wire: 'receive', body: { client_request_id: id(), product_id: paid.product, branch_id: 1, quantity: 2, unit_cost_usd: 2.5, supplier_name: 'Supplier 4', payment_status: 'paid', reason: 'New arrival' } },
      { key: 'q', wire: 'adjust', body: body(counted) },
    ] })
    assert.deepEqual(mixedSession.json.results?.map((result) => result.ok), [true, true], mixedSession.text.slice(0, 300))
    assert.deepEqual([(await figures(paid)).branch, (await figures(counted)).branch], [paidWas.branch + 2, countedWas.branch + 5])

    const other = picks[1]
    const refused = async (over, code, cookie) => {
      const [stock, count] = [await figures(other), (await movements(other)).length]
      const result = await send(body(other, over), cookie)
      assert.equal(result.ok ?? false, false, `${code}: ${JSON.stringify(result)}`)
      if (code) assert.equal(result.code, code, JSON.stringify(result))
      assert.deepEqual(await figures(other), stock, `${code}: stock is unchanged`)
      assert.equal((await movements(other)).length, count)
      return result
    }
    await refused({ batchId: undefined }, 'stock_date_required')
    await refused({ batchId: 'new' }, 'stock_date_required')
    await refused({ batchId: null, receivedDate: '2026-12-01' }, 'stock_date_required')
    await refused({ batchId: first.batch }, 'batch_mismatch')
    await refused({ unitCostUsd: 2 }, 'product_cost_edit_required')
    await refused({ unitCostUsd: null }, 'product_cost_edit_required')
    await refused({ sellingPriceUsd: 12 }, 'selling_price_not_receipt')
    await refused({ freeQuantity: 1 }, 'free_quantity_not_receipt')
    await refused({ reason: '  ' }, 'stock_note_required')
    await refused({ reason: undefined }, 'stock_note_required')
    await refused({ branchId: 2 })
    // Two stocked dates of different cost: the product's cost is the average over the units on hand, so it follows the units added, as after a Set.
    const mixed = picks[5]
    const older = (await world.all('SELECT id FROM product_batches WHERE variant_product_id=? AND id<>? AND is_active=1 ORDER BY id LIMIT 1', mixed.product, mixed.batch))[0].id
    fixture('UPDATE product_batches SET unit_cost_usd=? WHERE id=?', PRODUCT_COST, older)
    fixture('UPDATE branch_batch_stock SET quantity=quantity+10 WHERE batch_id=? AND branch_id=1', older)
    const average = async () => Number((await world.all('SELECT cost_price_usd AS n FROM products WHERE id=?', mixed.product))[0].n)
    const averageBefore = await average()
    assert.ok(averageBefore > PRODUCT_COST && averageBefore < LOT_COST, String(averageBefore))
    assert.equal((await send(body(mixed))).ok, true)
    assert.ok(await average() > averageBefore, 'the average moves towards the cost of the date the units went to')
    // No approval queue exists for a stock figure: a person without full access is refused, for this line as for a Set.
    for (const cookie of [employee, review]) {
      assert.match(String((await refused({}, null, cookie)).error), /Full Access|permission/i)
      assert.match(String((await refused({ type: 'set', attribution: undefined, setScope: 'lot', quantity: 90 }, null, cookie)).error), /Full Access|permission/i)
    }
    // A date removed after the save read it: the save itself refuses. (The D1 double lets the test step in before the batch.)
    if (backend === 'd1') {
      const late = picks[4]
      const batch = world.env.DB.batch
      let removed = null
      world.env.DB.batch = async (statements) => {
        if (!removed && statements.some((s) => /unit_cost_usd IS/.test(s.sql))) {
          const held = (await figures(late)).date
          fixture('UPDATE branch_batch_stock SET quantity=0 WHERE batch_id=?', late.batch)
          fixture('UPDATE branch_stock SET quantity=quantity-? WHERE product_id=? AND branch_id=1', held, late.product)
          fixture('UPDATE product_batches SET is_active=0 WHERE id=?', late.batch)
          removed = await figures(late)
        }
        return batch(statements)
      }
      const answer = await send(body(late))
      world.env.DB.batch = batch
      assert.ok(removed, 'the date was removed between the read and the save')
      assert.equal(answer.ok, false, JSON.stringify(answer))
      assert.deepEqual(await figures(late), removed)
      assert.equal(Number((await world.all('SELECT is_active FROM product_batches WHERE id=?', late.batch))[0].is_active), 0)
    }
    // A removed date: the Add is refused and the date stays removed. A Set still reaches it, as before.
    // The database only removes an empty date.
    const held = (await figures(other)).date
    fixture('UPDATE branch_batch_stock SET quantity=0 WHERE batch_id=?', other.batch)
    fixture('UPDATE branch_stock SET quantity=quantity-? WHERE product_id=? AND branch_id=1', held, other.product)
    fixture('UPDATE product_batches SET is_active=0 WHERE id=?', other.batch)
    const removed = await refused({}, 'stock_date_required')
    assert.match(removed.error, /removed\. Choose the received date again/)
    assert.equal(Number((await world.all('SELECT is_active FROM product_batches WHERE id=?', other.batch))[0].is_active), 0)
    const set = await send({ productId: other.product, type: 'set', setScope: 'lot', quantity: 1, expectedLotQuantity: 0, batchId: other.batch, branchId: 1, reason: 'Counted', client_request_id: 'set-removed-000001' })
    assert.equal(set.ok, true, JSON.stringify(set))
    console.log(`PASS ${backend}: an Add to an existing date takes its cost and shows none; what it may not do is refused`)
  } finally {
    world.close()
  }
}

async function heldWhileACountWaits(backend) {
  const { world, picks, figures, movements, body, send, manager } = await shop(backend)
  try {
    await world.addSwitches(['ic_simple', 'ic_fix_stock'])
    await world.restart()
    for (const [index, decision] of ['reject', 'approve'].entries()) {
      const pick = picks[index + 2]
      const before = await figures(pick)
      const counted = await world.send('POST', '/api/inventory-checks/submissions',
        { branchId: 1, requestId: `count-request-${index}00`, lines: [{ productId: pick.product, countedQuantity: before.branch + 3, seenQuantity: before.branch, note: 'Three more' }] }, { cookie: manager })
      assert.equal(counted.status, 201, counted.text.slice(0, 300))
      const request = body(pick)
      const held = await send(request)
      const set = await send({ productId: pick.product, type: 'set', quantity: before.branch + 5, setScope: 'lot', batchId: pick.batch, expectedLotQuantity: before.date, branchId: 1, reason: 'Counted', client_request_id: `set-held-${index}-000001` })
      assert.equal(held.ok, false, `the waiting count holds the Add: ${JSON.stringify(held)}`)
      assert.equal(held.code, 'inventory_check_count_pending')
      assert.deepEqual([held.error, held.code], [set.error, set.code], 'the same refusal and sentence as a Set')
      // A type sent as a list is read by the save as its word, so it is held the same way.
      for (const odd of [body(pick, { type: ['add'] }), { productId: pick.product, type: ['set'], quantity: before.branch + 5, setScope: 'lot', batchId: pick.batch, expectedLotQuantity: before.date, branchId: 1, reason: 'Counted', client_request_id: `set-list-${index}-000001` }]) {
        const answer = await send(odd)
        assert.equal(answer.code, 'inventory_check_count_pending', `type ${JSON.stringify(odd.type)}: ${JSON.stringify(answer)}`)
      }
      assert.deepEqual(await figures(pick), before)
      assert.equal((await movements(pick)).length, 0)
      const decided = await world.send('POST', `/api/inventory-checks/sessions/${counted.json.item.id}/approval`, { requestId: `decide-request-${index}0`, decision, ...(decision === 'approve' ? { choices: [{ productId: pick.product, found_batch_id: pick.batch }] } : {}) })
      assert.equal(decided.status, 200, decided.text.slice(0, 300))
      const settled = await figures(pick)
      assert.equal(settled.branch, before.branch + (decision === 'approve' ? 3 : 0))
      // The server takes the same request after the decision, once. The stock window never sends a held line again.
      for (const turn of [1, 2]) assert.equal((await send(request)).ok, true, `turn ${turn}`)
      assert.equal((await figures(pick)).branch, settled.branch + 5)
      assert.equal((await movements(pick)).filter((row) => row.batch_id === pick.batch && row.movement_type === 'adjustment' && Number(row.quantity) === 5).length, 1)
    }
    console.log(`PASS ${backend}: while a count waits the Add is held like a Set, and one request is saved once`)
  } finally {
    world.close()
  }
}

// The answer to a saved line was lost, and a count starts waiting: the same request gets its saved answer. Anything not saved stays held.
async function savedThenHeld(backend) {
  const { world, picks, figures, movements, body, send, person, manager } = await shop(backend)
  try {
    const other = await person(905, 'second', 'manager')
    await world.addSwitches(['ic_simple', 'ic_fix_stock'])
    await world.restart()
    const [added, older] = [picks[2], picks[3]]
    const count = async (pick, n) => {
      const now = await figures(pick)
      const counted = await world.send('POST', '/api/inventory-checks/submissions',
        { branchId: 1, requestId: `count-request-lost-${n}`, lines: [{ productId: pick.product, countedQuantity: now.branch + 2, seenQuantity: now.branch, note: 'Two more' }] }, { cookie: manager })
      assert.equal(counted.status, 201, counted.text.slice(0, 300))
    }
    const olderSet = { productId: older.product, type: 'set', quantity: (await figures(older)).branch - 1, branchId: 1, reason: 'Counted', stock_reason: 'Missing', client_request_id: 'older-set-lost-000001' }
    for (const [n, [pick, request]] of [[added, body(added)], [older, olderSet]].entries()) {
      assert.equal((await send(request)).ok, true, 'saved; the answer is lost')
      const saved = await figures(pick), moved = (await movements(pick)).length
      await count(pick, n)
      const again = await send(request)
      assert.equal(again.ok, true, `the saved answer: ${JSON.stringify(again)}`)
      assert.equal(again.replayed, true)
      const single = await world.send('POST', '/api/inventory/adjust', request, { cookie: manager })
      assert.equal(single.status, 200, single.text.slice(0, 300))
      const theirs = await send(request, other)
      assert.equal(theirs.code, 'inventory_check_count_pending', `another person's id: ${JSON.stringify(theirs)}`)
      const fresh = await send({ ...request, client_request_id: `new-line-held-${n}-00001` })
      assert.equal(fresh.code, 'inventory_check_count_pending', JSON.stringify(fresh))
      // A receipt that has written nothing does not pass.
      const unwritten = { ...request, client_request_id: `unwritten-held-${n}-001` }
      await world.db.prepare("INSERT INTO stock_mutation_receipts(actor_id,request_id,kind,request_json) VALUES(902,?,'adjust','[]')").bind(unwritten.client_request_id).run()
      assert.equal((await send(unwritten)).code, 'inventory_check_count_pending')
      assert.deepEqual(await figures(pick), saved, 'stock moved once')
      assert.equal((await movements(pick)).length, moved)
    }
    console.log(`PASS ${backend}: a saved line is answered as saved while a count waits; a line not saved stays held`)
  } finally {
    world.close()
  }
}

// The hold reads the branch as the save does.
async function branchReadOneWay(backend) {
  const { world, picks, body, send, fixture, manager } = await shop(backend)
  try {
    // The fixture's second branch is retired: both are open here.
    fixture('UPDATE branches SET is_active=1, successor_branch_id=NULL WHERE id=2')
    await world.addSwitches(['ic_simple', 'ic_fix_stock'])
    await world.restart()
    const branches = (await world.all('SELECT id FROM branches WHERE is_active=1 ORDER BY id LIMIT 2')).map((row) => Number(row.id))
    assert.equal(branches.length, 2)
    // The branch that is not the default first: a hold that cannot read the value asks about the default.
    for (const [index, branch] of [...branches.entries()].reverse()) {
      const pick = picks[index + 2]
      const stock = async () => Number((await world.all('SELECT quantity FROM branch_stock WHERE product_id=? AND branch_id=?', pick.product, branch))[0]?.quantity ?? 0)
      const line = (branchId) => body(pick, { branchId })
      const olderSet = async (branchId) => ({ productId: pick.product, type: 'set', quantity: await stock() - 1, branchId, reason: 'Counted', stock_reason: 'Missing', client_request_id: `odd-set-${branch}-${Math.random().toString(36).slice(2, 10)}` })
      const before = await stock()
      // The branch sent as text is the branch.
      assert.equal((await send(line(String(branch)))).ok, true)
      const start = before
      assert.equal(await stock(), start + 5)
      const odd = [`0x${branch}`, `0b${branch.toString(2)}`, `.${branch}e1`, ` ${branch} `, String(branch), [branch], branch]
      const counted = await world.send('POST', '/api/inventory-checks/submissions',
        { branchId: branch, requestId: `count-request-odd-${branch}`, lines: [{ productId: pick.product, countedQuantity: start + 7, seenQuantity: start + 5, note: 'Two more' }] }, { cookie: manager })
      assert.equal(counted.status, 201, counted.text.slice(0, 300))
      for (const branchId of odd) {
        for (const request of [line(branchId), await olderSet(branchId)]) {
          const held = await send(request)
          assert.equal(held.code, 'inventory_check_count_pending', `${request.type} at ${JSON.stringify(branchId)}: ${JSON.stringify(held)}`)
        }
      }
      for (const branchId of [branch + 0.4, 0, -1, '', 'abc', `${branch}x`, false, {}]) {
        for (const request of [line(branchId), await olderSet(branchId)]) {
          const refused = await send(request)
          assert.equal(refused.code, 'receiving_branch_inactive', `${request.type} at ${JSON.stringify(branchId)}: ${JSON.stringify(refused)}`)
        }
      }
      assert.equal(await stock(), start + 5, 'nothing was written')
    }
    console.log(`PASS ${backend}: the count hold reads the branch as the save does`)
  } finally {
    world.close()
  }
}

// A quantity-only Add takes a JSON whole number, 1 or more.
async function wholeNumbers(backend) {
  const { world, picks, figures, movements, body, send } = await shop(backend)
  try {
    const [pick] = picks
    const before = await figures(pick)
    for (const quantity of [true, '0x10', '5', [5], 0.5, 1.5, 0, -1, null, undefined]) {
      const refused = await send(body(pick, { quantity }))
      assert.equal(refused.code, 'invalid_quantity', `${JSON.stringify(quantity)}: ${JSON.stringify(refused)}`)
    }
    assert.deepEqual(await figures(pick), before)
    assert.equal((await movements(pick)).length, 0)
    assert.equal((await send(body(pick, { quantity: 1 }))).ok, true)
    assert.equal((await figures(pick)).branch, before.branch + 1)
    console.log(`PASS ${backend}: a quantity that is not a whole number is refused`)
  } finally {
    world.close()
  }
}

// The same person's "Add product": the product is made with no units, no cost and no received date. Units typed on it are
// a new received date, which needs a cost, so every create road refuses them.
async function addsProducts(backend) {
  const { world, id, manager } = await shop(backend)
  try {
    const count = async (table) => Number((await world.all(`SELECT COUNT(*) AS n FROM ${table}`))[0].n)
    const datesOf = async (name) => Number((await world.all('SELECT COUNT(*) AS n FROM product_batches b JOIN products p ON p.id=b.variant_product_id WHERE p.name=?', name))[0].n)
    const create = async (path, over, cookie = manager) => world.send('POST', `/api/products${path}`, { name: 'Lip balm made blind', branch_id: 1, stock_quantity: 0, selling_price_usd: 4, client_request_id: id(), ...over }, { cookie })
    const made = await create('', {})
    assert.equal(made.status, 200, made.text)
    assert.equal(await datesOf('Lip balm made blind'), 0, 'no received date')
    assert.equal(Number((await world.all('SELECT stock_quantity AS n FROM products WHERE name=?', 'Lip balm made blind'))[0].n), 0)
    assert.doesNotMatch(made.text, /"(?:cost_price|purchase_price|unit_cost|total_cost)_(?:usd|khr)":\s*[^n]/, 'no cost in the answer')
    const before = [await count('products'), await count('product_batches'), await count('inventory_movements')]
    for (const [road, path, name] of [['a new product', '', 'Balm with units'], ['an existing name', '', 'Lip balm made blind'], ['a variant', '/variant', 'Balm variant with units']]) {
      const refused = await create(path, { name, stock_quantity: 3 })
      assert.deepEqual([refused.status, refused.json.code], [403, 'product_cost_edit_required'], `${road}: ${refused.text}`)
    }
    assert.deepEqual([await count('products'), await count('product_batches'), await count('inventory_movements')], before, 'nothing written')
    const priced = await create('', { name: 'Balm with a cost', cost_price_usd: 2 })
    assert.deepEqual([priced.status, priced.json.code], [403, 'product_cost_edit_required'], priced.text)
    // Someone with the cost right: as before, a product made with no units still gets its first date.
    const byAdmin = await create('', { name: 'Balm by an administrator' }, world.builtInCookie)
    assert.equal(byAdmin.status, 200, byAdmin.text)
    assert.equal(await datesOf('Balm by an administrator'), 1)
    console.log(`PASS ${backend}: a product made without the cost right has no units and no received date, and units are refused on every create road`)
  } finally {
    world.close()
  }
}

async function run() {
  for (const backend of ['d1', 'turso']) {
    await addsProducts(backend)
    await adds(backend)
    await heldWhileACountWaits(backend)
    await savedThenHeld(backend)
    await branchReadOneWay(backend)
    await wholeNumbers(backend)
  }
}
run().catch((error) => { console.error(error); process.exitCode = 1 })
