// The shape of a plan definition (plans/definition.json) and the rules it must
// pass. No imports: the build script runs this file directly with Node.

export type PlanText = { readonly en: string; readonly km: string }
export type PlanFeatureStatus = 'built' | 'partly' | 'planned'
export type PlanFeatureKind = 'switch' | 'base' | 'service'

export type PlanDefinition = {
  readonly schema: number
  readonly version: number
  readonly published_at: string | null
  readonly currency: string
  readonly show_planned: boolean
  readonly plans: readonly {
    readonly key: string
    readonly name: PlanText
    readonly listed: boolean
    readonly price_month: number | null
    readonly price_year: number | null
    readonly setup_fee: number | null
    readonly summary: PlanText
  }[]
  readonly groups: readonly { readonly key: string; readonly icon: string; readonly label: PlanText }[]
  readonly every_plan: readonly { readonly key: string; readonly group: string; readonly label: PlanText; readonly detail?: PlanText }[]
  readonly features: readonly {
    readonly key: string
    readonly group: string
    readonly in: readonly string[]
    readonly status: PlanFeatureStatus
    readonly kind: PlanFeatureKind
    readonly needs: readonly string[]
    readonly label: PlanText
    readonly note: PlanText | null
  }[]
  readonly ladders: readonly { readonly key: string; readonly label: PlanText; readonly steps: readonly string[] }[]
  /** Whom a plan suits, in words without figures. This is what the public page shows; `limits` never leave the system. */
  readonly sizes?: readonly {
    readonly key: string
    readonly label: PlanText
    readonly note: PlanText | null
    readonly values: Readonly<Record<string, PlanText>>
  }[]
  readonly limits: readonly {
    readonly key: string
    readonly group: string
    readonly unit: string
    readonly mode: 'block' | 'tell'
    readonly label: PlanText
    readonly values: Readonly<Record<string, number | null>>
  }[]
}

export const PLAN_DEFINITION_SCHEMA = 1
export const PLAN_DEFINITION_MAX_BYTES = 64 * 1024
export const PLAN_LABEL_MAX = 60

// Words that name a feature that is not built yet, so a plan summary cannot promise it.
const PLANNED_WORDS: Record<string, RegExp> = {
  accounts: /customer accounts?/i,
  online_orders: /online order/i,
  branches_more: /more than two/i,
  own_brand: /\b(own name|icon|web address|domain|logo)\b/i,
  instalments: /instalment/i,
  online_pay: /online payment/i,
}

type Row = Record<string, unknown>
const isRow = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v)
const KEY = /^[a-z][a-z0-9_]{0,39}$/

export function validatePlanDefinition(input: unknown, previous?: PlanDefinition | null): string[] {
  const problems: string[] = []
  const bad = (message: string) => { problems.push(message) }
  if (!isRow(input)) return ['the definition is not an object']
  if (input.schema !== PLAN_DEFINITION_SCHEMA) return [`unknown schema ${JSON.stringify(input.schema)}`]

  if (new TextEncoder().encode(JSON.stringify(input)).length > PLAN_DEFINITION_MAX_BYTES) bad('more than 64 KB in all')
  if (!Number.isInteger(input.version) || (input.version as number) < 1) bad('version must be a whole number of 1 or more')
  if (input.published_at !== null && (typeof input.published_at !== 'string' || Number.isNaN(Date.parse(input.published_at)))) bad('published_at must be a time or null')
  if (typeof input.currency !== 'string' || !input.currency.trim()) bad('currency is missing')
  if (typeof input.show_planned !== 'boolean') bad('show_planned must be true or false')

  const rows = (name: string): Row[] => {
    const list = input[name]
    if (!Array.isArray(list) || !list.every(isRow)) { bad(`${name} must be a list of objects`); return [] }
    return list
  }
  const keysOf = (name: string, list: Row[]): Set<string> => {
    const seen = new Set<string>()
    for (const row of list) {
      if (typeof row.key !== 'string' || !KEY.test(row.key)) bad(`${name}: a key is missing or not a plain word`)
      else if (seen.has(row.key)) bad(`${name}: key ${row.key} is repeated`)
      else seen.add(row.key)
    }
    return seen
  }
  const text = (where: string, value: unknown, max?: number) => {
    if (!isRow(value)) return bad(`${where} needs English and Khmer text`)
    for (const lang of ['en', 'km']) {
      const s = value[lang]
      if (typeof s !== 'string' || !s.trim()) bad(`${where} is missing ${lang}`)
      else if (/[<>]/.test(s)) bad(`${where} has markup characters (${lang})`)
      else if (max && [...s].length > max) bad(`${where} is over ${max} characters (${lang})`)
    }
  }
  const stringList = (value: unknown): string[] | null => (Array.isArray(value) && value.every((v) => typeof v === 'string') ? value as string[] : null)

  const plans = rows('plans')
  const planKeys = keysOf('plans', plans)
  const order = plans.map((p) => String(p.key))
  if (plans.length < 1 || plans.length > 6) bad('there must be 1 to 6 plans')
  for (const plan of plans) {
    const at = `plan ${String(plan.key)}`
    text(`${at} name`, plan.name, PLAN_LABEL_MAX)
    text(`${at} summary`, plan.summary)
    if (typeof plan.listed !== 'boolean') bad(`${at} listed must be true or false`)
    for (const field of ['price_month', 'price_year', 'setup_fee']) {
      const v = plan[field]
      if (v !== null && !(typeof v === 'number' && Number.isFinite(v) && v > 0)) bad(`${at} ${field} must be empty or a positive number`)
    }
  }

  const groups = rows('groups')
  const groupKeys = keysOf('groups', groups)
  for (const group of groups) {
    text(`group ${String(group.key)} label`, group.label, PLAN_LABEL_MAX)
    if (typeof group.icon !== 'string' || !group.icon) bad(`group ${String(group.key)} has no icon`)
  }
  const inGroup = (at: string, group: unknown) => { if (typeof group !== 'string' || !groupKeys.has(group)) bad(`${at} has no known group`) }

  const everyPlan = rows('every_plan')
  const everyKeys = keysOf('every_plan', everyPlan)
  for (const item of everyPlan) {
    const at = `every_plan ${String(item.key)}`
    inGroup(at, item.group)
    text(`${at} label`, item.label, PLAN_LABEL_MAX)
    if (item.detail !== undefined) text(`${at} detail`, item.detail)
  }

  const features = rows('features')
  const featureKeys = keysOf('features', features)
  const planSets = new Map<string, Set<string>>()
  for (const feature of features) {
    const key = String(feature.key)
    const at = `feature ${key}`
    if (everyKeys.has(key)) bad(`${at} is also an every_plan item`)
    inGroup(at, feature.group)
    text(`${at} label`, feature.label, PLAN_LABEL_MAX)
    if (feature.note !== null) text(`${at} note`, feature.note)
    if (!['built', 'partly', 'planned'].includes(feature.status as string)) bad(`${at} has an unknown status`)
    if (!['switch', 'base', 'service'].includes(feature.kind as string)) bad(`${at} has an unknown kind`)
    const inList = stringList(feature.in)
    if (!inList || !inList.length || inList.some((p) => !planKeys.has(p)) || new Set(inList).size !== inList.length) bad(`${at} "in" must name known plans, each once`)
    const has = new Set(inList || [])
    planSets.set(key, has)
    const lowest = order.findIndex((p) => has.has(p))
    if (lowest >= 0) for (const plan of order.slice(lowest)) if (!has.has(plan)) bad(`${at} is in a lower plan but not in ${plan}`)
    if (feature.kind === 'base' && order.some((p) => !has.has(p))) bad(`${at} is a base feature and must be in every plan`)
  }
  for (const feature of features) {
    const at = `feature ${String(feature.key)}`
    const needs = stringList(feature.needs)
    if (!needs) { bad(`${at} needs must be a list`); continue }
    for (const need of needs) {
      if (everyKeys.has(need)) continue
      const needed = planSets.get(need)
      if (!needed) { bad(`${at} needs an unknown feature ${need}`); continue }
      for (const plan of planSets.get(String(feature.key)) || []) if (!needed.has(plan)) bad(`${at} needs ${need}, which ${plan} lacks`)
    }
  }

  const ladders = rows('ladders')
  keysOf('ladders', ladders)
  for (const ladder of ladders) {
    const at = `ladder ${String(ladder.key)}`
    text(`${at} label`, ladder.label, PLAN_LABEL_MAX)
    const steps = stringList(ladder.steps)
    if (!steps || steps.length < 2 || steps.some((s) => !featureKeys.has(s))) { bad(`${at} steps must be two or more known features`); continue }
    for (let i = 1; i < steps.length; i += 1) {
      const before = planSets.get(steps[i - 1]) as Set<string>
      for (const plan of planSets.get(steps[i]) as Set<string>) if (!before.has(plan)) bad(`${at}: ${plan} has ${steps[i]} without the step before it`)
    }
  }

  if (input.sizes !== undefined) {
    const sizes = rows('sizes')
    keysOf('sizes', sizes)
    for (const size of sizes) {
      const at = `size ${String(size.key)}`
      text(`${at} label`, size.label, PLAN_LABEL_MAX)
      if (size.note !== null) text(`${at} note`, size.note)
      const values = isRow(size.values) ? size.values : {}
      if (Object.keys(values).some((k) => !planKeys.has(k))) bad(`${at} values must be listed by plan`)
      for (const plan of order) {
        text(`${at} ${plan}`, values[plan], PLAN_LABEL_MAX)
        if (/\p{Nd}/u.test(JSON.stringify(values[plan] ?? ''))) bad(`${at} ${plan} holds a figure; use words`)
      }
    }
  }

  const limits = rows('limits')
  keysOf('limits', limits)
  for (const limit of limits) {
    const key = String(limit.key)
    const at = `limit ${key}`
    inGroup(at, limit.group)
    text(`${at} label`, limit.label, PLAN_LABEL_MAX)
    if (typeof limit.unit !== 'string' || !limit.unit) bad(`${at} has no unit`)
    if (limit.mode !== 'block' && limit.mode !== 'tell') bad(`${at} mode must be block or tell`)
    if (key === 'sales_month' && limit.mode === 'block') bad('sales_month can only tell, never block')
    const values = isRow(limit.values) ? limit.values : null
    if (!values || Object.keys(values).some((k) => !planKeys.has(k))) { bad(`${at} values must be listed by plan`); continue }
    let below = -1
    for (const plan of order) {
      const v = values[plan]
      if (v !== null && !(Number.isInteger(v) && (v as number) >= 0)) { bad(`${at} ${plan} must be empty or a whole number of 0 or more`); continue }
      if ((key === 'staff' || key === 'products') && v !== null && (v as number) < 1) bad(`${at} ${plan} must be 1 or more`)
      const size = v === null ? Infinity : v as number
      if (size < below) bad(`${at} is smaller in the higher plan ${plan}`)
      below = size
    }
  }

  for (const feature of features.filter((f) => f.status === 'planned')) {
    const words = PLANNED_WORDS[String(feature.key)]
    const label = isRow(feature.label) ? feature.label : {}
    for (const plan of plans) {
      const summary = isRow(plan.summary) ? plan.summary : {}
      const named = ['en', 'km'].some((lang) => {
        const s = String(summary[lang] || '').toLowerCase()
        const l = String(label[lang] || '').toLowerCase()
        return !!l && s.includes(l)
      }) || (words ? words.test(String(summary.en || '')) : false)
      if (named) bad(`summary of ${String(plan.key)} names the planned feature ${String(feature.key)}`)
    }
  }

  if (previous) {
    for (const name of ['plans', 'groups', 'every_plan', 'features', 'ladders', 'limits'] as const) {
      const now = Array.isArray(input[name]) ? (input[name] as unknown[]).map((r) => (isRow(r) ? r.key : undefined)) : []
      for (const row of previous[name]) if (!now.includes(row.key)) bad(`${name}: published key ${row.key} is gone`)
    }
  }

  return problems
}
