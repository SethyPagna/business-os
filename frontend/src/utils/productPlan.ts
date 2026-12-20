export type ProductPlanSummary = {
  name: string
  explicit: boolean
  invalid: boolean
  features: Record<string, boolean>
}

export const AI_SETTING_KEY_PREFIX = 'customer_portal_ai_'

export function readProductPlan(system: unknown): ProductPlanSummary | null {
  const plan = system && typeof system === 'object' ? (system as { plan?: unknown }).plan : null
  if (!plan || typeof plan !== 'object') return null
  const { name, explicit, invalid, features } = plan as Record<string, unknown>
  if (typeof name !== 'string' || !name) return null
  const flags: Record<string, boolean> = {}
  if (features && typeof features === 'object') {
    for (const [key, value] of Object.entries(features)) if (typeof value === 'boolean') flags[key] = value
  }
  return { name, explicit: explicit === true, invalid: invalid === true, features: flags }
}

export function planAllowsFeature(plan: ProductPlanSummary | null | undefined, key: string): boolean {
  return plan?.features?.[key] !== false
}

export function planDisplayName(name: string): string {
  return name ? name.charAt(0).toUpperCase() + name.slice(1) : ''
}

export const PLAN_REFUSAL_CODE = 'plan_feature_unavailable'

/** A section the plan does not include is never shown; anything pointing at it lands on the overview ('all'). */
export function resolveBackupSection<T extends string>(section: T, driveAllowed: boolean): T | 'all' {
  return section === 'drive' && !driveAllowed ? 'all' : section
}

export function withoutAssistantSettings<T extends Record<string, unknown>>(values: T, assistantAllowed: boolean): T {
  if (assistantAllowed) return values
  return Object.fromEntries(Object.entries(values).filter(([key]) => !key.startsWith(AI_SETTING_KEY_PREFIX))) as T
}
