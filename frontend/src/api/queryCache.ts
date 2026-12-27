import { getLocalDb } from './lazyLocalDb.ts'
import { actorReadResultScope, actorReadStorageKey, captureActorReadScope, invalidateActorReadChannel, isActorReadScopeCurrent, isOwnPageLoadStorageKey, type ActorReadScope } from './actorReadScope.ts'

const QUERY_CACHE_PREFIX = 'read_cache:'
const QUERY_CACHE_MAX_AGE_MS = 6 * 60 * 60 * 1000

type LocalDb = Awaited<ReturnType<typeof getLocalDb>>

// Keys only: toArray would load every stored value into memory.
function storedCacheKeys(db: LocalDb): Promise<string[]> {
  return db.settings.where('key').startsWith(QUERY_CACHE_PREFIX).primaryKeys()
}

let oldCopiesRetired = false

// No later page load can read these rows. Not awaited, so no read waits for it.
async function retireOtherPageLoadCopies(db: LocalDb): Promise<void> {
  if (oldCopiesRetired) return
  oldCopiesRetired = true
  try {
    const stale = (await storedCacheKeys(db)).filter((key) => !isOwnPageLoadStorageKey(key))
    if (stale.length) await db.settings.bulkDelete(stale)
  } catch (_) {}
}

async function openCacheDb(): Promise<LocalDb> {
  const db = await getLocalDb()
  void retireOtherPageLoadCopies(db)
  return db
}

export function buildQueryCacheStorageKey(key: string): string {
  return actorReadStorageKey(key, captureActorReadScope(key))
}

export async function readCachedQueryResult<TData = unknown>(key: string): Promise<TData | null> {
  const scope = captureActorReadScope(key)
  const storageKey = actorReadStorageKey(key, scope)
  try {
    const db = await openCacheDb()
    if (!isActorReadScopeCurrent(scope)) return null
    const row = await db.settings.get(storageKey)
    if (!isActorReadScopeCurrent(scope)) return null
    if (!row?.value) return null
    const parsed = JSON.parse(String(row.value)) as { savedAt?: string; data?: TData }
    const savedAtMs = Date.parse(parsed?.savedAt || '')
    if (!Number.isFinite(savedAtMs) || Date.now() - savedAtMs > QUERY_CACHE_MAX_AGE_MS) return null
    return parsed?.data ?? null
  } catch (_) {
    return null
  }
}

export async function writeCachedQueryResult<TData>(key: string, data: TData, scope: ActorReadScope = actorReadResultScope(data, captureActorReadScope(key))): Promise<TData> {
  const storageKey = actorReadStorageKey(key, scope)
  try {
    const db = await openCacheDb()
    if (!isActorReadScopeCurrent(scope)) return data
    await db.settings.put({
      key: storageKey,
      value: JSON.stringify({
        savedAt: new Date().toISOString(),
        data,
      }),
    })
    // A write already issued to IndexedDB may complete after a session change.
    // It has an old-runtime key, never readable by the new actor; retire it too.
    if (!isActorReadScopeCurrent(scope)) await db.settings.delete(storageKey)
  } catch (_) {}
  return data
}

export async function clearCachedQueryResults(prefixes: string[] = []): Promise<void> {
  const keys: string[] = []
  for (const value of Array.isArray(prefixes) ? prefixes : []) {
    const key = String(value || '').trim()
    if (key) keys.push(key)
  }
  if (!keys.length) return
  keys.forEach(invalidateActorReadChannel)
  try {
    const db = await openCacheDb()
    const rows = await storedCacheKeys(db)
    const matchingKeys: string[] = []
    for (const row of rows) {
      for (const prefix of keys) {
        if (!row.includes(prefix)) continue
        matchingKeys.push(row)
        break
      }
    }
    if (matchingKeys.length) await db.settings.bulkDelete(matchingKeys)
  } catch (_) {}
}
