// A connected shop's grant: its own short list of features and limits, stored
// in the system_flags row 'plan_grant' and read by lib/planPrime.ts.
// "Connected" means PLAN_CONSOLE_URL is an https address; otherwise the row is never read.

import type { Env } from '../index'

export const PLAN_GRANT_KEY = 'plan_grant'

export type PlanGrant = {
  readonly schema: 1
  readonly shop: string
  readonly serial: number
  readonly definition_version: number
  readonly issued_at: string
  // Every feature, now and later, and no limits. Not a plan.
  readonly full: boolean
  readonly enforcement: 'off' | 'watch' | 'on'
  readonly plan: { readonly key: string; readonly name: { readonly en: string; readonly km: string } }
  readonly features: Readonly<Record<string, boolean>>
  readonly limits: Readonly<Record<string, number | null>>
  readonly comes_with: Readonly<Record<string, string>>
}

// The one test of "connected". Anything but an https address ('off', 'none', an http one) leaves the shop unconnected.
export function planConnected(env: Env): boolean {
  const raw = String((env as Env | null | undefined)?.PLAN_CONSOLE_URL ?? '').trim()
  if (!/^https:\/\//i.test(raw)) return false
  try { return !!new URL(raw).hostname } catch { return false }
}

type Row = Record<string, unknown>
const isRow = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v)
const isCount = (v: unknown): boolean => Number.isSafeInteger(v) && (v as number) >= 0
const every = (v: unknown, ok: (entry: unknown) => boolean): boolean => isRow(v) && Object.values(v).every(ok)

// Null for anything that is not a grant this build understands. Extra fields are ignored.
export function parsePlanGrant(raw: string | null | undefined): PlanGrant | null {
  let g: unknown
  try { g = JSON.parse(String(raw ?? '')) } catch { return null }
  if (!isRow(g) || g.schema !== 1) return null
  if (typeof g.shop !== 'string' || !g.shop || typeof g.issued_at !== 'string' || Number.isNaN(Date.parse(g.issued_at))) return null
  if (!isCount(g.serial) || !isCount(g.definition_version) || typeof g.full !== 'boolean') return null
  if (g.enforcement !== 'off' && g.enforcement !== 'watch' && g.enforcement !== 'on') return null
  const plan = g.plan
  if (!isRow(plan) || typeof plan.key !== 'string' || !plan.key) return null
  if (!isRow(plan.name) || typeof plan.name.en !== 'string' || typeof plan.name.km !== 'string') return null
  if (!every(g.features, (v) => typeof v === 'boolean')) return null
  // A feature the grant does not name is included, so an empty list would give everything without saying so (`full` says so).
  if (!g.full && !Object.keys(g.features as Row).length) return null
  if (!every(g.limits, (v) => v === null || isCount(v))) return null
  if (!every(g.comes_with, (v) => typeof v === 'string')) return null
  return g as unknown as PlanGrant
}

let held: PlanGrant | null = null
let rowMissing = false
let unreadable = false

const sameShop = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

// Why `next` may not replace the held grant, or null. Ordered by issue time before serial, so a new link that
// restarts the serial is followed, while a restored or copied older row is not.
function refusalOf(next: PlanGrant, shopId: string): string | null {
  if (shopId && !sameShop(next.shop, shopId)) return 'it is for another shop'
  if (!held) return null
  if (!sameShop(next.shop, held.shop)) return 'it is for another shop'
  const later = Date.parse(next.issued_at) - Date.parse(held.issued_at) || next.serial - held.serial
  if (later > 0 || (later === 0 && JSON.stringify(next) === JSON.stringify(held))) return null
  return `it is older than the one held (serial ${next.serial}, held ${held.serial})`
}

// Called after each successful read; raw is null when there is no row. A missing, unreadable or refused row never
// displaces the last good grant. shopId is PLAN_SHOP_ID; empty accepts whichever shop the first grant names.
export function acceptPlanGrant(raw: string | null, shopId = ''): void {
  rowMissing = raw === null
  unreadable = false
  if (raw === null) return
  const next = parsePlanGrant(raw)
  const refusal = next ? refusalOf(next, shopId) : null
  unreadable = !next || !!refusal
  if (!next) return console.error('[plan] the stored grant is not usable: it is not one this build reads, or it names no features')
  if (refusal) console.error(`[plan] stored grant refused: ${refusal}`)
  else held = next
}

export const currentPlanGrant = (): PlanGrant | null => held

// A read found no row. With nothing held, a valid PRODUCT_PLAN then stands in.
export const planRowMissing = (): boolean => rowMissing

// The last read found a row this isolate could not take: not a grant it reads, or one it refused.
export const planGrantUnreadable = (): boolean => unreadable

// False until some read has answered. A failed read is no answer.
export const planGrantKnown = (): boolean => !!held || rowMissing || unreadable

export function __resetPlanGrantForTests(): void {
  held = null
  rowMissing = false
  unreadable = false
}
