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
  if (typeof g.shop !== 'string' || !g.shop || typeof g.issued_at !== 'string') return null
  if (!isCount(g.serial) || !isCount(g.definition_version) || typeof g.full !== 'boolean') return null
  if (g.enforcement !== 'off' && g.enforcement !== 'watch' && g.enforcement !== 'on') return null
  const plan = g.plan
  if (!isRow(plan) || typeof plan.key !== 'string' || !plan.key) return null
  if (!isRow(plan.name) || typeof plan.name.en !== 'string' || typeof plan.name.km !== 'string') return null
  if (!every(g.features, (v) => typeof v === 'boolean')) return null
  if (!every(g.limits, (v) => v === null || isCount(v))) return null
  if (!every(g.comes_with, (v) => typeof v === 'string')) return null
  return g as unknown as PlanGrant
}

let held: PlanGrant | null = null
let rowMissing = false

// Called after each successful read; raw is null when there is no row. A missing or unreadable row never displaces the last good grant.
export function acceptPlanGrant(raw: string | null): void {
  if (raw === null) { rowMissing = true; return }
  const next = parsePlanGrant(raw)
  if (next) held = next
  else console.error('[plan] the stored grant is not usable')
}

export const currentPlanGrant = (): PlanGrant | null => held

// A read found no row. With nothing held, a valid PRODUCT_PLAN then stands in.
export const planRowMissing = (): boolean => rowMissing

// False until some read has answered usably. A failed read or an unusable row is no answer.
export const planGrantKnown = (): boolean => !!held || rowMissing

export function __resetPlanGrantForTests(): void {
  held = null
  rowMissing = false
}
