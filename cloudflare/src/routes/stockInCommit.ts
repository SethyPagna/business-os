import { Hono } from 'hono'
import { acquisitionCostResponses } from '../lib/acquisitionCostAccess'
import { requireAuth, type SessionUser } from '../lib/auth'
import { hasPermission, isActionBlocked } from '../lib/permissions'
import { getPlanLimits } from '../lib/planTier'
import { oneBump } from '../lib/cache'
import { broadcast } from '../durable-objects/broadcastHub'
import type { Env } from '../index'
import { runAdjustAction, runTaggedLotActionBody, type InventoryContext } from './inventory'
import { runReceiveBatchAction, type ReceiveBody } from './batches'
import { paidItemsTotal, supplierTotalMatches } from '../lib/stockSessionMath'

// P4-B: the fast stock-in modal used to commit its pending lines one at a
// time -- N lines meant N sequential POST /api/inventory/adjust or POST
// /api/batches round trips, each one its own Worker invocation across
// whatever region D1 answered from. That per-request latency, not D1 write
// time, was the dominant cost of a multi-line session (FastStockInModal.tsx
// ~line 646's `for (const line of pending) { await ... }`).
//
// This route collapses the HTTP side of that to ONE request for the whole
// session. It does NOT re-implement stock-write validation: every line runs
// through the exact same kernel the single-line endpoints call --
// routes/inventory.ts's runAdjustAction (exported, unchanged body, only
// pulled out from behind `app.post('/adjust', ...)`) or routes/batches.ts's
// runReceiveBatchAction (same extraction). Same Hono Context object is
// reused across every line in the loop below, so c.env/c.executionCtx and
// the resolved user are identical to what a real per-line request would see;
// only c.req.json() parsing is skipped because the line body arrives
// pre-parsed in this route's own request.
//
// What is NOT batched, on purpose: each kernel call still does its own
// sequential reads (resolve target product/variant, existing lot lookup)
// interleaved with its own writes (mostly one env.DB.batch() per line inside
// the kernel already -- see lib/productBatches.ts's receiveBatchStock and
// planRemoveStockFromBatch). Combining N lines' reads
// and writes into fewer than N round trips to D1 itself would require the
// kernels to return statement lists instead of executing directly, which
// they do not; that is a larger change than this lane's scope covers (see
// the lane brief's own "read-then-write per line, document it" allowance).
// The win here is entirely the collapsed HTTP hop count: 1 request instead
// of N, same D1 traffic per line as before.
//
// D1 CEILING. That per-line traffic is 16-24 D1 calls (lib/planTier.ts's
// stockInLinesPerRequest has the measured table), and one invocation may
// issue only 50 queries on the Free plan and 1000 on Paid. An uncapped
// session therefore failed at two or three lines on Free and at about forty
// on Paid -- and a line that ran out of queries half way could have written
// stock and still report an error, which a manual retry then applied twice
// wherever migration 0192's per-line receipts are not in place. So one
// request attempts at most stockInLinesPerRequest lines; the rest are
// answered 'deferred' without being touched, and the client re-sends only
// those (frontend/src/api/inventoryWriteTransport.ts commitFastStockIn).
//
// Quota: each reused kernel writes its own audit() row and asks for its own
// version raise, and the KV write is counted where it is made (lib/cache.ts):
// once per line, or once per namespace for lines that run together (oneBump).
// This route does not call consumeQuota itself -- that would count a write twice.
const app = new Hono<{ Bindings: Env; Variables: { user: SessionUser } }>()
app.use('*', requireAuth)
app.use('*', acquisitionCostResponses)

export type StockInCommitLine =
  | { key?: string; wire: 'adjust'; body: Record<string, unknown> }
  | { key?: string; wire: 'receive'; body: ReceiveBody }
  // Held (damaged) pieces thrown away or put back on sale, sent before the Set that counts the good ones: POST /tagged-lots/dispose|restore.
  | { key?: string; wire: 'tagged'; body: Record<string, unknown> }

// A line this request did not attempt. Stable, so a client can tell "never
// touched, send it again" from a real refusal; the English sentence is what a
// client that predates the code shows, and it tells the operator what to do.
const STOCK_IN_DEFERRED_CODE = 'deferred'
const STOCK_IN_DEFERRED_ERROR = 'Not saved yet: this request reached its line limit. Complete again to save this line.'

export interface StockInCommitLineResult {
  ok: boolean
  key?: string
  error?: string
  [field: string]: unknown
}

// Same predicate POST /api/batches' own `app.use('*', ...)` write gate uses
// for a non-GET/HEAD request (routes/batches.ts) -- reproduced here (not
// re-derived) because that gate lives on the batches Hono app's own
// middleware chain, which this route bypasses by calling runReceiveBatchAction
// directly instead of routing an HTTP request through it.
function canReceiveBatchStock(user: SessionUser | undefined): boolean {
  return hasPermission(user, 'inventory') && !isActionBlocked(user, 'inventory', 'adjust')
}

// A line addressed to a disabled branch carries the branches the client may confirm (X-Branch-Redirect on the
// re-send reaches every line's kernel through the same request).
function lineRedirect(json: Record<string, unknown>): { redirect?: unknown } {
  return json.redirect ? { redirect: json.redirect } : {}
}

async function runLine(c: InventoryContext, line: StockInCommitLine): Promise<StockInCommitLineResult> {
  try {
    if (line.wire === 'receive') {
      const user = c.get('user')
      if (!canReceiveBatchStock(user)) {
        return { ok: false, key: line.key, error: 'You do not have permission to perform this action' }
      }
      const res = await runReceiveBatchAction(c, line.body)
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>
      if (res.status >= 200 && res.status < 300) return { ok: true, key: line.key, ...json }
      // Migration 0192: the guard's code has to survive the per-line
      // envelope, or FastStockInModal cannot tell a replay refusal (remove
      // this line) from an ordinary validation failure (fix and retry).
      return { ok: false, key: line.key, error: String(json.error || 'Failed to receive stock'), code: json.code ?? null, ...lineRedirect(json) }
    }
    if (line.wire === 'tagged') {
      const action = line.body.action
      if (action !== 'dispose' && action !== 'restore') return { ok: false, key: line.key, error: 'Unknown held stock action' }
      const { action: _, ...body } = line.body
      const res = await runTaggedLotActionBody(c, action, body, true)
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>
      if (res.status >= 200 && res.status < 300) return { ok: true, key: line.key, ...json }
      return { ok: false, key: line.key, error: String(json.error || 'Failed to change held stock'), code: json.code ?? null, ...lineRedirect(json) }
    }
    const res = await runAdjustAction(c, line.body, String(line.key ?? '').includes('#held'))
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (res.status >= 200 && res.status < 300) return { ok: true, key: line.key, ...json }
    return { ok: false, key: line.key, error: String(json.error || 'Failed to adjust stock'), code: json.code ?? null, ...lineRedirect(json) }
  } catch (error) {
    return { ok: false, key: line.key, error: error instanceof Error ? error.message : 'Failed' }
  }
}

// UI-STOCK 11.3: a stock session that went through the Payment step sends
// what was paid to the supplier. Before any line runs, the receipt lines'
// paid money (quantity x unit cost, free units excluded) must match it within
// half a cent, and every receipt line must carry the session's payment status;
// otherwise nothing is written. The first request of a session carries every
// line (the cap only defers the tail), so it checks the whole session; a
// re-send of a deferred tail omits the block. No block = the old contract.
export type StockInCommitSession = { supplierTotalUsd: number; paymentStatus: 'paid' | 'credit'; creditDueDate?: string | null }

function receiptLineFacts(line: StockInCommitLine): { qty: number; unitCost: number; paymentStatus: unknown } | null {
  const body = (line?.body ?? {}) as Record<string, unknown>
  if (line?.wire === 'receive') return { qty: Number(body.quantity) || 0, unitCost: Number(body.unit_cost_usd) || 0, paymentStatus: body.payment_status ?? null }
  // Units added by count (attribution 'correction') are no receipt: nothing is paid for them.
  if (line?.wire === 'adjust' && body.type === 'add' && body.attribution !== 'correction') return { qty: Number(body.quantity) || 0, unitCost: Number(body.unitCostUsd) || 0, paymentStatus: body.paymentStatus ?? null }
  return null
}

/** Null when the session may run; otherwise the 400 body that stops it before any line. */
export function stockInCommitSessionRefusal(lines: StockInCommitLine[], raw: unknown): Record<string, unknown> | null {
  if (raw == null) return null
  const session = raw as Partial<StockInCommitSession>
  const supplierTotalUsd = Number(session.supplierTotalUsd)
  if (typeof raw !== 'object' || !Number.isFinite(supplierTotalUsd) || supplierTotalUsd < 0
    || (session.paymentStatus !== 'paid' && session.paymentStatus !== 'credit')) {
    return { error: 'The session block needs supplierTotalUsd and paymentStatus (paid or credit)', code: 'invalid_session' }
  }
  if (session.paymentStatus === 'credit' && !String(session.creditDueDate ?? '').trim()) {
    return { error: 'A Not Yet Paid purchase needs its due date', code: 'invalid_session' }
  }
  const receipts = lines.map(receiptLineFacts).filter((facts): facts is NonNullable<typeof facts> => facts != null)
  if (receipts.some((facts) => facts.paymentStatus !== session.paymentStatus)) {
    return { error: 'Every line must use the session\'s payment status', code: 'payment_status_mismatch' }
  }
  const itemsTotalUsd = paidItemsTotal(receipts)
  if (!supplierTotalMatches(itemsTotalUsd, supplierTotalUsd)) {
    return { error: 'Paid to supplier does not match the items total', code: 'supplier_total_mismatch', itemsTotalUsd, supplierTotalUsd }
  }
  return null
}

// What two lines must not share to run at the same time: the product and the request id. null: the line runs alone.
// Only receipts that write one product's stock once; a removal, a Set, a changed pricing block, a correction, a count
// approval line and a tagged receipt (a second movement after the first) keep their place in the order.
function joinKeys(line: StockInCommitLine): [number, unknown] | null {
  const body = (line?.body ?? {}) as Record<string, unknown>
  const plainAdd = line?.wire === 'adjust' && body.type === 'add' && !body.unlockPricing && body.attribution !== 'correction'
    && !body.conditionTag && !body.condition_tag && body.approvalClaim === undefined
  if (line?.wire !== 'receive' && !plainAdd) return null
  const productId = Number(plainAdd ? body.productId : body.product_id)
  return Number.isSafeInteger(productId) && productId > 0 ? [productId, body.client_request_id ?? body.clientRequestId] : null
}

/** Where the group starting at `from` ends: the first later line that may not join it. */
function groupEnd(lines: StockInCommitLine[], from: number, limit: number): number {
  const products = new Set<number>()
  const requests = new Set<unknown>()
  let end = from
  for (; end < limit; end += 1) {
    const keys = joinKeys(lines[end])
    if (!keys || products.has(keys[0]) || (keys[1] != null && requests.has(keys[1]))) break
    products.add(keys[0])
    requests.add(keys[1])
  }
  return Math.max(end, from + 1)
}

type RunTogether = <T>(tasks: Array<() => Promise<T>>) => Promise<T[]>

// POST /api/inventory/fast-stock-in/commit -- body: { lines: StockInCommitLine[], session?: StockInCommitSession }.
// Lines are saved in order, and two lines on the same product never overlap (each kernel call reads and then
// writes). On Turso, neighbouring lines that cannot touch each other run at the same time (joinKeys above). A
// failure on one line does not stop the rest -- exactly the old per-line
// loop's behaviour, where each `await adjustStock(...)`/`await
// receiveBatchStock(...)` sat in its own try/catch and the for-loop kept
// going after a caught error. `results` always has one entry per input line,
// in the same order, so the caller can map status back onto its own list by
// index without depending on `key`.
// Lines past the plan's stockInLinesPerRequest are answered 'deferred' in
// that same one-entry-per-line shape and are NEVER attempted: no permission
// check, no read, no write. A line that runs out of the request's query budget
// is answered 'deferred' too, and so is all after its group; inside a group the
// lines behind it may already be saved. The client re-sends by position, only
// the deferred lines, in their original order.
// Exported separately from the route registration so scripts/test-fast-stock-in-commit-pure.cjs
// can call it directly with a fake Context, the same way runAdjustAction and
// runReceiveBatchAction are tested -- no real Hono app.request() round trip
// needed to exercise the ordering/permission/kernel-parity behaviour.
export async function runStockInCommit(c: InventoryContext, lines: StockInCommitLine[]): Promise<StockInCommitLineResult[]> {
  // call_counting ON raises the cap to the call-counted N (planTier.ts stockInLinesPerRequestByCalls); a context without the resolver keeps the old cap.
  const limits = getPlanLimits(c.env)
  const metrics = (c as unknown as { get(key: string): unknown }).get('requestMetrics') as { callCounting?: () => Promise<boolean> } | undefined
  const cap = (await metrics?.callCounting?.()) === true ? limits.stockInLinesPerRequestByCalls : limits.stockInLinesPerRequest
  // With a higher line limit on a plan with 50 calls a whole group can be put off: measure before raising it.
  // Lines run together only where their reads and writes can share trips (lib/sql/coalesce.ts, Turso), on any plan.
  const together = c.env.DB_BACKEND && cap > 1 ? (globalThis as unknown as Record<symbol, RunTogether | undefined>)[Symbol.for('business-os.write-trips.v1')] : undefined
  const attempted = Math.min(cap, lines.length)
  const results: StockInCommitLineResult[] = []
  let deferred = false

  // The work a line leaves after its answer is settled before the next line, or group of lines, starts.
  const attempt = async (line: StockInCommitLine, settle: boolean): Promise<StockInCommitLineResult> => {
    const pending: Promise<unknown>[] = []
    const lineContext = settle ? new Proxy(c, {
      get(target, key) {
        const value = Reflect.get(target, key, target)
        if (key === 'executionCtx') return new Proxy(value, {
          get(execution, field) {
            const member = Reflect.get(execution, field, execution)
            if (field === 'waitUntil') return (task: Promise<unknown>) => {
              pending.push(Promise.resolve(task))
              member.call(execution, task)
            }
            return typeof member === 'function' ? member.bind(execution) : member
          },
        })
        return typeof value === 'function' ? value.bind(target) : value
      },
    }) : c
    const result = await runLine(lineContext, line)
    if (settle) await Promise.allSettled(pending)
    return result
  }

  // A Set is sent after its item's damaged steps (keys `<item>#held<n>`). With a step refused, the Set is not made.
  const refusedSteps = new Map<string, StockInCommitLineResult>()
  const itemOf = (line: StockInCommitLine): string => String(line?.key ?? '').split('#held')[0]
  const inOrder = async (line: StockInCommitLine, settle: boolean): Promise<StockInCommitLineResult> => {
    const step = String(line?.key ?? '').includes('#held')
    const refused = step ? undefined : refusedSteps.get(itemOf(line))
    if (refused) return { ...refused, key: line.key }
    const result = await attempt(line, settle)
    if (step && !result.ok) refusedSteps.set(itemOf(line), result)
    return result
  }

  for (let index = 0; index < lines.length;) {
    if (deferred || index >= cap) {
      results.push({ ok: false, key: lines[index]?.key, error: STOCK_IN_DEFERRED_ERROR, code: STOCK_IN_DEFERRED_CODE })
      index += 1
      continue
    }
    const end = together ? groupEnd(lines, index, attempted) : index + 1
    const group = lines.slice(index, end)
    const settle = end < attempted
    const answers = together && group.length > 1
      ? await oneBump(c.env, () => together(group.map((line) => () => inOrder(line, settle))))
      : [await inOrder(group[0], settle)]
    // A group's own messages go out before its raise: one more after it, so a screen that read at once reads again.
    if (together && group.length > 1 && answers.some((result) => result.ok)) c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'update' }))
    for (const [position, result] of answers.entries()) {
      if (result.code === 'stock_request_query_budget_exceeded') {
        deferred = true
        results.push({ ok: false, key: group[position]?.key, error: STOCK_IN_DEFERRED_ERROR, code: STOCK_IN_DEFERRED_CODE })
      } else results.push(result)
    }
    index = end
  }
  return results
}

// The whole request, exported so the pure tests can drive it with a fake Context.
export async function commitStockIn(c: InventoryContext, body: { lines?: unknown; session?: unknown }): Promise<Response> {
  const lines = Array.isArray(body?.lines) ? (body.lines as StockInCommitLine[]) : []
  if (lines.length === 0) return c.json({ error: 'lines must be a non-empty array' }, 400)
  const refusal = stockInCommitSessionRefusal(lines, body.session)
  if (refusal) return c.json(refusal as never, 400)
  const results = await runStockInCommit(c, lines)
  return c.json({ results })
}

app.post('/commit', async (c) => {
  const body = (await c.req.json<{ lines?: unknown; session?: unknown }>().catch(() => ({}))) as { lines?: unknown; session?: unknown }
  return commitStockIn(c as InventoryContext, body)
})

export default app
