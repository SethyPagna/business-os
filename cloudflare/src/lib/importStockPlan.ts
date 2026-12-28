// What an analyzed import is about to change, for the step before applying: stock from and to per product and branch, the
// products a count sets to 0, the refused rows, and each product field from and to. The apply decides nothing from this; the
// approval uses it for one thing: a count that takes a product with stock to 0 needs a yes that names exactly those products.
import { businessToday } from './businessDateWindow'
import type { D1Compat } from './db'
import type { StockCountPlan, StockMovedOnDay } from './datedStockCountImport'
import { CONTACT_DATE_NOT_USED } from './importDates'
import { readMovedLater } from './stockMovedLater'

export interface StockEffect {
  productId: number
  name: string
  branchId: number
  kind: 'add' | 'remove' | 'set'
  quantity: number
  /** The file states what is there, not what came or went. Only a count can empty a product by mistake. */
  counted: boolean
  /** Only a sale of a stock sheet: the price of one unit. Every other fall is a correction. */
  salePrice?: number
  /** Rows of the file behind this effect whose received date is empty: what they bring is received today. */
  undated?: number
}

export interface StockChange { productId: number; name: string; branchId: number; branch: string; from: number; to: number }
interface CountedChange extends StockChange { counted: boolean; soldUsd?: number }

export interface StockChangeSummary {
  lines: StockChange[]
  lineCount: number
  totals: { from: number; to: number }
  zero: { count: number; key: string; lines: StockChange[] }
  /** Counts with a fraction where the stock had none: 1200 to 1.125 is more often a thousands point than a real count. */
  fraction: { count: number; lines: StockChange[] }
}

export interface ImportPlanJob { id: string; type: string; policy_json: string | null }
export interface ImportFieldChange { field: string; count: number; examples: Array<{ name: string; from: unknown; to: unknown }> }
/** Rows that say something by their line: how many, and the first of them. */
export interface ToldRows { count: number; rows: Array<{ rowNumber: number; identifier: string | null; code: string | null; params: unknown; message: string | null }> }
export interface ImportPlan extends StockChangeSummary {
  created: number
  /** A stock sheet only: products whose fall is booked as a sale and for how much, and products whose stock is only corrected. */
  sold?: { count: number; usd: number }
  lowered?: { count: number }
  refused: ToldRows
  /** Rows that bring goods and leave the received date empty. */
  receivedToday?: { count: number }
  /** A file that moves stock: rows an earlier import wrote already. They are left out unless the person has them written again. */
  known?: { count: number; imports: Array<{ id: string; at: string; by: string; count: number }>; rows: Array<{ rowNumber: number; name: string; id: string; set?: number; now?: number }> }
  /** A sales file only: the receipts the shop has already. They are left out. */
  present?: { count: number; rows: Array<{ rowNumber: number; receipt: string }> }
  /** Lines of a sales file without a receipt number, with the new receipt they count to. */
  attached?: { count: number; rows: Array<{ rowNumber: number; name: string; receipt: string }> }
  fields: ImportFieldChange[]
  unused: ImportFieldChange[]
}

const SHOWN_LINES = 200
const SHOWN_REFUSED = 50
const SHOWN_EXAMPLES = 5
/** Product fields a person knows by name; normalized copies and the server's own notes are not listed. */
const SHOWN_FIELDS = ['name', 'sku', 'barcode', 'category', 'categories', 'brand', 'brands', 'unit', 'supplier', 'description', 'selling_price_usd', 'selling_price_khr', 'wholesale_price_usd',
  'wholesale_price_khr', 'cost_price_usd', 'cost_price_khr', 'low_stock_threshold', 'out_of_stock_threshold', 'expiry_date', 'expiry_alert_days', 'discount_enabled', 'discount_type',
  'discount_percent', 'discount_amount_usd', 'discount_amount_khr', 'discount_label', 'discount_badge_color', 'discount_starts_at', 'discount_ends_at', 'image_path']

export const IMPORT_TO_ZERO_CODE = 'import_stock_to_zero'

/**
 * True for a file that was read before an empty cell and a count were told apart (summary_json.analysis_rules below 2). Its
 * stored rows cannot say what goes to 0, so it is read once more instead of being judged or applied from them.
 */
export function importAnalysisIsOld(summary: Record<string, unknown>): boolean {
  return Number(summary.analyzed_rows) > 0 && !(Number(summary.analysis_rules) >= 2)
}
/** The person has the rows that earlier imports wrote written once more: the file is read again with them, and the step shows what it does then. */
export const IMPORT_ROWS_AGAIN = {
  code: 'import_rows_again',
  error: 'The file is being read again with these rows. Look at it in a moment and confirm.',
} as const
export const IMPORT_READ_AGAIN = {
  code: 'import_read_again',
  error: 'The app was updated after this file was read. It is being read again now. Look at it in a moment and confirm.',
} as const

const parse = (text: string | null | undefined): Record<string, any> => {
  try { const value = text ? JSON.parse(text) : {}; return value && typeof value === 'object' ? value : {} } catch (_) { return {} }
}
const pairKey = (productId: number, branchId: number) => `${productId}:${branchId}`

/** Runs the effects in file order over the stock that is there now. */
export function projectStockChanges(effects: readonly StockEffect[], onHand: ReadonlyMap<string, number>, branchName: (id: number) => string): CountedChange[] {
  const changes = new Map<string, CountedChange>()
  for (const effect of effects) {
    const key = pairKey(effect.productId, effect.branchId)
    const from = onHand.get(key) ?? 0
    const change = changes.get(key) ?? { productId: effect.productId, name: effect.name, branchId: effect.branchId, branch: branchName(effect.branchId), from, to: from, counted: false }
    const before = change.to
    change.to = effect.kind === 'set' ? effect.quantity : effect.kind === 'add' ? change.to + effect.quantity : change.to - effect.quantity
    change.to = Math.round(change.to * 1e6) / 1e6
    if (effect.salePrice != null && change.to < before) change.soldUsd = (change.soldUsd ?? 0) + (before - change.to) * effect.salePrice
    change.counted = change.counted || effect.counted
    changes.set(key, change)
  }
  return [...changes.values()].filter((change) => Math.abs(change.to - change.from) > 1e-9)
}

/** The same products going to 0 always have the same key, whatever else the file or the shop did meanwhile. */
async function zeroKey(lines: readonly StockChange[]): Promise<string> {
  if (!lines.length) return ''
  const text = lines.map((line) => pairKey(line.productId, line.branchId)).sort().join(',')
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))
  return `${lines.length}-${[...digest.slice(0, 8)].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`
}

export async function summarizeStockChanges(changes: readonly CountedChange[]): Promise<StockChangeSummary> {
  const plain = ({ counted: _counted, soldUsd: _sold, ...line }: CountedChange): StockChange => line
  const zero = changes.filter((change) => change.counted && change.from > 0 && change.to <= 0).map(plain)
  const fraction = changes.filter((change) => change.counted && !Number.isInteger(change.to) && Number.isInteger(change.from)).map(plain)
  return {
    fraction: { count: fraction.length, lines: fraction.slice(0, SHOWN_REFUSED) },
    lines: changes.slice(0, SHOWN_LINES).map(plain),
    lineCount: changes.length,
    totals: { from: changes.reduce((sum, change) => sum + change.from, 0), to: changes.reduce((sum, change) => sum + change.to, 0) },
    zero: { count: zero.length, key: await zeroKey(zero), lines: zero.slice(0, SHOWN_LINES) },
  }
}

/** null when nothing has to be confirmed, or when the yes names exactly the products that go to 0 now. */
export function stockToZeroRefusal(zero: StockChangeSummary['zero'], confirmedKey: unknown) {
  if (!zero.count || String(confirmedKey ?? '') === zero.key) return null
  return {
    // An older page has no list to confirm: the sentence sends the person to the one that has.
    error: `${zero.count} product(s) will have 0 left. Reload the page, open this import, look at the list and confirm.`,
    code: IMPORT_TO_ZERO_CODE,
    params: { count: zero.count },
    zero: { count: zero.count, lines: zero.lines },
    confirm: { confirm_zero_key: zero.key },
  }
}

type RowDecision = { action?: string; field_overrides?: { _action?: string } }

async function importStockEffects(db: D1Compat, job: ImportPlanJob): Promise<StockEffect[]> {
  const policy = parse(job.policy_json)
  const decisions = (policy.decisionsByRowNumber && typeof policy.decisionsByRowNumber === 'object' ? policy.decisionsByRowNumber : {}) as Record<string, RowDecision>
  const effects: StockEffect[] = []
  // Rows an earlier run of this import already wrote (importEngine.ts row guards): applying it again passes them by.
  const written = new Set(job.type === 'stock_actions' ? [] : (await db.prepare("SELECT guard_key FROM import_stock_action_guards WHERE job_id=@id AND action_key='generic_apply' AND (guard_key LIKE 'row:%' OR guard_key LIKE 'made:%')")
    .all<{ guard_key: string }>({ id: job.id })).map((guard) => Number(guard.guard_key.split(':')[1])))
  if (job.type === 'products') {
    const mode = String(policy.import_mode || 'merge')
    if (mode === 'fill_blank' || (mode === 'replace_columns' && Array.isArray(policy.replace_columns) && policy.replace_columns.length)) return []
    const rows = await db.staging.prepare(`SELECT row_number, json_extract(result_json,'$.existingId') AS product_id, json_extract(result_json,'$.plannedMode') AS planned,
        json_extract(result_json,'$.data.name') AS name, json_extract(result_json,'$.data.branch_id') AS branch_id, json_extract(result_json,'$.data.stock_quantity') AS quantity,
        json_extract(result_json,'$.data.__receivedDateGiven')=0 AS undated
      FROM import_job_rows WHERE job_id=@id AND phase='analyze' AND action='update' AND json_extract(result_json,'$.existingId') IS NOT NULL
        AND json_extract(result_json,'$.data.branch_id') IS NOT NULL AND json_extract(result_json,'$.data.branch_id_explicit') AND json_extract(result_json,'$.data.__stockGiven') IS NOT 0
      ORDER BY row_number`).all<{ row_number: number; product_id: number; planned: string | null; name: string | null; branch_id: number; quantity: number | null; undated: number | null }>({ id: job.id })
    // Several rows for one product and branch of which one states a figure end as their sum, in any order
    // (importEngine.ts reconcileDuplicateProductSnapshotRows).
    const pairs = new Map<string, StockEffect[]>()
    for (const row of rows) {
      const decision = decisions[String(row.row_number)]
      const planned = decision?.field_overrides?._action || row.planned
      if (written.has(Number(row.row_number)) || decision?.action === 'skip' || planned === 'skip_row' || planned === 'override_replace') continue
      const adds = planned === 'merge_stock' || planned === 'override_add'
      const effect: StockEffect = { productId: Number(row.product_id), name: String(row.name ?? ''), branchId: Number(row.branch_id), kind: adds ? 'add' : 'set', quantity: Number(row.quantity) || 0, counted: !adds, undated: row.undated && Number(row.quantity) ? 1 : 0 }
      const key = pairKey(effect.productId, effect.branchId)
      pairs.set(key, [...(pairs.get(key) ?? []), effect])
    }
    for (const pair of pairs.values()) {
      if (pair.length > 1 && pair.some((effect) => effect.kind === 'set')) effects.push({ ...pair[0], kind: 'set', counted: true, quantity: pair.reduce((sum, effect) => sum + effect.quantity, 0), undated: pair.reduce((sum, effect) => sum + effect.undated!, 0) })
      else effects.push(...pair)
    }
  } else if (job.type === 'inventory') {
    // A Set row keeps the count it states in stockTarget, also when it was already there at analysis: stock may have come since.
    // A row another import wrote is left out (knownRows).
    const rows = await db.staging.prepare(`SELECT row_number, action, json_extract(result_json,'$.existingId') AS product_id, COALESCE(json_extract(result_json,'$.data.product_name'), identifier) AS name,
        json_extract(result_json,'$.data.branch_id') AS branch_id, json_extract(result_json,'$.data.signedQuantity') AS moved,
        json_extract(result_json,'$.stockTarget.branchId') AS target_branch, json_extract(result_json,'$.stockTarget.quantity') AS target, json_extract(result_json,'$.data.receipt_date_explicit')=0 AS undated
      FROM import_job_rows WHERE job_id=@id AND phase='analyze' AND action<>'error' AND json_extract(result_json,'$.existingId') IS NOT NULL AND json_extract(result_json,'$.known') IS NULL ORDER BY row_number`)
      .all<{ row_number: number; action: string; product_id: number; name: string | null; branch_id: number | null; moved: number | null; target_branch: number | null; target: number | null; undated: number | null }>({ id: job.id })
    for (const row of rows) {
      if (written.has(Number(row.row_number)) || decisions[String(row.row_number)]?.action === 'skip') continue
      const base = { productId: Number(row.product_id), name: String(row.name ?? '') }
      if (row.target != null) effects.push({ ...base, branchId: Number(row.target_branch), kind: 'set', quantity: Number(row.target), counted: true })
      else if (row.action !== 'skip' && row.branch_id != null && Number(row.moved)) {
        effects.push({ ...base, branchId: Number(row.branch_id), kind: Number(row.moved) > 0 ? 'add' : 'remove', quantity: Math.abs(Number(row.moved)), counted: false, undated: row.undated ? 1 : 0 })
      }
    }
  } else if (job.type === 'stock_actions') {
    const counted = policy.stock_action_mode === 'reconcile'
    // A counted sheet is judged again when it is written, so it is shown by its counts and not by the differences of the
    // reading: a product ends at the count of its last date, whatever came in or was sold since.
    const steps = counted ? { path: 'branchRefs', direction: "'set'", quantity: "SUM(json_extract(step.value,'$.value'))" }
      : { path: 'plan.branchActions', direction: "json_extract(step.value,'$.direction')", quantity: "json_extract(step.value,'$.quantity')" }
    const rows = await db.staging.prepare(`SELECT json_extract(job_row.result_json,'$.data.productId') AS product_id, json_extract(job_row.result_json,'$.data.productName') AS name,
        json_extract(job_row.result_json,'$.data.plan.kind') AS kind, json_extract(job_row.result_json,'$.data.sellingPriceUsd') AS price, json_extract(job_row.result_json,'$.data.date') AS day,
        json_extract(step.value,'$.branchId') AS branch_id, ${steps.direction} AS direction, ${steps.quantity} AS quantity
      FROM import_job_rows job_row, json_each(job_row.result_json,'$.data.${steps.path}') step
      WHERE job_row.job_id=@id AND job_row.phase='analyze' AND job_row.action IN ('create','update') AND json_extract(job_row.result_json,'$.data.productId') IS NOT NULL
        AND ${counted ? "NOT EXISTS (SELECT 1 FROM json_each(job_row.result_json,'$.data.plan.settled') done WHERE done.value=json_extract(step.value,'$.branchId'))" : "json_extract(step.value,'$.direction')<>'none'"} ${counted ? 'GROUP BY job_row.row_number, branch_id' : ''}
      ORDER BY ${counted ? "json_extract(job_row.result_json,'$.data.date')," : ''} job_row.row_number`)
      .all<{ product_id: number; name: string | null; kind: string; price: number | null; day: string; branch_id: number; direction: string; quantity: number }>({ id: job.id })
    // A count of a past day ends at its figure plus what moved after that day (lib/stockActionResolver.ts).
    const today = businessToday()
    const earliest = counted ? rows.reduce((date, row) => (row.day && row.day < date ? row.day : date), today) : today
    const movedLater = earliest < today ? await readMovedLater(db, [...new Set(rows.map((row) => Number(row.product_id)))], [...new Set(rows.map((row) => Number(row.branch_id)))], earliest, false) : []
    const movedBy = new Map<string, StockMovedOnDay[]>()
    for (const entry of movedLater) movedBy.set(pairKey(entry.productId, entry.branchId), [...(movedBy.get(pairKey(entry.productId, entry.branchId)) ?? []), entry])
    for (const row of rows) {
      const kind = row.direction === 'set' ? 'set' as const : row.direction === 'add' ? 'add' as const : 'remove' as const
      const since = (movedBy.get(pairKey(Number(row.product_id), Number(row.branch_id))) ?? []).reduce((sum, entry) => (entry.day > row.day ? sum + Number(entry.quantity) : sum), 0)
      effects.push({ productId: Number(row.product_id), name: String(row.name ?? ''), branchId: Number(row.branch_id), kind, quantity: Math.max(0, (Number(row.quantity) || 0) + since), counted, ...(row.kind === 'sale' ? { salePrice: Number(row.price) || 0 } : {}) })
    }
  }
  return effects
}

/** Current branch stock of the products, one read whatever their number. */
export async function readStockOnHand(db: D1Compat, productIds: Iterable<number>): Promise<Map<string, number>> {
  const ids = [...new Set(productIds)]
  if (!ids.length) return new Map()
  const rows = await db.prepare('SELECT product_id, branch_id, quantity FROM branch_stock WHERE product_id IN (SELECT value FROM json_each(@ids))')
    .all<{ product_id: number; branch_id: number; quantity: number | null }>({ ids: JSON.stringify(ids) })
  return new Map(rows.map((row) => [pairKey(Number(row.product_id), Number(row.branch_id)), Number(row.quantity) || 0]))
}

/** `undated`: rows whose goods are received today because their date is empty. */
export async function planImportStock(db: D1Compat, job: ImportPlanJob): Promise<StockChangeSummary & Pick<ImportPlan, 'sold' | 'lowered'> & { undated: number }> {
  const effects = await importStockEffects(db, job)
  if (!effects.length) return { ...await summarizeStockChanges([]), undated: 0 }
  const onHand = await readStockOnHand(db, effects.map((effect) => effect.productId))
  const branches = new Map((await db.prepare('SELECT id, name FROM branches').all<{ id: number; name: string | null }>()).map((row) => [Number(row.id), String(row.name ?? '')]))
  const changes = projectStockChanges(effects, onHand, (id) => branches.get(id) ?? '')
  const brings = (effect: StockEffect) => effect.kind === 'add' || (effect.kind === 'set' && effect.quantity > (onHand.get(pairKey(effect.productId, effect.branchId)) ?? 0))
  const summary = { ...await summarizeStockChanges(changes), undated: effects.reduce((sum, effect) => sum + (brings(effect) ? effect.undated ?? 0 : 0), 0) }
  if (job.type !== 'stock_actions') return summary
  const products = (list: CountedChange[]) => new Set(list.map((change) => change.productId)).size
  const sold = changes.filter((change) => change.soldUsd != null)
  return {
    ...summary,
    sold: { count: products(sold), usd: Math.round(sold.reduce((sum, change) => sum + change.soldUsd!, 0) * 100) / 100 },
    lowered: { count: products(changes.filter((change) => change.soldUsd == null && change.to < change.from)) },
  }
}

/** The same summary for a dated count, whose own plan already says what each branch will hold. */
export async function planDatedCountStock(db: D1Compat, plan: Pick<StockCountPlan, 'finalBranchStock' | 'movementsToCreate'>): Promise<StockChangeSummary> {
  const onHand = await readStockOnHand(db, plan.finalBranchStock.map((row) => row.productId))
  const named = new Map(plan.movementsToCreate.map((movement) => [pairKey(movement.productId, movement.branchId), movement]))
  return summarizeStockChanges(plan.finalBranchStock.flatMap((row) => {
    const key = pairKey(row.productId, row.branchId)
    const from = onHand.get(key) ?? 0
    const movement = named.get(key)
    return Math.abs(row.quantity - from) > 1e-9
      ? [{ productId: row.productId, name: movement?.productName ?? '', branchId: row.branchId, branch: movement?.branchName ?? '', from, to: row.quantity, counted: true }] : []
  }))
}

/** A row judged again under the person's choices (importEngine.ts judgeChosenRows); it stands in for the stored reading. */
export interface JudgedRow {
  rowNumber: number
  action: string
  plannedMode?: string
  data: unknown
  changes: Record<string, { from: unknown; to: unknown }>
  unused?: ReadonlyArray<{ field: string; kept: unknown; given: unknown }>
}

function withJudgedRows(fields: ImportFieldChange[], judged: ReadonlyArray<JudgedRow>, entriesOf: (row: JudgedRow) => Array<{ field: string; from: unknown; to: unknown }>): ImportFieldChange[] {
  const byField = new Map(fields.map((change) => [change.field, change]))
  for (const row of judged) for (const { field, from, to } of row.action === 'update' ? entriesOf(row) : []) {
    const change = byField.get(field) ?? { field, count: 0, examples: [] }
    change.count += 1
    if (change.examples.length < SHOWN_EXAMPLES) change.examples.push({ name: String((row.data as { name?: unknown } | null)?.name ?? ''), from, to })
    byField.set(field, change)
  }
  return [...byField.values()].sort((a, b) => b.count - a.count || a.field.localeCompare(b.field))
}

type ToldRow = { row_number: number; identifier: string | null; code: string | null; params: string | null; message: string | null; n: number }
const toldRows = (rows: ToldRow[]): ToldRows => ({
  count: Number(rows[0]?.n || 0),
  rows: rows.map((row) => ({ rowNumber: row.row_number, identifier: row.identifier, code: row.code, params: row.params ? parse(row.params) : null, message: row.message })),
})
const tells = (says: string, who: string) => `job_row.row_number, ${who} AS identifier, json_extract(${says},'$.code') AS code, json_extract(${says},'$.params') AS params, json_extract(${says},'$.message') AS message, COUNT(*) OVER () AS n`

const refusedRows = async (db: D1Compat, id: string): Promise<ToldRows> => toldRows(await db.staging.prepare(`SELECT ${tells('job_row.result_json', 'job_row.identifier')}
    FROM import_job_rows job_row WHERE job_row.job_id=@id AND job_row.phase='analyze' AND job_row.action='error' ORDER BY job_row.row_number LIMIT ${SHOWN_REFUSED}`).all<ToldRow>({ id }))

const CONTACT_NAME = "COALESCE(NULLIF(json_extract(job_row.result_json,'$.data.name'),''), job_row.identifier)"
/** The rows a contact file leaves out; those with a warning in `listed` stand among the conflicts of the same window. */
export async function refusedContactRows(db: D1Compat, id: string, listed: readonly string[]): Promise<ToldRows> {
  return toldRows(await db.staging.prepare(`SELECT ${tells('job_row.result_json', CONTACT_NAME)}
      FROM import_job_rows job_row WHERE job_row.job_id=@id AND job_row.phase='analyze' AND job_row.action='error'
        AND NOT EXISTS (SELECT 1 FROM json_each(job_row.result_json,'$.warnings') said WHERE json_extract(said.value,'$.kind') IN (SELECT value FROM json_each(@listed)))
      ORDER BY job_row.row_number LIMIT ${SHOWN_REFUSED}`).all<ToldRow>({ id, listed: JSON.stringify(listed) }))
}

/** Rows of saved contacts whose date cannot be read: they are written, the date is not. */
export async function contactDatesNotUsed(db: D1Compat, id: string): Promise<ToldRows> {
  return toldRows(await db.staging.prepare(`SELECT ${tells('said.value', CONTACT_NAME)}
      FROM import_job_rows job_row, json_each(job_row.result_json,'$.warnings') said
      WHERE job_row.job_id=@id AND job_row.phase='analyze' AND job_row.action<>'error' AND json_extract(said.value,'$.code')='${CONTACT_DATE_NOT_USED}'
      ORDER BY job_row.row_number LIMIT ${SHOWN_REFUSED}`).all<ToldRow>({ id }))
}

/** Everything the step before applying shows. */
export async function planImport(db: D1Compat, job: ImportPlanJob, judged: ReadonlyArray<JudgedRow> = []): Promise<ImportPlan> {
  const { undated, ...stock } = await planImportStock(db, job)
  const counts = await db.staging.prepare(`SELECT action, COUNT(*) AS n, SUM(json_extract(result_json,'$.data.__receivedDateGiven')=0 AND json_extract(result_json,'$.data.stock_quantity')>0) AS undated
      FROM import_job_rows WHERE job_id=@id AND phase='analyze' AND action IN ('create','error') GROUP BY action`)
    .all<{ action: string; n: number; undated: number | null }>({ id: job.id })
  const counted = (action: string) => counts.find((row) => row.action === action)
  const receivedToday = undated + Number(counted('create')?.undated || 0)
  return {
    ...stock,
    created: Number(counted('create')?.n || 0),
    refused: counted('error') ? await refusedRows(db, job.id) : { count: 0, rows: [] },
    ...(receivedToday ? { receivedToday: { count: receivedToday } } : {}),
    ...(['products', 'inventory', 'stock_actions'].includes(job.type) ? { known: await knownRows(db, job.id) } : {}),
    ...(job.type === 'sales' ? { present:await presentReceipts(db, job.id), attached: await attachedLines(db, job.id) } : {}),
    fields: job.type === 'products' ? await planProductFields(db, job, judged) : [],
    unused: job.type === 'products' ? withJudgedRows(await planUnusedValues(db, job, judged), judged, (row) => (row.unused ?? []).map((entry) => ({ field: entry.field, from: entry.kept, to: entry.given }))) : [],
  }
}

/** Rows whose stock another import wrote already (importRowsWritten.ts): they are left out, and which imports those were. */
export async function knownRows(db: D1Compat, id: string): Promise<NonNullable<ImportPlan['known']>> {
  const marked = await db.staging.prepare(`SELECT row_number, COALESCE(json_extract(result_json,'$.data.productName'), json_extract(result_json,'$.data.product_name'), json_extract(result_json,'$.data.name'), identifier) AS name,
      json_extract(result_json,'$.known.id') AS id, json_extract(result_json,'$.known.at') AS at, json_extract(result_json,'$.known.by') AS by, json_extract(result_json,'$.existingId') AS product_id,
      json_extract(result_json,'$.stockTarget.branchId') AS branch_id, json_extract(result_json,'$.stockTarget.quantity') AS target
    FROM import_job_rows WHERE job_id=@id AND phase='analyze' AND action<>'error' AND json_extract(result_json,'$.known') IS NOT NULL ORDER BY row_number`)
    .all<{ row_number: number; name: string | null; id: string; at: string; by: string; product_id: number | null; branch_id: number | null; target: number | null }>({ id })
  // "Set exact count": only where the stock has moved since. A count that is still there leaves nothing out.
  const onHand = await readStockOnHand(db, marked.flatMap((row) => (row.target == null ? [] : [Number(row.product_id)])))
  const rows = marked.map((row) => ({ ...row, now: onHand.get(pairKey(Number(row.product_id), Number(row.branch_id))) ?? 0 }))
    .filter((row) => row.target == null || Math.abs(row.now - row.target) > 1e-9)
  const imports = new Map<string, { id: string; at: string; by: string; count: number }>()
  for (const { id: earlier, at, by } of rows) imports.set(earlier, { id: earlier, at, by, count: (imports.get(earlier)?.count ?? 0) + 1 })
  return {
    count: rows.length,
    imports: [...imports.values()].sort((a, b) => b.at.localeCompare(a.at)),
    rows: rows.slice(0, SHOWN_LINES).map((row) => ({ rowNumber: row.row_number, name: String(row.name ?? ''), id: row.id, ...(row.target == null ? {} : { set: row.target, now: row.now }) })),
  }
}

/** Every import that wrote a row like the ones that are left out: the answer "write these rows again" is about all of them. */
export async function importsOfKnownRows(db: D1Compat, id: string): Promise<string[]> {
  return (await db.staging.prepare(`SELECT DISTINCT earlier.value AS id FROM import_job_rows job_row, json_each(job_row.result_json,'$.known.ids') earlier WHERE job_row.job_id=@id AND job_row.phase='analyze'`)
    .all<{ id: string }>({ id })).map((row) => row.id)
}

/** Receipts of a sales file that the shop has already: they are left out. */
async function presentReceipts(db: D1Compat, id: string): Promise<{ count: number; rows: Array<{ rowNumber: number; receipt: string }> }> {
  const rows = await db.staging.prepare(`SELECT row_number, identifier, COUNT(*) OVER () AS n FROM import_job_rows
      WHERE job_id=@id AND phase='analyze' AND action='skip' AND json_extract(result_json,'$.code')='sales_import_receipt_present' ORDER BY row_number LIMIT ${SHOWN_REFUSED}`)
    .all<{ row_number: number; identifier: string | null; n: number }>({ id })
  return { count: Number(rows[0]?.n || 0), rows: rows.map((row) => ({ rowNumber: row.row_number, receipt: String(row.identifier ?? '') })) }
}

/** Lines without a receipt number, and the new receipt above them to which they are counted: a file sorted by product puts them below another one. */
async function attachedLines(db: D1Compat, id: string): Promise<{ count: number; rows: Array<{ rowNumber: number; name: string; receipt: string }> }> {
  const rows = await db.staging.prepare(`SELECT line.row_number, json_extract(line.data_json,'$._sales_group_key') AS receipt,
      COALESCE(NULLIF(json_extract(line.data_json,'$.name'),''), NULLIF(json_extract(line.data_json,'$.product_name'),''), NULLIF(json_extract(line.data_json,'$.sku'),''), json_extract(line.data_json,'$.barcode')) AS name, COUNT(*) OVER () AS n
    FROM import_job_source_rows line WHERE line.job_id=@id AND json_extract(line.data_json,'$._sales_group_key') IS NOT NULL
      AND json_extract(line.data_json,'$._sales_group_key') IN (SELECT identifier FROM import_job_rows WHERE job_id=@id AND phase='analyze' AND action='create')
    ORDER BY line.sequence LIMIT ${SHOWN_REFUSED}`).all<{ row_number: number; receipt: string; name: string | null; n: number }>({ id })
  return { count: Number(rows[0]?.n || 0), rows: rows.map((row) => ({ rowNumber: row.row_number, name: String(row.name ?? ''), receipt: String(row.receipt) })) }
}

/** Rows whose own choice writes no product field, and rows that were judged again. */
function rowsLeftOut(policy: Record<string, unknown>, judged: ReadonlyArray<JudgedRow>): string {
  const decisions = (policy.decisionsByRowNumber && typeof policy.decisionsByRowNumber === 'object' ? policy.decisionsByRowNumber : {}) as Record<string, RowDecision>
  return JSON.stringify([...Object.entries(decisions).filter(([, decision]) => decision?.action === 'skip' || ['merge_stock', 'skip_row'].includes(String(decision?.field_overrides?._action || ''))).map(([row]) => Number(row)),
    ...judged.map((row) => row.rowNumber)])
}

function groupByField(rows: ReadonlyArray<{ field: string; n: number; name: string | null; old_value: unknown; new_value: unknown }>): ImportFieldChange[] {
  const byField = new Map<string, ImportFieldChange>()
  for (const row of rows) {
    const change = byField.get(row.field) ?? { field: row.field, count: Number(row.n), examples: [] }
    change.examples.push({ name: String(row.name ?? ''), from: row.old_value, to: row.new_value })
    byField.set(row.field, change)
  }
  return [...byField.values()]
}

/** Values the file states for known products that stay unwritten: `from` is what the product keeps, `to` what the file says. */
async function planUnusedValues(db: D1Compat, job: ImportPlanJob, judged: ReadonlyArray<JudgedRow>): Promise<ImportFieldChange[]> {
  return groupByField(await db.staging.prepare(`SELECT field, n, name, old_value, new_value FROM (
      SELECT json_extract(entry.value,'$.field') AS field, COUNT(*) OVER (PARTITION BY json_extract(entry.value,'$.field')) AS n,
        ROW_NUMBER() OVER (PARTITION BY json_extract(entry.value,'$.field') ORDER BY job_row.row_number) AS place,
        json_extract(job_row.result_json,'$.data.name') AS name, json_extract(entry.value,'$.kept') AS old_value, json_extract(entry.value,'$.given') AS new_value
      FROM import_job_rows job_row, json_each(job_row.result_json,'$.unused') entry
      WHERE job_row.job_id=@id AND job_row.phase='analyze' AND job_row.action='update' AND job_row.row_number NOT IN (SELECT value FROM json_each(@left_out)))
    WHERE place<=${SHOWN_EXAMPLES} ORDER BY n DESC, field, place`)
    .all<{ field: string; n: number; name: string | null; old_value: unknown; new_value: unknown }>({ id: job.id, left_out: rowsLeftOut(parse(job.policy_json), judged) }))
}

async function planProductFields(db: D1Compat, job: ImportPlanJob, judged: ReadonlyArray<JudgedRow>): Promise<ImportFieldChange[]> {
  const policy = parse(job.policy_json)
  const chosen = policy.import_mode === 'replace_columns' && Array.isArray(policy.replace_columns) ? policy.replace_columns.map(String) : null
  const fields = SHOWN_FIELDS.filter((field) => !chosen || chosen.includes(field))
  // A product on several rows is one line: from what is stored to what is there at the end, the last row's value, and of two
  // prices the higher one unless the file replaces them.
  const higher = policy.import_mode === 'replace_all' || chosen ? [] : ['selling_price_usd', 'selling_price_khr', 'wholesale_price_usd', 'wholesale_price_khr']
  const rows = await db.staging.prepare(`WITH told AS (
      SELECT change.key AS field, job_row.row_number AS row_number, json_extract(job_row.result_json,'$.existingId') AS product,
        json_extract(job_row.result_json,'$.data.name') AS name, json_extract(change.value,'$.from') AS old_value, json_extract(change.value,'$.to') AS new_value
      FROM import_job_rows job_row, json_each(job_row.result_json,'$.changes') change
      WHERE job_row.job_id=@id AND job_row.phase='analyze' AND job_row.action='update' AND json_extract(job_row.result_json,'$.plannedMode') IS NOT 'merge_stock'
        AND change.key IN (SELECT value FROM json_each(@fields)) AND job_row.row_number NOT IN (SELECT value FROM json_each(@left_out))),
    last AS (
      SELECT field, row_number, name, new_value, FIRST_VALUE(old_value) OVER (PARTITION BY field, product ORDER BY row_number) AS old_value,
        ROW_NUMBER() OVER (PARTITION BY field, product ORDER BY CASE WHEN field IN (SELECT value FROM json_each(@higher)) THEN CAST(new_value AS REAL) END DESC, row_number DESC) AS pick
      FROM told)
    SELECT field, n, name, old_value, new_value FROM (
      SELECT field, name, old_value, new_value, COUNT(*) OVER (PARTITION BY field) AS n, ROW_NUMBER() OVER (PARTITION BY field ORDER BY row_number) AS place
      FROM last WHERE pick=1 AND new_value IS NOT old_value)
    WHERE place<=${SHOWN_EXAMPLES} ORDER BY n DESC, field, place`)
    .all<{ field: string; n: number; name: string | null; old_value: unknown; new_value: unknown }>({
      id: job.id, fields: JSON.stringify(fields), left_out: rowsLeftOut(policy, judged), higher: JSON.stringify(higher),
    })
  return withJudgedRows(groupByField(rows), judged, (row) => (row.plannedMode === 'merge_stock' ? [] : fields.filter((field) => row.changes[field]).map((field) => ({ field, ...row.changes[field] }))))
}
