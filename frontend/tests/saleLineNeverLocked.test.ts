// A refused change to a sale's items must not lock the sale window for good (27 Dec 2026, review of release 44): the server answered "not enough stock" before it
// wrote anything, the page kept the request as if its outcome were unknown, and Retry got the same answer for ever, with payment, print and return behind the lock.
// The rule: an answer given before any write releases the request; only a missing or unclear answer keeps it, and then there is always a way out.
// The real page handler, the real window executor and the real saved request run together here; only the server's answer is played.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import ts from 'typescript'
import { directMutationRefusedBeforeWrite } from '../src/utils/directMutationRefusal.ts'
import {
  SALE_LINE_IN_FLIGHT_BOUND_MS, directMutationOutcomeIsUnknown, directMutationStorageKey, discardUnreadableSaleLineRecord, loadPendingDirectMutation,
  replaceReviewedSaleLineHeader, runSaleLineMutation, savedSaleLineChange,
} from '../src/utils/directMutationRequest.ts'

class MemoryStorage {
  private rows = new Map<string, string>()
  get length() { return this.rows.size }
  key(index: number) { return [...this.rows.keys()][index] ?? null }
  getItem(key: string) { return this.rows.get(key) ?? null }
  setItem(key: string, value: string) { this.rows.set(key, value) }
  removeItem(key: string) { this.rows.delete(key) }
}
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks: { request: async (_name: string, _options: unknown, action: () => unknown) => action() } } })

const sales = fs.readFileSync(new URL('../src/components/sales/Sales.tsx', import.meta.url), 'utf8')
const modal = fs.readFileSync(new URL('../src/components/sales/SaleDetailModal.tsx', import.meta.url), 'utf8')
function actual(source: string, name: string, env: Record<string, unknown>) {
  const parsed = ts.createSourceFile('actual.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let found: ts.Node | undefined
  const visit = (node: ts.Node) => { if ((ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node)) && node.name?.getText(parsed) === name) found = node; ts.forEachChild(node, visit) }
  visit(parsed)
  assert.ok(found, name)
  const text = ts.isFunctionDeclaration(found) ? `(${found.getText(parsed).replace(/^export\s+/, '')})` : (found as ts.VariableDeclaration).initializer!.getText(parsed)
  return new Function('env', 'with(env) { ' + ts.transpileModule('const actual = ' + text, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText + '; return actual }')(env)
}

const provesNoCommit = actual(sales, 'saleLineRefusalProvesNoCommit', { directMutationRefusedBeforeWrite })
const actor = 'origin|server|912', entity = '41', start = Date.parse('2026-12-27T03:00:00Z')
const addBody = (id: string) => ({ client_request_id: id, money_precision_version: 1, expected_updated_at: '2026-12-27T02:00:00Z', expected_exchange_rate: 4000,
  items: [{ product_id: 10, quantity: 3, client_line_key: 'k', pricing_quote: { total_usd: 1 } }], expected_header_quote: { total_usd: 1 }, notes: '' })
const amendBody = (id: string) => ({ client_request_id: id, money_precision_version: 1, expected_updated_at: '2026-12-27T02:00:00Z', expected_exchange_rate: 4000,
  kind: 'line_updated', sale_item_id: 7, quantity: 3, expected_header_quote: { total_usd: 1 } })
type Receipt = { committed: boolean; response?: Record<string, unknown> }

/** One open sale window: `answer` is what the server says to the change, `receipt` what it says when asked whether the change was saved. */
function windowFor(options: { answer?: () => unknown; receipt?: () => Receipt | Promise<Receipt>; storage?: MemoryStorage; mayAdd?: boolean; mayAmend?: boolean } = {}) {
  const storage = options.storage || new MemoryStorage()
  const state = { clock: start, pending: null as unknown, note: '', sends: [] as unknown[], receiptReads: 0, notices: [] as string[], asked: 0, reloads: 0, events: 0, headerReview: null as unknown, unreadable: null as unknown }
  const answer = async (body: unknown) => { state.sends.push(body); const said = await (options.answer || (() => ({ ok: true })))(); return said }
  const handlerEnv = {
    statusSecurityRef: { current: 's' }, aliveRef: { current: true }, canAmendSales: true, canAddSaleItems: true, notify: () => {},
    translateOr: (_key: string, english: string) => english, t: (key: string) => key, withLoaderTimeout: async (run: () => unknown) => run(),
    getSalesApi: () => ({ addSaleItems: (_id: unknown, items: unknown, _notes: unknown, review: object) => answer({ items, ...review }), amendSale: (_id: unknown, body: unknown) => answer(body) }),
    saleLineRefusalProvesNoCommit: provesNoCommit, directMutationOutcomeIsUnknown, isWriteConflict: (error: { code?: string }) => error.code === 'write_conflict',
    reconcileDirectMutationReceipt: async () => null, resolveUnknownSaleWrite: async () => false,
    refreshCommittedLineSale: async () => {}, loadSales: async () => {}, loadSalesStats: () => {}, actionHistory: { refreshServerItems: () => {} }, emitOwnSalesSync: () => {},
    getErrorMessage: (error: { message?: unknown }) => String(error.message), saleInvalidRateMessage: () => null, SALES_ADD_ITEMS_MUTATION_TIMEOUT_MS: 1,
  }
  const env: Record<string, unknown> = {
    lineWriteOwnerRef: { current: null }, captureActorReadScope: () => ({}), isActorReadScopeCurrent: () => true,
    detailScope: 's', detailScopeRef: { current: 's' }, detailAliveRef: { current: true }, authReady: true, user: { id: 912 }, sale: { id: 41, money_precision_version: 1 }, lineMutationActor: actor,
    setLineRecoveryBusy: () => {}, setPendingLineMutation: (value: unknown) => { state.pending = value }, setLineRecoveryError: (value: string) => { state.note = value },
    runSaleLineMutation: (run: Parameters<typeof runSaleLineMutation>[0]) => runSaleLineMutation({ ...run, now: () => state.clock }),
    getSaleLineReceipt: async () => { state.receiptReads += 1; return (options.receipt || (() => ({ committed: false })))() },
    window: { localStorage: storage, dispatchEvent: () => { state.events += 1 } }, CustomEvent: class {}, onRefreshLineReview: () => { state.reloads += 1 }, moneyCapability: { assertReady: () => {} },
    notify: (text: string) => { state.notices.push(text) }, t: (key: string) => key, setLineDiscardConfirm: () => { state.asked += 1 },
    compareSaleHeaderQuote: () => 'match', headerQuote: () => ({}), setLineHeaderConflict: (value: unknown) => { state.headerReview = value }, setLineReviewConfirm: () => {}, setAmendConfirm: () => {}, setAddConfirmOpen: () => {},
    onAddItems: options.mayAdd === false ? undefined : actual(sales, 'handleAddSaleItems', handlerEnv), onAmend: options.mayAmend === false ? undefined : actual(sales, 'handleAmendSale', handlerEnv),
  }
  Object.assign(env, { lineUnreadable: null, setLineUnreadable: (value: unknown) => { state.unreadable = value }, savedSaleLineChange })
  for (const name of ['showSavedLine', 'reviewableHeader']) env[name] = actual(modal, name, env)
  const run = actual(modal, 'executeLineMutation', env) as (kind: string, body?: unknown, readOnly?: boolean, discard?: string) => Promise<any>
  return { env, storage, state, run, saved: (kind: 'sale-add-items' | 'sale-amendment' = 'sale-add-items') => loadPendingDirectMutation(kind, actor, entity, storage) }
}
const refuse = (error: Record<string, unknown>) => () => { throw Object.assign(new Error(String(error.message || error.code || error.status)), error) }

// Every answer of the two line routes, and what stands in front of them. The server half (nothing is written) is cloudflare/scripts/test-sale-line-answers-pure.cjs.
const RELEASED: Array<Record<string, unknown>> = [
  { status: 400, code: 'client_request_id_required' }, { status: 400, code: 'sale_items_required' }, { status: 400, code: 'sale_lines_limit' }, { status: 400, code: 'expected_exchange_rate_required' },
  { status: 400, code: 'branch_not_sellable' }, { status: 400, code: 'branch_mismatch' }, { status: 400, code: 'sale_header_quote_invalid' }, { status: 400, code: 'historical_sale_pricing_invalid' },
  { status: 400, code: 'sale_discount_exceeds_price' }, { status: 400, code: 'sale_discount_exceeds_subtotal' }, { status: 400, code: 'window' }, { status: 400, code: 'status' }, { status: 400, code: 'returns' },
  { status: 400, code: 'sale_use_remove' }, { status: 400, code: 'delivery_driver_required' }, { status: 400, code: 'delivery_fee_unchanged' }, { status: 400, message: 'This sale was cancelled' },
  { status: 401, code: 'invalid_session' }, { status: 403, message: 'You do not have permission to perform this action' }, { status: 403, code: 'courier_cost_permission_required' }, { status: 403, code: 'password_change_required' },
  { status: 404, message: 'Sale not found' }, { status: 404, code: 'sale_line_not_found' }, { status: 413, message: 'Request body too large' },
  { status: 409, code: 'write_conflict' }, { status: 409, code: 'exchange_rate_changed' }, { status: 409, code: 'insufficient_stock_for_item', params: { product: 'Powder', requested: 3, available: 2 } },
  { status: 409, code: 'sale_stock_changed' }, { status: 409, code: 'sale_pricing_quote_conflict' }, { status: 409, code: 'product_has_stock' }, { status: 409, code: 'product_status_unsupported' },
  { status: 409, code: 'branch_redirect_required' }, { status: 409, code: 'branch_redirect_declined' }, { status: 409, code: 'historical_line_total_review_needed' }, { status: 409, code: 'sale_last_line_remove_refused' },
  { status: 409, code: 'sale_item_pricing_invalid' }, { status: 409, code: 'product_merge_lineage_conflict' }, { status: 409, code: 'sale_amendment_allocation_shortfall' }, { status: 409, code: 'delivery_contact_missing' },
  { status: 409, code: 'historical_sale_schema_not_ready' }, { status: 409, code: 'money_overflow' }, { status: 409, message: 'That received date is not at this branch.' },
  // Kept at the till, where a review step follows. The line routes do not answer the first three, and none has such a step here: the typed lines stay in the form.
  { status: 409, code: 'receipt_number_conflict' }, { status: 409, code: 'stock_conflict' }, { status: 409, code: 'sale_created_at_too_old' },
  { status: 429, code: 'read_budget_paused', outcome: 'not_dispatched' }, { status: 503, code: 'd1_daily_limit', outcome: 'not_dispatched' }, { code: 'write_requires_live_server', reason: 'server_offline' },
]
const KEPT: Array<Record<string, unknown>> = [
  { code: 'loader_timeout' }, { code: 'request_timeout' }, { message: 'Failed to fetch' }, { status: 408 }, { status: 425 }, { status: 429 }, { status: 500, code: 'sale_add_items_failed' }, { status: 500, code: 'receipt_missing' },
  { status: 502 }, { status: 503, code: 'stock_transaction_outcome_unknown' }, { status: 503, code: 'outcome_unknown', outcome: 'unknown' }, { status: 524 },
  { status: 409, code: 'idempotency_conflict' }, { status: 409, code: 'actor_owner_changed', outcome: 'unknown' }, { code: 'write_requires_live_server', reason: 'server_unreachable' },
  // A page of a network or security layer: it may have replaced the server's own answer.
  { status: 403, code: 'edge_interference' }, { status: 404, code: 'edge_interference' }, { status: 401, code: 'cloudflare_access_required' }, { status: 400, code: 'request_failed_page' }, { status: 413, code: 'request_too_large' },
]
for (const kind of ['sale-add-items', 'sale-amendment'] as const) {
  const body = kind === 'sale-add-items' ? addBody : amendBody
  const locked: string[] = [], open: string[] = []
  for (const error of RELEASED) {
    const w = windowFor({ answer: refuse(error) })
    const result = await w.run(kind, body('first'))
    if (w.state.pending !== null || w.saved(kind)) locked.push(JSON.stringify(error))
    assert.ok(result && typeof result === 'object' && ('mutationError' in result || 'exchangeRateChanged' in result), `the refusal still reaches the form: ${JSON.stringify(error)}`)
  }
  assert.deepEqual(locked, [], `${kind}: an answer given before any write leaves the window open`)
  for (const error of KEPT) {
    const w = windowFor({ answer: refuse(error) })
    await w.run(kind, body('first')).catch(() => {})
    if (w.state.pending === null || !w.saved(kind)) open.push(JSON.stringify(error))
  }
  assert.deepEqual(open, [], `${kind}: a missing or unclear answer keeps the request`)
}
console.log(`PASS ${RELEASED.length} refusals given before any write leave the window open, ${KEPT.length} missing or unclear answers keep the request, for added items and for changes`)

{
  const w = windowFor({ answer: refuse({ status: 409, code: 'insufficient_stock_for_item', message: 'Insufficient stock', params: { product: 'Powder', available: 2 } }) })
  const result = await w.run('sale-add-items', addBody('three'))
  assert.deepEqual(result.params, { product: 'Powder', available: 2 }, 'the form can name the product and what is left')
  console.log('PASS the stock refusal keeps its figures')
}
{
  // An answered money refusal does not say by itself whether anything was saved: the receipt does, at once.
  for (const error of [{ status: 409, code: 'money_precision_invalid_rate' }, { status: 409, code: 'money_precision_basket_review_needed' }, { status: 503, code: 'money_precision_schema_not_ready' }]) {
    const open = windowFor({ answer: refuse(error) })
    await open.run('sale-amendment', amendBody('money'))
    assert.equal(open.state.pending, null, `${error.code}: not saved, so the window is open`)
    assert.equal(open.state.receiptReads, 1)
    const saved = windowFor({ answer: refuse(error), receipt: () => ({ committed: true, response: { updated_at: 'later' } }) })
    assert.equal((await saved.run('sale-amendment', amendBody('money'))).committed, true, `${error.code}: the receipt says saved, so it is saved`)
    const blind = windowFor({ answer: refuse(error), receipt: () => { throw new TypeError('Failed to fetch') } })
    const kept = await blind.run('sale-amendment', amendBody('money'))
    assert.ok(blind.saved('sale-amendment') && kept.mutationError, `${error.code}: no receipt, so it stays`)
  }
  console.log('PASS a money refusal is settled by the receipt')
}
{
  // The reviewer's case, on a request that timed out first: Retry is refused, and once the first send can no longer arrive the window opens.
  let reply: () => unknown = refuse({ code: 'loader_timeout' })
  const w = windowFor({ answer: () => reply() })
  await w.run('sale-add-items', addBody('slow')).catch(() => {})
  assert.ok(w.saved())
  reply = refuse({ status: 409, code: 'insufficient_stock_for_item' })
  w.state.clock += 60_000
  await w.run('sale-add-items')
  assert.ok(w.saved(), 'the first send may still arrive')
  w.state.clock += SALE_LINE_IN_FLIGHT_BOUND_MS
  await w.run('sale-add-items')
  assert.equal(w.saved(), null)
  assert.equal(w.state.pending, null)
  console.log('PASS a refused Retry opens the window after the ten minutes in which the first send could still arrive')
}
{
  // The ten minutes count from the last send that got no answer. Every Retry used to start them anew, so whoever pressed it now and then stayed locked for ever.
  const lost = async (id: string) => {
    let reply: () => unknown = refuse({ code: 'loader_timeout' })
    const w = windowFor({ answer: () => reply() })
    w.env.t = (key: string) => key === 'sale_line_wait' ? 'wait {n}' : key
    await w.run('sale-add-items', addBody(id)).catch(() => {})
    return { w, at: (minute: number) => { w.state.clock = start + minute * 60_000 }, answers: (next: () => unknown) => { reply = next } }
  }
  const refused = refuse({ status: 409, code: 'insufficient_stock_for_item' })
  const often = await lost('often')
  often.answers(refused)
  for (const [minute, left] of [[3, 7], [6, 4], [9, 1]]) {
    often.at(minute)
    await often.w.run('sale-add-items')
    assert.ok(often.w.saved(), 'the first send may still arrive')
    assert.equal(often.w.state.note, `wait ${left}`, `after ${minute} minutes the window says how long it still takes`)
  }
  often.at(10)
  await often.w.run('sale-add-items', undefined, false, 'settled')
  assert.equal(often.w.saved(), null, 'ten minutes after the send without an answer, although a Retry was answered one minute ago')

  // A Retry stopped on this device sent nothing.
  const unsent = await lost('unsent')
  unsent.at(9)
  unsent.w.env.moneyCapability = { assertReady: () => { throw new Error('money_precision_unavailable') } }
  await assert.rejects(unsent.w.run('sale-add-items'), /money_precision_unavailable/)
  assert.deepEqual([unsent.w.state.sends.length, !!unsent.w.saved(), unsent.w.state.note], [1, true, 'wait 1'])
  unsent.at(10)
  await unsent.w.run('sale-add-items', undefined, false, 'settled')
  assert.equal(unsent.w.saved(), null)

  // Control: a Retry without a clear answer may itself still arrive, so the time does start anew.
  for (const error of [{ code: 'loader_timeout' }, { status: 502 }]) {
    const silent = await lost('silent')
    silent.at(9)
    silent.answers(refuse(error))
    await silent.w.run('sale-add-items').catch(() => {})
    for (const [minute, kept] of [[11, true], [18, true], [19, false]] as const) {
      silent.at(minute)
      await silent.w.run('sale-add-items', undefined, false, 'settled')
      assert.equal(!!silent.w.saved(), kept, `${JSON.stringify(error)}, minute ${minute}`)
    }
  }
  // Another tab sent the same request while this one waited for its refusal: that send counts.
  const tabs = await lost('tabs')
  const other = windowFor({ storage: tabs.w.storage, answer: refuse({ code: 'loader_timeout' }) })
  tabs.at(5)
  other.state.clock = start + 5 * 60_000 + 1_000
  tabs.answers(() => other.run('sale-add-items').catch(() => {}).then(refused))
  await tabs.w.run('sale-add-items')
  assert.equal(other.state.sends.length, 1, 'control: the other tab did send')
  tabs.at(11)
  await tabs.w.run('sale-add-items', undefined, false, 'settled')
  assert.ok(tabs.w.saved(), 'the send of the other tab got no answer')
  console.log('PASS the ten minutes count from the last send without an answer, whatever was pressed since')
}
{
  // The right is gone, or the edit window closed: the request can never be sent again.
  for (const [kind, body, rights] of [['sale-amendment', amendBody, { mayAmend: false }], ['sale-add-items', addBody, { mayAdd: false }]] as const) {
    const first = windowFor({ answer: refuse({ code: 'loader_timeout' }) })
    await first.run(kind, body('left-over')).catch(() => {})
    const later = windowFor({ storage: first.storage, ...rights })
    later.state.clock = start + 60_000
    await later.run(kind, undefined, true)
    assert.ok(later.saved(kind), 'one minute later it could still arrive')
    await later.run(kind)
    assert.equal(later.state.sends.length, 0, 'and it is never sent')
    later.state.clock = start + SALE_LINE_IN_FLIGHT_BOUND_MS
    await later.run(kind, undefined, true)
    assert.equal(later.saved(kind), null, 'pressing Retry without the right did not start the ten minutes anew')
    assert.equal(later.state.pending, null)
    assert.deepEqual(later.state.notices, ['sale_line_not_saved'], 'the person is told that it was not saved')

    const second = windowFor({ answer: refuse({ code: 'loader_timeout' }) })
    await second.run(kind, body('arrived')).catch(() => {})
    const arrived = windowFor({ storage: second.storage, ...rights, receipt: () => ({ committed: true, response: { updated_at: 'later' } }) })
    arrived.state.clock = start + SALE_LINE_IN_FLIGHT_BOUND_MS
    assert.equal((await arrived.run(kind, undefined, true)).committed, true, 'a change that did arrive is reported as saved')
    assert.deepEqual(arrived.state.notices, [])

    const third = windowFor({ answer: refuse({ code: 'loader_timeout' }) })
    await third.run(kind, body('dark')).catch(() => {})
    const dark = windowFor({ storage: third.storage, ...rights, receipt: () => { throw new TypeError('Failed to fetch') } })
    dark.state.clock = start + 5 * SALE_LINE_IN_FLIGHT_BOUND_MS
    await dark.run(kind, undefined, true).catch(() => {})
    assert.ok(dark.saved(kind), 'without a receipt nothing is released')
  }
  console.log('PASS a change that can no longer be sent is released only when its receipt says "not saved" and ten minutes have passed')
}
{
  // Discard, the way out for a server that keeps failing.
  const w = windowFor({ answer: refuse({ status: 500, code: 'sale_add_items_failed' }) })
  await w.run('sale-add-items', addBody('broken'))
  w.state.clock += 4 * 60_000
  await w.run('sale-add-items', undefined, false, 'settled')
  assert.ok(w.saved(), 'too early: it can still arrive')
  assert.match(w.state.note, /^sale_line_wait/, 'and the window says so')
  assert.equal(w.state.sends.length, 1, 'Discard never sends')
  w.state.clock += 6 * 60_000
  await w.run('sale-add-items', undefined, false, 'settled')
  assert.equal(w.saved(), null)
  assert.equal(w.state.pending, null)
  assert.equal(w.state.sends.length, 1)
  assert.deepEqual(w.state.notices, ['sale_line_not_saved'])

  const saved = windowFor({ answer: refuse({ status: 500 }), receipt: () => ({ committed: true, response: { updated_at: 'later' } }) })
  await saved.run('sale-add-items', addBody('it-was-saved'))
  assert.equal((await saved.run('sale-add-items', undefined, false, 'settled')).committed, true, 'Discard on a saved change says that it is saved')

  // The number was used by another change: neither Retry nor the receipt can ever say more, so the person decides, after being warned.
  const used = windowFor({ answer: refuse({ status: 409, code: 'idempotency_conflict' }), receipt: refuse({ status: 409, code: 'idempotency_conflict' }) as never })
  await used.run('sale-add-items', addBody('used'))
  // At once: no send under a used number can be saved any more, so there is nothing to wait for.
  await used.run('sale-add-items', undefined, false, 'settled').catch(() => {})
  assert.ok(used.saved())
  assert.equal(used.state.asked, 1, 'the question is asked first')
  await used.run('sale-add-items').catch(() => {})
  assert.equal(used.state.asked, 2, 'Retry cannot do more under a used number either, so it asks the same')
  assert.equal(used.state.sends.length, 1)
  await used.run('sale-add-items', undefined, false, 'any')
  assert.equal(used.saved(), null)
  const early = windowFor({ answer: refuse({ code: 'loader_timeout' }), receipt: refuse({ status: 500 }) as never })
  await early.run('sale-add-items', addBody('early')).catch(() => {})
  await early.run('sale-add-items', undefined, false, 'any').catch(() => {})
  assert.ok(early.saved(), 'also then not before the ten minutes have passed')
  const offline = windowFor({ answer: refuse({ code: 'loader_timeout' }), receipt: () => { throw new TypeError('Failed to fetch') } })
  await offline.run('sale-add-items', addBody('offline')).catch(() => {})
  offline.state.clock += SALE_LINE_IN_FLIGHT_BOUND_MS
  await offline.run('sale-add-items', undefined, false, 'any').catch(() => {})
  assert.ok(offline.saved(), 'no connection is not an answer')
  console.log('PASS Discard: never sends, never before ten minutes, says "saved" when it was, asks when the server cannot say')
}
{
  // "Review the updated total": refused before any write, kept only for the person to look at the new total.
  const quote = { total_usd: 21, subtotal_usd: 21 }
  const w = windowFor({ answer: refuse({ status: 409, code: 'sale_header_quote_conflict', header_quote: quote, proven_uncommitted: true }) })
  await w.run('sale-amendment', amendBody('old-total'))
  assert.ok(w.saved('sale-amendment') && w.state.headerReview, 'kept for the review')
  const beforeReview = new MemoryStorage()
  for (let index = 0; index < w.storage.length; index += 1) beforeReview.setItem(w.storage.key(index)!, w.storage.getItem(w.storage.key(index)!)!)
  await w.run('sale-amendment', undefined, false, 'settled')
  assert.equal(w.saved('sale-amendment'), null, 'who does not want the new total need not wait ten minutes')
  const reviewed = windowFor({ storage: beforeReview, answer: refuse({ status: 409, code: 'insufficient_stock_for_item' }) })
  replaceReviewedSaleLineHeader('sale-amendment', actor, entity, amendBody('old-total'), { ...amendBody('new-total'), expected_header_quote: quote as never }, beforeReview)
  await reviewed.run('sale-amendment', { ...amendBody('new-total'), expected_header_quote: quote })
  assert.equal(reviewed.saved('sale-amendment'), null, 'the reviewed request was never sent before, so its refusal opens the window at once')
  const unshown = windowFor({ answer: refuse({ status: 409, code: 'sale_header_quote_conflict', header_quote: quote, proven_uncommitted: true }) })
  unshown.env.compareSaleHeaderQuote = () => 'missing'
  await unshown.run('sale-amendment', amendBody('no-review'))
  assert.equal(unshown.state.pending, null, 'a total that cannot be reviewed here does not lock the window either')
  console.log('PASS the review of a new total can be declined at once, and a refused reviewed request opens the window')
}
{
  // A check on this device that fails before anything is sent.
  const w = windowFor({})
  w.env.sale = { id: 41, money_precision_version: 0 }
  w.env.moneyCapability = { assertReady: () => {}, assertFreshReady: async () => { throw new Error('money_precision_unavailable') } }
  await assert.rejects(w.run('sale-add-items', addBody('unsent')), /money_precision_unavailable/)
  assert.equal(w.state.sends.length, 0)
  assert.equal(w.saved(), null)
  assert.equal(w.state.pending, null, 'nothing was sent, so nothing waits for an answer')
  console.log('PASS a request that never left the device does not lock the window')
}
{
  // A saved record that cannot be read: it is never sent, it does not hide a readable one, and it can be dropped.
  const storage = new MemoryStorage()
  assert.deepEqual(savedSaleLineChange(actor, entity, storage), { pending: null, unreadable: null })
  const broken = directMutationStorageKey('sale-add-items', actor, entity)
  storage.setItem(broken, '{"version":2,"kind"')
  assert.deepEqual(savedSaleLineChange(actor, entity, storage), { pending: null, unreadable: 'sale-add-items' })
  storage.setItem(directMutationStorageKey('sale-amendment', actor, entity), JSON.stringify({ version: 2, kind: 'sale-amendment', actorId: actor, entityId: entity, createdAt: start, reconcileAfter: start + 1e9, history: null, body: amendBody('readable') }))
  const both = savedSaleLineChange(actor, entity, storage)
  assert.equal(both.pending?.body.client_request_id, 'readable', 'the readable change still waits for its answer')
  assert.equal(both.unreadable, 'sale-add-items')
  await discardUnreadableSaleLineRecord('sale-add-items', actor, entity, () => true, storage)
  assert.equal(storage.getItem(broken), null)
  await assert.rejects(discardUnreadableSaleLineRecord('sale-amendment', actor, entity, () => true, storage), 'a readable change is never dropped this way')
  assert.equal(savedSaleLineChange(actor, entity, storage).pending?.kind, 'sale-amendment')
  assert.deepEqual(savedSaleLineChange(actor, entity, null), { pending: null, unreadable: null }, 'a browser without storage holds nothing')
  console.log('PASS an unreadable saved record is named, can be dropped, and never hides or takes a readable one')
}
{
  // Two windows of one person on one sale. One discards while the other sends the same request again: that send may still arrive, so nothing is released.
  const first = windowFor({ answer: refuse({ code: 'loader_timeout' }) })
  await first.run('sale-add-items', addBody('shared')).catch(() => {})
  let sendAgain: (() => Promise<unknown>) | null = null
  const second = windowFor({ storage: first.storage, receipt: async () => { await sendAgain?.(); return { committed: false } } })
  first.state.clock = second.state.clock = start + SALE_LINE_IN_FLIGHT_BOUND_MS + 5_000
  sendAgain = async () => { sendAgain = null; await first.run('sale-add-items').catch(() => {}) }
  await second.run('sale-add-items', undefined, false, 'settled')
  assert.equal(first.state.sends.length, 2, 'control: the other window did send it again meanwhile')
  assert.ok(second.saved(), 'so the request stays')
  assert.match(second.state.note, /^sale_line_wait/)

  // The other window settled it: this one is not left waiting for a request that is gone.
  const third = windowFor({ answer: refuse({ code: 'loader_timeout' }) })
  await third.run('sale-add-items', addBody('gone')).catch(() => {})
  third.storage.removeItem(directMutationStorageKey('sale-add-items', actor, entity))
  await third.run('sale-add-items').catch(() => {})
  assert.equal(third.state.pending, null)
  console.log('PASS two windows on one sale: a request sent again meanwhile stays, one settled elsewhere no longer locks')
}
{
  // An unreadable record does not lock, but no other change to the items starts beside it.
  const w = windowFor({})
  w.env.lineUnreadable = 'sale-amendment'
  assert.deepEqual(await w.run('sale-add-items', addBody('beside')), { mutationError: 'sale_line_unreadable' })
  assert.equal(w.state.sends.length, 0)
  assert.equal(w.saved(), null)
  // A saved answer the server can no longer build (500): the same question, never an endless wait.
  const broken = windowFor({ answer: refuse({ code: 'loader_timeout' }), receipt: refuse({ status: 500 }) as never })
  await broken.run('sale-add-items', addBody('unbuilt')).catch(() => {})
  broken.state.clock += SALE_LINE_IN_FLIGHT_BOUND_MS
  await broken.run('sale-add-items', undefined, true).catch(() => {})
  assert.equal(broken.state.asked, 0, 'opening the window asks nothing')
  await broken.run('sale-add-items', undefined, false, 'settled')
  assert.equal(broken.state.asked, 1)
  assert.ok(broken.saved(), 'kept until the person answers')
  assert.deepEqual([broken.state.notices, broken.state.reloads], [[], 0])
  await broken.run('sale-add-items', undefined, false, 'any')
  assert.equal(broken.saved(), null)
  // It may well have been saved: the page must not say that it was not, and it shows the sale as the server has it now.
  assert.deepEqual([broken.state.notices, broken.state.reloads], [['sale_line_discarded'], 1], 'nobody knows whether it was saved')
  assert.equal(broken.state.events, 1, 'and the list is read again')
  // Asked in the same way, but the server can say by now: then it says so.
  const known = windowFor({ answer: refuse({ code: 'loader_timeout' }) })
  await known.run('sale-add-items', addBody('known')).catch(() => {})
  known.state.clock += SALE_LINE_IN_FLIGHT_BOUND_MS
  await known.run('sale-add-items', undefined, false, 'any')
  assert.deepEqual([known.saved(), known.state.notices, known.state.reloads], [null, ['sale_line_not_saved'], 0], 'a receipt that says "not saved" is told as it is')
  for (const pack of ['en', 'km']) assert.ok(JSON.parse(fs.readFileSync(new URL(`../src/lang/${pack}.json`, import.meta.url), 'utf8')).sale_line_discarded, pack)
  assert.match(sales, /onRefreshLineReview=\{\(\) => refreshCommittedLineSale\(Number\(detailSale\.id\), /, 'the open sale is read again also when no newer version is known')
  console.log('PASS an unreadable record starts no second change; a receipt that cannot be built ends in a question')
}
{
  const lock = modal.slice(modal.indexOf('const bodyLocked ='), modal.indexOf('\n', modal.indexOf('const bodyLocked =')))
  assert.match(lock, /pendingLineMutation\?\.actor === lineMutationActor \|\| lineRefreshRequired/)
  assert.doesNotMatch(lock, /lineRecoveryError|lineUnreadable/, 'a note or an unreadable record alone does not lock')
  assert.match(modal, /useInert\(bodyRef, bodyLocked\)/)
  console.log('PASS the window is locked by a pending change or a needed refresh, by nothing else')
}
