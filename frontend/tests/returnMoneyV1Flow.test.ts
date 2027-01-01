import assert from 'node:assert/strict'
import fs from 'node:fs'
import ts from 'typescript'
import { beginSingleAction, finishSingleAction } from '../src/utils/actionGuards.ts'
import { subtractDecimalSum } from '../src/utils/moneyPrecision.ts'
import { returnEditLock } from '../src/components/returns/helpers/returnEditLock.ts'
import { refundIssueCode } from '../src/components/returns/helpers/refundParts.ts'
import { saleRefundDue } from '../src/components/returns/helpers/saleRefundDue.ts'
import { releaseRefusedReturnRequest, returnRefusalCode } from '../src/components/returns/helpers/returnCashShiftRefusal.ts'

// Execute shipping callback ASTs, not reimplementations/source regex claims.
function callback(file: string, name: string, bindings: Record<string, unknown>): (...args: any[]) => Promise<void> {
  const source = fs.readFileSync(new URL(file, import.meta.url), 'utf8')
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let expression = ''
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name) expression = node.initializer!.getText(ast)
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) expression = node.getText(ast)
    ts.forEachChild(node, visit)
  }
  visit(ast); assert.ok(expression, name)
  const js = ts.transpileModule(`const handler = ${expression}`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  return new Function(...Object.keys(bindings), js + ';return handler')(...Object.values(bindings))
}
function deferred() { let resolve!: (value?: any) => void; let reject!: (error: Error) => void; const promise = new Promise<any>((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
function setup(options: { restored?: boolean; storageFailure?: boolean; timeout?: boolean } = {}) {
  let authority = 1
  const events: string[] = [], network = deferred(), success = deferred()
  const pending = { bodyJson: '{"client_request_id":"original"}' }
  const transport = {
    loadPendingReturnCreateV1: () => options.restored ? pending : null,
    authorizeReturnCreateRecovery: (_actor: unknown, actual: unknown, reviewed: boolean) => { assert.equal(actual, pending); if (!reviewed) throw Error('review required'); events.push('authorize'); return { original: pending } },
    prepareReturnCreateV1: () => { events.push('prepare'); if (options.storageFailure) throw Error('storage failure'); return pending },
    submitReturnCreateV1: (_actor: unknown, actual: unknown) => { assert.equal(actual, pending); events.push('POST'); return network.promise },
    clearPendingReturnCreateV1: () => { events.push('clear') },
  }
  const lifecycle = { current: { alive: true, generation: 0, scope: { authority: 1 } } }
  const bindings: Record<string, any> = {
    sessionStale: false, lifecycle, beginSingleAction, finishSingleAction, submitInFlightRef: { current: false },
    captureActorReadScope: () => ({ authority }), isActorReadScopeCurrent: (scope: { authority: number }) => scope.authority === authority,
    setSubmitting: (value: boolean) => events.push('busy:' + value), loadReturnsTransport: async () => transport,
    pendingV1: null, pendingLoaded: true, reviewedPendingBody: options.restored ? pending.bodyJson : null, setReviewedPendingBody: () => {}, user: { id: 7 }, isV1Sale: true, quote: { sale_id: 11 }, reviewedIntentRef: { current: 'exact' }, quoteIntent: 'exact', pendingError: '',
    replacements: [], replacementLinesV1: [], exchangeActive: false, exchangeQuote: null, payRows: [], configuredMethods: ['Cash', 'ABA'], changeCurrency: 'USD', exchangePayIssue: null,
    refundIssue: null, refundBody: { refund_payments: [{ method: 'ABA', amount_usd: 5, amount_khr: 0 }] }, refundIssueCode, setRefundRows: () => {}, showChangedRefundDue: async () => false,
    exchangePaymentBody: () => ({ details: [], change_currency: 'USD' }),
    activeItems: [{ id: 3, returnQty: 1, stock_action: 'none', branch_id: 2 }], finalReason: 'reason', itemsMissingLot: [],
    notes: '', returnType: 'refund', foundSale: { id: 11, branch_id: 2 }, setPendingV1: (value: unknown) => events.push(value ? 'pending' : 'unpending'),
    withLoaderTimeout: async (fn: () => Promise<unknown>) => { const promise = fn(); if (options.timeout) { void promise.catch(() => {}); throw Error('timeout') } return promise }, RETURN_CREATE_TIMEOUT_MS: 1,
    notify: () => events.push('notify'), T: (_key: string, fallback: string) => fallback, getLoaderErrorMessage: (e: Error) => e.message, saleSubmitRefusalText: () => null, canUseShifts: true, releaseRefusedReturnRequest, returnRefusalCode,
    window: { dispatchEvent: () => events.push('invalidate') }, CustomEvent: class {},
    onSuccess: () => { events.push('success'); return success.promise }, onClose: () => events.push('close'),
    setPendingQuoteRejected: (value: boolean) => events.push('rejected:' + value),
  }
  return { events, network, success, lifecycle, bindings, handler: () => callback('../src/components/returns/NewReturnModal.tsx', 'submitNetReturn', bindings), switchActor: () => { authority++ } }
}
{
  const h = setup(), run = h.handler()
  const first = run(), second = run()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(h.events.filter(x => x === 'POST').length, 1)
  h.network.resolve({ id: 1 }); h.success.resolve(); await Promise.all([first, second])
  assert.ok(h.events.indexOf('pending') < h.events.indexOf('POST'), 'durable prepare precedes POST')
  assert.ok(h.events.indexOf('clear') < h.events.indexOf('success'))
  assert.equal(h.events.filter(x => x === 'close').length, 1)
}
{
  // How the money is paid back is frozen with the return; parts that do not add up freeze and send nothing.
  const h = setup(); let frozen: any = null, told = ''
  h.bindings.T = (key: string) => key; h.bindings.notify = (text: string) => { told = text }
  const transport = await h.bindings.loadReturnsTransport(), prepare = transport.prepareReturnCreateV1
  transport.prepareReturnCreateV1 = (_actor: unknown, payload: unknown) => { frozen = payload; return prepare() }
  const run = h.handler()(); await new Promise(resolve => setTimeout(resolve, 0))
  h.network.resolve({ id: 1 }); h.success.resolve(); await run
  assert.deepEqual(frozen.refund_payments, [{ method: 'ABA', amount_usd: 5, amount_khr: 0 }])
  h.events.length = 0; h.bindings.refundIssue = 'total'; await h.handler()()
  assert.ok(!h.events.includes('prepare') && !h.events.includes('POST')); assert.ok(told, 'the cashier is told')
}
for (const outcome of ['success', 'error', 'unmount']) {
  const h = setup(), pending = h.handler()()
  await new Promise(resolve => setTimeout(resolve, 0))
  const before = h.events.length
  if (outcome === 'unmount') { h.lifecycle.current.alive = false; h.lifecycle.current.generation++ } else h.switchActor()
  if (outcome === 'error') h.network.reject(Error('late error')); else h.network.resolve({ id: 1 })
  await pending
  assert.deepEqual(h.events.slice(before), [], 'late old-actor/unmounted success,error,finally never publish')
}
{
  const h = setup({ restored: true }); h.bindings.activeItems = []; h.bindings.quote = null; h.bindings.finalReason = ''
  const pending = h.handler()(); await new Promise(resolve => setTimeout(resolve, 0))
  assert.ok(h.events.includes('POST')); assert.ok(!h.events.includes('prepare'), 'reopen retries original without reconstructing from form')
  h.network.resolve({ id: 1 }); h.success.resolve(); await pending
}
{
  const h = setup({ storageFailure: true }); await h.handler()()
  assert.ok(!h.events.includes('POST')); assert.ok(!h.events.includes('clear'))
}
{
  const h = setup({ timeout: true }); await h.handler()()
  assert.ok(h.events.includes('pending')); assert.ok(!h.events.includes('clear')); assert.ok(!h.events.includes('success'))
  h.network.resolve({ id: 1 })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.ok(!h.events.includes('clear'), 'late acknowledgement after UI timeout does not discard frozen retry')
}
{
  // R40 S4: the Worker refused the cash (409 shift_required_for_cash) before writing anything: the saved request is released so the tender can change;
  // a lost network (no Worker answer) keeps it behind the unknown-outcome panel.
  const h = setup(), run = h.handler()()
  await new Promise(resolve => setTimeout(resolve, 0))
  h.network.reject(Object.assign(Error('Open a shift to give cash back.'), { status: 409, code: 'shift_required_for_cash', shift_state: 'none', direction: 'out' })); await run
  assert.ok(h.events.includes('POST')); assert.ok(h.events.includes('clear'), 'a shift refusal clears the saved request')
  assert.ok(h.events.indexOf('clear') < h.events.lastIndexOf('unpending'), 'the panel goes only after the saved request is cleared')
  assert.ok(h.events.includes('notify') && !h.events.includes('success'))
}
{
  const h = setup(), run = h.handler()()
  await new Promise(resolve => setTimeout(resolve, 0))
  h.network.reject(Object.assign(Error('Failed to fetch'), { outcome: 'unknown' })); await run
  assert.ok(!h.events.includes('clear'), 'a lost network keeps the saved request'); assert.ok(!h.events.includes('unpending'))
}
{
  // P4-4b item 1: onClose() now fires synchronously once the write settles
  // (guarded by the same current()/lifecycle check as before), BEFORE
  // onSuccess -- Returns.tsx's list refetch/snapshot fetch -- is even
  // invoked, instead of after awaiting it. There is therefore no async gap
  // left between "write succeeded" and "close" for an actor switch to land
  // in; the modal has already closed for the acting user by the time
  // onSuccess starts running in the background, so a LATER actor switch
  // while onSuccess is still in flight can no longer touch it either way.
  const h = setup(); const pending = h.handler()()
  await new Promise(resolve => setTimeout(resolve, 0)); h.network.resolve({ id: 1 })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.ok(h.events.includes('close'), 'close fires once the write succeeds')
  assert.ok(h.events.indexOf('close') < h.events.indexOf('success'), 'close precedes the backgrounded onSuccess call')
  h.switchActor(); h.success.resolve(); await pending
  assert.equal(h.events.filter(x => x === 'close').length, 1, 'a later actor switch while onSuccess is still in flight does not trigger a second close')
}
{
  const h = setup(), response = deferred()
  h.bindings.quoteBusy = false; h.bindings.unsupportedMoneyVersion = false
  h.bindings.replacementsMissingLot = []; h.bindings.quoteIntentRef = { current: 'exact' }
  h.bindings.setQuoteBusy = (value: boolean) => h.events.push('quoteBusy:' + value)
  h.bindings.setQuote = () => h.events.push('quote'); h.bindings.setStep = () => h.events.push('step')
  h.bindings.setExchangeQuote = () => {}; h.bindings.setPayRows = () => {}; h.bindings.initialExchangePayRows = () => []
  h.bindings.RETURN_HISTORY_LOOKUP_TIMEOUT_MS = 1
  h.bindings.loadReturnsTransport = async () => ({ getReturnQuoteV1: () => response.promise })
  const review = callback('../src/components/returns/NewReturnModal.tsx', 'reviewReturn', h.bindings)()
  await new Promise(resolve => setTimeout(resolve, 0)); h.bindings.quoteIntentRef.current = 'edited'
  response.resolve({ sale_id: 11 }); await review
  assert.ok(!h.events.includes('quote')); assert.ok(!h.events.includes('step')); assert.ok(h.events.includes('quoteBusy:false'))
}
{
  // 6.0.958: a money-v1 sale WITH replacement lines is reviewed like any other -- one server call prices the return and its replacement
  // together -- instead of stopping at "create the replacement sale separately". Nothing in the review refuses a v1 sale for having them.
  const h = setup(), asked: unknown[] = [], plain: unknown[] = []
  const lines = [{ product_id: 9, branch_id: 2, batch_id: null, quantity: 1 }]
  const exchange = { version: 1, sale_id: 11, exchange_rate: 4000, not_paid: false, net_usd: 6 }
  h.bindings.quoteBusy = false; h.bindings.unsupportedMoneyVersion = false
  h.bindings.replacementsMissingLot = []; h.bindings.quoteIntentRef = { current: 'exact' }
  h.bindings.replacements = [{ key: 'r1' }]; h.bindings.replacementLinesV1 = lines; h.bindings.exchangeActive = true
  h.bindings.setQuoteBusy = () => {}; h.bindings.setQuote = (value: unknown) => h.events.push('quote:' + JSON.stringify(value))
  h.bindings.setStep = (value: string) => h.events.push('step:' + value)
  h.bindings.setExchangeQuote = (value: unknown) => h.events.push('exchange:' + (value ? 'set' : 'none'))
  h.bindings.setPayRows = (value: unknown[]) => h.events.push('payRows:' + value.length)
  h.bindings.initialExchangePayRows = (_exchange: unknown, methods: string[]) => [{ id: 'settlement-new', method: methods[0], usd: '6.00', khr: '' }]
  h.bindings.RETURN_HISTORY_LOOKUP_TIMEOUT_MS = 100
  h.bindings.loadReturnsTransport = async () => ({
    getReturnExchangeQuoteV1: (...args: unknown[]) => { asked.push(args); return Promise.resolve({ quote: { sale_id: 11 }, exchange }) },
    getReturnQuoteV1: (...args: unknown[]) => { plain.push(args); return Promise.resolve({ sale_id: 11 }) },
  })
  await callback('../src/components/returns/NewReturnModal.tsx', 'reviewReturn', h.bindings)()
  assert.equal(asked.length, 1, 'the exchange quote is asked for once')
  assert.deepEqual(asked[0], [11, [{ sale_item_id: 3, quantity: 1 }], lines], 'with the returned lines AND the replacement lines')
  assert.equal(plain.length, 0, 'the plain refund quote is not used for an exchange')
  assert.deepEqual(h.events.filter(x => /^(step|exchange|payRows)/.test(x)), ['exchange:set', 'payRows:1', 'step:confirm'], 'reviewed -> payment rows opened -> the confirm screen, no refusal')
  assert.ok(!h.events.includes('notify'), 'no trap: nothing tells the operator to create the replacement separately')
}
{
  // The frozen body carries the exchange: replacement lines, the reviewed replacement quote and the customer's payment, in one prepare call.
  const h = setup(); const prepared: unknown[][] = []
  const exchange = { version: 1, sale_id: 11, exchange_rate: 4000, not_paid: false, net_usd: 6 }
  const lines = [{ product_id: 9, branch_id: 2, batch_id: null, quantity: 1 }]
  const payment = { details: [{ method: 'ABA', amount_usd: 6, amount_khr: 0 }], change_currency: 'USD' }
  h.bindings.replacementLinesV1 = lines; h.bindings.exchangeActive = true; h.bindings.exchangeQuote = exchange
  h.bindings.exchangePaymentBody = () => payment
  h.bindings.loadReturnsTransport = async () => ({
    loadPendingReturnCreateV1: () => null, authorizeReturnCreateRecovery: () => undefined,
    prepareReturnCreateV1: (...args: unknown[]) => { prepared.push(args); h.events.push('prepare'); return { bodyJson: '{"client_request_id":"x"}' } },
    submitReturnCreateV1: () => { h.events.push('POST'); return Promise.resolve({ id: 1 }) },
    clearPendingReturnCreateV1: () => { h.events.push('clear') },
  })
  const run = callback('../src/components/returns/NewReturnModal.tsx', 'submitNetReturn', h.bindings)()
  await new Promise(resolve => setTimeout(resolve, 0)); h.success.resolve(); await run
  assert.equal(prepared.length, 1)
  assert.deepEqual(prepared[0][3], { quote: exchange, payment, lines }, 'prepareReturnCreateV1 freezes the replacement quote, the payment and the lines with the return')
  assert.ok(h.events.includes('POST') && h.events.includes('clear'))
}
{
  // A tender that does not cover the amount due is the operator's to fix on this screen: nothing is frozen, nothing is sent.
  const h = setup(); const notices: string[] = []
  h.bindings.replacementLinesV1 = [{ product_id: 9, branch_id: 2, batch_id: null, quantity: 1 }]; h.bindings.exchangeActive = true
  h.bindings.exchangeQuote = { version: 1, sale_id: 11, exchange_rate: 4000, not_paid: false, net_usd: 6 }; h.bindings.exchangePayIssue = 'short'
  h.bindings.notify = (message: string) => notices.push(message)
  h.bindings.T = (key: string, fallback: string) => key === 'return_exchange_payment_short' ? 'SHORT' : fallback
  await callback('../src/components/returns/NewReturnModal.tsx', 'submitNetReturn', h.bindings)()
  assert.ok(!h.events.includes('prepare') && !h.events.includes('POST'), 'nothing frozen, nothing sent')
  assert.deepEqual(notices, ['SHORT'], 'the operator is told the payment is short, in the language pack words')
}
for (const [name, read, shown] of [
  ['the sale was paid meanwhile', async () => ({ id: 11, sale_status: 'completed', total_usd: 25, amount_paid_usd: 25, exchange_rate: 4100 }), true],
  ['the sale owes what it owed', async () => ({ id: 11, sale_status: 'awaiting_payment', total_usd: 25, amount_paid_usd: 20, exchange_rate: 4100 }), false],
  ['the sale cannot be read', async () => { throw Error('offline') }, false],
] as const) {
  // The Worker refuses the amount this page worked out: the sale is read again and the new amount is asked, with everything else left as it was.
  const h = setup(), did: unknown[] = []
  Object.assign(h.bindings, { refundDue: { dueUsd: 7.5, rate: 4100 }, totalRefund: 12.5, saleRefundDue, RETURN_SALE_SEARCH_TIMEOUT_MS: 1,
    loadSaleById: (id: number, fresh?: boolean) => { assert.deepEqual([id, fresh], [11, true], 'asked of the Worker, not of the answer read a moment ago'); return read() },
    setFoundSale: (sale: { amount_paid_usd: number }) => did.push(['sale', sale.amount_paid_usd]), setRefundRows: (rows: unknown) => did.push(['rows', rows]), setRefundDueChanged: (value: boolean) => did.push(['changed', value]) })
  h.bindings.showChangedRefundDue = callback('../src/components/returns/NewReturnModal.tsx', 'showChangedRefundDue', h.bindings)
  const run = h.handler()(); await new Promise(resolve => setTimeout(resolve, 0))
  h.network.reject(Object.assign(Error('refused'), { code: 'return_refund_parts_total' })); await run
  assert.deepEqual(did, shown ? [['sale', 25], ['rows', null], ['changed', true]] : [], name)
  assert.ok(h.events.includes('unpending'), 'the saved request is released')
  assert.equal(h.events.includes('notify'), !shown, `${name}: the sentence stands in the window or is told`)
  assert.ok(!h.events.includes('close') && h.events.at(-1) === 'busy:false')
}
for (const offline of [false, true]) {
  // Paid after the review: the Worker says the quote is stale, and the review starts again from the sale as it is now.
  const did: unknown[] = [], note = (name: string) => (value: unknown) => did.push([name, value]), pendingV1 = { bodyJson: 'body' }
  await callback('../src/components/returns/NewReturnModal.tsx', 'reviewReturnAgain', {
    pendingV1, submitting: false, reviewedPendingBody: 'body', user: { id: 7 }, foundSale: { id: 11 }, lifecycle: { current: { alive: true, generation: 1 } }, reviewedIntentRef: { current: {} },
    captureActorReadScope: () => ({}), isActorReadScopeCurrent: () => true, getLoaderErrorMessage: String,
    loadReturnsTransport: async () => ({ authorizeReturnCreateRecovery: () => ({}), clearPendingReturnCreateV1: async () => { did.push(['released']) } }),
    loadSaleById: async (id: number, fresh: boolean) => { if (offline) throw Error('offline'); return { id, fresh } },
    setSubmitting: note('busy'), setFoundSale: note('sale'), setPendingV1: note('pending'), setPendingQuoteRejected: note('rejected'), setQuote: note('quote'), setStep: note('step'), notify: note('notify'),
  })()
  assert.deepEqual(did, [['busy', true], ['released'], ...(offline ? [] : [['sale', { id: 11, fresh: true }]]), ['pending', null], ['rejected', false], ['quote', null], ['step', 'items'], ['busy', false]])
}
{
  // A v1 return, and (6.0.990) a v0 return on a v1 sale, which the Worker's edit route refuses as well.
  for (const ret of [{ money_precision_version: 1 }, { money_precision_version: 0, sale_money_precision_version: 1 }]) {
    const guard = callback('../src/components/returns/EditReturnModal.tsx', 'handleSubmit', { ret, returnEditLock })
    await guard() // Any fallthrough references missing bindings and fails the test.
  }
}
for (const bindings of [{ pendingLoaded: false, pendingError: '' }, { pendingLoaded: true, pendingError: 'unreadable' }]) {
  await callback('../src/components/returns/NewReturnModal.tsx', 'handleSubmit', bindings)()
  await callback('../src/components/returns/NewReturnModal.tsx', 'reviewReturn', bindings)()
  // Applies before choosing legacy/v1: unreadable existing work never admits a new write.
}
const exactQuantity = callback('../src/components/returns/NewReturnModal.tsx', 'exactReturnQuantity', { subtractDecimalSum })
assert.equal(await exactQuantity(.3, [.1]), .2, 'Select All preserves the exact remaining fractional quantity')
assert.throws(() => exactQuantity(.3, [-1e-20]), /return_v1_review_required/, 'unrepresentable quantity is not silently lost')
{
  const h = setup({ restored: true }); h.bindings.reviewedPendingBody = null
  await h.handler()()
  assert.ok(!h.events.includes('POST'), 'saved original must be explicitly reviewed before recovery')
}
{
  const h = setup({ restored: true, timeout: true }); await h.handler()()
  assert.ok(h.events.includes('authorize')); assert.ok(h.events.includes('POST')); assert.ok(!h.events.includes('clear'))
  h.switchActor(); h.network.resolve({ id: 1 }); await new Promise(resolve => setTimeout(resolve, 0))
  assert.ok(!h.events.includes('success')); assert.ok(!h.events.includes('clear'))
}
console.log('PASS actual return modal callbacks: one-flight, freeze-before-send, timeout/reopen, stale quote, actor changes at awaits, no late publications, v1 edit refuses legacy submit')
