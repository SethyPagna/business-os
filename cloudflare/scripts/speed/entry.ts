// The throw-away speed Worker: the real app behind a random key, with every trip to its database timed. It is published three
// times from this one code: on Turso, on a D1 made for the run, and on Turso with the limits of Cloudflare's Free plan. Never deployed as the shop's Worker: deploy.cjs makes the configs.
import { AsyncLocalStorage } from 'node:async_hooks'
import app from '../../src/index'
import { getDb, guardEnvDatabases } from '../../src/lib/db'
import { COPY_REQUEST_MS, copyEnds, copySummary, createCopyJob, readCopyJob, runCopyStep, type CopyEnv } from '../../src/lib/dbCopy'
import { withReadTrips } from '../../src/lib/sql/coalesce'
import type { SqlDriver, Stmt } from '../../src/lib/sql/driver'
import { SqlError } from '../../src/lib/sql/errors'

export { SyncUploadSession, BroadcastHub } from '../../src/index'

/** One trip: when it began after the request did, how long it took, the database's own time, its statements, the first of them, rows read and written. */
type Trip = [at: number, ms: number, databaseMs: number, statements: number, sql: string, read: number, written: number]
interface Meter { started: number; trips: Trip[] }
const meters = new AsyncLocalStorage<Meter>()
const realFetch = globalThis.fetch

const PIPELINE = /^https:\/\/[^/]+\.turso\.io\/v[23]\/pipeline$/
const FRAME = /^\s*(?:PRAGMA|BEGIN|COMMIT|ROLLBACK)\b/i
const shortSql = (sql: string) => sql.replace(/\s+/g, ' ').trim().slice(0, 110)
const sum = (steps: Array<Record<string, unknown> | null | undefined>, key: string) => steps.reduce((total, step) => total + Number(step?.[key] ?? 0), 0)

async function timed<T>(sqls: string[], run: () => Promise<T>, figures: (answer: T) => { databaseMs: number; read: number; written: number }): Promise<T> {
  const meter = meters.getStore()
  if (!meter) return run()
  const own = sqls.filter((sql) => !FRAME.test(sql))
  const trip: Trip = [Date.now() - meter.started, 0, 0, own.length, shortSql(own[0] ?? sqls[0] ?? ''), 0, 0]
  meter.trips.push(trip)
  try {
    const answer = await run()
    const { databaseMs, read, written } = figures(answer)
    trip[2] = Math.round(databaseMs * 100) / 100
    trip[5] = read
    trip[6] = written
    return answer
  } finally {
    trip[1] = Date.now() - meter.started - trip[0]
  }
}

interface Pipeline {
  requests?: Array<{ stmt?: { sql: string }; batch?: { steps: Array<{ stmt: { sql: string } }> } }>
  results?: Array<{ response?: { result?: Record<string, unknown> & { step_results?: Array<Record<string, unknown> | null> } } }>
}

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (!PIPELINE.test(url)) return realFetch(input, init)
  const asked = JSON.parse(String(init?.body)) as Pipeline
  const sqls = (asked.requests ?? []).flatMap((one) => (one.batch ? one.batch.steps.map((step) => step.stmt.sql) : one.stmt ? [one.stmt.sql] : []))
  let body = ''
  const answer = await timed(sqls, async () => {
    const response = await realFetch(input, init)
    body = await response.text()
    return response
  }, () => {
    let answered: Pipeline = {}
    try { answered = JSON.parse(body) as Pipeline } catch { /* counted as nothing */ }
    const steps = (answered.results ?? []).flatMap((one) => one.response?.result?.step_results ?? [one.response?.result])
    return { databaseMs: sum(steps, 'query_duration_ms'), read: sum(steps, 'rows_read'), written: sum(steps, 'rows_written') }
  })
  return new Response(body, answer)
}) as typeof fetch

const metaFigures = (results: Array<{ meta?: Record<string, unknown> } | null | undefined>) => {
  const metas = results.map((one) => one?.meta)
  return { databaseMs: sum(metas, 'duration'), read: sum(metas, 'rows_read'), written: sum(metas, 'rows_written') }
}
const none = () => ({ databaseMs: 0, read: 0, written: 0 })
const bare = new WeakMap<object, { sql: string; statement: D1PreparedStatement }>()

/** The D1 binding with each call timed: one statement or one batch is one trip. `first` and `raw` give no figures of their own. */
function meteredD1(db: D1Database): D1Database {
  const wrap = (statement: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const one = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values), sql),
      all: () => timed([sql], () => statement.all(), (answer) => metaFigures([answer])),
      run: () => timed([sql], () => statement.run(), (answer) => metaFigures([answer])),
      first: (column?: string) => timed([sql], () => (column === undefined ? statement.first() : statement.first(column)), none),
      raw: (options?: { columnNames: true }) => timed([sql], () => statement.raw(options as { columnNames: true }), none),
    } as unknown as D1PreparedStatement
    bare.set(one, { sql, statement })
    return one
  }
  return {
    prepare: (sql: string) => wrap(db.prepare(sql), sql),
    batch: (statements: D1PreparedStatement[]) => {
      const inner = statements.map((one) => bare.get(one)!)
      return timed(inner.map((one) => one.sql), () => db.batch(inner.map((one) => one.statement)), metaFigures)
    },
    exec: (sql: string) => db.exec(sql),
  } as unknown as D1Database
}

type SpeedEnv = Parameters<typeof app.fetch>[1] & CopyEnv & { SPEED_KEY?: string }

const sameText = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false
  let differs = 0
  for (let i = 0; i < a.length; i += 1) differs |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return differs === 0
}

/** What must hold after sales and receipts: counts and sums only, of the made-up shop. */
async function totals(env: SpeedEnv): Promise<unknown> {
  const db = getDb(env)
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

/** `times` trips of SELECT 1 one after the other in this one request, each with `together` statements asked at once. */
async function ping(env: SpeedEnv, url: URL): Promise<Response> {
  const count = (name: string) => Math.min(20, Math.max(1, Number(url.searchParams.get(name)) || 1))
  const db = getDb(env)
  await withReadTrips(async () => {
    for (let i = 0; i < count('times'); i += 1) await Promise.all(Array.from({ length: count('together') }, (_, k) => db.prepare(`SELECT ${k + 1} AS one`).all()))
  })
  return Response.json({ ok: true })
}

const withoutAddress = (error: unknown) => String((error as Error)?.message ?? error).replace(/\S*\.turso\.io\S*/g, '[address]').slice(0, 120)

/** One connection to Turso kept open, in its own protocol over WebSocket (hrana3): each question is a message, not a new request. */
async function openSocket(host: string, jwt: string): Promise<(message: Record<string, unknown>) => Promise<void>> {
  const answer = await realFetch(`https://${host}/`, { headers: { upgrade: 'websocket', 'sec-websocket-protocol': 'hrana3' } })
  const socket = answer.webSocket
  if (!socket) throw new Error(`no socket: ${answer.status}`)
  socket.accept()
  let settle: { resolve: () => void; reject: (error: Error) => void } | null = null
  socket.addEventListener('message', (event) => {
    const said = JSON.parse(String(event.data)) as { type: string; error?: { code?: string } }
    if (said.type === 'hello_ok' || said.type === 'response_ok') settle?.resolve()
    else settle?.reject(new Error(`refused: ${said.error?.code ?? said.type}`))
  })
  socket.addEventListener('close', (event) => settle?.reject(new Error(`closed: ${event.code}`)))
  const ask = (message: Record<string, unknown>) => new Promise<void>((resolve, reject) => {
    settle = { resolve, reject }
    setTimeout(() => reject(new Error('no answer in 10 s')), 10_000)
    socket.send(JSON.stringify(message))
  })
  await ask({ type: 'hello', jwt })
  await ask({ type: 'request', request_id: 0, request: { type: 'open_stream', stream_id: 0 } })
  return ask
}

/** `times` questions in one request, by plain requests or by one kept connection: how many are answered before a limit stops it. */
async function probe(env: SpeedEnv, url: URL): Promise<Response> {
  const times = Math.min(100, Number(url.searchParams.get('times')) || 1)
  const { host } = new URL(String(env.TURSO_DB_URL).replace(/^\w+:/, 'https:'))
  const jwt = String(env.TURSO_AUTH_TOKEN)
  const stmt = { sql: 'SELECT 1', want_rows: true }
  const ms: number[] = []
  let stopped: string | null = null
  try {
    let one: (number: number) => Promise<void> = async () => {
      const answer = await realFetch(`https://${host}/v3/pipeline`, { method: 'POST', headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' },
        body: JSON.stringify({ requests: [{ type: 'execute', stmt }, { type: 'close' }] }) })
      await answer.text()
      if (!answer.ok) throw new Error(`status ${answer.status}`)
    }
    if (url.searchParams.get('way') === 'socket') {
      const ask = await openSocket(host, jwt)
      one = (number) => ask({ type: 'request', request_id: number + 1, request: { type: 'execute', stream_id: 0, stmt } })
    }
    for (let i = 0; i < times; i += 1) {
      const began = Date.now()
      await one(i)
      ms.push(Date.now() - began)
    }
  } catch (error) {
    stopped = withoutAddress(error)
  }
  return Response.json({ asked: times, ms, stopped })
}

const JOB = 'speed-to-d1'
const PERMIT = "INSERT OR REPLACE INTO system_flags(key, value) VALUES ('stock_transaction_permit', 'legacy-separate-pool-v1')"
const PERMIT_ENDS = "DELETE FROM system_flags WHERE key = 'stock_transaction_permit'"

/** A database whose last refusal is kept in its own words. The copy records only a fixed code; this shop is made up, so its words may be said. */
function listened(side: string, driver: SqlDriver, heard: { said?: string }): SqlDriver {
  const hear = (error: unknown, stmts: Stmt[]) => {
    if (error instanceof SqlError) heard.said = `${side} said: ${error.raw}; at: ${shortSql(stmts[error.stepIndex ?? 0]?.sql ?? '')} (${stmts.length} in this call)`
  }
  return {
    kind: driver.kind,
    independent: async (stmts, options) => {
      const answers = await driver.independent(stmts, options)
      answers.forEach((answer, at) => hear(answer, [stmts[at]]))
      return answers
    },
    atomic: async (stmts, options) => {
      try { return await driver.atomic(stmts, options) } catch (error) { hear(error, stmts); throw error }
    },
  }
}

/** The filled shop from Turso to the empty D1 of this run, by the app's own way back (lib/dbCopy.ts), one step a request. */
async function copy(env: SpeedEnv, action: string): Promise<Response> {
  const ends = copyEnds(env, 'to-d1', undefined, COPY_REQUEST_MS)
  const both = async (sql: string) => {
    for (const end of [ends.source, ends.target]) await end.atomic([PERMIT, sql, PERMIT_ENDS].map((one) => ({ sql: one, args: [] })))
  }
  if (action === 'create') {
    await ends.source.atomic([PERMIT, `INSERT INTO system_flags(key, value) VALUES ('maintenance', '{"mode":"database-move","jobId":"${JOB}","token":"t"}')`, PERMIT_ENDS].map((one) => ({ sql: one, args: [] })))
    await createCopyJob(ends, { jobId: JOB, pageRows: 200, searchTerms: ['product', 'speed'] })
    return Response.json({ ok: true })
  }
  if (action === 'step') {
    const heard: { said?: string } = {}
    const outcome = await runCopyStep({ ...ends, source: listened('Turso', ends.source, heard), target: listened('D1', ends.target, heard) }, JOB, 200)
    return Response.json({ outcome, ...(outcome === 'failed' ? heard : {}) })
  }
  if (action === 'job') return Response.json(copySummary((await readCopyJob(ends.target, JOB))!.job))
  // action 'open': both databases can sell again.
  await both("DELETE FROM system_flags WHERE key = 'maintenance'")
  return Response.json({ ok: true })
}

// This copy of the Worker: how old it is, how many requests it has had, and where it stands by Cloudflare's own word.
const here = { id: '', born: 0, requests: 0, place: '' }
let env: SpeedEnv | null = null
async function findPlace(): Promise<void> {
  const text = await realFetch('https://www.cloudflare.com/cdn-cgi/trace').then((response) => response.text()).catch(() => '')
  here.place = /^colo=([A-Z]{3})$/m.exec(text)?.[1] ?? 'not known'
}

export default {
  async fetch(request: Request, bindings: SpeedEnv, ctx: ExecutionContext): Promise<Response> {
    // No key set, or a wrong one: there is nothing here.
    if (!bindings.SPEED_KEY || !sameText(request.headers.get('x-speed-key') ?? '', bindings.SPEED_KEY)) return new Response('Not found', { status: 404 })
    // One object for the life of this copy, as Cloudflare hands out its own: the app keeps what it knows beside it.
    env ??= bindings.DB ? { ...bindings, DB: meteredD1(bindings.DB) } : bindings
    const shop = env
    const started = Date.now()
    if (!here.id) Object.assign(here, { id: crypto.randomUUID().slice(0, 4), born: started })
    here.requests += 1
    const copyOf = { id: here.id, request: here.requests, age: started - here.born }
    const url = new URL(request.url)
    const meter: Meter = { started, trips: [] }
    return meters.run(meter, async () => {
      let response: Response
      if (url.pathname === '/__speed/ping') response = await ping(guardEnvDatabases(shop), url)
      else if (url.pathname === '/__speed/probe') response = await probe(shop, url)
      else if (url.pathname === '/__speed/totals') response = Response.json(await totals(guardEnvDatabases(shop)))
      else if (url.pathname.startsWith('/__speed/copy/')) response = await copy(shop, url.pathname.slice('/__speed/copy/'.length)).catch((error) => Response.json({ code: String((error as { code?: unknown }).code ?? 'internal') }, { status: 500 }))
      else {
        // The staff app answers only on a name that starts with "admin." (lib/publicHostGate.ts); a workers.dev name is the shop's site.
        url.hostname = `admin.${url.hostname}`
        const inner = new Request(url.toString(), request)
        inner.headers.delete('x-speed-key')
        if (inner.headers.has('origin')) inner.headers.set('origin', url.origin)
        response = await app.fetch(inner, shop, ctx)
      }
      // The whole answer is read before the clock is, so that the time covers all the database work behind it.
      const body = await response.arrayBuffer()
      const ms = Date.now() - started
      const trips = meter.trips.slice()
      if (!here.place) ctx.waitUntil(findPlace())
      const headers = new Headers(response.headers)
      const total = (figure: 2 | 5 | 6) => trips.reduce((all, trip) => all + trip[figure], 0)
      headers.set('x-speed', [trips.length, total(5), total(6), Math.round(total(2) * 100) / 100, ms].join(','))
      if (request.headers.get('x-speed-trips') !== 'yes') return new Response(response.status === 204 || response.status === 304 ? null : body, { status: response.status, headers })
      // Too long for a header: the trips go around the answer.
      headers.delete('content-length')
      headers.set('content-type', 'application/json')
      return new Response(JSON.stringify({ answer: new TextDecoder().decode(body), trips, copy: copyOf, place: here.place }), { status: response.status === 204 || response.status === 304 ? 200 : response.status, headers })
    })
  },
}
