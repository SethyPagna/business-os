// What an answer to a change of a sale's items proves (27 Dec 2026). The page keeps the request on the device until it knows whether the change was saved, and locks
// the sale window meanwhile; a refusal that was taken for "unknown" locked it for good. So the page may rely on this, for POST /:id/items and POST /:id/amendments:
//   * every 4xx is given before the one write, or by a write that was rolled back and has no receipt: nothing was saved
//     (only idempotency_conflict says nothing: that number belongs to another change);
//   * once the write went through, no answer is a 4xx.
// 1. every answer in the two routes is listed here with its verdict, so a new one has to be judged; 2. the real routes run over an in-memory database with every
// migration, are refused in many ways, and every database call of a good request is made to fail once; 3. the page's own rule agrees with every listed answer.
// Run (from cloudflare/): node scripts/test-sale-line-answers-pure.cjs        (ANSWERS_PRINT=1 prints the table)
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const ts = require('typescript')
const { DatabaseSync } = require('node:sqlite')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const root = path.join(__dirname, '..')
const routeText = fs.readFileSync(path.join(root, 'src/routes/sales.ts'), 'utf8')

// ---- 1. Every answer, read from the source ----
const ast = ts.createSourceFile('sales.ts', routeText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
const handlerOf = (route) => {
  const statement = ast.statements.find((node) => ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
    && node.expression.expression.getText(ast) === 'app.post' && ts.isStringLiteral(node.expression.arguments[0]) && node.expression.arguments[0].text === route)
  assert.ok(statement, route)
  return statement.expression.arguments[1].body
}
const walk = (node, visit) => { visit(node); ts.forEachChild(node, (child) => walk(child, visit)) }
const ancestors = (node, stop) => { const found = []; for (let at = node.parent; at && at !== stop; at = at.parent) found.push(at); return found }

function answersOf(route) {
  const body = handlerOf(route), writes = [], answers = []
  walk(body, (node) => {
    if (!ts.isCallExpression(node)) return
    const callee = node.expression.getText(ast)
    if (callee === 'db.batch' || callee === 'executeStockTransaction') writes.push(node)
    if (callee === 'c.json') answers.push(node)
  })
  const outerTry = body.statements.find(ts.isTryStatement)
  const mistakes = []
  const list = answers.map((node) => {
    const [value, status] = node.arguments
    const code = ts.isObjectLiteralExpression(value) ? value.properties.find((entry) => entry.name?.getText(ast) === 'code')?.initializer : null
    const label = code ? (ts.isStringLiteral(code) ? code.text : code.getText(ast)) : ts.isObjectLiteralExpression(value) ? '(no code)' : value.getText(ast).split('(')[0].replace(/^await /, '')
    const number = !status ? 200 : ts.isNumericLiteral(status) ? Number(status.text) : status.getText(ast)
    const line = ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1
    const above = ancestors(node, body), inOuterCatch = above.includes(outerTry.catchClause)
    // A write of the same branch above this answer, outside of the catch of that write: the answer would follow a save.
    for (const write of writes) {
      const branch = ancestors(write, body).filter((at) => ts.isIfStatement(at) && at.parent === outerTry.tryBlock).at(-1)?.thenStatement || outerTry.tryBlock
      const itsTry = ancestors(write, body).find(ts.isTryStatement)
      if (node.pos > write.pos && above.includes(branch) && !above.includes(itsTry.catchClause) && !inOuterCatch && number !== 200 && Number(number) !== 500) mistakes.push(`${route}:${line} ${number} ${label}`)
      if (above.includes(itsTry.catchClause) && itsTry !== outerTry && Number(number) === 409) {
        assert.match(itsTry.catchClause.getText(ast).slice(0, node.pos - itsTry.catchClause.getStart(ast)), /SELECT request_digest,response_json FROM sale_mutation_receipts/, `${route}:${line}: a refusal after a failed write looks for the receipt first`)
      }
    }
    return { route, line, status: number, label }
  })
  assert.ok(writes.length >= 1 && answers.length > 10, `control: ${route} was read`)
  assert.deepEqual(mistakes, [], 'no refusal is given once the write went through')
  // The last catch turns five kinds of error into a 4xx. What runs after a write must not throw one of them: it only bumps caches, audits and reads the stored answer.
  const after = []
  for (const write of writes) {
    const itsTry = ancestors(write, body).find(ts.isTryStatement)
    let past = false
    for (const statement of itsTry.parent.statements) {
      if (past) walk(statement, (node) => { if (ts.isCallExpression(node)) after.push(node.expression.getText(ast).split('.').slice(-1)[0]) })
      if (statement === itsTry) past = true
      if (past && statement !== itsTry && ts.isReturnStatement(statement)) break
    }
  }
  return { list, after: [...new Set(after)].sort() }
}
const items = answersOf('/:id/items'), amendments = answersOf('/:id/amendments')
assert.deepEqual([...new Set([...items.after, ...amendments.after])].sort(), ['Number', 'auditAmendment', 'bumpVersions', 'committedMutationResponse', 'get', 'json', 'map', 'prepare', 'recordStockCrossings', 'storedMutationResponse', 'waitUntil'],
  'a new step after the write: make sure it cannot throw an error that the last catch answers with a 4xx')
const packed = fs.readFileSync(path.join(root, 'src/lib/saleItemPricing.ts'), 'utf8')
const expand = packed.slice(packed.indexOf('export function expandStoredSaleResponse'), packed.indexOf('\n}', packed.indexOf('export function expandStoredSaleResponse')))
assert.deepEqual([...expand.matchAll(/throw new (\w+)/g)].map((match) => match[1]), ['PackedSnapshotError'], 'the stored answer fails with one error only')
assert.match(packed, /export class PackedSnapshotError extends Error \{/, 'which is none of the kinds that become a 4xx')
console.log('PASS no refusal follows a write in the text of the two routes')

// 'no' nothing was saved; 'ask' the receipt says; 'saved' it was saved. A code in capitals is a constant; (no code) is a plain sentence.
const VERDICT = {
  items: {
    '403 (no code)': 'no', '400 client_request_id_required': 'no', '409 idempotency_conflict': 'ask', '200 storedMutationResponse': 'saved', '409 money_precision_review_needed': 'no', '503 money_precision_schema_not_ready': 'no',
    '400 sale_items_required': 'no', '400 sale_lines_limit': 'no', '404 (no code)': 'no', '409 stockGuard.code': 'no', 'status conflictBody': 'no', '400 expected_exchange_rate_required': 'no', '409 exchange_rate_changed': 'no',
    '400 (no code)': 'no', '400 NOT_SELLING_BRANCH_BODY': 'no', '400 SALE_BRANCH_MISMATCH_BODY': 'no', '409 refusal': 'no', '409 sale_pricing_quote_conflict': 'no', '409 (no code)': 'no', '409 insufficient_stock_for_item': 'no',
    '409 addHeaderConflict': 'no', '409 discountRefusal': 'no', '409 SALE_STOCK_CHANGED_CODE': 'no', '409 write_conflict': 'no', '500 unexpectedFailureBody': 'ask', '500 receipt_missing': 'ask', '200 response': 'saved', '400 error.code': 'no', '409 error.code': 'no',
  },
  amendments: {
    '403 (no code)': 'no', '400 (no code)': 'no', '403 courier_cost_permission_required': 'no', '400 client_request_id_required': 'no', '409 idempotency_conflict': 'ask', '200 storedMutationResponse': 'saved',
    '409 money_precision_review_needed': 'no', '503 money_precision_schema_not_ready': 'no', '404 (no code)': 'no', '400 NOT_SELLING_BRANCH_BODY': 'no', '409 stockGuard.code': 'no', 'status conflictBody': 'no',
    '400 expected_exchange_rate_required': 'no', '409 exchange_rate_changed': 'no', '400 guard.code': 'no', '400 delivery_driver_required': 'no', '409 DELIVERY_CONTACT_MISSING_CODE': 'no', '400 delivery_amount_invalid': 'no',
    '409 headerConflict': 'no', '409 discountCheck.refusal': 'no', '409 write_conflict': 'no', '500 unexpectedFailureBody': 'ask', '200 committedMutationResponse': 'saved', '400 delivery_cost_unchanged': 'no', '400 delivery_fee_unchanged': 'no', '400 sale_line_required': 'no',
    '404 sale_line_not_found': 'no', '400 SALE_BRANCH_MISMATCH_BODY': 'no', '409 refusal': 'no', '409 historical_line_total_review_needed': 'no', '409 sale_pricing_quote_conflict': 'no', '409 sale_last_line_remove_refused': 'no',
    '400 sale_use_remove': 'no', '409 insufficient_stock_for_item': 'no', '400 sale_units_add_required': 'no', '400 sale_units_remove_required': 'no', '400 sale_replacement_required': 'no', '400 sale_replacement_qty_required': 'no',
    '400 error.code': 'no', '409 error.code': 'no', '409 DAMAGED_STOCK_NO_ROOM': 'no', '409 damagedRefusal': 'no',
  },
}
for (const [name, found] of [['items', items.list], ['amendments', amendments.list]]) {
  const seen = [...new Set(found.map((entry) => `${entry.status} ${entry.label}`))]
  assert.deepEqual(seen.filter((key) => !(key in VERDICT[name])), [], `${name}: a new answer. Is it given before the write? Add its verdict`)
  assert.deepEqual(Object.keys(VERDICT[name]).filter((key) => !seen.includes(key)), [], `${name}: a listed answer is gone`)
  if (process.env.ANSWERS_PRINT) for (const key of seen) console.log(`  ${name.padEnd(11)} ${VERDICT[name][key].padEnd(6)} ${key}  (line ${found.filter((entry) => `${entry.status} ${entry.label}` === key).map((entry) => entry.line).join(', ')})`)
}
console.log(`PASS ${items.list.length} + ${amendments.list.length} answers, ${Object.keys(VERDICT.items).length + Object.keys(VERDICT.amendments).length} kinds, each with a verdict`)

// ---- 3. The page's rule on the same answers ----
{
  const pageText = fs.readFileSync(path.join(root, '../frontend/src/components/sales/Sales.tsx'), 'utf8')
  const refusalText = fs.readFileSync(path.join(root, '../frontend/src/utils/directMutationRefusal.ts'), 'utf8')
  const start = pageText.indexOf('export function saleLineRefusalProvesNoCommit'), end = pageText.indexOf('\n}', start) + 2
  const code = ts.transpileModule(`${refusalText}\n${pageText.slice(start, end)}`, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const page = {}
  new Function('exports', code)(page)
  for (const table of Object.values(VERDICT)) for (const [key, verdict] of Object.entries(table)) {
    const [status, ...rest] = key.split(' '), label = rest.join(' ')
    if (status === '200') continue
    const error = { status: Number(status) || 409, code: /^[a-z_]+$/.test(label) ? label : undefined }
    const released = page.saleLineRefusalProvesNoCommit(error)
    // A money-contract code is settled by reading the receipt (frontend/tests/saleLineNeverLocked.test.ts).
    if (String(error.code).startsWith('money_precision')) assert.equal(released, false, key)
    else assert.equal(released, verdict === 'no', `the page and the server disagree on ${key}`)
  }
  console.log('PASS the page releases exactly the answers that prove nothing was saved')
}

// ---- 2. The real routes ----
const ADMIN = { id: 1, name: 'Admin', username: 'admin', role_code: 'admin', permissions: { all: true } }
let user = ADMIN
const staff = (id, permissions) => ({ id, name: `Person ${id}`, username: `person${id}`, role_code: 'employee', permissions: JSON.stringify(permissions) })
const stubs = {
  auth: { requireAuth: async (c, next) => { c.set('user', user); return next() } },
  audit: { audit: async () => {}, changedFields: () => null, auditChangeColumns: () => ({ old_value: null, new_value: null }), isSecretShapedAuditKey: () => false },
  cache: { bumpVersion: async () => {}, bumpVersions: async () => {}, getVersionWithFallback: async () => 0, getVersionsWithFallback: async (_e, names) => names.map(() => 0), cachedJsonResponse: async (_env, _key, _ttl, fn) => fn() },
  broadcastHub: { broadcast: async () => {} },
  telegram: { formatSaleTelegramLines: () => [], formatSaleStatusTelegramLines: () => [], sendTelegramEvent: async () => false, sendReturnTelegramEvent: async () => false },
  undoAppliers: { recordSaleAddItemsUndoSnapshot: async () => null },
}
const modules = new Map()
function load(rel) {
  if (modules.has(rel)) return modules.get(rel).exports
  const mod = { exports: {} }
  modules.set(rel, mod)
  const sourcePath = path.join(root, 'src', rel)
  const output = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }, fileName: sourcePath }).outputText
  const req = (name) => name.startsWith('.') ? stubs[path.posix.basename(name)] || load(`${path.posix.join(path.posix.dirname(rel), name)}.ts`) : require(name)
  new Function('require', 'module', 'exports', output)(req, mod, mod.exports)
  return mod.exports
}
const salesApp = load('routes/sales.ts').default
const owner = load('lib/offlineSaleOwnership.ts').canonicalOfflineSaleOwner(user, 'http://localhost/')
const sql = new DatabaseSync(':memory:')
sql.exec('PRAGMA foreign_keys = OFF;')
for (const name of fs.readdirSync(path.join(root, 'migrations')).filter((file) => file.endsWith('.sql')).sort()) sql.exec(fs.readFileSync(path.join(root, 'migrations', name), 'utf8'))
seedStockFixture(sql, () => sql.exec(`
  INSERT OR REPLACE INTO settings(key,value,updated_at) VALUES('exchange_rate','4000','s1'),('change_exchange_rate','4000','s1'),('pos_payment_methods','["ABA Bank","Cash"]','s1');
  INSERT INTO branches(id,name,is_active,is_default) VALUES(1,'Shop',1,1),(2,'Store room',1,0);
  UPDATE branches SET role='warehouse' WHERE id=2;
  INSERT INTO products(id,name,is_active,stock_quantity,selling_price_usd) VALUES(1,'Serum',1,10,5),(2,'Toner',1,2,10);
  INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(1,1,10),(2,1,2);
`))
const tables = sql.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('system_flags','sale_mutation_guards','sale_bulk_guards')").all().map((row) => row.name)
const picture = () => tables.map((name) => { try { return `${name}:${JSON.stringify(sql.prepare(`SELECT * FROM "${name}"`).all())}` } catch { return name } }).join('\n')

// Every scene starts from the same shop: one savepoint around it, taken back at its end.
let scene = null
function world() {
  sql.exec('SAVEPOINT scene')
  // `fault` makes the n-th database call of a request fail: before it ran, or after it ran (its answer is lost). Twice in a row beats the one repeat of lib/db.ts.
  const state = { calls: 0, receiptReads: 0, fault: null, twin: null }
  const reached = async (run) => {
    state.calls += 1
    // `twin` runs in full just before the n-th call: the same request, sent a second time, whose first copy is saved at that moment.
    if (state.twin && state.calls === state.twin.at) { const { run: first } = state.twin; state.twin = null; await first() }
    const hit = state.fault && state.calls >= state.fault.at && state.calls < state.fault.at + state.fault.times ? state.fault : null
    if (hit?.when === 'before') throw new Error(hit.message)
    const result = run()
    if (hit) throw new Error(hit.message)
    return result
  }
  const meta = (result) => ({ meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } })
  const statement = (text, values = []) => ({
    text, values, bind: (...next) => statement(text, next.map((value) => value === undefined ? null : typeof value === 'boolean' ? Number(value) : value)),
    first: () => reached(() => sql.prepare(text).get(...values) ?? null),
    all: () => { if (/SELECT request_digest,response_json FROM sale_mutation_receipts/.test(text)) state.receiptReads += 1; return reached(() => ({ results: sql.prepare(text).all(...values) })) },
    run: () => reached(() => meta(sql.prepare(text).run(...values))),
  })
  const DB = {
    prepare: (text) => statement(text),
    batch: (statements) => reached(() => {
      sql.exec('SAVEPOINT batch')
      try {
        const results = statements.map(({ text, values }) => {
          const prepared = sql.prepare(text)
          return /^\s*(SELECT|WITH)\b/i.test(text) || prepared.columns().length > 0 ? { results: prepared.all(...values), meta: { changes: 0, last_row_id: 0 } } : meta(prepared.run(...values))
        })
        sql.exec('RELEASE batch')
        return results
      } catch (error) { sql.exec('ROLLBACK TO batch'); sql.exec('RELEASE batch'); throw error }
    }),
  }
  const call = async (url, body) => {
    state.calls = 0
    const later = [] // what runs after the answer is part of the request here: it must not reach into the next scene
    const ctx = { waitUntil: (promise) => { later.push(Promise.resolve(promise).catch(() => {})) }, passThroughOnException() {} }
    const response = await salesApp.request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, { DB }, ctx)
    const text = await response.text()
    await Promise.all(later)
    let parsed = null
    try { parsed = JSON.parse(text) } catch { /* the framework's own 500 is plain text */ }
    return { status: response.status, body: parsed, calls: state.calls }
  }
  const close = () => { scene = null; sql.exec('ROLLBACK TO scene'); sql.exec('RELEASE scene') }
  scene = { call, state, close }
  return scene
}

let sequence = 0
const quote = (total) => ({ gross_usd: total, product_discount_usd: 0, manual_discount_usd: 0, total_usd: total, total_khr: total * 4000 })
async function saleIn(w) {
  const answer = await w.call('/', { offline_owner: owner, money_precision_version: 1, branch_id: 1, payment_currency: 'USD', exchange_rate: 4000,
    items: [{ product_id: 1, quantity: 2, applied_price_usd: 5, branch_id: 1, client_line_key: `sale-line-${++sequence}`, pricing_source: 'manual', selling_price_input_usd: 5, pricing_quote: quote(10) }],
    payment_details: [{ method: 'ABA Bank', amount_usd: 10, amount_khr: 0 }], amount_paid_usd: 10, amount_paid_khr: 0, change_is_actual: true, change_usd: 0, change_khr: 0, client_request_id: `line-answers-sale-${sequence}` })
  assert.equal(answer.status, 200, JSON.stringify(answer.body))
  const sale = { ...sql.prepare('SELECT * FROM sales WHERE id=?').get(answer.body.id) }
  const line = { ...sql.prepare('SELECT * FROM sale_items WHERE sale_id=? ORDER BY id').get(sale.id) }
  return { sale, line }
}
const base = (sale) => ({ client_request_id: `line-answers-${++sequence}`, money_precision_version: 1, expected_exchange_rate: 4000, expected_updated_at: sale.updated_at })
const addition = (sale, over = {}, item = {}) => ({ ...base(sale), notes: '',
  items: [{ product_id: 2, quantity: 1, branch_id: 1, client_line_key: `added-${++sequence}`, pricing_source: 'selling', pricing_quote: quote(10), ...item }], ...over })
const change = (sale, line, over = {}) => ({ ...base(sale), kind: 'line_updated', sale_item_id: line.id, quantity: 3, pricing_quote: quote(15), ...over })
/** The request the way the page sends it: with the exact total the server asks for. */
async function reviewed(w, url, body) {
  const asked = await w.call(url, { ...body, client_request_id: `ask-${++sequence}` })
  assert.equal(asked.body?.code, 'sale_header_quote_conflict', JSON.stringify(asked.body))
  return { ...body, expected_header_quote: asked.body.header_quote }
}
const receipt = (w, id, kind, body) => w.call(`/${id}/line-receipt/${kind}`, body)

console.error = () => {} // the routes log every fault that is played below
{ const wait = globalThis.setTimeout; globalThis.setTimeout = (run, _ms, ...rest) => wait(run, 0, ...rest) } // and lib/db.ts waits before it repeats a call
let failures = 0
async function check(name, run) {
  user = ADMIN
  try { await run(); console.log(`PASS ${name}`) } catch (error) { failures += 1; console.log(`FAIL ${name}\n  ${String(error.stack || error).split('\n').slice(0, 12).join('\n  ')}`) }
  if (scene) scene.close()
}

async function main() {
  await check('refused in many ways: each a 4xx, nothing changed, and the receipt says "not saved"', async () => {
    const w = world()
    const { sale, line } = await saleIn(w)
    const add = `/${sale.id}/items`, amend = `/${sale.id}/amendments`
    const cases = [
      ['the reviewer\'s case: 3 asked, 2 left', add, addition(sale, {}, { quantity: 3, pricing_quote: quote(30) }), 409, 'insufficient_stock_for_item'],
      ['price changed', add, addition(sale, {}, { pricing_quote: quote(9) }), 409, 'sale_pricing_quote_conflict'],
      ['total to review', add, addition(sale), 409, 'sale_header_quote_conflict'],
      ['another sale\'s branch', add, addition(sale, {}, { branch_id: 2 }), 400, 'sale_branch_mismatch'],
      ['no such product', add, addition(sale, {}, { product_id: 99 }), 400, undefined],
      ['no quantity', add, addition(sale, {}, { quantity: 0 }), 400, undefined],
      ['no items', add, addition(sale, { items: [] }), 400, 'sale_items_required'],
      ['stale screen', add, addition(sale, { expected_updated_at: '2020-01-01T00:00:00Z' }), 409, 'write_conflict'],
      ['another rate', add, addition(sale, { expected_exchange_rate: 4100 }), 409, 'exchange_rate_changed'],
      ['no rate', add, addition(sale, { expected_exchange_rate: undefined }), 400, 'expected_exchange_rate_required'],
      ['no such received date', add, addition(sale, {}, { batch_id: 77 }), 409, undefined],
      ['no pricing choice', add, addition(sale, {}, { pricing_source: undefined }), 409, 'money_precision_pricing_intent_required'],
      ['an old page', add, addition(sale, { money_precision_version: undefined }), 409, 'money_precision_review_needed'],
      ['no such sale', '/999/items', addition(sale), 404, undefined],
      ['more than is left on a line', amend, change(sale, line, { quantity: 50, pricing_quote: quote(250) }), 409, 'insufficient_stock_for_item'],
      ['nothing changed', amend, change(sale, line, { quantity: 2, pricing_quote: quote(10) }), 400, undefined],
      ['the last line', amend, change(sale, line, { kind: 'line_removed', quantity: undefined }), 409, 'sale_last_line_remove_refused'],
      ['no such line', amend, change(sale, line, { sale_item_id: 999 }), 404, 'sale_line_not_found'],
      ['a stale screen', amend, change(sale, line, { expected_updated_at: '2020-01-01T00:00:00Z' }), 409, 'write_conflict'],
      ['no such driver', amend, { ...base(sale), kind: 'delivery_added', delivery_contact_id: 5, delivery_fee_usd: 1, delivery_actual_cost_usd: null }, 409, 'delivery_contact_missing'],
      ['no such change', amend, change(sale, line, { kind: 'something' }), 400, undefined],
      ['no such sale to change', '/999/amendments', change(sale, line), 404, undefined],
    ]
    const before = picture()
    for (const [name, url, body, status, code] of cases) {
      const answer = await w.call(url, body)
      assert.deepEqual([answer.status, answer.body?.code], [status, code], `${name}: ${JSON.stringify(answer.body)}`)
      assert.equal(picture(), before, `${name}: something was written`)
      const said = await receipt(w, url.split('/')[1], url === add || url === '/999/items' ? 'add_items' : 'amendment', body)
      assert.deepEqual(said.body, { committed: false }, name)
    }
    // The shop closes a sale for changes; its cancelled sale; a sale without a usable rate of its own.
    user = staff(7, { sales: true })
    sql.exec("INSERT OR REPLACE INTO settings(key,value,updated_at) VALUES('sale_amendment_window_minutes','30','s1')")
    sql.prepare('UPDATE sales SET created_at=? WHERE id=?').run('2020-01-01 00:00:00', sale.id)
    const closed = await w.call(amend, change(sale, line))
    assert.deepEqual([closed.status, closed.body.code], [400, 'window'])
    user = ADMIN
    sql.prepare("UPDATE sales SET sale_status='cancelled' WHERE id=?").run(sale.id)
    for (const [url, body] of [[add, addition(sale)], [amend, change(sale, line)]]) assert.equal((await w.call(url, body)).status, 400)
    sql.prepare("UPDATE sales SET sale_status='completed',exchange_rate=0 WHERE id=?").run(sale.id)
    for (const [url, body] of [[add, addition(sale)], [amend, change(sale, line)]]) assert.equal((await w.call(url, body)).status, 409)
    assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM sale_mutation_receipts').get().n, 0)
  })

  await check('the receipt of his own change is told to whoever may still see sales, to nobody else', async () => {
    const w = world()
    const { sale } = await saleIn(w)
    user = staff(7, { sales: true })
    const body = await reviewed(w, `/${sale.id}/items`, addition(sale))
    assert.equal((await w.call(`/${sale.id}/items`, body)).status, 200)
    user = staff(7, { sales: true, 'sales:add_items': false, 'sales:amend': false })
    assert.equal((await w.call(`/${sale.id}/items`, body)).status, 403, 'control: he may not change sales any more')
    const own = await receipt(w, sale.id, 'add_items', body)
    assert.deepEqual([own.status, own.body.committed], [200, true], 'he still learns that his change was saved')
    assert.deepEqual((await receipt(w, sale.id, 'add_items', { ...body, client_request_id: 'never-arrived' })).body, { committed: false }, 'or that it was not')
    user = staff(8, { sales: true })
    assert.deepEqual((await receipt(w, sale.id, 'add_items', body)).body, { committed: false }, 'another person is told nothing')
    user = staff(7, { products: true })
    assert.equal((await receipt(w, sale.id, 'add_items', body)).status, 403, 'and who may not see sales is refused')
  })

  for (const [kind, url, make] of [['add_items', 'items', (sale) => addition(sale)], ['amendment', 'amendments', (sale, line) => change(sale, line)], ['amendment', 'amendments', (sale) => ({ ...base(sale), kind: 'delivery_fee_changed', delivery_fee_usd: 2, delivery_fee_paid_by: 'customer' })]]) {
    let label = ''
    await check(`every database call made to fail once (${url}${kind === 'amendment' ? `, ${make({}, {}).kind}` : ''}): a 4xx never goes with a saved change, a saved change is never answered with a 4xx`, async () => {
      const prepare = async () => {
        const w = world()
        const { sale, line } = await saleIn(w)
        if (make(sale, line).kind === 'delivery_fee_changed') sql.prepare("UPDATE sales SET is_delivery=1,delivery_contact_name='Driver',delivery_fee_usd=0,delivery_fee_khr=0,delivery_fee_paid_by='customer' WHERE id=?").run(sale.id)
        const fresh = { ...sql.prepare('SELECT * FROM sales WHERE id=?').get(sale.id) }
        const body = await reviewed(w, `/${sale.id}/${url}`, make(fresh, line))
        return { w, sale: fresh, body }
      }
      const good = await prepare()
      const saved = await good.w.call(`/${good.sale.id}/${url}`, good.body)
      assert.equal(saved.status, 200, JSON.stringify(saved.body))
      assert.equal((await good.w.call(`/${good.sale.id}/${url}`, good.body)).status, 200, 'the same request again is answered, not repeated')
      const other = await good.w.call(`/${good.sale.id}/${url}`, { ...good.body, notes: 'something else' })
      assert.deepEqual([other.status, other.body.code], [409, 'idempotency_conflict'])
      good.w.close()
      // The call failed for good; it failed the way a guard or a changed price does; it ran and only its answer was lost, once and twice.
      const faults = [['before', 'D1_ERROR: internal error', 2], ['before', 'D1_ERROR: CHECK constraint failed: guard_value = 1', 1], ['before', 'D1_ERROR: malformed JSON', 1], ['after', 'D1_ERROR: Network connection lost.', 1], ['after', 'D1_ERROR: Network connection lost.', 2]]
      let refused = 0, unclear = 0, savedAnyway = 0, runs = 0
      for (let at = 1; at <= saved.calls; at += 1) for (const [when, message, times] of faults) {
        label = `call ${at} of ${saved.calls}, ${when}, ${message}`
        const { w, sale, body } = await prepare()
        const before = picture()
        w.state.fault = { at, when, message, times }
        const answer = await w.call(`/${sale.id}/${url}`, body)
        w.state.fault = null
        const changed = picture() !== before
        runs += 1
        if (answer.status >= 400 && answer.status < 500) { refused += 1; assert.equal(changed, false, `${label}: answered ${answer.status} ${answer.body?.code} although it was saved`) }
        else if (answer.status >= 500) unclear += 1
        if (changed) { savedAnyway += 1; assert.equal((await receipt(w, sale.id, kind, body)).body.committed, true, `${label}: a saved change has its receipt`) }
        else assert.deepEqual((await receipt(w, sale.id, kind, body)).body, { committed: false }, label)
        w.close()
      }
      assert.ok(refused > 0 && unclear > 0 && savedAnyway > 0, `control: the faults reached the write (${refused} refused, ${unclear} unclear, ${savedAnyway} saved)`)
      console.log(`  ${runs} runs over ${saved.calls} calls: ${refused} refused with nothing saved, ${unclear} unclear, ${savedAnyway} saved`)
    })
  }
  for (const [name, url, make] of [
    ['one more product', 'items', (sale) => addition(sale)],
    ['the last two units', 'items', (sale) => addition(sale, {}, { quantity: 2, pricing_quote: quote(20) })],
    ['a new quantity', 'amendments', (sale, line) => change(sale, line)],
  ]) await check(`the same request twice at once (${name}): whenever the first one is saved, the second is told so, and it is saved once`, async () => {
    const prepare = async () => {
      const w = world()
      const { sale, line } = await saleIn(w)
      return { w, sale, body: await reviewed(w, `/${sale.id}/${url}`, make(sale, line)) }
    }
    const plain = await prepare()
    const readsOf = async (body) => { plain.w.state.receiptReads = 0; const { status } = await plain.w.call(`/${plain.sale.id}/${url}`, body); return [status, plain.w.state.receiptReads] }
    assert.deepEqual(await readsOf({ ...plain.body, client_request_id: 'old-screen', expected_updated_at: '2020-01-01T00:00:00Z' }), [409, 2], 'a refusal looks at the receipt once more')
    assert.deepEqual(await readsOf(plain.body), [200, 1], 'a change that is saved does not')
    assert.deepEqual(await readsOf(plain.body), [200, 1], 'nor its repeat')
    plain.w.close()
    const wrong = []
    let at = 1
    for (; at < 40; at += 1) {
      const { w, sale, body } = await prepare()
      let first = null
      w.state.twin = { at, run: async () => { first = await w.call(`/${sale.id}/${url}`, body) } }
      const second = await w.call(`/${sale.id}/${url}`, body)
      w.state.twin = null // what runs after the answer calls the database too
      assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM sale_mutation_receipts').get().n, 1)
      if (!first) { w.close(); break } // the request makes fewer calls than that
      assert.equal(first.status, 200, `control: the first copy is saved before call ${at}: ${JSON.stringify(first.body)}`)
      if (second.status !== 200) wrong.push(`before call ${at}: ${second.status} ${second.body?.code}`)
      else assert.deepEqual(second.body, first.body, `before call ${at}: the answer of the first copy`)
      w.close()
    }
    assert.ok(at > 8 && at < 40, `control: ${at - 1} places were tried`)
    assert.deepEqual(wrong, [])
  })
  if (failures) { console.log(`${failures} check(s) failed`); process.exit(1) }
}
main().catch((error) => { console.error(error); process.exit(1) })
