// Reason and Note: the page asks exactly what the server asks (owner, A263 and A274, 28 Dec 2026). The server's own rule (cloudflare/src/lib/stockKindRule.ts) is the
// oracle: every figure, tag, reason and note goes through both, and through the request the stock window builds. A page that asks less shows a refusal after the
// fact; one that asks more stops a person for nothing.
// Run: node tests/stockKindRuleParity.test.ts
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'
import { buildStockLineRequest, stockLineAsks, type StockSessionLine } from '../src/utils/stockSessionDraft.ts'
import { STOCK_NOTE_MAX, STOCK_REASON_MARKS, stockKindNoteRefusal, stockKindNoteWire, stockNoteRoom, type StockReasonMark } from '../src/utils/stockKindNote.ts'

const server = buildSync({ stdin: { contents: "export * from './stockKindRule'; export * from './stockReason'", resolveDir: fileURLToPath(new URL('../../cloudflare/src/lib', import.meta.url)), loader: 'ts' }, bundle: true, write: false, format: 'cjs', platform: 'node', external: ['cloudflare:*'], logLevel: 'silent' })
const loaded = { exports: {} as any }
new Function('require', 'module', 'exports', server.outputFiles[0].text)(createRequire(import.meta.url), loaded, loaded.exports)
const { checkStockCorrection, savedReasons, REASON_MARKS, STOCK_REASON_MAX_LENGTH } = loaded.exports
const admin = { id: 1, role_code: 'admin' }
type Answer = { ok: true; removalKind: string | null; text: string } | { ok: false; body: { code: string } }
const codeOf = (answer: Answer): string | null => answer.ok ? null : answer.body.code

// The shop's list as the server holds it: the first five, one with no mark, and one whose name is long.
const LONG = 'Given to a customer as a sample at the counter'
const list = savedReasons(JSON.stringify([{ type: 'adjust', label: LONG }, { type: 'transfer', label: 'Restock shelf' }])) as Array<{ type: string; label: string; counts_as?: StockReasonMark | null }>
const reasons = list.filter((entry) => entry.type === 'adjust')
const storedKind = { none: 'count', broken: 'broken', lost: 'lost' } as const
assert.deepEqual([...STOCK_REASON_MARKS], [...REASON_MARKS], 'the same marks in the same order')
assert.deepEqual(new Set(reasons.map((entry) => entry.counts_as)), new Set([...REASON_MARKS, null]), 'control: the list has every mark, and one reason without')

const product = { id: 7, name: 'Serum 30ml', stock_quantity: 6, branch_stock: [{ branch_id: 1, quantity: 6 }] }
const line = (over: Partial<StockSessionLine>): StockSessionLine => ({
  key: 'k', requestId: 'stockline-1', product, productName: product.name, mode: 'remove', quantity: 2, freeQuantity: 0, unitCost: '', sellingPrice: '', freeGoods: false, expiryDate: '',
  batchChoice: 11, batchLabel: '12/09/2026', expectedLotQuantity: 6, setScope: 'lot', savedReason: '', reason: '', conditionTag: '', createdProduct: false, status: 'queued', detail: '', ...over,
})
const context = { branchId: '1', receivedDate: '2026-12-28', supplier: { supplierId: null, supplierName: '' }, paymentStatus: 'paid' as const, creditDueDate: '', sessionId: 5, canEditPrice: false, reasonFor: () => 'Written by the app' }

const labels = ['', ...reasons.map((entry) => entry.label)]
// The last one is as long as the field allows for the reason beside it.
const notesFor = (label: string) => ['', '  ', '\u200B', '\u2060\u00A0', 'x', ' Cap broken ', 'x'.repeat(stockNoteRoom(label))]
const seen = new Map<string, number>()
let compared = 0
for (const change of [{ mode: 'remove', quantity: 2, after: 4 }, { mode: 'set', quantity: 0, after: 0 }, { mode: 'set', quantity: 5, after: 5 }, { mode: 'set', quantity: 6, after: 6 }, { mode: 'set', quantity: 9, after: 9 }] as const) {
  for (const conditionTag of ['', 'Damaged']) for (const savedReason of labels) for (const reason of notesFor(savedReason)) {
    // The window offers "set aside as damaged" only where stock goes down.
    if (conditionTag && change.after >= 6) continue
    const typed = line({ mode: change.mode, quantity: change.quantity, conditionTag, savedReason, reason }), label = JSON.stringify({ ...change, conditionTag, savedReason, reason: reason.slice(0, 12) })
    const body = buildStockLineRequest(typed, context).body as { reason?: string; stock_reason?: string; removal_kind?: string }
    const ask = (said: { stock_reason?: unknown; reason?: unknown }): Answer => checkStockCorrection(admin, { before: 6, after: change.after, ...said, receivedDate: 'existing', ...(conditionTag ? { fixedKind: null } : {}) }, reasons)
    const answer = ask({ stock_reason: body.stock_reason, reason: body.reason })
    assert.equal(stockKindNoteRefusal({ reason: savedReason, note: reason }, stockLineAsks(typed, '1')), codeOf(answer), `the page and the server agree on ${label}`)
    // The words as typed, too: the request leaves out what the page holds for blank, so only this shows two different ideas of blank.
    assert.equal(codeOf(ask({ stock_reason: savedReason, reason })), codeOf(answer), `typed: ${label}`)
    assert.equal('removal_kind' in body, false, `what a reason counts as is the server's to say: ${label}`)
    if (answer.ok && change.after < 6) {
      const mark = reasons.find((entry) => entry.label === savedReason)?.counts_as
      assert.deepEqual([answer.removalKind, answer.text], conditionTag ? [null, reason.trim()] : [mark ? storedKind[mark] : null, `${savedReason}: ${reason.trim()}`], `what is stored is what was chosen and written: ${label}`)
      assert.ok(answer.text.length <= STOCK_REASON_MAX_LENGTH - 'Undo: '.length, `and its undo fits: ${label}`)
    }
    if (answer.ok && change.after >= 6) assert.equal(answer.removalKind, null, `nothing was removed: ${label}`)
    seen.set(String(codeOf(answer)), (seen.get(String(codeOf(answer))) ?? 0) + 1); compared += 1
  }
}
assert.deepEqual([...seen.keys()].sort(), ['null', 'stock_note_required', 'stock_reason_required'], 'control: every answer came up')

// The short confirms: Set No Stock, a merge that removes stock (no reason that is no loss), and damaged stock that goes, which is always Broken.
for (const reason of labels) for (const note of notesFor(reason)) {
  const value = { reason, note }, both = stockKindNoteWire(value, 'reason-note'), only = stockKindNoteWire(value, 'note')
  const ask = (wire: { reason?: string; stock_reason?: string }, over: object): Answer => checkStockCorrection(admin, { before: 6, after: 0, stock_reason: wire.stock_reason, reason: wire.reason, ...over }, reasons)
  assert.equal(stockKindNoteRefusal(value, 'reason-note'), codeOf(ask(both, {})), `Set No Stock ${JSON.stringify(value)}`)
  const offered = reasons.find((entry) => entry.label === reason)?.counts_as !== 'none'
  assert.equal(codeOf(ask(both, { mustBeLoss: true })), offered ? stockKindNoteRefusal(value, 'reason-note') : 'stock_line_not_a_loss', `a merge takes what its list offers ${JSON.stringify(value)}`)
  assert.equal(stockKindNoteRefusal(value, 'note'), codeOf(ask(only, { fixedKind: 'broken' })), `damaged stock that goes ${JSON.stringify(value)}`)
  compared += 3
}

// Renamed or deleted since it was chosen: the server refuses with the code that marks the Reason; the field itself finds it out from the list it reads again.
assert.equal(codeOf(checkStockCorrection(admin, { before: 6, after: 4, stock_reason: 'Not in the list', reason: 'x' }, reasons)), 'stock_reason_required')
assert.ok(STOCK_NOTE_MAX <= STOCK_REASON_MAX_LENGTH, 'a full note is never too long for the server')
console.log(`PASS the page asks for Reason and Note exactly where the server does (${compared} cases)`)
