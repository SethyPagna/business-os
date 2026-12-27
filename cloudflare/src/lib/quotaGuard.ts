// Free-tier quota guard.
//
// Every Cloudflare product this app uses has a free ceiling, and they are not
// equally generous. The failure mode that matters is not "we got billed" --
// there is no billing on the free plan -- it is that an exhausted quota makes
// writes SILENTLY FAIL, and a silent failure in a cache-invalidation path
// serves stale data to a shop that thinks it is looking at live stock.
//
// Measured ceilings (per Cloudflare's free plan):
//
//   KV     100,000 reads/day  |  1,000 writes/day  |  1 GB  |  1 write/sec/key
//   D1     5,000,000 rows read/day  |  100,000 rows written/day  |  5 GB
//   R2     1,000,000 class A (write/list)/mo  |  10,000,000 class B (read)/mo
//          |  10 GB  |  egress free
//
// KV writes are by far the tightest: 1,000/day is two orders of magnitude
// below D1's, and this app calls bumpVersion (a KV write) on essentially
// every product, sale, inventory and branch mutation from 31 call sites. A
// moderately busy shop can exhaust a day's KV write budget before lunch, and
// the per-key limit of one write per second is reached sooner still, since
// every product mutation writes the SAME key.
//
// So this module does three things:
//   1. counts usage against the ceiling, in D1 (which has budget to spare)
//   2. exposes a SAFE ZONE well below the limit, so degradation starts while
//      there is still headroom rather than at the cliff edge
//   3. tells the caller which zone it is in, so the caller can choose a
//      fallback instead of just failing
//
// It deliberately does not track D1 itself. Tracking D1 writes would require
// a D1 write per D1 write, which is self-defeating; D1's own ceiling is
// generous enough relative to this app's volume that the scarce resources are
// the ones worth policing.

import type { Env } from '../index'
import { getDb } from './db'
import { recordAnalytics } from './analytics'
import { resolvePlanTier, type PlanTier } from './planTier'

export type QuotaResource = 'kv_write' | 'r2_class_a' | 'cf_images_transform' | 'cloudinary_transform'

export type QuotaZone =
  // Plenty of headroom -- proceed normally.
  | 'ok'
  // Past the safe zone. Non-essential work should start backing off.
  | 'warn'
  // Close to the ceiling. Only work that would cause incorrect behaviour if
  // skipped should still proceed.
  | 'critical'
  // At or past the ceiling. Nothing more may be spent this window.
  | 'exhausted'

type QuotaLimit = {
  /** Ceiling for the window. */
  limit: number
  /** 'day' resets at UTC midnight; 'month' on the 1st. */
  window: 'day' | 'month'
}

// Only KV writes are scoped to the WORKERS plan. The image/CDN ceilings
// below belong to their own products' plans (Cloudflare Images, Cloudinary)
// and do not move when the Worker is deployed from wrangler.free.toml, so
// they are shared verbatim between the two tables rather than duplicated
// with different numbers.
//
// This whole table used to be the FREE column, unconditionally -- on the
// paid account that has been live, bumpVersion started degrading at 700
// writes/day against a ceiling that plan does not have. That is the bug this
// split fixes; it is not only a free-plan feature.
const PLAN_INDEPENDENT_LIMITS = {
  r2_class_a: { limit: 1_000_000, window: 'month' },
  // Cloudflare Images free plan: 5,000 UNIQUE transformations/month, counted
  // per source+parameters. Exceeding it returns error 9422 and is never
  // charged, so this budget protects capability rather than money -- once
  // spent, no new size or format can be produced until the month rolls over.
  cf_images_transform: { limit: 5000, window: 'month' },
  // Cloudinary free plan: 25 credits/month, ~1,000 transformations per
  // credit. Tracked as transformations so the two providers are directly
  // comparable in the same units.
  cloudinary_transform: { limit: 25_000, window: 'month' },
} as const satisfies Record<Exclude<QuotaResource, 'kv_write'>, QuotaLimit>

const FREE_QUOTA_LIMITS: Record<QuotaResource, QuotaLimit> = {
  // Workers Free: 1,000 KV writes/day, account-wide.
  kv_write: { limit: 1000, window: 'day' },
  ...PLAN_INDEPENDENT_LIMITS,
}

const PAID_QUOTA_LIMITS: Record<QuotaResource, QuotaLimit> = {
  // Workers Paid: KV writes are billed per operation rather than capped at
  // a daily ceiling. A number is still carried (rather than Infinity) so
  // the zone maths, the stored counter and the admin readout all keep
  // working unchanged, and so runaway write amplification is still visible
  // in the doctor before it becomes an invoice. 1,000,000/day is three
  // orders of magnitude above this shop's observed volume.
  kv_write: { limit: 1_000_000, window: 'day' },
  ...PLAN_INDEPENDENT_LIMITS,
}

export const QUOTA_LIMITS_BY_TIER: Record<PlanTier, Record<QuotaResource, QuotaLimit>> = {
  free: FREE_QUOTA_LIMITS,
  paid: PAID_QUOTA_LIMITS,
}

function limitsFor(env: Env): Record<QuotaResource, QuotaLimit> {
  return QUOTA_LIMITS_BY_TIER[resolvePlanTier(env)]
}

// Deliberately conservative. The point of a safe zone is to change behaviour
// while there is still room to recover, not to confirm the wall after hitting
// it -- and usage is counted per isolate-batch, so the real figure can be
// slightly ahead of the recorded one.
const WARN_RATIO = 0.7
const CRITICAL_RATIO = 0.9

// Last zone reported per resource, isolate-local -- enough to collapse a
// storm of identical transitions without any shared state to coordinate.
const lastReportedZone = new Map<QuotaResource, QuotaZone>()

export function windowKeyFor(window: 'day' | 'month', now = new Date()): string {
  const iso = now.toISOString()
  return window === 'day' ? iso.slice(0, 10) : iso.slice(0, 7)
}

// Transformations held back from IMAGE work so video always has some.
//
// Video transcodes are far rarer than image ones but far more expensive to go
// without: an image that misses its optimisation pass is merely larger than
// ideal and gets picked up by the next sweep, whereas a video that cannot be
// processed is a feature that does not work. Left to compete freely, the
// scheduled image sweep would spend the whole month's allowance in its first
// day or two -- it has thousands of candidates and video has a handful.
//
// So image callers ask for the RESERVED zone, which treats the ceiling as
// (limit - reserve) and therefore reaches 'exhausted' early, leaving the
// remainder untouched for video.
const VIDEO_RESERVE: Partial<Record<QuotaResource, number>> = {
  cf_images_transform: 500,   // of 5,000
  cloudinary_transform: 2500, // of 25,000
}

/**
 * Zone as seen by a caller that must leave the video reserve alone.
 *
 * Same thresholds, applied against the reduced ceiling -- so an image sweep
 * backs off while the real quota still has room, and a video request later
 * that day still finds budget.
 */
export function reservedZoneFor(env: Env, resource: QuotaResource, used: number): QuotaZone {
  const { limit } = limitsFor(env)[resource]
  const reserve = VIDEO_RESERVE[resource] || 0
  return zoneFor(used, Math.max(1, limit - reserve))
}

export function zoneFor(used: number, limit: number): QuotaZone {
  if (limit <= 0) return 'ok'
  const ratio = used / limit
  if (ratio >= 1) return 'exhausted'
  if (ratio >= CRITICAL_RATIO) return 'critical'
  if (ratio >= WARN_RATIO) return 'warn'
  return 'ok'
}

export type QuotaStatus = {
  resource: QuotaResource
  used: number
  limit: number
  remaining: number
  zone: QuotaZone
  /** Zone for callers that must leave the video reserve untouched. */
  reservedZone: QuotaZone
  /** False once the ceiling is reached -- the caller must take its fallback. */
  allowed: boolean
}

function buildStatus(env: Env, resource: QuotaResource, used: number): QuotaStatus {
  const { limit } = limitsFor(env)[resource]
  const zone = zoneFor(used, limit)
  return {
    resource,
    used,
    limit,
    remaining: Math.max(0, limit - used),
    zone,
    // What an image caller should read: the same thresholds against a
    // ceiling reduced by the video reserve, so image work stops early and
    // leaves the remainder for video.
    reservedZone: reservedZoneFor(env, resource, used),
    allowed: zone !== 'exhausted',
  }
}

/**
 * A DAILY limit past 70% and past 90% is one Telegram message each a day (lib/systemAlarm.ts). Asked at every write above the
 * line: the alarm remembers by day what this isolate already said, and tries again after a message that could not be sent.
 * Its own trouble never changes the status the caller acts on.
 */
async function announceDailyLimit(env: Env, status: QuotaStatus, day: string): Promise<void> {
  try {
    const { raiseSystemAlarmLater } = await import('./systemAlarm')
    await raiseSystemAlarmLater(env, {
      kind: 'limit', what: 'cache', zone: status.zone === 'warn' ? 'warn' : 'critical', percent: (status.used / status.limit) * 100, day,
    })
  } catch (error) {
    console.warn('[quota] the limit warning was not raised', String((error as Error)?.message || error).slice(0, 160))
  }
}

/**
 * Records `amount` units of `resource` and returns the resulting status.
 *
 * Counting is best-effort on purpose: if the counter itself fails, the answer
 * is "allowed", not "blocked". A guard that takes the app down when its own
 * bookkeeping breaks is worse than the quota it was protecting against --
 * the whole point is to degrade gracefully, and refusing everything because
 * a COUNT query failed is the opposite of that.
 */
export async function consumeQuota(env: Env, resource: QuotaResource, amount = 1): Promise<QuotaStatus> {
  // P4-4a: on the paid tier, kv_write's ceiling (1,000,000/day, see
  // PAID_QUOTA_LIMITS above) protects nothing this shop's volume can reach --
  // it exists only so the zone maths/stored counter/admin readout keep
  // working uniformly. Spending a D1 round trip on every version bump (31
  // call sites) to compute a status that can only ever come back 'ok' is
  // exactly the "roundabout for no reason" this program exists to remove, so
  // paid-tier kv_write skips the counter entirely. Every OTHER resource
  // (r2_class_a, cf_images_transform, cloudinary_transform) shares the SAME
  // ceiling on both tiers via PLAN_INDEPENDENT_LIMITS and still needs real
  // tracking regardless of tier.
  if (resource === 'kv_write' && resolvePlanTier(env) === 'paid') {
    return { ...buildStatus(env, resource, 0), zone: 'ok', reservedZone: 'ok', allowed: true }
  }
  const { window } = limitsFor(env)[resource]
  const windowKey = windowKeyFor(window)
  try {
    const db = getDb(env)
    // RETURNING folds the write and the read-back into ONE round trip instead
    // of two -- the row this UPSERT just wrote/updated is exactly the row the
    // old code re-SELECTed afterward by the same (resource, window_key) key.
    const row = await db.prepare(`
      INSERT INTO quota_usage (resource, window_key, used, updated_at)
      VALUES (@resource, @windowKey, @amount, CURRENT_TIMESTAMP)
      ON CONFLICT(resource, window_key)
      DO UPDATE SET used = used + @amount, updated_at = CURRENT_TIMESTAMP
      RETURNING used
    `).get<{ used: number }>({ resource, windowKey, amount })
    const status = buildStatus(env, resource, Number(row?.used || 0))
    // Only the moment a zone CHANGES, not every consumption. The point is to
    // be able to answer "when did we start running out" without writing a
    // data point on every mutation -- and Analytics Engine is the only store
    // here where recording it does not itself consume a scarce budget.
    if (status.zone !== 'ok' && status.zone !== lastReportedZone.get(resource)) {
      lastReportedZone.set(resource, status.zone)
      recordAnalytics(env, {
        kind: 'quota_zone',
        labels: [resource, status.zone, windowKey],
        values: [status.used, status.limit],
      })
    }
    if (status.zone !== 'ok' && resource === 'kv_write') await announceDailyLimit(env, status, windowKey)
    return status
  } catch {
    return { ...buildStatus(env, resource, 0), zone: 'ok', allowed: true }
  }
}

/** Reads current usage without recording any. */
export async function readQuota(env: Env, resource: QuotaResource): Promise<QuotaStatus> {
  const { window } = limitsFor(env)[resource]
  try {
    const db = getDb(env)
    const row = await db
      .prepare(`SELECT used FROM quota_usage WHERE resource = @resource AND window_key = @windowKey`)
      .get<{ used: number }>({ resource, windowKey: windowKeyFor(window) })
    return buildStatus(env, resource, Number(row?.used || 0))
  } catch {
    return buildStatus(env, resource, 0)
  }
}

/** Every tracked resource at once, for the admin health readout. */
export async function readAllQuotas(env: Env): Promise<QuotaStatus[]> {
  return Promise.all((Object.keys(limitsFor(env)) as QuotaResource[]).map((resource) => readQuota(env, resource)))
}
