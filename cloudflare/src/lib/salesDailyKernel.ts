import type { Env } from '../index'
import { ReportMoneyPrecisionError } from './reportMoneyPrecision'
import { readSalesReportSnapshot, type SalesReportSnapshot } from './salesAnalytics'
import { dayPayloadsFromSnapshot, salesDailyBusinessDay, salesDailyUnreadableDayScope } from './salesDailyPayload'
import { SALES_DAILY_KERNEL_VERSION, SALES_DAILY_PAYLOAD_VERSION, type SalesDailyComputed, type SalesDailyPayload } from './salesDailyTotals'

// The seam between the stored-daily-totals cron (lib/salesDailyCron.ts) and the report kernel (lib/salesAnalytics.ts).
//
// computeDays is the kernel's own bounded read of the RAW records for the named business dates: ONE read of the unchanged reader (readSalesReportSnapshot) per run of
// consecutive dates (the same pagers and refusals as a request), folded by lib/salesDailyPayload.ts into one payload per date and branch. It never finishes a figure:
// the non-additive steps run after a reader has summed days. A date the kernel refuses (unsupported money rows, too many rows) comes back with the kernel's own refusal
// code and no payload. '' names the sales whose created_at is NULL or unreadable (read through a scope, never an all-time walk).
// A read that failed for a reason of the moment (snapshot_changed, maintenance_restore) returns NO entry for its dates: the cron leaves them claimed and takes them again.
export interface SalesDailyKernel {
  /** Must equal SALES_DAILY_KERNEL_VERSION; a cron that finds them apart refuses to store anything. */
  readonly version: number
  computeDays(env: Env, days: readonly string[]): Promise<ReadonlyMap<string, SalesDailyComputed>>
}

const OWN_REFUSAL = Object.freeze({ dayMismatch: 'sales_daily_day_mismatch', precision: 'sales_daily_precision_unavailable' } as const)
const TRANSIENT = new Set(['snapshot_changed', 'maintenance_restore'])
const DAY_MS = 86_400_000
const EMPTY: SalesDailyPayload = Object.freeze({ v: SALES_DAILY_PAYLOAD_VERSION, branches: Object.freeze({}) }) as SalesDailyPayload
/** What a day gets when building its payload threw a bug of ours: a payload the storage rules refuse, so the cron isolates the day (dirty, counted, backed off, alerted). */
const UNSTORABLE = Object.freeze({ v: -1, branches: Object.freeze({}) }) as unknown as SalesDailyPayload

/** The runs of consecutive dates among `days` (sorted, unique); '' is a run of its own. */
function runsOf(days: readonly string[]): string[][] {
  const runs: string[][] = []
  for (const day of days) {
    const last = runs[runs.length - 1]
    if (last && day !== '' && last[0] !== '' && Date.parse(`${day}T00:00:00Z`) - Date.parse(`${last[last.length - 1]}T00:00:00Z`) === DAY_MS) last.push(day)
    else runs.push([day])
  }
  return runs
}

/** The same environment with every D1 call (a statement run, a batch) counted: what the visit's query budget is charged. */
function countD1Calls(env: Env): { env: Env; calls: () => number } {
  let calls = 0
  const statement = (inner: object): object => new Proxy(inner, { get: (target, prop) => {
    const value = Reflect.get(target, prop, target)
    if (typeof value !== 'function') return value
    if (prop === 'bind') return (...args: unknown[]) => statement(value.apply(target, args))
    if (prop === 'all' || prop === 'first' || prop === 'run' || prop === 'raw' || prop === 'get') return (...args: unknown[]) => { calls += 1; return value.apply(target, args) }
    return value.bind(target)
  } })
  const database = new Proxy(env.DB as unknown as object, { get: (target, prop) => {
    const value = Reflect.get(target, prop, target)
    if (typeof value !== 'function') return value
    if (prop === 'prepare') return (sql: string) => statement(value.call(target, sql))
    if (prop === 'batch') return (...args: unknown[]) => { calls += 1; return value.apply(target, args) }
    return value.bind(target)
  } })
  return { env: Object.create(env, { DB: { value: database } }) as Env, calls: () => calls }
}

const rowsOf = (payload: SalesDailyPayload): number => Object.values(payload.branches).reduce((sum, branch) => sum + (Number((branch as { rows?: unknown }).rows) || 0), 0)

async function readRun(env: Env, run: readonly string[]): Promise<SalesReportSnapshot> {
  return run[0] === ''
    ? readSalesReportSnapshot(env, {}, false, salesDailyUnreadableDayScope)
    : readSalesReportSnapshot(env, { startDate: run[0], endDate: run[run.length - 1] })
}

/** A run's days -> their payloads, or a refusal for all of them; null when the read failed for a reason of the moment. */
async function computeRun(env: Env, run: readonly string[]): Promise<Map<string, SalesDailyComputed> | null> {
  const out = new Map<string, SalesDailyComputed>()
  const refuseAll = (refusal: string) => { for (const day of run) out.set(day, { payload: EMPTY, sourceRows: 0, refusal }); return out }
  let snapshot: SalesReportSnapshot
  let payloads: Map<string, SalesDailyPayload>
  try {
    snapshot = await readRun(env, run)
    const unreadable = run[0] === ''
    const known = new Set(run)
    if ([...snapshot.sales, ...snapshot.voidSales].some((sale) => !unreadable && !known.has(salesDailyBusinessDay(sale.created_at)))) return refuseAll(OWN_REFUSAL.dayMismatch)
    const legacy = snapshot.sales.some((sale) => Number(sale.money_precision_version) === 0) || snapshot.returns.some((row) => Number(row.money_precision_version) === 0)
    if (snapshot.precision_mode !== 'canonical_v1' && !legacy) return refuseAll(OWN_REFUSAL.precision)
    try { payloads = dayPayloadsFromSnapshot(snapshot, unreadable ? () => '' : undefined) } catch (error) {
      if (error instanceof ReportMoneyPrecisionError) throw error
      console.error('[sales_daily] building a day payload failed', error)
      for (const day of run) out.set(day, { payload: UNSTORABLE, sourceRows: 0, refusal: null })
      return out
    }
  } catch (error) {
    if (!(error instanceof ReportMoneyPrecisionError)) throw error
    if (TRANSIENT.has(error.code)) return null
    if (run.length > 1) {
      for (const day of run) { const single = await computeRun(env, [day]); if (single) for (const [key, value] of single) out.set(key, value) }
      return out
    }
    return refuseAll(error.code)
  }
  for (const day of run) {
    const payload = payloads.get(day) ?? EMPTY
    out.set(day, { payload, sourceRows: rowsOf(payload), refusal: null })
  }
  return out
}

async function computeDays(env: Env, days: readonly string[]): Promise<ReadonlyMap<string, SalesDailyComputed>> {
  const counted = countD1Calls(env)
  const out = new Map<string, SalesDailyComputed>()
  for (const run of runsOf([...new Set(days)].sort())) {
    const part = await computeRun(counted.env, run)
    if (part) for (const [day, value] of part) out.set(day, value)
  }
  const total = counted.calls()
  const share = out.size ? Math.floor(total / out.size) : 0
  let rest = out.size ? total - share * out.size : 0
  for (const [day, value] of out) { out.set(day, { ...value, queries: share + (rest > 0 ? 1 : 0) }); if (rest > 0) rest -= 1 }
  return out
}

const KERNEL: SalesDailyKernel = Object.freeze({ version: SALES_DAILY_KERNEL_VERSION, computeDays })

export function getSalesDailyKernel(): SalesDailyKernel | null {
  return KERNEL
}
