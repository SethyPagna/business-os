// The record model every RECORDS float shares, and the adapter for the ones
// whose history is plain audit rows (a product, a customer, a supplier, a
// delivery contact).
//
// The owner, Sep 22 2026: "having records in sales, returns, stock changes,
// products, invoices, etc... make sure these records are having them there as
// well as in the actual audit log, all + filters + sections etc... like sales
// do before and after, by who etc... Compact rows, press to open etc..."
//
// One shape, one float, one change table. The sale's list is built by a closed
// Worker vocabulary (utils/saleRecords.ts) because a sale is changed by six
// different writers; a return's comes from its own endpoint; a product's and a
// contact's are audit rows read straight from GET /system/audit-logs. What
// differs between them is only HOW a row is labelled and formatted, so that is
// the whole of the adapter interface below -- everything else (loading,
// filtering by kind, press-to-open, the Field | Before | After table) is the
// one component in components/shared/RecordsFloat.tsx.
//
// The before/after values here are the ones the Audit Log page already shows:
// buildAuditFieldDiff is REUSED rather than reimplemented, so a product's
// Field history and its row in the Audit Log can never describe the same edit
// two different ways.

import type { ReactNode } from 'react'
import { buildAuditFieldDiff, formatAuditFieldLabel } from './auditLogFieldDiff.ts'
import { auditActionLabel, type LabelFn } from './auditVocabulary.ts'
import { fmtDateTime24 } from './formatters.ts'

export type RecordValue =
  | { state: 'known_value'; value: unknown }
  | { state: 'known_none' }
  | { state: 'unknown' }

export interface RecordChange {
  field: string
  before: RecordValue
  after: RecordValue
}

/** One row of a records list. The Worker emits exactly this shape. */
export interface RecordItem {
  id: string
  at?: string | null
  actor_username?: string | null
  /** Present only where the row genuinely carries a branch; never inferred. */
  branch_name?: string | null
  kind?: string | null
  via?: string | null
  subject?: string | null
  provenance_unknown?: boolean
  /** The source row's own number (an audit entry id), for the details float. */
  entry?: string | number | null
  changes?: RecordChange[] | null
}

/** One rendered line of the expanded Field | Before | After table. */
export interface RecordTableRow {
  key: string
  label: string
  before: ReactNode
  after: ReactNode
}

export interface RecordRenderContext {
  /** `(packKey, englishFallback) => translated`. */
  label: LabelFn
  t: (key: string) => string
  fmtUSD: (value: number | string) => string
  fmtKHR: (value: number | string) => string
}

/**
 * What one family of records calls its kinds and how it renders a value.
 *
 * Deliberately three functions and no data: the sale's rules are a closed
 * field->format table, a product's are "whatever column the route wrote", and
 * an interface that tried to express both as data would express neither well.
 */
export interface RecordsAdapter {
  /** Raw kind -> the kind this build knows. Never returns a raw identifier. */
  normalizeKind: (raw: unknown) => string
  /** The kind's label, in the reader's language. */
  kindLabel: (kind: string, ctx: RecordRenderContext) => string
  /** The before -> after rows of one record, already formatted. */
  fieldRows: (record: RecordItem, ctx: RecordRenderContext) => RecordTableRow[]
}

/**
 * The records array out of whatever a records endpoint returned.
 *
 * A record with no id cannot be selected or keyed, so the index is the
 * fallback: a malformed row stays visible instead of collapsing the list.
 */
export function normalizeRecordsResponse(payload: unknown): RecordItem[] {
  const body = (payload || {}) as { records?: unknown }
  const rows = Array.isArray(body.records) ? body.records : Array.isArray(payload) ? payload : []
  return rows
    .filter((row): row is Record<string, unknown> => !!row && typeof row === 'object')
    .map((row, index) => ({
      ...(row as unknown as RecordItem),
      id: String(row.id ?? `record-${index}`),
    }))
}

/** The kinds actually present, with counts, in first-seen order. */
export function recordKindCounts(records: RecordItem[], adapter: RecordsAdapter): Array<{ kind: string; count: number }> {
  const counts = new Map<string, number>()
  for (const record of records) {
    const kind = adapter.normalizeKind(record.kind)
    counts.set(kind, (counts.get(kind) || 0) + 1)
  }
  return [...counts.entries()].map(([kind, count]) => ({ kind, count }))
}

/**
 * Narrow by kind. An EMPTY selection means "all", not "none" -- clearing the
 * filter is how someone gets back to the default list, and answering it with
 * an empty float would read as "this record has no history".
 */
export function filterRecords(records: RecordItem[], kinds: ReadonlySet<string>, adapter: RecordsAdapter): RecordItem[] {
  if (!kinds || kinds.size === 0) return records
  return records.filter((record) => kinds.has(adapter.normalizeKind(record.kind)))
}

// ---------------------------------------------------------------------------
// Audit rows -> records (products, contacts, and anything else whose history
// is the audit trail itself).
// ---------------------------------------------------------------------------

export interface AuditRecordRow {
  id?: string | number | null
  action?: string | null
  entity?: string | null
  table_name?: string | null
  user_name?: string | null
  created_at?: string | null
  client_time?: string | null
  details?: string | null
  old_value?: string | null
  new_value?: string | null
}

function parseDetails(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null
  } catch {
    return null
  }
}

function epoch(raw: unknown): number {
  const value = String(raw || '').trim()
  if (!value) return 0
  const parsed = Date.parse(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`)
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * Audit rows as records, oldest first.
 *
 * `created_at` is the server's own clock and is what orders the list; the
 * device-supplied client_time is not used for ordering, for the same reason
 * lib/auditLogQuery.ts filters on server truth.
 *
 * A row with no before/after pair is still a record: "who deleted this, and
 * when" is a question this float exists to answer, and dropping the row for
 * having no diff would answer it with silence.
 */
export function auditRowsToRecords(rows: AuditRecordRow[] | null | undefined): RecordItem[] {
  const list = Array.isArray(rows) ? rows : []
  return list
    .map((row) => {
      const action = String(row.action || '').toLowerCase()
      const changes: RecordChange[] = buildAuditFieldDiff(row.old_value, row.new_value).map((diff) => ({
        field: diff.key,
        // A context row carries no old side. On a create that genuinely means
        // "there was nothing before"; on any other action it means the row
        // never recorded one -- two different answers, and saying "None" to
        // both claims evidence the second one does not have.
        before: diff.changeType === 'context' && action !== 'create'
          ? { state: 'unknown' as const }
          : diff.before === null ? { state: 'known_none' as const } : { state: 'known_value' as const, value: diff.before },
        after: diff.after === null ? { state: 'known_none' as const } : { state: 'known_value' as const, value: diff.after },
      }))
      // The reason the operator typed lives in `details`, never in the field
      // pair (the pair diffs COLUMNS). It is the single most-asked-for line on
      // an edit, so it gets its own row rather than staying inside a payload
      // nobody opens. Same rule the returns endpoint applies server-side.
      const reason = parseDetails(row.details)?.reason
      if (typeof reason === 'string' && reason.trim() && !changes.some((change) => change.field === 'reason')) {
        changes.push({ field: 'reason', before: { state: 'unknown' }, after: { state: 'known_value', value: reason.trim() } })
      }
      return {
        id: `audit:${row.id ?? ''}`,
        at: row.created_at || null,
        actor_username: row.user_name || null,
        // audit_logs has no branch column, so an audit-sourced record never
        // claims one. Inventing the reader's own branch would be a different,
        // unverifiable answer to "where did this happen".
        branch_name: null,
        kind: action,
        via: action === 'action_undo' ? 'undo' : action === 'action_redo' ? 'redo' : null,
        subject: null,
        entry: row.id ?? null,
        changes,
      }
    })
    .sort((left, right) => epoch(left.at) - epoch(right.at))
}

/**
 * A product's created date lives in ITS OWN Records (owner, 5 Oct: the
 * product list has no created-date filter). Audit rows only say "created" for
 * a product made through the app after that action was audited, so a product
 * whose creation was never audited (an import, a legacy row) would otherwise
 * have no creation line at all. The product's own created_at fills exactly
 * that gap and never doubles a real create row. No actor is claimed: the
 * column does not say who.
 */
export function withCreatedRecord(records: RecordItem[], createdAt: string | null | undefined, entityKey: string): RecordItem[] {
  const stamp = String(createdAt || '').trim()
  if (!stamp || records.some((record) => String(record.kind || '').toLowerCase() === 'create')) return records
  const created: RecordItem = {
    id: `created:${entityKey}`,
    at: stamp,
    actor_username: null,
    branch_name: null,
    kind: 'create',
    via: null,
    subject: null,
    changes: [],
  }
  return [created, ...records]
}

/**
 * An /api/system/audit-logs page as records, in the shape the float reads.
 *
 * The endpoint answers `{ items, total, ... }` and, on some paths, a bare
 * array; both are accepted here so the shape lives in one place instead of at
 * every call site.
 */
export function auditPayloadToRecords(payload: unknown): { records: RecordItem[] } {
  const body = payload as { items?: unknown } | null
  const rows = Array.isArray(payload) ? payload : Array.isArray(body?.items) ? body.items : []
  return { records: auditRowsToRecords(rows as AuditRecordRow[]) }
}

/**
 * The adapter for audit-sourced records.
 *
 * Labels come from the SHARED audit vocabulary, so a product's Field history
 * and the Audit Log page name the same action the same way in both packs. A
 * field name is a database column, which no pack can enumerate, so it falls
 * back to the readable Title Case the Audit Log's own diff view already uses.
 */
export const ENTITY_RECORDS_ADAPTER: RecordsAdapter = {
  normalizeKind: (raw) => String(raw ?? '').toLowerCase().trim() || 'update',
  kindLabel: (kind, ctx) => auditActionLabel(kind, ctx.label) || ctx.label('record_kind_other', 'Other change'),
  fieldRows: (record, ctx) => (Array.isArray(record.changes) ? record.changes : []).map((change) => ({
    key: change.field,
    label: entityFieldLabel(change.field, ctx.label),
    before: renderEntityValue(change.before, ctx, change.field),
    after: renderEntityValue(change.after, ctx, change.field),
  })),
}

/**
 * A column's label. The pack owns the words a person actually reads on a form
 * (price, barcode, phone, ...); anything else is a column name, and a readable
 * Title Case beats a key nobody translated.
 */
const ENTITY_FIELD_LABEL_KEYS: Record<string, [string, string]> = {
  // What a reset deleted (routes/system.ts figuresGone).
  sales: ['sales', 'Sales'],
  returns: ['returns', 'Returns'],
  products: ['products', 'Products'],
  customers: ['customers', 'Customers'],
  suppliers: ['suppliers', 'Suppliers'],
  delivery_contacts: ['reset_delivery_contacts_label', 'Delivery Contacts'],
  fees: ['fees', 'Expenses'],
  name: ['name', 'Name'],
  // Products an Undo or Redo left out, on its own line (cloudflare/src/routes/actionHistory.ts).
  kept: ['audit_field_kept', 'Left as they were'],
  barcode: ['barcode', 'Barcode'],
  category: ['category', 'Category'],
  brand: ['brand', 'Brand'],
  unit: ['unit', 'Unit'],
  description: ['description', 'Description'],
  image_path: ['image', 'Image'],
  is_active: ['active', 'Active'],
  phone: ['phone', 'Phone'],
  email: ['email', 'Email'],
  address: ['address', 'Address'],
  notes: ['notes', 'Notes'],
  reason: ['reason', 'Reason'],
  status: ['status', 'Status'],
  selling_price_usd: ['label_selling_price', 'Selling price'],
  wholesale_price_usd: ['wholesale_price', 'Wholesale price'],
  cost_price_usd: ['label_cost_purchase', 'Cost Price'],
  branch_id: ['branch', 'Branch'],
  supplier_name: ['supplier', 'Supplier'],
  customer_name: ['customer', 'Customer'],
  // Columns the Worker's own audited-column lists write (fees.ts's
  // FEE_AUDIT_COLUMNS, promotions.ts's rule input, settings.ts's key list).
  // Without a pack word these read as Title-Cased English -- "Amount Usd" --
  // in the Khmer pack too, on a table whose whole job is saying what moved.
  amount_usd: ['amount_usd', 'Amount (USD)'],
  amount_khr: ['amount_khr', 'Amount (KHR)'],
  fee: ['expense', 'Expense'],
  fee_type: ['fee_type', 'Type'],
  // The rest of an expense's audited columns, in the words the Expenses form
  // and list already show: a delete records every one of them.
  label: ['fee_label', 'Label'],
  fee_date: ['fee_date', 'Date'],
  sale_id: ['sale', 'Sale'],
  delivery_contact_id: ['courier', 'Courier'],
  title: ['title', 'Title'],
  return_type: ['return_type', 'Return type'],
  exchange_rate: ['exchange_rate', 'Exchange Rate'],
  // A read-switch flip (cloudflare/src/routes/runtime.ts) audits the switch state and the switch version it moved to.
  state: ['status', 'Status'],
  epoch: ['read_switch_epoch_label', 'Switch version'],
  session_idle_days: ['session_idle_label', 'End sign-ins not used for'],
  // The review of a customer's photo (cloudflare/src/routes/portal.ts).
  reward_points: ['points_reward', 'Reward points'],
  review_note: ['note', 'Note'],
  // What a removal was: Count, Broken or Lost (cloudflare/src/lib/lossSorting.ts).
  removal_kind: ['stock_reason_counts_as', 'Counts as'],
  marks: ['stock_reason_counts_as', 'Counts as'],
  // A discount that was asked for or given (cloudflare/src/lib/discountApproval.ts).
  sale: ['sale', 'Sale'],
  product: ['product', 'Product'],
  quantity: ['quantity', 'Quantity'],
  item_count: ['product_lines', 'Product lines'],
  whole_sale: ['pos_discount_whole_sale', 'Whole sale'],
  price_before_usd: ['audit_price_before', 'Price before'],
  price_after_usd: ['audit_price_after', 'Price after'],
  price_asked_usd: ['audit_price_asked', 'Price asked for'],
  price_answered_usd: ['audit_price_answered', 'Price approved'],
  percent: ['record_discount_percent', 'Discount (%)'],
  percent_answered: ['audit_percent_answered', 'Discount approved (%)'],
  limit: ['audit_discount_limit', 'Limit (%)'],
  below_cost: ['approval_below_cost', 'Below cost'],
  branch_name: ['branch', 'Branch'],
  note: ['note', 'Note'],
  requested_by: ['requested_by', 'Requested by'],
  reviewed_by: ['reviewed_by', 'Reviewed by'],
  reviewed_at: ['audit_answered_at', 'Answered at'],
  request_id: ['audit_request_number', 'Request no.'],
  receipt_number: ['receipt_number', 'Receipt number'],
}

/**
 * The Telegram forum-topic ids (cloudflare/src/lib/telegram.ts
 * TELEGRAM_TOPIC_KEYS), written under the 'settings' entity by the Settings
 * save AND by the /settopic command (lib/telegramTopicSetting.ts). The words
 * are the Settings screen's own; there each sits under its "Forum topics"
 * heading, so the heading goes in front here -- "Shift reports" alone would
 * not say it is where shift reports are SENT that moved. "Heading - Field" is
 * the Parent - Child form the diff builder already uses for a nested field.
 */
const TELEGRAM_TOPIC_FIELD_LABEL_KEYS: Record<string, [string, string]> = {
  telegram_topic_shift: ['telegram_topic_shift_label', 'Shift reports'],
  telegram_topic_sales: ['telegram_topic_sales_label', 'Sale invoices'],
  telegram_topic_status: ['telegram_topic_status_label', 'Status updates'],
  telegram_topic_returns: ['telegram_topic_returns_label', 'Returns'],
  telegram_topic_expenses: ['telegram_topic_expenses_label', 'Expenses & fees'],
  telegram_topic_stock: ['telegram_topic_stock_label', 'Stock in/out'],
  telegram_topic_reports: ['telegram_topic_reports_label', "Day's summary"],
  telegram_topic_alerts: ['telegram_topic_alerts_label', 'Test & alerts'],
  telegram_topic_system: ['telegram_topic_system_label', 'System alarms'],
}

/**
 * A return's kinds. CLOSED on the server (cloudflare/src/lib/returnRecords.ts's
 * RETURN_RECORD_KINDS), which is what makes a translated label possible for
 * every one of them; anything a newer Worker adds reads as "Other change"
 * rather than printing a raw snake_case identifier into the Khmer pack.
 */
export const RETURN_RECORD_KIND_KEYS: Record<string, [string, string]> = {
  return_created: ['record_kind_return_created', 'Return recorded'],
  return_updated: ['record_kind_return_updated', 'Return edited'],
  return_deleted: ['record_kind_return_deleted', 'Return deleted'],
  return_bulk_change: ['record_kind_return_bulk_change', 'Grouped return change'],
  return_replayed: ['record_kind_return_replayed', 'Return change replayed'],
  sale_status_changed: ['record_kind_sale_status_changed', 'Sale status changed'],
  return_changed: ['record_kind_other', 'Other change'],
}

/**
 * The return adapter. Its own kind vocabulary, and the SAME generic field rows
 * as a product or a contact -- a return's before/after pairs are audit columns,
 * so a second renderer for them would be a second way to describe one edit.
 */
export const RETURN_RECORDS_ADAPTER: RecordsAdapter = {
  normalizeKind: (raw) => {
    const kind = String(raw ?? '').toLowerCase().trim()
    return RETURN_RECORD_KIND_KEYS[kind] ? kind : 'return_changed'
  },
  kindLabel: (kind, ctx) => {
    const entry = RETURN_RECORD_KIND_KEYS[kind] || RETURN_RECORD_KIND_KEYS.return_changed
    return ctx.label(entry[0], entry[1])
  },
  fieldRows: (record, ctx) => ENTITY_RECORDS_ADAPTER.fieldRows(record, ctx),
}

/**
 * Is this record field an acquisition cost? The same key rule the Worker's
 * projectAcquisitionCosts applies to every response (cloudflare/src/lib/
 * acquisitionCostAccess.ts isAcquisitionCostKey) -- the Worker already strips
 * these from what a viewer without product_cost_view receives, and this is
 * the second lock: a Records float never prints one for such a viewer even if
 * a route forgets to project it. A dotted field is a nested key; any segment
 * that is a cost makes the whole field one.
 */
export function isAcquisitionCostField(field: string): boolean {
  return String(field || '').split('.').some((segment) => {
    const normalized = segment.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
    if (/(^|_)(delivery|courier)(_|$)/.test(normalized)) return false
    if (['actual_cost_usd', 'actual_cost_khr', 'actual_cost_count', 'actual_cost_before', 'actual_cost_after'].includes(normalized)) return false
    return /(^|_)(cost|costs|cogs|profit|margin|purchase_price|stock_value|removal_loss|positive_value|total_value)(_|$)/.test(normalized)
      || normalized === 'revenue_after_losses_usd' || normalized === 'credit_open_usd'
      || /^(supplier_)?(compensation|loss)_(usd|khr)$/.test(normalized)
  })
}

/** The record without its cost lines, unless the viewer may see costs. */
export function recordForViewer(record: RecordItem, canViewCosts: boolean): RecordItem {
  if (canViewCosts || !Array.isArray(record.changes)) return record
  const changes = record.changes.filter((change) => !isAcquisitionCostField(change.field))
  return changes.length === record.changes.length ? record : { ...record, changes }
}

export function entityFieldLabel(field: string, label: LabelFn): string {
  const topic = TELEGRAM_TOPIC_FIELD_LABEL_KEYS[field]
  if (topic) return `${label('telegram_topics_title', 'Forum topics')} - ${label(topic[0], topic[1])}`
  const entry = ENTITY_FIELD_LABEL_KEYS[field]
  return entry ? label(entry[0], entry[1]) : formatAuditFieldLabel(field)
}

/** Columns that store a word of a fixed list, with the pack's word for it. */
const ENTITY_VALUE_LABEL_KEYS: Record<string, Record<string, [string, string]>> = {
  removal_kind: { count: ['stock_reason_no_loss', 'No loss'], broken: ['stock_kind_broken', 'Broken'], lost: ['stock_kind_lost', 'Lost'] },
  below_cost: { Yes: ['yes', 'Yes'], No: ['no', 'No'] },
  whole_sale: { Yes: ['yes', 'Yes'] },
}

/** What a saved reason counted as and counts as now, in the line the server writes: "Water damage: not set -> broken; Expired: broken -> removed" (markHistory in cloudflare/src/lib/stockReason.ts). */
const REASON_MARK_LABEL_KEYS: Record<string, [string, string]> = {
  none: ['stock_reason_no_loss', 'No loss'], broken: ['stock_kind_broken', 'Broken'], lost: ['stock_kind_lost', 'Lost'],
  'not set': ['stock_reason_not_set', 'Not set'], new: ['stock_reason_not_set', 'Not set'], removed: ['deleted', 'Deleted'],
}

/** A stored value as the reader's language writes it; everything that is not such a word stays exactly as recorded. */
export function entityFieldValue(field: string, value: string, label: LabelFn): string {
  if (field === 'marks') {
    return value.replace(/: (none|broken|lost|not set|new) -> (none|broken|lost|not set|removed)(?=; |$)/g, (_, was: string, is: string) => `: ${label(...REASON_MARK_LABEL_KEYS[was])} → ${label(...REASON_MARK_LABEL_KEYS[is])}`)
  }
  const column = field.split('.').pop() || ''
  // A stored moment is UTC; it reads in shop time like the other times of the page.
  if (column.endsWith('_at') && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(value)) return fmtDateTime24(value)
  const word = ENTITY_VALUE_LABEL_KEYS[column]?.[value]
  return word ? label(word[0], word[1]) : value
}

/** A waiting request's line as the Worker wrote it, its opening words in the reader's language. */
export function reviewSummaryText(summary: string, label: LabelFn): string {
  return summary.replace(/^Delete fee(?= #\d)/, () => label('review_delete_expense', 'Delete expense'))
}

function renderEntityValue(value: RecordValue, ctx: RecordRenderContext, field = ''): string {
  if (value.state === 'unknown') return ctx.label('historical_details_unavailable', 'Historical details unavailable')
  if (value.state === 'known_none') return ctx.label('none', 'None')
  const raw = value.value
  if (typeof raw === 'boolean') return raw ? ctx.label('yes', 'Yes') : ctx.label('no', 'No')
  if (raw === null || raw === undefined || raw === '') return ctx.label('none', 'None')
  // A money column reads through the app's own formatters (house rounding and
  // the configured symbol), not as a bare number: "4.5" for a price is how a
  // reader loses a zero. Only a plain number is formatted; anything else
  // (a text a route wrote into the column) is shown exactly as recorded.
  const column = field.split('.').pop() || ''
  if ((column.endsWith('_usd') || column.endsWith('_khr')) && raw !== '' && Number.isFinite(Number(raw))) {
    return column.endsWith('_khr') ? ctx.fmtKHR(Number(raw)) : ctx.fmtUSD(Number(raw))
  }
  return entityFieldValue(field, String(raw), ctx.label)
}
