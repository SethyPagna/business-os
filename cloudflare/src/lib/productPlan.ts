// Product plan: which of the four sellable plans (basic < pro < max < ultra)
// this deployment was sold with. Not the Cloudflare account plan: that is
// PLAN_TIER, read only by lib/planTier.ts, and has nothing to do with this.
//
// The plan is ONE deploy-time variable, PRODUCT_PLAN. Unset (the first shop,
// and every deployment that predates this module) resolves to 'ultra', the
// plan that includes everything, so an unset deployment behaves exactly as it
// did before this module existed. An unknown value also resolves to 'ultra'
// (with one warning) because a typo must never shrink a shop.
//
// Only the keys in ENFORCED_FEATURES are gated by code today. Every other
// catalog key answers "available" on every plan until a later change adds it
// to that list, so the catalog can describe the whole offer without any
// screen or route pretending to enforce it.
//
// No I/O, like planTier.ts: the plans and features are data compiled into the
// Worker (generated from plans/definition.json), and the variable comes from
// wrangler [vars], so it cannot change within an isolate's life and is cached
// after the first read.

import type { Env } from '../index'
import { PLAN_DEFINITION } from './planDefinition.generated'

export type ProductPlan = (typeof PLAN_DEFINITION)['plans'][number]['key']
// Lowest first.
export const PRODUCT_PLANS: readonly ProductPlan[] = PLAN_DEFINITION.plans.map((plan) => plan.key)

export type ProductFeatureStatus = 'built' | 'partly' | 'planned'
export type ProductFeature = { plan: ProductPlan; status: ProductFeatureStatus }
export type ProductFeatureKey = (typeof PLAN_DEFINITION)['features'][number]['key']

export const PRODUCT_FEATURES = Object.fromEntries(PLAN_DEFINITION.features.map((feature) => [
  feature.key,
  { plan: PRODUCT_PLANS.find((plan) => (feature.in as readonly string[]).includes(plan)) as ProductPlan, status: feature.status },
])) as Record<ProductFeatureKey, ProductFeature>

export const ENFORCED_FEATURES = ['backup_auto', 'gdrive', 'ai'] as const satisfies readonly ProductFeatureKey[]
export type EnforcedFeatureKey = (typeof ENFORCED_FEATURES)[number]

export type ResolvedProductPlan = { plan: ProductPlan; explicit: boolean; invalid: boolean }

export type ProductPlanSummary = {
  name: ProductPlan
  explicit: boolean
  invalid: boolean
  features: Record<EnforcedFeatureKey, boolean>
}

let cachedPlan: ResolvedProductPlan | null = null
let warnedInvalid = false

function rankOf(plan: ProductPlan): number {
  return PRODUCT_PLANS.indexOf(plan)
}

export function resolveProductPlan(env: Env): ResolvedProductPlan {
  if (cachedPlan) return cachedPlan
  const raw = String((env as Env | null | undefined)?.PRODUCT_PLAN ?? '').trim().toLowerCase()
  if (!raw) {
    cachedPlan = { plan: 'ultra', explicit: false, invalid: false }
  } else if ((PRODUCT_PLANS as readonly string[]).includes(raw)) {
    cachedPlan = { plan: raw as ProductPlan, explicit: true, invalid: false }
  } else {
    cachedPlan = { plan: 'ultra', explicit: false, invalid: true }
    if (!warnedInvalid) {
      warnedInvalid = true
      console.warn(`PRODUCT_PLAN "${raw}" is not one of ${PRODUCT_PLANS.join(', ')}; running as ultra.`)
    }
  }
  return cachedPlan
}

export function planHasFeature(env: Env, key: string): boolean {
  if (!(ENFORCED_FEATURES as readonly string[]).includes(key)) return true
  const feature = (PRODUCT_FEATURES as Record<string, ProductFeature>)[key]
  if (!feature) return true
  return rankOf(resolveProductPlan(env).plan) >= rankOf(feature.plan)
}

export function productPlanSummary(env: Env): ProductPlanSummary {
  const resolved = resolveProductPlan(env)
  return {
    name: resolved.plan,
    explicit: resolved.explicit,
    invalid: resolved.invalid,
    features: {
      backup_auto: planHasFeature(env, 'backup_auto'),
      gdrive: planHasFeature(env, 'gdrive'),
      ai: planHasFeature(env, 'ai'),
    },
  }
}

export function planRefusalBody(key: string) {
  return {
    success: false as const,
    error: 'This feature is not part of your plan.',
    code: 'plan_feature_unavailable' as const,
    feature: key,
  }
}

export function __resetProductPlanCacheForTests(): void {
  cachedPlan = null
  warnedInvalid = false
}
