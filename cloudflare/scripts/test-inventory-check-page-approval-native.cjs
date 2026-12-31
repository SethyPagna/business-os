'use strict'
// The page's own approval functions against the real routes and a real database: what the page sends is what the server takes (review of 29 Dec: a page test whose server takes everything
// did not see that Modify was refused, or that units found of a product without stock had no received date to choose). The requests go through the page's own transports.
//
// Run: node scripts/test-inventory-check-page-approval-native.cjs
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { buildWorld, COUNTER, batchesOf } = require('./harness/count-tasks-world.cjs')
const { person } = require('./harness/inv-app.cjs')

const FRONTEND = path.join(__dirname, '../../frontend/src')
const BRANCH = 1, COUNTED = 132, DATED = 130, DATELESS = 131
const BLIND = person(95, 'employee', { ...COUNTER, inventory_check_show_stock: false })
const NARROW = person(96, 'approver', { ...COUNTER, inventory_check_approve: true, inventory: true, 'inventory:view': false })
let controller, choices, order

const world = (edits) => {
  const w = buildWorld(edits, { narrow: NARROW })
  w.raw.prepare('INSERT INTO roles(id,name,code,permissions) VALUES(?,?,?,?)').run([95, 'R95', BLIND.role_code, BLIND.role_permissions])
  w.raw.prepare('INSERT INTO users(id,username,name,password,role_id,permissions,organization_id,is_active) VALUES(?,?,?,?,?,?,?,1)').run([95, BLIND.username, BLIND.name, 'unused', 95, BLIND.permissions, BLIND.organization_id])
  w.raw.prepare("INSERT INTO user_sessions(user_id,token_hash,expires_at,last_seen_at) VALUES(?,?,'2099-01-01T00:00:00.000Z',CURRENT_TIMESTAMP)").run([95, createHash('sha256').update('token-95').digest('hex')])
  w.app.users.blind = BLIND
  return w
}
const qty = (w, product) => w.row('SELECT COALESCE(SUM(quantity),0) AS q FROM branch_stock WHERE product_id=? AND branch_id=?', product, BRANCH).q
const dateQty = (w, batch) => w.row('SELECT quantity AS q FROM branch_batch_stock WHERE batch_id=? AND branch_id=?', batch, BRANCH)?.q ?? 0

/** One of the page's transport files as it is, with only its HTTP layer led to the world. A refusal is thrown as the page's client throws it. */
function transport(w, file) {
  const apiFetch = async (method, url, body) => {
    const answer = await w.call(w.approver ?? 'admin', method, url, body)
    if (answer.status >= 400) throw Object.assign(new Error(answer.json.error || answer.json.code), answer.json, { status: answer.status })
    return answer.json
  }
  const scope = () => ({})
  const modules = {
    './http.ts': { apiFetch, route: (_channel, run) => run() },
    './requestIds.ts': { createClientRequestId: (tag) => w.rid(tag) },
    './actorReadScope.ts': { captureActorReadScope: scope, captureActorWriteIdentity: scope, assertActorReadScope: () => {}, assertActorWriteIdentity: () => {} },
    './query.ts': order.query,
  }
  const exports = {}
  new Function('exports', 'require', ts.transpileModule(fs.readFileSync(path.join(FRONTEND, 'api', file), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(exports,
    (name) => { assert.ok(modules[name], `unexpected import ${name} in ${file}`); return modules[name] })
  return exports
}

/** The waiting count as the approver's page holds it: the session read, the page's actions over it, and what they said. */
async function open(w) {
  const id = w.row("SELECT session_id AS id FROM inventory_check_approvals WHERE status='pending'").id
  const api = transport(w, 'inventoryChecksTransport.ts')
  const scope = api.captureInventoryCheckWriteScope({ branchId: String(BRANCH), sessionId: id, epoch: 1 }, () => true)
  const page = { said: {}, refused: {}, attempts: [{ current: null }, { current: null }], inFlight: { current: false } }
  const read = async () => { const session = await api.readInventoryCheckSession(id); page.items = session.items; page.approval = session.approval ?? session.item?.approval }
  await read()
  assert.ok(page.approval && page.items?.length, 'the approver reads the waiting count')
  page.actions = () => controller.createApprovalActions({
    sessionId: id, approval: page.approval, items: page.items, current: () => true, inFlight: page.inFlight, setBusy: () => {}, setApproval: (next) => { page.approval = next },
    setWriteError: (text) => { if (text) page.said.all = text }, setRefused: (refused) => { page.refused = refused }, setLineError: (product, text) => { if (text) page.said[product] = text },
    askToConfirm: async () => true, tr: (_key, fallback) => fallback, notify: () => {}, knownRefusal: async (cause) => ({ key: cause.code, fallback: cause.code }), unknownSaveKey: () => 'unknown', reload: () => {},
    approvalAttempt: page.attempts[0], lineAttempt: page.attempts[1], newRequestId: (tag) => w.rid(tag),
    send: { approval: (input) => api.decideInventoryCheckApproval(scope, input), line: (input) => api.decideInventoryCheckLine(scope, input) },
  })
  page.line = (product) => page.items.find((item) => Number(item.product_id) === product)
  page.dates = async (product) => order.sortLotsForDisplay((await transport(w, 'batchesTransport.ts').getProductBatches(product, BRANCH)).batches)
  return page
}
const submit = async (w, who, line) => {
  const answer = await w.call(who, 'POST', '/api/inventory-checks/submissions', { branchId: BRANCH, requestId: w.rid('sub'), reasons: 1, lines: [line] })
  assert.equal(answer.status, 201, JSON.stringify(answer.json))
}

/** A count without words, changed by the approver: the page's Modify is taken; approving then asks what the page shows as missing, and is taken with it. */
async function modifyWithoutWords(w, by) {
  const before = qty(w, COUNTED)
  await submit(w, 'blind', { productId: COUNTED, countedQuantity: before + by })
  const page = await open(w)
  assert.equal(await page.actions().decideLine({ productId: COUNTED, action: 'modify', counted: before - 1 }), true, `Modify is saved: ${JSON.stringify(page.said)}`)
  assert.deepEqual(page.said, {})
  const gaps = choices.lineGaps(page.line(COUNTED), page.approval, undefined)
  assert.deepEqual([gaps.reason, gaps.note, gaps.date], [true, true, false], 'the page asks the reason and the note of the lower figure')
  const choice = { reason: 'Missing', note: 'Counted again' }
  assert.equal(choices.lineHasGap(page.line(COUNTED), page.approval, choice), false)
  await page.actions().decideApproval('approve', undefined, choices.lineChoices(page.items, page.approval, { [COUNTED]: choice }))
  assert.deepEqual([page.said, page.refused], [{}, {}])
  assert.equal(qty(w, COUNTED), before - 1)
}

/** Every unit of the product is gone from the records; its received dates stay, empty, or there are none at all. */
const emptied = (w, product, keepDates) => w.stockWrite(() => {
  w.raw.prepare('UPDATE branch_batch_stock SET quantity=0 WHERE branch_id=? AND batch_id IN (SELECT id FROM product_batches WHERE variant_product_id=?)').run([BRANCH, product])
  w.raw.prepare('UPDATE branch_stock SET quantity=0 WHERE branch_id=? AND product_id=?').run([BRANCH, product])
  w.raw.prepare('UPDATE products SET stock_quantity=(SELECT SUM(quantity) FROM branch_stock WHERE product_id=products.id) WHERE id=?').run([product])
  if (keepDates) return
  w.raw.prepare('DELETE FROM branch_batch_stock WHERE batch_id IN (SELECT id FROM product_batches WHERE variant_product_id=?)').run([product])
  w.raw.prepare('DELETE FROM product_batches WHERE variant_product_id=?').run([product])
})
/** Units found of a product without stock: its empty dates are there to choose, the newest first, and the found units go on the one chosen. */
async function foundOnEmptyDate(w) {
  emptied(w, DATED, true)
  await submit(w, 'emp1', { productId: DATED, countedQuantity: 3, seenQuantity: 0, note: 'Found behind the shelf' })
  const page = await open(w)
  assert.equal(choices.lineGaps(page.line(DATED), page.approval, undefined).date, true, 'the page asks the received date')
  const offered = await page.dates(DATED), [older, newer] = batchesOf(DATED)
  assert.deepEqual(offered.map((date) => [date.id, date.quantity]), [[newer, 0], [older, 0]])
  await page.actions().decideApproval('approve', undefined, choices.lineChoices(page.items, page.approval, { [DATED]: { found: older } }))
  assert.deepEqual([page.said, page.refused], [{}, {}])
  assert.deepEqual([qty(w, DATED), dateQty(w, older), dateQty(w, newer)], [3, 3, 0])
}
/** Without any received date there is nothing to choose: the page says so, and the line can be rejected. */
async function foundWithoutDate(w) {
  emptied(w, DATELESS, false)
  await submit(w, 'emp1', { productId: DATELESS, countedQuantity: 3, seenQuantity: 0, note: 'Found behind the shelf' })
  const page = await open(w)
  assert.equal(choices.lineGaps(page.line(DATELESS), page.approval, undefined).date, true)
  assert.deepEqual(await page.dates(DATELESS), [])
  assert.equal(await page.actions().decideLine({ productId: DATELESS, action: 'reject' }), true)
  assert.equal(qty(w, DATELESS), 0)
}
/**
 * An approver with only the rights approving needs: Inventory may be adjusted, not viewed, and there is no till and no sales page. He is refused the product's dates (403, what
 * InventoryCheckApprovalCause falls back on); the count's own list gives him the dates with stock, and the higher count is approved with one of them.
 */
async function narrowApprover(w) {
  w.approver = 'narrow'
  await submit(w, 'emp1', { productId: DATED, countedQuantity: qty(w, DATED) + 2, seenQuantity: qty(w, DATED), note: 'Found behind the shelf' })
  const page = await open(w), [older] = batchesOf(DATED), before = [qty(w, DATED), dateQty(w, older)]
  await assert.rejects(page.dates(DATED), (error) => error.status === 403)
  const { lots } = await transport(w, 'inventoryChecksTransport.ts').readInventoryCheckLots({ productId: DATED, branchId: BRANCH })
  assert.deepEqual(lots.map((lot) => [lot.batchId, lot.quantity]), batchesOf(DATED).map((batch) => [batch, dateQty(w, batch)]))
  await page.actions().decideApproval('approve', undefined, choices.lineChoices(page.items, page.approval, { [DATED]: { found: older } }))
  assert.deepEqual([page.said, page.refused], [{}, {}])
  assert.deepEqual([qty(w, DATED), dateQty(w, older)], before.map((units) => units + 2))
}

async function main() {
  controller = await import('../../frontend/src/components/inventory/inventoryCheckApprovalController.ts')
  choices = await import('../../frontend/src/components/inventory/inventoryCheckApprovalChoices.ts')
  order = { ...await import('../../frontend/src/utils/lotDisplayOrder.ts'), query: await import('../../frontend/src/api/query.ts') }
  const failures = []
  for (const [name, run] of [
    ['a blind count that was lower is modified and approved', () => modifyWithoutWords(world(), -2)],
    ['a blind count that was higher is modified and approved', () => modifyWithoutWords(world(), 2)],
    ['units found of a product without stock go on an empty received date', () => foundOnEmptyDate(world())],
    ['units found of a product without any received date can only be rejected', () => foundWithoutDate(world())],
    ['an approver who may not view Inventory approves a higher count', () => narrowApprover(world())],
  ]) {
    try { await run(); console.log(`PASS ${name}`) } catch (error) { failures.push(name); console.log(`FAIL ${name}\n     ${String(error && error.stack || error).split('\n').slice(0, 8).join('\n     ')}`) }
  }
  // The fault the reviewer found, planted back: the server asks words of a changed figure, which the page has no field for.
  const planted = { 'lib/inventoryCheckApprovals.ts': [["    figure = effective.reduce((sum, entry) => sum + entry.counted, 0)", "    if (!parsed.note) fail(400, 'inventory_check_reason_required')\n    figure = effective.reduce((sum, entry) => sum + entry.counted, 0)"]] }
  let killed = false
  try { await modifyWithoutWords(world(planted), -2) } catch (error) { if (/source edit must match/.test(String(error && error.message))) throw error; killed = /Modify is saved/.test(String(error && error.message)) }
  console.log(`${killed ? 'KILLED' : 'SURVIVED'} words asked of a changed figure`); if (!killed) failures.push('mutant')
  if (failures.length) { console.log(`FAILED: ${failures.join(', ')}`); process.exit(1) }
  console.log('OK')
}
main().catch((error) => { console.error(error); process.exit(1) })
