import { AsyncLocalStorage } from 'node:async_hooks'
import type { Env } from '../index'
import { getDb } from './db'
import { consumeQuota } from './quotaGuard'
import { cacheKeyRequest, unsafeVersionToken, type CacheIdentity } from './cacheKey'

// The route files reach the key builder through this module, as they already reach cachedJsonResponse and the version reads.
export { cacheIdentity, deploymentId, isUnsafeVersion } from './cacheKey'
// Runtime cache, replacing backend/src/runtimeCache.ts's Redis-backed
// short-TTL read-through cache (getOrSetJson / deleteByPrefix) with Workers
// KV.
//
// One real behavioral difference from Redis, worth knowing:
// KV has no atomic "delete every key starting with X" the way Redis SCAN+DEL
// does. Listing-then-deleting by prefix works but costs one list operation
// plus N deletes, and KV writes are eventually consistent (seconds, not
// atomic) across the edge. For a cache whose whole purpose is tolerating
// ~20-30s of staleness, this is a non-issue -- but "invalidate on every
// write" (the Redis code's actual usage pattern) is the wrong shape for KV.
//
// Use a *version* per cache namespace instead: bump the version on write,
// fold it into every read's cache key. Old entries simply age out via TTL
// without ever needing to be found and deleted. This is cheaper, faster,
// and avoids KV's list-then-delete eventual-consistency window entirely.

const DEFAULT_TTL_SECONDS = 30
const CACHE_VERSION_KEY_PREFIX = 'v2:'

function cacheVersionKey(namespace: string): string {
  return `${CACHE_VERSION_KEY_PREFIX}${namespace}`
}

function cacheVersionToken(source: 'kv' | 'd1', value: string | number): string {
  // Prefix the source/generation so cache keys created by the old `v:`
  // scheme can never become reachable again after this migration, even if
  // their numeric counter happens to match a new value.
  return `${source === 'kv' ? 'k2' : 'd2'}:${value}`
}

export async function getJson<T>(kv: KVNamespace, key: string): Promise<T | null> {
  const value = await kv.get(key, 'json')
  return (value as T) ?? null
}

export async function setJson(kv: KVNamespace, key: string, value: unknown, ttlSeconds = DEFAULT_TTL_SECONDS): Promise<void> {
  // KV requires a minimum TTL of 60s; below that, just don't cache -- the
  // caller's producer() still runs and returns a correct, if uncached, result.
  if (ttlSeconds < 60) return
  await kv.put(key, JSON.stringify(value), { expirationTtl: ttlSeconds })
}

// getOrSetJson (KV-backed) is for LOW-CARDINALITY, LOW-WRITE-FREQUENCY data
// only: settings, a handful of dashboard summaries, feature flags -- things
// with a small, fixed number of distinct keys. Cloudflare designed KV's free
// tier (1,000 writes/day) explicitly around "infrequently written data that
// may be frequently read" (their words). Do NOT use this for anything keyed
// by user input (search queries, filters, pagination) -- see
// cachedJsonResponse below for that shape instead, which has no comparable
// daily write cap.
export async function getOrSetJson<T>(kv: KVNamespace, key: string, ttlSeconds: number, producer: () => Promise<T> | T): Promise<T> {
  const cached = await getJson<T>(kv, key)
  if (cached != null) return cached
  const value = await producer()
  await setJson(kv, key, value, ttlSeconds)
  return value
}

// Per-request metrics (lib/requestMetrics.ts) through the same global hook
// lib/db.ts uses -- no import, so the pure tests that load this file with a
// stubbed './db' are unaffected, and an absent hook is a no-op. Key enforced
// equal to REQUEST_METRICS_HOOK_KEY by scripts/test-request-metrics-pure.cjs.
const REQUEST_METRICS_HOOK = Symbol.for('business-os.request-metrics.v1')

function noteCacheOutcome(outcome: 'hit' | 'miss'): void {
  const hook = (globalThis as unknown as Record<symbol, { cache(outcome: 'hit' | 'miss'): void } | undefined>)[REQUEST_METRICS_HOOK]
  if (hook) hook.cache(outcome)
}

// The JSON text of a cached answer, by the object its caller got (keepText below). lib/phoneMaskMiddleware.ts, the last step of every
// c.json, sends this text when that same object reaches it; a wall that builds another object on the way has it turned into text again.
const answerTexts = new WeakMap<object, string>()

function rememberAnswerText(value: unknown, text: string): void {
  if (typeof value === 'object' && value !== null) answerTexts.set(value, text)
}

export function answerTextOf(value: unknown): string | undefined {
  return typeof value === 'object' && value !== null ? answerTexts.get(value) : undefined
}

// cachedJsonResponse: for HIGH-CARDINALITY data keyed by request parameters
// (product search with arbitrary query/filter/page combinations, catalog
// listings, anything where a real customer's query string becomes the cache
// key). Uses the Workers Cache API (`caches.default`), not KV -- it has no
// meaningful daily write-count cap on the free tier the way KV does, because
// it's not a separately metered storage product; it's the same HTTP cache
// mechanism every Worker already has for free, keyed by request URL.
//
// The tradeoff for that: it's a *cache*, not guaranteed durable storage --
// Cloudflare can evict an entry before its TTL under memory pressure, and it
// isn't visible/listable the way KV is. Both fine for what this is used
// for (a 20s read-through cache), and TTL is honored as a maximum, not a
// guarantee, exactly like the Redis cache this replaces already behaved.
//
// `version` should come from versionedKey's bumpVersion mechanism (KV) --
// bumping it changes every cache key at once without needing to enumerate
// and delete old entries, the same trick versionedKey uses for KV itself.
//
// The key is built by lib/cacheKey.ts from the deployment, the organisation, the database's data epoch, the request's canonical
// parameters and `version`; `identity` carries what only the caller knows (cacheIdentity(c)). When any part cannot be read -- no
// identity, an unreadable version, no epoch -- there is no safe key: the producer runs and nothing is matched or stored.
//
// `keepText`: only for a caller that never changes the object it gets.
export async function cachedJsonResponse<T>(
  request: Request,
  ctx: { waitUntil(promise: Promise<unknown>): void },
  version: string,
  ttlSeconds: number,
  producer: () => Promise<T> | T,
  identity?: CacheIdentity,
  keepText = false,
): Promise<T> {
  const cache = caches.default
  const cacheKey = await cacheKeyRequest(request.url, version, identity)
  if (!cacheKey) {
    noteCacheOutcome('miss')
    return producer()
  }

  const cached = await cache.match(cacheKey)
  if (cached) {
    noteCacheOutcome('hit')
    if (!keepText) return cached.json<T>()
    const text = await cached.text()
    const value = JSON.parse(text) as T
    rememberAnswerText(value, text)
    return value
  }

  noteCacheOutcome('miss')
  const value = await producer()
  const text = JSON.stringify(value)
  const response = new Response(text, {
    headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${ttlSeconds}` },
  })
  // Don't make the caller wait for the cache write -- same non-blocking
  // shape as the KV path's fire-and-forget put, but explicit here since
  // Workers requires ctx.waitUntil() to guarantee a background write
  // actually completes after the response is already sent.
  ctx.waitUntil(cache.put(cacheKey, response))
  if (keepText) rememberAnswerText(value, text)
  return value
}

// Namespace-versioned key builder. Call bumpVersion(kv, 'products') after any
// write that should invalidate product-search caches; every read key
// automatically becomes a new, uncached key once that happens, and the old
// entries just expire on their own TTL.
// KV first, because it is sub-millisecond at the edge and 100,000 reads/day
// is generous. A MISS falls through to D1, which is what makes the fallback
// below work: once the KV key is removed, every reader lands on D1 without
// any of them needing to know why.
export async function getVersion(kv: KVNamespace, namespace: string): Promise<string> {
  const value = (await kv.get(cacheVersionKey(namespace))) || '0'
  return cacheVersionToken('kv', value)
}

/// A KV outage is not an absent key: an absent key may mean "never bumped" (the
// zero token), an unreadable one may not. `failed` lets the readers below fall
// through to D1 and, when D1 does not hold the namespace either, refuse to
// invent a version (callers treat a throw as "no safe key").
async function readKvVersion(env: Env, namespace: string): Promise<{ value: string | null; failed: boolean }> {
  try {
    return { value: await env.CACHE.get(cacheVersionKey(namespace)), failed: false }
  } catch {
    return { value: null, failed: true }
  }
}

function unreadableVersion(namespace: string): Error {
  return new Error(`Cache version for ${namespace} is unreadable: KV failed and D1 does not hold it`)
}

export async function getVersionWithFallback(env: Env, namespace: string): Promise<string> {
  const fromKv = await readKvVersion(env, namespace)
  if (fromKv.value != null) return cacheVersionToken('kv', fromKv.value)
  let d1Failed = false
  try {
    const row = await getDb(env)
      .prepare(`SELECT version FROM cache_versions WHERE namespace = @namespace`)
      .get<{ version: number }>({ namespace })
    if (row?.version != null) return cacheVersionToken('d1', row.version)
  } catch {
    // A cache-version read must never take the request down, and it must never invent a version either: KV does not hold the
    // namespace and D1 could not say, so the zero token would be a value shared by every reader. The token returned instead
    // is unique to this call and marked unsafe; every key builder treats it as "no safe key" (compute, store nothing).
    d1Failed = true
  }
  if (fromKv.failed) throw unreadableVersion(namespace)
  return d1Failed ? unsafeVersionToken() : cacheVersionToken('kv', '0')
}

const versionMemo = new Map<string, { token: string; at: number }>()

// Several namespaces at once, same answer per namespace as getVersionWithFallback: KV first, then ONE D1 read for
// every namespace KV does not hold, so a reader of N namespaces costs at most one statement instead of up to N.
// `memoMs` lets a hot anonymous reader reuse this isolate's answer briefly instead of paying N KV reads per request;
// a bump in this isolate drops the memo at once, other isolates see it within memoMs on top of KV's own lag.
export async function getVersionsWithFallback(env: Env, namespaces: readonly string[], options: { memoMs?: number; requireReadableD1?: boolean } = {}): Promise<string[]> {
  const now = Date.now()
  const memoMs = options.memoMs ?? 0
  const remembered = namespaces.map((namespace) => {
    const entry = memoMs > 0 ? versionMemo.get(namespace) : undefined
    return entry && now - entry.at < memoMs ? entry.token : null
  })
  const missing = namespaces.filter((_, index) => remembered[index] == null)
  const fromKv = await Promise.all(missing.map((namespace) => readKvVersion(env, namespace)))
  const needD1 = missing.filter((_, index) => fromKv[index].value == null)
  const d1Failed = { value: false }
  const fromD1 = await readD1Versions(env, needD1, options.requireReadableD1 === true, d1Failed)
  const read = new Map<string, string>()
  missing.forEach((namespace, index) => {
    const kv = fromKv[index]
    const d1 = fromD1.get(namespace)
    const token = kv.value != null ? cacheVersionToken('kv', kv.value) : d1 != null ? cacheVersionToken('d1', d1) : null
    if (!token && kv.failed) throw unreadableVersion(namespace)
    // Neither source holds it (never bumped): the zero token, not remembered. A D1 read that failed is not "never bumped".
    if (token && memoMs > 0) versionMemo.set(namespace, { token, at: now })
    read.set(namespace, token ?? (d1Failed.value ? unsafeVersionToken() : cacheVersionToken('kv', '0')))
  })
  return namespaces.map((namespace, index) => remembered[index] ?? read.get(namespace) as string)
}

export async function versionedKey(kv: KVNamespace, namespace: string, suffix: string): Promise<string> {
  const version = await getVersion(kv, namespace)
  return `${namespace}:${version}:${suffix}`
}

async function readD1Versions(env: Env, namespaces: string[], requireReadable = false, outcome?: { value: boolean }): Promise<Map<string, number>> {
  // Deduplicated first: one bound placeholder per distinct namespace, so the statement reads exactly those rows. (A json_each() list is metered by D1 as
  // extra rows read, about 2N per request for N namespaces; a bound IN list costs one metered row per entry on a miss, at most a dozen, in exchange for ONE statement; per-namespace lookups would be a db.batch, and a bump already issues one.) Namespaces are a handful of fixed names, far under the bind limit.
  // sql-bound-params: bounded by construction (callers pass literal namespace names, at most a dozen; the list is deduplicated).
  const distinct = [...new Set(namespaces)]
  if (!distinct.length) return new Map()
  try {
    const rows = await getDb(env).prepare(`SELECT namespace, version FROM cache_versions
      WHERE namespace IN (${distinct.map(() => '?').join(',')})`)
      .all<{ namespace: string; version: number }>(distinct)
    return new Map(rows.filter(row => row.version != null).map(row => [row.namespace, Number(row.version)]))
  } catch (error) {
    if (requireReadable) throw error
    if (outcome) outcome.value = true
    return new Map()
  }
}

/**
 * Advances a cache version so every existing cached key for that namespace
 * becomes unreachable.
 *
 * A namespace begins in KV mode because reads are cheap. If KV quota pressure
 * or a write failure forces a handoff to D1, that handoff is permanent: the
 * KV key is deleted and future bumps detect the D1 row before spending another
 * KV write. This avoids two correctness failures in the old implementation:
 * (1) recreating the KV counter at `1` after the daily quota window reset, and
 * (2) moving a version backward when D1 started below the current KV counter.
 *
 * `v2:` plus the `k2:`/`d2:` token prefix deliberately starts a new cache-key
 * generation, so any stale Cache API entry produced by the older numeric-only
 * `v:` scheme is unreachable immediately after deployment.
 */
export async function bumpVersion(env: Env, namespace: string): Promise<void> {
  return bumpVersions(env, [namespace])
}

// Missing KV versions share one D1 lookup and one set-based upsert. KV quota
// admission covers all KV candidates once; the per-key reads and writes overlap.
// Every cache version a reader keys on. Leaving maintenance (a finished or force-cleared restore, a
// completed or aborted branch cutover) moves them all, so nothing cached from before or during it is
// served afterwards (the storefront stores nothing while maintenance is held; see routes/portal.ts
// portalMaintenanceHeld).
export const MAINTENANCE_CACHE_NAMESPACES = [
  'products', 'settings', 'stock', 'promotions', 'sales', 'returns',
  'customers', 'suppliers', 'delivery_contacts', 'inventory',
]

// Never throws: the hold is already released and the caches age out by TTL regardless. Callers invoke
// it only after maintenance was actually released.
export async function invalidateCachesAfterMaintenance(env: Env, source: string): Promise<void> {
  try {
    await bumpVersions(env, MAINTENANCE_CACHE_NAMESPACES)
  } catch (error) {
    console.error(`[${source}] cache versions not advanced after maintenance ended`, error)
  }
}

const heldBumps = new AsyncLocalStorage<{ open: boolean; names: Set<string> }>()

/**
 * For writes that run together: the raises `run` asks for are noted, then each namespace is raised once, also when `run` throws.
 * KV takes about one write a second for a key. The scope is this request's own; work still running after `run` raises by itself.
 */
export async function oneBump<T>(env: Env, run: () => Promise<T>): Promise<T> {
  const noted = { open: true, names: new Set<string>() }
  try {
    return await heldBumps.run(noted, run)
  } finally {
    noted.open = false
    if (noted.names.size) await bumpVersions(env, [...noted.names])
  }
}

// A writer awaits this AFTER its commit and BEFORE its response, so the next read by the same actor already keys on the new version. A fault
// here is logged and swallowed: the write is committed, and a bump that failed must never turn it into a non-2xx (the caches age out by TTL).
// One retry: a bump that failed once (a KV or D1 hiccup) is tried again before it is given up, and a bump given up is counted, so a namespace left stale for its TTL shows up.
export async function bumpVersions(env: Env, namespaces: string[]): Promise<void> {
  const noted = heldBumps.getStore()
  if (noted?.open) {
    for (const namespace of namespaces) noted.names.add(namespace)
    return
  }
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      await advanceVersions(env, namespaces)
      return
    } catch (error) {
      if (attempt === 1) continue
      console.error('[cache] version bump failed', namespaces, error)
      await recordBumpFailure(env, namespaces)
    }
  }
}

async function recordBumpFailure(env: Env, namespaces: string[]): Promise<void> {
  try {
    const { recordAnalytics } = await import('./analytics')
    recordAnalytics(env, { kind: 'cache_bump_failed', labels: namespaces.slice(0, 10), values: [namespaces.length] })
  } catch {
    // Counting must never turn a swallowed bump into a failure.
  }
}

// Every KV value a bump writes is unique and above every earlier one. KV has no compare-and-set, so two bumps that overlap both read n: writing n + 1 twice leaves a
// reader that cached between them under a token the second bump did not move. The clock part is above every counter a write has produced (counters only grow), the
// random part separates two isolates bumping in the same millisecond, and lastIssuedVersion separates two bumps in this isolate. 2048 keeps it under 2^53 until 2110.
const VERSION_CLOCK_SCALE = 2048
let lastIssuedVersion = 0
function nextUniqueVersion(current: number): number {
  const random = new Uint32Array(1)
  crypto.getRandomValues(random)
  const candidate = Math.max(current + 1, Date.now() * VERSION_CLOCK_SCALE + (random[0] % VERSION_CLOCK_SCALE))
  lastIssuedVersion = Math.max(candidate, lastIssuedVersion + 1)
  return lastIssuedVersion
}

async function advanceVersions(env: Env, namespaces: string[]): Promise<void> {
  const unique = Array.from(new Set(namespaces.filter(Boolean)))
  if (!unique.length) return
  for (const namespace of unique) versionMemo.delete(namespace)

  const d1Upserts: Array<{ namespace: string; minimumVersion: number }> = []

  // W3 Slice A round 2: this runs on the response path of the hottest writes, so the per-namespace KV round trips overlap (2 round trips for
  // N namespaces, not 2N). Each namespace's steps are independent of the others; a fault stays inside its own namespace's step.
  const kvVersions = new Map<string, string | null>()
  await Promise.all(unique.map(async (namespace) => {
    let currentKvRaw: string | null = null
    try {
      currentKvRaw = await env.CACHE.get(cacheVersionKey(namespace))
    } catch {
      currentKvRaw = null
    }
    kvVersions.set(namespace, currentKvRaw)
  }))
  const d1Unreadable = { value: false }
  const d1Versions = await readD1Versions(env, unique.filter(namespace => kvVersions.get(namespace) == null), false, d1Unreadable)
  const kvCandidates = unique.filter(namespace => kvVersions.get(namespace) != null || !d1Versions.has(namespace))
  // Aggregate admission may cross the critical threshold before the first key.
  // Moving all candidates to D1 early preserves invalidation and quota safety.
  const budget = kvCandidates.length ? await consumeQuota(env, 'kv_write', kvCandidates.length) : null

  const upserts = await Promise.all(unique.map(async (namespace): Promise<{ namespace: string; minimumVersion: number } | null> => {
    const versionKey = cacheVersionKey(namespace)
    const currentKvRaw = kvVersions.get(namespace) ?? null

    // Missing KV + an existing D1 row means this namespace already crossed
    // over. Stay in strongly-consistent D1 mode permanently instead of
    // recreating the KV key when tomorrow's quota window becomes "ok" again.
    if (currentKvRaw == null) {
      const currentD1 = d1Versions.get(namespace)
      if (currentD1 != null) return { namespace, minimumVersion: currentD1 + 1 }
    }

    // KV holds no counter and D1 could not say whether the namespace already crossed over: starting at 1 could land on a value
    // some reader already issued. The clock is above every counter a write has ever produced and only grows, so it is the one
    // start that cannot collide. (The D1 row is moved by one atomic statement, MAX(version + 1, minimum), so it needs no unique value.)
    const currentKv = Number(currentKvRaw || '0') || 0
    const nextKv = currentKvRaw == null && d1Unreadable.value ? Math.max(Date.now(), currentKv + 1) : currentKv + 1

    if (budget?.zone === 'critical' || budget?.zone === 'exhausted') {
      // One delete at the handoff. From this point, the D1 row below makes
      // the switch permanent even after the quota counter rolls into a new
      // day.
      await env.CACHE.delete(versionKey).catch(() => {})
      return { namespace, minimumVersion: nextKv }
    }

    try {
      // A KV read that threw is "unknown", not "never bumped", so the value written is never derived from a counter that could not be read: it is unique and above every earlier one.
      await env.CACHE.put(versionKey, String(nextUniqueVersion(currentKv)))
      return null
    } catch {
      // A per-key write collision or other KV error must still invalidate
      // the cache. Seed D1 at least one step beyond the KV value we were
      // replacing, then remove KV so readers cannot observe two competing
      // counters.
      await env.CACHE.delete(versionKey).catch(() => {})
      return { namespace, minimumVersion: nextKv }
    }
  }))
  for (const upsert of upserts) if (upsert) d1Upserts.push(upsert)

  if (d1Upserts.length) await bumpVersionsInD1(env, d1Upserts)
  // Again after the writes: a reader that ran while they were in flight may have remembered the old value.
  for (const namespace of unique) versionMemo.delete(namespace)
}

async function bumpVersionsInD1(env: Env, entries: Array<{ namespace: string; minimumVersion: number }>): Promise<void> {
  try {
    await getDb(env).batch([{
      sql: `INSERT INTO cache_versions (namespace, version, updated_at)
        SELECT json_extract(value, '$.namespace'), json_extract(value, '$.minimumVersion'), CURRENT_TIMESTAMP
        FROM json_each(@entries) WHERE 1
        ON CONFLICT(namespace) DO UPDATE SET
          version = MAX(cache_versions.version + 1, excluded.version), updated_at = CURRENT_TIMESTAMP`,
      params: { entries: JSON.stringify(entries) },
    }])
  } catch (error) {
    console.error('[cache] could not advance versions in D1', entries.map((entry) => entry.namespace), error)
    throw error
  }
}
