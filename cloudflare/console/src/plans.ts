import { getDb } from '../../src/lib/db'
import { validatePlanDefinition, type PlanDefinition } from '../../src/lib/planDefinition'
import { PLAN_DEFINITION } from '../../src/lib/planDefinition.generated'
import { planChangeStatement } from './audit'
import { network, refuse, type ConsoleContext } from './env'

const MAX_CHANGES = 50
const MAX_LIMIT = 1_000_000_000

type Change =
  | { kind: 'feature'; key: string; from: string }
  | { kind: 'limit'; key: string; plan: string; value: number | null }
type Choice = string | number | null
// Only what the owner changed, under "feature.<key>.from" or "limit.<key>.<plan>". "stale" holds
// choices a later version's rules no longer accept: they apply to nothing until chosen again.
type Choices = Record<string, Choice>
type Stored = { set: Choices; stale: Choices }
type Draft = Stored & { revision: number; definition: PlanDefinition }
type Editable = {
  plans: { key: string }[]
  features: { key: string; in: string[] }[]
  limits: { key: string; values: Record<string, number | null> }[]
}

const changeId = (change: Change) => (change.kind === 'feature' ? `feature.${change.key}.from` : `limit.${change.key}.${change.plan}`)

// The value a definition holds for one row. undefined: it has no such row or plan.
function valueAt(definition: PlanDefinition, id: string): Choice | undefined {
  const [kind, key, plan] = id.split('.')
  if (kind === 'feature') {
    const feature = definition.features.find((f) => f.key === key)
    return feature && definition.plans.find((p) => feature.in.includes(p.key))?.key
  }
  if (!definition.plans.some((p) => p.key === plan)) return undefined
  const limit = definition.limits.find((l) => l.key === key)
  return limit && (limit.values[plan] ?? null)
}

// The built-in definition with the choices laid over it. A choice for a row or plan that is gone does nothing.
function withChoices(set: Choices): PlanDefinition {
  const next = structuredClone(PLAN_DEFINITION) as unknown as Editable
  const order = next.plans.map((p) => p.key)
  for (const [id, value] of Object.entries(set)) {
    const [kind, key, plan] = id.split('.')
    if (kind === 'feature') {
      const feature = next.features.find((f) => f.key === key)
      if (feature && order.includes(value as string)) feature.in = order.slice(order.indexOf(value as string))
    } else {
      const limit = next.limits.find((l) => l.key === key)
      if (limit && order.includes(plan)) limit.values[plan] = value as number | null
    }
  }
  return withSummaries(next as unknown as PlanDefinition)
}

// The built features a plan adds: those whose lowest plan it is, as the picker shows them.
const addedBy = (definition: PlanDefinition, plan: string) =>
  definition.features.filter((f) => f.status !== 'planned' && definition.plans.find((p) => f.in.includes(p.key))?.key === plan)

// The written summary of a plan stands while the plan adds what it added when it was written. Once a
// choice moves a feature, the summary is listed from the features, so it promises nothing the plan lost.
function withSummaries(definition: PlanDefinition): PlanDefinition {
  const plans = definition.plans.map((plan, at) => {
    const now = addedBy(definition, plan.key)
    const written = addedBy(PLAN_DEFINITION, plan.key).map((f) => f.key)
    if (now.map((f) => f.key).join() === written.join()) return plan
    // The first plan's written text also covers what every plan has, so it is added to, not replaced.
    const listed = at ? now : now.filter((f) => !written.includes(f.key))
    const lower = definition.plans[at - 1]
    const list = (lang: 'en' | 'km') => listed.map((f) => f.label[lang]).join(', ')
    const summary = !at
      ? listed.length
        ? { en: `${plan.summary.en} Adds: ${list('en')}.`, km: `${plan.summary.km} បន្ថែម៖ ${list('km')}។` }
        : plan.summary
      : listed.length
        ? { en: `Adds: ${list('en')}.`, km: `បន្ថែម៖ ${list('km')}។` }
        : { en: `Everything in ${lower.name.en}.`, km: `មានអ្វីៗទាំងអស់ក្នុង ${lower.name.km}។` }
    return { ...plan, summary }
  })
  return { ...definition, plans }
}

// Which choice to set aside for a broken rule: the one on the row it names, else the newest.
function blamed(set: Choices, problem: { key?: string; other?: string; plan?: string }): string | undefined {
  const ids = Object.keys(set)
  const on = (key?: string) => ids.filter((id) => id.split('.')[1] === key)
  const named = on(problem.key)
  return named.find((id) => id.endsWith(`.${problem.plan}`)) || named[0] || on(problem.other)[0] || ids.pop()
}

// Until the first change there is no row. The draft is always built on this version's definition, so
// what later versions add or correct reaches it, and a choice their rules refuse blocks nothing else.
async function readDraft(c: ConsoleContext): Promise<Draft> {
  const row = await getDb(c.env).prepare('SELECT revision, content FROM plan_draft WHERE id = 1').get<{ revision: number; content: string }>()
  const { set, stale } = row ? JSON.parse(row.content) as Stored : { set: {}, stale: {} } as Stored
  let definition = withChoices(set)
  for (let problems = validatePlanDefinition(definition); problems.length; problems = validatePlanDefinition(definition)) {
    const id = blamed(set, problemOf(problems[0], definition))
    if (!id) break
    stale[id] = set[id]
    delete set[id]
    definition = withChoices(set)
  }
  return { revision: row?.revision ?? 0, set, stale, definition }
}

// What the editor draws. A feature is in one plan and every plan above it, so "from" says it all.
function view({ revision, definition, stale }: Draft) {
  return {
    revision,
    stale: Object.keys(stale),
    plans: definition.plans.map((p) => ({ key: p.key, name: p.name, summary: p.summary })),
    groups: definition.groups.map((g) => ({ key: g.key, label: g.label })),
    features: definition.features.map((f) => ({
      key: f.key, group: f.group, label: f.label, status: f.status, kind: f.kind,
      from: definition.plans.find((p) => f.in.includes(p.key))?.key,
    })),
    limits: definition.limits.map((l) => ({ key: l.key, group: l.group, label: l.label, unit: l.unit, mode: l.mode, values: l.values })),
  }
}

export async function planView(c: ConsoleContext) {
  return c.json(view(await readDraft(c)))
}

function parseChange(value: unknown): Change | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const row = value as Record<string, unknown>
  const fields = Object.keys(row).sort().join()
  if (row.kind === 'feature' && fields === 'from,key,kind' && typeof row.key === 'string' && typeof row.from === 'string') {
    return { kind: 'feature', key: row.key, from: row.from }
  }
  if (row.kind === 'limit' && fields === 'key,kind,plan,value' && typeof row.key === 'string' && typeof row.plan === 'string'
    && (row.value === null || (Number.isSafeInteger(row.value) && (row.value as number) >= 0 && (row.value as number) <= MAX_LIMIT))) {
    return { kind: 'limit', key: row.key, plan: row.plan, value: row.value as number | null }
  }
  return null
}

// The new choices and only the values that really change. null: a change names no such row or plan.
function applyChanges(draft: Draft, changes: Change[]) {
  const set = { ...draft.set }
  const stale = { ...draft.stale }
  const order = draft.definition.plans.map((p) => p.key)
  const before: Record<string, unknown> = {}
  const after: Record<string, unknown> = {}
  const named = new Set<string>()
  for (const change of changes) {
    const id = changeId(change)
    const plan = change.kind === 'feature' ? change.from : change.plan
    if (named.has(id) || !order.includes(plan)) return null
    named.add(id)
    const old = valueAt(draft.definition, id)
    if (old === undefined) return null
    const value = change.kind === 'feature' ? change.from : change.value
    const setAside = Object.hasOwn(stale, id)
    if (old === value && !setAside) continue
    before[id] = setAside ? stale[id] : old
    after[id] = value
    delete stale[id]
    delete set[id]
    if (value !== valueAt(PLAN_DEFINITION, id)) set[id] = value
  }
  return { set, stale, before, after }
}

// The validator answers in sentences; the page needs which rule and which row, to say it in both languages.
function problemOf(sentence: string, definition: PlanDefinition): { reason: string; key?: string; other?: string; plan?: string } {
  let match = /^limit (\w+) is smaller in the higher plan (\w+)$/.exec(sentence)
  if (match) return { reason: 'limit_order', key: match[1], plan: match[2] }
  match = /^limit (\w+) (\w+) must be 1 or more$/.exec(sentence)
  if (match) return { reason: 'limit_min', key: match[1], plan: match[2] }
  match = /^feature (\w+) needs (\w+), which (\w+) lacks$/.exec(sentence)
  if (match) return { reason: 'needs', key: match[1], other: match[2], plan: match[3] }
  match = /^ladder (\w+): (\w+) has (\w+) without the step before it$/.exec(sentence)
  if (match) {
    const steps = definition.ladders.find((l) => l.key === match![1])?.steps || []
    return { reason: 'needs', key: match[3], other: steps[steps.indexOf(match[3]) - 1], plan: match[2] }
  }
  match = /^feature (\w+) is a base feature/.exec(sentence)
  if (match) return { reason: 'base', key: match[1] }
  return { reason: 'other' }
}

// Saves to the draft only. Nothing here is read by a shop or a public page.
export async function saveDraft(c: ConsoleContext, body: Record<string, unknown>) {
  const { revision, changes } = body
  if (Object.keys(body).sort().join() !== 'changes,revision' || !Number.isSafeInteger(revision) || (revision as number) < 0
    || !Array.isArray(changes) || !changes.length || changes.length > MAX_CHANGES) {
    return refuse(c, 400, 'bad_request')
  }
  const parsed = changes.map(parseChange)
  if (parsed.some((change) => !change)) return refuse(c, 400, 'bad_request')

  const draft = await readDraft(c)
  const applied = applyChanges(draft, parsed as Change[])
  if (!applied) return refuse(c, 400, 'bad_request')
  const { set, stale, before, after } = applied
  // Already so, as when the same request arrives twice: answer with the draft and write nothing.
  if (!Object.keys(after).length) return c.json(view(draft))
  if (draft.revision !== revision) return refuse(c, 409, 'draft_changed')
  const next = withChoices(set)
  const problems = validatePlanDefinition(next)
  if (problems.length) return refuse(c, 422, 'change_refused', { problem: problemOf(problems[0], next) })

  // Both statements hold only while the draft is still the one that was read, in one batch.
  const unchanged = revision === 0
    ? { sql: 'NOT EXISTS (SELECT 1 FROM plan_draft WHERE id = 1)', params: {} }
    : { sql: 'EXISTS (SELECT 1 FROM plan_draft WHERE id = 1 AND revision = @revision)', params: { revision } }
  const values = { content: JSON.stringify({ set, stale }), at: new Date().toISOString() }
  const results = await getDb(c.env).batchOnce([
    planChangeStatement(network(c), before, after, unchanged),
    revision === 0
      ? { sql: `INSERT INTO plan_draft (id, revision, content, updated_at) SELECT 1, 1, @content, @at WHERE ${unchanged.sql}`, params: values }
      : { sql: 'UPDATE plan_draft SET revision = revision + 1, content = @content, updated_at = @at WHERE id = 1 AND revision = @revision', params: { ...values, revision } },
  ])
  if (!Number(results[1]?.meta?.changes)) return refuse(c, 409, 'draft_changed')
  return c.json(view({ revision: (revision as number) + 1, set, stale, definition: next }))
}
