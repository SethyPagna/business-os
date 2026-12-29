'use strict'
// Three stock writers must add stock once when the same request arrives twice: POST /api/products/variant, POST /api/products
// with starting stock, and POST /api/inventory/move-row. The real Worker runs under Miniflare (harness/real_worker_world.cjs).
// Only the in-memory bundle gets two test switches in front of the write batch: test_delay_ms holds every request, test_stall
// holds the first request that names it, so a repeat overtakes it and it lands late.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { bootWorld, createReporter } = require('./harness/real_worker_world.cjs')

const HOLD = `{ const b = body as any, g = globalThis as any
    if (b.test_delay_ms) await new Promise((r) => setTimeout(r, Number(b.test_delay_ms)))
    if (b.test_stall && !g['stall:' + b.test_stall]) { g['stall:' + b.test_stall] = 1; await new Promise((r) => setTimeout(r, 2500)) } }
  `
// move-row also gets test_stall_read, ahead of its stock reads: that late attempt then reads the stock after the repeat moved it.
const HOLD_READ = `{ const b = body as any, g = globalThis as any
    if (b.test_stall_read && !g['read:' + b.test_stall_read]) { g['read:' + b.test_stall_read] = 1; await new Promise((r) => setTimeout(r, 2500)) } }
  `
const ANCHORS = {
  'lib/createFold.ts': [[/\n  const db = getDb\(env\)\n  const updates: Record<string, unknown> = \{\}/, HOLD]],
  'lib/productWrites.ts': [[/\n  let results\n  try \{ results = await executeStockTransaction/, HOLD]],
  'routes/inventory.ts': [
    [/\n[ \t]*const sourceLots = await listBatchesForProduct\(db, sourceProductId, branchId/, HOLD_READ],
    [/\n[ \t]*(\/\/ The receipt completes[^\n]*\n[^\n]*\n[^\n]*\n[^\n]*\n)?[ \t]*try \{\n([ \t]*atomicMark[^\n]*\n)?[ \t]*await executeStockTransaction\(db, addressedStatements\(landing, \[\n[ \t]*receivingBranchAssertion\(branchId\),\n[ \t]*\.\.\.removal\.statements/, HOLD],
  ],
}
function holdBeforeBatch(file, source) {
  if (!ANCHORS[file]) return source
  let text = source.replace(/\r\n/g, '\n')
  // Negative control: without the receipt mark in the move's batch, the late attempt must be seen moving again.
  if (process.env.REPEAT_MUTANT === 'no-move-mark' && file === 'routes/inventory.ts') {
    assert.equal(text.split('\n      mark,\n').length, 2, 'mutant anchor')
    text = text.replace('\n      mark,\n', '\n')
  }
  for (const [anchor, hold] of ANCHORS[file]) {
    const found = text.match(new RegExp(anchor, 'g'))
    assert.equal(found && found.length, 1, `hold anchor in ${file}`)
    text = text.replace(anchor, (match) => `\n  ${hold}${match}`)
  }
  return text
}

// The body the Add variant form really posts: its own handleSave, run with the network call captured.
async function variantPageBody(fields) {
  const file = path.resolve(__dirname, '../../frontend/src/components/products/forms/VariantFormModal.tsx')
  const tree = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let handler = null
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(tree) === 'handleSave') handler = node.initializer.getText(tree)
    ts.forEachChild(node, visit)
  }
  visit(tree)
  assert.ok(handler, 'VariantFormModal handleSave')
  const js = ts.transpileModule(`const save = ${handler}; return save;`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText
  let sent = null
  const scope = {
    saving: false, saveInFlightRef: { current: false }, requestIdRef: { current: '' },
    beginSingleAction: () => true, finishSingleAction: () => {}, setErr: () => {}, setSaving: () => {}, tr: (_k, text) => text,
    canEditCosts: false, seesSupplier: true, isValidCostInput: () => true, user: { id: 1, name: 'admin' }, parent: { name: fields.name },
    form: { sku: '', barcode: '', description: '', supplier: '', cost_price_usd: '', cost_price_khr: '', selling_price_usd: '4', selling_price_khr: '0', wholesale_price_usd: '0', wholesale_price_khr: '0', unit: 'pcs', category: '', ...fields },
    createClientRequestId: (prefix) => `${prefix}_${require('node:crypto').randomUUID()}`,
    runVariantMutation: (loader) => loader(), getProductVariantApi: () => ({ createProductVariant: async (body) => { sent = body; return { success: true, id: 1 } } }),
    omitUnauthorizedCatalogCosts: (value) => value, normalizePriceValue: (value) => value, parseNumericInput: Number,
    costInputToPayload: (value) => (value === '' ? null : Number(value)), notify: () => {}, onDone: () => {}, extractHistoryResultId: () => 1,
    getErrorMessage: (error) => String(error), rielFor: () => 0, wholesaleRiel: () => 0,
  }
  await new Function(...Object.keys(scope), js)(...Object.values(scope))()
  assert.ok(sent, 'the form sent a request')
  return JSON.parse(JSON.stringify(sent))
}

const d1 = (response) => {
  const header = response.headers.get('server-timing') || ''
  return { calls: Number((header.match(/d1n;desc="(\d+)"/) || [])[1]), statements: Number((header.match(/ q=(\d+)"/) || [])[1]) }
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const ALREADY_SAVED = 'This product was already saved with other details. Open it in Products to correct it. To add another product, discard this form first.'

async function main() {
  const world = await bootWorld({ adminPassword: 'Repeat-Test-Pass-1', transformSources: holdBeforeBatch })
  const { check, finish } = createReporter()
  try {
    await world.run("INSERT INTO branches (name, is_active, is_default) VALUES ('Second Branch', 1, 0)")
    const branches = await world.query('SELECT id FROM branches WHERE is_active = 1 ORDER BY is_default DESC, id')
    const [main_, other] = [branches[0].id, branches[1].id]
    const variant = (body) => world.api('POST', '/api/products/variant', body)
    const create = (body) => world.api('POST', '/api/products', body)
    const move = (body) => world.api('POST', '/api/inventory/move-row', body)
    const named = async (name) => (await world.first('SELECT COUNT(*) AS n FROM products WHERE name = ?', name)).n
    const stockOf = async (name) => (await world.first('SELECT COALESCE(SUM(s.quantity), 0) AS n FROM branch_stock s JOIN products p ON p.id = s.product_id WHERE p.name = ?', name)).n
    const lotsOf = async (name) => (await world.first('SELECT COALESCE(SUM(s.quantity), 0) AS n FROM branch_batch_stock s JOIN product_batches b ON b.id = s.batch_id JOIN products p ON p.id = b.variant_product_id WHERE p.name = ?', name)).n
    const receivedOf = async (name) => (await world.first("SELECT COALESCE(SUM(m.quantity), 0) AS n FROM inventory_movements m JOIN products p ON p.id = m.product_id WHERE p.name = ? AND m.movement_type = 'add'", name)).n
    const once = async (t, name, quantity) => {
      t.eq(`${name}: products`, await named(name), 1)
      t.eq(`${name}: branch stock`, await stockOf(name), quantity)
      t.eq(`${name}: lot stock`, await lotsOf(name), quantity)
      t.eq(`${name}: received`, await receivedOf(name), quantity)
    }
    const sameAnswer = (t, answers) => {
      for (const [index, answer] of answers.entries()) t.ok(`answer ${index + 1} is the first product`, answer.status === 200 && answer.json?.success === true && answer.json?.id === answers[0].json?.id && answer.json?.item?.id === answers[0].json?.id, { status: answer.status, body: answer.text.slice(0, 200) })
    }

    await create({ name: 'Warm Up', stock_quantity: 1, branch_id: main_, client_request_id: 'warm_up_request' })
    const plain = await create({ name: 'Count Direct', stock_quantity: 3, branch_id: main_, client_request_id: 'count_direct_request' })
    const plainVariant = await variant({ name: 'Count Variant', stock_quantity: 3, branch_id: main_, client_request_id: 'count_variant_request' })
    console.log(`D1 per normal create: POST / calls=${d1(plain).calls} statements=${d1(plain).statements}; POST /variant calls=${d1(plainVariant).calls} statements=${d1(plainVariant).statements}`)

    for (const [label, send] of [['POST /variant', variant], ['POST /products', create]]) {
      const tag = label === 'POST /variant' ? 'v' : 'd'
      await check(`${label}: the same request twice adds stock once`, async (t) => {
        const body = { name: `Twice ${tag}`, stock_quantity: 5, branch_id: main_, client_request_id: `twice_${tag}_request`, image_gallery: [] }
        const first = await send(body)
        sameAnswer(t, [first, await send(body)])
        await once(t, body.name, 5)
      })
      await check(`${label}: five at once add stock once`, async (t) => {
        const body = { name: `Five ${tag}`, stock_quantity: 4, branch_id: main_, client_request_id: `five_${tag}_request`, test_delay_ms: 400 }
        sameAnswer(t, await Promise.all(Array.from({ length: 5 }, () => send(body))))
        await once(t, body.name, 4)
      })
      await check(`${label}: a first attempt that lands late adds nothing`, async (t) => {
        const body = { name: `Late ${tag}`, stock_quantity: 6, branch_id: main_, client_request_id: `late_${tag}_request`, test_stall: `late_${tag}` }
        const first = send(body)
        await pause(700)
        const second = await send(body)
        sameAnswer(t, [second, await first])
        await once(t, body.name, 6)
      })
      await check(`${label}: the same id with another name, branch or quantity answers 409`, async (t) => {
        const body = { name: `Other ${tag}`, stock_quantity: 2, branch_id: main_, client_request_id: `other_${tag}_request` }
        t.eq('first', (await send(body)).status, 200)
        for (const [what, change] of [['name', { name: `Other ${tag} renamed` }], ['branch', { branch_id: other }], ['quantity', { stock_quantity: 9 }], ['quantity 0', { stock_quantity: 0, name: `Other ${tag} zero` }]]) {
          const answer = await send({ ...body, ...change })
          t.eq(`${what}: status`, answer.status, 409)
          t.eq(`${what}: code`, answer.json?.code, 'product_already_saved')
          t.eq(`${what}: says it is saved and never to add it again`, answer.json?.error, ALREADY_SAVED)
        }
        await once(t, body.name, 2)
        t.eq('no other product', await named(`Other ${tag} renamed`) + await named(`Other ${tag} zero`), 0)
      })
    }

    // A second Save after a lost answer with a corrected figure must be refused, never answered "saved" with the old value.
    const priced = (tag) => ({ stock_quantity: 2, branch_id: main_, selling_price_usd: 3, wholesale_price_usd: 2, cost_price_usd: 1, barcode: `88${tag}0001`, sku: `SKU-${tag}-1`, discount_enabled: 1, discount_type: 'percent', discount_percent: 5 })
    const CHANGES = [['selling price', 'selling_price_usd', 9], ['wholesale price', 'wholesale_price_usd', 8], ['cost', 'cost_price_usd', 7], ['barcode', 'barcode', (tag) => `88${tag}0002`], ['SKU', 'sku', (tag) => `SKU-${tag}-2`], ['discount percent', 'discount_percent', 10], ['discount switch', 'discount_enabled', 0], ['discount end date', 'discount_ends_at', '2031-01-01']]
    for (const [label, send, route] of [['POST /variant', variant, '1'], ['POST /products', create, '2']]) {
      for (const [index, [what, field, value]] of CHANGES.entries()) {
        await check(`${label}: a changed ${what} on the second press answers 409`, async (t) => {
          const tag = `${route}${index}`
          const body = { name: `Changed ${tag}`, ...priced(tag), client_request_id: `changed_${tag}_request` }
          t.eq('first', (await send(body)).status, 200)
          const answer = await send({ ...body, [field]: typeof value === 'function' ? value(tag) : value })
          t.eq('status', answer.status, 409)
          t.eq('code', answer.json?.code, 'product_already_saved')
          await once(t, body.name, 2)
          const row = await world.first('SELECT selling_price_usd, wholesale_price_usd, barcode, sku FROM products WHERE name = ?', body.name)
          t.eq('the first values stay', [row.selling_price_usd, row.wholesale_price_usd, row.barcode, row.sku], [3, 2, body.barcode, body.sku])
        })
      }
      await check(`${label}: an identical repeat with prices, cost, barcode and SKU answers the first product`, async (t) => {
        const tag = `${route}9`
        const body = { name: `Same ${tag}`, ...priced(tag), selling_price_usd: '3.001', cost_price_usd: '1.00001', cost_price_khr: '', barcode: `៨៨${tag}០០០១`, client_request_id: `same_${tag}_request` }
        const first = await send(body)
        sameAnswer(t, [first, await send(body), await send({ ...body, selling_price_usd: 3.001, barcode: `88${tag}0001` })])
        await once(t, body.name, 2)
      })
      await check(`${label}: an identical repeat with blank cost and barcode answers the first product`, async (t) => {
        const body = { name: `Blank ${route}`, stock_quantity: 2, branch_id: main_, selling_price_usd: '', wholesale_price_usd: '', cost_price_usd: null, cost_price_khr: null, barcode: '', sku: '', discount_enabled: false, discount_type: '', discount_percent: '', discount_amount_usd: null, discount_amount_khr: 0, discount_starts_at: '', discount_ends_at: null, client_request_id: `blank_${route}_request` }
        const first = await send(body)
        sameAnswer(t, [first, await send(body)])
        await once(t, body.name, 2)
      })
    }
    // The first attempt can join an existing product instead of creating one; the same id must still add that stock once.
    const joined = async (t, tag, stock) => {
      const existing = { name: `Powder ${tag}`, barcode: `8899${tag}00001`, stock_quantity: 1, branch_id: main_, client_request_id: `powder_${tag}_request` }
      const made = await create(existing)
      const press = { ...existing, stock_quantity: stock, client_request_id: `join_${tag}_request` }
      const first = await create(press)
      t.eq('joined the existing product', [first.status, first.json?.folded_into], [200, made.json.id])
      return { press, id: made.json.id }
    }
    const stockOfId = async (id) => (await world.first('SELECT COALESCE(SUM(quantity), 0) AS n FROM branch_stock WHERE product_id = ?', id)).n
    await check('POST /products: after stock joined an existing product, the same id with another name or quantity adds nothing', async (t) => {
      const { press, id } = await joined(t, '1', 5)
      for (const [what, change] of [['name', { name: 'Powder 1 other' }], ['no stock', { name: 'Powder 1 empty', stock_quantity: 0 }], ['discount', { discount_enabled: 1, discount_percent: 10 }]]) {
        const answer = await create({ ...press, ...change })
        t.eq(`${what}: status`, [answer.status, answer.json?.code], [409, 'product_already_saved'])
      }
      t.eq('stock', await stockOfId(id), 6)
      t.eq('no new product', await named('Powder 1 other') + await named('Powder 1 empty'), 0)
    })
    await check('POST /products: after the joined product was renamed, an identical repeat adds nothing and answers the first result', async (t) => {
      const { press, id } = await joined(t, '2', 5)
      await world.run("UPDATE products SET name = 'Powder 2 renamed', name_key = 'powder 2 renamed' WHERE id = ?", id)
      const answer = await create(press)
      t.eq('answer', [answer.status, answer.json?.id, answer.json?.folded_into, answer.json?.item?.id, answer.json?.replayed], [200, id, id, id, true])
      t.eq('stock', await stockOfId(id), 6)
      t.eq('no new product', await named('Powder 2'), 0)
    })

    // A product with stock cannot be removed, so the stock is taken out first; the guard triggers then need the permit.
    const removeProduct = async (id) => {
      const emptied = await world.api('POST', '/api/inventory/adjust', { productId: id, type: 'remove', quantity: await stockOfId(id), branchId: main_, reason: 'repeat test', stock_reason: 'Missing', client_request_id: `empty_${id}_request` })
      assert.equal(emptied.status, 200, emptied.text.slice(0, 200))
      await world.run("INSERT INTO system_flags(key,value) VALUES('stock_transaction_permit','legacy-separate-pool-v1')")
      try { await world.run('UPDATE products SET is_active = 0 WHERE id = ?', id) }
      finally { await world.run("DELETE FROM system_flags WHERE key='stock_transaction_permit'") }
    }
    for (const [label, send, tag] of [['POST /variant', variant, 'v'], ['POST /products', create, 'd']]) {
      await check(`${label}: a repeat whose product has since been removed answers 409, not created`, async (t) => {
        const body = { name: `Removed ${tag}`, stock_quantity: 2, branch_id: main_, client_request_id: `removed_${tag}_request` }
        const first = await send(body)
        await removeProduct(first.json.id)
        const answer = await send(body)
        t.eq('answer', [first.status, answer.status, answer.json?.code], [200, 409, 'product_already_saved'])
        t.eq('products', await named(body.name), 1)
        t.eq('no stock added again', await stockOfId(first.json.id), 0)
      })
    }
    await check('POST /products: a repeat after the joined product was removed answers 409', async (t) => {
      const { press, id } = await joined(t, '3', 5)
      await removeProduct(id)
      const answer = await create(press)
      t.eq('answer', [answer.status, answer.json?.code], [409, 'product_already_saved'])
      t.eq('no stock added again', await stockOfId(id), 0)
      t.eq('no new product', await named('Powder 3'), 1)
    })

    // Without starting stock a repeat must not average the cost again, drop a corrected figure, or answer "saved" for stock.
    const costOf = async (id) => (await world.first('SELECT cost_price_usd AS c FROM products WHERE id = ?', id)).c
    const writesOf = async (id) => [
      (await world.first("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'fold' AND entity = 'product' AND CAST(entity_id AS INTEGER) = ?", id)).n,
      (await world.first('SELECT COUNT(*) AS n FROM product_cost_entries WHERE product_id = ?', id)).n,
    ]
    const costed = async (tag) => {
      const existing = { name: `Balm ${tag}`, barcode: `7788${tag}00001`, cost_price_usd: 2, stock_quantity: 1, branch_id: main_, client_request_id: `balm_${tag}_request` }
      const made = await create(existing)
      const press = { ...existing, cost_price_usd: 6, stock_quantity: 0, client_request_id: `balm0_${tag}_request` }
      return { press, id: made.json.id }
    }
    const zeroCounts = await costed('0')
    const zeroFold = await create(zeroCounts.press)
    const zeroNew = await create({ name: 'Count Zero', stock_quantity: 0, branch_id: main_, client_request_id: 'count_zero_request' })
    console.log(`D1 per create without starting stock: new calls=${d1(zeroNew).calls} statements=${d1(zeroNew).statements}; joining calls=${d1(zeroFold).calls} statements=${d1(zeroFold).statements}`)
    for (const [label, tag, press] of [
      ['the same request twice', '1', async (body) => [await create(body), await create(body)]],
      ['five at once', '2', async (body) => Promise.all(Array.from({ length: 5 }, () => create({ ...body, test_delay_ms: 400 })))],
      ['a first attempt that lands late', '3', async (body) => { const first = create({ ...body, test_stall: 'balm_late' }); await pause(700); const second = await create({ ...body, test_stall: 'balm_late' }); return [second, await first] }],
    ]) {
      await check(`POST /products without starting stock: ${label} changes the joined product once`, async (t) => {
        const { press: body, id } = await costed(tag)
        const before = await writesOf(id)
        const answers = await press(body)
        for (const [index, answer] of answers.entries()) t.eq(`answer ${index + 1}`, [answer.status, answer.json?.id, answer.json?.folded_into, answer.json?.item?.id], [200, id, id, id])
        const after = await writesOf(id)
        t.eq('one fold, one cost entry', [after[0] - before[0], after[1] - before[1]], [1, 1])
        const cost = await costOf(id)
        const again = await create(body)
        t.eq('one more press', [again.status, await costOf(id), await stockOfId(id)], [200, cost, 1])
        t.eq('and it writes nothing', await writesOf(id), after)
      })
    }
    await check('POST /products without starting stock: a corrected cost or price on the second press is refused and nothing moves', async (t) => {
      const { press, id } = await costed('4')
      t.eq('first', (await create(press)).status, 200)
      const [cost, writes] = [await costOf(id), await writesOf(id)]
      for (const change of [{ cost_price_usd: 9 }, { selling_price_usd: 7 }]) {
        const answer = await create({ ...press, ...change })
        t.eq(Object.keys(change)[0], [answer.status, answer.json?.code], [409, 'product_already_saved'])
      }
      t.eq('cost', await costOf(id), cost)
      t.eq('writes', await writesOf(id), writes)
    })
    await check('POST /products: starting stock corrected from 5 to 0 is refused, on a new and on a joined product', async (t) => {
      const body = { name: 'Five then none', barcode: '778850000001', stock_quantity: 5, branch_id: main_, client_request_id: 'five_none_request' }
      const first = await create(body)
      const answer = await create({ ...body, stock_quantity: 0 })
      t.eq('new product', [first.status, answer.status, answer.json?.code, await stockOfId(first.json.id)], [200, 409, 'product_already_saved', 5])
      const { press, id } = await joined(t, '5', 5)
      const second = await create({ ...press, stock_quantity: 0 })
      t.eq('joined product', [second.status, second.json?.code, await stockOfId(id)], [409, 'product_already_saved', 6])
    })
    await check('POST /products: starting stock added on the second press, after a save without stock, is refused', async (t) => {
      const body = { name: 'None then five', barcode: '778860000001', stock_quantity: 0, branch_id: main_, client_request_id: 'none_five_request' }
      const first = await create(body)
      sameAnswer(t, [first, await create(body)])
      for (const change of [{ stock_quantity: 5 }, { selling_price_usd: 7 }]) {
        const answer = await create({ ...body, ...change })
        t.eq(`new product, ${Object.keys(change)[0]}`, [answer.status, answer.json?.code], [409, 'product_already_saved'])
      }
      t.eq('one product, no stock', [await named(body.name), await stockOfId(first.json.id)], [1, 0])
      const { press, id } = await costed('6')
      t.eq('joined', (await create(press)).status, 200)
      const answer = await create({ ...press, stock_quantity: 5 })
      t.eq('joined product', [answer.status, answer.json?.code, await stockOfId(id)], [409, 'product_already_saved', 1])
    })

    await check('POST /variant without starting stock: a changed price on the second press answers 409', async (t) => {
      const body = { name: 'Empty changed', ...priced('30'), stock_quantity: 0, client_request_id: 'empty_changed_request' }
      t.eq('first', (await variant(body)).status, 200)
      sameAnswer(t, [await variant(body), await variant(body)])
      const answer = await variant({ ...body, selling_price_usd: 9 })
      t.eq('status', [answer.status, answer.json?.code], [409, 'product_already_saved'])
      t.eq('products', await named(body.name), 1)
    })

    await check('POST /variant without starting stock: a repeat makes one product', async (t) => {
      const body = { name: 'Empty v', stock_quantity: 0, branch_id: main_, client_request_id: 'empty_v_request' }
      const first = await variant(body)
      sameAnswer(t, [first, await variant(body)])
      t.eq('products', await named(body.name), 1)
    })
    await check('POST /variant: the body the Add variant form posts, sent twice, adds stock once', async (t) => {
      const body = await variantPageBody({ name: 'Page Variant', stock_quantity: '7', branch_id: main_ })
      const first = await variant(body)
      sameAnswer(t, [first, await variant(body)])
      await once(t, 'Page Variant', 7)
    })
    await check('POST /products: starting stock without a usable request id is refused and writes nothing', async (t) => {
      for (const [extra, code] of [[{}, 'client_request_id_required'], [{ client_request_id: '' }, 'client_request_id_required'], [{ client_request_id: 'no' }, 'invalid_client_request_id']]) {
        const answer = await create({ name: 'No Id', stock_quantity: 3, branch_id: main_, ...extra })
        t.eq('status', answer.status, 400)
        t.eq('code', answer.json?.code, code)
      }
      t.eq('products', await named('No Id'), 0)
      t.eq('no stock, no id', (await create({ name: 'No Id No Stock', stock_quantity: 0, branch_id: main_ })).status, 200)
    })

    await check('POST /variant: starting stock without a usable request id is refused and writes nothing', async (t) => {
      for (const [extra, code] of [[{}, 'client_request_id_required'], [{ client_request_id: '' }, 'client_request_id_required'], [{ client_request_id: 'no' }, 'invalid_client_request_id']]) {
        const answer = await variant({ name: 'No Id Variant', stock_quantity: 3, branch_id: main_, ...extra })
        t.eq('answer', [answer.status, answer.json?.code], [400, code])
      }
      t.eq('products', await named('No Id Variant'), 0)
      t.eq('no stock, no id', (await variant({ name: 'No Id No Stock Variant', stock_quantity: 0, branch_id: main_ })).status, 200)
    })

    const pair = async (tag) => {
      const source = await variant({ name: `Move From ${tag}`, stock_quantity: 10, branch_id: main_, client_request_id: `move_from_${tag}` })
      const target = await variant({ name: `Move To ${tag}`, stock_quantity: 0, branch_id: main_, client_request_id: `move_to_${tag}` })
      return { sourceProductId: source.json.id, destinationProductId: target.json.id, quantity: 2, branchId: main_, reason: 'repeat test' }
    }
    const moved = async (t, tag, quantity) => {
      t.eq(`${tag}: source`, await stockOf(`Move From ${tag}`), 10 - quantity)
      t.eq(`${tag}: destination`, await stockOf(`Move To ${tag}`), quantity)
      t.eq(`${tag}: destination lots`, await lotsOf(`Move To ${tag}`), quantity)
      t.eq(`${tag}: move movements`, (await world.first("SELECT COUNT(*) AS n FROM inventory_movements m JOIN products p ON p.id = m.product_id WHERE p.name IN (?, ?) AND m.movement_type IN ('move_out', 'move_in')", `Move From ${tag}`, `Move To ${tag}`)).n, quantity ? 2 : 0)
    }
    await check('move-row: a request id is required', async (t) => {
      const body = await pair('noid')
      const answer = await move(body)
      t.eq('status', answer.status, 400)
      t.eq('code', answer.json?.code, 'client_request_id_required')
      await moved(t, 'noid', 0)
    })
    await check('move-row: the same request twice moves once', async (t) => {
      const body = { ...(await pair('twice')), client_request_id: 'move_twice_request' }
      const first = await move(body)
      const second = await move(body)
      t.eq('statuses', [first.status, second.status], [200, 200])
      t.eq('second is the stored answer', second.json, { ...first.json, replayed: true })
      await moved(t, 'twice', 2)
    })
    await check('move-row: five at once move once', async (t) => {
      const body = { ...(await pair('five')), client_request_id: 'move_five_request', test_delay_ms: 400 }
      const answers = await Promise.all(Array.from({ length: 5 }, () => move(body)))
      t.ok('one or more succeeded', answers.some((a) => a.status === 200))
      for (const answer of answers) t.ok('200 or still running', answer.status === 200 || answer.json?.code === 'stock_request_in_flight', answer.text.slice(0, 200))
      await moved(t, 'five', 2)
    })
    for (const [tag, field] of [['late', 'test_stall'], ['slow', 'test_stall_read']]) {
      await check(`move-row: a first attempt that lands late moves nothing more (${field})`, async (t) => {
        const body = { ...(await pair(tag)), client_request_id: `move_${tag}_request`, [field]: `move_${tag}` }
        const first = move(body)
        await pause(700)
        await world.run("UPDATE stock_mutation_receipts SET created_at = datetime('now', '-10 minutes') WHERE request_id = ?", body.client_request_id)
        t.eq('repeat takes the stale claim over', (await move(body)).status, 200)
        const late = await first
        t.ok('late attempt is not a second success', late.status !== 200, { status: late.status, body: late.text.slice(0, 200) })
        await moved(t, tag, 2)
      })
    }
    await check('move-row: the same id for other details or another action is refused', async (t) => {
      const body = { ...(await pair('other')), client_request_id: 'move_other_request' }
      t.eq('first', (await move(body)).status, 200)
      const changed = await move({ ...body, quantity: 3 })
      t.eq('other quantity', [changed.status, changed.json?.code], [409, 'idempotency_conflict'])
      const adjust = { productId: body.sourceProductId, type: 'remove', quantity: 1, branchId: main_, reason: 'repeat test', stock_reason: 'Missing', client_request_id: 'move_other_request' }
      const asAdjust = await world.api('POST', '/api/inventory/adjust', adjust)
      t.eq('a move id used for an adjustment', [asAdjust.status, asAdjust.json?.code], [409, 'idempotency_conflict'])
      t.eq('adjust', (await world.api('POST', '/api/inventory/adjust', { ...adjust, client_request_id: 'adjust_first_request' })).status, 200)
      const asMove = await move({ ...body, client_request_id: 'adjust_first_request' })
      t.eq('an adjustment id used for a move', [asMove.status, asMove.json?.code], [409, 'idempotency_conflict'])
      t.eq('source', await stockOf('Move From other'), 10 - 2 - 1)
      t.eq('destination', await stockOf('Move To other'), 2)
    })
  } finally { await world.dispose() }
  finish('stock repeat protection')
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
