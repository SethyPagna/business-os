// GET and POST /api/inventory/unsorted-losses: the old removals nobody sorted, text by text (lib/lossSorting.ts). Administrator only.
import { Hono } from 'hono'
import { requireAuth, type SessionUser } from '../lib/auth'
import { bumpVersion } from '../lib/cache'
import { isAdminControlUser } from '../lib/permissions'
import { chosenKind } from '../lib/stockKindRule'
import { stockTransactionRefusal } from '../lib/stockTransaction'
import { listUnsortedLosses, LossSortingError, sortLosses } from '../lib/lossSorting'
import { broadcast } from '../durable-objects/broadcastHub'
import type { Env } from '../index'

const app = new Hono<{ Bindings: Env; Variables: { user: SessionUser } }>()
app.use('*', requireAuth)
app.use('*', async (c, next) => {
  if (!isAdminControlUser(c.get('user'))) return c.json({ error: 'Only an administrator can sort old losses.', code: 'forbidden' }, 403)
  await next()
})

app.get('/', async (c) => c.json(await listUnsortedLosses(c.env)))

app.post('/', async (c) => {
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({})) as Record<string, unknown>
  if (typeof body.text !== 'string') return c.json({ error: 'Choose a text from the list.', code: 'loss_sorting_unknown' }, 400)
  const kind = chosenKind(body.removal_kind)
  if (typeof kind === 'object') return c.json(kind.body, kind.status)
  try {
    const answer = await sortLosses(c.env, c.get('user'), body.text, kind)
    if (!answer.done_already) {
      await bumpVersion(c.env, 'stock')
      c.executionCtx.waitUntil(broadcast(c.env, 'inventory', { action: 'update' }))
    }
    return c.json(answer)
  } catch (error) {
    if (error instanceof LossSortingError) return c.json({ error: error.message, code: error.code }, error.statusCode as 409)
    const transaction = stockTransactionRefusal(error)
    if (transaction) return c.json(transaction, 503)
    throw error
  }
})

export default app
