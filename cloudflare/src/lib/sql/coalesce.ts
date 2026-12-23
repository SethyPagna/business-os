// Turso only (selectBackend.ts wraps its driver). Each call to Turso is one round trip and one of the request's subrequests, so
// reads asked for in the same turn of one request are sent as one. A write or a batch is never grouped, and sends the reads asked
// before it first. The queue belongs to the request: Workers forbid one request using another's I/O, so with no request scope
// (queue, cron, Durable Object) nothing is grouped.

import { AsyncLocalStorage } from 'node:async_hooks'
import { isReadOnlySql } from './d1Facade'
import type { CallOptions, SqlDriver, Stmt, StmtResult } from './driver'
import type { SqlError } from './errors'

// Keeps one request body and its answer small.
const MAX_PER_TRIP = 50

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

export function coalesceReads(driver: SqlDriver): SqlDriver {
  const send = async (waiting: Waiting[]) => {
    if (waiting.length === 0) return
    const trip = waiting.splice(0)
    // Every caller's limit holds, so the shortest one does.
    const limits = trip.map((one) => one.options?.timeoutMs).filter((limit): limit is number => limit !== undefined)
    try {
      const outcomes = await driver.independent(trip.map((one) => one.stmt), limits.length ? { timeoutMs: Math.min(...limits) } : undefined)
      trip.forEach((one, index) => one.resolve(outcomes[index]))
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
