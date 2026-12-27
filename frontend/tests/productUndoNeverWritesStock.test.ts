// F2 / RV-1 (5 Oct 2026): a Products-page Undo never overwrites stock with an
// old figure. Undo/Redo of a product edit, bulk update or price adjustment
// restores product FIELDS only; actions that moved stock (Set Out of Stock,
// Change Branch) refuse Undo with WHY + WHERE; a removed product that held
// stock is not re-created here with its old figure.
//
// The defect: restoreProductSnapshots also posted an /adjust "correction" of
// snapshot minus current per branch. Edit while 10 on hand, sell 3, Undo: the
// shelf showed 10 again while the sale still stood -- 3 phantom units.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  buildProductRestorePayload, carriedRenameSnapshots,
  buildProductWritePayload,
  PRODUCT_RESTORE_STOCK_KEYS,
  restoreProductSnapshotFields,
  saveResolvingClashes,
  snapshotHoldsStock,
  stripProductStockFields,
  withSeen,
  withUpdates,
} from '../src/components/products/helpers/productWriteHelpers.ts'

type Row = { id: number; name: string; selling_price_usd: number; updated_at: string; stock_quantity: number; branch_stock: Array<{ branch_id: number; quantity: number }> }

let failures = 0
async function runTest(name: string, fn: () => Promise<void> | void) {
  try { await fn(); console.log(`ok - ${name}`) } catch (error) { failures++; console.error(`not ok - ${name}`); console.error(error) }
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

// A one-product server with the Worker's restore rule: a field is written only where the row still holds `seen`.
function makeServer(initial: Row) {
  const row = clone(initial)
  let version = 1
  const adjustCalls: unknown[] = []
  const putPayloads: Record<string, unknown>[] = []
  const stockOnHand = () => row.branch_stock.reduce((sum, entry) => sum + entry.quantity, 0)
  const stored = row as Record<string, unknown>
  return {
    row,
    adjustCalls,
    putPayloads,
    stockOnHand,
    sell(branchId: number, quantity: number) {
      const entry = row.branch_stock.find((b) => b.branch_id === branchId)!
      entry.quantity -= quantity
      row.stock_quantity = stockOnHand()
      row.updated_at = `v${++version}`
    },
    edit(fields: Partial<Row>) { Object.assign(row, fields); row.updated_at = `v${++version}` },
    deps: {
      fetchProductsByIds: async (ids: number[]) => ids.includes(row.id) ? [clone(row)] : [],
      buildPayload: (snapshot: Record<string, unknown>) => buildProductWritePayload(snapshot, { id: 1, name: 'Owner' }) as Record<string, unknown>,
      updateProduct: async (productId: number, payload: Record<string, unknown>) => {
        assert.equal(productId, row.id)
        putPayloads.push(payload)
        assert.equal(payload.restore, true)
        const seen = payload.seen as Record<string, unknown>
        const kept: Array<{ field: string; to: unknown }> = []
        let wrote = 0
        for (const [key, value] of Object.entries(payload)) {
          if (!(key in row) || !(key in seen)) continue
          if (stored[key] === seen[key]) { stored[key] = value; wrote++ } else if (stored[key] !== value) kept.push({ field: key, to: stored[key] })
        }
        if (wrote) row.updated_at = `v${++version}`
        return { success: true, unchanged: !wrote, kept }
      },
      // Not part of the restore's contract; present so a regression that
      // reaches for it is caught rather than silently unavailable.
      adjustStock: async (payload: unknown) => { adjustCalls.push(payload) },
    },
  }
}

const start: Row = { id: 5, name: 'Lipstick', selling_price_usd: 10, updated_at: 'v1', stock_quantity: 10, branch_stock: [{ branch_id: 1, quantity: 10 }] }

await runTest('edit while 10 on hand, sell 3, undo: stock stays 7 and the fields come back', async () => {
  const server = makeServer(start)
  const before = clone(server.row)
  server.edit({ name: 'Lipstick Red', selling_price_usd: 12 })
  const after = clone(server.row)
  server.sell(1, 3)
  assert.equal(server.stockOnHand(), 7)

  const undone = await restoreProductSnapshotFields([before], [after], server.deps)
  assert.deepEqual(undone, { restored: 1, kept: [] })
  assert.equal(server.stockOnHand(), 7, 'Undo must not put the 3 sold units back')
  assert.equal(server.row.stock_quantity, 7, 'nor rewrite the rollup to the snapshot figure')
  assert.equal(server.row.name, 'Lipstick')
  assert.equal(server.row.selling_price_usd, 10)
  assert.equal(server.adjustCalls.length, 0, 'no stock adjustment is posted')
  for (const key of PRODUCT_RESTORE_STOCK_KEYS) assert.ok(!(key in server.putPayloads[0]), `the PUT carries no ${key}`)

  // Double apply: a second Undo writes nothing more.
  assert.equal((await restoreProductSnapshotFields([before], [after], server.deps)).restored, 0)
  assert.equal(server.row.name, 'Lipstick')

  // Reversal: Redo brings the edit back; stock is still what the ledger says.
  await restoreProductSnapshotFields([after], [before], server.deps)
  assert.equal(server.row.name, 'Lipstick Red')
  assert.equal(server.row.selling_price_usd, 12)
  assert.equal(server.stockOnHand(), 7)
  assert.equal(server.adjustCalls.length, 0)
})

await runTest('C-1: a price somebody else changed since survives Undo and Redo and is named', async () => {
  const server = makeServer(start)
  const before = clone(server.row)
  server.edit({ name: 'Lipstick Red', selling_price_usd: 12 })
  const after = clone(server.row)
  server.edit({ selling_price_usd: 15 })

  const undone = await restoreProductSnapshotFields([before], [after], server.deps)
  assert.deepEqual([server.row.name, server.row.selling_price_usd, undone.restored], ['Lipstick', 15, 1])
  assert.deepEqual(undone.kept, [{ id: 5, name: 'Lipstick', changes: [{ field: 'selling_price_usd', to: 15 }] }])
  const redone = await restoreProductSnapshotFields([after], [before], server.deps)
  assert.deepEqual([server.row.name, server.row.selling_price_usd], ['Lipstick Red', 15])
  assert.equal(redone.kept.length, 1)
})

await runTest('a carried rename is undone for every product it renamed', async () => {
  assert.equal(carriedRenameSnapshots(undefined, 5, 'New'), null, 'no list from the server: no Undo')
  const rows = [{ id: 5, name: 'Old' }, { id: 6, name: 'OLD' }]
  const others = carriedRenameSnapshots(rows, 5, 'New')!
  assert.deepEqual(others, { before: [{ id: 6, name: 'OLD' }], after: [{ id: 6, name: 'New' }] }, 'the edited row is restored by its own snapshot')
  const payload = buildProductRestorePayload(others.before[0], others.after[0], makeServer(start).deps.buildPayload, ['name'])
  assert.deepEqual([payload?.name, payload?.seen], ['OLD', { name: 'New' }], 'each gets its own name back, only while it holds the new one')
  const page = readFileSync(new URL('../src/components/products/Products.tsx', import.meta.url), 'utf8')
  assert.match(page, /if \(others && !brandCarried\) actionHistory\.pushAction\(/, 'no list from the server: no Undo entry at all')
  assert.match(page, /restoreProductSnapshots\(\[previousSnapshot, \.\.\.others\.before\], \[latestProductSnapshot, \.\.\.others\.after\], only\)/)
})

await runTest('only the fields the action changed are sent', async () => {
  const server = makeServer(start)
  const before = clone(server.row)
  server.edit({ name: 'Lipstick Red' })
  await restoreProductSnapshotFields([before], [clone(server.row)], server.deps)
  assert.deepEqual(Object.keys(server.putPayloads[0]).sort(), ['name', 'restore', 'seen', 'userId', 'userName'])
  // `only` narrows to what the action sent: another person's change already in the later snapshot is not undone.
  const narrowed = buildProductRestorePayload(before, { ...before, name: 'New', selling_price_usd: 99 }, server.deps.buildPayload, ['name'])
  assert.deepEqual(narrowed?.seen, { name: 'New' })
  assert.equal(buildProductRestorePayload(before, before, server.deps.buildPayload), null)
  // A bulk cost update is one figure in both columns; a discount the edit switched on is put back off.
  assert.deepEqual(withUpdates({ id: 5 }, { cost_price_usd: 4 }), { id: 5, cost_price_usd: 4, purchase_price_usd: 4 })
  const discount = buildProductRestorePayload({ ...before, discount_enabled: 0 }, { ...before, discount_enabled: 1 }, server.deps.buildPayload)
  assert.equal(discount?.discount_enabled, 0)
  assert.deepEqual(withSeen({ name: 'X', expectedUpdatedAt: 'v1' }, before).seen, { name: 'Lipstick' })
})

await runTest('a real clash shows both values and lets the person keep either, never a dead end', async () => {
  const opened = { id: 5, name: 'Lipstick', selling_price_usd: 10, description: 'a' }
  const payload = { selling_price_usd: 14, description: 'mine' }
  const run = async (answers: boolean[]) => {
    const sent: Array<Record<string, unknown>> = []
    const asked: unknown[] = []
    const result = await saveResolvingClashes(payload, opened, {
      send: async (body) => {
        sent.push(body)
        const seen = body.seen as Record<string, unknown>
        if (body.selling_price_usd !== 15 && seen.selling_price_usd !== 15) throw Object.assign(new Error('clash'), { changed: [{ field: 'selling_price_usd' }] })
        return 'saved'
      },
      latest: async () => ({ ...opened, selling_price_usd: 15 }),
      choose: async (clashes, keep) => { asked.push([keep, clashes]); return answers.shift() === true },
    }).catch((error: Error) => error.message)
    return { sent, asked, result }
  }
  const mine = await run([true])
  assert.deepEqual(mine.asked, [['mine', [{ field: 'selling_price_usd', mine: 14, theirs: 15 }]]])
  assert.deepEqual([mine.sent[1].selling_price_usd, (mine.sent[1].seen as Record<string, unknown>).selling_price_usd], [14, 15])
  const theirs = await run([false, true])
  assert.deepEqual([theirs.sent[1].selling_price_usd, theirs.sent[1].description], [15, 'mine'])
  const neither = await run([false, false])
  assert.deepEqual([neither.result, neither.sent.length], ['clash', 1])
  // A refusal by the stamp with no field changed (a sale): sent again with the newest version, nothing asked.
  const stamped: Array<Record<string, unknown>> = []
  const resent = await saveResolvingClashes({ description: 'mine', expectedUpdatedAt: 'v1' }, { ...opened, updated_at: 'v1' }, {
    send: async (body) => { stamped.push(body); if (body.expectedUpdatedAt !== 'v2') throw Object.assign(new Error('stale'), { code: 'write_conflict' }); return 'saved' },
    latest: async () => ({ ...opened, updated_at: 'v2', stock_quantity: 3 }),
    choose: async () => { throw new Error('asked') },
  })
  assert.deepEqual([resent.response, stamped.length], ['saved', 2])
})

await runTest('positive control: the retired snapshot-minus-current restore puts 3 phantom units back', async () => {
  // The plausible wrong implementation the fixture must tell apart: what
  // restoreProductBranchStock did before F2.
  const server = makeServer(start)
  const before = clone(server.row)
  server.edit({ name: 'Lipstick Red' })
  server.sell(1, 3)
  const current = (await server.deps.fetchProductsByIds([5]))[0]
  for (const entry of before.branch_stock) {
    const now = current.branch_stock.find((b) => b.branch_id === entry.branch_id)?.quantity ?? 0
    const target = server.row.branch_stock.find((b) => b.branch_id === entry.branch_id)!
    target.quantity += entry.quantity - now
  }
  assert.equal(server.stockOnHand(), 10, 'the old path really did write the old figure back')
})

await runTest('a payload builder that leaks stock keys is stripped before the PUT', async () => {
  const server = makeServer(start)
  const before = clone(server.row)
  server.sell(1, 3)
  const leaky = { ...server.deps, buildPayload: (snapshot: Record<string, unknown>) => ({ name: snapshot.name, stock_quantity: snapshot.stock_quantity, branch_stock: clone(snapshot.branch_stock) }) }
  await restoreProductSnapshotFields([before], [{ ...clone(before), name: 'Other', stock_quantity: 3, branch_stock: [] }], leaky)
  assert.equal(server.stockOnHand(), 7)
  assert.equal(server.row.stock_quantity, 7)
  for (const key of PRODUCT_RESTORE_STOCK_KEYS) assert.ok(!(key in server.putPayloads[0]) && !(key in (server.putPayloads[0].seen as object)), key)
  assert.deepEqual(stripProductStockFields({ a: 1, stock_quantity: 4, branch_stock: [], branch_batch_stock: [], rfid_confirmed_qty: 2 }), { a: 1 })
})

await runTest('a product the server no longer returns is skipped, and a failed write is reported', async () => {
  const server = makeServer(start)
  const gone = { ...clone(start), id: 99 }
  assert.equal((await restoreProductSnapshotFields([gone], [{ ...gone, name: 'X' }], server.deps)).restored, 0)
  const failing = { ...server.deps, updateProduct: async () => { throw new Error('boom') } }
  await assert.rejects(() => restoreProductSnapshotFields([clone(start)], [{ ...clone(start), name: 'X' }], failing), /boom/)
  assert.equal(server.stockOnHand(), 10)
})

await runTest('snapshotHoldsStock reads branches first, the rollup only without branch detail', () => {
  assert.equal(snapshotHoldsStock({ branch_stock: [{ branch_id: 1, quantity: 0 }, { branch_id: 2, quantity: 2 }] }), true)
  assert.equal(snapshotHoldsStock({ branch_stock: [{ branch_id: 1, quantity: 0 }], stock_quantity: 5 }), false, 'the branch rows are the truth; a stale rollup does not count')
  assert.equal(snapshotHoldsStock({ stock_quantity: 5 }), true)
  assert.equal(snapshotHoldsStock({ branch_stock: [], stock_quantity: 0 }), false)
  assert.equal(snapshotHoldsStock({ branch_stock: [{ branch_id: 1, quantity: -1 }] }), true, 'negative stock is still stock to account for')
})

await runTest('Products.tsx: no Undo path writes stock; stock-moving actions refuse with WHY + WHERE', () => {
  const src = readFileSync(new URL('../src/components/products/Products.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(src, /restoreProductBranchStock|buildProductBranchStockAdjustments/, 'the snapshot stock restore is gone')
  const restore = src.slice(src.indexOf('const restoreProductSnapshots = useCallback('), src.indexOf('const refuseStockUndo = useCallback('))
  assert.ok(restore.length > 0)
  assert.match(restore, /restoreProductSnapshotFields\(/)
  assert.doesNotMatch(restore, /adjustStock|transferStock/, 'the field restore never reaches a stock route')
  // REVERT-SET: out-of-stock and branch-move Undo replay the RECORDED effect, not a snapshot figure.
  assert.doesNotMatch(src, /replayRecordedRemovals/, 'out_of_stock Undo is the server History entry, never a page replay')
  assert.doesNotMatch(src, /replayRecordedTransfers/, 'branch_move Undo is the server History entry, never a page replay')
  const refusal = src.slice(src.indexOf('const refuseStockUndo = useCallback('), src.indexOf('const restoreDeletedProducts = useCallback('))
  assert.match(refusal, /product_undo_where_stock_changes/)
  assert.match(refusal, /product_undo_where_branch_history/)
  assert.match(refusal, /setActiveProductSection\('stock_changes'\)/, 'WHERE is a way there, not only a sentence')
  assert.match(refusal, /navigateTo\('branches'\)/)
  const deleted = src.slice(src.indexOf('const restoreDeletedProducts = useCallback('), src.indexOf('const pushCreatedProductHistory = useCallback('))
  assert.doesNotMatch(deleted, /adjustStock/)
  // E2: a product removed with stock is refused by a flag set when the entry
  // is pushed (never a thrown error that marks the server row failed), for both
  // legacy delete Undos and the create Redo.
  assert.equal((src.match(/undoRefused: removedWithStock,\s*undo: removedWithStock \? \(\) => refuseStockUndo\('removed_with_stock'\)/g) || []).length, 2, 'bulk and single legacy delete Undo')
  // A product created with stock cannot be removed, so its Undo is refused and Redo (the one record, restored) is never re-creating stock.
  assert.match(src, /const holdsStock = snapshotHoldsStock\(baseSnapshot\)[\s\S]{0,400}?undoRefused: holdsStock,[\s\S]{0,120}?if \(holdsStock\) throw new Error\(tr\('product_created_with_stock'/, 'create Undo')
  assert.doesNotMatch(deleted, /throw Object\.assign/, 'no thrown refusal')
  assert.match(refusal, /product_undo_refused_removed_with_stock[\s\S]*product_undo_where_remove_history/, 'why and where')
})

await runTest('E2: the removed-with-stock refusal is as short as its siblings', () => {
  const pack = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
  const sibling = Math.max(pack.product_undo_refused_stock_removed.length, pack.product_undo_refused_stock_moved.length)
  assert.ok(pack.product_undo_refused_removed_with_stock.length <= sibling, `${pack.product_undo_refused_removed_with_stock.length} > ${sibling}`)
})

await runTest('actionHistory: a refused Undo or Redo never touches the server row', () => {
  const src = readFileSync(new URL('../src/utils/actionHistory.ts', import.meta.url), 'utf8')
  const run = src.slice(src.indexOf('const runEntry = useCallback('))
  const refused = run.indexOf("if ((direction === 'undo' && entry.undoRefused) || (direction === 'redo' && entry.redoRefused))")
  const server = run.indexOf('api.undoActionHistory(entry.serverId)')
  assert.ok(refused > 0 && server > refused, 'the refusal returns before the server transition')
  assert.match(run.slice(refused, server), /return false/)
})

for (const lang of ['en', 'km']) {
  await runTest(`${lang}.json carries every F2 refusal key`, () => {
    const pack = JSON.parse(readFileSync(new URL(`../src/lang/${lang}.json`, import.meta.url), 'utf8')) as Record<string, string>
    for (const key of ['product_undo_refused_title', 'product_undo_where_label', 'product_undo_refused_stock_removed', 'product_undo_refused_stock_moved', 'product_undo_where_stock_changes', 'product_undo_where_branch_history', 'product_undo_refused_removed_with_stock', 'product_undo_where_remove_history']) {
      assert.ok(String(pack[key] || '').trim(), `${lang}.json ${key}`)
    }
  })
}

if (failures) { console.error(`${failures} failing`); process.exit(1) }
