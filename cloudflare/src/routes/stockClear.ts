// POST /api/inventory/clear: Set Out of Stock as one request (lib/stockClear.ts). Old pages keep using /adjust.
import { Hono } from 'hono'
import { requireAuth, type SessionUser } from '../lib/auth'
import { bumpVersion } from '../lib/cache'
import { getDb } from '../lib/db'
import { getActionTier } from '../lib/permissions'
import { getPlanLimits } from '../lib/planTier'
import { askStockCorrection } from '../lib/stockKindRule'
import { stockMutationRequestIdMissing, STOCK_MUTATION_REQUEST_ID_REQUIRED, withStockMutationReceipt } from '../lib/stockMutationReceipt'
import { stockTransactionRefusal } from '../lib/stockTransaction'
import { announceStockClear, clearStock, StockClearError, type StockClearProduct } from '../lib/stockClear'
import { broadcast } from '../durable-objects/broadcastHub'
import type { RequestMetrics } from '../lib/requestMetrics'
import type { Env } from '../index'

const app = new Hono<{ Bindings: Env; Variables: { user: SessionUser } }>()
app.use('*', requireAuth)

app.post('/', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'inventory', 'adjust') !== 'full') {
    return c.json({ error: 'Stock adjustments require Full Access to Inventory -- Review support for this action is not built yet.' }, 403)
  }
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({})) as Record<string, unknown>
  if (stockMutationRequestIdMissing(body)) return c.json(STOCK_MUTATION_REQUEST_ID_REQUIRED, 400)
  const listed = Array.isArray(body.products) ? body.products as Array<Record<string, unknown>> : []
  const products: StockClearProduct[] = listed.map(entry => ({ productId: Number(entry?.productId), shown: typeof entry?.shown === 'number' ? entry.shown : Number.NaN }))
  if (!products.length || products.some(entry => !Number.isSafeInteger(entry.productId) || entry.productId <= 0 || !Number.isFinite(entry.shown))
    || new Set(products.map(entry => entry.productId)).size !== products.length) {
    return c.json({ error: 'Choose each product once', code: 'invalid_products' }, 400)
  }
  const most = getPlanLimits(c.env).stockClearProductsPerWrite
  if (products.length > most) return c.json({ error: `Choose at most ${most} products at a time. Nothing was changed.`, code: 'stock_clear_too_many', params: { max: most } }, 400)

  const metrics = (c as unknown as { get(key: string): unknown }).get('requestMetrics') as RequestMetrics | undefined
  const callCounting = (await metrics?.callCounting?.()) === true
  const stored = { ...body, stock_action: 'clear' }
  return withStockMutationReceipt(
    () => getDb(c.env),
    user?.id ?? null,
    'adjust',
    stored,
    (value, status) => c.json(value as never, status as never),
    async (_markWritten, atomicMark) => {
      // One reason and one Note for all the products of the request; it only ever lowers stock. Asked after the receipt: a request that was saved gets its saved answer again.
      const rule = await askStockCorrection(getDb(c.env), user, { before: 1, after: 0, stock_reason: body.stock_reason, reason: body.reason })
      if (!rule.ok) return c.json(rule.body, rule.status)
      const reason = rule.text
      try {
        const { answer, names } = await clearStock(c.env, user, products, reason, rule.removalKind, atomicMark)
        if (answer.changed) {
          await bumpVersion(c.env, 'products')
          c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'update' }))
          c.executionCtx.waitUntil(broadcast(c.env, 'inventory', { action: 'adjust' }))
          c.executionCtx.waitUntil(announceStockClear(c.env, user, answer, names, reason))
        }
        return c.json(answer)
      } catch (error) {
        if (error instanceof StockClearError) return c.json({ error: error.message, code: error.code, ...(error.params ? { params: error.params } : {}) }, error.statusCode as 409)
        const transaction = stockTransactionRefusal(error)
        if (transaction) return c.json(transaction, 503)
        throw error
      }
    },
    { requireReceipt: true, budget: metrics?.invocation
      ? { used: () => callCounting ? metrics.invocation.attemptedCalls : metrics.invocation.attemptedStatements, limit: getPlanLimits(c.env).d1QueriesPerInvocation, reserve: 16, callCounting }
      : undefined },
  )
})

export default app
