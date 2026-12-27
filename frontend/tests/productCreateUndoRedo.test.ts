// Undo of a new product removes it (the Worker needs a reason), and Redo restores that very record. Re-creating it from the
// page's copy lost whatever the person may not see: without "View supplier" the copy has no supplier.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'

const source = readFileSync(new URL('../src/components/products/Products.tsx', import.meta.url), 'utf8')
const start = source.indexOf('const pushCreatedProductHistory = useCallback(')
const end = source.indexOf('const handleVariantDone = useCallback(')
assert.ok(start > 0 && end > start, 'the create history located')
const js = ts.transpileModule(`${source.slice(start, end)}\nreturn pushCreatedProductHistory`, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText

type Entry = { undo: () => Promise<void>; redo: () => Promise<void>; redoRefused?: boolean }

function harness(removal: Record<string, unknown>) {
  const calls: unknown[][] = []
  let entry: Entry | null = null
  const bindings = {
    useCallback: (fn: unknown) => fn,
    cloneHistorySnapshot: (value: unknown) => JSON.parse(JSON.stringify(value)),
    snapshotHoldsStock: () => false,
    actionHistory: { pushAction: (value: Entry) => { entry = value }, refreshServerItems: async () => {} },
    runProductDeleteMutation: (run: () => unknown) => run(),
    productApi: {
      deleteProduct: async (...args: unknown[]) => { calls.push(['delete', ...args]); return removal },
      undoRemoval: async (historyId: unknown, generation: unknown) => { calls.push(['restore', historyId, generation]); return { success: true } },
    },
    load: async () => {},
    notify: (message: string) => { calls.push(['notify', message]) },
    tr: (_key: string, fallback: string) => fallback,
    refuseStockUndo: async () => {},
    restoreDeletedProducts: async (snapshots: unknown[]) => { calls.push(['recreate', snapshots]); return [{ restoredId: 99 }] },
  }
  const push = new Function(...Object.keys(bindings), js)(...Object.values(bindings)) as (snapshot: unknown) => boolean
  assert.equal(push({ id: 7, name: 'Toner' }), true)
  return { calls, entry: entry as unknown as Entry }
}

{
  const { calls, entry } = harness({ success: true, action_history_id: 31, generation: 0 })
  await entry.undo()
  assert.equal(calls[0][0], 'delete')
  assert.equal(calls[0][1], 7)
  assert.ok(String(calls[0][2] || '').trim(), 'the Worker refuses a removal without a reason')
  await entry.redo()
  assert.deepEqual(calls.slice(1), [['restore', 31, 0]], 'Redo restores the removed record: supplier and all, none of it shown')
  await entry.undo()
  assert.equal(calls[2][1], 7, 'the same record again')
}

{
  const { calls, entry } = harness({ success: true, pending: true })
  await entry.undo()
  await assert.rejects(entry.redo(), /review/i, 'a removal still waiting for review is not re-created beside the product')
  assert.ok(!calls.some((call) => call[0] === 'recreate'))
}

console.log('PASS Undo and Redo of a new product keep the one record')
