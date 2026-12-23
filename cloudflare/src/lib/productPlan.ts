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
// Only the features in lib/planGuardMap.ts are gated by code. Every other
// catalog key answers "available" on every plan, so the catalog can describe
// the whole offer without any screen or route pretending to enforce it.
//
// No I/O, like planTier.ts: the plans and features are data compiled into the
// Worker (generated from plans/definition.json), and the variable comes from
// wrangler [vars], so it cannot change within an isolate's life and is cached
// after the first read.

import type { Env } from '../index'
import { PLAN_DEFINITION } from './planDefinition.generated'
import { PLAN_GUARD_MAP, type PlanGuardEntry } from './planGuardMap'
import { currentPlanGrant, planConnected, type PlanGrant } from './planGrant'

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

export type EnforcedFeatureKey = keyof typeof PLAN_GUARD_MAP
export const ENFORCED_FEATURES = Object.keys(PLAN_GUARD_MAP) as EnforcedFeatureKey[] satisfies ProductFeatureKey[]
const GUARDS: Readonly<Record<string, PlanGuardEntry>> = PLAN_GUARD_MAP

// off: nothing is refused. watch: nothing is refused, would-be refusals are counted. on: refused.
export type PlanEnforcement = 'off' | 'watch' | 'on'

export type ResolvedProductPlan = { plan: ProductPlan; explicit: boolean; invalid: boolean }

export type ProductPlanSummary = {
  name: string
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

function configuredEnforcement(env: Env): PlanEnforcement {
  const raw = String((env as Env | null | undefined)?.PLAN_ENFORCEMENT ?? '').trim().toLowerCase()
  return raw === 'on' || raw === 'watch' ? raw : 'off'
}

// A connected shop follows its grant (lib/planGrant.ts) and nothing else; the grant is never read otherwise.
const grantOf = (env: Env): PlanGrant | null => (planConnected(env) ? currentPlanGrant() : null)

// Without a grant: PRODUCT_PLAN. A connected shop that has no valid one gets the lowest plan, never everything.
function deployPlan(env: Env): ProductPlan {
  const resolved = resolveProductPlan(env)
  return planConnected(env) && !resolved.explicit ? PRODUCT_PLANS[0] : resolved.plan
}

export function planEnforcement(env: Env, key: string): PlanEnforcement {
  if (planConnected(env)) return currentPlanGrant()?.enforcement ?? 'on'
  return GUARDS[key]?.fromPlanAlone ? 'on' : configuredEnforcement(env)
}

// Whether the shop's plan lists the feature, whatever the enforcement says. A key the grant does not name is included.
export function planIncludes(env: Env, key: string): boolean {
  if (!GUARDS[key]) return true
  const grant = grantOf(env)
  if (grant) return grant.full || grant.features[key] !== false
  const feature = (PRODUCT_FEATURES as Record<string, ProductFeature>)[key]
  if (!feature) return true
  return rankOf(deployPlan(env)) >= rankOf(feature.plan)
}

export function planHasFeature(env: Env, key: string): boolean {
  return planIncludes(env, key) || planEnforcement(env, key) !== 'on'
}

export function planLimit(env: Env, key: string): { max: number | null; mode: 'block' | 'tell'; enforcement: PlanEnforcement } | null {
  const limit = PLAN_DEFINITION.limits.find((entry) => entry.key === key)
  const grant = grantOf(env)
  if (grant) return { max: grant.full ? null : grant.limits[key] ?? null, mode: limit?.mode ?? 'block', enforcement: grant.enforcement }
  if (!limit) return null
  const values: Readonly<Record<string, number | null>> = limit.values
  return { max: values[deployPlan(env)] ?? null, mode: limit.mode, enforcement: planConnected(env) ? 'on' : configuredEnforcement(env) }
}

export function productPlanSummary(env: Env): ProductPlanSummary {
  const resolved = resolveProductPlan(env)
  return {
    name: grantOf(env)?.plan.key ?? deployPlan(env),
    explicit: planConnected(env) || resolved.explicit,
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
