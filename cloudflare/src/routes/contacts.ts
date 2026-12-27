import { LOYALTY_DISABLED_CODE, LOYALTY_DISABLED_MESSAGE } from '../lib/loyaltyEligibility'
import { Hono, type Context, type Next } from 'hono'
import { acquisitionCostResponses, canViewSupplier, SUPPLIER_VIEW_REFUSAL } from '../lib/acquisitionCostAccess'
import { getDb } from '../lib/db'
import { schemaObjectPresent } from '../lib/schemaObjectProbe'
import { customerPointsReturnSql, loyaltySaleAccrualSql, loyaltySaleSinceSql, loyaltySubmissionSinceSql, loyaltyAdjustmentSinceSql } from '../lib/customerPointsReturn'
import { getImportFencedDb, isImportMaintenanceFenceError } from '../lib/importMaintenanceFence'
import { applyCustomerGenderRestoration, previewCustomerGenderRestoration, customerGenderRestorationStatus, notifyCustomerGenderRestoration, canRestoreCustomerGender, GENDER_RESTORATION_MAX_BYTES } from '../lib/customerGenderRestoration'
import { loyaltyAffectingSaleSql, LOYALTY_REASSIGNMENT_CODE, LOYALTY_REASSIGNMENT_MESSAGE } from '../lib/saleCustomerAssignmentGuard'
import { netSaleExpr, recognizedExpr } from '../lib/salesAnalytics'
import { chunkForBinding } from '../lib/sqlBinding'
import { requireAuth, type SessionUser } from '../lib/auth'
import { PRODUCT_SUPPLIER_REFUSAL, supplierContactChangeReachesProducts } from '../lib/productSupplierGate'
import { audit, buildAuditStatement, changedFields, currentRequestDevice, requestDeviceColumnSql, requestDeviceParams } from '../lib/audit'
import { getPermissionTier, getActionTier, hasPermission, isAdminControlUser } from '../lib/permissions'
import { broadcast, type BroadcastChannel } from '../durable-objects/broadcastHub'
import { lotRemainingSql } from '../lib/lotRemaining'
import { assertUpdatedAtMatch, getExpectedUpdatedAt, normalizeUpdatedAt, writeConflictResponse, WriteConflictError } from '../lib/conflictControl'
import { loadSettingsMap, buildPortalConfig, summarizePoints, type SubmissionRow } from './portal'
import {
  findContactDuplicates,
  findContactDuplicateState,
  findDuplicateContactClusters,
  contactMergeCluster,
  dismissDuplicateCluster,
  undismissDuplicateCluster,
  collectContactPhones,
  contactDuplicateWriteGuardStatement,
  contactNameKeys,
  contactNameSql,
  contactRepeatCreateQuery,
  buildContactDuplicateReview,
  parseContactDuplicateCreateSeparateDecision,
  contactDuplicateDecisionMatches,
  formatPhoneP8,
  formatContactOptionPhones,
  type ContactDuplicateMatch,
  type ContactDuplicateTable,
  type ContactDuplicateReview,
  type ContactDuplicateCreateSeparateDecision,
  type ContactDuplicateCandidateSnapshot,
} from '../lib/contactDuplicates'
import { contactDisplayAddress, type ContactOptionMode } from '../lib/contactOptions'
import { canonicalizePhone } from '../lib/phone'
import { normalizeMembershipNumber, withMintedMembershipNumber } from '../lib/membershipNumber'
import { revokePortalSessionsForAccount } from '../lib/portalSession'
import { hashPassword } from '../lib/passwordHash'
import { buildContactMatchClause } from '../lib/contactSearch'
import { buildSalesCustomerMatchClause } from '../lib/salesCustomerSearch'
import { buildContactIdClause, parseContactIdFilter, CONTACT_ID_FILTER_MAX } from '../lib/contactIds'
import { buildContactPickerSql, buildSalesCustomerPickerSql, CONTACT_PICKER_DEFAULT_LIMIT, CONTACT_PICKER_MAX_LIMIT, SALES_PICKER_RANK_PARAM, salesPickerRankKey } from '../lib/contactPicker'
import { buildContactHistoryGuard, contactHasHistoryBody, deleteDeliveryContactUnlessUsed, isContactHasHistoryError } from '../lib/contactDeleteGuard'
import { createBulkDeleteJob, getBulkDeleteJob, reapStalledBulkDeleteJobs, type BulkDeleteEntityType } from '../lib/bulkDeleteEngine'
import { bumpVersion, bumpVersions, getVersionWithFallback, getVersionsWithFallback } from '../lib/cache'
import { cacheIdentity } from '../lib/cache'
import { cachedPhoneJson } from '../lib/phoneCache'
import { projectPhones } from '../lib/phoneAccess'
import { bodyHasMaskedPhone, isMaskedPhoneInputError, MASKED_PHONE_CODE, MASKED_PHONE_MESSAGE, resolveAddressInput, resolvePhoneInput, storedPhonesOf } from '../lib/phoneWriteGuard'
import { isMaskedPhone } from '../lib/phoneMask'
import { localDateAtOrAfter, localDateAtOrBefore, localDateExpr, localDateOf } from '../lib/businessDateWindow'
import { invoiceReadWindow } from '../lib/invoiceReadWindow'
import { anyCaseSql, anyOfSql, filterIds, filterNames, filterWords } from '../lib/filterPicks'
import type { Env } from '../index'
import { actorSnapshot } from '../lib/actorSnapshot'
import { SALES_CUSTOMER_COLUMNS, buildCustomerDetailsSaleEvent, checkContactSaleSource, contactSourceAuditDetails, customerCreateColumns, readContactSalesSource } from '../lib/contactSalesSource'
import {
  buildContactMergePlan,
  contactSnapshotGuard,
  typedContactValues,
  stepContactMergePlan,
  contactMergeStatementBudget,
  contactMergeContinuation,
  CONTACT_MERGE_MAX_RECORDS,
  type ContactMergeChoice,
  type ContactMergeInput,
  type ContactMergePlan,
  type ContactMergePortalAccount,
  type ContactMergeContinuationState,
} from '../lib/contactMerge'
import { getPlanLimits } from '../lib/planTier'
import {
  ANONYMOUS_CUSTOMER_ERROR_CODE,
  ANONYMOUS_CUSTOMER_MUTATION_ERROR,
  customerIsAnonymousSql,
  customerIsProfileSql,
  customerProfileMutationGuardSql,
  isAnonymousCustomer,
} from '../lib/anonymousCustomer'

// Historical label (owner rule: old records are never relabelled): the row's own branch-name snapshot
// when it has a non-blank one, else the live directory name. The SAME expression as
// branchHistoryNameSql in lib/stockInSessionsQuery.ts; test-cutover-ld-historical-readers-native.cjs pins every copy.
const branchHistoryNameSql = (snapshot: string, fallback: string): string =>
  `CASE WHEN trim(COALESCE(${snapshot},''),char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279))<>'' THEN ${snapshot} ELSE ${fallback} END`

// `json_group_array(DISTINCT json_array(branch_id, label))` -> [{ id, name }], dropping the NULL element a
// group of unlabelled lots contributes. Malformed text yields no labels rather than an error.
function parseBranchLabels(value: unknown): Array<{ id: number; name: string | null }> {
  if (typeof value !== 'string' || !value) return []
  let parsed: unknown
  try { parsed = JSON.parse(value) } catch { return [] }
  if (!Array.isArray(parsed)) return []
  const labels: Array<{ id: number; name: string | null }> = []
  for (const entry of parsed) {
    if (!Array.isArray(entry)) continue
    const id = Number(entry[0])
    const name = typeof entry[1] === 'string' ? entry[1] : null
    if (Number.isSafeInteger(id) && id > 0 && !labels.some((label) => label.id === id && label.name === name)) labels.push({ id, name })
  }
  return labels
}

// Customers, suppliers, and delivery contacts, ported from
// backend/src/routes/contacts.ts. This never had a real route on Cloudflare
// at all -- routes/compat.ts only returned an empty list for GET, so every
// create/update/delete on these three admin pages 404ed or silently no-opped.
//
// Multi-option contacts (up to CONTACT_OPTION_LIMIT phone/address/name
// entries per contact -- see lib/contactOptions.ts) ARE supported here,
// despite an earlier version of this comment saying otherwise: the
// frontend's Customer/Supplier/Delivery "Contact Options" UI
// (contactOptionUtils.ts + each tab's form) already serializes them into
// the plain `address` TEXT column below via serializeContactOptions(), so
// no extra contact_label_*/contact_name_* D1 columns were ever needed for
// this -- that's a different, still-open gap (see MIGRATION.md): the
// Docker backend's per-FIELD CSV merge/conflict-decision system (choosing
// which specific field wins when an imported row's data differs from an
// existing contact's, row by row) isn't ported; classifyContacts()/
// runImportApply() in importEngine.ts do a full-row overwrite on match
// instead. Everyday create/edit/delete -- the actual reported failure --
// is fully real and tested against the shapes the frontend sends.

type ContactTable = 'customers' | 'suppliers' | 'delivery_contacts'

type ContactConfig = {
  table: ContactTable
  path: string
  entity: string
  columns: string[]
  channel: BroadcastChannel
  // Which Contact Option value field this table's `address` column holds
  // (see contactOptions.ts) -- delivery contacts describe a zone/`area`
  // instead of a street address. Duplicate detection needs this to parse
  // secondary phone numbers out of that JSON correctly.
  optionMode: ContactOptionMode
}

const CUSTOMERS: ContactConfig = {
  table: 'customers',
  path: '/customers',
  entity: 'customer',
  // `gender` -- new column (migration 0017), CustomerFormModal.tsx's
  // dropdown. `created_at` -- NOT surfaced in the manual add/edit form
  // (that would let an ordinary edit silently backdate a customer's join
  // date), but does need to be in this allowlist for the two callers that
  // legitimately set it on purpose: undo/redo restoring a deleted
  // customer (CustomersTab.tsx's buildCustomerPayload, so an undone
  // delete keeps its original join date instead of resetting to "now")
  // and CSV import (classifyContacts, for the "incorporate previous
  // customer dates" ask). pickColumns only ever picks a key the caller
  // actually sent, so an ordinary edit payload (no created_at field) never
  // touches it -- this only widens what's *possible* to send, not what
  // the everyday form sends.
  // `company` deliberately absent (chat, Aug 25 2026): CustomerFormModal.tsx
  // never rendered an input for it, so a customer's company could never
  // actually be set through the form UI -- a real dead field this session
  // removed end to end (form/list/import/export/API allowlist). Suppliers
  // keep `company` (below) -- a business identity genuinely applies there
  // and that form does expose it.
  columns: ['name', 'phone', 'email', 'address', 'notes', 'membership_number', 'gender', 'created_at'],
  channel: 'customers',
  optionMode: 'address',
}

const SUPPLIERS: ContactConfig = {
  table: 'suppliers',
  path: '/suppliers',
  entity: 'supplier',
  // `gender` -- migration 0022, parity with customers (see that
  // migration's comment); optional, single value, same
  // Male/Female/Other/Unspecified set.
  columns: ['name', 'phone', 'email', 'address', 'company', 'contact_person', 'notes', 'gender'],
  channel: 'suppliers',
  optionMode: 'address',
}

const DELIVERY_CONTACTS: ContactConfig = {
  table: 'delivery_contacts',
  path: '/delivery-contacts',
  entity: 'delivery_contact',
  // `gender` -- migration 0022, parity with customers/suppliers.
  columns: ['name', 'phone', 'area', 'address', 'notes', 'gender'],
  channel: 'deliveryContacts',
  optionMode: 'area',
}

const app = new Hono<{ Bindings: Env; Variables: { user: SessionUser } }>()
const CONTACT_READ_CACHE_TTL_SECONDS = 20

function anonymousCustomerMutationResponse(c: Context) {
  return c.json({ error: ANONYMOUS_CUSTOMER_MUTATION_ERROR, code: ANONYMOUS_CUSTOMER_ERROR_CODE }, 409)
}

function anonymousCustomerGuardStatement(id: number | string, idParam = 'customerId') {
  return { sql: customerProfileMutationGuardSql(idParam), params: { [idParam]: id } }
}

async function anonymousCustomerIds(db: ReturnType<typeof getDb>, ids: Array<number | string>): Promise<Set<number>> {
  const normalized = [...new Set(ids.map(Number).filter((id) => Number.isInteger(id) && id > 0))]
  const result = new Set<number>()
  for (const idChunk of chunkForBinding(normalized)) {
    const placeholders = idChunk.map(() => '?').join(',')
    const rows = await db.prepare(`SELECT id FROM customers WHERE ${customerIsAnonymousSql()} AND id IN (${placeholders})`).all<{ id: number }>(idChunk)
    for (const row of rows) result.add(Number(row.id))
  }
  return result
}

async function excludeAnonymousCustomerDuplicateState<T extends {
  matches: ContactDuplicateMatch[]
  review: ContactDuplicateReview
  snapshots: ContactDuplicateCandidateSnapshot[]
}>(db: ReturnType<typeof getDb>, config: ContactConfig, state: T): Promise<T> {
  if (config.table !== 'customers' || state.matches.length === 0) return state
  const excluded = await anonymousCustomerIds(db, state.matches.map((match) => match.id))
  if (excluded.size === 0) return state
  const matches = state.matches.filter((match) => !excluded.has(Number(match.id)))
  return {
    ...state,
    matches,
    review: buildContactDuplicateReview(matches),
    snapshots: state.snapshots.filter((snapshot) => !excluded.has(Number(snapshot.id))),
  }
}

async function getContactReadCacheVersion(env: Env, table: ContactTable): Promise<string> {
  // Customer rows include a computed loyalty balance derived from sales, so
  // that list must turn over on either a customer edit or a sale mutation.
  const namespaces = table === 'customers' ? ['customers', 'sales'] : [table]
  const versions = await getVersionsWithFallback(env, namespaces)
  return versions.map((version, index) => `${namespaces[index]}:${version}`).join('|')
}
// Scoped to the three path prefixes this router actually owns, NOT '*'.
// See index.ts: this router is mounted at the bare `/api` prefix, so a
// `app.use('*', ...)` here registers as `/api/*` middleware and runs for
// every OTHER `/api/...` route mounted after it too. Confirmed live
// against a local Worker: that leak made `/api/organizations/search` and
// `/api/organizations/bootstrap` -- both deliberately public, both called
// by the LOGIN screen before anyone has a session -- return
// 401 invalid_session, so the organization picker could never load and
// login was impossible on a fresh browser. routes/compat.ts already had
// exactly this fix (see its own NOTE); it was never applied here.
// Kept as a shared list so the permission gate below can't drift out of
// sync with the auth gate above it.
// Each prefix is registered as an exact path AND a subtree wildcard. Hono
// does not treat a bare trailing `*` (`/customers*`) as a wildcard --
// verified live: that form matched nothing and left these routes fully
// UNAUTHENTICATED, worse than the leak it was meant to fix.
const CONTACT_PATH_PREFIXES = ['/customers', '/suppliers', '/delivery-contacts'] as const
for (const prefix of CONTACT_PATH_PREFIXES) {
  app.use(prefix, requireAuth)
  app.use(`${prefix}/*`, requireAuth)
}

function isSupplierNamesRead(c: Context): boolean {
  return c.req.method === 'GET' && /^\/(?:api\/)?suppliers\/?$/.test(c.req.path) && c.req.query('fields') === 'names'
}

// "View and search" off hides the directory. Writes keep their own action
// gates, and supplier names stay pickable from the product and return forms.
function isContactDirectoryRead(c: Context): boolean {
  return (c.req.method === 'GET' || c.req.method === 'HEAD') && !isSupplierNamesRead(c)
}

// Legacy gates every customers/suppliers/delivery-contacts endpoint (reads
// and writes alike) behind requirePermission('contacts') -- this Worker
// only checked requireAuth (any logged-in user), a real gap.
//
// Gate+applier wiring, contacts (picked up from Part 154's flagged next
// step): this router-wide gate used the strict `hasPermission()` (=== true
// only), same bug Part 153/154 already found and fixed on
// inventory.ts/returns.ts -- it 403'd a Review Required-tier user out of
// every contacts route, including plain reads, directly contradicting the
// spec's own "Review Required can view + add directly" line for Contacts.
// Switched to `getPermissionTier(...) !== 'none'`, same pattern as those
// two files and products.ts.
// Same path-scoping as the requireAuth registration above, and for the same
// reason -- a `'*'` here would 403 every unrelated `/api/...` route mounted
// after this router for anyone without the contacts permission.
const requireContactsAccess = async (c: Context<{ Bindings: Env; Variables: { user: SessionUser } }>, next: Next) => {
  const user = c.get('user')
  // Only this exact, authenticated read grants POS a minimal membership view.
  if (c.req.method === 'GET' && /^\/(?:api\/)?customers\/membership\/[^/]+$/.test(c.req.path)
    && getPermissionTier(user, 'pos') !== 'none') return next()
  // Sales/POS customer selection has its own bounded response shape. Grant
  // only this exact list request; the ordinary Contacts list, customer
  // detail and financial-history routes still require Contacts access.
  if (c.req.method === 'GET' && /^\/(?:api\/)?customers$/.test(c.req.path)
    && c.req.query('fields') === 'sales_picker'
    && (getPermissionTier(user, 'pos') !== 'none' || getPermissionTier(user, 'sales') !== 'none')) return next()
  if (getPermissionTier(user, 'contacts') === 'none') return c.json({ error: 'You do not have permission to perform this action' }, 403)
  if (isContactDirectoryRead(c) && getActionTier(user, 'contacts', 'view') === 'none') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  return next()
}

function denyUnlessFullContactAction(c: Context<{ Bindings: Env; Variables: { user: SessionUser } }>, action: string) {
  if (getActionTier(c.get('user'), 'contacts', action) !== 'full') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  return null
}
for (const prefix of CONTACT_PATH_PREFIXES) {
  app.use(prefix, requireContactsAccess)
  app.use(`${prefix}/*`, requireContactsAccess)
}

// Suppliers are admin territory (Part 383 R2): the section carries contact
// details and connects to purchase-cost data, so on top of the general
// contacts gate above, every /suppliers endpoint needs the grantable
// 'contacts_suppliers' permission (admin-control users always pass -- and
// hasPermission() honors the 'all' grant, so full-access roles keep
// working). The ONE carve-out is the name-only list,
// GET /suppliers?fields=names (id + name, nothing else -- see the list
// handler): operational flows every employee legitimately uses -- the
// supplier-return picker, the product form's supplier autocomplete --
// need to pick a supplier BY NAME, and a bare name is exactly what stays
// visible to everyone on batches anyway.
const requireSupplierAccess = async (c: Context<{ Bindings: Env; Variables: { user: SessionUser } }>, next: Next) => {
  const user = c.get('user')
  if (isAdminControlUser(user) || hasPermission(user, 'contacts_suppliers')) return next()
  if (c.req.method === 'GET' && /\/suppliers\/?$/.test(c.req.path) && String(c.req.query('fields') || '') === 'names') return next()
  return c.json({ error: 'The suppliers section is admin-managed. Ask an admin for the suppliers permission if you need it.' }, 403)
}
app.use('/suppliers', requireSupplierAccess)
app.use('/suppliers/*', requireSupplierAccess)
app.use('/suppliers', acquisitionCostResponses)
app.use('/suppliers/*', acquisitionCostResponses)

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number.parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

// Columns a contact write derives from another column it already records
// (the canonical phone key, the search-normalized name). Recording them in a
// before/after would show the same edit twice in different spellings.
const CONTACT_DERIVED_COLUMNS = new Set(['phone_normalized', 'phone_lookup', 'name_normalized', 'search_normalized'])

function pickColumns(body: Record<string, unknown>, columns: string[]): Record<string, unknown> {
  const payload: Record<string, unknown> = {}
  for (const key of columns) {
    if (Object.prototype.hasOwnProperty.call(body, key)) {
      const value = body[key]
      payload[key] = value === '' ? null : value
    }
  }
  return payload
}

// Membership numbers are minted by lib/membershipNumber.ts -- the ONE
// authority, shared with the import engine and the storefront signup, which
// hands out the next gap-filling `LC-#####`. This file used to carry its own
// random `LCMN-XXXXXXXX` generator; see that module's header for why four
// independent minters on one column was the bug. Both mint call sites
// (POST's runContactInsert, PUT's runContactUpdate) go straight through
// withMintedMembershipNumber now, so there is no standalone wrapper here
// any more.

// Shared error shape for both duplicate severities the create/update
// routes actively block on. `duplicate` carries the conflicting row so
// the frontend can offer "open existing contact" instead of just showing
// text.
// Maps a ContactConfig's table name to the matching bulkDeleteEngine.ts
// entity-type key -- kept as a tiny lookup rather than storing the
// BulkDeleteEntityType directly on ContactConfig, since that type lives in
// a different module this file already imports narrowly (just the three
// functions it needs) rather than pulling the whole engine's type surface
// into ContactConfig's own shape.
function contactBulkDeleteEntityType(config: ContactConfig): BulkDeleteEntityType {
  return config.table
}

function duplicateAllowedActions(matches: ContactDuplicateMatch[]): Array<'use_existing' | 'create_separate'> {
  // A phone conflict is the one severity with no second option: two names
  // cannot own one phone. Everything else is a genuine choice the caller
  // gets to make -- including a name-only match (P3-9), which used to offer
  // only 'use_existing' even though creating a separate record was in fact
  // what happened when the caller ignored it.
  return matches.some((match) => match.severity === 'phone_conflict')
    ? ['use_existing']
    : ['use_existing', 'create_separate']
}

function duplicateErrorResponse(
  entityLabel: string,
  match: ContactDuplicateMatch,
  matches: ContactDuplicateMatch[],
  review: ContactDuplicateReview,
  codeOverride?: 'contact_duplicate_candidates_changed',
): { body: Record<string, unknown>; status: number } {
  const allowedActions = duplicateAllowedActions(matches)
  // apiFetch keeps the legacy `duplicate` object when it turns a response
  // into an Error. Keep the complete review contract nested there as well as
  // at the response top level so every existing write transport can present
  // the exact choices without changing the shared HTTP error shape.
  const duplicate = { ...match, matches, duplicateReview: review, allowedActions }
  if (codeOverride) {
    return {
      status: 409,
      body: {
        error: 'The possible duplicate records changed. Review the current choices before saving.',
        code: codeOverride,
        duplicate,
        matches,
        duplicateReview: review,
        allowedActions,
      },
    }
  }
  if (match.severity === 'phone_conflict') {
    return {
      status: 409,
      body: {
        error: `Phone "${match.matchedPhone}" is already registered to "${match.name}". Each phone number can only belong to one ${entityLabel}.`,
        // A new code keeps an older cached POS from silently selecting this
        // candidate. The current UI reads severity + allowedActions instead.
        code: 'contact_duplicate_decision_required',
        duplicate,
        matches,
        duplicateReview: review,
        allowedActions,
      },
    }
  }
  if (match.severity === 'name_only') {
    return {
      status: 409,
      body: {
        error: `A ${entityLabel} named "${match.name}" already exists. Use that record, or confirm you are creating a separate one.`,
        code: 'contact_duplicate_decision_required',
        duplicate,
        matches,
        duplicateReview: review,
        allowedActions,
      },
    }
  }
  return {
    status: 409,
    body: {
      error: `A ${entityLabel} named "${match.name}" already uses this phone number. Review the existing record before creating a separate contact.`,
      // Older cached POS builds auto-retried `possible_duplicate` with a bare
      // boolean. This explicit-decision code makes them stop with an error
      // instead of retrying forever while the new UI presents the choices.
      code: 'contact_duplicate_decision_required',
      duplicate,
      matches,
      duplicateReview: review,
      allowedActions,
    },
  }
}

// Runs the duplicate check for a record about to be created/updated and
// returns a ready-to-send error response if it should be blocked, or null
// if it's clear to proceed. Creating a separate same-name/same-phone record
// requires the caller to echo the exact candidate ids and identity versions
// it reviewed. A phone_conflict can never be overridden because that would
// let two different names claim the same phone.
//
// P4-2 (owner ruling, superseding P3-9's prompt below): a supplier name is a
// company identity -- this app keeps exactly one row per company, so a
// same-name match (`exact_match` or `name_only`; anything left once a
// phone_conflict is ruled out) is never offered as a choice. It resolves
// straight to the existing record via `resolvedExisting`, silently, on
// every writer. Customers and delivery contacts are unchanged: shared names
// are normal there (walk-ins, common Khmer given names) and stay advisory.
async function checkContactDuplicateBlock(
  env: Env,
  config: ContactConfig,
  subject: { id?: number | string | null; name: string; phone: unknown; address: unknown },
  decisionInput: unknown,
): Promise<{
  block: { body: Record<string, unknown>; status: number } | null
  decision: ContactDuplicateCreateSeparateDecision | null
  matches: ContactDuplicateMatch[]
  review: ContactDuplicateReview
  snapshots: ContactDuplicateCandidateSnapshot[]
  phones: string[]
  resolvedExisting: ContactDuplicateMatch | null
}> {
  const db = getDb(env)
  const phones = collectContactPhones({ phone: subject.phone, address: subject.address }, config.optionMode)
  const duplicateState = await excludeAnonymousCustomerDuplicateState(
    db,
    config,
    await findContactDuplicateState(db, config.table, { id: subject.id, name: subject.name, phones }, config.optionMode),
  )
  const { matches, review, snapshots } = duplicateState
  const decision = parseContactDuplicateCreateSeparateDecision(decisionInput)
  if (decisionInput != null && !decision) {
    return {
      block: { status: 400, body: { error: 'The duplicate decision is invalid. Review the possible duplicates again.', code: 'invalid_duplicate_decision' } },
      decision: null,
      matches,
      review,
      snapshots,
      phones,
      resolvedExisting: null,
    }
  }
  const phoneConflict = matches.find((m) => m.severity === 'phone_conflict')
  if (phoneConflict) return { block: duplicateErrorResponse(config.entity, phoneConflict, matches, review), decision: null, matches, review, snapshots, phones, resolvedExisting: null }
  // P4-2: suppliers stop here -- whatever is left once a phone_conflict is
  // ruled out shares this subject's normalized name (exact_match requires it
  // too), so it is the same company. Resolve to it and never fall through to
  // a create/rename. This replaces the P3-9 decision-required prompt below
  // (kept, commented, for the customers/delivery_contacts path only) --
  // the ten "j secrat" / six "lang" rows P3-9 was built to catch are exactly
  // what this now auto-resolves onto instead of ever minting.
  if (config.table === 'suppliers') {
    const nameMatch = matches.find((match) => match.severity !== 'phone_conflict')
    return { block: null, decision: null, matches, review, snapshots, phones, resolvedExisting: nameMatch || null }
  }
  const exactMatch = matches.find((m) => m.severity === 'exact_match')
  if (exactMatch && !decision) return { block: duplicateErrorResponse(config.entity, exactMatch, matches, review), decision: null, matches, review, snapshots, phones, resolvedExisting: null }
  // Customers and delivery contacts are deliberately NOT gated on a
  // name_only match: people legitimately share a name, walk-ins are
  // registered by name alone all day, and the POS creates them mid-sale
  // where there is nobody to answer a prompt. Their name-only matches stay
  // advisory (DuplicateFlagBanner) and land in the Conflicts tab.
  if (decision && !contactDuplicateDecisionMatches(review, decision)) {
    const top = exactMatch || matches[0]
    if (top) return { block: duplicateErrorResponse(config.entity, top, matches, review, 'contact_duplicate_candidates_changed'), decision: null, matches, review, snapshots, phones, resolvedExisting: null }
    const duplicate = { matches, duplicateReview: review, allowedActions: [] }
    return {
      block: { status: 409, body: { error: 'The possible duplicate records changed. Review again before saving.', code: 'contact_duplicate_candidates_changed', duplicate, matches, duplicateReview: review, allowedActions: [] } },
      decision: null,
      matches,
      review,
      snapshots,
      phones,
      resolvedExisting: null,
    }
  }
  return {
    block: null,
    decision,
    matches,
    review,
    snapshots,
    phones,
    resolvedExisting: null,
  }
}

async function duplicateBlockAfterGuardFailure(
  env: Env,
  config: ContactConfig,
  subject: { id?: number | string | null; name: string; phones: string[] },
  decision: ContactDuplicateCreateSeparateDecision | null,
  error?: unknown,
): Promise<{ body: Record<string, unknown>; status: number } | null> {
  const db = getDb(env)
  // This runs only after a write guard refused, so it reads today's FULL statement (no digits-index narrowing): a number the index cannot show
  // must still name its owner here, or the refusal has no explanation and surfaces as a 500.
  const rawState = await findContactDuplicateState(db, config.table, subject, config.optionMode, { fullScan: true })
  const { matches, review } = await excludeAnonymousCustomerDuplicateState(db, config, rawState)
  // A hard phone owner is the reason the guard refused: answer with it before the decision check, so a stale reviewed set can never hide it.
  const phoneOwner = matches.find((match) => match.severity === 'phone_conflict')
  if (phoneOwner) return duplicateErrorResponse(config.entity, phoneOwner, matches, review)
  if (decision && !contactDuplicateDecisionMatches(review, decision)) {
    const top = matches[0]
    return top
      ? duplicateErrorResponse(config.entity, top, matches, review, 'contact_duplicate_candidates_changed')
      : { status: 409, body: { error: 'The possible duplicate records changed. Review again before saving.', code: 'contact_duplicate_candidates_changed', duplicate: { matches, duplicateReview: review, allowedActions: [] }, matches, duplicateReview: review, allowedActions: [] } }
  }
  const unexpected = matches.find((match) => match.severity === 'phone_conflict' || match.severity === 'exact_match')
  if (unexpected) return duplicateErrorResponse(config.entity, unexpected, matches, review)
  // The write guard's own refusal is its INSERT ... SELECT colliding on the owner's primary key, `<table>.id`. The guard does not skip walk-in (anonymous) customers but the
  // review above does, so such an owner is dropped from `matches`: name it from the unfiltered state with the normal duplicate shape. The refusal is a 409, never a 500.
  const message = error instanceof Error ? error.message : String(error ?? '')
  if (message.includes(`UNIQUE constraint failed: ${config.table}.id`)) {
    const hiddenOwner = rawState.matches.find((match) => match.severity === 'phone_conflict')
    if (hiddenOwner) {
      // The owner is a walk-in: it cannot be loaded or edited, so offering "use existing" would be a dead end. Keep the owner and the 409; offer no action.
      const response = duplicateErrorResponse(config.entity, hiddenOwner, [hiddenOwner], buildContactDuplicateReview([hiddenOwner]))
      const body = response.body as { allowedActions: unknown[]; duplicate: { allowedActions: unknown[] } }
      body.allowedActions = []
      body.duplicate.allowedActions = []
      return response
    }
    return { status: 409, body: { error: `This phone number already belongs to another ${config.entity}.`, code: 'contact_duplicate_decision_required', duplicate: { matches, duplicateReview: review, allowedActions: [] }, matches, duplicateReview: review, allowedActions: [] } }
  }
  return null
}

function conflictResult(error: unknown) {
  if (error instanceof WriteConflictError) return writeConflictResponse(error)
  return null
}

// Whether an optional/legacy table exists yet. The AR/AP ledgers ship in
// late migrations (supplier_invoices 0088, customer_receivables 0094), so a
// merge must repoint them WHEN present without throwing on a DB where they
// have not been applied -- the same resilience the ar/ap read endpoints
// already carry (see /customers/reports/ar-invoices).
// Present tables are remembered for the isolate; a missing one is re-checked.
const tablesPresent = new Set<string>()
async function hasTable(db: ReturnType<typeof getDb>, name: string): Promise<boolean> {
  if (tablesPresent.has(name)) return true
  const present = await schemaObjectPresent(db, { kind: 'table', name })
  if (present) tablesPresent.add(name)
  return present
}

const CONTACT_MERGE_STALE_ERROR = 'One of these contacts changed while the merge was being saved. Refresh the review and try again.'

type ContactMergeRequest = {
  legacy: boolean
  keepId: number
  mergeIds: number[]
  clientRequestId: string | null
  expected: Map<number, string | null> | null
  choices: Record<string, ContactMergeChoice>
  membershipSourceId: number | null
  portalKeepContactId: number | null
}

function positiveContactId(value: unknown): number | null {
  const id = Number(value)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

// A value typed into the Resolve grid is stored in the same shape an edit
// stores it (see the POST/PUT handlers below).
function contactMergeCustomValue(column: string, value: string | null, optionMode: ContactOptionMode): unknown {
  if (value === null) return null
  if (column === 'name') return value.trim()
  if (value === '') return null
  if (column === 'phone') return formatPhoneP8(value)
  if (column === 'address') return formatContactOptionPhones(value, optionMode)
  return value
}

// POST {path}/merge takes two bodies. { keepId, mergeId } is the original
// two-record merge. { keepId, mergeIds, ... } is the Resolve grid: up to six
// records, the reviewer's field choices, and the updated_at every record had
// when the grid read it.
function parseContactMergeRequest(body: Record<string, unknown>, config: ContactConfig): ContactMergeRequest | { error: string; code?: string } {
  if (!Array.isArray(body.mergeIds)) {
    const keepId = Number(body.keepId)
    const mergeId = Number(body.mergeId)
    if (!Number.isFinite(keepId) || !Number.isFinite(mergeId) || keepId === mergeId) {
      return { error: 'keepId and mergeId (two different ids) are required' }
    }
    return { legacy: true, keepId, mergeIds: [mergeId], clientRequestId: null, expected: null, choices: {}, membershipSourceId: null, portalKeepContactId: null }
  }
  const keepId = positiveContactId(body.keepId)
  const mergeIds = body.mergeIds.map(positiveContactId)
  if (!keepId || !mergeIds.length || mergeIds.length >= CONTACT_MERGE_MAX_RECORDS
    || mergeIds.some((id) => !id || id === keepId) || new Set(mergeIds).size !== mergeIds.length) {
    return { error: `keepId and 1 to ${CONTACT_MERGE_MAX_RECORDS - 1} other mergeIds are required`, code: 'contact_merge_invalid_ids' }
  }
  const recordIds = [keepId, ...(mergeIds as number[])]
  const expected = new Map<number, string | null>()
  for (const entry of Array.isArray(body.expected) ? body.expected : []) {
    const id = positiveContactId((entry as Record<string, unknown> | null)?.id)
    if (id) expected.set(id, normalizeUpdatedAt((entry as Record<string, unknown>).updated_at))
  }
  if (recordIds.some((id) => !expected.has(id))) {
    return { error: 'expected must carry the updated_at the review showed for every record', code: 'contact_merge_expected_required' }
  }
  const invalidChoice = { error: 'A chosen value does not belong to these records.', code: 'contact_merge_invalid_choice' }
  // null: not sent; false: sent but not one of these records.
  const recordChoice = (value: unknown): number | null | false => {
    if (value === undefined || value === null) return null
    const id = positiveContactId(value)
    return id && recordIds.includes(id) ? id : false
  }
  const membershipSourceId = recordChoice(body.membership_source_id)
  const portalKeepContactId = recordChoice(body.portal_keep_contact_id)
  if (membershipSourceId === false || portalKeepContactId === false) return invalidChoice
  const rawChoices = body.choices ?? {}
  if (typeof rawChoices !== 'object' || rawChoices === null || Array.isArray(rawChoices)) return invalidChoice
  const choices: Record<string, ContactMergeChoice> = {}
  for (const [column, raw] of Object.entries(rawChoices as Record<string, unknown>)) {
    if (column === 'membership_number' || !config.columns.includes(column) || !raw || typeof raw !== 'object') return invalidChoice
    const choice = raw as Record<string, unknown>
    if ('source_id' in choice) {
      const id = recordChoice(choice.source_id)
      if (!id) return invalidChoice
      choices[column] = { source_id: id }
    } else if ('custom' in choice && column !== 'created_at' && (choice.custom === null || typeof choice.custom === 'string')) {
      if ((column === 'phone' || column === 'address') && bodyHasMaskedPhone({ [column]: choice.custom })) return { error: MASKED_PHONE_MESSAGE, code: MASKED_PHONE_CODE }
      choices[column] = { custom: contactMergeCustomValue(column, choice.custom, config.optionMode) }
    } else {
      return invalidChoice
    }
  }
  const clientRequestId = typeof body.client_request_id === 'string' ? body.client_request_id.trim().slice(0, 120) || null : null
  return { legacy: false, keepId, mergeIds: mergeIds as number[], clientRequestId, expected, choices, membershipSourceId, portalKeepContactId }
}

// Stable across JSON object-key order, but preserves array order and values.
function contactMergeKey(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item)
}

function contactMergeRequestKey(request: ContactMergeRequest): string {
  return contactMergeKey({
    keepId: request.keepId, mergeIds: request.mergeIds,
    expected: [request.keepId, ...request.mergeIds].map((id) => [id, request.expected?.get(id) ?? null]),
    choices: request.choices, membershipSourceId: request.membershipSourceId, portalKeepContactId: request.portalKeepContactId,
  })
}

// A continuation is the exact unfinished request recorded by the immediately
// preceding merge, with the snapshots it validated. Historical cluster ids
// alone grant nothing: they may include unselected or subsequently edited rows.
async function verifyContactMergeCluster(
  db: ReturnType<typeof getDb>,
  config: ContactConfig,
  request: ContactMergeRequest,
  rows: Record<string, unknown>[],
): Promise<{ clusterIds: number[]; continuation: ContactMergeContinuationState | null } | null> {
  const { keepId, clientRequestId } = request
  const recordIds = [keepId, ...request.mergeIds]
  if (clientRequestId && /:r\d+$/.test(clientRequestId)) {
    const receipt = await db.prepare(`SELECT details FROM audit_logs
      WHERE action = 'merge' AND entity = @entity AND entity_id = @entityId
      ORDER BY id DESC LIMIT 1`).get<{ details: string }>({ entity: config.entity, entityId: String(keepId) })
    const details = receipt ? JSON.parse(receipt.details) as { continuation?: ContactMergeContinuationState; clusterIds?: number[] } : null
    const continuation = details?.continuation
    if (!continuation || continuation.request.client_request_id !== clientRequestId) return null
    const issued = parseContactMergeRequest(continuation.request, config)
    if ('error' in issued || contactMergeRequestKey(issued) !== contactMergeRequestKey(request)) return null
    const snapshots = [continuation.keeper, ...continuation.members]
    if (snapshots.length !== rows.length || snapshots.some((snapshot) => {
      const row = rows.find((row) => Number(row.id) === Number(snapshot.id))
      return !row || contactMergeKey(row) !== contactMergeKey(snapshot)
    })) return null
    return { clusterIds: details?.clusterIds || recordIds, continuation }
  }
  const clusters = await findDuplicateContactClusters(db, config.table, config.optionMode)
  const cluster = contactMergeCluster(clusters, recordIds)
  return cluster ? { clusterIds: cluster.contacts.map((contact) => Number(contact.id)), continuation: null } : null
}

// The planner's refusals as each body reports them: the original two-record
// merge keeps its 409 blocks; the Resolve grid gets a 400 naming the decision
// it still has to send.
function contactMergeRefusal(error: unknown, legacy: boolean, accounts: ContactMergePortalAccount[]) {
  const reason = error instanceof Error ? error.message : ''
  if (reason === 'contact_merge_membership_lineage_required') {
    return legacy
      ? { status: 409 as const, body: { error: 'Both customers have different membership IDs. Preserve their membership lineage before merging.', code: 'membership_lineage_required' } }
      : { status: 400 as const, body: { error: 'Choose which membership number to keep.', code: 'membership_choice_required' } }
  }
  if (reason === 'contact_merge_portal_choice_required') {
    return legacy
      ? { status: 409 as const, body: { error: 'Both customers have storefront accounts. Cancel this merge and resolve which storefront account must survive first.', code: 'portal_account_collision', accounts: accounts.map(({ id, contact_id }) => ({ id, contact_id })) } }
      : { status: 400 as const, body: { error: 'Choose which storefront account stays linked.', code: 'portal_choice_required', accounts } }
  }
  if (reason === 'contact_merge_invalid_choice') return { status: 400 as const, body: { error: 'A chosen value does not belong to these records.', code: 'contact_merge_invalid_choice' } }
  if (reason === 'contact_merge_name_required') return { status: 400 as const, body: { error: 'Name is required', code: 'contact_merge_name_required' } }
  return null
}

// P4-2: the auto-resolve half of checkContactDuplicateBlock's supplier rule.
// A create that resolved onto an existing supplier writes nothing (see the
// POST handler); a create/rename/edit surface that had already loaded a
// DIFFERENT full row (`merged`, e.g. the PUT handler's own `current`) has
// something to reconcile instead -- fold it into the existing `keeper` via
// the exact same writer the Conflicts tab's manual merge button uses
// (buildContactMergePlan), so every linked table (products, product_batches,
// returns, supplier_invoices) repoints the same way a reviewed merge does.
// Suppliers have no membership/portal/anonymous complexity, so this needs
// none of those merge-route guards -- just the plan, the batch, and a cache
// bump.
// Owner rule (19 Oct 2026): the supplier of a product is changed only with products:supplier. A supplier contact
// rename-with-carry or merge relabels or repoints products, so it is held to the same switch -- but only when a
// product or lot actually uses the supplier. Conservative reading; the owner may relax it for a rename.
async function refuseSupplierContactProductChange(
  db: ReturnType<typeof getDb>,
  user: SessionUser | undefined,
  config: ContactConfig,
  input: { names: string[]; supplierIds?: number[] },
): Promise<{ body: typeof PRODUCT_SUPPLIER_REFUSAL; status: 403 } | null> {
  if (config.table !== 'suppliers' || getActionTier(user, 'products', 'supplier') !== 'none') return null
  if (!await supplierContactChangeReachesProducts(db, input)) return null
  return { body: PRODUCT_SUPPLIER_REFUSAL, status: 403 }
}

// The refusal for a write that lost to another save of one of the rows it read, or null when they are as read.
async function contactChangedRefusal(db: ReturnType<typeof getDb>, config: ContactConfig, rows: Record<string, unknown>[]) {
  for (const row of rows) {
    const fresh = await db.prepare(`SELECT * FROM ${config.table} WHERE id = @id`).get<Record<string, unknown>>({ id: row.id })
    if (!fresh || contactMergeKey(fresh) !== contactMergeKey(row)) {
      return writeConflictResponse(new WriteConflictError(config.entity, fresh || null, row.updated_at, fresh ? 'updated' : 'deleted'))
    }
  }
  return null
}

// An add whose name is an existing supplier's. What was typed with it is added to that record when this account may edit it
// (never on an Undo or Redo replay), and the answer says it resolved: `existing`, so the page records no "add" that Undo would
// turn into deleting a supplier that was already there.
async function resolveOntoExisting(
  c: Context<{ Bindings: Env; Variables: { user: SessionUser } }>,
  config: ContactConfig,
  existing: Record<string, unknown>,
  payload: Record<string, unknown>,
  replay: boolean,
) {
  const db = getDb(c.env)
  const user = c.get('user')
  const mayEdit = !replay && getActionTier(user, 'contacts', 'edit') !== 'none' && getPermissionTier(user, 'contacts') === 'full'
  const values = mayEdit ? typedContactValues(existing, null, payload) : {}
  const columns = Object.keys(values).filter((column) => String(values[column] ?? '') !== String(existing[column] ?? ''))
  const keptId = Number(existing.id)
  let row = existing
  if (columns.length) {
    const changes = Object.fromEntries(columns.map((column) => [column, values[column]]))
    try {
      await db.batch([
        contactSnapshotGuard(config.table, config.columns, existing),
        { sql: `UPDATE ${config.table} SET ${columns.map((column) => `${column} = @${column}`).join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = @id`, params: { ...changes, id: keptId } },
        buildAuditStatement(user?.id ?? null, actorSnapshot(user), 'update', config.entity, String(keptId), { name: existing.name }, changedFields(existing, changes, { keys: columns })),
      ])
    } catch (error) {
      const refusal = await contactChangedRefusal(db, config, [existing])
      if (refusal) return c.json(refusal.body, refusal.status)
      throw error
    }
    await bumpVersion(c.env, config.table)
    c.executionCtx.waitUntil(broadcast(c.env, config.channel, { action: 'update', id: keptId }))
    row = (await db.prepare(`SELECT * FROM ${config.table} WHERE id = @id`).get<Record<string, unknown>>({ id: keptId })) || existing
  } else if (Number(user?.id)) {
    // A repeated Save of this person's own new supplier (see contactRepeatCreateQuery) is answered as the first one was.
    const own = contactRepeatCreateQuery(config.table, config.entity, Number(user?.id), config.columns, payload, 60)
    if (Number((await db.prepare(own.sql).get<{ id: number }>(own.params))?.id) === keptId) return c.json(row)
  }
  return c.json({ ...row, existing: { keptId, name: row.name, changed: columns.length > 0 } })
}

async function mergeSupplierIntoExisting(
  env: Env,
  config: ContactConfig,
  user: SessionUser | undefined,
  keeper: Record<string, unknown>,
  merged: Record<string, unknown>,
  typed: Record<string, unknown>,
): Promise<{ row: Record<string, unknown>; operationId: string }> {
  const db = getDb(env)
  const hasSupplierInvoices = await hasTable(db, 'supplier_invoices')
  const operationId = crypto.randomUUID()
  const plan = buildContactMergePlan({
    table: config.table,
    entity: config.entity,
    editableColumns: config.columns,
    keeper,
    members: [merged],
    choices: Object.fromEntries(Object.entries(typedContactValues(keeper, merged, typed)).map(([column, value]) => [column, { custom: value }])),
    hasCustomerReceivables: false,
    hasSupplierInvoices,
    audit: {
      operationId,
      userId: user?.id ?? null,
      userName: actorSnapshot(user),
      deviceName: null,
      deviceTz: null,
    },
  })
  await db.batch(plan.statements)
  // p6/efficiency-3: bumpVersions() batches every namespace's D1 fallback
  // upsert into one db.batch() round trip instead of three independent
  // bumpVersion() calls each re-deriving its own KV/D1 plan (see
  // lib/cache.ts's bumpVersions doc comment). It already swallows its own
  // KV/D1 write errors per namespace the same way the old Promise.allSettled
  // did; wrap it too so a cache-bump failure never surfaces to the caller,
  // matching the previous allSettled behavior exactly.
  await bumpVersions(env, ['suppliers', 'products', 'returns']).catch(() => {})
  const keeperId = Number(keeper.id)
  const row = (await db.prepare(`SELECT * FROM ${config.table} WHERE id = @id`).get<Record<string, unknown>>({ id: keeperId })) || plan.finalKeeper
  return { row, operationId }
}

// Bulk points computation for the admin side (customer list + points
// summary report). portal.ts's summarizePoints() already does this
// correctly, but only ever for a single customer at a time (the public
// portal's own membership lookup, scoped to whoever is looking themselves
// up). The admin customers table (CustomersTab.tsx) and the loyalty page
// (LoyaltyPointsPage.tsx) both read `points_balance` / `points_earned` /
// `points_redeemed` / `points_rewarded` / `points_deducted` off every
// customer row -- but `customers` has no such columns (confirmed against
// 0001_init.sql) and `GET /customers` below was a bare `SELECT *`, so
// every customer in the admin UI showed blank/zero points. This computes
// the same formula in bulk (three grouped queries, not N+1 per customer)
// and merges it onto each row.
// D1 (SQLite) caps bound parameters per statement at 100. This function used
// to build one `?` per customer id and run it against the full list in a
// single query -- fine for small shops, but any customers list past ~100
// rows (no `page`/`pageSize` query params -> withPoints() runs against every
// row) blew past that cap with `D1_ERROR: too many SQL variables ... :
// SQLITE_ERROR` and took the whole `GET /customers` request down with it.
// Batch the id list into chunks under the limit and merge the results --
// via lib/sqlBinding.ts's chunkForBinding, which is the one place that
// limit is written down now (this file and notifications.ts each carried
// their own copy of the constant and the chunker).
async function computeCustomerPointsMap(env: Env, customerIds: number[]): Promise<Map<number, ReturnType<typeof summarizePoints>>> {
  const result = new Map<number, ReturnType<typeof summarizePoints>>()
  if (customerIds.length === 0) return result

  const db = getDb(env)
  const settings = await loadSettingsMap(env)
  const config = buildPortalConfig(settings, env)
  // Off: nothing earns and nothing is shown, so the four ledger reads are skipped; the data is untouched.
  if (!config.loyaltyPointsEnabled) {
    for (const id of customerIds) result.set(id, summarizePoints([], [], [], config, []))
    return result
  }
  const idChunks = chunkForBinding(customerIds)

  const salesRows: Array<{ customer_id: number; sale_status: string | null; total_usd: number; total_khr: number; membership_points_redeemed: number }> = []
  const returnRows: Array<{ customer_id: number; status: string | null; total_refund_usd: number; total_refund_khr: number }> = []
  const submissionRows: Array<{ customer_id: number; status: string; reward_points: number }> = []
  const adjustmentRows: Array<{ customer_id: number; points: number }> = []

  for (const idChunk of idChunks) {
    const placeholders = idChunk.map(() => '?').join(',')
    const [salesChunk, returnChunk, submissionChunk, adjustmentChunk] = await Promise.all([
      db.prepare(`SELECT customer_id, sale_status, total_usd, total_khr, membership_points_redeemed, ${loyaltySaleAccrualSql} AS loyalty_accrual FROM sales WHERE customer_id IN (${placeholders}) AND ${loyaltySaleSinceSql} ORDER BY id ASC`)
        .all<{ customer_id: number; sale_status: string | null; total_usd: number; total_khr: number; membership_points_redeemed: number }>(idChunk),
      db.prepare(`SELECT customer_id, status, total_refund_usd, total_refund_khr FROM returns WHERE customer_id IN (${placeholders}) AND ${customerPointsReturnSql} ORDER BY id ASC`)
        .all<{ customer_id: number; status: string | null; total_refund_usd: number; total_refund_khr: number }>(idChunk),
      // `reward_points_voided_at` / `voided_at` (migration 0116): a points
      // RESET marks these ledgers rather than deleting them, so both reads
      // filter the voided rows out. Filtering in SQL, not after the fetch,
      // because these are the authoritative sums -- a caller that forgot the
      // clause would quietly resurrect a zeroed balance.
      db.prepare(`SELECT customer_id, status, reward_points FROM customer_share_submissions WHERE customer_id IN (${placeholders}) AND reward_points_voided_at IS NULL AND ${loyaltySubmissionSinceSql} ORDER BY id ASC`)
        .all<{ customer_id: number; status: string; reward_points: number }>(idChunk),
      db.prepare(`SELECT customer_id, points FROM loyalty_point_adjustments WHERE customer_id IN (${placeholders}) AND voided_at IS NULL AND ${loyaltyAdjustmentSinceSql} ORDER BY id ASC`)
        .all<{ customer_id: number; points: number }>(idChunk),
    ])
    salesRows.push(...salesChunk)
    returnRows.push(...returnChunk)
    submissionRows.push(...submissionChunk)
    adjustmentRows.push(...adjustmentChunk)
  }

  const salesByCustomer = new Map<number, Array<Record<string, unknown>>>()
  for (const row of salesRows) {
    if (row.customer_id == null) continue
    if (!salesByCustomer.has(row.customer_id)) salesByCustomer.set(row.customer_id, [])
    salesByCustomer.get(row.customer_id)!.push(row)
  }
  const returnsByCustomer = new Map<number, Array<Record<string, unknown>>>()
  for (const row of returnRows) {
    if (row.customer_id == null) continue
    if (!returnsByCustomer.has(row.customer_id)) returnsByCustomer.set(row.customer_id, [])
    returnsByCustomer.get(row.customer_id)!.push(row)
  }
  const submissionsByCustomer = new Map<number, SubmissionRow[]>()
  for (const row of submissionRows) {
    if (row.customer_id == null) continue
    if (!submissionsByCustomer.has(row.customer_id)) submissionsByCustomer.set(row.customer_id, [])
    submissionsByCustomer.get(row.customer_id)!.push(row as unknown as SubmissionRow)
  }
  const adjustmentsByCustomer = new Map<number, Array<Record<string, unknown>>>()
  for (const row of adjustmentRows) {
    if (row.customer_id == null) continue
    if (!adjustmentsByCustomer.has(row.customer_id)) adjustmentsByCustomer.set(row.customer_id, [])
    adjustmentsByCustomer.get(row.customer_id)!.push(row)
  }

  for (const id of customerIds) {
    result.set(id, summarizePoints(
      salesByCustomer.get(id) || [],
      returnsByCustomer.get(id) || [],
      submissionsByCustomer.get(id) || [],
      config,
      adjustmentsByCustomer.get(id) || [],
    ))
  }
  return result
}

app.get('/customers/membership/:membershipNumber', async (c) => {
  c.header('Cache-Control', 'private, no-store')
  const number = normalizeMembershipNumber(c.req.param('membershipNumber'))
  if (!number) return c.json({ error: 'Membership not found' }, 404)
  const matches = await getDb(c.env).prepare(
    `SELECT id, name, membership_number FROM customers
      WHERE lower(trim(membership_number)) = lower(@number)
        AND ${customerIsProfileSql()}
      LIMIT 2`,
  ).all<{ id: number; name: string; membership_number: string }>({ number })
  if (!matches.length) return c.json({ error: 'Membership not found' }, 404)
  if (matches.length !== 1) return c.json({ error: 'Membership is ambiguous' }, 409)
  const customer = matches[0]
  const points = (await computeCustomerPointsMap(c.env, [customer.id])).get(customer.id)
  return c.json({ customer, points: { balance: points?.balance ?? 0, redeemableUnits: points?.redeemableUnits ?? 0 } })
})

// Which of these contacts have a storefront account (§2), keyed by contact_id.
// Lets admin Contacts badge a contact that has signed up and show the
// membership id it registered under. Chunked to stay within D1's bound-param
// limit, same as computeCustomerPointsMap.
type PortalAccountFlag = { membershipId: string | null; memberCode: string | null; createdAt: string | null }
async function computePortalAccountMap(env: Env, contactIds: number[]): Promise<Map<number, PortalAccountFlag>> {
  const result = new Map<number, PortalAccountFlag>()
  if (contactIds.length === 0) return result
  const db = getDb(env)
  for (const idChunk of chunkForBinding(contactIds)) {
    const placeholders = idChunk.map(() => '?').join(',')
    const rows = await db.prepare(
      `SELECT contact_id, membership_id, member_code, created_at FROM portal_accounts WHERE contact_id IN (${placeholders})`,
    ).all<{ contact_id: number; membership_id: string | null; member_code: string | null; created_at: string | null }>(idChunk)
    for (const row of rows) {
      if (row.contact_id == null) continue
      result.set(Number(row.contact_id), { membershipId: row.membership_id ?? null, memberCode: row.member_code ?? null, createdAt: row.created_at ?? null })
    }
  }
  return result
}

// Lightweight per-contact "has past records worth knowing about before you
// delete/merge this one" summary for the Possible Duplicates review panel
// (DuplicatesTab.tsx) -- distinct from computeCustomerPointsMap's full
// earned/deducted/redeemed/rewarded breakdown (that's for the customers
// list and loyalty page, more detail than a duplicate-review card needs).
// Only customers carry a loyalty-points concept; suppliers/delivery
// contacts still get a "past records" count so a reviewer doesn't
// casually delete one with return/sale history attached to it, they just
// never get a `pointsBalance` field.
type ContactHistorySummary = { pointsBalance?: number; salesCount: number; returnsCount: number }

async function computeContactHistorySummaryMap(
  env: Env,
  table: ContactDuplicateTable,
  ids: number[],
): Promise<Map<number, ContactHistorySummary>> {
  const result = new Map<number, ContactHistorySummary>()
  if (!ids.length) return result
  const db = getDb(env)
  const idChunks = chunkForBinding(ids)

  if (table === 'customers') {
    const pointsMap = await computeCustomerPointsMap(env, ids)
    const salesCounts = new Map<number, number>()
    const returnsCounts = new Map<number, number>()
    for (const chunk of idChunks) {
      const placeholders = chunk.map(() => '?').join(',')
      const [salesRows, returnRows] = await Promise.all([
        db.prepare(`SELECT customer_id, COUNT(*) as cnt FROM sales WHERE customer_id IN (${placeholders}) GROUP BY customer_id`).all<{ customer_id: number; cnt: number }>(chunk),
        db.prepare(`SELECT customer_id, COUNT(*) as cnt FROM returns WHERE customer_id IN (${placeholders}) GROUP BY customer_id`).all<{ customer_id: number; cnt: number }>(chunk),
      ])
      for (const row of salesRows) salesCounts.set(row.customer_id, row.cnt)
      for (const row of returnRows) returnsCounts.set(row.customer_id, row.cnt)
    }
    for (const id of ids) {
      result.set(id, {
        pointsBalance: pointsMap.get(id)?.balance ?? 0,
        salesCount: salesCounts.get(id) || 0,
        returnsCount: returnsCounts.get(id) || 0,
      })
    }
  } else if (table === 'suppliers') {
    for (const chunk of idChunks) {
      const placeholders = chunk.map(() => '?').join(',')
      const rows = await db.prepare(`SELECT supplier_id as id, COUNT(*) as cnt FROM returns WHERE supplier_id IN (${placeholders}) GROUP BY supplier_id`).all<{ id: number; cnt: number }>(chunk)
      for (const row of rows) result.set(row.id, { salesCount: 0, returnsCount: row.cnt })
    }
  } else if (table === 'delivery_contacts') {
    for (const chunk of idChunks) {
      const placeholders = chunk.map(() => '?').join(',')
      const rows = await db.prepare(`SELECT delivery_contact_id as id, COUNT(*) as cnt FROM sales WHERE delivery_contact_id IN (${placeholders}) GROUP BY delivery_contact_id`).all<{ id: number; cnt: number }>(chunk)
      for (const row of rows) result.set(row.id, { salesCount: row.cnt, returnsCount: 0 })
    }
  }
  return result
}

// Deliberately separate from general contact import/update: only server-approved
// evidence chunks may change gender, and the service owns atomic audit/replay.
for (const operation of ['preview', 'apply'] as const) {
  app.post(`/customers/gender-restoration/${operation}`, async (c) => {
    try {
      if (!canRestoreCustomerGender(c.get('user'))) return c.json({ success: false, error: 'Administrator Contacts edit permission is required.' }, 403)
      if (Number(c.req.header('content-length') || 0) > GENDER_RESTORATION_MAX_BYTES) return c.json({ success: false, error: 'Restoration chunk is too large.' }, 413)
      const text = await c.req.text()
      if (new TextEncoder().encode(text).byteLength > GENDER_RESTORATION_MAX_BYTES) return c.json({ success: false, error: 'Restoration chunk is too large.' }, 413)
      let body: unknown
      try { body = JSON.parse(text) } catch { return c.json({ success: false, error: 'Invalid restoration JSON.' }, 400) }
      const result = await (operation === 'apply' ? applyCustomerGenderRestoration : previewCustomerGenderRestoration)(getDb(c.env), c.get('user'), body)
      if (operation === 'apply') c.executionCtx.waitUntil(notifyCustomerGenderRestoration(c.env))
      return c.json(result)
    } catch (error) {
      const code = Number((error as { statusCode?: number }).statusCode)
      const status = ([400, 403, 404, 409, 413, 503].includes(code) ? code : 500) as 400 | 403 | 404 | 409 | 413 | 500 | 503
      return c.json({ success: false, error: status === 500 ? 'Restoration outcome is uncertain. Check status before retrying.' : (error as Error).message }, status)
    }
  })
}
app.get('/customers/gender-restoration/status', async (c) => {
  try { return c.json(await customerGenderRestorationStatus(getDb(c.env), c.get('user'), c.req.query('campaign_id') || '')) }
  catch (error) {
    const code = Number((error as { statusCode?: number }).statusCode)
    return c.json({ success: false, error: (error as Error).message }, ([400, 403, 404, 409].includes(code) ? code : 500) as 400 | 403 | 404 | 409 | 500)
  }
})

// The closed word lists of the filters that take several choices: one known word keeps its condition as written, several are joined,
// every word of a list is no filter (rows with an empty or odd value included), and an unknown word matches no row.
const GENDER_CONDITIONS = {
  male: `lower(trim(COALESCE(gender, ''))) = 'male'`,
  female: `lower(trim(COALESCE(gender, ''))) = 'female'`,
  other: `lower(trim(COALESCE(gender, ''))) = 'other'`,
  unspecified: `trim(COALESCE(gender, '')) = ''`,
}
const AP_BRANCH_CONDITIONS = { warehouse: `si.source_branch = 'warehouse'`, shop: `si.source_branch = 'shop'` }
const AP_STATUS_CONDITIONS = { outstanding: 'si.outstanding_balance_usd > 0', paid: 'si.outstanding_balance_usd <= 0' }
const AR_STATUS_CONDITIONS = { outstanding: 'cr.outstanding_balance_usd > 0', overpaid: 'cr.outstanding_balance_usd < 0', settled: 'cr.outstanding_balance_usd = 0' }

function closedChoiceSql(picks: string[], conditions: Readonly<Record<string, string>>): string | null {
  if (!picks.length || Object.keys(conditions).every((word) => picks.includes(word))) return null
  if (picks.length === 1 && Object.hasOwn(conditions, picks[0])) return conditions[picks[0]]
  return anyCaseSql(picks, conditions)
}

// One male / female / other choice stays a bound equality.
function contactGenderSql(raw: unknown, params: Record<string, unknown>): string | null {
  const picks = [...new Set(filterWords(raw).map((word) => word.toLowerCase()))]
  if (picks.length === 1 && (picks[0] === 'male' || picks[0] === 'female' || picks[0] === 'other')) {
    params.gender = picks[0]
    return `lower(trim(COALESCE(gender, ''))) = @gender`
  }
  return closedChoiceSql(picks, GENDER_CONDITIONS)
}

/** Branch choices of the stock-in reports; null = no branch filter. */
function stockInBranchSql(column: string, raw: unknown, params: Record<string, unknown>): string | null {
  const ids = filterIds(raw)
  return ids === null ? null : anyOfSql(column, 'branchId', [...new Set(ids)], params)
}

const CONTACT_EXPORT_PAGE_MAX = 500
const CONTACT_EXPORT_COLUMNS: Record<ContactConfig['table'], string> = {
  customers: 'id, name, membership_number, phone, email, gender, address, notes, created_at',
  suppliers: 'id, name, phone, email, company, contact_person, address, gender, notes, created_at',
  delivery_contacts: 'id, name, phone, area, address, gender, notes, created_at',
}

// The WHERE of a contact list and of its export. `baseWhere` also constrains the year facet; `where` adds the chosen year or month.
function contactListFilter(table: ContactConfig['table'], query: Record<string, string>, idClause: string | null) {
  const baseWhere: string[] = []
  const params: Record<string, unknown> = {}
  if (table === 'customers') baseWhere.push(customerIsProfileSql())
  // Was a `lower(COALESCE(col, '')) LIKE '%term%'` OR-chain across every
  // searchable column (same full-scan cost migrations/0018_products_fts.sql
  // documented for the pre-FTS5 products search, run twice per keystroke
  // here since COUNT(*) and the page itself both build off whereSql) --
  // now FTS5-backed via migrations/0020_contacts_fts.sql, see
  // lib/contactSearch.ts for why this is a plain MATCH combine rather
  // than the products-side per-group hybrid (contacts search has never
  // had a comma-groups AND/OR UI, just one free-text phrase).
  const search = String(query.search || query.q || '').trim().toLowerCase()
  const contactMatch = buildContactMatchClause(table, search, 'search')
  if (contactMatch) {
    baseWhere.push(contactMatch.sql)
    Object.assign(params, contactMatch.params)
  }
  if (idClause) baseWhere.push(idClause)
  const gender = contactGenderSql(query.gender, params)
  if (gender) baseWhere.push(gender)

  const facetParams = { ...params }
  const where = [...baseWhere]
  const year = String(query.year || '').trim()
  const monthRaw = String(query.month || '').trim()
  const yearValid = /^\d{4}$/.test(year)
  const monthNumber = Number(monthRaw)
  const monthValid = yearValid && Number.isInteger(monthNumber) && monthNumber >= 1 && monthNumber <= 12
  if (yearValid) {
    const month = monthValid ? monthNumber : null
    const startMonth = month ?? 1
    const endMonth = month ?? 12
    const lastDay = new Date(Date.UTC(Number(year), endMonth, 0)).getUTCDate()
    params.filterStartDate = `${year}-${String(startMonth).padStart(2, '0')}-01`
    params.filterEndDate = `${year}-${String(endMonth).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`
    where.push(localDateAtOrAfter('created_at', '@filterStartDate'))
    where.push(localDateAtOrBefore('created_at', '@filterEndDate'))
  }
  return { baseWhere, where, params, facetParams, contactMatch }
}

function registerContactRoutes(config: ContactConfig) {
  app.get(config.path, async (c) => {
    const db = getDb(c.env)
    const query = c.req.query()
    // fields=names: the picker/autocomplete contract -- id + name only,
    // nothing that counts as contact data. This is also the ONLY shape of
    // this endpoint reachable without the 'contacts_suppliers' permission
    // on the suppliers table (see requireSupplierAccess above), so keep it
    // to exactly those two columns.
    if (String(query.fields || '') === 'names') {
      const version = await getContactReadCacheVersion(c.env, config.table)
      const rows = await cachedPhoneJson(c.req.raw, c.executionCtx, c.get('user'), version, CONTACT_READ_CACHE_TTL_SECONDS, () =>
        db.prepare(`SELECT id, name FROM ${config.table} ${config.table === 'customers' ? `WHERE ${customerIsProfileSql()}` : ''} ORDER BY lower(name) ASC`).all<Record<string, unknown>>(),
      cacheIdentity(c))
      return c.json(rows)
    }
    // fields=picker: the bounded offline-mirror / picker shape. Only the
    // columns a picker or a receipt needs (never notes/company/audit
    // columns), never the loyalty aggregation, and never more than `limit`
    // rows -- for customers the most recently active first (last sale, via
    // idx_sales_customer_created), so a device that keeps an offline copy
    // keeps the people who actually walk in, not the first N by name. The
    // reply says how many rows exist, so the client can tell a full copy
    // from a truncated one. Cache version: the table alone -- no computed
    // balance here, so a sale must NOT turn this over the way it turns
    // over the unpaged list (that churn is what made the unbounded read
    // effectively uncacheable during business hours).
    if (String(query.fields || '') === 'picker') {
      const limit = clampInt(query.limit, CONTACT_PICKER_DEFAULT_LIMIT, 1, CONTACT_PICKER_MAX_LIMIT)
      const version = `${config.table}:${await getVersionWithFallback(c.env, config.table)}`
      const payload = await cachedPhoneJson(c.req.raw, c.executionCtx, c.get('user'), version, CONTACT_READ_CACHE_TTL_SECONDS, async () => {
        const [totalRow, rawItems] = await Promise.all([
          db.prepare(`SELECT COUNT(*) AS count FROM ${config.table} ${config.table === 'customers' ? `WHERE ${customerIsProfileSql()}` : ''}`).get<{ count: number }>({}),
          db.prepare(buildContactPickerSql(config.table)).all<Record<string, unknown>>({ limit }),
        ])
        const items = rawItems.slice(0, limit)
        const total = Number(totalRow?.count || 0)
        return { items: items || [], total, limit, truncated: total > (items || []).length }
      }, cacheIdentity(c))
      return c.json(payload)
    }
    // Narrow Sales/POS customer search. It is deliberately customers-only
    // and omits notes, loyalty totals, gender, contact-created date and the
    // previous picker's last_sale_at value. Search and exact-id lookup use
    // the same authoritative anonymous-row predicate inside the SQL read.
    if (String(query.fields || '') === 'sales_picker') {
      if (config.table !== 'customers') return c.json({ error: 'sales_picker is customers-only' }, 400)
      const limit = clampInt(query.pageSize ?? query.limit, 50, 1, 100)
      const predicates: string[] = []
      const params: Record<string, unknown> = { limit }
      const contactMatch = buildSalesCustomerMatchClause(query.search || query.q || '')
      if (contactMatch) {
        predicates.push(contactMatch.sql)
        Object.assign(params, contactMatch.params)
      }
      const idFilter = parseContactIdFilter(c.req.queries('ids') ?? query.ids)
      if (idFilter.tooMany) return c.json({ error: `ids: at most ${CONTACT_ID_FILTER_MAX} ids per request` }, 400)
      const idClause = buildContactIdClause(idFilter)
      if (idClause) predicates.push(idClause)
      const rankKey = contactMatch ? salesPickerRankKey(query.search || query.q || '') : ''
      if (rankKey) params[SALES_PICKER_RANK_PARAM] = rankKey
      const items = await db.prepare(buildSalesCustomerPickerSql(predicates, !!rankKey)).all<Record<string, unknown>>(params)
      return c.json({ items, limit })
    }
    const hasPaging = Object.prototype.hasOwnProperty.call(query, 'page') || Object.prototype.hasOwnProperty.call(query, 'pageSize')

    // ids=1,2,3 (or a repeated ids= param): batched read of specific
    // contacts. Without it the only way to fetch known rows was to
    // download the entire table -- for customers the heaviest read in the
    // system, since the unpaged shape below also runs the loyalty
    // aggregation over every row. Additive: absent -> nothing changes.
    // Over the ceiling is an error, never a silent truncation, so a caller
    // can never mistake a partial answer for a complete one.
    const idFilter = parseContactIdFilter(c.req.queries('ids') ?? query.ids)
    if (idFilter.tooMany) {
      return c.json({ error: `ids: at most ${CONTACT_ID_FILTER_MAX} ids per request` }, 400)
    }
    let filter: ReturnType<typeof contactListFilter>
    try {
      filter = contactListFilter(config.table, query, buildContactIdClause(idFilter))
    } catch (error) {
      if (!(error instanceof RangeError)) throw error
      return c.json({ error: error.message }, 400)
    }
    // `baseWhere` contains filters that should also constrain the year facet.
    // Date filters are added only to `where` so the year picker can still show
    // every year available for the current search/gender scope instead of
    // collapsing to the year that is already selected. This is important on a
    // server-paged list: deriving filter choices from one 20-row page hides
    // valid years and makes records on other pages unreachable.
    const { baseWhere, where, params, facetParams, contactMatch } = filter
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
    const facetWhereSql = baseWhere.length ? `WHERE ${baseWhere.join(' AND ')}` : ''

    // Only the customers table has a loyalty-points concept -- suppliers
    // and delivery_contacts skip this entirely.
    const withPoints = async (rows: Array<Record<string, unknown>>) => {
      if (config.table !== 'customers' || rows.length === 0) return rows
      const ids = rows.map((r) => Number(r.id)).filter((id) => Number.isFinite(id))
      const [pointsMap, portalMap] = await Promise.all([
        computeCustomerPointsMap(c.env, ids),
        computePortalAccountMap(c.env, ids),
      ])
      return rows.map((row) => {
        const points = pointsMap.get(Number(row.id))
        const portal = portalMap.get(Number(row.id)) || null
        const base = points
          ? {
              ...row,
              points_balance: points.balance,
              points_earned: points.earned,
              points_redeemed: points.redeemed,
              points_rewarded: points.rewarded,
              points_deducted: points.deducted,
            }
          : row
        // `portal_account` flags contacts that have signed up for a storefront
        // account (§2) so admin Contacts can badge them; null when none.
        return { ...base, portal_account: portal }
      })
    }

    // Allowlisted server-side sort (unified SortChip, Aug 30): the list is
    // server-paged, so ordering must happen HERE to be correct across pages
    // -- a client-side sort would only reorder the loaded page. Only plain
    // columns are offered (points_balance is computed after the page slice
    // by withPoints above, so it cannot be honestly sorted server-side).
    // Default stays exactly the old lower(name) ASC; `id` breaks ties so
    // paging never shows a row twice across adjacent pages.
    const sortColumn = String(query.sort || '') === 'created' ? 'created_at' : 'lower(name)'
    const sortDir = String(query.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC'
    const orderSql = `ORDER BY ${sortColumn} ${sortDir}, id ASC`

    if (!hasPaging) {
      const version = await getContactReadCacheVersion(c.env, config.table)
      const payload = await cachedPhoneJson(c.req.raw, c.executionCtx, c.get('user'), version, CONTACT_READ_CACHE_TTL_SECONDS, async () => {
        const rows = await db.prepare(`SELECT * FROM ${config.table} ${whereSql} ${orderSql}`).all<Record<string, unknown>>(params)
        return withPoints(rows || [])
      }, cacheIdentity(c))
      return c.json(payload)
    }

    const page = clampInt(query.page, 1, 1, 100000)
    const pageSize = clampInt(query.pageSize, 20, 1, 200)
    const offset = (page - 1) * pageSize
    const version = await getContactReadCacheVersion(c.env, config.table)
    const payload = await cachedPhoneJson(c.req.raw, c.executionCtx, c.get('user'), version, CONTACT_READ_CACHE_TTL_SECONDS, async () => {
      if (contactMatch?.scansRows) {
        // A digit search reads every row of the table whichever way it is asked, so it asks once: the matching ids in list order with
        // their year and whether they pass the date filter. The count, the year facet and the page all come from that one scan, and
        // only the page's own rows are read afterwards.
        const dateFilter = where.slice(baseWhere.length)
        const matches = await db.prepare(`SELECT id, substr(${localDateExpr('created_at')}, 1, 4) AS year, ${dateFilter.length ? `CASE WHEN ${dateFilter.join(' AND ')} THEN 1 ELSE 0 END` : '1'} AS in_range FROM ${config.table} ${facetWhereSql} ${orderSql}`).all<{ id: number; year: string | null; in_range: number }>(params)
        const listed = (matches || []).filter((row) => Number(row.in_range) === 1)
        const pageIds = listed.slice(offset, offset + pageSize).map((row) => Number(row.id))
        const rows = pageIds.length
          ? await db.prepare(`SELECT * FROM ${config.table} WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(@ids))`).all<Record<string, unknown>>({ ids: JSON.stringify(pageIds) })
          : []
        const byId = new Map((rows || []).map((row) => [Number(row.id), row]))
        const pageItems = pageIds.map((id) => byId.get(id)).filter((row): row is Record<string, unknown> => !!row)
        const availableYears = [...new Set((matches || []).map((row) => String(row.year || '')).filter((value) => /^\d{4}$/.test(value)))].sort((left, right) => Number(right) - Number(left))
        const total = listed.length
        return { items: (await withPoints(pageItems)), total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)), availableYears }
      }
      const [totalRow, items, yearRows] = await Promise.all([
        db.prepare(`SELECT COUNT(*) AS count FROM ${config.table} ${whereSql}`).get<{ count: number }>(params),
        db.prepare(`SELECT * FROM ${config.table} ${whereSql} ${orderSql} LIMIT @pageSize OFFSET @offset`).all<Record<string, unknown>>({ ...params, pageSize, offset }),
        db.prepare(`SELECT DISTINCT substr(${localDateExpr('created_at')}, 1, 4) AS year FROM ${config.table} ${facetWhereSql} ORDER BY year DESC`).all<Record<string, unknown>>(facetParams),
      ])
      const total = totalRow?.count || 0
      const availableYears = [...new Set((yearRows || [])
        .map((row) => String(row.year || ''))
        .filter((value) => /^\d{4}$/.test(value)))]
        .sort((left, right) => Number(right) - Number(left))
      return { items: (await withPoints(items || [])), total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)), availableYears }
    }, cacheIdentity(c))
    return c.json(payload)
  })

  // The export of the page: every row the list's filters match, walked by id so it can never stop at the page on screen. No points, portal
  // account or year list, and not cached. `total` comes with the first answer only.
  app.get(`${config.path}/export`, async (c) => {
    const user = c.get('user')
    if (getActionTier(user, 'contacts', 'export') !== 'full') return c.json({ error: 'You do not have permission to perform this action' }, 403)
    const query = c.req.query()
    const whole = /^\d+$/
    const after = query.after === undefined ? null : whole.test(query.after) ? Number(query.after) : NaN
    const limit = query.limit === undefined ? CONTACT_EXPORT_PAGE_MAX : whole.test(query.limit) ? Number(query.limit) : NaN
    if (Number.isNaN(after) || !(limit >= 1 && limit <= CONTACT_EXPORT_PAGE_MAX)) {
      return c.json({ error: `after must be a whole number and limit 1 to ${CONTACT_EXPORT_PAGE_MAX}.` }, 400)
    }
    // The list knows `ids`, this walk does not: say so instead of answering with everybody.
    if (c.req.query('ids') !== undefined) return c.json({ error: 'The export takes filters, not ids.' }, 400)
    let filter: ReturnType<typeof contactListFilter>
    try {
      filter = contactListFilter(config.table, query, null)
    } catch (error) {
      if (!(error instanceof RangeError)) throw error
      return c.json({ error: error.message }, 400)
    }
    const { where, params } = filter
    const db = getDb(c.env)
    const [rows, count] = await Promise.all([
      db.prepare(`SELECT ${CONTACT_EXPORT_COLUMNS[config.table]} FROM ${config.table} WHERE ${[...where, 'id > @after'].join(' AND ')} ORDER BY id LIMIT @limit`)
        .all<Record<string, unknown>>({ ...params, after: after ?? 0, limit: limit + 1 }),
      after == null
        ? db.prepare(`SELECT COUNT(*) AS count FROM ${config.table} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`).get<{ count: number }>(params)
        : null,
    ])
    const items = (rows || []).slice(0, limit)
    return c.json({
      items: projectPhones(items, user),
      next_after: (rows || []).length > limit ? Number(items[items.length - 1].id) : null,
      total: count ? Number(count.count) || 0 : null,
    })
  })

  // Exact, read-only rename preview. Stable ids define the live links; audit
  // and event rows are listed as preserved point-in-time evidence.
  app.get(`${config.path}/:id/rename-impact`, async (c) => {
    const id = Number(c.req.param('id'))
    const to = String(c.req.query('to') || '').trim()
    if (!Number.isFinite(id) || !to) return c.json({ error: 'Valid contact id and target name are required' }, 400)
    const db = getDb(c.env)
    const current = await db.prepare(`SELECT id, name FROM ${config.table} WHERE id = @id`).get<{ id: number; name: string }>({ id })
    if (!current) return c.json({ error: `${config.entity} not found` }, 404)
    const target = await db.prepare(`SELECT id, name FROM ${config.table} WHERE id != @id AND ${contactNameSql('name')} IN (@nameKey, @nameKeyNfd, @nameKeyAscii) LIMIT 1`).get<{ id: number; name: string }>({ id, ...contactNameKeys(to) })
    const live: Record<string, number> = {}
    if (config.table === 'customers') {
      live.sales = Number((await db.prepare('SELECT COUNT(*) AS n FROM sales WHERE customer_id = @id').get<{ n: number }>({ id }))?.n || 0)
      live.returns = Number((await db.prepare('SELECT COUNT(*) AS n FROM returns WHERE customer_id = @id').get<{ n: number }>({ id }))?.n || 0)
      live.portal_submissions = Number((await db.prepare('SELECT COUNT(*) AS n FROM customer_share_submissions WHERE customer_id = @id').get<{ n: number }>({ id }))?.n || 0)
      live.receivables = await hasTable(db, 'customer_receivables')
        ? Number((await db.prepare('SELECT COUNT(*) AS n FROM customer_receivables WHERE customer_id = @id').get<{ n: number }>({ id }))?.n || 0)
        : 0
    } else if (config.table === 'suppliers') {
      live.returns = Number((await db.prepare('SELECT COUNT(*) AS n FROM returns WHERE supplier_id = @id').get<{ n: number }>({ id }))?.n || 0)
      live.batches = Number((await db.prepare('SELECT COUNT(*) AS n FROM product_batches WHERE supplier_id = @id').get<{ n: number }>({ id }))?.n || 0)
      live.invoices = await hasTable(db, 'supplier_invoices')
        ? Number((await db.prepare('SELECT COUNT(*) AS n FROM supplier_invoices WHERE supplier_id = @id').get<{ n: number }>({ id }))?.n || 0)
        : 0
    } else {
      live.sales = Number((await db.prepare('SELECT COUNT(*) AS n FROM sales WHERE delivery_contact_id = @id').get<{ n: number }>({ id }))?.n || 0)
    }
    return c.json({
      kind: config.table === 'customers' ? 'customer' : config.table === 'suppliers' ? 'supplier' : 'delivery_contact',
      from: current.name,
      to,
      products_primary: 0,
      products_secondary: 0,
      batches: Number(live.batches || 0),
      group_rows: 0,
      linked_records: Object.values(live).reduce((sum, count) => sum + count, 0),
      live_snapshots: live,
      target_exists: Boolean(target),
      target_id: target?.id || null,
      historical_snapshots_preserved: ['audit_logs', 'action history payloads'],
    })
  })

  // Live pre-submit check, called (debounced) while the form's name/phone
  // fields are being typed -- lets the frontend show a non-blocking flag
  // banner ("possible duplicate of X") before the person even hits Save.
  // The actual hard block always happens again server-side in POST/PUT
  // below regardless of what this returned, so a stale/skipped client
  // check can never let a real conflict through.
  app.get(`${config.path}/check-duplicate`, async (c) => {
    const db = getDb(c.env)
    const query = c.req.query()
    const name = String(query.name || '').trim()
    const rawPhones = (c.req.queries('phone') || [String(query.phone || '')])
      .map((value) => String(value || '').trim())
      .filter((value) => value && !isMaskedPhone(value))
      .slice(0, 4)
    const excludeId = query.excludeId || null
    if (!name && !rawPhones.length) return c.json({ matches: [], duplicateReview: buildContactDuplicateReview([]), allowedActions: [] })
    const phones = [...new Set(rawPhones.flatMap((phone) => collectContactPhones({ phone }, config.optionMode)))]
    const { matches, review } = await excludeAnonymousCustomerDuplicateState(
      db,
      config,
      await findContactDuplicateState(db, config.table, { id: excludeId, name, phones }, config.optionMode),
    )
    return c.json({ matches, duplicateReview: review, allowedActions: duplicateAllowedActions(matches) })
  })

  // Whole-table sweep for the admin "Possible Duplicates" review panel --
  // surfaces clusters already sitting in the data (most commonly from
  // records entered or imported before this feature existed).
  app.get(`${config.path}/duplicates`, async (c) => {
    const db = getDb(c.env)
    // The panel asks for kept (dismissed) clusters too when the reviewer flips
    // "Show kept" -- those come back flagged `dismissed:true` so a wrongly-kept
    // conflict can be reopened and resolved. Default stays open-conflicts-only.
    const includeDismissed = ['1', 'true', 'yes'].includes(String(c.req.query('includeDismissed') || '').toLowerCase())
    const clusters = await findDuplicateContactClusters(db, config.table, config.optionMode, { includeDismissed })
    const excludedIds = config.table === 'customers'
      ? await anonymousCustomerIds(db, clusters.flatMap((cluster) => cluster.contacts.map((contact) => contact.id)))
      : new Set<number>()
    const visibleClusters = excludedIds.size
      ? clusters.map((cluster) => ({ ...cluster, contacts: cluster.contacts.filter((contact) => !excludedIds.has(Number(contact.id))) }))
        .filter((cluster) => cluster.contacts.length > 1)
      : clusters
    // Attach each contact's "worth knowing before you act" history summary
    // (loyalty points balance for customers, past sales/returns counts for
    // any table) so the review panel can warn a reviewer before they
    // delete a record that would silently orphan that history -- merge
    // already repoints these references, delete does not.
    const allIds = [...new Set(visibleClusters.flatMap((cluster) => cluster.contacts.map((contact) => contact.id)))]
    const historyMap = await computeContactHistorySummaryMap(c.env, config.table, allIds)
    const enriched = visibleClusters.map((cluster) => ({
      ...cluster,
      contacts: cluster.contacts.map((contact) => ({ ...contact, history: historyMap.get(contact.id) || null })),
    }))
    return c.json({ clusters: enriched })
  })

  // Marks one cluster (identified the same way the panel renders it -- a
  // type + normalized value, e.g. {type:'name', value:'sok dara'}) as
  // reviewed-and-not-a-duplicate so it stops resurfacing on future sweeps.
  // See contactDuplicates.ts's dismissDuplicateCluster for why this is
  // scoped to the cluster, not a specific pair of ids.
  app.post(`${config.path}/duplicates/dismiss`, async (c) => {
    const user = c.get('user')
    const denied = denyUnlessFullContactAction(c, 'resolve_conflicts')
    if (denied) return denied
    const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
    const type = body.type === 'phone' ? 'phone' : body.type === 'name' ? 'name' : null
    const value = String(body.value || '').trim()
    if (!type || !value) return c.json({ error: 'type ("phone" or "name") and value are required' }, 400)
    // A cluster is identified by its real value. An account without the full-phone permission only holds the mask, which names no cluster:
    // nothing is written (it would be a dismissal no list ever shows).
    if (isMaskedPhone(value)) return c.json({ error: MASKED_PHONE_MESSAGE, code: MASKED_PHONE_CODE }, 400)
    const db = getDb(c.env)
    await dismissDuplicateCluster(db, config.table, type, value, { id: user?.id ?? null, name: actorSnapshot(user) })
    return c.json({ ok: true })
  })

  // The inverse of dismiss: drops the "reviewed, not a duplicate" marker so
  // the cluster returns to the open review queue and can be merged/resolved
  // after all. This is what keeps a "keep" (dismiss) decision reversible --
  // a kept conflict is never a one-way hide, it can always be reopened and
  // resolved. Same cluster identity ({type, value}) the panel dismissed with.
  app.post(`${config.path}/duplicates/undismiss`, async (c) => {
    const denied = denyUnlessFullContactAction(c, 'resolve_conflicts')
    if (denied) return denied
    const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
    const type = body.type === 'phone' ? 'phone' : body.type === 'name' ? 'name' : null
    const value = String(body.value || '').trim()
    if (!type || !value) return c.json({ error: 'type ("phone" or "name") and value are required' }, 400)
    // A cluster is identified by its real value. An account without the full-phone permission only holds the mask, which names no cluster:
    // nothing is written (it would be a dismissal no list ever shows).
    if (isMaskedPhone(value)) return c.json({ error: MASKED_PHONE_MESSAGE, code: MASKED_PHONE_CODE }, 400)
    const db = getDb(c.env)
    await undismissDuplicateCluster(db, config.table, type, value)
    return c.json({ ok: true })
  })

  // Merges up to six contact records the reviewer confirmed are the same
  // real-world person or business into the kept record, in ONE atomic batch:
  // every historical reference to a merged record moves to the kept one, the
  // kept record takes the chosen value of each field (a field nobody chose
  // keeps the kept record's value, or its first non-blank one), and the
  // merged records are deleted. Same Full-Access-only gate as plain delete
  // below, for the same reason (this IS a delete, just preceded by a move).
  // parseContactMergeRequest describes the two request bodies. Owner ruling
  // (24 Sep 2026): only a CURRENT system-detected duplicate cluster merges --
  // no request can skip that (verifyContactMergeCluster). In the Resolve grid
  // a missing membership or storefront decision is a 400 and a record changed
  // since the grid read it is a 409 naming it.
  app.post(`${config.path}/merge`, async (c) => {
    const user = c.get('user')
    if (getPermissionTier(user, 'contacts') === 'review') {
      return c.json({ error: `Merging ${config.entity}s requires Full Access to Contacts -- Review support for this action is not built.` }, 403)
    }
    // The Duplicates tab offers Merge only with contacts:resolve_conflicts
    // (DuplicatesTab.tsx canMergeDuplicates); the same gate as the sibling
    // dismiss/undismiss routes, enforced here so the API matches the button.
    const deniedResolve = denyUnlessFullContactAction(c, 'resolve_conflicts')
    if (deniedResolve) return deniedResolve
    // Per-action override (Part 546): 'contacts:merge' switched off for
    // this role blocks the action even at Full Access.
    if (getActionTier(user, 'contacts', 'merge') === 'none') {
      return c.json({ error: 'You do not have permission to perform this action' }, 403)
    }
    if (getActionTier(user, 'contacts', 'bulk') === 'none') {
      return c.json({ error: 'You do not have permission to perform this action' }, 403)
    }
    const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
    const request = parseContactMergeRequest(body, config)
    if ('error' in request) return c.json(request.code ? { error: request.error, code: request.code } : { error: request.error }, 400)
    const { legacy, keepId, mergeIds } = request
    const db = getDb(c.env)
    const recordIds = [keepId, ...mergeIds]
    const idParams = Object.fromEntries(recordIds.map((id, index) => [`id${index}`, id]))
    const idList = recordIds.map((_, index) => `@id${index}`).join(', ')
    const rows = await db.prepare(`SELECT * FROM ${config.table} WHERE id IN (${idList})`).all<Record<string, unknown>>(idParams)
    const rowById = new Map(rows.map((row) => [Number(row.id), row]))
    const keeper = rowById.get(keepId)
    const merged = mergeIds.map((id) => rowById.get(id)).filter((row): row is Record<string, unknown> => Boolean(row))
    if (!keeper || merged.length !== mergeIds.length) {
      if (legacy) {
        return c.json({ error: keeper ? `Contact to merge (id ${mergeIds[0]}) not found` : `Contact to keep (id ${keepId}) not found` }, 404)
      }
      // A retry whose first attempt committed finds its merged records gone;
      // the audit row of that attempt answers it instead of a false conflict.
      if (keeper && request.clientRequestId) {
        const receipt = await db.prepare(`SELECT details, old_value, new_value FROM audit_logs
          WHERE action = 'merge' AND entity = @entity AND entity_id = @entityId
            AND json_valid(details) AND json_extract(details, '$.clientRequestId') = @clientRequestId
          ORDER BY id DESC LIMIT 1`).get<{ details: string; old_value: string | null; new_value: string | null }>({ entity: config.entity, entityId: String(keepId), clientRequestId: request.clientRequestId })
        if (receipt) {
          const details = JSON.parse(receipt.details) as { operationId?: string; mergedIds?: number[]; requestKey?: string; continuation?: ContactMergeContinuationState }
          if (details.requestKey !== contactMergeRequestKey(request)) {
            return c.json({ error: CONTACT_MERGE_STALE_ERROR, code: 'contact_merge_conflict' }, 409)
          }
          const before = receipt.old_value ? JSON.parse(receipt.old_value) as Record<string, unknown> : null
          if (before) delete before.moved
          return c.json({
            keeper,
            merged_ids: details.mergedIds ?? [],
            before,
            after: receipt.new_value ? JSON.parse(receipt.new_value) : null,
            operationId: details.operationId ?? null,
            replayed: true,
            ...(details.continuation ? {
              remaining_merge_ids: details.continuation.request.mergeIds,
              continuation: details.continuation.request,
            } : {}),
          })
        }
      }
      return c.json({
        error: CONTACT_MERGE_STALE_ERROR,
        code: 'contact_merge_conflict',
        stale: recordIds.filter((id) => !rowById.has(id)).map((id) => ({ id, reason: 'deleted' })),
      }, 409)
    }
    if (config.table === 'customers' && (isAnonymousCustomer(keeper) || merged.some((row) => isAnonymousCustomer(row)))) {
      return anonymousCustomerMutationResponse(c)
    }
    const expected = request.expected
    if (expected) {
      const stale = [keeper, ...merged]
        .filter((row) => normalizeUpdatedAt(row.updated_at) !== expected.get(Number(row.id)))
        .map((row) => ({ id: Number(row.id), reason: 'updated', expected_updated_at: expected.get(Number(row.id)) ?? null, actual_updated_at: normalizeUpdatedAt(row.updated_at) }))
      if (stale.length) return c.json({ error: CONTACT_MERGE_STALE_ERROR, code: 'contact_merge_conflict', stale }, 409)
    }

    // A merge endpoint is not a general hard-delete primitive: the submitted
    // records must still be one open cluster of the Duplicates tab's own
    // sweep. The atomic guard then pins every record's editable snapshot.
    const verified = await verifyContactMergeCluster(db, config, request, rows)
    if (!verified) {
      return c.json({
        error: 'These contacts are not a current system-detected duplicate group. Only duplicates the system found can be merged. Refresh the Duplicates list and try again.',
        code: 'contact_merge_not_duplicates',
      }, 409)
    }

    const supplierMergeDenied = await refuseSupplierContactProductChange(db, user, config, {
      // A chosen name for the kept supplier also relabels the products that carry its old name.
      names: [...merged.map((row) => String(row.name || '')), ...(request.choices && 'name' in request.choices ? [String(keeper.name || '')] : [])],
      supplierIds: merged.map((row) => Number(row.id)),
    })
    if (supplierMergeDenied) return c.json(supplierMergeDenied.body, supplierMergeDenied.status)

    const portalAccounts = config.table === 'customers'
      ? await db.prepare(`SELECT id, contact_id, membership_id, name FROM portal_accounts WHERE contact_id IN (${idList}) ORDER BY id`).all<ContactMergePortalAccount>(idParams)
      : []
    if (verified.continuation && contactMergeKey(portalAccounts) !== contactMergeKey(verified.continuation.portalAccounts)) {
      return c.json({ error: CONTACT_MERGE_STALE_ERROR, code: 'contact_merge_conflict' }, 409)
    }
    const [hasCustomerReceivables, hasSupplierInvoices] = await Promise.all([
      config.table === 'customers' ? hasTable(db, 'customer_receivables') : Promise.resolve(false),
      config.table === 'suppliers' ? hasTable(db, 'supplier_invoices') : Promise.resolve(false),
    ])
    let auditDevice: { deviceName: string | null; deviceTz: string | null } = { deviceName: null, deviceTz: null }
    const requestDevice = currentRequestDevice()
    if (user?.id && requestDevice && requestDevice.userId === Number(user.id)) {
      auditDevice = { deviceName: requestDevice.deviceName, deviceTz: requestDevice.deviceTz }
    } else if (user?.id) {
      try {
        const device = await db.prepare(`
          SELECT device_name, device_tz FROM user_sessions
          WHERE user_id = @userId AND revoked_at IS NULL
          ORDER BY last_seen_at DESC, id DESC LIMIT 1
        `).get<{ device_name: string | null; device_tz: string | null }>({ userId: user.id })
        auditDevice = { deviceName: device?.device_name ?? null, deviceTz: device?.device_tz ?? null }
      } catch (_) {
        // Matches audit(): device attribution is best effort and never blocks
        // the business write. The authenticated username remains authoritative.
      }
    }

    const operationId = crypto.randomUUID()
    const planInput: ContactMergeInput = {
      table: config.table,
      entity: config.entity,
      editableColumns: config.columns,
      keeper,
      members: merged,
      choices: request.choices,
      membershipSourceId: request.membershipSourceId,
      portalAccounts,
      portalKeepContactId: request.portalKeepContactId,
      hasCustomerReceivables,
      hasSupplierInvoices,
      audit: {
        operationId,
        clientRequestId: request.clientRequestId,
        requestKey: contactMergeRequestKey(request),
        clusterIds: verified.clusterIds,
        userId: user?.id ?? null,
        userName: actorSnapshot(user),
        deviceName: auditDevice.deviceName,
        deviceTz: auditDevice.deviceTz,
      },
    }
    let plan: ContactMergePlan
    try {
      plan = buildContactMergePlan(planInput)
    } catch (error) {
      const refusal = contactMergeRefusal(error, legacy, portalAccounts)
      if (refusal) return c.json(refusal.body, refusal.status)
      throw error
    }
    // Free plan: a merge too large for this request's D1 query budget merges
    // the first records now and returns the request that merges the rest.
    const step = stepContactMergePlan(planInput, plan, contactMergeStatementBudget(getPlanLimits(c.env).d1QueriesPerInvocation, (await ((c as unknown as { get(key: string): unknown }).get('requestMetrics') as import('../lib/requestMetrics').RequestMetrics | undefined)?.callCounting?.()) === true))
    plan = step.plan

    let committedKeeper: Record<string, unknown> = plan.finalKeeper
    try {
      await db.batch(plan.statements)
    } catch (error) {
      // A transient response can arrive after D1 committed the batch. The audit
      // marker is in that same transaction, so it is durable proof that this
      // exact request completed; reconcile before returning any failure.
      try {
        const mergedParams = Object.fromEntries(plan.mergedIds.map((id, index) => [`m${index}`, id]))
        const [afterKeeper, afterMerged, receipt] = await Promise.all([
          db.prepare(`SELECT * FROM ${config.table} WHERE id = @id`).get<Record<string, unknown>>({ id: keepId }),
          db.prepare(`SELECT id FROM ${config.table} WHERE id IN (${Object.keys(mergedParams).map((key) => `@${key}`).join(', ')})`).all<{ id: number }>(mergedParams),
          db.prepare(`SELECT id FROM audit_logs
            WHERE action = 'merge' AND entity = @entity AND entity_id = @entityId
              AND json_valid(details) AND json_extract(details, '$.operationId') = @operationId
            ORDER BY id DESC LIMIT 1`).get<{ id: number }>({ entity: config.entity, entityId: String(keepId), operationId }),
        ])
        if (afterKeeper && !afterMerged.length && receipt) {
          committedKeeper = afterKeeper
        } else if (/malformed JSON|contact_merge_guard/i.test(String(error))) {
          return c.json({ error: CONTACT_MERGE_STALE_ERROR, code: 'contact_merge_conflict' }, 409)
        } else {
          throw error
        }
      } catch (reconcileError) {
        if (reconcileError === error) throw error
        return c.json({
          error: 'The merge status could not be confirmed. Refresh before trying again.',
          code: 'contact_merge_status_unknown',
          operationId,
        }, 503)
      }
    }

    const mergeVersions: string[] = [config.table]
    if (config.table === 'customers') mergeVersions.push('sales', 'returns')
    else if (config.table === 'suppliers') mergeVersions.push('products', 'returns')
    else mergeVersions.push('sales', 'fees')

    // The merge and audit are already committed. Cache, broadcast, and the
    // convenience refresh may fail independently but must never tell the user
    // their data was not saved.
    // p6/efficiency-3: same batched-bump shape as mergeSupplierIntoExisting
    // above -- bumpVersions() folds every namespace's D1 fallback into one
    // db.batch() instead of N independent per-namespace plans, and already
    // swallows its own KV/D1 errors, so wrap it the same way the old
    // Promise.allSettled did to keep a cache-bump failure from surfacing.
    await bumpVersions(c.env, [...new Set(mergeVersions)]).catch(() => {})
    c.executionCtx.waitUntil(broadcast(c.env, config.channel, { action: 'merge', id: keepId, mergedIds: plan.mergedIds }).catch(() => {}))
    // A merged driver moves its sales and expenses to the keeper: the Expenses list shows the driver's name.
    if (config.table === 'delivery_contacts') c.executionCtx.waitUntil(broadcast(c.env, 'fees', { action: 'update' }).catch(() => {}))
    try {
      committedKeeper = await db.prepare(`SELECT * FROM ${config.table} WHERE id = @id`).get<Record<string, unknown>>({ id: keepId }) || committedKeeper
    } catch (_) {
      // Return the computed final keeper when a post-commit refresh is down.
    }
    if (legacy) return c.json({ contact: committedKeeper, operationId })
    return c.json({
      keeper: committedKeeper,
      merged_ids: plan.mergedIds,
      before: plan.before,
      after: plan.after,
      operationId,
      ...(step.remaining.length ? {
        remaining_merge_ids: step.remaining.map((row) => Number(row.id)),
        continuation: contactMergeContinuation(committedKeeper, step.remaining, config.columns, request.clientRequestId || operationId),
      } : {}),
    })
  })

  app.post(config.path, async (c) => {
    const user = c.get('user')
    // Per-action override (Part 546): 'contacts:add' switched off.
    if (getActionTier(user, 'contacts', 'add') === 'none') {
      return c.json({ error: 'You do not have permission to perform this action' }, 403)
    }
    const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
    const name = String(body.name || '').trim()
    if (!name) return c.json({ error: 'Name is required' }, 400)
    const salesSource = readContactSalesSource(user, config.table, body)
    if (!salesSource.ok) return c.json({ error: salesSource.error }, salesSource.status)

    const db = getDb(c.env)
    if (salesSource.source) {
      const saleProblem = await checkContactSaleSource(db, salesSource.source, null)
      if (saleProblem) return c.json(saleProblem.body, saleProblem.status)
    }
    // Below Full Contacts access the joined date and membership number are never
    // taken from the request (source or not); a till or sale add cannot backdate
    // the joined date even for Full.
    const payload = pickColumns(body, config.table === 'customers' ? customerCreateColumns(config.columns, getPermissionTier(user, 'contacts')) : config.columns)
    payload.name = name
    // A hidden number (012 *** 678) is not a number: a new contact has no stored one to take its place.
    if (bodyHasMaskedPhone(payload)) return c.json({ error: MASKED_PHONE_MESSAGE, code: MASKED_PHONE_CODE }, 400)
    if (salesSource.source) delete payload.created_at
    // P7-c: store the P8 display shape (0XX XXX XXX[X]) so manual creates
    // match the 10,352 migrated numbers. Matching below stays digit-based,
    // so this changes nothing about duplicate detection or linkage.
    if (Object.prototype.hasOwnProperty.call(payload, 'phone')) payload.phone = formatPhoneP8(payload.phone)
    if (Object.prototype.hasOwnProperty.call(payload, 'address')) payload.address = formatContactOptionPhones(payload.address, config.optionMode)
    // Keep the canonical phone key in sync so the storefront signup can detect
    // this contact as an existing customer (lib/phone.ts is the authority;
    // 0087 backfilled the historical rows). Customers only — suppliers/delivery
    // contacts have no such column.
    if (config.table === 'customers' && Object.prototype.hasOwnProperty.call(payload, 'phone')) {
      payload.phone_normalized = canonicalizePhone(payload.phone)
    }

    const duplicateDecision = await checkContactDuplicateBlock(c.env, config, { name, phone: payload.phone, address: payload.address }, body.duplicateDecision)
    if (duplicateDecision.block) return c.json(duplicateDecision.block.body, duplicateDecision.block.status as 400 | 409)
    // P4-2: a supplier name that matches an existing one resolves straight to that record -- no row is created (see
    // resolveOntoExisting for what happens to the typed details).
    const resolveOnto = (existing: Record<string, unknown>) => resolveOntoExisting(c, config, existing, payload, body.isUndoRestore === true)
    if (duplicateDecision.resolvedExisting) {
      const existing = await db.prepare(`SELECT * FROM ${config.table} WHERE id = @id`).get<Record<string, unknown>>({ id: duplicateDecision.resolvedExisting.id })
      if (existing) return resolveOnto(existing)
    }
    const duplicateGuard = contactDuplicateWriteGuardStatement(config.table, { name, phones: duplicateDecision.phones }, duplicateDecision.decision, duplicateDecision.snapshots)
    const createAuditDetails = {
      name,
      ...contactSourceAuditDetails(salesSource.source),
      ...(duplicateDecision.decision ? {
        duplicate_decision: 'create_separate',
        duplicate_candidate_ids: duplicateDecision.decision.candidateIds,
        duplicate_candidate_fingerprint: duplicateDecision.decision.fingerprint,
      } : {}),
    }
    // With no phone there is nothing to stop a repeated Save from adding a second copy (see contactRepeatCreateQuery). An undo restore replays on purpose.
    const repeatActor = !duplicateDecision.phones.length && !duplicateDecision.decision && body.isUndoRestore !== true ? Number(user?.id) || 0 : 0
    // A till or sale add, and an add the repeat check reads back, is recorded in the same batch as the row, so it
    // cannot exist without its audit row; every other add keeps the best-effort
    // audit written after the commit.
    const createAuditInBatch = salesSource.source || repeatActor
      ? buildAuditStatement(user?.id ?? null, actorSnapshot(user), 'create', config.entity, null, createAuditDetails, undefined, { entityIdFromLastInsert: true, onlyAfterChange: repeatActor > 0 })
      : null

    // Customers only. A number staff typed in wins (after a reuse check);
    // a blank one is minted from the house LC- sequence. The mint is deferred
    // into the INSERT below so that when two walk-ins are registered at the
    // same instant, the writer that loses the UNIQUE index race is handed
    // the next free number instead of an error.
    // NOTE: kept self-contained (its own normalize + its own DB read) rather
    // than folded into a Promise.all with the duplicate check above --
    // scripts/test-membership-defaults-20260905.cjs extracts this exact
    // block verbatim by anchor text and runs it standalone against only
    // (db, payload, body, config, c, normalizeMembershipNumber), so it must
    // not read any variable computed outside its own anchors.
    let mintMembership = false
    if (config.table === 'customers') {
      const raw = normalizeMembershipNumber(payload.membership_number)
      if (raw) {
        const existing = await db.prepare('SELECT id FROM customers WHERE lower(trim(membership_number)) = lower(trim(@raw)) LIMIT 1').get({ raw })
        if (existing) {
          // Undo/redo of a hard delete (CustomersTab.tsx) replays the
          // customer's own original number verbatim -- gap-fill deliberately
          // reuses a number freed by that delete (see membershipNumber.ts's
          // header), so if a brand-new signup or manual add landed on that
          // exact slot during the undo window, the restore must not
          // dead-end on a 400 the user has no field to fix. Fall back to a
          // fresh mint instead of rejecting. A normal manual add (no
          // isUndoRestore flag) still gets the strict 400 below -- that
          // path IS a real typo/duplicate signal staff need to see.
          if (body.isUndoRestore === true) {
            mintMembership = true
          } else {
            return c.json({ error: `Membership number "${raw}" is already in use` }, 400)
          }
        } else {
          // Supplied values also restore deleted legacy contacts via undo.
          // Compare normalized, but preserve the identity bytes on restoration.
          payload.membership_number = String(payload.membership_number)
        }
      } else {
        mintMembership = true
      }
    }

    const runContactInsert = async () => {
      const columns = Object.keys(payload)
      const values = columns.map((col) => `@${col}`).join(', ')
      // A minted membership number differs on every attempt, so it is no part of what makes two saves the same.
      const sameAs = mintMembership ? Object.fromEntries(Object.entries(payload).filter(([column]) => column !== 'membership_number')) : payload
      // The check and the insert are one statement, so two requests at once cannot both write.
      const repeat = repeatActor ? contactRepeatCreateQuery(config.table, config.entity, repeatActor, config.columns, sameAs, 30) : null
      const insert = {
        sql: `INSERT INTO ${config.table} (${columns.join(', ')}, updated_at)
          ${repeat ? `SELECT ${values}, CURRENT_TIMESTAMP WHERE NOT EXISTS (${repeat.sql})` : `VALUES (${values}, CURRENT_TIMESTAMP)`}`,
        params: repeat ? { ...payload, ...repeat.params } : payload,
      }
      if (!duplicateGuard && !createAuditInBatch) return db.prepare(insert.sql).run(insert.params)
      const results = await db.batch([...(duplicateGuard ? [duplicateGuard] : []), insert, ...(createAuditInBatch ? [createAuditInBatch] : [])])
      const meta = results[duplicateGuard ? 1 : 0]?.meta
      if (repeat && !Number(meta?.changes ?? 0)) {
        // Wider than the insert's window, so the row it just saw cannot age out between the two reads.
        const lookup = contactRepeatCreateQuery(config.table, config.entity, repeatActor, config.columns, sameAs, 60)
        const first = await db.prepare(lookup.sql).get<{ id: number }>(lookup.params)
        if (first) return { changes: 0, lastInsertRowid: Number(first.id) }
        throw new Error('contact repeat create: the first record could not be read back')
      }
      return { changes: Number(meta?.changes ?? 0), lastInsertRowid: Number(meta?.last_row_id ?? 0) }
    }
    let result: { changes: number; lastInsertRowid: number }
    try {
      result = mintMembership
        ? await withMintedMembershipNumber(db, async (membershipNumber) => {
          payload.membership_number = membershipNumber
          return runContactInsert()
        })
        : await runContactInsert()
    } catch (error) {
      // P4-2: a concurrent create of the same supplier name can lose this
      // race (the guard's atomic recheck throws) after this request already
      // passed the check above with no match. Re-resolve rather than error --
      // the loser of the race silently attaches to the winner too.
      if (config.table === 'suppliers') {
        const raceMatch = (await findContactDuplicates(db, config.table, { name, phones: duplicateDecision.phones }, config.optionMode)).find((match) => match.severity !== 'phone_conflict')
        if (raceMatch) {
          const existing = await db.prepare(`SELECT * FROM ${config.table} WHERE id = @id`).get<Record<string, unknown>>({ id: raceMatch.id })
          if (existing) return resolveOnto(existing)
        }
      }
      const duplicateBlock = await duplicateBlockAfterGuardFailure(c.env, config, { name, phones: duplicateDecision.phones }, duplicateDecision.decision, error)
      if (duplicateBlock) return c.json(duplicateBlock.body, duplicateBlock.status as 400 | 409)
      throw error
    }
    const id = result.lastInsertRowid
    // Perf-2: the response is the freshly-inserted row itself, which reads
    // nothing audit() writes -- the audit row and the broadcast are deferred
    // into one waitUntil, so the reply only waits on the one SELECT below.
    // The version bump is NOT deferred: it is awaited first, so the response
    // and a peer refetching on the push both key on the new version.
    await bumpVersion(c.env, config.table)
    c.executionCtx.waitUntil(Promise.all([
      createAuditInBatch ? Promise.resolve() : audit(c.env, user?.id ?? null, actorSnapshot(user), 'create', config.entity, id, createAuditDetails),
      broadcast(c.env, config.channel, { action: 'create', id }),
    ]))
    const item = await db.prepare(`SELECT * FROM ${config.table} WHERE id = @id`).get({ id })
    return c.json(item)
  })

  // Staff-initiated storefront password reset (§2, the "contact us to reset"
  // path — no SMS provider is wired for self-serve reset, and few customers
  // have an email). Issues a fresh temporary password, returns it ONCE so
  // staff can pass it to the customer, and kills every live session for that
  // account. Customers only; full contacts tier only (review tier is limited).
  if (config.table === 'customers') {
    app.post(`${config.path}/:id/portal-reset`, async (c) => {
      const user = c.get('user')
      if (getPermissionTier(user, 'contacts') !== 'full') {
        return c.json({ error: 'Resetting a storefront password needs full Contacts permission' }, 403)
      }
      const id = c.req.param('id')
      const db = getDb(c.env)
      const customer = await db.prepare('SELECT id, is_anonymous FROM customers WHERE id = @id').get<Record<string, unknown>>({ id })
      if (!customer) return c.json({ error: 'customer not found' }, 404)
      if (isAnonymousCustomer(customer)) return anonymousCustomerMutationResponse(c)
      const account = await db.prepare('SELECT id FROM portal_accounts WHERE contact_id = @id LIMIT 1').get<{ id: number }>({ id })
      if (!account) return c.json({ error: 'This contact has no storefront account' }, 404)
      // A readable-but-random temporary password (no ambiguous chars).
      const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
      const bytes = new Uint8Array(10)
      crypto.getRandomValues(bytes)
      const tempPassword = [...bytes].map((b) => alphabet[b % alphabet.length]).join('')
      const update = await db.prepare(`UPDATE portal_accounts
        SET password_hash = @h, updated_at = CURRENT_TIMESTAMP
        WHERE id = @aid AND contact_id = @customerId
          AND EXISTS (SELECT 1 FROM customers WHERE id = @customerId AND ${customerIsProfileSql()})`)
        .run({ h: await hashPassword(tempPassword, c.env), aid: account.id, customerId: id })
      if (!(Number(update.changes || 0) > 0)) return anonymousCustomerMutationResponse(c)
      await revokePortalSessionsForAccount(c.env, account.id)
      await audit(c.env, user?.id ?? null, actorSnapshot(user), 'portal_reset', config.entity, id, {})
      return c.json({ ok: true, temporaryPassword: tempPassword })
    })
  }

  app.put(`${config.path}/:id`, async (c) => {
    const user = c.get('user')
    // Per-action override (Part 546): 'contacts:edit' switched off. The
    // review tier's name-only narrowing below is unchanged.
    if (getActionTier(user, 'contacts', 'edit') === 'none') {
      return c.json({ error: 'You do not have permission to perform this action' }, 403)
    }
    const id = c.req.param('id')
    const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
    const salesSource = readContactSalesSource(user, config.table, body)
    if (!salesSource.ok) return c.json({ error: salesSource.error }, salesSource.status)
    const source = salesSource.source
    const db = getDb(c.env)

    const current = await db.prepare(`SELECT * FROM ${config.table} WHERE id = @id`).get<Record<string, unknown>>({ id })
    if (!current) return c.json({ error: `${config.entity} not found` }, 404)
    if (config.table === 'customers' && isAnonymousCustomer(current)) return anonymousCustomerMutationResponse(c)
    if (source) {
      const saleProblem = await checkContactSaleSource(db, source, Number(id))
      if (saleProblem) return c.json(saleProblem.body, saleProblem.status)
    }
    const expectedUpdatedAt = getExpectedUpdatedAt(body)
    try {
      assertUpdatedAtMatch(config.entity, current, expectedUpdatedAt)
    } catch (error) {
      const result = conflictResult(error)
      if (result) return c.json(result.body, result.status)
      throw error
    }

    const name = body.name != null ? String(body.name).trim() : String(current.name || '')
    if (!name) return c.json({ error: 'Name is required' }, 400)
    const nameChanged = String(current.name || '').trim().toLowerCase() !== name.toLowerCase()
    const renameScope = String(body.__rename_cascade || '').trim().toLowerCase()
    // Every contact kind with live name snapshots asks the rename question
    // (the user's rule: a rename either links everything over or keeps the
    // past records as they were). Delivery contacts snapshot onto
    // sales.delivery_contact_name, so they are in.
    const renameChoiceRequired = config.table === 'customers' || config.table === 'suppliers' || config.table === 'delivery_contacts'
    if (nameChanged && renameChoiceRequired) {
      if (renameScope !== 'carry' && renameScope !== 'record_only') {
        return c.json({ error: 'Choose whether to update linked live records or rename only this contact.', code: 'rename_choice_required' }, 409)
      }
      // P4-2: suppliers do not stop here on a collision -- checkContactDuplicateBlock's
      // resolvedExisting further down folds this record into the existing
      // same-name one automatically (mergeSupplierIntoExisting), the same
      // "one row per company, resolved silently" rule POST now uses. Customers
      // and delivery contacts keep asking, unchanged.
      if (config.table !== 'suppliers') {
        const collision = await db.prepare(`SELECT id, name FROM ${config.table} WHERE id != @id AND ${contactNameSql('name')} IN (@nameKey, @nameKeyNfd, @nameKeyAscii) LIMIT 1`).get<{ id: number; name: string }>({ id, ...contactNameKeys(name) })
        if (collision) {
          return c.json({
            error: `"${name}" already exists. Open Conflicts and explicitly choose which record to keep, or cancel this rename.`,
            code: 'merge_required',
            duplicate: collision,
          }, 409)
        }
      }
    }

    // Review Required tier (progress.md's "Permissions UI redesign" item):
    // Contacts' spec is narrower than Products' -- "edit limited to name
    // only", not "every edit goes to review". So this isn't a
    // maybeQueueForReview() call site like products.ts/inventory.ts's
    // gated writes: a Review Required user's edit applies directly, same
    // as Full, but only the name field is ever allowed to change. The
    // frontend's edit forms always send the full contact object, so
    // rejecting the request outright whenever any other field differs
    // would block the very name-only edit this tier is supposed to allow
    // -- instead, every non-name column is silently dropped from the
    // payload for a 'review'-tier user before it's applied, exactly like
    // pickColumns already drops any column not sent at all.
    const tier = getPermissionTier(user, 'contacts')
    // A POS or sale edit is the one place a Review-tier role may change more than
    // the name, and even a Full role there is held to the sales-safe columns.
    const allowedColumns = source ? SALES_CUSTOMER_COLUMNS : tier === 'review' ? ['name'] : config.columns
    const payload = pickColumns(body, allowedColumns)
    payload.name = name
    // The form was filled from a masked read when the editor lacks the full-phone grant: a hidden number comes back as the
    // stored number it hides, never as the mask.
    try {
      const storedPhones = storedPhonesOf(current, config.optionMode)
      if (Object.prototype.hasOwnProperty.call(payload, 'phone')) payload.phone = resolvePhoneInput(payload.phone, storedPhones, current?.phone)
      if (Object.prototype.hasOwnProperty.call(payload, 'address')) payload.address = resolveAddressInput(payload.address, current, config.optionMode)
    } catch (error) {
      if (isMaskedPhoneInputError(error)) return c.json({ error: error.message, code: error.code }, 400)
      throw error
    }
    // P7-c: same P8 display shape on edit as on create -- an update that
    // touches the phone must not undo the convention.
    if (Object.prototype.hasOwnProperty.call(payload, 'phone')) payload.phone = formatPhoneP8(payload.phone)
    if (Object.prototype.hasOwnProperty.call(payload, 'address')) payload.address = formatContactOptionPhones(payload.address, config.optionMode)
    // Keep the canonical phone key in sync on edit too (see create above).
    if (config.table === 'customers' && Object.prototype.hasOwnProperty.call(payload, 'phone')) {
      payload.phone_normalized = canonicalizePhone(payload.phone)
    }

    delete (body as Record<string, unknown>).__rename_cascade

    // Flagged as a UX gap in Part 155, fixed here (Part 157): a Review
    // Required edit used to return a plain 200 even though only `name`
    // actually saved, with nothing in the response telling the frontend
    // the rest of the submitted form was silently dropped. `wasPartial`
    // is true only when there was actually something to drop -- i.e. the
    // request body contained at least one of the OTHER real columns
    // (config.columns minus 'name'), not just when the tier happens to be
    // 'review' (a review-tier user submitting a genuine name-only change
    // isn't "partial", nothing of theirs was dropped).
    const droppedColumns = tier === 'review' || source
      ? config.columns.filter((col) => !allowedColumns.includes(col) && Object.prototype.hasOwnProperty.call(body, col))
      : []
    const wasPartial = droppedColumns.length > 0

    // Duplicate check runs against the record's RESULTING phone set --
    // a partial update (e.g. editing only the notes field) still needs
    // to check the phones already on `current`, not an empty set.
    const effectivePhone = Object.prototype.hasOwnProperty.call(payload, 'phone') ? payload.phone : current.phone
    const effectiveAddress = Object.prototype.hasOwnProperty.call(payload, 'address') ? payload.address : current.address
    const duplicateDecision = await checkContactDuplicateBlock(c.env, config, { id, name, phone: effectivePhone, address: effectiveAddress }, body.duplicateDecision)
    if (duplicateDecision.block) return c.json(duplicateDecision.block.body, duplicateDecision.block.status as 400 | 409)
    // P4-2: this edit's resulting name (or phone) now identifies a DIFFERENT
    // existing supplier -- most commonly a rename onto an existing name, the
    // case the collision check above deferred here for suppliers. Fold this
    // record into the existing one instead of saving the edit, silently and
    // without asking, same as the create path just above.
    if (duplicateDecision.resolvedExisting) {
      // Only names equal as typed fold without asking. One that matches only by the wider rule (a character the screen does
      // not show) is a rename to refuse like any other contact's, or an ordinary edit to save.
      const plainName = (value: unknown) => String(value ?? '').trim().toLowerCase()
      const plainTwin = duplicateDecision.matches.find((match) => match.severity !== 'phone_conflict' && plainName(match.name) === plainName(name))
      if (!plainTwin && nameChanged) {
        return c.json({
          error: `"${name}" already exists. Open Conflicts and explicitly choose which record to keep, or cancel this rename.`,
          code: 'merge_required',
          duplicate: { id: duplicateDecision.resolvedExisting.id, name: duplicateDecision.resolvedExisting.name },
        }, 409)
      }
      const keeper = plainTwin && await db.prepare(`SELECT * FROM ${config.table} WHERE id = @id`).get<Record<string, unknown>>({ id: plainTwin.id })
      if (keeper) {
        // The fold repoints this supplier's products and lots onto the kept one: a product supplier change.
        const foldDenied = await refuseSupplierContactProductChange(db, user, config, { names: [String(current.name || '')], supplierIds: [Number(id)] })
        if (foldDenied) return c.json(foldDenied.body, foldDenied.status)
        let folded: Awaited<ReturnType<typeof mergeSupplierIntoExisting>>
        try {
          folded = await mergeSupplierIntoExisting(c.env, config, user, keeper, current, payload)
        } catch (error) {
          const refusal = await contactChangedRefusal(db, config, [current, keeper])
          if (refusal) return c.json(refusal.body, refusal.status)
          throw error
        }
        const keptId = Number(keeper.id)
        const mergedId = Number(current.id)
        c.executionCtx.waitUntil(broadcast(c.env, config.channel, { action: 'merge', id: keptId, mergedId }).catch(() => {}))
        // There is no undo for a merge, so the answer names it for the page to say so.
        return c.json({
          ...folded.row,
          merged: { keptId, mergedId, operationId: folded.operationId, name: folded.row.name },
          ...(wasPartial ? { partial: true, partialFields: droppedColumns } : {}),
        })
      }
      // The matched row vanished between the check above and now (a race) --
      // nothing left to fold into; fall through and save the edit normally.
    }
    // A carrying rename relabels products.supplier; "rename only this contact" leaves the products alone.
    if (nameChanged && renameScope === 'carry') {
      const renameDenied = await refuseSupplierContactProductChange(db, user, config, { names: [String(current.name || '')] })
      if (renameDenied) return c.json(renameDenied.body, renameDenied.status)
    }
    const duplicateGuard = contactDuplicateWriteGuardStatement(config.table, { id, name, phones: duplicateDecision.phones }, duplicateDecision.decision, duplicateDecision.snapshots)

    // Customers only, same deferred-mint shape as the POST route above: a
    // number staff typed in wins (after a reuse check); a blank one on a
    // customer that has never had one is minted from the house LC-
    // sequence, deferred into the batch below so a concurrent writer
    // winning the UNIQUE index race is handed the next free number instead
    // of a raw 500.
    let mintMembership = false
    if (config.table === 'customers' && Object.prototype.hasOwnProperty.call(payload, 'membership_number')) {
      const raw = normalizeMembershipNumber(payload.membership_number)
      if (current.membership_number) {
        payload.membership_number = current.membership_number
      } else if (raw) {
        const existing = await db.prepare('SELECT id FROM customers WHERE lower(trim(membership_number)) = lower(trim(@raw)) AND id != @id LIMIT 1').get({ raw, id })
        if (existing) return c.json({ error: `Membership number "${raw}" is already in use` }, 400)
        payload.membership_number = raw
      } else {
        mintMembership = true
      }
    }

    // Stable ids are the authority for display snapshots. Build the contact
    // update and every live snapshot/free-text carry into ONE D1 batch. This
    // matters most for suppliers: the old implementation renamed product
    // text before duplicate/membership validation and committed each linked
    // table separately, so a later failure could leave the contact and its
    // products disagreeing. D1 batch is transactional and fails loudly.
    // Immutable audit/event rows are deliberately not rewritten here.
    const snapshotCarry = !nameChanged || renameScope === 'carry' || !renameChoiceRequired
    const phoneChanged = config.table === 'customers'
      && Object.prototype.hasOwnProperty.call(payload, 'phone')
      && String(current.phone || '') !== String(payload.phone || '')
    const addressChanged = config.table === 'customers'
      && Object.prototype.hasOwnProperty.call(payload, 'address')
      && String(current.address || '') !== String(payload.address || '')
    const statements: Array<{ sql: string; params: Record<string, unknown> }> = []
    if (config.table === 'customers') statements.push(anonymousCustomerGuardStatement(id))
    if (duplicateGuard) statements.push(duplicateGuard)
    if (expectedUpdatedAt) {
      statements.push({
        sql: `SELECT CASE WHEN EXISTS (SELECT 1 FROM ${config.table} WHERE id = @id AND updated_at IS @expectedUpdatedAt)
          THEN 1 ELSE json('CONTACT_STALE_WRITE_GUARD') END AS contact_stale_guard`,
        params: { id, expectedUpdatedAt },
      })
    }
    const columns = Object.keys(payload)
    let contactUpdate: { sql: string; params: Record<string, unknown> } | null = null
    if (columns.length) {
      contactUpdate = {
        sql: `UPDATE ${config.table}
          SET ${columns.map((col) => `${col} = @${col}`).join(', ')}, updated_at = CURRENT_TIMESTAMP
          WHERE id = @id`,
        params: { ...payload, id },
      }
      statements.push(contactUpdate)
    }

    // A till or sale edit is record-only for phone and address, like its rename: the
    // edit shows on the sale's records and in the audit log, and no other sale's
    // saved phone or address is rewritten.
    const carryContactSnapshot = !source && (phoneChanged || addressChanged)
    if ((nameChanged && snapshotCarry) || carryContactSnapshot) {
      if (config.table === 'customers') {
        const customerPhone = Object.prototype.hasOwnProperty.call(payload, 'phone') ? payload.phone : current.phone
        // N21: sales carry the DISPLAY address, not the Contact Options JSON
        // the customers.address column holds -- the customer row itself keeps
        // the full options set, which is what the Customers page edits.
        const customerAddress = contactDisplayAddress(Object.prototype.hasOwnProperty.call(payload, 'address') ? payload.address : current.address) || null
        const snapshotName = nameChanged && !snapshotCarry ? current.name : name
        statements.push(
          source
            ? { sql: `UPDATE sales SET customer_name = @name WHERE customer_id = @id`, params: { id, name: snapshotName } }
            : { sql: `UPDATE sales SET customer_name = @name, customer_phone = @phone, customer_address = @address WHERE customer_id = @id`, params: { id, name: snapshotName, phone: customerPhone ?? null, address: customerAddress ?? null } },
          { sql: `UPDATE returns SET customer_name = @name WHERE customer_id = @id`, params: { id, name: snapshotName } },
          { sql: `UPDATE customer_share_submissions SET customer_name = @name WHERE customer_id = @id`, params: { id, name: snapshotName } },
        )
        if (snapshotCarry && await hasTable(db, 'customer_receivables')) {
          statements.push({ sql: `UPDATE customer_receivables SET customer_name = @name WHERE customer_id = @id`, params: { id, name: snapshotName } })
        }
      } else if (config.table === 'suppliers' && nameChanged && snapshotCarry) {
        const fromName = String(current.name || '').trim()
        // Name-only legacy rows have no stable supplier id. Carry only an
        // exact normalized old value; never use LIKE/fuzzy matching.
        statements.push(
          { sql: `UPDATE products SET supplier = @name, updated_at = CURRENT_TIMESTAMP WHERE lower(trim(COALESCE(supplier, ''))) = @from`, params: { name, from: fromName.toLowerCase() } },
          { sql: `UPDATE product_batches SET supplier_name = @name, updated_at = CURRENT_TIMESTAMP WHERE lower(trim(COALESCE(supplier_name, ''))) = @from`, params: { name, from: fromName.toLowerCase() } },
          { sql: `UPDATE returns SET supplier_name = @name WHERE supplier_id = @id`, params: { id, name } },
          { sql: `UPDATE product_batches SET supplier_name = @name WHERE supplier_id = @id`, params: { id, name } },
        )
        if (await hasTable(db, 'supplier_invoices')) {
          statements.push(
            { sql: `UPDATE supplier_invoices SET supplier_name = @name WHERE supplier_id = @id`, params: { id, name } },
            { sql: `UPDATE supplier_invoices SET supplier_name = @name WHERE supplier_id IS NULL AND lower(trim(COALESCE(supplier_name, ''))) = @from`, params: { name, from: fromName.toLowerCase() } },
          )
        }
      } else if (config.table === 'delivery_contacts' && nameChanged) {
        statements.push({ sql: `UPDATE sales SET delivery_contact_name = @name WHERE delivery_contact_id = @id`, params: { id, name } })
      }
    }
    // `payload` is exactly the set of columns this edit wrote (pickColumns already
    // dropped everything the request did not send, and the review tier's name-only
    // narrowing), and `current` is the row as it was read before the batch -- so
    // diffing the two is the real changed-field set. Derived/lookup columns are
    // excluded: they restate a field already in the diff.
    const contactDiffKeys = Object.keys(payload).filter((column) => !CONTACT_DERIVED_COLUMNS.has(column))
    const updateAuditDetails = {
      name,
      ...contactSourceAuditDetails(source),
      ...(duplicateDecision.decision ? {
        duplicate_decision: 'create_separate',
        duplicate_candidate_ids: duplicateDecision.decision.candidateIds,
        duplicate_candidate_fingerprint: duplicateDecision.decision.fingerprint,
      } : {}),
    }
    // A till or sale edit is recorded in the same batch as the change, so it cannot
    // land without its audit row. A source edit never mints a membership number
    // (membership_number is not a sales column), so the diff is known before the batch.
    const updateAuditInBatch = source
      ? buildAuditStatement(user?.id ?? null, actorSnapshot(user), 'update', config.entity, id, updateAuditDetails, changedFields(current, payload, { keys: contactDiffKeys }))
      : null
    let recordedOnSale = false
    if (source?.kind === 'sale' && source.saleId) {
      const saleRecord = buildCustomerDetailsSaleEvent({
        saleId: source.saleId,
        customerId: Number(id),
        customerName: name,
        actorId: user?.id ?? null,
        actorUsername: actorSnapshot(user),
        before: current,
        after: payload,
      })
      if (saleRecord) {
        statements.push(saleRecord)
        recordedOnSale = true
      }
    }
    if (updateAuditInBatch) statements.push(updateAuditInBatch)
    // The contact UPDATE built above carries `payload` as its params, so a
    // deferred mint (mintMembership) has to refresh them before the batch
    // runs: withMintedMembershipNumber re-mints and calls back on a lost
    // UNIQUE race, and the retry must write the NEW number, not the one it
    // just lost. Same one retry story as the POST route above.
    try {
      if (mintMembership) {
        await withMintedMembershipNumber(db, async (membershipNumber) => {
          payload.membership_number = membershipNumber
          if (contactUpdate) contactUpdate.params = { ...payload, id }
          if (statements.length) await db.batch(statements)
        })
      } else if (statements.length) {
        await db.batch(statements)
      }
    } catch (error) {
      if (config.table === 'customers' && (await anonymousCustomerIds(db, [id])).has(Number(id))) return anonymousCustomerMutationResponse(c)
      const duplicateBlock = await duplicateBlockAfterGuardFailure(c.env, config, { id, name, phones: duplicateDecision.phones }, duplicateDecision.decision, error)
      if (duplicateBlock) return c.json(duplicateBlock.body, duplicateBlock.status as 400 | 409)
      if (expectedUpdatedAt) {
        const fresh = await db.prepare(`SELECT * FROM ${config.table} WHERE id = @id`).get<Record<string, unknown>>({ id })
        try {
          assertUpdatedAtMatch(config.entity, fresh, expectedUpdatedAt)
        } catch (conflictError) {
          const result = conflictResult(conflictError)
          if (result) return c.json(result.body, result.status)
        }
      }
      throw error
    }
    if (config.table === 'suppliers' && nameChanged && snapshotCarry) {
      await audit(c.env, user?.id ?? null, actorSnapshot(user), 'rename', 'supplier_cascade', id, {
        from: String(current.name || '').trim(),
        to: name,
        scope: 'linked_live_records',
        historical_snapshots_preserved: true,
      })
    }
    // Read AFTER the batch so a deferred membership mint records the number
    // actually written.
    if (!updateAuditInBatch) {
      await audit(c.env, user?.id ?? null, actorSnapshot(user), 'update', config.entity, id, updateAuditDetails, changedFields(current, payload, { keys: contactDiffKeys }))
    }
    const updateVersions: string[] = [config.table]
    if (recordedOnSale) updateVersions.push('sales')
    if (nameChanged && snapshotCarry) {
      if (config.table === 'customers') {
        updateVersions.push('sales', 'returns')
      } else if (config.table === 'suppliers') {
        updateVersions.push('products', 'returns')
      } else if (config.table === 'delivery_contacts') {
        updateVersions.push('sales')
      }
    }
    await bumpVersions(c.env, [...new Set(updateVersions)])
    c.executionCtx.waitUntil(broadcast(c.env, config.channel, { action: 'update', id }))
    // A driver's new name is carried onto its sales (the courier rows the Expenses list shows), which no longer reload on a sales push.
    if (config.table === 'delivery_contacts' && nameChanged && snapshotCarry) c.executionCtx.waitUntil(broadcast(c.env, 'fees', { action: 'update' }))
    const item = await db.prepare(`SELECT * FROM ${config.table} WHERE id = @id`).get({ id })
    // `partial`/`partialFields` are additive -- every existing caller reads
    // specific known fields off this response (id, name, etc.) or just
    // checks `success === false`, so a new key here doesn't change any
    // existing behavior. Only present at all when something was actually
    // dropped, so `result?.partial` stays falsy/undefined for every normal
    // Full Access save and every genuine name-only Review Required save.
    if (wasPartial) {
      return c.json({ ...item, partial: true, partialFields: droppedColumns })
    }
    return c.json(item)
  })

  app.delete(`${config.path}/:id`, async (c) => {
    const user = c.get('user')
    const id = c.req.param('id')

    // Contacts' spec explicitly lists what Review Required CAN do (view +
    // add directly, name-only edit) and doesn't include delete anywhere --
    // same "don't silently turn Review Required into Full Access the
    // moment the router-wide gate loosens" discipline Part 154 used for
    // Returns' PATCH /:id. Blocked outright rather than queued: there's no
    // "no import, no export" style middle ground stated for delete, so
    // treating it as queueable would be inventing a spec line, not
    // following one.
    if (getPermissionTier(user, 'contacts') === 'review') {
      return c.json({ error: `Deleting a ${config.entity} requires Full Access to Contacts -- Review support for this action is not built.` }, 403)
    }
    // Per-action override (Part 546): 'contacts:delete' switched off.
    if (getActionTier(user, 'contacts', 'delete') === 'none') {
      return c.json({ error: 'You do not have permission to perform this action' }, 403)
    }

    const db = getDb(c.env)
    const current = await db.prepare(`SELECT * FROM ${config.table} WHERE id = @id`).get<Record<string, unknown>>({ id })
    if (!current) return c.json({ error: `${config.entity} not found` }, 404)
    if (config.table === 'customers' && isAnonymousCustomer(current)) return anonymousCustomerMutationResponse(c)

    let body: Record<string, unknown> = Object.fromEntries(new URL(c.req.url).searchParams)
    try {
      body = (await c.req.json<Record<string, unknown>>().catch(() => body)) as Record<string, unknown>
    } catch (_) {
      // no JSON body -- query params already captured above
    }
    try {
      assertUpdatedAtMatch(config.entity, current, getExpectedUpdatedAt(body))
    } catch (error) {
      const result = conflictResult(error)
      if (result) return c.json(result.body, result.status)
      throw error
    }

    // A delivery person still named by a sale or delivery fee is never hard-deleted: the rows would point at a missing id.
    if (config.table === 'delivery_contacts') {
      const outcome = await deleteDeliveryContactUnlessUsed(db, Number(id), current.name)
      if (!outcome.deleted) return c.json(outcome.body, 409)
    }

    try {
      // delivery_contacts were deleted above, behind the sales/fees guard. A customer or supplier with history is never
      // deleted: the guard sits in the delete's own batch, so nothing can be added between the check and the delete.
      if (config.table === 'customers') {
        await db.batch([
          anonymousCustomerGuardStatement(id),
          buildContactHistoryGuard('customers', [Number(id)]),
          { sql: 'DELETE FROM customers WHERE id = @customerId', params: { customerId: id } },
        ])
      } else if (config.table === 'suppliers') {
        await db.batch([
          buildContactHistoryGuard('suppliers', [Number(id)]),
          { sql: `DELETE FROM ${config.table} WHERE id = @id`, params: { id } },
        ])
      }
    } catch (error) {
      if (config.table === 'customers' && (await anonymousCustomerIds(db, [id])).has(Number(id))) return anonymousCustomerMutationResponse(c)
      if ((config.table === 'customers' || config.table === 'suppliers') && isContactHasHistoryError(error)) return c.json(contactHasHistoryBody(config.table, current.name), 409)
      throw error
    }
    await audit(c.env, user?.id ?? null, actorSnapshot(user), 'delete', config.entity, id, { name: current.name }, { before: current, after: null })
    await bumpVersion(c.env, config.table)
    c.executionCtx.waitUntil(broadcast(c.env, config.channel, { action: 'delete', id }))
    return c.json({})
  })

  // POST /api/{customers|suppliers|delivery-contacts}/bulk-delete-jobs --
  // the 10k+-safe path, mirroring products.ts's identical route (see
  // lib/bulkDeleteEngine.ts's header). Same permission rule as single
  // delete above: 'none' rejected outright, 'review' rejected too rather
  // than half-supported (queuing one review action per id would defeat
  // the point of batching; Contacts' spec already has no Review Required
  // story for delete at all, see the single-delete route's own comment
  // above). Small selections still go through the per-id path, unchanged.
  app.post(`${config.path}/bulk-delete-jobs`, async (c) => {
    const user = c.get('user')
    const tier = getPermissionTier(user, 'contacts')
    if (tier === 'none') return c.json({ error: 'You do not have permission to perform this action' }, 403)
    if (tier === 'review') {
      return c.json({ error: `Bulk delete requires Full Access to Contacts -- Review support for this action is not built.` }, 403)
    }
    // Per-action override (Part 546): 'contacts:bulk_delete' switched off.
    if (getActionTier(user, 'contacts', 'bulk_delete') === 'none') {
      return c.json({ error: 'You do not have permission to perform this action' }, 403)
    }
    if (getActionTier(user, 'contacts', 'bulk') === 'none') {
      return c.json({ error: 'You do not have permission to perform this action' }, 403)
    }
    // The job deletes exactly what DELETE /:id deletes, so 'contacts:delete' switched off stops it too. This route
    // used to read bulk_delete and bulk alone, so a role with Delete off and Bulk delete on got a 202 and the job
    // deleted what the single route refuses (PERM-UI review E1 sweep, 4 Nov 2026). The role editor's bulk_delete
    // row `requires` contacts:delete.
    if (getActionTier(user, 'contacts', 'delete') === 'none') {
      return c.json({ error: 'You do not have permission to perform this action' }, 403)
    }

    const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
    const reason = body.reason != null ? String(body.reason).trim() || null : null
    if (!reason) return c.json({ error: `A reason is required to delete ${config.entity}s` }, 400)

    const rawIds = Array.isArray(body.ids) ? body.ids : []
    // Same generous, untuned 50,000 ceiling as products.ts's identical route.
    if (!rawIds.length) return c.json({ error: `No ${config.entity}s selected` }, 400)
    if (rawIds.length > 50000) return c.json({ error: `Select 50,000 or fewer ${config.entity}s per bulk delete` }, 400)
    if (config.table === 'customers' && (await anonymousCustomerIds(getDb(c.env), rawIds as number[])).size > 0) {
      return anonymousCustomerMutationResponse(c)
    }

    try {
      const { jobId, totalCount } = await createBulkDeleteJob(c.env, contactBulkDeleteEntityType(config), rawIds as number[], reason, { id: user?.id ?? null, name: actorSnapshot(user) })
      return c.json({ success: true, jobId, totalCount }, 202)
    } catch (error) {
      if (isImportMaintenanceFenceError(error)) return c.json({ code: error.code, error: error.message }, 503)
      return c.json({ error: error instanceof Error ? error.message : 'Failed to start bulk delete' }, 400)
    }
  })

  // GET /api/{customers|suppliers|delivery-contacts}/bulk-delete-jobs/:id --
  // polled by the frontend while a job is in flight. Cheap: one row read,
  // no join, so polling every second or two is fine.
  app.get(`${config.path}/bulk-delete-jobs/:id`, async (c) => {
    const user = c.get('user')
    if (getPermissionTier(user, 'contacts') === 'none') return c.json({ error: 'You do not have permission to perform this action' }, 403)
    await reapStalledBulkDeleteJobs(c.env)
    const job = await getBulkDeleteJob(c.env, c.req.param('id'))
    if (!job || job.entity_type !== contactBulkDeleteEntityType(config)) return c.json({ error: 'Bulk delete job not found' }, 404)
    return c.json({
      success: true,
      job: {
        id: job.id,
        status: job.status,
        totalCount: job.total_count,
        processedCount: job.processed_count,
        failedCount: job.failed_count,
        lastError: job.last_error ?? null,
      },
    })
  })

  // POST /api/{customers|suppliers|delivery-contacts}/bulk-delete-jobs/:id/cancel
  // -- sets cancel_requested; the queue consumer checks it once per chunk,
  // so this takes effect within one chunk's worth of rows, not instantly.
  // Whatever's already committed at that point stays deleted -- same
  // "partial progress is kept, not rolled back" behavior as import job
  // cancellation and products.ts's identical route.
  app.post(`${config.path}/bulk-delete-jobs/:id/cancel`, async (c) => {
    const user = c.get('user')
    // Cancelling is part of running the job, so it asks for what starting one asks for: the umbrella, Bulk delete and Delete.
    if (getActionTier(user, 'contacts', 'bulk') !== 'full'
      || getActionTier(user, 'contacts', 'bulk_delete') !== 'full'
      || getActionTier(user, 'contacts', 'delete') !== 'full') {
      return c.json({ error: 'You do not have permission to perform this action' }, 403)
    }
    const entityType = contactBulkDeleteEntityType(config)
    const job = await getBulkDeleteJob(c.env, c.req.param('id'))
    if (!job || job.entity_type !== entityType) return c.json({ error: 'Bulk delete job not found' }, 404)
    try {
      await (await getImportFencedDb(c.env)).prepare(`UPDATE bulk_delete_jobs SET cancel_requested = 1, updated_at = CURRENT_TIMESTAMP WHERE id = @id AND entity_type = @entityType AND status IN ('pending', 'processing')`).run({ id: c.req.param('id'), entityType })
    } catch (error) {
      if (isImportMaintenanceFenceError(error)) return c.json({ code: error.code, error: error.message }, 503)
      throw error
    }
    return c.json({ success: true })
  })

  // NOTE: contact CSV bulk-import does NOT go through a direct
  // `${config.path}/bulk-import` REST route. The real UI flow
  // (ContactImportModal.tsx / contactImportWorker.ts) submits an async
  // import job (jobType: 'customers' | 'suppliers' | 'delivery_contacts')
  // through the job system in importEngine.ts, which now uses
  // lib/contactOptions.ts to build the multi-option `address` JSON. A
  // `${config.path}/bulk-import` stub used to live here returning a 501 --
  // removed because nothing in the frontend calls it (confirmed: no
  // reference to bulkImportContact/bulkImportCustomers/bulkImportSuppliers/
  // bulkImportDeliveryContacts outside api/contactsTransport.ts and
  // api/methods.ts -- those wrapper exports are themselves unreachable dead
  // code, left in place since removing them is a separate frontend cleanup).
}

registerContactRoutes(CUSTOMERS)
registerContactRoutes(SUPPLIERS)
registerContactRoutes(DELIVERY_CONTACTS)

// D5 (Part 384): what a supplier actually supplied -- every batch
// attributed to them (0062 supplier-on-batch), with per-lot received
// totals (0067), unit cost (0065), what remains, and the paid/credit
// state. Sits under /suppliers/* so requireSupplierAccess already gates
// it -- purchase costs are exactly the data the suppliers grant protects.
// Matches by supplier_id, plus name-only batches (supplier typed free-text
// before the id existed, or the import's resolver found no contact row).
// Set a missing supplier on received dates of any number of products in one place (owner's list G19). Stock-in invoices and supplier
// totals are read from the received dates, so this mends all three. Only an active date that counts for no supplier is touched: an id no
// supplier row has, or no id and a name that is not another supplier's (the reports count such a date for that supplier). If any of the ids
// is not in that state nothing is written; the same save again after a lost answer is a success. Same rights, same Undo snapshot and
// same cache and live-update effects as the one-product backfill in routes/products.ts, whose applier replays it.
const ATTRIBUTE_LOTS_MAX = 200
const SUPPLIER_ALREADY_SET = { error: 'Some received dates already have a supplier. Reload the list.', code: 'supplier_already_set' } as const
const RECEIVED_DATE_GONE = { error: 'Some received dates are no longer in use. Nothing was saved.', code: 'received_date_gone' } as const
// Several suppliers of one name count as the first of them, as in STOCK_IN_REPORT_SOURCE. The names are read once, not once per date.
const COUNTS_FOR_NO_OTHER_SQL = `CASE WHEN b.supplier_id IS NOT NULL THEN NOT EXISTS (SELECT 1 FROM suppliers s WHERE s.id = b.supplier_id)
  ELSE lower(trim(COALESCE(b.supplier_name, ''))) NOT IN (SELECT lower(trim(s.name)) FROM suppliers s WHERE trim(COALESCE(s.name, '')) <> ''
    GROUP BY 1 HAVING MIN(s.id) <> @supplierId) END`
const positiveWhole = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0

app.post('/suppliers/attribute-lots', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'products', 'edit') !== 'full') return c.json({ error: 'You do not have permission to perform this action' }, 403)
  if (!canViewSupplier(user)) return c.json(SUPPLIER_VIEW_REFUSAL, 403)
  if (getActionTier(user, 'products', 'supplier') === 'none') return c.json(PRODUCT_SUPPLIER_REFUSAL, 403)
  const body = await c.req.json<{ supplier_id?: unknown; batch_ids?: unknown } | null>().catch(() => null)
  const supplierId = body?.supplier_id
  const sent = body?.batch_ids
  if (!positiveWhole(supplierId) || !Array.isArray(sent) || !sent.length || sent.length > ATTRIBUTE_LOTS_MAX || !sent.every(positiveWhole)) {
    return c.json({ error: `Choose a supplier and 1 to ${ATTRIBUTE_LOTS_MAX} received dates.` }, 400)
  }
  const batchIds = [...new Set(sent)]
  const db = getDb(c.env)
  const supplier = await db.prepare('SELECT id, name FROM suppliers WHERE id = @id').get<{ id: number; name: string }>({ id: supplierId })
  if (!supplier) return c.json({ error: 'Supplier not found' }, 404)
  const targets = await db.prepare(`
    SELECT b.id, b.variant_product_id, b.supplier_id, b.supplier_name, b.is_active, ${COUNTS_FOR_NO_OTHER_SQL} AS free FROM product_batches b
    WHERE b.id IN (SELECT value FROM json_each(@ids))
  `).all<{ id: number; variant_product_id: number; supplier_id: number | null; supplier_name: string | null; is_active: number; free: number }>({ ids: JSON.stringify(batchIds), supplierId })
  if (targets.length !== batchIds.length || targets.some((row) => Number(row.is_active) !== 1)) return c.json(RECEIVED_DATE_GONE, 409)
  if (targets.every((row) => Number(row.supplier_id) === supplierId)) return c.json({ success: true, updated: 0, already: true, action_history_id: null, supplier_name: supplier.name })
  if (targets.some((row) => !row.free)) return c.json(SUPPLIER_ALREADY_SET, 409)

  const lots = targets.map((row) => ({ id: Number(row.id), prevSupplierId: row.supplier_id == null ? null : Number(row.supplier_id), prevSupplierName: row.supplier_name ?? null }))
  const productIds = [...new Set(targets.map((row) => Number(row.variant_product_id)))]
  const oneProduct = productIds.length === 1 ? productIds[0] : null
  // The applier restores by received date and only writes productId into its audit row, so it is null when there are several.
  const reversal = JSON.stringify({ productId: oneProduct, productIds, supplierId, supplierName: supplier.name, lots })
  const noun = lots.length === 1 ? 'lot' : 'lots'
  const actorName = actorSnapshot(user)
  let results: Array<{ meta?: { last_row_id?: number }; lastInsertRowid?: number }>
  try {
    results = await db.batch([
      // Aborts the whole batch when a date changed, or the supplier went, between the read above and this write.
      {
        sql: `SELECT CASE WHEN (SELECT COUNT(*) FROM json_each(@lots) l JOIN product_batches b ON b.id = json_extract(l.value, '$.id')
            WHERE b.is_active = 1 AND b.supplier_id IS json_extract(l.value, '$.prevSupplierId')
              AND b.supplier_name IS json_extract(l.value, '$.prevSupplierName') AND ${COUNTS_FOR_NO_OTHER_SQL}) = json_array_length(@lots)
          AND EXISTS (SELECT 1 FROM suppliers WHERE id = @supplierId)
          THEN 1 ELSE json_extract('[1]', '$[supplier_attribute_lot_changed]') END AS supplier_attribute_guard`,
        params: { lots: JSON.stringify(lots), supplierId },
      },
      {
        sql: `UPDATE product_batches SET supplier_id = @supplierId, supplier_name = @name, updated_at = CURRENT_TIMESTAMP
          WHERE id IN (SELECT value FROM json_each(@ids))`,
        params: { supplierId, name: supplier.name, ids: JSON.stringify(batchIds) },
      },
      {
        sql: `INSERT INTO undo_snapshots (kind, status, payload_json, created_by_id, created_by_name)
          VALUES ('supplier.backfill', 'applied', @payload, @byId, @byName)`,
        params: { payload: reversal, byId: user.id, byName: actorName },
      },
      // Scope 'global' is the history bar of the Suppliers page, where this is done; entity 'product' keeps the products gate.
      {
        sql: `INSERT INTO action_history (scope, entity, entity_id, label, undo_label, redo_label, reversible, status, undo_payload, redo_payload, created_by_id, created_by_name)
          VALUES ('global', 'product', @entityId, @label, @undoLabel, @redoLabel, 1, 'undoable',
            json_object('applier', 'supplier.backfill', 'snapshot_id', last_insert_rowid()), json_object('applier', 'supplier.backfill', 'snapshot_id', last_insert_rowid()), @byId, @byName)`,
        params: {
          entityId: oneProduct == null ? null : String(oneProduct), label: `Attributed ${lots.length} ${noun} to "${supplier.name}"`,
          undoLabel: `Undo supplier attribution of ${lots.length} ${noun}`, redoLabel: `Redo supplier attribution of ${lots.length} ${noun}`,
          byId: user.id, byName: actorName,
        },
      },
      buildAuditStatement(user.id, user.username || null, 'supplier_backfill', oneProduct == null ? 'supplier' : 'product', String(oneProduct ?? supplierId),
        { supplierId, lots: lots.length, productIds, batchIds }),
    ]) as typeof results
  } catch (error) {
    if (/JSON path error|supplier_attribute_lot_changed/i.test(String((error as Error)?.message ?? error))) return c.json(SUPPLIER_ALREADY_SET, 409)
    throw error
  }
  const actionHistoryId = Number(results[3]?.meta?.last_row_id ?? results[3]?.lastInsertRowid ?? 0) || null
  await bumpVersion(c.env, 'products')
  c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'update' }))
  c.executionCtx.waitUntil(broadcast(c.env, 'inventory', { action: 'update' }))
  return c.json({ success: true, updated: lots.length, action_history_id: actionHistoryId, supplier_name: supplier.name })
})

app.get('/suppliers/:id/purchases', async (c) => {
  const db = getDb(c.env)
  const id = Number(c.req.param('id'))
  if (!Number.isFinite(id) || id <= 0) return c.json({ error: 'Invalid supplier id' }, 400)
  const supplier = await db.prepare('SELECT id, name FROM suppliers WHERE id = ?').get<{ id: number; name: string | null }>([id])
  if (!supplier) return c.json({ error: 'Supplier not found' }, 404)

  const query = c.req.query()
  const page = clampInt(query.page, 1, 1, 100000)
  const pageSize = clampInt(query.page_size ?? query.pageSize, 50, 1, 200)
  const offset = (page - 1) * pageSize
  const params: Record<string, unknown> = { id, name: String(supplier.name || '').trim().toLowerCase() }
  // A lot whose tracked receipts were all reverted or undone (received
  // quantity 0 and no money; lib/productBatches.ts planUnreceiveBatchStock)
  // keeps its supplier so the revert can itself be reverted, but is not a
  // purchase -- the same rule the stock-in invoice report and the credit
  // reminder apply. Untracked pre-0067 lots (NULL) stay.
  const supplierWhere = `(
    (pb.supplier_id = @id
      OR (pb.supplier_id IS NULL AND pb.supplier_name IS NOT NULL AND lower(trim(pb.supplier_name)) = @name))
    AND (pb.received_quantity IS NULL OR pb.received_quantity > 0 OR COALESCE(pb.received_cost_usd, 0) > 0)
  )`

  // P3-10: the Start->End range the purchases float sends. `received_at` holds
  // the operator's recorded receive DATE, not a UTC timestamp, so it is bounded
  // by plain day-string comparison exactly the way the stock-in invoice report
  // does it (stockInGroupCtes below) -- localDateAtOrAfter() would shift a
  // bare date by the business timezone and drop the edge day. A bound also
  // requires a recorded date, so a filtered window never silently counts lots
  // that have no receive date at all; with no range set the endpoint still
  // reports the supplier's complete history, exactly as before.
  const from = String(query.from || '').slice(0, 10)
  const to = String(query.to || '').slice(0, 10)
  const receivedDay = "substr(COALESCE(pb.received_at, ''), 1, 10)"
  const rangeConditions: string[] = []
  if (from) { rangeConditions.push(`${receivedDay} <> '' AND ${receivedDay} >= @from`); params.from = from }
  if (to) { rangeConditions.push(`${receivedDay} <> '' AND ${receivedDay} <= @to`); params.to = to }
  // The totals below stay independent of the visible PAGE, but they do honour
  // this range, so the headline numbers always describe the filtered rows.
  const purchasesWhere = [supplierWhere, ...rangeConditions].join(' AND ')

  // Totals are calculated across the COMPLETE supplier history, independently
  // of the visible page. The old endpoint capped the row array at 1,000 and
  // derived every headline number from that array, so both the table and its
  // totals silently became wrong for long-running suppliers.
  const totalsRow = await db.prepare(`
    SELECT COUNT(*) AS batches,
           COUNT(DISTINCT pb.variant_product_id) AS products,
           COALESCE(SUM(CASE WHEN pb.received_quantity IS NOT NULL THEN pb.received_quantity ELSE 0 END), 0) AS units_received,
           COALESCE(SUM(CASE WHEN pb.received_cost_usd IS NOT NULL THEN pb.received_cost_usd ELSE 0 END), 0) AS cost_usd,
           COALESCE(SUM(CASE WHEN pb.payment_status = 'credit' AND pb.received_cost_usd IS NOT NULL THEN pb.received_cost_usd ELSE 0 END), 0) AS credit_open_usd,
           SUM(CASE WHEN pb.payment_status = 'credit' THEN 1 ELSE 0 END) AS credit_batches,
           SUM(CASE WHEN pb.received_cost_usd IS NULL THEN 1 ELSE 0 END) AS batches_without_cost
    FROM product_batches pb
    WHERE ${purchasesWhere}
  `).get<{
    batches: number; products: number; units_received: number; cost_usd: number
    credit_open_usd: number; credit_batches: number; batches_without_cost: number
  }>(params)

  const batches = await db.prepare(`
    SELECT pb.id, pb.batch_number, pb.lot_code, pb.received_at, pb.received_quantity,
           pb.unit_cost_usd, pb.received_cost_usd, pb.payment_status, pb.credit_due_date, pb.is_active,
           p.id AS product_id, p.name AS product_name,
           ${lotRemainingSql('pb', '(SELECT SUM(bbs.quantity) FROM branch_batch_stock bbs WHERE bbs.batch_id = pb.id)')} AS remaining_quantity
    FROM product_batches pb
    JOIN products p ON p.id = pb.variant_product_id
    WHERE ${purchasesWhere}
    ORDER BY +pb.received_at DESC, pb.id DESC
    LIMIT @limit OFFSET @offset
  `).all<{
    id: number; batch_number: number | null; lot_code: string | null; received_at: string | null
    received_quantity: number | null; unit_cost_usd: number | null; received_cost_usd: number | null; payment_status: string | null
    credit_due_date: string | null; is_active: number | null
    product_id: number; product_name: string | null; remaining_quantity: number | null
  }>({ ...params, limit: pageSize, offset })

  const round2 = (value: unknown): number => Math.round((Number(value) || 0) * 100) / 100
  const totalBatches = Number(totalsRow?.batches) || 0
  return c.json({
    supplier,
    totals: {
      batches: totalBatches,
      products: Number(totalsRow?.products) || 0,
      units_received: Number(totalsRow?.units_received) || 0,
      cost_usd: round2(totalsRow?.cost_usd),
      credit_open_usd: round2(totalsRow?.credit_open_usd),
      credit_batches: Number(totalsRow?.credit_batches) || 0,
      batches_without_cost: Number(totalsRow?.batches_without_cost) || 0,
    },
    batches: batches || [],
    page,
    page_size: pageSize,
    total_batches: totalBatches,
    total_pages: Math.max(1, Math.ceil(totalBatches / pageSize)),
  })
})

// D1b: the Stock-In Invoice report -- purchases grouped supplier → invoice
// (received date) → product lines, modeled on the old system's report. An
// "invoice" here is one supplier's receipts on one calendar day: the old
// system's invoice NUMBER was never stored in this schema (batches carry
// supplier/date/cost, not an invoice column), so the date is the honest
// grouping and nothing is fabricated. Data source is product_batches
// directly (supplier 0062, cost/payment 0065, received totals 0067,
// receiving branch 0070) -- inventory_movements can't serve this report
// because movements never link to a batch row. Sits under /suppliers/* so
// requireSupplierAccess gates it: per-lot costs and supplier spend are
// exactly what the contacts_suppliers grant protects (R2), same as the
// per-supplier purchases drill above.
//
// The derived table below is shared by both report endpoints: one row per
// batch with its resolved supplier identity. supplier_id wins; a name-only
// attribution (free text, or the import matched no contact row) resolves
// to the lowest-id supplier with that normalized name so id-attributed and
// name-only lots of the SAME supplier land in the SAME group -- the same
// merge rule GET /suppliers/:id/purchases applies from the other
// direction. No supplier at all groups under 'none' ("no supplier
// recorded" -- which honestly includes non-purchase receipts like return
// restocks and count corrections; the data cannot tell them apart and the
// report says what it holds rather than hiding rows).
// Product imports create one empty placeholder lot per catalog product so
// later stock can attach to it. Those `import:*` rows are not receipts and
// must not become a giant "No supplier recorded" invoice merely because
// the catalog was imported that day. Keep genuine no-supplier receipts;
// exclude only the unmistakable all-null catalog placeholder shape.
// Likewise a lot whose tracked receipts were all reverted or undone
// (received_quantity 0 and no money; lib/productBatches.ts
// planUnreceiveBatchStock, lib/stockSession.ts's undo target): it keeps its
// supplier so the revert can itself be reverted, but nothing was bought, so
// there is no invoice line -- under the supplier or under "no supplier".
// Untracked pre-0067 lots (NULL) stay. The reverts themselves stay visible
// in the stock ledger.
const STOCK_IN_REPORT_SOURCE = `
  SELECT pb.id, pb.variant_product_id, pb.batch_number, pb.lot_code, pb.received_at,
         pb.received_quantity, pb.unit_cost_usd, pb.received_cost_usd, pb.payment_status, pb.credit_due_date,
         pb.received_branch_id, pb.received_branch_name,
         CASE
           WHEN s.id IS NOT NULL THEN 'id:' || s.id
           WHEN trim(COALESCE(pb.supplier_name, '')) <> '' THEN 'name:' || lower(trim(pb.supplier_name))
           ELSE 'none'
         END AS supplier_key,
         COALESCE(s.name, pb.supplier_name) AS supplier_display,
         COALESCE(substr(pb.received_at, 1, 10), '') AS received_day
  FROM product_batches pb
  LEFT JOIN suppliers s ON s.id = COALESCE(pb.supplier_id,
    (SELECT MIN(s2.id) FROM suppliers s2
     WHERE trim(COALESCE(pb.supplier_name, '')) <> '' AND lower(trim(s2.name)) = lower(trim(pb.supplier_name))))
  WHERE NOT (
    pb.batch_key LIKE 'import:%'
    AND pb.received_quantity IS NULL
    AND pb.supplier_id IS NULL
    AND trim(COALESCE(pb.supplier_name, '')) = ''
    AND pb.unit_cost_usd IS NULL
    AND pb.received_branch_id IS NULL
  )
  AND (pb.received_quantity IS NULL OR pb.received_quantity > 0 OR COALESCE(pb.received_cost_usd, 0) > 0)
`

// The invoice-group read aggregates the window's lots ONCE (by day, raw supplier columns and branch) and resolves the supplier
// per group, not per lot: page, count and totals then read a few hundred groups instead of rebuilding STOCK_IN_REPORT_SOURCE
// for every statement. The lot filter, the day test and the key and display rules below repeat STOCK_IN_REPORT_SOURCE exactly.
const STOCK_IN_LOT_FILTER = `
  NOT (
    pb.batch_key LIKE 'import:%'
    AND pb.received_quantity IS NULL
    AND pb.supplier_id IS NULL
    AND trim(COALESCE(pb.supplier_name, '')) = ''
    AND pb.unit_cost_usd IS NULL
    AND pb.received_branch_id IS NULL
  )
  AND (pb.received_quantity IS NULL OR pb.received_quantity > 0 OR COALESCE(pb.received_cost_usd, 0) > 0)`

const STOCK_IN_SUPPLIER_OPTIONS_SQL = `
  WITH RECURSIVE ids(x) AS (
    SELECT MIN(supplier_id) FROM product_batches
    UNION ALL
    SELECT (SELECT MIN(supplier_id) FROM product_batches WHERE supplier_id > ids.x) FROM ids WHERE x IS NOT NULL
  ),
  nm AS MATERIALIZED (
    SELECT lower(trim(name)) AS name_key, MIN(id) AS supplier_id FROM suppliers WHERE trim(name) <> '' GROUP BY 1
  ),
  names AS MATERIALIZED (
    SELECT lower(trim(pb.supplier_name)) AS name_key, MAX(pb.supplier_name) AS raw_name
    FROM product_batches pb INDEXED BY idx_product_batches_supplier_name_key
    WHERE pb.supplier_id IS NULL AND pb.supplier_name IS NOT NULL AND trim(pb.supplier_name) <> '' AND ${STOCK_IN_LOT_FILTER}
    GROUP BY 1
  ),
  pairs AS (
    SELECT 'id:' || s.id AS key, s.name AS name FROM suppliers s
    WHERE EXISTS (SELECT 1 FROM product_batches pb INDEXED BY idx_product_batches_supplier_received WHERE pb.supplier_id = s.id AND ${STOCK_IN_LOT_FILTER})
    UNION ALL
    SELECT 'id:' || s.id, s.name FROM names JOIN nm ON nm.name_key = names.name_key JOIN suppliers s ON s.id = nm.supplier_id
    UNION ALL
    SELECT 'name:' || names.name_key, names.raw_name FROM names WHERE NOT EXISTS (SELECT 1 FROM nm WHERE nm.name_key = names.name_key)
    UNION ALL
    SELECT 'name:' || lower(trim(pb.supplier_name)), MAX(pb.supplier_name)
    FROM ids JOIN product_batches pb INDEXED BY idx_product_batches_supplier_received ON pb.supplier_id = ids.x
    WHERE ids.x NOT IN (SELECT id FROM suppliers) AND trim(COALESCE(pb.supplier_name, '')) <> '' AND ${STOCK_IN_LOT_FILTER}
    GROUP BY 1
  )
  SELECT key, MAX(name) AS name FROM pairs GROUP BY key ORDER BY name COLLATE NOCASE ASC, key ASC
`

function stockInGroupCtes(query: Record<string, string | undefined>, opts: { withoutBranchOnly?: boolean } = {}): { ctes: string; where: string; params: Record<string, unknown>; branchFiltered: boolean } {
  const lotConditions = [STOCK_IN_LOT_FILTER]
  const params: Record<string, unknown> = {}
  let branchFiltered = false
  if (opts.withoutBranchOnly) lotConditions.push('pb.received_branch_id IS NULL')
  else {
    const branch = stockInBranchSql('pb.received_branch_id', query.branch_id, params)
    if (branch) { lotConditions.push(branch); branchFiltered = true }
  }
  const from = String(query.from || '').slice(0, 10)
  const to = String(query.to || '').slice(0, 10)
  // Raw bounds on received_at let the index narrow the window. A start day is exact on the raw value; the end day keeps the derived day test as its recheck, and a lot with no day ('') stays out of any dated window.
  if (from) { lotConditions.push("pb.received_at >= @from"); params.from = from }
  if (to) { lotConditions.push("pb.received_at <> '' AND pb.received_at <= @to || char(1114111) AND substr(pb.received_at, 1, 10) <= @to"); params.to = to }
  const conditions: string[] = []
  const supplierKeys = filterNames(query.supplier)
  if (supplierKeys.length) conditions.push(anyOfSql('k.supplier_key', 'supplierKey', supplierKeys, params))
  const ctes = `
    g AS MATERIALIZED (
      SELECT pb.received_at AS received_at, pb.supplier_id AS supplier_id, pb.supplier_name AS supplier_name,
             pb.received_branch_id AS received_branch_id, pb.received_branch_name AS received_branch_name,
             COUNT(*) AS line_count,
             SUM(CASE WHEN pb.received_quantity IS NOT NULL THEN pb.received_quantity ELSE 0 END) AS units_received,
             SUM(CASE WHEN pb.received_quantity IS NULL THEN 1 ELSE 0 END) AS lines_without_qty,
             SUM(COALESCE(pb.received_cost_usd, 0)) AS cost_usd,
             SUM(CASE WHEN pb.received_cost_usd IS NULL THEN 1 ELSE 0 END) AS lines_without_cost,
             SUM(CASE WHEN pb.payment_status = 'credit' THEN 1 ELSE 0 END) AS credit_lines
      FROM product_batches pb INDEXED BY idx_product_batches_invoice_groups
      WHERE ${lotConditions.join(' AND ')}
      GROUP BY pb.received_at, pb.supplier_id, pb.supplier_name, pb.received_branch_id, pb.received_branch_name
    ),
    nm AS MATERIALIZED (
      SELECT lower(trim(name)) AS name_key, MIN(id) AS supplier_id FROM suppliers WHERE trim(name) <> '' GROUP BY 1
    ),
    k AS MATERIALIZED (
      SELECT g.*, COALESCE(substr(g.received_at, 1, 10), '') AS received_day,
             CASE
               WHEN s.id IS NOT NULL THEN 'id:' || s.id
               WHEN trim(COALESCE(g.supplier_name, '')) <> '' THEN 'name:' || lower(trim(g.supplier_name))
               ELSE 'none'
             END AS supplier_key,
             COALESCE(s.name, g.supplier_name) AS supplier_display
      FROM g
      LEFT JOIN nm ON nm.name_key = lower(trim(g.supplier_name))
      LEFT JOIN suppliers s ON s.id = COALESCE(g.supplier_id, nm.supplier_id)
    )`
  return { ctes, where: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '', params, branchFiltered }
}

app.get('/suppliers/reports/stock-in-invoices', async (c) => {
  const db = getDb(c.env)
  const query = c.req.query()
  const page = clampInt(query.page, 1, 1, 100000)
  // Match the shared 20/50/100 pager. The former 25-row ceiling meant the
  // client could request 50, calculate two pages, but receive only 25 rows
  // while the API still reported the same filtered total.
  const pageSize = clampInt(query.page_size, 20, 1, 100)
  let groups: ReturnType<typeof stockInGroupCtes>
  try {
    groups = stockInGroupCtes(query)
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    return c.json({ error: error.message }, 400)
  }
  const { ctes, where, params, branchFiltered } = groups

  type GroupRow = {
    kind: string; supplier_key: string; supplier_name: string | null; received_day: string
    line_count: number; units_received: number; lines_without_qty: number
    cost_usd: number; lines_without_cost: number; credit_lines: number
    branch_ids: string | null; branch_labels: string | null
  }
  // One statement, one pass over the window's lots: the page ('p'), the group count ('c') and the totals ('t') read the same group set.
  const reportRows = await db.prepare(`
    WITH ${ctes}
    SELECT * FROM (
      SELECT 'p' AS kind, k.supplier_key AS supplier_key, MAX(k.supplier_display) AS supplier_name, k.received_day AS received_day,
             SUM(k.line_count) AS line_count, SUM(k.units_received) AS units_received, SUM(k.lines_without_qty) AS lines_without_qty,
             SUM(k.cost_usd) AS cost_usd, SUM(k.lines_without_cost) AS lines_without_cost, SUM(k.credit_lines) AS credit_lines,
             GROUP_CONCAT(DISTINCT k.received_branch_id) AS branch_ids,
             -- [[id, name]] as the lots recorded it: a lot received at Shop keeps saying Shop
             -- after that branch is retired (its live directory name is only the fallback).
             json_group_array(DISTINCT CASE WHEN k.received_branch_id IS NOT NULL THEN json_array(k.received_branch_id,
               ${branchHistoryNameSql('k.received_branch_name', '(SELECT name FROM branches WHERE id = k.received_branch_id)')}) END) AS branch_labels
      FROM k ${where}
      GROUP BY k.supplier_key, k.received_day
      ORDER BY k.received_day DESC, supplier_name COLLATE NOCASE ASC, k.supplier_key ASC
      LIMIT @limit OFFSET @offset
    )
    UNION ALL
    SELECT 'c', NULL, NULL, NULL, COUNT(*), NULL, NULL, NULL, NULL, NULL, NULL, NULL
    FROM (SELECT 1 FROM k ${where} GROUP BY k.supplier_key, k.received_day)
    UNION ALL
    SELECT 't', NULL, NULL, NULL, COALESCE(SUM(k.line_count), 0), SUM(k.units_received), NULL, SUM(k.cost_usd), SUM(k.lines_without_cost), SUM(k.credit_lines), NULL, NULL
    FROM k ${where}
    ORDER BY kind ASC, received_day DESC, supplier_name COLLATE NOCASE ASC, supplier_key ASC
  `).all<GroupRow>({ ...params, limit: pageSize, offset: (page - 1) * pageSize })
  const invoices = reportRows.filter((row) => row.kind === 'p')
  const countRow = { total: reportRows.find((row) => row.kind === 'c')?.line_count }
  const totalsRow = reportRows.find((row) => row.kind === 't')

  // When a branch filter is on, say how many invoice groups it CANNOT see
  // because their lots never had a branch recorded (pre-0070 rows, and
  // catalog-import batches) -- hidden-and-counted, never silently dropped.
  let invoicesWithoutBranch = 0
  if (branchFiltered) {
    const { ctes: baseCtes, where: baseWhere, params: baseParams } = stockInGroupCtes(query, { withoutBranchOnly: true })
    const row = await db.prepare(`
      WITH ${baseCtes}
      SELECT COUNT(*) AS total FROM (SELECT 1 FROM k ${baseWhere} GROUP BY k.supplier_key, k.received_day)
    `).get<{ total: number }>(baseParams)
    invoicesWithoutBranch = Number(row?.total) || 0
  }

  const [branches, supplierOptions] = await Promise.all([
    // Retired branches stay in the filter, flagged is_active = 0: old lots name them, and a filter that dropped
    // them could not reach those invoices (the branches table is a handful of rows, no scan).
    db.prepare('SELECT id, name, is_active FROM branches ORDER BY is_active DESC, id ASC').all<{ id: number; name: string | null; is_active: number | null }>(),
    // Every supplier key any lot resolves to, all history: driven from suppliers (one seek into the supplier index each), the
    // name-only lots through their partial index, and the supplier ids lots name that no supplier row has (a loose index scan).
    db.prepare(STOCK_IN_SUPPLIER_OPTIONS_SQL).all<{ key: string; name: string | null }>(),
  ])

  const round2 = (value: unknown): number => Math.round((Number(value) || 0) * 100) / 100
  return c.json({
    invoices: invoices.map(({ branch_labels, kind: _kind, ...row }) => ({ ...row, cost_usd: round2(row.cost_usd), branch_labels: parseBranchLabels(branch_labels) })),
    totals: {
      invoices: Number(countRow?.total) || 0,
      lines: Number(totalsRow?.line_count) || 0,
      units_received: Number(totalsRow?.units_received) || 0,
      cost_usd: round2(totalsRow?.cost_usd),
      lines_without_cost: Number(totalsRow?.lines_without_cost) || 0,
      credit_lines: Number(totalsRow?.credit_lines) || 0,
      invoices_without_branch: invoicesWithoutBranch,
    },
    page,
    page_size: pageSize,
    total_invoices: Number(countRow?.total) || 0,
    meta: { branches, suppliers: supplierOptions },
  })
})

// One invoice group's product lines, paged -- the groups endpoint stays
// bounded no matter how big a group is (the catalog import's synthetic
// same-day batches can put thousands of lines under one date).
app.get('/suppliers/reports/stock-in-invoice-lines', async (c) => {
  const db = getDb(c.env)
  const query = c.req.query()
  const supplierKey = String(query.supplier_key || '').trim()
  if (!supplierKey) return c.json({ error: 'supplier_key is required' }, 400)
  // The no-date group travels as 'none' (an empty query value would be
  // dropped in transit); it means received_day = '' in the source table.
  const rawDay = String(query.day || '').trim()
  if (!rawDay) return c.json({ error: 'day is required' }, 400)
  const day = rawDay === 'none' ? '' : rawDay.slice(0, 10)
  const page = clampInt(query.page, 1, 1, 100000)
  const pageSize = clampInt(query.page_size, 100, 1, 200)

  const conditions = ['t.supplier_key = @supplierKey', 't.received_day = @day']
  const params: Record<string, unknown> = { supplierKey, day }
  try {
    const branch = stockInBranchSql('t.received_branch_id', query.branch_id, params)
    if (branch) conditions.push(branch)
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    return c.json({ error: error.message }, 400)
  }
  const where = `WHERE ${conditions.join(' AND ')}`

  type LineRow = {
    id: number; batch_number: number | null; lot_code: string | null; received_at: string | null
    received_quantity: number | null; unit_cost_usd: number | null; received_cost_usd: number | null; payment_status: string | null
    credit_due_date: string | null; received_branch_id: number | null; received_branch_name: string | null
    product_id: number; product_name: string | null; barcode: string | null; unit: string | null; remaining_quantity: number; is_active: number
  }
  const [lines, countRow] = await Promise.all([
    db.prepare(`
      SELECT t.id, t.batch_number, t.lot_code, t.received_at, t.received_quantity,
             t.unit_cost_usd, t.received_cost_usd, t.payment_status, t.credit_due_date, t.received_branch_id,
             ${branchHistoryNameSql('t.received_branch_name', 'b.name')} AS received_branch_name,
             p.id AS product_id, p.name AS product_name, p.barcode, p.unit,
             COALESCE((SELECT SUM(bbs.quantity) FROM branch_batch_stock bbs WHERE bbs.batch_id = t.id), 0) AS remaining_quantity,
             (SELECT own.is_active FROM product_batches own WHERE own.id = t.id) AS is_active
      FROM (${STOCK_IN_REPORT_SOURCE}) t
      JOIN products p ON p.id = t.variant_product_id
      LEFT JOIN branches b ON b.id = t.received_branch_id
      ${where}
      ORDER BY p.name COLLATE NOCASE ASC, t.id ASC
      LIMIT @limit OFFSET @offset
    `).all<LineRow>({ ...params, limit: pageSize, offset: (page - 1) * pageSize }),
    db.prepare(`SELECT COUNT(*) AS total FROM (${STOCK_IN_REPORT_SOURCE}) t ${where}`).get<{ total: number }>(params),
  ])

  return c.json({
    lines: lines.map((line) => ({
      ...line,
      // 0080: the money this lot actually recorded, not quantity x a single
      // unit cost -- a lot can hold same-day receipts bought at different
      // prices, and the old form valued all of them at the first one.
      line_total_usd: line.received_cost_usd != null
        ? Math.round(line.received_cost_usd * 100) / 100
        : null,
    })),
    page,
    page_size: pageSize,
    total_lines: Number(countRow?.total) || 0,
  })
})

// The legacy supplier AP ledger (migration 0088): the old system's
// account-payable reports, stored verbatim as finance history -- AP rows
// never create stock receipts or fees. Read-only. Sits under /suppliers/*
// so requireSupplierAccess (contacts_suppliers) gates it like every other
// supplier-money surface. Dates are stored UTC; filters compare the
// organization's Bangkok calendar day (+7h), matching how they display.
app.get('/suppliers/reports/ap-invoices', async (c) => {
  const db = getDb(c.env)
  const query = c.req.query()
  const page = clampInt(query.page, 1, 1, 100000)
  const pageSize = clampInt(query.page_size, 25, 1, 100)

  const conditions: string[] = []
  const params: Record<string, unknown> = {}
  try {
    const branches = filterWords(query.branch)
    if (branches.length === 1 && Object.hasOwn(AP_BRANCH_CONDITIONS, branches[0])) {
      conditions.push('si.source_branch = @branch')
      params.branch = branches[0]
    } else {
      const branch = closedChoiceSql(branches, AP_BRANCH_CONDITIONS)
      if (branch) conditions.push(branch)
    }
    const suppliers = filterNames(query.supplier)
    if (suppliers.length === 1) {
      conditions.push('lower(trim(si.supplier_name)) = lower(trim(@supplier))')
      params.supplier = suppliers[0]
    } else if (suppliers.length) {
      conditions.push('lower(trim(si.supplier_name)) IN (SELECT lower(trim(value)) FROM json_each(@supplier))')
      params.supplier = JSON.stringify(suppliers)
    }
    const status = closedChoiceSql(filterWords(query.status), AP_STATUS_CONDITIONS)
    if (status) conditions.push(status)
    const range = invoiceReadWindow('si.invoice_date', query)
    if (range.sql) conditions.push(range.sql)
    Object.assign(params, range.params)
  } catch (error) {
    return c.json({ error: (error as Error).message }, 400)
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''

  type ApRow = {
    id: number; source_branch: string; legacy_id: number; supplier_id: number | null
    supplier_name: string; invoice_no: string | null; invoice_date: string; due_date: string | null
    term_days: number; taxable_amount_usd: number; vat_amount_usd: number
    total_amount_usd: number; amount_paid_usd: number; outstanding_balance_usd: number; status: string
  }
  type ApTotals = {
    invoices: number; total_usd: number; paid_usd: number
    outstanding_usd: number; outstanding_count: number
  }
  const [invoices, totals, suppliers] = await Promise.all([
    db.prepare(`
      SELECT si.id, si.source_branch, si.legacy_id, si.supplier_id, si.supplier_name,
             si.invoice_no, si.invoice_date, si.due_date, si.term_days,
             si.taxable_amount_usd, si.vat_amount_usd, si.total_amount_usd,
             si.amount_paid_usd, si.outstanding_balance_usd, si.status
      FROM supplier_invoices si
      ${where}
      ORDER BY si.invoice_date DESC, si.id DESC
      LIMIT @limit OFFSET @offset
    `).all<ApRow>({ ...params, limit: pageSize, offset: (page - 1) * pageSize }),
    db.prepare(`
      SELECT COUNT(*) AS invoices,
             COALESCE(SUM(si.total_amount_usd), 0) AS total_usd,
             COALESCE(SUM(si.amount_paid_usd), 0) AS paid_usd,
             COALESCE(SUM(si.outstanding_balance_usd), 0) AS outstanding_usd,
             SUM(CASE WHEN si.outstanding_balance_usd > 0 THEN 1 ELSE 0 END) AS outstanding_count
      FROM supplier_invoices si ${where}
    `).get<ApTotals>(params),
    db.prepare(`
      SELECT lower(trim(supplier_name)) AS key, MAX(trim(supplier_name)) AS name, COUNT(*) AS invoice_count
      FROM supplier_invoices
      GROUP BY lower(trim(supplier_name))
      ORDER BY name COLLATE NOCASE ASC
    `).all<{ key: string; name: string; invoice_count: number }>(),
  ])

  const round2 = (value: unknown): number => Math.round((Number(value) || 0) * 100) / 100
  return c.json({
    invoices: invoices.map((row) => ({
      ...row,
      taxable_amount_usd: round2(row.taxable_amount_usd),
      vat_amount_usd: round2(row.vat_amount_usd),
      total_amount_usd: round2(row.total_amount_usd),
      amount_paid_usd: round2(row.amount_paid_usd),
      outstanding_balance_usd: round2(row.outstanding_balance_usd),
    })),
    totals: {
      invoices: Number(totals?.invoices) || 0,
      total_usd: round2(totals?.total_usd),
      paid_usd: round2(totals?.paid_usd),
      outstanding_usd: round2(totals?.outstanding_usd),
      outstanding_count: Number(totals?.outstanding_count) || 0,
    },
    page,
    page_size: pageSize,
    total_invoices: Number(totals?.invoices) || 0,
    meta: { suppliers },
  })
})

// Customer accounts-receivable ledger (migration 0094): the customer-side
// mirror of the supplier AP report above. Read-only; AR rows never rewrite a
// sale's payment or move stock. Sits under /customers/* so the general
// contacts gate covers it, matching the other customer report endpoints.
// Resilient to the ledger not being applied yet -- returns an empty payload
// rather than erroring, so the section renders "no receivables" until then.
app.get('/customers/reports/ar-invoices', async (c) => {
  if (getActionTier(c.get('user'), 'contacts', 'financial_history') !== 'full') {
    return c.json({ error: 'You do not have permission to view customer financial history' }, 403)
  }
  const db = getDb(c.env)
  const query = c.req.query()
  const page = clampInt(query.page, 1, 1, 100000)
  const pageSize = clampInt(query.page_size, 25, 1, 100)
  const round2 = (value: unknown): number => Math.round((Number(value) || 0) * 100) / 100

  if (!await hasTable(db, 'customer_receivables')) {
    return c.json({
      invoices: [], totals: { invoices: 0, total_usd: 0, paid_usd: 0, outstanding_usd: 0, outstanding_count: 0 },
      page, page_size: pageSize, total_invoices: 0, meta: { customers: [] }, ledger_ready: false,
    })
  }

  const conditions: string[] = []
  const params: Record<string, unknown> = {}
  try {
    const names = filterNames(query.customer)
    if (names.length === 1) {
      conditions.push('lower(trim(cr.customer_name)) = lower(trim(@customer))')
      params.customer = names[0]
    } else if (names.length) {
      conditions.push('lower(trim(cr.customer_name)) IN (SELECT lower(trim(value)) FROM json_each(@customer))')
      params.customer = JSON.stringify(names)
    }
    const status = closedChoiceSql(filterWords(query.status), AR_STATUS_CONDITIONS)
    if (status) conditions.push(status)
    const range = invoiceReadWindow('cr.invoice_date', query)
    if (range.sql) conditions.push(range.sql)
    Object.assign(params, range.params)
  } catch (error) {
    return c.json({ error: (error as Error).message }, 400)
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''

  type ArRow = {
    id: number; legacy_id: number; customer_id: number | null; customer_code: string | null
    customer_name: string; invoice_no: string | null; invoice_date: string
    taxable_amount_usd: number; vat_amount_usd: number; total_amount_usd: number
    amount_paid_usd: number; outstanding_balance_usd: number; status: string
    matched_sale_id: number | null; matched_receipt_number: string | null
  }
  type ArTotals = {
    invoices: number; total_usd: number; paid_usd: number
    outstanding_usd: number; outstanding_count: number
  }
  // P11-11 (Sep 18 2026): a bare `invoice_no` here (e.g. '006416') never
  // matches `sales.legacy_receipt_number`, which carries the retired
  // 'NNNNNN@YYYY-MM-DD' form (migration 0107) -- so an AR row and the sale it
  // belongs to looked like two different universes. `arSaleBaseExpr` strips
  // the '@date' suffix (or passes the value through unchanged for a sale
  // already rewritten to the bare business form). Among same-base-number
  // candidates, require EITHER the same local calendar day (invoice_date is
  // stored UTC like created_at, so both sides go through the same +7h
  // conversion) OR the same total to the cent as a fallback, since the bare
  // number alone repeats across years. A handful of rows (measured: 22)
  // never resolve on day+total and stay honestly unlinked rather than being
  // force-matched.
  //
  // The lookup is done in two steps instead of one correlated subquery per
  // customer_receivables row: SQLite/D1 can SEEK migration 0182's expression
  // index (idx_sales_legacy_receipt_base) when the right-hand side is a
  // LITERAL, but not when it is a correlated column from another table in
  // the same query (verified with EXPLAIN QUERY PLAN: the literal form
  // SEEKs, the correlated form falls back to a full SCAN of `sales` per
  // outer row). So step 1 fetches this page's customer_receivables rows,
  // step 2 looks up sales for just this page's distinct invoice numbers as a
  // literal IN-list (still a SEEK per value), and the day/total tiebreak
  // runs in JS over that small candidate set -- at most `pageSize` rows on
  // each side, never the full 13,304-row table.
  const arSaleBaseExpr = (col: string): string =>
    `CASE WHEN instr(${col}, '@') > 0 THEN substr(${col}, 1, instr(${col}, '@') - 1) ELSE ${col} END`
  const [pageInvoices, totals, customers] = await Promise.all([
    db.prepare(`
      SELECT cr.id, cr.legacy_id, cr.customer_id, cr.customer_code, cr.customer_name,
             cr.invoice_no, cr.invoice_date, cr.taxable_amount_usd, cr.vat_amount_usd,
             cr.total_amount_usd, cr.amount_paid_usd, cr.outstanding_balance_usd, cr.status
      FROM customer_receivables cr
      ${where}
      ORDER BY cr.invoice_date DESC, cr.id DESC
      LIMIT @limit OFFSET @offset
    `).all<Omit<ArRow, 'matched_sale_id' | 'matched_receipt_number'>>({ ...params, limit: pageSize, offset: (page - 1) * pageSize }),
    db.prepare(`
      SELECT COUNT(*) AS invoices,
             COALESCE(SUM(cr.total_amount_usd), 0) AS total_usd,
             COALESCE(SUM(cr.amount_paid_usd), 0) AS paid_usd,
             COALESCE(SUM(cr.outstanding_balance_usd), 0) AS outstanding_usd,
             SUM(CASE WHEN cr.outstanding_balance_usd > 0 THEN 1 ELSE 0 END) AS outstanding_count
      FROM customer_receivables cr ${where}
    `).get<ArTotals>(params),
    db.prepare(`
      SELECT lower(trim(customer_name)) AS key, MAX(trim(customer_name)) AS name, COUNT(*) AS invoice_count
      FROM customer_receivables
      GROUP BY lower(trim(customer_name))
      ORDER BY name COLLATE NOCASE ASC
    `).all<{ key: string; name: string; invoice_count: number }>(),
  ])

  const invoiceNos = [...new Set(pageInvoices.filter((row) => row.invoice_no).map((row) => row.invoice_no as string))]
  type SaleCandidate = { id: number; receipt_number: string; created_at: string; total_usd: number; base: string }
  const saleCandidatesByBase = new Map<string, SaleCandidate[]>()
  if (invoiceNos.length) {
    const placeholders = invoiceNos.map(() => '?').join(', ')
    const candidates = await db.prepare(`
      SELECT s.id, s.receipt_number, s.created_at, s.total_usd, (${arSaleBaseExpr('s.legacy_receipt_number')}) AS base
      FROM sales s
      WHERE (${arSaleBaseExpr('s.legacy_receipt_number')}) IN (${placeholders})
    `).all<SaleCandidate>(invoiceNos)
    for (const row of candidates) {
      const list = saleCandidatesByBase.get(row.base)
      if (list) list.push(row)
      else saleCandidatesByBase.set(row.base, [row])
    }
  }
  const matchSale = (cr: { invoice_no: string | null; invoice_date: string; total_amount_usd: number }): SaleCandidate | null => {
    if (!cr.invoice_no) return null
    const candidates = saleCandidatesByBase.get(cr.invoice_no)
    if (!candidates || !candidates.length) return null
    const crDay = localDateOf(cr.invoice_date)
    const crTotal = Math.round((Number(cr.total_amount_usd) || 0) * 100)
    let best: SaleCandidate | null = null
    let bestDayMatch = false
    for (const cand of candidates) {
      const dayMatch = localDateOf(cand.created_at) === crDay
      const totalMatch = Math.round((Number(cand.total_usd) || 0) * 100) === crTotal
      if (!dayMatch && !totalMatch) continue
      if (!best || (dayMatch && !bestDayMatch) || (dayMatch === bestDayMatch && cand.id < best.id)) {
        best = cand
        bestDayMatch = dayMatch
      }
    }
    return best
  }
  const invoices: ArRow[] = pageInvoices.map((row) => {
    const match = matchSale(row)
    return { ...row, matched_sale_id: match?.id ?? null, matched_receipt_number: match?.receipt_number ?? null }
  })

  return c.json({
    invoices: invoices.map((row) => ({
      ...row,
      taxable_amount_usd: round2(row.taxable_amount_usd),
      vat_amount_usd: round2(row.vat_amount_usd),
      total_amount_usd: round2(row.total_amount_usd),
      amount_paid_usd: round2(row.amount_paid_usd),
      outstanding_balance_usd: round2(row.outstanding_balance_usd),
    })),
    totals: {
      invoices: Number(totals?.invoices) || 0,
      total_usd: round2(totals?.total_usd),
      paid_usd: round2(totals?.paid_usd),
      outstanding_usd: round2(totals?.outstanding_usd),
      outstanding_count: Number(totals?.outstanding_count) || 0,
    },
    page,
    page_size: pageSize,
    total_invoices: Number(totals?.invoices) || 0,
    meta: { customers },
    ledger_ready: true,
  })
})

// ---- Sale-link conflicts (the Conflicts tab's fourth section) ----------
// Two data-quality issues the migration audit surfaced, computed live so
// new occurrences keep appearing: (1) sales linked to a customer whose
// phone differs from the phone printed on the sale (the old system's
// name-links could attach the wrong person), and (2) sales carrying a
// customer name/phone that matches no contact record at all. Rows are
// grouped, and a group stays hidden once dismissed (reusing the 0034
// dismissal ledger with its own cluster types, so a dismissal survives
// devices exactly like duplicate dismissals do).
//
// Phone comparison is zero-stripped digits ('12000123' == '012000123') --
// the same rule the legacy importer now applies (Part 551).
const PHONE_KEY_SQL = (column: string): string =>
  `ltrim(replace(replace(replace(replace(trim(COALESCE(${column},'')),' ',''),'-',''),'(',''),')',''),'0')`

app.get('/customers/link-conflicts', async (c) => {
  // N5: spend per customer/phone is the same data contacts:financial_history
  // exists to hide from cashiers (see /customers/reports/ar-invoices). A user
  // without it still gets the list -- they may hold resolve_conflicts and need
  // to see which links to fix -- but total_usd, sale_count (purchase frequency)
  // and first_at / last_at (buying recency) are omitted from every row, and the
  // order no longer ranks by either: it is by customer / name instead.
  // Refusing the whole list would leave link conflicts unresolvable
  // for exactly the staff the Conflicts tab is for.
  const canSeeSpend = getActionTier(c.get('user'), 'contacts', 'financial_history') === 'full'
  const db = getDb(c.env)
  const salePhone = PHONE_KEY_SQL('s.customer_phone')
  const custPhone = PHONE_KEY_SQL('c.phone')
  const anyCustPhone = PHONE_KEY_SQL('c2.phone')
  // "Show kept" -- bring back groups previously kept-as-is (dismissed) too,
  // flagged `dismissed:1`, so a wrongly-kept sale-link conflict can be
  // reopened and resolved. Default stays open-conflicts-only.
  const includeDismissed = ['1', 'true', 'yes'].includes(String(c.req.query('includeDismissed') || '').toLowerCase())
  // Each conflict class is paged independently. The old LIMIT 200 made old
  // sale-link conflicts unreachable and could make the review queue look
  // clean while rows still existed. Counts are computed independently below.
  const pageSize = clampInt(c.req.query('pageSize'), 50, 1, 100)
  const mismatchPage = clampInt(c.req.query('mismatchPage'), 1, 1, 1_000_000)
  const missingPage = clampInt(c.req.query('missingPage'), 1, 1, 1_000_000)
  const mismatchOffset = (mismatchPage - 1) * pageSize
  const missingOffset = (missingPage - 1) * pageSize

  type MismatchRow = {
    customer_id: number; customer_name: string | null; customer_phone: string | null
    sale_phone: string; phone_key: string; sale_name: string | null
    sale_count: number; first_at: string; last_at: string; total_usd: number
    phone_owner_count: number; suggested_id: number | null; suggested_name: string | null; suggested_phone: string | null
    dismissed: number
  }
  const mismatches = await db.prepare(`
    SELECT g.*,
      (SELECT COUNT(*) FROM customers c2 WHERE ${anyCustPhone} = g.phone_key) AS phone_owner_count,
      (SELECT c2.id FROM customers c2 WHERE ${anyCustPhone} = g.phone_key LIMIT 1) AS suggested_id,
      (SELECT c2.name FROM customers c2 WHERE ${anyCustPhone} = g.phone_key LIMIT 1) AS suggested_name,
      (SELECT c2.phone FROM customers c2 WHERE ${anyCustPhone} = g.phone_key LIMIT 1) AS suggested_phone,
      EXISTS (
        SELECT 1 FROM contact_duplicate_dismissals d
        WHERE d.contact_table = 'customers' AND d.cluster_type = 'link_mismatch'
          AND d.cluster_value = g.customer_id || '|' || g.phone_key
      ) AS dismissed
    FROM (
      SELECT s.customer_id, c.name AS customer_name, c.phone AS customer_phone,
             MAX(trim(s.customer_phone)) AS sale_phone, ${salePhone} AS phone_key,
             MAX(trim(COALESCE(s.customer_name,''))) AS sale_name,
             COUNT(*) AS sale_count, MIN(s.created_at) AS first_at, MAX(s.created_at) AS last_at,
             ROUND(COALESCE(SUM(CASE WHEN ${recognizedExpr('s.')} THEN ${netSaleExpr('s.')} ELSE 0 END),0),2) AS total_usd
      FROM sales s JOIN customers c ON c.id = s.customer_id
      WHERE ${salePhone} <> '' AND ${salePhone} <> ${custPhone}
      GROUP BY s.customer_id, ${salePhone}
    ) g
    ${includeDismissed ? '' : `WHERE NOT EXISTS (
      SELECT 1 FROM contact_duplicate_dismissals d
      WHERE d.contact_table = 'customers' AND d.cluster_type = 'link_mismatch'
        AND d.cluster_value = g.customer_id || '|' || g.phone_key
    )`}
    ORDER BY ${canSeeSpend ? 'g.last_at DESC' : 'g.customer_id ASC, g.phone_key ASC'}
    LIMIT @limit OFFSET @offset
  `).all<MismatchRow>({ limit: pageSize, offset: mismatchOffset })

  type MissingRow = {
    name: string; phone: string; phone_key: string
    sale_count: number; first_at: string; last_at: string; total_usd: number
    phone_owner_count: number; suggested_id: number | null; suggested_name: string | null; suggested_phone: string | null
    dismissed: number
  }
  const missing = await db.prepare(`
    SELECT g.*,
      (SELECT COUNT(*) FROM customers c2 WHERE g.phone_key <> '' AND ${anyCustPhone} = g.phone_key) AS phone_owner_count,
      (SELECT c2.id FROM customers c2 WHERE g.phone_key <> '' AND ${anyCustPhone} = g.phone_key LIMIT 1) AS suggested_id,
      (SELECT c2.name FROM customers c2 WHERE g.phone_key <> '' AND ${anyCustPhone} = g.phone_key LIMIT 1) AS suggested_name,
      (SELECT c2.phone FROM customers c2 WHERE g.phone_key <> '' AND ${anyCustPhone} = g.phone_key LIMIT 1) AS suggested_phone,
      EXISTS (
        SELECT 1 FROM contact_duplicate_dismissals d
        WHERE d.contact_table = 'customers' AND d.cluster_type = 'link_missing'
          AND d.cluster_value = lower(g.name) || '|' || g.phone_key
      ) AS dismissed
    FROM (
      SELECT MAX(trim(COALESCE(s.customer_name,''))) AS name,
             MAX(trim(COALESCE(s.customer_phone,''))) AS phone,
             ${salePhone} AS phone_key,
             COUNT(*) AS sale_count, MIN(s.created_at) AS first_at, MAX(s.created_at) AS last_at,
             ROUND(COALESCE(SUM(CASE WHEN ${recognizedExpr('s.')} THEN ${netSaleExpr('s.')} ELSE 0 END),0),2) AS total_usd
      FROM sales s
      WHERE s.customer_id IS NULL
        AND (trim(COALESCE(s.customer_name,'')) <> '' OR trim(COALESCE(s.customer_phone,'')) <> '')
      GROUP BY lower(trim(COALESCE(s.customer_name,''))), ${salePhone}
    ) g
    ${includeDismissed ? '' : `WHERE NOT EXISTS (
      SELECT 1 FROM contact_duplicate_dismissals d
      WHERE d.contact_table = 'customers' AND d.cluster_type = 'link_missing'
        AND d.cluster_value = lower(g.name) || '|' || g.phone_key
    )`}
    ORDER BY ${canSeeSpend ? 'g.sale_count DESC, g.last_at DESC' : 'lower(g.name) ASC, g.phone_key ASC'}
    LIMIT @limit OFFSET @offset
  `).all<MissingRow>({ limit: pageSize, offset: missingOffset })

  const [mismatchCountRow, missingCountRow] = await Promise.all([
    db.prepare(`
      SELECT COUNT(*) AS total FROM (
        SELECT s.customer_id, ${salePhone} AS phone_key
        FROM sales s JOIN customers c ON c.id = s.customer_id
        WHERE ${salePhone} <> '' AND ${salePhone} <> ${custPhone}
        GROUP BY s.customer_id, ${salePhone}
      ) g
      ${includeDismissed ? '' : `WHERE NOT EXISTS (
        SELECT 1 FROM contact_duplicate_dismissals d
        WHERE d.contact_table = 'customers' AND d.cluster_type = 'link_mismatch'
          AND d.cluster_value = g.customer_id || '|' || g.phone_key
      )`}
    `).get<{ total: number }>(),
    db.prepare(`
      SELECT COUNT(*) AS total FROM (
        SELECT lower(trim(COALESCE(s.customer_name,''))) AS name_key, ${salePhone} AS phone_key
        FROM sales s
        WHERE s.customer_id IS NULL
          AND (trim(COALESCE(s.customer_name,'')) <> '' OR trim(COALESCE(s.customer_phone,'')) <> '')
        GROUP BY lower(trim(COALESCE(s.customer_name,''))), ${salePhone}
      ) g
      ${includeDismissed ? '' : `WHERE NOT EXISTS (
        SELECT 1 FROM contact_duplicate_dismissals d
        WHERE d.contact_table = 'customers' AND d.cluster_type = 'link_missing'
          AND d.cluster_value = g.name_key || '|' || g.phone_key
      )`}
    `).get<{ total: number }>(),
  ])
  const withoutSpend = <T extends { sale_count?: number; total_usd?: number; first_at?: string; last_at?: string }>(row: T): Omit<T, 'sale_count' | 'total_usd' | 'first_at' | 'last_at'> => {
    const { sale_count: _saleCount, total_usd: _totalUsd, first_at: _firstAt, last_at: _lastAt, ...rest } = row
    return rest
  }
  const mismatchTotal = Number(mismatchCountRow?.total) || 0
  const missingTotal = Number(missingCountRow?.total) || 0
  return c.json({
    mismatches: canSeeSpend ? mismatches : mismatches.map(withoutSpend),
    missing: canSeeSpend ? missing : missing.map(withoutSpend),
    pagination: {
      pageSize,
      mismatches: { page: mismatchPage, total: mismatchTotal, totalPages: Math.max(1, Math.ceil(mismatchTotal / pageSize)) },
      missing: { page: missingPage, total: missingTotal, totalPages: Math.max(1, Math.ceil(missingTotal / pageSize)) },
    },
  })
})

// Repoint a mismatch group's sales at another customer (typically the one
// that actually owns the sales' phone number). Full Access only -- this
// rewrites sale history links, the same class of write as a merge.
app.post('/customers/link-conflicts/relink', async (c) => {
  const user = c.get('user')
  const denied = denyUnlessFullContactAction(c, 'resolve_conflicts')
  if (denied) return denied
  if (getActionTier(user, 'sales', 'customer') !== 'full' || getActionTier(user, 'sales', 'customer_reassign') !== 'full') return c.json({ error: 'No permission to reassign sale customers.' }, 403)
  const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
  if (bodyHasMaskedPhone(body) || isMaskedPhone(String(body.phone_key ?? '')) || isMaskedPhone(String(body.value ?? ''))) return c.json({ error: MASKED_PHONE_MESSAGE, code: MASKED_PHONE_CODE }, 400)
  const currentId = Number(body.customer_id)
  const phoneKey = String(body.phone_key || '').trim()
  const targetId = Number(body.target_customer_id)
  if (!Number.isFinite(currentId) || !Number.isFinite(targetId) || !phoneKey || currentId === targetId) {
    return c.json({ error: 'customer_id, phone_key and a different target_customer_id are required' }, 400)
  }
  const db = getDb(c.env)
  const target = await db.prepare('SELECT id, name, is_anonymous FROM customers WHERE id = ?').get<{ id: number; name: string | null; is_anonymous: number }>([targetId])
  if (!target) return c.json({ error: 'Target customer not found.' }, 404)
  if (isAnonymousCustomer(target)) return anonymousCustomerMutationResponse(c)
  const loyaltyPredicate = `EXISTS(SELECT 1 FROM sales s WHERE s.customer_id=@currentId AND ${PHONE_KEY_SQL('s.customer_phone')}=@phoneKey AND ${loyaltyAffectingSaleSql()})`
  const loyaltyParams = { currentId, phoneKey }
  const loyaltyBlocked = () => db.prepare(`SELECT 1 WHERE ${loyaltyPredicate}`).get(loyaltyParams)
  if (await loyaltyBlocked()) return c.json({ error: LOYALTY_REASSIGNMENT_MESSAGE, code: LOYALTY_REASSIGNMENT_CODE }, 409)
  let result
  try {
    const results = await db.batch([
      anonymousCustomerGuardStatement(targetId, 'targetId'),
      { sql: `SELECT CASE WHEN NOT (${loyaltyPredicate}) THEN 1 ELSE json_extract('${LOYALTY_REASSIGNMENT_CODE}','$') END`, params: loyaltyParams },
      {
        sql: `UPDATE sales SET customer_id = @targetId, updated_at = CURRENT_TIMESTAMP
          WHERE customer_id = @currentId AND ${PHONE_KEY_SQL('customer_phone')} = @phoneKey`,
        params: { targetId, currentId, phoneKey },
      },
    ])
    result = results[2]
  } catch (error) {
    if (await loyaltyBlocked()) return c.json({ error: LOYALTY_REASSIGNMENT_MESSAGE, code: LOYALTY_REASSIGNMENT_CODE }, 409)
    if ((await anonymousCustomerIds(db, [targetId])).has(targetId)) return anonymousCustomerMutationResponse(c)
    throw error
  }
  const changed = Number((result as { meta?: { changes?: number } })?.meta?.changes ?? (result as { changes?: number })?.changes ?? 0)
  await audit(c.env, user?.id ?? null, actorSnapshot(user), 'relink_sales', 'customer', targetId, {
    fromCustomerId: currentId, phoneKey, salesRelinked: changed,
  })
  await bumpVersion(c.env, 'customers')
  c.executionCtx.waitUntil(broadcast(c.env, 'customers', { action: 'relink', id: targetId }))
  return c.json({ ok: true, relinked: changed, target })
})

// Resolve a missing-contact group: link its sales to an existing customer,
// or create a new contact from the sale's own name/phone and link to that.
app.post('/customers/link-conflicts/resolve-missing', async (c) => {
  const user = c.get('user')
  const denied = denyUnlessFullContactAction(c, 'resolve_conflicts')
  if (denied) return denied
  if (getActionTier(user, 'sales', 'customer') !== 'full' || getActionTier(user, 'sales', 'customer_reassign') !== 'full') return c.json({ error: 'No permission to reassign sale customers.' }, 403)
  const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
  if (bodyHasMaskedPhone(body) || isMaskedPhone(String(body.phone_key ?? '')) || isMaskedPhone(String(body.value ?? ''))) return c.json({ error: MASKED_PHONE_MESSAGE, code: MASKED_PHONE_CODE }, 400)
  const name = String(body.name || '').trim()
  const phone = String(body.phone || '').trim()
  const phoneKey = String(body.phone_key || '').trim()
  const requestedTarget = Number(body.target_customer_id)
  if (!name && !phone) return c.json({ error: 'The group’s name or phone is required' }, 400)
  const db = getDb(c.env)

  // Check before creating any directory row, and again atomically with relink.
  const loyaltyPredicate = `EXISTS(SELECT 1 FROM sales s WHERE s.customer_id IS NULL
    AND lower(trim(COALESCE(s.customer_name,'')))=lower(@name)
    AND ${PHONE_KEY_SQL('s.customer_phone')}=@phoneKey AND ${loyaltyAffectingSaleSql()})`
  const loyaltyParams = { name, phoneKey }
  const loyaltyBlocked = () => db.prepare(`SELECT 1 WHERE ${loyaltyPredicate}`).get(loyaltyParams)
  if (await loyaltyBlocked()) return c.json({ error: LOYALTY_REASSIGNMENT_MESSAGE, code: LOYALTY_REASSIGNMENT_CODE }, 409)

  let targetId: number
  let created = false
  if (Number.isFinite(requestedTarget) && requestedTarget > 0) {
    const target = await db.prepare('SELECT id, is_anonymous FROM customers WHERE id = ?').get<{ id: number; is_anonymous: number }>([requestedTarget])
    if (!target) return c.json({ error: 'Target customer not found.' }, 404)
    if (isAnonymousCustomer(target)) return anonymousCustomerMutationResponse(c)
    targetId = target.id
  } else {
    // No target given means this route creates the customer: that is a contacts Add, same as POST /customers.
    if (getActionTier(user, 'contacts', 'add') === 'none') return c.json({ error: 'You do not have permission to perform this action' }, 403)
    const storedPhone = formatPhoneP8(phone)
    const duplicateDecision = await checkContactDuplicateBlock(c.env, CUSTOMERS, { name: name || storedPhone, phone: storedPhone, address: null }, null)
    if (duplicateDecision.block) return c.json(duplicateDecision.block.body, duplicateDecision.block.status as 400 | 409)
    const duplicateGuard = contactDuplicateWriteGuardStatement('customers', { name: name || storedPhone, phones: duplicateDecision.phones })
    let inserted: { changes: number; lastInsertRowid: number }
    try {
      inserted = await withMintedMembershipNumber(db, async (membership) => {
        const insert = {
          sql: `INSERT INTO customers (name, phone, phone_normalized, membership_number, created_at, updated_at)
            VALUES (@name, @phone, @phoneNormalized, @membership, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
          params: { name: name || storedPhone, phone: storedPhone || null, phoneNormalized: canonicalizePhone(storedPhone), membership },
        }
        if (!duplicateGuard) return db.prepare(insert.sql).run(insert.params)
        const results = await db.batch([duplicateGuard, insert])
        const meta = results[1]?.meta
        return { changes: Number(meta?.changes ?? 0), lastInsertRowid: Number(meta?.last_row_id ?? 0) }
      })
    } catch (error) {
      const duplicateBlock = await duplicateBlockAfterGuardFailure(c.env, CUSTOMERS, { name: name || storedPhone, phones: duplicateDecision.phones }, null, error)
      if (duplicateBlock) return c.json(duplicateBlock.body, duplicateBlock.status as 400 | 409)
      throw error
    }
    targetId = Number((inserted as { lastInsertRowid?: number | bigint }).lastInsertRowid ?? (inserted as { meta?: { last_row_id?: number } })?.meta?.last_row_id)
    created = true
  }

  let result
  try {
    const results = await db.batch([
      anonymousCustomerGuardStatement(targetId, 'targetId'),
      { sql: `SELECT CASE WHEN NOT (${loyaltyPredicate}) THEN 1 ELSE json_extract('${LOYALTY_REASSIGNMENT_CODE}','$') END`, params: loyaltyParams },
      {
        sql: `UPDATE sales SET customer_id = @targetId, updated_at = CURRENT_TIMESTAMP
          WHERE customer_id IS NULL
            AND lower(trim(COALESCE(customer_name,''))) = lower(@name)
            AND ${PHONE_KEY_SQL('customer_phone')} = @phoneKey`,
        params: { targetId, name, phoneKey },
      },
    ])
    result = results[2]
  } catch (error) {
    if (await loyaltyBlocked()) return c.json({ error: LOYALTY_REASSIGNMENT_MESSAGE, code: LOYALTY_REASSIGNMENT_CODE }, 409)
    if ((await anonymousCustomerIds(db, [targetId])).has(targetId)) return anonymousCustomerMutationResponse(c)
    throw error
  }
  const changed = Number((result as { meta?: { changes?: number } })?.meta?.changes ?? (result as { changes?: number })?.changes ?? 0)
  await audit(c.env, user?.id ?? null, actorSnapshot(user), created ? 'create_and_link_sales' : 'link_sales', 'customer', targetId, {
    name, phone, salesLinked: changed, createdContact: created,
  })
  await bumpVersion(c.env, 'customers')
  c.executionCtx.waitUntil(broadcast(c.env, 'customers', { action: created ? 'create' : 'update', id: targetId }))
  return c.json({ ok: true, customer_id: targetId, created, linked: changed })
})

// Keep-as-is / ignore for one conflict group -- persisted through the 0034
// dismissal ledger under this feature's own cluster types.
app.post('/customers/link-conflicts/dismiss', async (c) => {
  const user = c.get('user')
  const denied = denyUnlessFullContactAction(c, 'resolve_conflicts')
  if (denied) return denied
  const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
  const kind = body.kind === 'mismatch' ? 'link_mismatch' : body.kind === 'missing' ? 'link_missing' : null
  const value = String(body.value || '').trim()
  if (!kind || !value) return c.json({ error: 'kind ("mismatch" or "missing") and value are required' }, 400)
  if (isMaskedPhone(value)) return c.json({ error: MASKED_PHONE_MESSAGE, code: MASKED_PHONE_CODE }, 400)
  const db = getDb(c.env)
  await db.prepare(`
    INSERT INTO contact_duplicate_dismissals (contact_table, cluster_type, cluster_value, dismissed_by_id, dismissed_by_name, dismissed_at)
    VALUES ('customers', @kind, @value, @byId, @byName, CURRENT_TIMESTAMP)
    ON CONFLICT(contact_table, cluster_type, cluster_value) DO UPDATE SET
      dismissed_by_id = @byId, dismissed_by_name = @byName, dismissed_at = CURRENT_TIMESTAMP
  `).run({ kind, value, byId: user?.id ?? null, byName: actorSnapshot(user) })
  return c.json({ ok: true })
})

// Reopen a kept-as-is sale-link conflict group -- the inverse of the dismiss
// above, dropping the ledger marker so the group returns to the live sweep and
// can be relinked/resolved. Keeping a conflict is never a one-way hide. The
// cluster_value is the exact key the sweep dismissed with (mismatch:
// customer_id|phone_key, missing: lower(name)|phone_key), so an exact-match
// delete is right here.
app.post('/customers/link-conflicts/undismiss', async (c) => {
  const denied = denyUnlessFullContactAction(c, 'resolve_conflicts')
  if (denied) return denied
  const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
  const kind = body.kind === 'mismatch' ? 'link_mismatch' : body.kind === 'missing' ? 'link_missing' : null
  const value = String(body.value || '').trim()
  if (!kind || !value) return c.json({ error: 'kind ("mismatch" or "missing") and value are required' }, 400)
  if (isMaskedPhone(value)) return c.json({ error: MASKED_PHONE_MESSAGE, code: MASKED_PHONE_CODE }, 400)
  const db = getDb(c.env)
  await db.prepare(`
    DELETE FROM contact_duplicate_dismissals
    WHERE contact_table = 'customers' AND cluster_type = @kind AND cluster_value = @value
  `).run({ kind, value })
  return c.json({ ok: true })
})

// Administrator-only manual point awards. A ledger event is created instead
// of mutating a balance column, preserving the same calculable/auditable
// model used for sales, returns, and approved share rewards.
//
// SCAN1 F2 (loyalty half): the Loyalty page's POST outlives its 12 s UI
// timer, so a retry of an award that DID commit must be replayed, not added
// twice. As with the shift lifecycle (routes/shifts.ts), the award's own audit
// row is the receipt: written in the SAME batch as the ledger row, keyed on
// (actor, client_request_id), carrying the canonical intent. A body without
// an id (an older client) keeps the previous, unprotected behaviour.
const AWARD_POINTS_REQUEST_ID = /^[A-Za-z0-9_-]{8,120}$/
const AWARD_POINTS_RECEIPT_WHERE = `action = 'award_points' AND user_id = @actorId AND json_valid(details)
      AND json_extract(details, '$.request.id') = @requestId`
app.post('/customers/:id/points', async (c) => {
  const actor = c.get('user')
  if (!isAdminControlUser(actor)) return c.json({ error: 'Administrator access required to award loyalty points.' }, 403)
  const customerId = clampInt(c.req.param('id'), 0, 1, Number.MAX_SAFE_INTEGER)
  const body = await c.req.json<{ points?: unknown; note?: unknown; client_request_id?: unknown }>()
  const points = Number(body.points)
  if (!Number.isFinite(points) || points <= 0 || points > 1_000_000) {
    return c.json({ error: 'Points must be a positive number no greater than 1,000,000.' }, 400)
  }
  // An id that was SENT but cannot be used is refused: running it unprotected
  // would let the client believe the award is deduped when it is not.
  const suppliedRequestId = body.client_request_id
  const requestId = typeof suppliedRequestId === 'string' ? suppliedRequestId.trim() : ''
  if (suppliedRequestId != null && suppliedRequestId !== '' && !AWARD_POINTS_REQUEST_ID.test(requestId)) {
    return c.json({ error: 'Invalid loyalty award request identity. Reload the app and try again.', code: 'invalid_client_request_id' }, 400)
  }
  const awardedPoints = Number(points.toFixed(2))
  const note = String(body.note || '').trim().slice(0, 500) || null
  const canonical = JSON.stringify({ customer_id: customerId, points: awardedPoints, note })
  const db = getDb(c.env)
  const replayAward = async (): Promise<Response | null> => {
    const receipt = await db.prepare(`SELECT details FROM audit_logs WHERE ${AWARD_POINTS_RECEIPT_WHERE} ORDER BY id DESC LIMIT 1`)
      .get<{ details: string }>({ actorId: actor.id, requestId })
    if (!receipt) return null
    const saved = JSON.parse(receipt.details) as { adjustmentId?: unknown; request?: { canonical?: unknown } }
    if (saved.request?.canonical !== canonical) {
      return c.json({ error: 'This loyalty award request identity was already used with different values.', code: 'idempotency_conflict' }, 409)
    }
    return c.json({ success: true, id: Number(saved.adjustmentId ?? 0), customer_id: customerId, points: awardedPoints, replayed: true }, 200)
  }
  if (requestId) {
    const prior = await replayAward()
    if (prior) return prior
  }
  const customer = await db.prepare('SELECT id, name, membership_number, is_anonymous FROM customers WHERE id = ?').get<{ id: number; name: string | null; membership_number: string | null; is_anonymous: number }>([customerId])
  if (!customer) return c.json({ error: 'Customer not found.' }, 404)
  if (isAnonymousCustomer(customer)) return anonymousCustomerMutationResponse(c)
  const auditDetails = {
    adjustmentId: 0,
    customerName: customer.name,
    membershipNumber: customer.membership_number,
    points: awardedPoints,
    note,
  }
  // created_by_name is a USER_NAME_SNAPSHOTS column (userIdentity.ts), so the
  // rename cascade rewrites it to the account USERNAME. Stamping the full name
  // here would make this row change shape the first time anyone is renamed.
  const ledgerParams = { customerId, points: awardedPoints, note, actorId: actor.id, actorName: actorSnapshot(actor), requestId }
  // The freshest-session fallback is read only when the actor is not the user being served: the request's own device answers the same question with no
  // read (requestDeviceColumnSql applies the same rule in SQL; here the branch is decided in JS so the unused join is never emitted).
  const awardOwnDevice = currentRequestDevice()?.userId === Number(actor.id)
  const awardDeviceSql = awardOwnDevice
    ? { name: '@req_dev_name', tz: '@req_dev_tz', join: '' }
    : {
      name: requestDeviceColumnSql('@actorId', 'device_name', 's.device_name'),
      tz: requestDeviceColumnSql('@actorId', 'device_tz', 's.device_tz'),
      join: `
          LEFT JOIN (
            SELECT device_name, device_tz FROM user_sessions
            WHERE user_id = @actorId AND revoked_at IS NULL
            ORDER BY last_seen_at DESC, id DESC LIMIT 1
          ) AS s ON 1 = 1`,
    }
  let result
  try {
    const results = await db.batch(requestId ? [
      anonymousCustomerGuardStatement(customerId),
      // The receipt is checked AGAIN inside the write: a concurrent retry that
      // passed replayAward() before its twin committed inserts nothing here.
      {
        sql: `INSERT INTO loyalty_point_adjustments (customer_id, points, note, created_by_id, created_by_name)
          SELECT @customerId, @points, @note, @actorId, @actorName
          WHERE NOT EXISTS (SELECT 1 FROM audit_logs WHERE ${AWARD_POINTS_RECEIPT_WHERE})`,
        params: ledgerParams,
      },
      // audit()'s own columns, written only when the ledger row above was
      // (changes() = 1), carrying that row's id and the request identity.
      {
        sql: `INSERT INTO audit_logs (user_id, user_name, action, entity, entity_id, details, table_name, record_id, new_value, device_name, device_tz)
          SELECT @actorId, COALESCE(NULLIF(TRIM(u.username), ''), NULLIF(TRIM(@actorName), '')),
            'award_points', 'customer', @customerId,
            json_set(@details, '$.adjustmentId', last_insert_rowid()), 'customer', @customerId,
            json_set(@details, '$.adjustmentId', last_insert_rowid()),
            ${awardDeviceSql.name}, ${awardDeviceSql.tz}
          FROM (SELECT 1 AS one) AS _receipt
          LEFT JOIN users u ON u.id = @actorId${awardDeviceSql.join}
          WHERE changes() = 1`,
        params: { ...ledgerParams, ...requestDeviceParams(), details: JSON.stringify({ ...auditDetails, request: { id: requestId, canonical } }) },
      },
    ] : [
      anonymousCustomerGuardStatement(customerId),
      {
        sql: `INSERT INTO loyalty_point_adjustments (customer_id, points, note, created_by_id, created_by_name)
          VALUES (@customerId, @points, @note, @actorId, @actorName)`,
        params: ledgerParams,
      },
    ])
    result = results[1]
  } catch (error) {
    if (String(error).includes(LOYALTY_DISABLED_CODE)) {
      if (requestId) {
        const committed = await replayAward()
        if (committed) return committed
      }
      return c.json({ error: LOYALTY_DISABLED_MESSAGE, code: LOYALTY_DISABLED_CODE }, 400)
    }
    if ((await anonymousCustomerIds(db, [customerId])).has(customerId)) return anonymousCustomerMutationResponse(c)
    throw error
  }
  if (requestId && !(Number(result.meta?.changes ?? 0) > 0)) {
    // Its twin committed between replayAward() and this batch.
    const committed = await replayAward()
    if (committed) return committed
    return c.json({ error: "The loyalty award could not be confirmed. Check the customer's points before retrying.", code: 'write_outcome_unknown', outcome: 'unknown' }, 503)
  }
  const adjustmentId = Number(result.meta?.last_row_id ?? 0)
  if (!requestId) {
    await audit(c.env, actor.id, actorSnapshot(actor), 'award_points', 'customer', customerId, { ...auditDetails, adjustmentId })
  }
  await bumpVersion(c.env, 'customers')
  c.executionCtx.waitUntil(broadcast(c.env, 'customers', { action: 'award_points', id: customerId }))
  return c.json({ success: true, id: adjustmentId, customer_id: customerId, points: awardedPoints }, 201)
})

// GET /api/customers/points-summary -- was a hardcoded `[]` stub. Exported
// from the frontend transport layer (contactsTransport.ts's
// getCustomerPointSummaries) but, checked directly, not currently called
// from any page -- CustomersTab.tsx and LoyaltyPointsPage.tsx both read
// points fields directly off GET /customers rows instead (now populated,
// see registerContactRoutes above). Implementing this for real anyway
// rather than leaving the stub, since a wrong-shaped `[]` is worse than
// an unused-but-correct endpoint: silent, and indistinguishable from "no
// customers have points yet" if something starts calling it later.
//
// It IS called now: LoyaltyPointsPage.tsx's "Top customer points" board
// used to download the whole customers table (every column, plus the
// loyalty aggregation for all ~5k rows) just to sort ten membership
// holders by balance client-side. `membership_only` + `sort=points` +
// `top` move that to the server, where the scan is already happening, and
// return ten rows instead of megabytes. All three are additive: without
// them this endpoint answers exactly as before.
app.get('/customers/points-summary', async (c) => {
  const db = getDb(c.env)
  const query = c.req.query()
  const search = String(query.search || query.q || '').trim().toLowerCase()

  const where: string[] = []
  const params: Record<string, unknown> = {}
  where.push(customerIsProfileSql())
  // Same FTS5 swap as registerContactRoutes above -- see lib/contactSearch.ts.
  // This endpoint is currently unreachable from the frontend (see the
  // comment above this handler), but kept correct rather than left on the
  // old LIKE scan now that customers_fts/customers_fts_phone exist anyway.
  const contactMatch = buildContactMatchClause('customers', search, 'search')
  if (contactMatch) {
    where.push(contactMatch.sql)
    Object.assign(params, contactMatch.params)
  }
  // membership_only=1: only contacts that actually carry a membership
  // number, i.e. the only ones a loyalty board can name.
  const membershipOnly = ['1', 'true', 'yes'].includes(String(query.membership_only || '').trim().toLowerCase())
  if (membershipOnly) where.push(`trim(COALESCE(membership_number, '')) <> ''`)
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const limit = clampInt(query.limit, 500, 1, 2000)

  const customers = await db.prepare(
    `SELECT id, name, phone, membership_number FROM customers ${whereSql} ORDER BY lower(name) ASC LIMIT @limit`,
  ).all<{ id: number; name: string; phone: string | null; membership_number: string | null }>({ ...params, limit })

  if (customers.length === 0) return c.json([])

  const pointsMap = await computeCustomerPointsMap(c.env, customers.map((cust) => cust.id))
  const payload = customers.map((cust) => {
    const points = pointsMap.get(cust.id)
    return {
      id: cust.id,
      name: cust.name,
      phone: cust.phone,
      membership_number: cust.membership_number,
      points_balance: points?.balance ?? 0,
      points_earned: points?.earned ?? 0,
      points_redeemed: points?.redeemed ?? 0,
      points_rewarded: points?.rewarded ?? 0,
      points_deducted: points?.deducted ?? 0,
      redeemable_units: points?.redeemableUnits ?? 0,
    }
  })

  // sort=points: highest balance first (ties keep the name order the SQL
  // already applied, since Array#sort is stable). Balances are computed
  // above rather than stored, which is why this cannot be an ORDER BY --
  // same reason the paged list route documents for points_balance.
  if (String(query.sort || '').trim().toLowerCase() === 'points') {
    payload.sort((left, right) => Number(right.points_balance || 0) - Number(left.points_balance || 0))
  }
  // top=N: return only the first N of the (optionally sorted) result.
  const top = clampInt(query.top, 0, 0, 2000)
  return c.json(top > 0 ? payload.slice(0, top) : payload)
})

export default app
