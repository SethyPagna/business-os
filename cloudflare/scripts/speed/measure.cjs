'use strict'
// Measures the speed Workers from outside: the same request in turn on Turso and on a D1 made for the run, on the same
// made-up shop; then, on Turso again, what a Worker with the limits of Cloudflare's Free plan still answers. Every time comes from the Worker itself, so the distance of this machine does not count. Only counts, times,
// places, fixed codes and statement texts without their values are printed or written.
//   SPEED_URL, SPEED_D1_URL, SPEED_KEY, SPEED_PASSWORD   the Workers of this run (made in the workflow)
//   SPEED_FREE_URL                                       the one with the Free limits, when Cloudflare took it
//   SPEED_RESULTS_DIR                                    where speed.json (every request) and speed.txt are written
//   node scripts/speed/measure.cjs start     both Workers answer, only with this run's key, and reach their database
//   node scripts/speed/measure.cjs copy      the filled shop goes from Turso to the D1, by the app's own way back
//   node scripts/speed/measure.cjs           measure
const fs = require('node:fs')
const path = require('node:path')
const { products, deviceOf, ADMIN_ID, CLERK_IDS, KHMER } = require('./shop.cjs')
const { masked } = require('./deploy.cjs')

/** How much of each is asked on each side. */
const COUNTS = { ping: 100, chain: 20, sale: 100, rounds: 25, search: 100, stockIn: 5, afterStockIn: 2, rests: 2, freeSale: 20, freeSearch: 20, freeStockIn: 2, freePage: 3, probe: 60 }
/** Turso rows of one run, the filling and the copy to the D1 included. */
const CAPS = { read: 1_900_000, written: 250_000 }
/** Turso rows the copy to the D1 may read of these. */
const COPY_READ_CAP = 400_000
/** No step of the copy begins after this; the workflow gives it 20 minutes. */
const COPY_MS = 14 * 60_000
/** Turso is left alone this long after the shop was filled in, and before each request "after a rest". */
const SETTLE_MS = 20 * 60_000
const REST_MS = 5 * 60_000
/** The live shop on D1, 22 to 28 December 2026: median and 95 of 100. Turso may not be worse. */
const LIVE = { 'sale, 3 lines': [1084, 1314], 'till search': [375, 810] }
const KHR = 4000

const at = (sorted, share) => (sorted.length ? sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)] : null)
const summary = (values) => { const sorted = [...values].sort((a, b) => a - b); return { median: at(sorted, 0.5), p95: at(sorted, 0.95), max: at(sorted, 1) } }
const whole = (value) => (value === null || value === undefined ? '-' : Math.round(value))
/** A server's code is printed only when it looks like one. */
const codeText = (code) => (typeof code === 'string' && /^[a-z0-9_]{1,60}$/.test(code) ? code : 'no code')
/** Why a request was refused: the app's code, or Cloudflare's when the app never answered (1102: over its computing time). */
const refusal = (answer) => `${answer.status} ${answer.json ? codeText(answer.json.code) : `Cloudflare ${/error(?: code:)?\s*(\d{4})/i.exec(answer.words ?? '')?.[1] ?? 'without a code'}`}`
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))

// A trip as entry.ts writes it.
const TRIP = { at: 0, ms: 1, database: 2, statements: 3, sql: 4, read: 5, written: 6 }

/**
 * One side: its own accounts, shift and stock. send(method, path, { body, cookie, deviceId }) -> { status, json, speed, trips, copy, place }.
 * `origin` is the address the app sees (admin.<host>). `beside` is a side on the same database: its accounts and shift are used,
 * and signing in is only tried.
 */
async function openSide({ name, send, origin, password, runId, records, began, beside }) {
  let sequence = 0
  const key = (label) => `speed-${runId}-${label}-${++sequence}`
  const book = { sold: 0, received: 0, saved: [], refusals: {} }
  const stockIns = []

  async function ask(label, method, url, options = {}) {
    const atMs = Date.now() - began
    const answer = await send(method, url, options)
    const [trips, read, written, databaseMs, ms] = answer.speed
    const ok = answer.status >= 200 && answer.status < 300
    records.push({ side: name, label, at: atMs, ok, ...(ok ? {} : { code: refusal(answer) }), ms, trips, databaseMs, read, written, copy: answer.copy, place: answer.place, placement: answer.placement, trace: answer.trips })
    return { ...answer, ok }
  }

  const bootstrap = beside ? null : await ask('setup', 'GET', '/api/organizations/bootstrap', { cookie: '' })
  const organization = beside?.organization ?? bootstrap.json?.organization?.id ?? bootstrap.json?.id
  if (!organization) throw new Error(`${name}: no organization: ${bootstrap.status}`)
  const signIn = async (userId, deviceId) => {
    const answer = await ask('sign-in', 'POST', '/api/auth/login', { body: { username: `speed_${userId}`, password, organizationId: organization, deviceId, deviceName: 'Speed' }, cookie: '' })
    if (beside) return null
    if (!answer.ok || !answer.cookies || answer.json?.deviceApprovalRequired) throw new Error(`${name}: an account could not sign in: ${answer.status} ${codeText(answer.json?.code)}`)
    return { id: userId, cookie: answer.cookies }
  }
  const signedIn = [await signIn(ADMIN_ID)]
  for (const id of CLERK_IDS) signedIn.push(await signIn(id, deviceOf(id)))
  const [admin, ...clerks] = beside ? [beside.admin, ...beside.clerks] : signedIn
  const totals = async () => (await ask('setup', 'GET', '/__speed/totals')).json
  const before = await totals()
  let shift = beside?.shift
  if (!beside) {
    const opened = await ask('shift open', 'POST', '/api/shifts/open', { cookie: clerks[0].cookie, body: { branch_id: 1, opening_float_usd: 10, opening_float_khr: 0 } })
    if (!opened.ok) throw new Error(`${name}: no shift: ${refusal(opened)}`)
    shift = opened.json.shift
  }
  const all = products()

  /** A sale as the till sends it, paid in cash; `lines` products starting at `from`. */
  async function sell(label, clerk, from, lines) {
    const id = key('sale')
    const items = Array.from({ length: lines }, (_, i) => {
      const item = all[(from + i) % all.length]
      return { product_id: item.id, quantity: 1, branch_id: 1, batch_id: item.batch, client_line_key: `${id}-l${i}`, pricing_source: 'selling',
        pricing_quote: { gross_usd: item.price, product_discount_usd: 0, manual_discount_usd: 0, total_usd: item.price, total_khr: item.price * KHR } }
    })
    const total = items.reduce((sum, item) => sum + item.pricing_quote.total_usd, 0)
    const body = { branch_id: 1, money_precision_version: 1, sale_status: 'completed', exchange_rate: KHR, payment_currency: 'USD', client_request_id: id,
      offline_owner: { version: 1, actor_id: clerk.id, organization_id: organization, authority: origin, runtime: 'cloudflare-workers' },
      payment_details: [{ method: 'Cash', amount_usd: total, amount_khr: 0 }], payment_method: 'Cash', amount_paid_usd: total, amount_paid_khr: 0, items }
    let answer = await ask(label, 'POST', '/api/sales', { cookie: clerk.cookie, body })
    if (answer.status === 409 && answer.json?.code === 'sale_header_quote_conflict') answer = await ask(label, 'POST', '/api/sales', { cookie: clerk.cookie, body: { ...body, expected_header_quote: answer.json.header_quote } })
    if (answer.ok) { book.saved.push(id); book.sold += lines } else {
      const code = refusal(answer)
      book.refusals[code] = (book.refusals[code] ?? 0) + 1
    }
    return answer
  }

  /** 24 lines as the screen sends them: what the plan put off is sent again, until nothing is left or a request is refused. */
  async function stockIn(number) {
    let lines = Array.from({ length: 24 }, (_, line) => ({ key: `k${line}`, wire: 'adjust', body: { productId: all[(number * 24 + line) % all.length].id, branchId: 1, quantity: 2, type: 'add', reason: 'Stock in', unitCostUsd: 2, supplierName: 'Speed supplier', client_request_id: key('stock-in') } }))
    const all24 = { requests: 0, ms: 0, left: 24 }
    while (all24.left) {
      const answer = await ask('Fast Stock In, 24 lines', 'POST', '/api/inventory/fast-stock-in/commit', { cookie: admin.cookie, body: { lines } })
      all24.requests += 1
      all24.ms += answer.speed[4]
      const results = answer.json?.results ?? []
      for (const result of results) {
        if (result.ok) book.received += 2
        else if (result.code !== 'deferred') { const code = `stock-in line ${codeText(result.code)}`; book.refusals[code] = (book.refusals[code] ?? 0) + 1 }
      }
      const putOff = lines.filter((_, line) => results[line]?.code === 'deferred')
      all24.left = answer.ok ? putOff.length : lines.length
      if (!answer.ok || putOff.length === lines.length) break
      lines = putOff
    }
    stockIns.push(all24)
  }

  const search = (text) => ask('till search', 'GET', `/api/products/search?page=1&pageSize=30&query=${encodeURIComponent(text)}&searchMode=smart&sort=name_asc&include=branch_stock,images,family&metadata=0&surface=pos&branchId=1`, { cookie: clerks[0].cookie })
  const ping = (label, times = 1, together = 1) => ask(label, 'GET', `/__speed/ping?times=${times}&together=${together}`)
  const closeShift = () => ask('shift close', 'POST', '/api/shifts/close', { cookie: clerks[0].cookie, body: { shift_id: shift.id, expected_revision: shift.revision, branch_id: 1, client_request_id: key('close'), closing_counted_usd: 100, closing_counted_khr: 40000 } })
  const page = (label, url) => ask(label, 'GET', url, { cookie: admin.cookie })
  const probe = async (way, times) => (await ask(`probe: ${way}`, 'GET', `/__speed/probe?way=${way}&times=${times}`)).json

  /** Every sale answered as saved is there once, and stock is what was there, less what was sold, plus what came in. */
  async function check() {
    const after = await totals()
    const found = new Map()
    for (const sale of after.sales) found.set(sale.id, (found.get(sale.id) ?? 0) + 1)
    const mine = new Set(book.saved)
    const moved = book.received - book.sold
    return {
      saved: book.saved.length,
      lost: book.saved.filter((id) => !found.has(id)).length,
      doubled: [...found.values()].filter((n) => n > 1).length,
      notAnswered: [...found.keys()].filter((id) => id.startsWith(`speed-${runId}-`) && !mine.has(id)).length,
      stockOff: [after.branchStock - before.branchStock - moved, after.lotStock - before.lotStock - moved, after.productStock - before.productStock - moved].map((n) => Math.round(n * 1000) / 1000),
      productsApart: after.productsApart,
      refusals: book.refusals,
      stockIns,
    }
  }
  return { name, organization, admin, clerks, shift, closeShift, sell, stockIn, search, ping, page, probe, check }
}

/**
 * `sides`: [{ name, send, origin }], Turso first; `free` is the one with the Free limits, on the same Turso. Only rows of Turso
 * count against the caps.
 */
async function measure({ sides, free, password, counts = COUNTS, caps = CAPS, say = console.log, runId = Date.now().toString(36), restMs = REST_MS }) {
  const records = []
  const began = Date.now()
  const notMeasured = []
  const spent = () => records.filter((one) => one.side === sides[0].name || one.side === free?.name).reduce((sum, one) => ({ read: sum.read + one.read, written: sum.written + one.written }), { read: 0, written: 0 })
  const capped = () => { const { read, written } = spent(); return read >= caps.read || written >= caps.written }
  const open = []
  for (const side of sides) open.push(await openSide({ ...side, password, runId, records, began }))
  /** The same work on each side, one after the other; who begins changes each time. */
  const inTurn = async (what, count, run) => {
    for (let i = 0; i < count; i += 1) {
      if (capped()) { notMeasured.push(`${what} from number ${i + 1}: the row cap`); return }
      for (const side of i % 2 ? [...open].reverse() : open) await run(side, i)
    }
  }

  await inTurn('one trip', counts.ping, (side) => side.ping('one trip'))
  await inTurn('ten trips in one request', counts.chain, (side) => side.ping('ten trips in one request', 10))
  await inTurn('three questions in one trip', counts.chain, (side) => side.ping('three questions in one trip', 1, 3))
  await inTurn('sale, 3 lines', counts.sale, (side, i) => side.sell('sale, 3 lines', side.clerks[0], i * 3, 3))
  // Every till sells at the same moment; the next round begins when all four have their answer.
  await inTurn('sale, four tills at once', counts.rounds, (side, i) => Promise.all(side.clerks.map((clerk, number) => side.sell('sale, four tills at once', clerk, number * 7 + i * 3, 1 + (i % 3)))))
  const all = products()
  const searchText = (i) => {
    const item = all[(i * 7) % all.length]
    return i % 3 === 0 ? `${KHMER[i % KHMER.length]} ${item.id}` : i % 3 === 1 ? item.barcode : `product ${item.id}`
  }
  await inTurn('till search', counts.search, (side, i) => side.search(searchText(i)))
  await inTurn('Fast Stock In', counts.stockIn, async (side, i) => {
    await side.stockIn(i)
    for (let k = 0; k < counts.afterStockIn; k += 1) await side.sell('sale right after a Fast Stock In', side.clerks[0], i * 9 + k * 3, 3)
  })
  for (let i = 0; i < counts.rests && !capped(); i += 1) {
    await wait(restMs)
    // The first request of the rest is a sale the first time and a single trip the second.
    for (const side of open) {
      if (i % 2) await side.ping('first trip after a rest')
      await side.sell(i % 2 ? 'sale, second request after a rest' : 'sale, first request after a rest', side.clerks[0], i * 5, 3)
    }
  }
  const checks = {}
  for (const side of open) checks[side.name] = await side.check()
  const probes = {}
  if (free && !capped()) {
    const side = await openSide({ ...free, password, runId: `${runId}f`, records, began, beside: open[0] })
    for (let i = 0; i < counts.freeSale; i += 1) await side.sell('sale, 3 lines', side.clerks[0], i * 3, 3)
    for (let i = 0; i < counts.freeSearch; i += 1) await side.search(searchText(i))
    for (let i = 0; i < counts.freeStockIn; i += 1) await side.stockIn(i)
    const day = (back) => new Date(Date.now() + 7 * 3600e3 - back * 86400e3).toISOString().slice(0, 10)
    for (let i = 0; i < counts.freePage; i += 1) {
      await side.page('dashboard, today', `/api/dashboard?startDate=${day(0)}&endDate=${day(0)}`)
      await side.page('dashboard, 365 days', `/api/dashboard?startDate=${day(364)}&endDate=${day(0)}`)
      await side.page('sales list, 30 days', `/api/sales?page=1&limit=20&startDate=${day(29)}&endDate=${day(0)}`)
      await side.page('report by product, 365 days', `/api/reports/grouped?startDate=${day(364)}&endDate=${day(0)}&by=product`)
      await side.page('bell', '/api/notifications/summary')
    }
    for (const way of ['http', 'socket']) probes[way] = await side.probe(way, counts.probe)
    // Last: of all measured requests of the app it makes the most calls.
    await side.closeShift()
    checks[side.name] = await side.check()
  } else notMeasured.push('the Free limits')
  const names = [...sides.map((one) => one.name), ...(checks[free?.name] ? [free.name] : [])]
  const result = { sides: names, records, checks, probes, rows: spent(), notMeasured }
  say(textOf(result))
  return result
}

const outside = (record) => record.trace.map((trip) => trip[TRIP.ms] - trip[TRIP.database])
/** Reckoned, not measured, and for Turso only (on D1 the reads overlap): what a sale would take with its first three reads in one trip and what comes after the saving behind the answer, but for the one question whether it was saved. */
function shorterSale(record) {
  const trace = record.trace
  const saving = trace.findIndex((trip) => trip[TRIP.written] > 20)
  if (saving < 4 || trace.length < saving + 3 || trace.slice(0, 3).some((trip) => trip[TRIP.statements] !== 1)) return null
  const saved = trace.slice(1, 3).reduce((sum, trip) => sum + trip[TRIP.ms] - trip[TRIP.database], 0) + trace.slice(saving + 2).reduce((sum, trip) => sum + trip[TRIP.ms], 0)
  return { ms: record.ms - saved, trips: record.trips - 2 - (trace.length - saving - 2) }
}

function textOf(result) {
  const lines = []
  const good = (side, label) => result.records.filter((one) => one.side === side && one.label === label && one.ok)
  const labels = [...new Set(result.records.map((one) => one.label))].filter((label) => label !== 'setup')
  const three = (values) => { const s = summary(values); return `${whole(s.median)} / ${whole(s.p95)} / ${whole(s.max)}` }
  lines.push('request | side | answered | Worker ms median / 95 / max | trips median / 95 / max | database ms median / 95 / max | outside the database, ms a trip | refused')
  for (const label of labels) for (const side of result.sides) {
    if (!result.records.some((one) => one.side === side && one.label === label)) continue
    const some = good(side, label)
    const refused = {}
    for (const one of result.records) if (one.side === side && one.label === label && !one.ok) refused[one.code] = (refused[one.code] ?? 0) + 1
    lines.push(`${label} | ${side} | ${some.length} | ${three(some.map((one) => one.ms))} | ${three(some.map((one) => one.trips))} | ${three(some.map((one) => one.databaseMs))} | ${three(some.flatMap(outside))} | ${Object.entries(refused).map(([code, n]) => `${n} x ${code}`).join(', ') || 'none'}`)
  }
  for (const [label, [median, p95]] of Object.entries(LIVE)) for (const side of result.sides) {
    const s = summary(good(side, label).map((one) => one.ms))
    lines.push(`live shop: ${label}, ${side}: median ${whole(s.median)} (live ${median}), 95 of 100 ${whole(s.p95)} (live ${p95}) -> ${s.median === null ? 'not measured' : s.median <= median && s.p95 <= p95 ? 'not worse' : 'WORSE'}`)
  }
  for (const side of result.sides) {
    const mine = result.records.filter((one) => one.side === side)
    const places = [...new Set(mine.map((one) => one.place).filter(Boolean))].join(' ') || 'not known'
    const copies = new Set(mine.map((one) => one.copy?.id).filter(Boolean))
    const first = mine.filter((one) => one.copy?.request === 1)
    lines.push(`${side}: the Worker stood in ${places} (Cloudflare says ${[...new Set(mine.map((one) => one.placement).filter(Boolean))].join(' ') || 'nothing'}); ${copies.size} copies of it; first requests of a copy: ${first.length}, trips ${three(first.map((one) => one.trips))}, ms ${three(first.map((one) => one.ms))}`)
    const chains = good(side, 'ten trips in one request')
    lines.push(`${side}: outside the database, first trip of a request ${three(chains.map((one) => outside(one)[0]))}, the nine after it ${three(chains.flatMap((one) => outside(one).slice(1)))}`)
    const sales = good(side, 'sale, 3 lines')
    const usual = summary(sales.map((one) => one.trips)).median
    const normal = new Map()
    for (const one of sales.filter((sale) => sale.trips === usual)) for (const trip of one.trace) normal.set(trip[TRIP.sql], true)
    const extra = new Map()
    const longer = sales.filter((sale) => sale.trips > usual + 1)
    for (const one of longer) for (const trip of one.trace) if (!normal.has(trip[TRIP.sql])) extra.set(trip[TRIP.sql], (extra.get(trip[TRIP.sql]) ?? 0) + 1)
    lines.push(`${side}: sales with more than ${usual === null ? '-' : usual + 1} trips: ${longer.length}, of them the first request of a copy: ${longer.filter((one) => one.copy?.request === 1).length}`)
    for (const [sql, n] of [...extra].sort((a, b) => b[1] - a[1]).slice(0, 12)) lines.push(`  extra ${n} x ${sql}`)
    const short = side === result.sides[0] ? sales.map(shorterSale).filter(Boolean) : []
    if (short.length) lines.push(`${side}: sale with the first three reads together and the last ones after the answer, reckoned from ${short.length} sales: ms ${three(short.map((one) => one.ms))}, trips ${three(short.map((one) => one.trips))}`)
    for (const one of [...sales].sort((a, b) => b.ms - a.ms).slice(0, 10)) {
      lines.push(`${side}: slow sale at minute ${(one.at / 60000).toFixed(1)}: ${one.ms} ms, copy ${one.copy?.id} request ${one.copy?.request}, trips (begins, ms, of it database, statements): ${one.trace.map((trip) => `${trip[TRIP.at]}:${trip[TRIP.ms]}/${Math.round(trip[TRIP.database])}/${trip[TRIP.statements]}`).join(' ')}`)
    }
    const minutes = new Map()
    for (const one of sales) { const minute = Math.floor(one.at / 60000); minutes.set(minute, [...(minutes.get(minute) ?? []), one.ms]) }
    lines.push(`${side}: sales by minute, median / 95 / max: ${[...minutes].map(([minute, values]) => `${minute}: ${three(values)}`).join('; ')}`)
    const check = result.checks[side]
    lines.push(`${side}: Fast Stock In of 24 lines: ${check.stockIns.map((one) => `${one.requests} requests, ${one.ms} ms in all${one.left ? `, ${one.left} lines NOT saved` : ''}`).join('; ')}`)
    lines.push(`${side}: ${check.saved} sales answered as saved, ${check.lost} lost, ${check.doubled} doubled, ${check.notAnswered} saved but not answered; stock off by ${check.stockOff.join(' / ')} (branch / lots / products); ${check.productsApart} products where branch and lots differ`)
  }
  for (const [way, one] of Object.entries(result.probes)) lines.push(`Free limits, ${way === 'http' ? 'plain requests' : 'one kept WebSocket'}: ${one?.ms ? `${one.ms.length} of ${one.asked} questions answered in one request${one.stopped ? `, then: ${masked(one.stopped)}` : ''}; ms each ${three(one.ms)}` : 'the request itself was refused'}`)
  lines.push(`Turso rows of the measuring alone: ${result.rows.read} read, ${result.rows.written} written${result.notMeasured.length ? `; not measured: ${result.notMeasured.join('; ')}` : ''}`)
  return lines.join('\n')
}

/** `send` over HTTP to a deployed Worker. */
function httpSend(base, speedKey, origin) {
  return async (method, url, { body, cookie, deviceId } = {}) => {
    const response = await fetch(`${base}${url}`, { method, redirect: 'manual', signal: AbortSignal.timeout(120_000),
      headers: { 'x-speed-key': speedKey, 'x-speed-trips': 'yes', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', origin, ...(cookie ? { cookie } : {}), ...(deviceId ? { 'x-device-id': deviceId } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) }).catch(() => null)
    if (!response) return { status: 0, json: { code: 'no_answer' }, speed: [0, 0, 0, 0, 0], trips: [], cookies: '' }
    return answerOf(response)
  }
}

/**
 * A new address needs a while to answer the same everywhere, so both questions are repeated: with this run's key SELECT 1
 * is one trip (one row each time), with a wrong key there is nothing. Only an answer of the app to the wrong key ends at once.
 */
async function started(ping, key, { tries = 24, pause = 5000 } = {}) {
  const until = async (ask, good) => {
    let answer
    for (let i = 0; i < tries; i += 1) {
      answer = await ask()
      if (good(answer)) return { good: true, answer }
      await new Promise((resolve) => setTimeout(resolve, pause))
    }
    return { good: false, answer }
  }
  const said = (answer) => `${answer.status} ${answer.json ? codeText(answer.json.code) : `"${masked(answer.words ?? '').slice(0, 60)}"`}`
  const mine = await until(() => ping(key), (answer) => answer.status === 200 && answer.speed[0] === 1)
  if (!mine.good) throw new Error(`the Worker does not reach the database: ${said(mine.answer)}`)
  const wrong = await until(() => ping('wrong'), (answer) => {
    if (answer.metered) throw new Error(`the Worker answers without the key of this run: ${said(answer)}`)
    return answer.status === 404
  })
  if (!wrong.good) throw new Error(`a wrong key is not answered with 404 but: ${said(wrong.answer)}`)
  console.log('the Worker answers with its key alone and reaches the database')
}

async function answerOf(response) {
  const text = await response.text()
  const parsed = (value) => { try { return JSON.parse(value) } catch { return null } }
  let json = parsed(text)
  let trips = []
  let copy
  let place
  // With the trips asked for, the app's own answer is inside (entry.ts).
  if (json && typeof json.answer === 'string' && Array.isArray(json.trips)) ({ trips, copy, place } = json), json = parsed(json.answer)
  const speed = String(response.headers.get('x-speed') || '0,0,0,0,0').split(',').map(Number)
  const metered = response.headers.has('x-speed') // set behind the key only
  const cookies = (response.headers.getSetCookie?.() ?? []).map((one) => one.split(';')[0]).join('; ')
  return { status: response.status, json, words: text.replace(/<[^>]*>|\s+/g, ' ').trim().slice(0, 200), speed, metered, cookies, trips, copy, place, placement: response.headers.get('cf-placement') ?? undefined }
}

/** The filled shop to the D1, step by step; the Worker on Turso does it with the app's own way back. */
async function copyToD1(send, { say = console.log, tries = 400, readCap = COPY_READ_CAP, forMs = COPY_MS } = {}) {
  const rows = { read: 0, written: 0 }
  const counted = async (action) => {
    const answer = await send('POST', `/__speed/copy/${action}`)
    rows.read += answer.speed[1]
    rows.written += answer.speed[2]
    return answer
  }
  const ask = async (action) => {
    if (rows.read >= readCap) throw new Error(`the copy to D1 stopped at ${action}: its row cap is reached`)
    const answer = await counted(action)
    if (answer.status !== 200) throw new Error(`the copy to D1 stopped at ${action}: ${answer.status} ${codeText(answer.json?.code)}`)
    return answer.json
  }
  const began = Date.now()
  let job
  try {
    await ask('create')
    let outcome = 'more', said
    for (let i = 0; i < tries && outcome === 'more' && Date.now() - began < forMs; i += 1) ({ outcome, said } = await ask('step'))
    job = await ask('job')
    const { code, phase, table, page } = job.failure ?? {}
    if (outcome !== 'verified') throw Object.assign(new Error(`the copy to D1 ended as ${codeText(outcome)}: ${codeText(code)}, phase ${codeText(phase ?? job.phase)}, table ${codeText(table)}, page ${Number(page) || 0}`), { said })
  } catch (error) {
    // The shop on Turso is closed for the copy; it must sell again to be measured alone.
    await counted('open').catch(() => null)
    throw Object.assign(error, { rows })
  }
  await ask('open')
  say(`the shop is on D1: ${job.tables.length} tables, ${job.tables.reduce((sum, table) => sum + table.rows, 0)} rows, ${job.figures.filter((figure) => figure.same).length} of ${job.figures.length} figures equal, ${Math.round((Date.now() - began) / 1000)} s; ${rows.read} rows read and ${rows.written} written on Turso`)
  return { ...job, rows }
}

/** The rows of the copy, and why it failed if it did: Turso is then measured without the D1. */
async function copyResult(send, options) {
  try {
    return (await copyToD1(send, options)).rows
  } catch (error) {
    const why = [String(error.message).replace(/\w+:\/\/\S+/g, '[address]'), error.said && masked(String(error.said))].filter(Boolean).join('. ').replace(/\s+/g, ' ')
    return { ...error.rows, failed: why.slice(0, 600) }
  }
}

async function main() {
  const folder = process.env.SPEED_RESULTS_DIR
  const { SPEED_KEY: speedKey, SPEED_PASSWORD: password } = process.env
  const [turso, d1, free] = [['Turso', process.env.SPEED_URL], ['D1', process.env.SPEED_D1_URL], ['Turso, Free limits', process.env.SPEED_FREE_URL]].map(([name, url]) => {
    if (!url && name.endsWith('limits')) return undefined
    const base = String(url || '').replace(/\/+$/, '')
    if (!base || !speedKey || !password) throw new Error('SPEED_URL, SPEED_D1_URL, SPEED_KEY and SPEED_PASSWORD are needed')
    const host = new URL(base)
    const origin = `${host.protocol}//admin.${host.host}`
    return { name, base, origin, send: httpSend(base, speedKey, origin) }
  })
  const sides = [turso, d1]
  if (process.argv[2] === 'start') {
    for (const { name, base, origin } of [...sides, free].filter(Boolean)) { console.log(name); await started((key) => httpSend(base, key, origin)('GET', '/__speed/ping'), speedKey) }
    return
  }
  const copied = path.join(folder, 'speed-copy.json')
  if (process.argv[2] === 'copy') {
    const done = await copyResult(turso.send)
    if (done.failed) console.log(`::warning::${done.failed}; ${done.read} rows read and ${done.written} written on Turso`)
    return fs.writeFileSync(copied, JSON.stringify(done))
  }
  const filledAt = fs.statSync(process.env.SPEED_FILLED).mtimeMs
  // The run's caps cover filling the test database and the copy too: what those read and wrote is taken off.
  const copyRows = JSON.parse(fs.readFileSync(copied, 'utf8'))
  const filled = JSON.parse(fs.readFileSync(process.env.SPEED_FILLED, 'utf8')).report.totals
  const caps = { read: CAPS.read - filled.rowsRead - filled.chargedRead - copyRows.read, written: CAPS.written - filled.rowsWritten - filled.chargedWritten - copyRows.written }
  console.log(`waiting ${Math.max(0, Math.round((filledAt + SETTLE_MS - Date.now()) / 1000))} s, until Turso has been left alone for 20 minutes`)
  await wait(filledAt + SETTLE_MS - Date.now())
  const result = await measure({ sides: copyRows.failed ? [turso] : sides, free, password, caps })
  if (copyRows.failed) {
    // The figures of Turso are kept, and the run still ends red.
    result.notMeasured.push(`the D1, because ${copyRows.failed}`)
    process.exitCode = 1
  }
  fs.writeFileSync(path.join(folder, 'speed.json'), JSON.stringify(result))
  fs.writeFileSync(path.join(folder, 'speed.txt'), `${textOf(result)}\n`)
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\`\`\`\n${textOf(result)}\n\`\`\`\n`)
}

module.exports = { measure, copyToD1, copyResult, started, answerOf, COUNTS, CAPS }

// A message of fetch could carry the address, so only the message of our own checks is printed.
if (require.main === module) main().catch((error) => { console.log(`stopped: ${String(error.message).split('\n')[0].replace(/https?:\/\/\S+/g, '[address]').slice(0, 200)}`); process.exitCode = 1 })
