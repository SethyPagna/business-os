// Operation and Note: the page asks exactly what the server asks (owner, A258 and A263, 27 Dec 2026). The server's own rule (cloudflare/src/lib/stockKindRule.ts) is the
// oracle: every figure, tag, operation and note goes through both, and through the request the stock window builds. A page that asks less shows a refusal after the
// fact; one that asks more stops a person for nothing.
// Run: node tests/stockKindRuleParity.test.ts
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'
import { buildStockLineRequest, stockLineAsks, type StockSessionLine } from '../src/utils/stockSessionDraft.ts'
import { LOSS_STOCK_KINDS, STOCK_KINDS, STOCK_NOTE_MAX, stockKindNoteRefusal, stockKindNoteWire, type StockKind, type StockKindNoteValue } from '../src/utils/stockKindNote.ts'

const server = buildSync({ stdin: { contents: "export * from './stockKindRule'; export { REMOVAL_KINDS, LOSS_KINDS } from './removalLosses'; export { STOCK_REASON_MAX_LENGTH } from './stockReason'", resolveDir: fileURLToPath(new URL('../../cloudflare/src/lib', import.meta.url)) }, bundle: true, format: 'cjs', platform: 'node', write: false })
const loaded = { exports: {} as any }
new Function('require', 'module', 'exports', server.outputFiles[0].text)(createRequire(import.meta.url), loaded, loaded.exports)
const { checkStockCorrection, REMOVAL_KINDS, LOSS_KINDS, STOCK_REASON_MAX_LENGTH } = loaded.exports
const admin = { id: 1, role_code: 'admin' }
type Answer = { ok: true; removalKind: StockKind | null; note: string } | { ok: false; body: { code: string } }
const codeOf = (answer: Answer): string | null => answer.ok ? null : answer.body.code

assert.deepEqual([[...STOCK_KINDS], [...LOSS_STOCK_KINDS]], [[...REMOVAL_KINDS], [...LOSS_KINDS]], 'the same words in the same order, and the same ones are losses')
assert.ok(STOCK_NOTE_MAX <= STOCK_REASON_MAX_LENGTH, 'a full note is never too long for the server')

const product = { id: 7, name: 'Serum 30ml', stock_quantity: 6, branch_stock: [{ branch_id: 1, quantity: 6 }] }
const line = (over: Partial<StockSessionLine>): StockSessionLine => ({
  key: 'k', requestId: 'stockline-1', product, productName: product.name, mode: 'remove', quantity: 2, freeQuantity: 0, unitCost: '', sellingPrice: '', freeGoods: false, expiryDate: '',
  batchChoice: 11, batchLabel: '12/09/2026', expectedLotQuantity: 6, setScope: 'lot', kind: '', reason: '', conditionTag: '', createdProduct: false, status: 'queued', detail: '', ...over,
})
const context = { branchId: '1', receivedDate: '2026-12-28', supplier: { supplierId: null, supplierName: '' }, paymentStatus: 'paid' as const, creditDueDate: '', sessionId: 5, canEditPrice: false, reasonFor: () => 'Written by the app' }

const kinds = ['', ...STOCK_KINDS, 'loss'] as Array<StockKind | ''>
const notes = ['', '  ', '\u200B', '\u2060\u00A0', 'x', ' Cap broken ', 'x'.repeat(STOCK_NOTE_MAX), 'x'.repeat(STOCK_NOTE_MAX + 200)]
const seen = new Map<string, number>()
let compared = 0
for (const change of [{ mode: 'remove', quantity: 2, after: 4 }, { mode: 'set', quantity: 0, after: 0 }, { mode: 'set', quantity: 5, after: 5 }, { mode: 'set', quantity: 6, after: 6 }, { mode: 'set', quantity: 9, after: 9 }] as const) {
  for (const conditionTag of ['', 'Damaged']) for (const kind of kinds) for (const reason of notes) {
    // The window offers "set aside as damaged" only where stock goes down.
    if (conditionTag && change.after >= 6) continue
    const typed = line({ mode: change.mode, quantity: change.quantity, conditionTag, kind, reason }), label = JSON.stringify({ ...change, conditionTag, kind, reason: reason.slice(0, 12) })
    const body = buildStockLineRequest(typed, context).body as { reason?: string; removal_kind?: string }
    const answer: Answer = checkStockCorrection(admin, { before: 6, after: change.after, removal_kind: body.removal_kind, reason: body.reason, receivedDate: 'existing', ...(conditionTag ? { fixedKind: null } : {}) })
    assert.equal(stockKindNoteRefusal({ kind, note: reason }, stockLineAsks(typed, '1')), codeOf(answer), `the page and the server agree on ${label}`)
    // The words as typed, too: the request leaves out what the page holds for blank, so only this shows two different ideas of blank.
    if (reason.length <= STOCK_NOTE_MAX) assert.equal(codeOf(checkStockCorrection(admin, { before: 6, after: change.after, removal_kind: kind, reason, receivedDate: 'existing', ...(conditionTag ? { fixedKind: null } : {}) })), codeOf(answer), `typed: ${label}`)
    if (answer.ok && change.after < 6) assert.deepEqual([answer.removalKind, answer.note], [conditionTag ? null : kind, reason.trim().slice(0, STOCK_NOTE_MAX)], `what is stored is what was chosen and written: ${label}`)
    if (answer.ok && change.after >= 6) assert.equal(answer.removalKind, null, `no operation where nothing went down: ${label}`)
    seen.set(String(codeOf(answer)), (seen.get(String(codeOf(answer))) ?? 0) + 1); compared += 1
  }
}
assert.deepEqual([...seen.keys()].sort(), ['null', 'stock_kind_required', 'stock_note_required'], 'control: every answer came up')

// The short confirms: a merge that removes stock offers no count; damaged stock that goes is always Broken.
for (const kind of kinds) for (const note of notes) {
  const value: StockKindNoteValue = { kind, note }
  const merge = stockKindNoteWire(value, 'kind-note', LOSS_STOCK_KINDS), all = stockKindNoteWire(value, 'kind-note'), damaged = stockKindNoteWire(value, 'note')
  const ask = (wire: { reason?: string; removal_kind?: string }, over: object): Answer => checkStockCorrection(admin, { before: 6, after: 0, removal_kind: wire.removal_kind, reason: wire.reason, ...over })
  assert.equal(stockKindNoteRefusal(value, 'kind-note', LOSS_STOCK_KINDS), codeOf(ask(merge, { offers: LOSS_KINDS })), `merge ${JSON.stringify(value)}`)
  assert.equal(stockKindNoteRefusal(value, 'kind-note'), codeOf(ask(all, {})), `Set No Stock ${JSON.stringify(value)}`)
  assert.equal(stockKindNoteRefusal(value, 'note'), codeOf(ask(damaged, { fixedKind: 'broken' })), `damaged stock that goes ${JSON.stringify(value)}`)
  compared += 3
}
console.log(`PASS the page asks for Operation and Note exactly where the server does (${compared} cases)`)
