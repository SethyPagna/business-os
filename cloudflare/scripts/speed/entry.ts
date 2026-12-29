// The throw-away speed Worker: the real app behind a random key, with each request timed and its Turso trips counted.
// Never deployed as the shop's Worker: scripts/speed/wrangler.speed.toml is its only config.
import { AsyncLocalStorage } from 'node:async_hooks'
import app from '../../src/index'
import { getDb, guardEnvDatabases } from '../../src/lib/db'

export { SyncUploadSession, BroadcastHub } from '../../src/index'

interface Meter { trips: number; rowsRead: number; rowsWritten: number; databaseMs: number }
const meters = new AsyncLocalStorage<Meter>()
const realFetch = globalThis.fetch

const PIPELINE = /^https:\/\/[^/]+\.turso\.io\/v[23]\/pipeline$/

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const meter = meters.getStore()
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (!meter || !PIPELINE.test(url)) return realFetch(input, init)
  meter.trips += 1
  const response = await realFetch(input, init)
  const body = await response.clone().json().catch(() => null) as { results?: Array<{ response?: { result?: Record<string, unknown> } }> } | null
  for (const one of body?.results ?? []) {
    const result = one.response?.result
    for (const step of (result?.step_results ?? [result]) as Array<Record<string, unknown> | null>) {
      if (!step) continue
      meter.rowsRead += Number(step.rows_read ?? 0)
      meter.rowsWritten += Number(step.rows_written ?? 0)
      meter.databaseMs += Number(step.query_duration_ms ?? 0)
    }
  }
  return response
}) as typeof fetch

type SpeedEnv = Parameters<typeof app.fetch>[1] & { SPEED_KEY?: string }

const sameText = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false
  let differs = 0
  for (let i = 0; i < a.length; i += 1) differs |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return differs === 0
}

/** What must hold after sales and receipts: counts and sums only, of the made-up shop. */
async function totals(env: SpeedEnv): Promise<unknown> {
  const db = getDb(guardEnvDatabases(env))
  const one = (sql: string) => db.prepare(sql).all()
  const [sales, stock, lots, products, apart] = await Promise.all([
    one("SELECT client_request_id AS id, sale_status AS status FROM sales WHERE client_request_id LIKE 'speed-%'"),
    one('SELECT CAST(coalesce(sum(quantity), 0) AS REAL) AS n FROM branch_stock'),
    one('SELECT CAST(coalesce(sum(quantity), 0) AS REAL) AS n FROM branch_batch_stock'),
    one('SELECT CAST(coalesce(sum(stock_quantity), 0) AS REAL) AS n FROM products'),
    one(`SELECT count(*) AS n FROM branch_stock s WHERE abs(s.quantity - (SELECT coalesce(sum(l.quantity), 0) FROM branch_batch_stock l
      JOIN product_batches b ON b.id = l.batch_id WHERE b.variant_product_id = s.product_id AND l.branch_id = s.branch_id)) > 0.000001`),
  ])
  const rowsOf = (answer: unknown) => (Array.isArray(answer) ? answer : (answer as { results: unknown[] }).results) as Array<Record<string, unknown>>
  return { sales: rowsOf(sales), branchStock: rowsOf(stock)[0].n, lotStock: rowsOf(lots)[0].n, productStock: rowsOf(products)[0].n, productsApart: rowsOf(apart)[0].n }
}

export default {
  async fetch(request: Request, env: SpeedEnv, ctx: ExecutionContext): Promise<Response> {
    // No key set, or a wrong one: there is nothing here.
    if (!env.SPEED_KEY || !sameText(request.headers.get('x-speed-key') ?? '', env.SPEED_KEY)) return new Response('Not found', { status: 404 })
    const url = new URL(request.url)
    const meter: Meter = { trips: 0, rowsRead: 0, rowsWritten: 0, databaseMs: 0 }
    return meters.run(meter, async () => {
      const started = Date.now()
      let response: Response
      if (url.pathname === '/__speed/ping') {
        await getDb(guardEnvDatabases(env)).prepare('SELECT 1 AS one').all()
        response = Response.json({ ok: true })
      } else if (url.pathname === '/__speed/totals') {
        response = Response.json(await totals(env))
      } else {
        // The staff app answers only on a name that starts with "admin." (lib/publicHostGate.ts); a workers.dev name is the shop's site.
        url.hostname = `admin.${url.hostname}`
        const inner = new Request(url.toString(), request)
        inner.headers.delete('x-speed-key')
        if (inner.headers.has('origin')) inner.headers.set('origin', url.origin)
        response = await app.fetch(inner, env, ctx)
      }
      // The whole answer is read before the clock is, so that the time covers all the database work behind it.
      const body = await response.arrayBuffer()
      const headers = new Headers(response.headers)
      headers.set('x-speed', [meter.trips, meter.rowsRead, meter.rowsWritten, Math.round(meter.databaseMs * 100) / 100, Date.now() - started].join(','))
      return new Response(response.status === 204 || response.status === 304 ? null : body, { status: response.status, headers })
    })
  },
}
