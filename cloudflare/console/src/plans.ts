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
type Draft = { revision: number; definition: PlanDefinition }
type Editable = {
  plans: { key: string }[]
  features: { key: string; in: string[] }[]
  limits: { key: string; values: Record<string, number | null> }[]
}

// Until the first change there is no row: the draft is the definition this version was built with.
async function readDraft(c: ConsoleContext): Promise<Draft> {
  const row = await getDb(c.env).prepare('SELECT revision, content FROM plan_draft WHERE id = 1').get<{ revision: number; content: string }>()
  return row ? { revision: row.revision, definition: JSON.parse(row.content) as PlanDefinition } : { revision: 0, definition: PLAN_DEFINITION }
}

// What the editor draws. A feature is in one plan and every plan above it, so "from" says it all.
function view({ revision, definition }: Draft) {
  return {
    revision,
    plans: definition.plans.map((p) => ({ key: p.key, name: p.name })),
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

// The changed definition and only the values that really change. null: a change names no such row.
function applyChanges(definition: PlanDefinition, changes: Change[]) {
  const next = structuredClone(definition) as unknown as Editable
  const order = next.plans.map((p) => p.key)
  const before: Record<string, unknown> = {}
  const after: Record<string, unknown> = {}
  const named = new Set<string>()
  for (const change of changes) {
    const at = change.kind === 'feature' ? `feature.${change.key}.from` : `limit.${change.key}.${change.plan}`
    const plan = change.kind === 'feature' ? change.from : change.plan
    if (named.has(at) || !order.includes(plan)) return null
    named.add(at)
    if (change.kind === 'feature') {
      const feature = next.features.find((f) => f.key === change.key)
      if (!feature) return null
      const old = order.find((key) => feature.in.includes(key))
      if (old === change.from) continue
      feature.in = order.slice(order.indexOf(change.from))
      before[at] = old
      after[at] = change.from
    } else {
      const limit = next.limits.find((l) => l.key === change.key)
      if (!limit) return null
      const old = limit.values[change.plan] ?? null
      if (old === change.value) continue
      limit.values[change.plan] = change.value
      before[at] = old
      after[at] = change.value
    }
  }
  return { next: next as unknown as PlanDefinition, before, after }
}

// The validator answers in sentences; the page needs which rule and which row, to say it in both languages.
function problemOf(sentence: string, definition: PlanDefinition) {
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
  const applied = applyChanges(draft.definition, parsed as Change[])
  if (!applied) return refuse(c, 400, 'bad_request')
  const { next, before, after } = applied
  // Already so, as when the same request arrives twice: answer with the draft and write nothing.
  if (!Object.keys(after).length) return c.json(view(draft))
  if (draft.revision !== revision) return refuse(c, 409, 'draft_changed')
  const problems = validatePlanDefinition(next)
  if (problems.length) return refuse(c, 422, 'change_refused', { problem: problemOf(problems[0], next) })

  // Both statements hold only while the draft is still the one that was read, in one batch.
  const unchanged = revision === 0
    ? { sql: 'NOT EXISTS (SELECT 1 FROM plan_draft WHERE id = 1)', params: {} }
    : { sql: 'EXISTS (SELECT 1 FROM plan_draft WHERE id = 1 AND revision = @revision)', params: { revision } }
  const values = { content: JSON.stringify(next), at: new Date().toISOString() }
  const results = await getDb(c.env).batchOnce([
    planChangeStatement(network(c), before, after, unchanged),
    revision === 0
      ? { sql: `INSERT INTO plan_draft (id, revision, content, updated_at) SELECT 1, 1, @content, @at WHERE ${unchanged.sql}`, params: values }
      : { sql: 'UPDATE plan_draft SET revision = revision + 1, content = @content, updated_at = @at WHERE id = 1 AND revision = @revision', params: { ...values, revision } },
  ])
  if (!Number(results[1]?.meta?.changes)) return refuse(c, 409, 'draft_changed')
  return c.json(view({ revision: (revision as number) + 1, definition: next }))
}
