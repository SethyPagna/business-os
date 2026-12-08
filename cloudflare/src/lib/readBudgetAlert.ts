// The daily allowance governor's Telegram alert: one message per zone per UTC day, when the governor first sees the day enter amber, red or black.
// The claim is one statement on quota_usage (resource governor_alert_<zone>, window_key the UTC day): INSERT ... ON CONFLICT DO NOTHING RETURNING, so of
// every isolate that sees the zone only the one whose insert returned a row sends. The send is the owner alert of lib/telegram.ts, run in waitUntil: a request
// is never delayed or failed by it, and a claim or send that fails is logged and swallowed. A claimed alert whose send failed is not sent again that day.
import type { Env } from '../index'
import { getDb } from './db'
import { governorDay, type GovernorReading } from './readBudget'

export const GOVERNOR_ALERT_RESOURCE_PREFIX = 'governor_alert_'
export const GOVERNOR_ALERT_CLAIM_SQL = `INSERT INTO quota_usage (resource, window_key, used, updated_at) VALUES (?1, ?2, 1, CURRENT_TIMESTAMP)
ON CONFLICT(resource, window_key) DO NOTHING
RETURNING resource`

export type AlertZone = 'amber' | 'red' | 'black'
export type AlertDetail = { zone: AlertZone; percent: number; enforcing: boolean }
type ClaimDb = { prepare(sql: string): { all(params?: unknown[]): Promise<unknown[]> } }

/** True only for the caller whose insert created the row: the one alert of that zone for that UTC day. */
export async function claimGovernorAlert(db: ClaimDb, zone: AlertZone, day: string): Promise<boolean> {
  const rows = await db.prepare(GOVERNOR_ALERT_CLAIM_SQL).all([`${GOVERNOR_ALERT_RESOURCE_PREFIX}${zone}`, day])
  return rows.length === 1
}

export type AlerterDeps = {
  now?: () => number
  claim?: (env: Env, zone: AlertZone, day: string) => Promise<boolean>
  send?: (env: Env, detail: AlertDetail) => Promise<boolean>
  log?: (message: string, error: unknown) => void
}

const defaultClaim = (env: Env, zone: AlertZone, day: string): Promise<boolean> => claimGovernorAlert(getDb(env) as unknown as ClaimDb, zone, day)
const defaultSend = async (env: Env, detail: AlertDetail): Promise<boolean> => (await import('./telegram')).sendTelegramGovernorAlert(env, detail)

export const alertDetailOf = (reading: GovernorReading, enforcing: boolean): AlertDetail | null =>
  reading.zone === 'green' ? null : { zone: reading.zone, percent: Math.max(reading.readPercent, reading.writtenPercent), enforcing }

export function createGovernorAlerter(deps: AlerterDeps = {}) {
  const now = deps.now || Date.now
  const claim = deps.claim || defaultClaim
  const send = deps.send || defaultSend
  const log = deps.log || ((message, error) => console.warn(message, error instanceof Error ? error.message : String(error)))
  const tried = new Set<string>()

  const keyOf = (zone: AlertZone): string => `${governorDay(now())}:${zone}`

  /** Cheap and synchronous: false for green, and for a zone this isolate already claimed (or lost the claim for) today. No I/O. */
  function due(reading: GovernorReading | null): boolean {
    return !!reading && reading.zone !== 'green' && !tried.has(keyOf(reading.zone))
  }

  /** Never rejects. Claims, then sends only if the claim returned a row. Give the promise to waitUntil. */
  async function announce(env: Env, detail: AlertDetail): Promise<boolean> {
    const key = keyOf(detail.zone)
    if (tried.has(key)) return false
    tried.add(key)
    let claimed = false
    try {
      claimed = await claim(env, detail.zone, key.slice(0, key.indexOf(':')))
    } catch (error) {
      tried.delete(key)
      log('governor alert claim failed; the next request tries again', error)
      return false
    }
    if (!claimed) return false
    try {
      return await send(env, detail)
    } catch (error) {
      log('governor alert could not be sent', error)
      return false
    }
  }

  return { due, announce, reset(): void { tried.clear() } }
}

export const governorAlerter = createGovernorAlerter()
