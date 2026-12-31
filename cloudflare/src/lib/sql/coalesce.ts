// Turso only (selectBackend.ts wraps its driver). Each call to Turso is one round trip and one of the request's subrequests, so
// reads asked for in the same turn of one request are sent as one. A write or a batch is never grouped, and sends the reads asked
// before it first. The queue belongs to the request: Workers forbid one request using another's I/O, so with no request scope
// (queue, cron, Durable Object) nothing is grouped.
// Writes are sent one by one, except inside runWithWriteTrips, which a route opens for tasks that cannot touch each other.

import { AsyncLocalStorage } from 'node:async_hooks'
import { isReadOnlySql } from './d1Facade'
import { type AtomicOptions, type CallOptions, type SqlDriver, type Stmt, type StmtResult, isWriteSql } from './driver'
import { SqlError } from './errors'
import { type LibsqlDriver, LIBSQL_DEFAULT_TIMEOUT_MS } from './libsqlDriver'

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

interface WaitingWrite {
  task: number
  driver: LibsqlDriver
  stmts: Stmt[]
  options: AtomicOptions | undefined
  beforeSend(): void
  resolve(outcome: StmtResult[] | SqlError): void
  reject(error: unknown): void
}

interface WriteGroup {
  running: Set<number>
  waiting: WaitingWrite[]
  check?: ReturnType<typeof setTimeout>
  stall?: ReturnType<typeof setTimeout>
}

const writeScope = new AsyncLocalStorage<{ group: WriteGroup; task: number }>()

// A task that waits for something another task's held write will deliver would never come to a write of its own.
const STALL_MS = 1_000

async function sendWrites(writes: WaitingWrite[]) {
  try {
    writes[0].beforeSend()
    const outcomes = await writes[0].driver.atomicEach(writes.map(({ stmts, options }) => ({ stmts, options })))
    writes.forEach((write, index) => write.resolve(outcomes[index]))
  } catch (error) {
    writes.forEach((write) => write.reject(error))
  }
}

// The held writes leave when every running task waits for one, in the order of the tasks. Single statements go first, so the
// stock transactions of all tasks leave together whatever each task had to write before its own.
function release(group: WriteGroup, stalled = false) {
  if (group.waiting.length === 0) return
  if (!stalled) {
    const parked = new Set(group.waiting.map((write) => write.task))
    if ([...group.running].some((task) => !parked.has(task))) return
  }
  clearTimeout(group.stall ?? null)
  const singles = group.waiting.filter((write) => write.stmts.length === 1)
  const leaving = singles.length ? singles : group.waiting
  group.waiting = group.waiting.filter((write) => !leaving.includes(write))
  void sendWrites(leaving.sort((a, b) => a.task - b.task))
  if (group.waiting.length) watch(group)
}

// A timer, not a microtask, as for reads: the other tasks reach their writes a few awaits later in the same turn.
function watch(group: WriteGroup) {
  clearTimeout(group.stall ?? null)
  group.stall = setTimeout(() => release(group, true), STALL_MS)
  group.check ??= setTimeout(() => {
    group.check = undefined
    release(group)
  }, 0)
}

/** Runs tasks that cannot touch each other at the same time; on Turso their writes share a trip and its transaction, each in its own savepoint. */
export async function runWithWriteTrips<T>(tasks: Array<() => Promise<T>>): Promise<T[]> {
  const group: WriteGroup = { running: new Set(tasks.map((_, index) => index)), waiting: [] }
  return Promise.all(tasks.map((task, index) => writeScope.run({ group, task: index }, async () => {
    try {
      return await task()
    } finally {
      group.running.delete(index)
      if (group.waiting.length) watch(group)
    }
  })))
}

// The route reaches this through a global hook, so it keeps its short import list for the tests that load it alone.
;(globalThis as unknown as Record<symbol, typeof runWithWriteTrips>)[Symbol.for('business-os.write-trips.v1')] = runWithWriteTrips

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
  // Undefined outside a write scope: the write is sent as it always is.
  const held = (stmts: Stmt[], options: AtomicOptions | undefined): Promise<StmtResult[] | SqlError> | undefined => {
    const scoped = writeScope.getStore()
    if (!scoped || !('atomicEach' in driver) || stmts.length === 0 || options?.readOnly === true) return undefined
    return new Promise((resolve, reject) => {
      scoped.group.waiting.push({ task: scoped.task, driver: driver as LibsqlDriver, stmts, options, beforeSend: flush, resolve, reject })
      watch(scoped.group)
    })
  }
  const wrapped: SqlDriver = {
    kind: driver.kind,
    async independent(stmts, options) {
      // A write alone commits by itself inside a transaction of its own, as the driver sends it (libsqlDriver.ts).
      const write = stmts.length === 1 && isWriteSql(stmts[0].sql) && !/^\s*pragma\b/i.test(stmts[0].sql) ? held(stmts, options) : undefined
      if (write) {
        const outcome = await write
        return outcome instanceof SqlError ? [outcome] : outcome
      }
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
      const write = held(stmts, options)
      if (write) {
        return write.then((outcome) => {
          if (outcome instanceof SqlError) throw outcome
          return outcome
        })
      }
      flush()
      return driver.atomic(stmts, options)
    },
  }
  return wrapped
}
