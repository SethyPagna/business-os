// Turso only (selectBackend.ts wraps its driver). Each call to Turso is one round trip and one of the request's subrequests, so
// reads asked for in the same turn of one request are sent as one. A write or a batch is never grouped, and sends the reads asked
// before it first. The queue belongs to the request: Workers forbid one request using another's I/O, so with no request scope
// (queue, cron, Durable Object) nothing is grouped.

import { AsyncLocalStorage } from 'node:async_hooks'
import { isReadOnlySql } from './d1Facade'
import type { CallOptions, SqlDriver, Stmt, StmtResult } from './driver'
import { SqlError } from './errors'
import { LIBSQL_DEFAULT_TIMEOUT_MS } from './libsqlDriver'

// Keeps one request body and its answer small.
const MAX_PER_TRIP = 50
// A Worker holds 6 connections open at once; a read sent beyond that would spend its time limit waiting for one.
const ALONE_AT_ONCE = 6

// Failures that the company in the trip can cause: the time limit and a lost answer (network), and the size (too_large).
const sharedFailure = (outcome: StmtResult | SqlError): boolean => outcome instanceof SqlError && (outcome.code === 'network' || outcome.code === 'too_large')

interface Waiting {
  stmt: Stmt
  options: CallOptions | undefined
  resolve(outcome: StmtResult | SqlError): void
  reject(error: unknown): void
}

const scope = new AsyncLocalStorage<WeakMap<SqlDriver, Waiting[]>>()

export function withReadTrips<T>(run: () => T): T {
  return scope.run(new WeakMap(), run)
}

export function coalesceReads(driver: SqlDriver, limitMs = LIBSQL_DEFAULT_TIMEOUT_MS): SqlDriver {
  // Each failed read of a shared trip, alone, once, six at once: a place that comes free takes the next read. Only reads are
  // ever queued, so no write can be repeated here. They share one time limit. Until one is answered only six are sent: a
  // database that answers none of them is silent, and is not waited for read by read.
  const sendAlone = (failed: Array<{ one: Waiting; outcome: SqlError }>, limit: number) => new Promise<void>((done) => {
    const deadline = performance.now() + limit
    // lib/db.ts must not repeat these: the read was asked twice, or the time for asking it is spent.
    const spent = (outcome: StmtResult | SqlError) => (sharedFailure(outcome) ? Object.assign(outcome as SqlError, { waited: true }) : outcome)
    let next = 0
    let open = 0
    let answered = false
    const fill = () => {
      while (open < ALONE_AT_ONCE && next < failed.length && (answered || next < ALONE_AT_ONCE)) {
        const left = deadline - performance.now()
        if (left <= 0) break
        const { one } = failed[next++]
        open += 1
        driver.independent([one.stmt], { ...one.options, timeoutMs: Math.min(one.options?.timeoutMs ?? left, left) }).then(
          ([outcome]) => {
            if (!(outcome instanceof SqlError && outcome.code === 'network')) answered = true
            one.resolve(spent(outcome))
          },
          (error) => one.reject(error),
        ).then(() => {
          open -= 1
          fill()
        })
      }
      if (open > 0) return
      failed.slice(next).forEach(({ one, outcome }) => one.resolve(spent(outcome)))
      next = failed.length
      done()
    }
    fill()
  })
  const send = async (waiting: Waiting[]) => {
    if (waiting.length === 0) return
    const trip = waiting.splice(0)
    // Every caller's limit holds, so the shortest one does.
    const limits = trip.map((one) => one.options?.timeoutMs).filter((limit): limit is number => limit !== undefined)
    try {
      const limit = limits.length ? Math.min(...limits) : undefined
      const outcomes = await driver.independent(trip.map((one) => one.stmt), limit === undefined ? undefined : { timeoutMs: limit })
      const failed: Array<{ one: Waiting; outcome: SqlError }> = []
      trip.forEach((one, index) => {
        const outcome = outcomes[index]
        if (trip.length > 1 && sharedFailure(outcome)) failed.push({ one, outcome: outcome as SqlError })
        else one.resolve(outcome)
      })
      await sendAlone(failed, Math.min(limitMs, ...limits))
    } catch (error) {
      trip.forEach((one) => one.reject(error))
    }
  }
  const flush = () => {
    const waiting = scope.getStore()?.get(wrapped)
    if (waiting) void send(waiting)
  }
  const wrapped: SqlDriver = {
    kind: driver.kind,
    async independent(stmts, options) {
      const queues = scope.getStore()
      if (!queues || stmts.length !== 1 || !isReadOnlySql(stmts[0].sql)) {
        flush()
        return driver.independent(stmts, options)
      }
      let waiting = queues.get(wrapped)
      if (!waiting) queues.set(wrapped, (waiting = []))
      const queue = waiting
      const outcome = new Promise<StmtResult | SqlError>((resolve, reject) => queue.push({ stmt: stmts[0], options, resolve, reject }))
      // A timer, not a microtask: reads asked a few awaits later in the same turn still join.
      if (queue.length === 1) setTimeout(() => void send(queue), 0)
      else if (queue.length >= MAX_PER_TRIP) void send(queue)
      return [await outcome]
    },
    atomic(stmts, options) {
      flush()
      return driver.atomic(stmts, options)
    },
  }
  return wrapped
}
