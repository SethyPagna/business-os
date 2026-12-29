import { Hono, type Context } from 'hono'
import { buildDeliveryContactExistsGuard, DELIVERY_CONTACT_MISSING_CODE, isDeliveryContactMissingError } from '../lib/contactDeleteGuard'
import { getDb } from '../lib/db'

// Positive answers only: a missing schema is re-probed on the next call, a
// present one stays present for the isolate (migrations only add).
const OPERATION_WRITE_SCHEMA: readonly SchemaObject[] = [
  { kind: 'table', name: 'fee_operation_receipts' },
  { kind: 'trigger', name: 'transfer_receipts_require_provenance_insert' },
]
let operationWritesAvailable = false

/** Fail closed until the complete additive release schema is available. */
async function operationWritesReady(db: ReturnType<typeof getDb>): Promise<boolean> {
  if (operationWritesAvailable) return true
  try {
    operationWritesAvailable = await schemaObjectsPresent(db, OPERATION_WRITE_SCHEMA)
    return operationWritesAvailable
  } catch {
    return false
  }
}
import { requireAuth, type SessionUser } from '../lib/auth'
import { buildAuditStatement, changedFields } from '../lib/audit'
import { getPermissionTier, getActionTier } from '../lib/permissions'
import { broadcast } from '../durable-objects/broadcastHub'
import { bumpVersions } from '../lib/cache'
import { assertRequiredUpdatedAtMatch, EXPECTED_UPDATED_AT_REQUIRED, getExpectedUpdatedAt, hasExpectedUpdatedAtField, writeConflictResponse, WriteConflictError } from '../lib/conflictControl'
import { maybeQueueForReview } from '../lib/reviewGate'
import { businessToday } from '../lib/businessDateWindow'
import { sendTelegramEvent, telegramMoney } from '../lib/telegram'
import { branchCanSell, branchCanSellNow } from '../lib/branchRoles'
import { branchEffectRefusal, branchRedirectTarget, effectGuardStatement, resolveBranchEffect } from '../lib/branchEffect'
import { normalizeTypedDate } from '../lib/batchCode'
import { actorSnapshot } from '../lib/actorSnapshot'
import { nativeChangeAmounts, type DecimalInput } from '../lib/moneyPrecision'
import { expenseReadsOn, foldFeeGroups, type FeeGroupRow, type FeeReportParts } from '../lib/expenseReads'
import { getPlanLimits } from '../lib/planTier'
import type { PhoneActor } from '../lib/phoneAccess'
import {
  canonicalFeeCreateRequest,
  feeCreateAuditStatement,
  feeOperationReceiptResponse,
  feeOperationReceiptStatement,
  feeRequestDigest,
  findFeeOperationReceipt,
  normalizeFeeRequestId,
  type FeeCreateIntent,
} from '../lib/feeOperationReceipt'
import type { Env } from '../index'
import { RIEL_CASH_NOT_HUNDREDS, rielCashAmountValid } from '../lib/saleStatusResolution'
import { schemaObjectsPresent, type SchemaObject } from '../lib/schemaObjectProbe'
import { anyOfSql, filterIds, filterNames } from '../lib/filterPicks'

// Historical label (owner rule: old records are never relabelled): the row's own branch-name snapshot
// when it has a non-blank one, else the live directory name. The SAME expression as
// branchHistoryNameSql in lib/stockInSessionsQuery.ts; test-cutover-ld-historical-readers-native.cjs pins every copy.
const branchHistoryNameSql = (snapshot: string, fallback: string): string =>
  `CASE WHEN trim(COALESCE(${snapshot},''),char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279))<>'' THEN ${snapshot} ELSE ${fallback} END`

// Standalone Fees page (migrations/0018_fees.sql) -- manual-entry fee
// records (tax, delivery, change, other) that can optionally be matched to
// an existing sale but survive independently of it. This is distinct from
// Inventory.tsx's read-only "Fees collected" stat card, which only ever
// summed tax + delivery off completed sales and had no individually
// editable record -- see progress.md for the full rationale.
//
// Gated behind a dedicated `fees` permission key rather than reusing
// `sales`/`inventory` -- fee records are money-bearing and edited/deleted
// independently of both those areas, so they get their own grant. Nobody
// has this permission by default until an admin explicitly grants it
// (Roles page), same as every other permission key in this app -- it does
// NOT silently fall back to any other permission.

// The expense writers' branch refusals: role-neutral (no Shop: the selling branch is LC Store after the cutover) and
// coded, so the client restates them from the pack keys named after the codes (api/branchRefusalLanguage.ts). Each
// sentence is the English of that pack key, word for word; scripts/test-cutover-li-pack-parity-pure.cjs pins it. They are
// defined here, not in lib/branchRoleGuards.ts, because tests load this route with its imports wired by name.
const FEE_BRANCH_INVALID_BODY = { error: 'Every expense must use an active selling branch.', code: 'fee_branch_invalid' } as const
const FEE_SALE_INVALID_BODY = { error: 'Choose an existing sale recorded at a selling branch.', code: 'fee_sale_invalid' } as const
const FEE_SALE_BRANCH_MISMATCH_BODY = { error: 'The linked sale and expense must use the same branch.', code: 'fee_sale_branch_mismatch' } as const
const FEE_TYPE_ARCHIVED_BODY = { error: 'That expense type is archived. Choose an active type.', code: 'fee_type_archived' } as const
const FEE_TYPE_UNKNOWN_BODY = { error: 'That expense type does not exist (it may have been renamed). Choose a type from the list.', code: 'fee_type_unknown' } as const
const feeTypeRefusal = (code: 'fee_type_archived' | 'fee_type_unknown') => (code === 'fee_type_unknown' ? FEE_TYPE_UNKNOWN_BODY : FEE_TYPE_ARCHIVED_BODY)

const app = new Hono<{ Bindings: Env; Variables: { user: SessionUser } }>()

// A fee shows the branch name it was recorded under (fees.branch_name, 0236),
// not today's directory name; the live name only fills a blank snapshot.
const FEE_BRANCH_NAME_SQL = branchHistoryNameSql('f.branch_name', 'b.name')

// The editable surface of an expense -- what a before/after row should show.
// created_by/created_by_name and the id/timestamps are bookkeeping, not an
// edit the operator made.
const FEE_AUDIT_COLUMNS = [
  'fee_type', 'label', 'amount_usd', 'amount_khr', 'fee_date',
  'sale_id', 'branch_id', 'delivery_contact_id', 'notes',
] as const
// The gate every expense route sits behind. routes/feesCatalog.ts (mounted ahead of this file) applies the same function.
export async function feesAccess(c: Context<{ Bindings: Env; Variables: { user: SessionUser } }>, next: () => Promise<void>) {
  const user = c.get('user')
  // Tier-aware, not the plain hasPermission() boolean check: 'fees' is a
  // REVIEW_TIER_KEYS section (permissions.ts), and a Review Required user
  // must reach every route below -- everything except delete is allowed
  // directly under that tier (see the DELETE handler below for the one
  // exception). Only 'none' 403s here; 'full' and 'review' both pass.
  if (getPermissionTier(user, 'fees') === 'none') return c.json({ error: 'Forbidden' }, 403)
  // A hidden read action does not revoke independently allowed writes.
  if ((c.req.method === 'GET' || c.req.method === 'HEAD') && getActionTier(user, 'fees', 'view') === 'none') {
    return c.json({ error: 'Forbidden' }, 403)
  }
  await next()
}
app.use('*', requireAuth)
app.use('*', feesAccess)

// Which fee rows the cached sales snapshot reads: a delivery-type row or a row with a delivery contact (see lib/feeSalesImpact.ts for the proof).
// This block is a BYTE-IDENTICAL copy of lib/feeSalesImpact.ts, kept inline so the many tests that load this module with a hand-built require map need no new
// stub; test-fee-sales-impact-pure.cjs fails if the copies drift.
// feeSalesImpact:begin
export type FeeSnapshotShape = { fee_type?: unknown; delivery_contact_id?: unknown } | null | undefined

export function feeAffectsSalesSnapshot(fee: FeeSnapshotShape): boolean {
  if (!fee) return false
  if ((fee.fee_type ?? '') === 'delivery') return true
  return fee.delivery_contact_id != null && fee.delivery_contact_id !== ''
}

export function feeWriteNeedsSalesBump(before: FeeSnapshotShape, after: FeeSnapshotShape): boolean {
  return feeAffectsSalesSnapshot(before) || feeAffectsSalesSnapshot(after)
}
// feeSalesImpact:end


// 'expense' joined with the old-system expense migration (Part 379): 4,240
// historical entries carry it, and manual entry offers it. Without it here,
// normalizeFeeType would silently rewrite a saved 'expense' back to 'other'.
export const FEE_TYPES = Object.freeze(['tax', 'delivery', 'change', 'expense', 'other'])
type FeeType = (typeof FEE_TYPES)[number]

type FeeRow = {
  id: number
  fee_type: FeeType
  label: string | null
  amount_usd: number
  amount_khr: number
  fee_date: string
  sale_id: number | null
  branch_id: number | null
  branch_name?: string | null
  delivery_contact_id: number | null
  delivery_contact_name?: string | null
  notes: string | null
  created_by: number | null
  created_by_name: string | null
  created_at: string
  updated_at: string
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

function toNumber(value: unknown, fallback = 0): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

// Missing version is deliberately legacy-compatible, including frozen requests
// that have not reached the server yet. It is not a fresh-input admission proof.
const FEE_RIEL_CASH_REFUSAL = { error: 'Riel paid in cash must be whole 100 riel notes.', code: RIEL_CASH_NOT_HUNDREDS }

// An expense has been paid, so its date is never ahead: one day is allowed for a device whose clock runs fast.
const FEE_FUTURE_DATE_REFUSAL = { error: 'The date cannot be after today. កាលបរិច្ឆេទមិនអាចនៅក្រោយថ្ងៃនេះទេ។', code: 'date_in_future' }
const feeDateAhead = (date: string): boolean => Date.parse(date) - Date.parse(businessToday()) > 86_400_000

function feeMoneyVersion(body: Record<string, unknown>): 1 | undefined {
  if (!Object.prototype.hasOwnProperty.call(body, 'fee_money_version')) return undefined
  if (body.fee_money_version !== 1) throw new Error('invalid_fee_money_version')
  return 1
}

function feeMoney(body: Record<string, unknown>, currency: 'usd' | 'khr', version: 1 | undefined, fallback = 0): number {
  const snake = `amount_${currency}`, camel = currency === 'usd' ? 'amountUsd' : 'amountKhr'
  const present = Object.prototype.hasOwnProperty.call(body, snake) || Object.prototype.hasOwnProperty.call(body, camel)
  if (!present) return fallback
  if (!version) return round2(Math.max(toNumber(body[snake] ?? body[camel]), 0))
  // Preserve explicit null/blank for strict validation rather than coalescing.
  const value = (Object.prototype.hasOwnProperty.call(body, snake) ? body[snake] : body[camel]) as DecimalInput
  const change = nativeChangeAmounts({ paidUsd: currency === 'usd' ? value : 0,
    paidKhr: currency === 'khr' ? value : 0, payableUsd: 0, exchangeRate: 1, changeExchangeRate: 1 })
  return currency === 'usd' ? change.changeUsd : change.changeKhr
}

function normalizeFeeType(value: unknown): FeeType {
  const normalized = String(value || '').trim().toLowerCase()
  return FEE_TYPES.includes(normalized) ? (normalized as FeeType) : 'other'
}

// The catalog key of a label or a type name: edge and repeated whitespace (space, tab, line breaks, no-break space) collapsed to
// one space, lower-cased in ASCII only because SQLite's lower() folds ASCII alone. feeNameKeySql() is the same normalisation as an
// SQL expression, so a stored value and a typed name always meet on one key. Plain `lower(trim(column))` is NOT that: it keeps
// repeated and embedded whitespace, so an old label saved as "Bike  courier" was listed but answered 404 to a rename.
const NAME_KEY_SPACE = /[ \t\n\r\u00a0]+/g
/** The name with edge whitespace dropped and every run of whitespace made one space; the case stays as written. */
export function collapseFeeName(value: string): string {
  return value.replace(NAME_KEY_SPACE, ' ').replace(/^ | $/g, '')
}
export function feeNameKey(value: string): string {
  return collapseFeeName(value).replace(/[A-Z]/g, (letter) => letter.toLowerCase())
}

/** feeNameKey() as SQL over a text column (NULL reads as empty). The doubling replace runs 7 times: runs of up to 128 spaces collapse. */
export function feeNameKeySql(column: string): string {
  let expression = `COALESCE(${column}, '')`
  for (const code of [9, 10, 13, 160]) expression = `replace(${expression}, char(${code}), ' ')`
  for (let pass = 0; pass < 7; pass += 1) expression = `replace(${expression}, '  ', ' ')`
  return `lower(trim(${expression}))`
}

export const FEE_TYPE_NAME_MAX_CHARS = 40

/** A custom type name: one to FEE_TYPE_NAME_MAX_CHARS characters, single-spaced, no control characters. */
export function normalizeFeeTypeName(value: unknown): string | null {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  // eslint-disable-next-line no-control-regex
  if (!text || /[\u0000-\u001f\u007f]/.test(text)) return null
  return [...text].length > FEE_TYPE_NAME_MAX_CHARS ? null : text
}

type CatalogTypeRow = { name: string; archived_at: string | null }

/** The custom type row a name belongs to, or null (also null when the catalog table is not migrated yet). */
export async function findCustomFeeType(db: ReturnType<typeof getDb>, name: string): Promise<CatalogTypeRow | null> {
  try {
    return (await db.prepare('SELECT name, archived_at FROM fee_types WHERE name_key = @key').get<CatalogTypeRow>({ key: feeNameKey(name) })) ?? null
  } catch (error) {
    // Before migration 0292 there is no custom type; any other failure is a real one and must not read as "no such type".
    if (/no such table/i.test(String((error as Error)?.message || ''))) return null
    throw error
  }
}

export type FeeTypeResolution = { ok: true; type: FeeType } | { ok: false; code: 'fee_type_archived' | 'fee_type_unknown' }

/**
 * The type an expense is saved with. A built-in name saves as itself; an ACTIVE custom type saves under its catalog
 * spelling; an archived custom type is refused for a new choice but kept when the expense already has it (history stays
 * editable). A name that is neither built-in nor in the catalog (a type renamed or removed since the form was opened, a stale
 * draft, a retried request) is refused as fee_type_unknown: saving it as 'other' would book the expense under the wrong type
 * without a word. An expense that already carries that very text keeps it.
 */
export async function resolveFeeType(db: ReturnType<typeof getDb>, value: unknown, current: string | null = null): Promise<FeeTypeResolution> {
  const builtin = normalizeFeeType(value)
  const text = String(value ?? '').trim()
  if (builtin !== 'other' || !text || text.toLowerCase() === 'other') return { ok: true, type: builtin }
  const custom = await findCustomFeeType(db, text)
  if (!custom) return current != null && feeNameKey(current) === feeNameKey(text) ? { ok: true, type: current as FeeType } : { ok: false, code: 'fee_type_unknown' }
  if (!custom.archived_at || (current != null && feeNameKey(current) === feeNameKey(custom.name))) return { ok: true, type: custom.name }
  return { ok: false, code: 'fee_type_archived' }
}

/** The type a list filter names: built-in, any custom spelling (archived included, so its expenses stay findable), else the text itself (matches only expenses that carry exactly it; never the 'other' ones). */
export async function resolveFeeTypeFilter(db: ReturnType<typeof getDb>, value: unknown): Promise<FeeType> {
  const builtin = normalizeFeeType(value)
  const text = String(value ?? '').trim()
  if (builtin !== 'other' || !text || text.toLowerCase() === 'other') return builtin
  return (await findCustomFeeType(db, text))?.name ?? (text as FeeType)
}

/** resolveFeeTypeFilter for a list: one choice reads as before, several custom names share one catalog statement. A blank choice names no type (not 'other'). */
async function resolveFeeTypeFilters(db: ReturnType<typeof getDb>, choices: string[]): Promise<string[]> {
  const names = choices.filter((name) => name.trim())
  if (names.length === 1) return [await resolveFeeTypeFilter(db, names[0])]
  const custom = new Set(names.filter((name) => normalizeFeeType(name) === 'other' && name.toLowerCase() !== 'other'))
  const stored = new Map<string, string>()
  if (custom.size) {
    try {
      const rows = await db.prepare('SELECT name, name_key FROM fee_types WHERE name_key IN (SELECT value FROM json_each(@keys))')
        .all<{ name: string; name_key: string }>({ keys: JSON.stringify([...custom].map(feeNameKey)) })
      for (const row of rows || []) stored.set(row.name_key, row.name)
    } catch (error) {
      if (!/no such table/i.test(String((error as Error)?.message || ''))) throw error
    }
  }
  return [...new Set(names.map((name) => (custom.has(name) ? stored.get(feeNameKey(name)) ?? name : normalizeFeeType(name))))]
}

function normalizeText(value: unknown, maxLength = 500): string | null {
  const str = typeof value === 'string' ? value.trim() : ''
  if (!str) return null
  return str.length > maxLength ? str.slice(0, maxLength) : str
}

function optionalPositiveId(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null
  const id = Number(value)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

async function requireDeliveryContact(db: ReturnType<typeof getDb>, value: unknown): Promise<number | null> {
  const id = optionalPositiveId(value)
  if (value !== undefined && value !== null && value !== '' && id == null) throw new Error('INVALID_DELIVERY_CONTACT')
  if (id == null) return null
  const row = await db.prepare('SELECT id FROM delivery_contacts WHERE id = @id').get<{ id: number }>({ id })
  if (!row) throw new Error('INVALID_DELIVERY_CONTACT')
  return id
}

// `redirect` is set only when the expense is booked to the ACTIVE successor of the retired branch its sale was made
// at (Old Shop -> LC Store): the in-batch guard re-proves that chain at commit.
type FeeLink = { saleId: number | null; branchId: number; redirect?: { addressed: number; effect: number } }

async function resolveFeeLink(
  db: ReturnType<typeof getDb>,
  saleValue: unknown,
  branchValue: unknown,
  // An EDIT passes the branch the expense is already booked to: leaving it unchanged never re-asks "is it active".
  existingBranchId: number | null = null,
  // The active branch the operator confirmed for an expense addressed to a retired branch (X-Branch-Redirect).
  redirectTarget: number | null = null,
): Promise<FeeLink> {
  const saleId = optionalPositiveId(saleValue)
  const requestedBranchId = optionalPositiveId(branchValue)
  if (saleValue !== undefined && saleValue !== null && saleValue !== '' && saleId == null) {
    throw new Error('INVALID_SALE')
  }
  if (branchValue !== undefined && branchValue !== null && branchValue !== '' && requestedBranchId == null) {
    throw new Error('INVALID_BRANCH')
  }

  // Selling is a branch ROLE, never the display name: after the branch
  // consolidation the only selling branch is called "LC Store".
  const branchRows = () => db.prepare('SELECT id,name,role,is_active,successor_branch_id FROM branches')
    .all<{ id: number; name: string | null; role: string | null; is_active: number | null; successor_branch_id: number | null }>()

  if (saleId != null) {
    const sale = await db.prepare(`
      SELECT s.id, s.branch_id
      FROM sales s
      WHERE s.id=@saleId
    `).get<{ id: number; branch_id: number | null }>({ saleId })
    const saleBranchId = Number(sale?.branch_id)
    if (!sale || !Number.isSafeInteger(saleBranchId) || saleBranchId <= 0) throw new Error('INVALID_SALE')
    // An expense is cash that leaves a drawer. It is booked to the branch the
    // sale was recorded at while that branch is active, and to the ACTIVE
    // selling branch the operator confirmed once it is retired (an old Shop
    // sale after the cutover; branch_redirect_required until confirmed): Old
    // Shop has no drawer, so an expense booked there would leave the LC Store
    // drawer reading short. The sale link keeps the provenance. An edit that
    // leaves the branch unchanged keeps it.
    const rows = await branchRows()
    const saleBranch = rows.find((row) => Number(row.id) === saleBranchId)
    if (!saleBranch || !branchCanSell(saleBranch)) throw new Error('INVALID_SALE')
    if (Number(saleBranch.is_active ?? 1) === 1) {
      if (saleBranch.successor_branch_id != null) throw new Error('INVALID_SALE')
      if (requestedBranchId != null && requestedBranchId !== saleBranchId) throw new Error('SALE_BRANCH_MISMATCH')
      return { saleId, branchId: saleBranchId }
    }
    if (existingBranchId != null && (requestedBranchId == null || requestedBranchId === existingBranchId)) {
      return { saleId, branchId: existingBranchId }
    }
    const effect = resolveBranchEffect(rows, saleBranchId, { sells: true, target: redirectTarget })
    if (requestedBranchId != null && requestedBranchId !== saleBranchId && requestedBranchId !== effect.effectBranchId) throw new Error('SALE_BRANCH_MISMATCH')
    return { saleId, branchId: effect.effectBranchId, redirect: { addressed: saleBranchId, effect: effect.effectBranchId } }
  }

  if (requestedBranchId == null) throw new Error('BRANCH_REQUIRED')
  const branch = await db.prepare('SELECT id,name,role,is_active FROM branches WHERE id=@id')
    .get<{ id: number; name: string | null; role: string | null; is_active: number | null }>({ id: requestedBranchId })
  if (!branch) throw new Error('INVALID_BRANCH')
  if (!branchCanSellNow(branch)) {
    const retiredSeller = Number(branch.is_active ?? 1) !== 1 && branchCanSell(branch)
    if (!retiredSeller) throw new Error('INVALID_BRANCH')
    // History stays editable: an old expense booked to a branch that has since been retired (Old Shop) may be edited
    // WITHOUT moving it. A NEW expense, or one moved there, is addressed to a disabled branch: it is booked to the
    // active selling branch the operator confirmed (branch_redirect_required until then).
    if (existingBranchId != null && requestedBranchId === existingBranchId) return { saleId: null, branchId: requestedBranchId }
    const effect = resolveBranchEffect(await branchRows(), requestedBranchId, { sells: true, target: redirectTarget })
    return { saleId: null, branchId: effect.effectBranchId, redirect: { addressed: requestedBranchId, effect: effect.effectBranchId } }
  }
  return { saleId: null, branchId: requestedBranchId }
}

// Labels are reusable tags (the /labels endpoint below feeds them back as
// suggestions), so a whole sentence typed into one poisons the suggestion
// list forever. Cap: 6 whitespace-separated words / 60 chars, enforced on
// BOTH ends (FeeForm clamps live; this guards imports and raw API calls).
// Khmer script has no spaces, so the word cap is effectively latin-only --
// the char cap is what bounds an unspaced Khmer sentence.
export const FEE_LABEL_MAX_WORDS = 6
export const FEE_LABEL_MAX_CHARS = 60

export function normalizeFeeLabel(value: unknown): string | null {
  const str = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : ''
  if (!str) return null
  const words = str.split(' ').slice(0, FEE_LABEL_MAX_WORDS).join(' ')
  return words.length > FEE_LABEL_MAX_CHARS ? words.slice(0, FEE_LABEL_MAX_CHARS).trim() : words
}

function normalizeDate(value: unknown): string {
  const str = typeof value === 'string' ? value.trim() : ''
  // fee_date is a business CALENDAR date. Values typed in the app follow its
  // day-first convention, while an ISO timestamp from an older integration
  // still needs Cambodia's calendar-day conversion.
  const typed = normalizeTypedDate(str)
  if (typed && !/^\d{4}-\d{1,2}-\d{1,2}[T ]\d{1,2}:/.test(str)) return typed
  if (/^\d{4}-\d{1,2}-\d{1,2}[T ]\d{1,2}:/.test(str)) {
    const parsed = new Date(str)
    if (!Number.isNaN(parsed.getTime())) return businessToday(parsed.getTime())
  }
  return businessToday()
}

/** Full days use the booked business date. Exact moments use entry time,
 * matching Reports' expense cohort, with an exclusive UTC upper bound. */
export function feeRangePredicate(query: Record<string, string>): { sql: string; params: Record<string, unknown> } {
  const startDate = String(query.from || query.startDate || '').trim()
  const endDate = String(query.to || query.endDate || '').trim()
  const validDate = (value: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(`${value}T00:00:00Z`))
    && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value
  if ((startDate && !validDate(startDate)) || (endDate && !validDate(endDate))) throw new RangeError('Expense dates must use valid YYYY-MM-DD dates')
  if (startDate && endDate && startDate > endDate) throw new RangeError('Expense end date must not precede the start date')
  if (query.startTime || query.endTime) throw new RangeError('Use createdFrom and createdTo together for an exact expense time range')
  const from = String(query.createdFrom || '').trim()
  const to = String(query.createdTo || '').trim()
  if (!!from !== !!to) throw new RangeError('createdFrom and createdTo must be provided together')
  if (from && to) {
    const bound = (value: string): string => {
      const match = /^(\d{4}-\d{2}-\d{2})[T ](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?([zZ]|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/.exec(value)
      if (!match || !validDate(match[1])) throw new RangeError('createdFrom and createdTo must be valid timestamps')
      const parsed = new Date(match[2] ? value.replace(' ', 'T') : `${value.replace(' ', 'T')}Z`)
      if (!Number.isFinite(parsed.getTime())) throw new RangeError('createdFrom and createdTo must be valid timestamps')
      return parsed.toISOString().slice(0, 19).replace('T', ' ')
    }
    const createdFrom = bound(from), createdTo = bound(to)
    if (createdFrom >= createdTo) throw new RangeError('createdTo must be after createdFrom')
    return { sql: 'datetime(f.created_at) >= @createdFrom AND datetime(f.created_at) < @createdTo', params: { createdFrom, createdTo } }
  }
  const clauses: string[] = []
  const params: Record<string, unknown> = {}
  if (startDate) { clauses.push('f.fee_date >= @startDate'); params.startDate = startDate }
  if (endDate) { clauses.push('f.fee_date <= @endDate'); params.endDate = endDate }
  return { sql: clauses.length ? clauses.join(' AND ') : '1=1', params }
}

/**
 * The branch filter of the expense statements, written `+f.branch_id = @branchId`. A plain `f.branch_id = ?` lets the planner start from
 * idx_fees_branch_id / idx_fees_branch_created_dt and read, with a table lookup each, every expense of the branch (after the consolidation, nearly
 * all of them) instead of the date or time window that was asked for; the unary plus keeps the equality out of index selection, so the window's index
 * leads and the branch is checked on those rows. The plus also drops the column's integer affinity, so the id is bound as a NUMBER. Only decimal
 * digits are an id (Number() would also read `0x1`, `1e0` and `1.0` as branch 1); anything else matches no expense, as `branch_id = 'abc'` always did.
 * `windowed` is false for an aggregate over every expense (the report with no dates): there is no window for the equality to hijack, and the branch
 * index reads just the branch, so the plain equality stays and the planner chooses.
 */
function feeBranchClause(raw: unknown, params: Record<string, unknown>, windowed = true): string {
  const ids = branchIdPicks(raw)
  if (!ids.length) return '1 = 0'
  return anyOfSql(windowed ? '+f.branch_id' : 'f.branch_id', 'branchId', ids, params)
}

/** The readable ids of a branch choice; a word that is not decimal digits adds nothing. Throws RangeError above the limit. */
export function branchIdPicks(raw: unknown): number[] {
  return [...new Set(filterIds(raw) ?? [])]
}

export type FeeListPage = {
  fees: Array<Record<string, unknown>>
  total: number
  summary: Array<{ fee_type: string; count: number; total_usd: number; total_khr: number }>
}

/**
 * The keyset form of the list (the export, behind the read switch `expense_reads`). `upToId` keeps rows created after the export began out of every page
 * and out of the totals; `after` resumes below the last row served, in the list's own order (fee_date, then id, both descending); `rowsOnly` skips the
 * totals, which only the first page needs. The rows statement keeps its text, ORDER BY and LIMIT: only its WHERE gains the two clauses.
 */
export type FeeKeyset = { upToId?: number | null; after?: { feeDate: string; id: number } | null; rowsOnly?: boolean }

/**
 * The filtered expense rows (newest fee_date first, then id; `limit` and `offset` as given) and the filtered totals.
 * Search matches label/notes/fee_type, the same "one field, several columns" pattern sales.ts's list endpoint already uses
 * rather than a bespoke per-page search implementation. Throws RangeError for a bad date parameter.
 * routes/feesCatalog.ts calls this for the expense half of the merged list, so the two lists filter identically.
 * `viewer` is the signed-in staff account (lib/phoneSearchGuard.ts); absent = no session, which keeps the restricted search.
 */
export async function queryFeeList(db: ReturnType<typeof getDb>, query: Record<string, string>, limit: number, offset: number, keyset?: FeeKeyset, viewer?: PhoneActor): Promise<FeeListPage> {
  const { search, fee_type: feeType, sale_id: saleId, branch_id: branchId, delivery_contact_id: deliveryContactId } = query

  const range = feeRangePredicate(query)
  const conditions: string[] = [range.sql]
  const params: Record<string, unknown> = { ...range.params }
  if (keyset?.upToId != null) {
    conditions.push('+f.id <= @keysetHi') // the plus keeps the bound from steering the planner onto the primary key (see saleScope's branch filter)
    params.keysetHi = keyset.upToId
  }
  if (keyset?.after) {
    // The date bound lets idx_fees_fee_date start at the cursor; the second term settles the rows of the cursor's own day.
    conditions.push('(f.fee_date <= @afterDate AND (f.fee_date < @afterDate OR f.id < @afterId))')
    params.afterDate = keyset.after.feeDate
    params.afterId = keyset.after.id
  }

  if (search && search.trim()) {
    // A label or note that is a number shows masked to an account without the full-phone permission, so it reads as empty here.
    const [{ phoneSearchAccessOf }, { searchableColumnSql }] = await Promise.all([import('../lib/phoneAccess'), import('../lib/phoneSearchGuard')])
    const access = phoneSearchAccessOf(viewer)
    conditions.push(`(${searchableColumnSql('f.label', access)} LIKE @search OR ${searchableColumnSql('f.notes', access)} LIKE @search OR f.fee_type LIKE @search)`)
    params.search = `%${search.trim()}%`
  }
  const types = filterNames(feeType)
  if (types.length) {
    // With dates the walk stays on idx_fees_fee_date: a type such as delivery holds years of expenses, and several types hold more.
    const column = params.startDate || params.endDate ? '+f.fee_type' : 'f.fee_type'
    conditions.push(anyOfSql(column, 'feeType', await resolveFeeTypeFilters(db, types), params))
  }
  if (saleId && saleId.trim()) {
    conditions.push('f.sale_id = @saleId')
    params.saleId = Number(saleId)
  }
  if (branchId && branchId.trim()) {
    // branch_id is nullable on the row itself (a fee doesn't have to be
    // tied to a branch) -- this filter only ever narrows to a SPECIFIC
    // branch when asked, same as sale_id above; there's no "unassigned"
    // variant requested anywhere else in this file's filter set, so none
    // is added here either.
    conditions.push(feeBranchClause(branchId, params))
  }
  if (deliveryContactId && deliveryContactId.trim()) {
    conditions.push('f.delivery_contact_id = @deliveryContactId')
    params.deliveryContactId = Number(deliveryContactId)
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''

  const rows = await db.prepare(`
    SELECT f.*, s.receipt_number AS sale_receipt_number, ${FEE_BRANCH_NAME_SQL} AS branch_name,
      dc.name AS delivery_contact_name
    FROM fees f
    LEFT JOIN sales s ON s.id = f.sale_id
    LEFT JOIN branches b ON b.id = f.branch_id
    LEFT JOIN delivery_contacts dc ON dc.id = f.delivery_contact_id
    ${where}
    ORDER BY f.fee_date DESC, f.id DESC
    LIMIT @limit OFFSET @offset
  `).all<Record<string, unknown>>({ ...params, limit, offset })

  if (keyset?.rowsOnly) return { fees: rows || [], total: 0, summary: [] }
  const summaryRows = await db.prepare(`
    SELECT fee_type, COUNT(*) as count, COALESCE(SUM(amount_usd), 0) as total_usd, COALESCE(SUM(amount_khr), 0) as total_khr
    FROM fees f
    ${where}
    GROUP BY fee_type
  `).all<{ fee_type: string; count: number; total_usd: number; total_khr: number }>(params)
  // Every filtered row falls in exactly one fee_type group (NULL included),
  // so the grouped counts add up to COUNT(*) without a second scan.
  const total = (summaryRows || []).reduce((sum, row) => sum + (Number(row.count) || 0), 0)
  return { fees: rows || [], total, summary: summaryRows || [] }
}

// GET /api/fees -- list, newest fee_date first, with optional filters.
app.get('/', async (c) => {
  const query = c.req.query()
  const limit = Math.min(Math.max(toNumber(query.limit, 100), 1), 500)
  const offset = Math.max(toNumber(query.offset, 0), 0)
  let page: FeeListPage
  try {
    page = await queryFeeList(getDb(c.env), query, limit, offset, undefined, c.get('user'))
  } catch (error) {
    if (error instanceof RangeError) return c.json({ error: error.message }, 400)
    throw error
  }
  return c.json({
    fees: page.fees,
    total: page.total,
    limit,
    offset,
    summary: page.summary,
  })
})

/**
 * The report's four figures from ONE pass over the expense table (read switch `expense_reads`) instead of four: the rows are grouped by day, type and
 * label key and folded in lib/expenseReads.ts. Null = answer with the four statements: the switch is off, the window holds more expenses than the plan
 * lets the Worker fold (expenseReportFoldMaxRows), the window is not bounded on both ends and the plan does not fold those (expenseReportFoldUnboundedWindows:
 * Free skips them, which is how its all-time report reads what 6.0.1053 reads), or a figure sits on a rounding boundary where a sum of sums could round
 * differently from the sum.
 *
 * The cap is on ROWS and is applied inside the scan (the subquery stops after cap + 1 rows), so a window over it is turned away after reading about cap
 * rows rather than after grouping the whole table, and the Worker never decodes or folds more than `cap` groups (a window has at most as many groups as
 * rows). A window with at most `cap` rows is read whole, so its groups are exactly the ones the unlimited statement would return.
 */
async function groupedFeeReport(env: Env, db: ReturnType<typeof getDb>, where: string, params: Record<string, unknown>, bounded: boolean): Promise<FeeReportParts | null> {
  if (!(await expenseReadsOn(env))) return null
  const limits = getPlanLimits(env)
  // A window without both dates is most or all of the table: where the plan cannot fold that, do not even try (the attempt would only be read and thrown away)
  if (!bounded && !limits.expenseReportFoldUnboundedWindows) return null
  const cap = limits.expenseReportFoldMaxRows
  const groups = await db.prepare(`
    SELECT s.fee_date AS d, s.fee_type AS t, lower(trim(COALESCE(s.label, ''))) AS k, MIN(TRIM(s.label)) AS label,
      COUNT(*) AS n, SUM(s.amount_usd) AS usd, SUM(s.amount_khr) AS khr
    FROM (SELECT f.fee_date, f.fee_type, f.label, f.amount_usd, f.amount_khr FROM fees f WHERE ${where} LIMIT @rowCap) s
    GROUP BY s.fee_date, s.fee_type, lower(trim(COALESCE(s.label, '')))
  `).all<FeeGroupRow>({ ...params, rowCap: cap + 1 })
  if (!groups) return null
  let rows = 0
  for (const group of groups) rows += Number(group.n) || 0
  return rows <= cap ? foldFeeGroups(groups) : null
}

// GET /api/fees/report?startDate&endDate&branchId -- fee totals over a range
// for the Reports hub: range totals, a per-day series (keyed on fee_date, the
// effective date the fee is booked to, not created_at), and a per-fee-type
// breakdown. Registered before /:id so 'report' is not eaten by the id param
// route. Auto-gated by the fees-permission middleware above.
app.get('/report', async (c) => {
  const db = getDb(c.env)
  const query = c.req.query()
  let range: ReturnType<typeof feeRangePredicate>
  try { range = feeRangePredicate(query) } catch (error) { return c.json({ error: (error as Error).message }, 400) }
  const clauses: string[] = [range.sql]
  const params: Record<string, unknown> = { ...range.params }
  try { if (query.branchId) clauses.push(feeBranchClause(query.branchId, params, range.sql !== '1=1')) } catch (error) { return c.json({ error: (error as Error).message }, 400) }
  const where = clauses.length ? clauses.join(' AND ') : '1=1'
  // Sum BOTH currencies. Fees are recorded in EITHER USD or KHR (never both
  // on one row -- confirmed in data: 186 USD-only vs 4,054 KHR-only), so a
  // report that only summed amount_usd showed "$0.00" for a whole month of
  // real KHR-denominated fees (user report: "fees showing no rows even
  // though there are many fees"). No conversion is applied -- there is no
  // per-fee stored rate and the global one can be blank -- so both raw
  // totals are returned and the UI shows "$X · Y៛".
  const money = 'ROUND(COALESCE(SUM(amount_usd), 0), 2) AS amount_usd, ROUND(COALESCE(SUM(amount_khr), 0), 0) AS amount_khr'
  // bounded = both ends of the window are given (two booked dates, or an exact time range); anything else reads most of the table
  const bounded = ('startDate' in range.params && 'endDate' in range.params) || ('createdFrom' in range.params && 'createdTo' in range.params)
  const grouped = await groupedFeeReport(c.env, db, where, params, bounded)
  const [totals, days, byType, byCategory] = grouped ? [grouped.totals, grouped.days, grouped.byType, grouped.byCategory] : await Promise.all([
    db.prepare(`SELECT COUNT(*) AS count, ${money} FROM fees f WHERE ${where}`).get<Record<string, number>>(params),
    db.prepare(`SELECT f.fee_date AS date, COUNT(*) AS count, ${money} FROM fees f WHERE ${where} GROUP BY f.fee_date ORDER BY f.fee_date DESC`).all<Record<string, unknown>>(params),
    db.prepare(`SELECT f.fee_type AS fee_type, COUNT(*) AS count, ${money} FROM fees f WHERE ${where} GROUP BY f.fee_type ORDER BY amount_usd DESC, amount_khr DESC`).all<Record<string, unknown>>(params),
    db.prepare(`
      SELECT f.fee_type AS fee_type,
        COALESCE(NULLIF(MIN(TRIM(f.label)), ''), '') AS label,
        COUNT(*) AS count, ${money}
      FROM fees f
      WHERE ${where}
      GROUP BY f.fee_type, lower(trim(COALESCE(f.label, '')))
      ORDER BY amount_usd DESC, amount_khr DESC, label
    `).all<Record<string, unknown>>(params),
  ])
  return c.json({
    startDate: String(query.from || query.startDate || '').trim(),
    endDate: String(query.to || query.endDate || '').trim(),
    totals: { count: Number(totals?.count || 0), amount_usd: Number(totals?.amount_usd || 0), amount_khr: Number(totals?.amount_khr || 0) },
    days: (days || []).map((d) => ({ date: String(d.date || ''), count: Number(d.count || 0), amount_usd: Number(d.amount_usd || 0), amount_khr: Number(d.amount_khr || 0) })),
    by_type: (byType || []).map((r) => ({ fee_type: String(r.fee_type || ''), count: Number(r.count || 0), amount_usd: Number(r.amount_usd || 0), amount_khr: Number(r.amount_khr || 0) })),
    by_category: (byCategory || []).map((r) => ({ label: String(r.label || ''), fee_type: String(r.fee_type || ''), count: Number(r.count || 0), amount_usd: Number(r.amount_usd || 0), amount_khr: Number(r.amount_khr || 0) })),
  })
})

// GET /api/fees/:id
app.get('/:id', async (c) => {
  const db = getDb(c.env)
  const id = Number(c.req.param('id'))
  if (!Number.isFinite(id)) return c.json({ error: 'Invalid fee id' }, 400)
  const fee = await db.prepare(`
    SELECT f.*, s.receipt_number AS sale_receipt_number, ${FEE_BRANCH_NAME_SQL} AS branch_name,
      dc.name AS delivery_contact_name
    FROM fees f
    LEFT JOIN sales s ON s.id = f.sale_id
    LEFT JOIN branches b ON b.id = f.branch_id
    LEFT JOIN delivery_contacts dc ON dc.id = f.delivery_contact_id
    WHERE f.id = @id
  `).get<FeeRow>({ id })
  if (!fee) return c.json({ error: 'Fee not found' }, 404)
  return c.json({ fee })
})

// POST /api/fees -- create a fee record.
app.post('/', async (c) => {
  const user = c.get('user')
  // Per-action override (Part 546): an admin can switch 'fees:add' off for
  // a role that otherwise has the fees grant -- getActionTier folds that
  // narrowing into the ordinary tier answer.
  if (getActionTier(user, 'fees', 'add') === 'none') return c.json({ error: 'You do not have permission to perform this action' }, 403)
  const db = getDb(c.env)
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>))

  // A manual expense is a money-bearing write. The browser persists this
  // identity before network I/O and reuses it after an unknown outcome; the
  // receipt below makes that retry return the first commit instead of
  // inserting a second expense. Missing/invalid identities fail before any
  // validation query or write so an older client cannot silently retain the
  // former duplicate-on-timeout behavior.
  const clientRequestId = normalizeFeeRequestId(body.client_request_id)
  if (!clientRequestId) {
    return c.json({ error: 'client_request_id is required when creating an expense.', code: 'client_request_id_required' }, 400)
  }
  if (!await operationWritesReady(db)) return c.json({ error: 'An app upgrade is in progress. Please try again shortly.', code: 'release_upgrade_in_progress' }, 503)

  const typeResolution = await resolveFeeType(db, body.fee_type ?? body.feeType)
  if (!typeResolution.ok) return c.json(feeTypeRefusal(typeResolution.code), 400)
  const feeType = typeResolution.type
  const label = normalizeFeeLabel(body.label)
  let version: 1 | undefined, amountUsd: number, amountKhr: number
  try {
    version = feeMoneyVersion(body)
    amountUsd = feeMoney(body, 'usd', version)
    amountKhr = feeMoney(body, 'khr', version)
    if (version && amountUsd === 0 && amountKhr === 0) throw new Error('fee_amount_required')
  } catch {
    return c.json({ error: 'Invalid expense money or policy version.', code: 'invalid_fee_money' }, 400)
  }
  const feeDate = normalizeDate(body.fee_date ?? body.feeDate)
  if (feeDateAhead(feeDate)) return c.json(FEE_FUTURE_DATE_REFUSAL, 400)
  const requestedSaleId = optionalPositiveId(body.sale_id)
  const requestedBranchId = optionalPositiveId(body.branch_id)
  // Preserve an explicit snake_case null from the normal frontend. Using
  // `??` here previously fell through to the absent legacy camelCase field,
  // turning that valid null into undefined and then rejecting it below.
  const deliveryContactValue = body.delivery_contact_id !== undefined
    ? body.delivery_contact_id
    : body.deliveryContactId
  const requestedDeliveryContactId = optionalPositiveId(deliveryContactValue)
  if (body.sale_id !== undefined && body.sale_id !== null && body.sale_id !== '' && requestedSaleId == null) {
    return c.json(FEE_SALE_INVALID_BODY, 400)
  }
  if (body.branch_id !== undefined && body.branch_id !== null && body.branch_id !== '' && requestedBranchId == null) {
    return c.json(FEE_BRANCH_INVALID_BODY, 400)
  }
  if ((body.delivery_contact_id !== undefined || body.deliveryContactId !== undefined)
    && deliveryContactValue !== null
    && deliveryContactValue !== ''
    && requestedDeliveryContactId == null) {
    return c.json({ error: 'Invalid delivery contact' }, 400)
  }
  const notes = normalizeText(body.notes, 2000)
  const intent: FeeCreateIntent = {
    ...(version ? { fee_money_version: version } : {}),
    fee_type: feeType,
    label,
    amount_usd: amountUsd,
    amount_khr: amountKhr,
    fee_date: feeDate,
    sale_id: requestedSaleId,
    branch_id: requestedBranchId,
    delivery_contact_id: requestedDeliveryContactId,
    notes,
  }
  const requestJson = canonicalFeeCreateRequest(intent)
  const requestDigest = await feeRequestDigest(requestJson)
  const priorReceipt = await findFeeOperationReceipt(db, Number(user.id), clientRequestId)
  if (priorReceipt) {
    if (priorReceipt.request_digest !== requestDigest) {
      return c.json({ error: 'client_request_id was already used with different expense data.', code: 'idempotency_conflict' }, 409)
    }
    return c.json(feeOperationReceiptResponse(priorReceipt))
  }
  // An expense is paid out of the drawer: its riel is whole 100-riel notes (owner, 27 Oct 2026). Asked after the receipt
  // lookup, so a request committed before the rule still replays its receipt.
  if (!rielCashAmountValid(amountKhr)) return c.json(FEE_RIEL_CASH_REFUSAL, 400)

  let saleId: number | null
  let branchId: number
  let feeRedirect: FeeLink['redirect']
  try {
    ({ saleId, branchId, redirect: feeRedirect } = await resolveFeeLink(db, requestedSaleId, requestedBranchId, null, branchRedirectTarget(c)))
  } catch (error) {
    const refusal = branchEffectRefusal(error)
    if (refusal) return c.json(refusal, 409)
    const code = (error as Error).message
    if (code === 'SALE_BRANCH_MISMATCH') return c.json(FEE_SALE_BRANCH_MISMATCH_BODY, 400)
    if (code === 'INVALID_SALE') return c.json(FEE_SALE_INVALID_BODY, 400)
    return c.json(FEE_BRANCH_INVALID_BODY, 400)
  }
  let deliveryContactId: number | null
  try {
    deliveryContactId = await requireDeliveryContact(db, requestedDeliveryContactId)
  } catch {
    return c.json({ error: 'Invalid delivery contact' }, 400)
  }
  const now = new Date().toISOString()
  const actorName = actorSnapshot(user)
  const receiptId = crypto.randomUUID()
  try {
    const feeEffectGuard = feeRedirect ? effectGuardStatement([{ ...feeRedirect, sells: 1 }]) : null
    await db.batch([
      ...(deliveryContactId != null ? [buildDeliveryContactExistsGuard(deliveryContactId)] : []),
      ...(feeEffectGuard ? [feeEffectGuard, { sql: 'DELETE FROM sale_bulk_guards', params: {} }] : []),
      {
        sql: `INSERT INTO fees (fee_type, label, amount_usd, amount_khr, fee_date, sale_id, branch_id, branch_name, delivery_contact_id, notes, created_by, created_by_name, created_at, updated_at)
          VALUES (@feeType, @label, @amountUsd, @amountKhr, @feeDate, @saleId, @branchId, (SELECT name FROM branches WHERE id = @branchId), @deliveryContactId, @notes, @createdBy, @createdByName, @now, @now)`,
        params: {
          feeType, label, amountUsd, amountKhr, feeDate, saleId, branchId,
          deliveryContactId, notes, createdBy: user.id, createdByName: actorName, now,
        },
      },
      feeOperationReceiptStatement({
        receiptId,
        actorId: Number(user.id),
        actorName,
        requestId: clientRequestId,
        digest: requestDigest,
        requestJson,
        occurredAt: now,
        intent: { ...intent, sale_id: saleId, delivery_contact_id: deliveryContactId },
        resolvedBranchId: branchId,
      }),
      feeCreateAuditStatement({
        actorId: Number(user.id),
        actorName,
        requestId: clientRequestId,
        digest: requestDigest,
        resolvedBranchId: branchId,
      }),
    ])
  } catch (error) {
    if (isDeliveryContactMissingError(error)) return c.json({ error: 'Invalid delivery contact', code: DELIVERY_CONTACT_MISSING_CODE }, 400)
    // Two equal requests can race past the pre-read. The receipt uniqueness
    // constraint rolls the losing fee+audit batch back; read and return the
    // winner. A different digest is an explicit conflict, never equality by
    // amount/date/label guesswork.
    const racedReceipt = await findFeeOperationReceipt(db, Number(user.id), clientRequestId)
    if (racedReceipt) {
      if (racedReceipt.request_digest === requestDigest) return c.json(feeOperationReceiptResponse(racedReceipt))
      return c.json({ error: 'client_request_id was already used with different expense data.', code: 'idempotency_conflict' }, 409)
    }
    throw error
  }

  const committedReceipt = await findFeeOperationReceipt(db, Number(user.id), clientRequestId)
  if (!committedReceipt || committedReceipt.request_digest !== requestDigest) {
    return c.json({ error: 'Expense commit could not be verified. Retry the exact saved request.', code: 'write_outcome_unknown' }, 503)
  }
  const response = feeOperationReceiptResponse(committedReceipt)
  // The cached sales report snapshot (stats strip, 20 s under the sales key) reads only delivery-type fee rows and rows with a delivery contact (lib/feeSalesImpact.ts),
  // so only a write whose row, before or after, is one of those moves the sales version. Awaited before the response and the broadcast.
  if (feeAffectsSalesSnapshot({ fee_type: feeType, delivery_contact_id: deliveryContactId })) await bumpVersions(c.env, ['sales'])
  c.executionCtx.waitUntil(broadcast(c.env, 'fees', { type: 'created', id: committedReceipt.fee_id }))
  c.executionCtx.waitUntil(sendTelegramEvent(c.env, {
    type: 'fees',
    lines: [
      `Type: ${feeType}`,
      `Amount: ${telegramMoney(amountUsd, amountKhr)}`,
      `Date: ${feeDate}`,
      label ? `Label: ${label}` : '',
      notes ? `Note: ${notes}` : '',
    ],
  }).catch((error) => console.error('[telegram] fee notification failed', error)))
  return c.json(response, 201)
})

// PUT /api/fees/:id -- edit, with the same optimistic-concurrency pattern
// every other editable record in this app uses.
app.put('/:id', async (c) => {
  const user = c.get('user')
  // Per-action override (Part 546) -- see POST / above.
  if (getActionTier(user, 'fees', 'edit') === 'none') return c.json({ error: 'You do not have permission to perform this action' }, 403)
  const db = getDb(c.env)
  const id = Number(c.req.param('id'))
  if (!Number.isFinite(id)) return c.json({ error: 'Invalid fee id' }, 400)
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>))
  // N13: the edit-conflict check is mandatory. It used to run only when the
  // client happened to send a version, so a client that omitted it overwrote a
  // newer edit silently. Refused before any read or write.
  if (!hasExpectedUpdatedAtField(body as Record<string, unknown>)) return c.json(EXPECTED_UPDATED_AT_REQUIRED, 400)

  const existing = await db.prepare(`SELECT * FROM fees WHERE id = @id`).get<FeeRow>({ id })
  if (!existing) return c.json({ error: 'Fee not found' }, 404)

  const expectedUpdatedAt = getExpectedUpdatedAt(body)
  try {
    assertRequiredUpdatedAtMatch('fee', existing, expectedUpdatedAt)
  } catch (err) {
    if (err instanceof WriteConflictError) {
      const { body: conflictBody, status } = writeConflictResponse(err)
      return c.json(conflictBody, status)
    }
    throw err
  }

  let feeType: FeeType = existing.fee_type
  if (body.fee_type !== undefined || body.feeType !== undefined) {
    const typeResolution = await resolveFeeType(db, body.fee_type ?? body.feeType, existing.fee_type)
    if (!typeResolution.ok) return c.json(feeTypeRefusal(typeResolution.code), 400)
    feeType = typeResolution.type
  }
  const label = body.label !== undefined ? normalizeFeeLabel(body.label) : existing.label
  let amountUsd: number, amountKhr: number
  try {
    const version = feeMoneyVersion(body)
    amountUsd = feeMoney(body, 'usd', version, existing.amount_usd)
    amountKhr = feeMoney(body, 'khr', version, existing.amount_khr)
  } catch {
    return c.json({ error: 'Invalid expense money or policy version.', code: 'invalid_fee_money' }, 400)
  }
  // Only a riel amount this edit changes is asked; one stored before the rule is kept as it is.
  if (amountKhr !== Number(existing.amount_khr) && !rielCashAmountValid(amountKhr)) return c.json(FEE_RIEL_CASH_REFUSAL, 400)
  const feeDate = body.fee_date !== undefined || body.feeDate !== undefined ? normalizeDate(body.fee_date ?? body.feeDate) : existing.fee_date
  // A date stored before the rule is kept as it is: only a changed one is asked.
  if (feeDate !== existing.fee_date && feeDateAhead(feeDate)) return c.json(FEE_FUTURE_DATE_REFUSAL, 400)
  let saleId: number | null
  let branchId: number
  let editRedirect: FeeLink['redirect']
  try {
    ({ saleId, branchId, redirect: editRedirect } = await resolveFeeLink(
      db,
      body.sale_id !== undefined ? body.sale_id : existing.sale_id,
      body.branch_id !== undefined ? body.branch_id : existing.branch_id,
      existing.branch_id,
      branchRedirectTarget(c),
    ))
  } catch (error) {
    const refusal = branchEffectRefusal(error)
    if (refusal) return c.json(refusal, 409)
    const code = (error as Error).message
    if (code === 'SALE_BRANCH_MISMATCH') return c.json(FEE_SALE_BRANCH_MISMATCH_BODY, 400)
    if (code === 'INVALID_SALE') return c.json(FEE_SALE_INVALID_BODY, 400)
    return c.json(FEE_BRANCH_INVALID_BODY, 400)
  }
  let deliveryContactId = existing.delivery_contact_id
  if (body.delivery_contact_id !== undefined || body.deliveryContactId !== undefined) {
    try {
      deliveryContactId = await requireDeliveryContact(db, body.delivery_contact_id ?? body.deliveryContactId)
    } catch {
      return c.json({ error: 'Invalid delivery contact' }, 400)
    }
  }
  const notes = body.notes !== undefined ? normalizeText(body.notes, 2000) : existing.notes
  const now = new Date().toISOString()
  // The branch-name snapshot is decided here and bound, not derived inside the
  // UPDATE, so the audit row's after-image below is the stored row by
  // construction: the same branch keeps the name it was recorded under, a
  // different branch is stamped with that branch's current name.
  const branchName = existing.branch_id === branchId
    ? (existing.branch_name ?? null)
    : ((await db.prepare('SELECT name FROM branches WHERE id = @id').get<{ name: string | null }>({ id: branchId }))?.name ?? null)

  const updateSql = `
    UPDATE fees SET fee_type = @feeType, label = @label, amount_usd = @amountUsd, amount_khr = @amountKhr,
      fee_date = @feeDate, sale_id = @saleId, branch_id = @branchId, branch_name = @branchName,
      delivery_contact_id = @deliveryContactId, notes = @notes, updated_at = @now
    WHERE id = @id AND updated_at IS @expectedUpdatedAt
  `
  const updateParams = { feeType, label, amountUsd, amountKhr, feeDate, saleId, branchId, branchName, deliveryContactId, notes, now, id, expectedUpdatedAt }
  const fee: FeeRow = {
    ...existing,
    fee_type: feeType, label, amount_usd: amountUsd, amount_khr: amountKhr, fee_date: feeDate, sale_id: saleId,
    branch_id: branchId, branch_name: branchName, delivery_contact_id: deliveryContactId, notes, updated_at: now,
  }
  // An edit moved onto a retired branch's expense is booked to the confirmed branch, re-proved inside the commit.
  const editGuard = editRedirect ? effectGuardStatement([{ ...editRedirect, sells: 1 }]) : null
  // K5a: the edit and its record are ONE commit. The audit row used to be a
  // best-effort second call after the UPDATE, so an edit could land with no
  // record of it. Now the UPDATE (still predicated on the version the editor
  // read), a guard that it changed exactly that row, and the audit row ride in
  // the same batch: an edit that lost the race, or whose record cannot be
  // written, changes nothing. details keeps its { before, after } shape for
  // the consumers that read it; old_value/new_value hold the fields that moved.
  try {
    await db.batch([
      ...(deliveryContactId != null && deliveryContactId !== existing.delivery_contact_id ? [buildDeliveryContactExistsGuard(deliveryContactId)] : []),
      ...(editGuard ? [editGuard, { sql: 'DELETE FROM sale_bulk_guards', params: {} }] : []),
      { sql: updateSql, params: updateParams },
      { sql: `SELECT CASE WHEN changes() = 1 THEN 1 ELSE json_extract('fee_changed_since_read', '$') END AS fee_edit_guard`, params: {} },
      buildAuditStatement(user.id, user.username || null, 'update', 'fee', id, {
        before: existing,
        after: fee,
        sale_id: saleId,
        branch_id: branchId,
      }, changedFields(existing as unknown as Record<string, unknown>, fee as unknown as Record<string, unknown>, { keys: FEE_AUDIT_COLUMNS })),
    ])
  } catch (error) {
    if (isDeliveryContactMissingError(error)) return c.json({ error: 'Invalid delivery contact', code: DELIVERY_CONTACT_MISSING_CODE }, 400)
    // The pre-read check gives callers an immediate conflict response, while
    // the predicate closes the interval between that read and the write. A
    // concurrent editor (or delete) in that interval is a conflict; any other
    // failure rolled the whole batch back and is reported as such.
    const current = await db.prepare(`SELECT * FROM fees WHERE id = @id`).get<FeeRow>({ id })
    if (!current || (current.updated_at ?? null) !== (expectedUpdatedAt ?? null)) {
      const conflict = new WriteConflictError('fee', current || null, expectedUpdatedAt, current ? 'updated' : 'deleted')
      const { body: conflictBody, status } = writeConflictResponse(conflict)
      return c.json(conflictBody, status)
    }
    throw error
  }

  // The cached sales report snapshot (stats strip, 20 s under the sales key) reads only delivery-type fee rows and rows with a delivery contact (lib/feeSalesImpact.ts),
  // so only a write whose row, before or after, is one of those moves the sales version. Awaited before the response and the broadcast.
  if (feeWriteNeedsSalesBump(existing, fee)) await bumpVersions(c.env, ['sales'])
  c.executionCtx.waitUntil(broadcast(c.env, 'fees', { type: 'updated', id }))
  return c.json({ fee })
})

// DELETE /api/fees/:id
// Per progress.md's Fees tier spec ("Full / Review Required -- everything
// allowed directly except delete, which needs admin review"), this is the
// ONLY fees write route gated through the review queue -- POST/PUT above
// stay direct-write regardless of tier, matching that spec exactly.
app.delete('/:id', async (c) => {
  const user = c.get('user')
  // Per-action override (Part 546) -- checked before the review-queue
  // branch below, so 'fees:delete' switched off blocks BOTH the direct
  // delete and the queue path.
  if (getActionTier(user, 'fees', 'delete') === 'none') return c.json({ error: 'You do not have permission to perform this action' }, 403)
  const db = getDb(c.env)
  const id = Number(c.req.param('id'))
  if (!Number.isFinite(id)) return c.json({ error: 'Invalid fee id' }, 400)
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>))
  const existing = await db.prepare(`SELECT * FROM fees WHERE id = @id`).get<FeeRow>({ id })
  if (!existing) return c.json({ error: 'Fee not found' }, 404)
  // K2: a delete is admitted only against a version, like the edit. When the
  // client states the version it is looking at (expected_updated_at, the PUT's
  // field), an expense edited since is refused here, before anything is queued
  // or removed. A client that does not send it yet is held to the version THIS
  // request read: the DELETE below is predicated on it, so a concurrent edit
  // between that read and the delete refuses the delete instead of removing a
  // record whose before-image was never recorded.
  if (hasExpectedUpdatedAtField(body)) {
    try {
      assertRequiredUpdatedAtMatch('fee', existing, getExpectedUpdatedAt(body))
    } catch (err) {
      if (err instanceof WriteConflictError) {
        const { body: conflictBody, status } = writeConflictResponse(err)
        return c.json(conflictBody, status)
      }
      throw err
    }
  }
  const deleteVersion = existing.updated_at ?? null

  const pendingId = await maybeQueueForReview(c.env, user, 'fees', {
    actionType: 'delete',
    entityType: 'fee',
    entityId: id,
    payload: { id },
    // K3: the reviewer approves the removal of THIS version. An edit in between
    // makes the approval stale (lib/reviewApply.ts refuses it, the request stays open).
    expectedEntityStateJson: JSON.stringify({ updated_at: deleteVersion }),
    summary: `Delete fee #${id}: ${existing.label || existing.fee_type} (${existing.fee_type}); USD ${existing.amount_usd}; KHR ${existing.amount_khr}; ${existing.fee_date.split('-').reverse().join('/')}`,
  })
  if (pendingId != null) {
    return c.json({ success: true, pending: true, pendingActionId: pendingId }, 202)
  }

  // K2 + K5b: the delete, a guard that it removed exactly the version read,
  // and its audit row are ONE commit, so the before-image is the record that
  // was actually removed and no expense disappears without its record.
  try {
    await db.batch([
      { sql: `DELETE FROM fees WHERE id = @id AND updated_at IS @deleteVersion`, params: { id, deleteVersion } },
      { sql: `SELECT CASE WHEN changes() = 1 THEN 1 ELSE json_extract('fee_changed_since_read', '$') END AS fee_delete_guard`, params: {} },
      // after === null records every field of the deleted expense as removed.
      buildAuditStatement(user.id, user.username || null, 'delete', 'fee', id, { before: existing, after: null },
        changedFields(existing as unknown as Record<string, unknown>, null, { keys: FEE_AUDIT_COLUMNS })),
    ])
  } catch (error) {
    const current = await db.prepare(`SELECT * FROM fees WHERE id = @id`).get<FeeRow>({ id })
    if (!current || (current.updated_at ?? null) !== deleteVersion) {
      const conflict = new WriteConflictError('fee', current || null, deleteVersion, current ? 'updated' : 'deleted')
      const { body: conflictBody, status } = writeConflictResponse(conflict)
      return c.json(conflictBody, status)
    }
    throw error
  }
  // The cached sales report snapshot (stats strip, 20 s under the sales key) reads only delivery-type fee rows and rows with a delivery contact (lib/feeSalesImpact.ts),
  // so only a write whose row, before or after, is one of those moves the sales version. Awaited before the response and the broadcast.
  if (feeAffectsSalesSnapshot(existing)) await bumpVersions(c.env, ['sales'])
  c.executionCtx.waitUntil(broadcast(c.env, 'fees', { type: 'deleted', id }))
  return c.json({ success: true })
})

export default app
