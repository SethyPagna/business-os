import { Hono, type Context } from 'hono'
import { getDb } from '../lib/db'
import { getPlanLimits } from '../lib/planTier'
import { requireAuth, type SessionUser } from '../lib/auth'
import { audit, changedFields, auditChangeColumns, isSecretShapedAuditKey, requestDeviceColumnSql, requestDeviceParams } from '../lib/audit'
import { getPermissionTier, hasPermission, isAdminControlUser } from '../lib/permissions'
import { firstChangedAdminOnlySettingKey } from '../lib/settingsAdminKeys'
import { DISCOUNT_LIMIT_SETTING } from '../lib/discountLimit'
import { broadcast } from '../durable-objects/broadcastHub'
import { bumpVersion, bumpVersions } from '../lib/cache'
import { assertUpdatedAtMatch, getExpectedUpdatedAt, writeConflictResponse, WriteConflictError } from '../lib/conflictControl'
import { isSensitiveSettingKey, isSystemOwnedSettingKey, newestNonSystemOwnedStamp, NOT_SYSTEM_OWNED_SETTING_SQL } from '../lib/settingsSensitive'
import { canReadSettingKey, settingsVisibleTo } from '../lib/settingsVisibility'
import { AUDIT_LOG_RETENTION_FLOOR_DAYS, AUDIT_LOG_RETENTION_MAX_DAYS, parseAuditRetentionDays } from '../lib/auditRetentionPolicy'
// Shared with routes/sales.ts, which folds a method into this list the moment
// a sale uses one. Both sides use the same rules so an automatic registration
// and this file's manual backfill can never disagree about what counts as
// "already configured", or resurrect a retired method.
import {
  MAX_CONFIGURED_METHODS,
  MAX_METHOD_LENGTH,
  PAYMENT_METHOD_KINDS_SETTING,
  hasConfiguredCashMethod,
  isCashPaymentMethod,
  mergePaymentMethods,
  parseConfiguredMethods,
  parseConfiguredMethodsStrict,
  parsePaymentMethodKinds,
  paymentMethodKey,
  resolvePaymentMethodKind,
  saleMethodsUsed,
} from '../lib/paymentMethodRegistry'
import { renameSalePaymentMethod } from '../lib/paymentSettlement'
// The owner's low-stock alert switch/threshold (Sep 6 2026). The route runs
// the SAME validator the Settings form runs -- twin modules whose shared block
// is byte-identical and pinned by a test -- so frontend validation and backend
// enforcement cannot drift apart.
import { invalidateLowStockConfigMemo, MAX_LOW_STOCK_THRESHOLD, validateLowStockSettingsWrite } from '../lib/lowStockSettings'
import { isTelegramSwitchValue, isTelegramTopicSettingValue, TELEGRAM_SUMMARY_SWITCHES, TELEGRAM_TOPIC_KEYS } from '../lib/telegram'
import { normalizedHaystackSql } from '../lib/searchMatch'
import type { Env } from '../index'
import { telegramBotName, telegramSigninConfigured, TELEGRAM_SIGNIN_BOT_KEY, TELEGRAM_SIGNIN_SWITCH_KEY, TELEGRAM_TRIED_KEY, type TelegramSigninEnv } from '../lib/portalTelegramGate'
import { actorSnapshot } from '../lib/actorSnapshot'
import { POS_ADDRESS_PRESETS_KEY } from '../lib/addressPresets'
import { planGate } from '../lib/planGuard'
import { normalizePortalUploadPath } from '../lib/safeLinkUrl'
import { parseSocialAccounts, SOCIAL_ACCOUNTS_KEY } from '../lib/portalSocialAccounts'
import { ACCOUNT_ROW_KEYS, accountsChangedRefusal, isOldAccountKey, keepHiddenContactValues, oldAccountFieldsRefusal, planSocialAccountsWrite } from '../lib/portalSocialAccountsStore'
import { AUTOMATIC_PORTAL_LANGUAGE, invalidPortalStockLevelKey, normalizePortalImageAlt, PORTAL_ANNOUNCEMENT_KEYS, portalLanguageSetting, privateTranslationKey, validatePortalAnnouncementWrite, withoutOtherLanguageTranslations } from '../lib/portalText'

const app = new Hono<{ Bindings: Env; Variables: { user: SessionUser } }>()

// The full settings table can hold anything an admin has configured, not
// just customer-facing portal branding -- the original backend
// (backend/src/routes/settings.ts) requires auth on every endpoint here,
// including plain reads. This was a real bug in an earlier version of this
// port: GET / had no requireAuth, making the entire settings table publicly
// readable. Public portal branding is served through a separate, curated
// endpoint instead -- see routes/portal.ts's GET /config -- which only
// returns an explicit whitelist of customer-facing fields, not this table.
app.use('*', requireAuth)

async function getSettingsUpdatedAt(env: Env, keys?: string[]): Promise<string | null> {
  const db = getDb(env)
  if (keys && keys.length) {
    // A per-key `IN (?,?,?...)` placeholder list used to be built here --
    // one bound parameter per key. That's fine for a handful of keys, but
    // D1 hard-caps bound parameters at 100 per statement: once a save
    // touched ~100 settings keys at once (this app's settings page saves
    // its whole section in one request, not just the changed fields), the
    // query itself threw `D1_ERROR: too many SQL variables` -- which
    // index.ts's global onError() then flattened into the generic "Write
    // failed... Something went wrong processing that request" toast, with
    // no indication this was a fixed, deterministic cap being hit rather
    // than a transient fault. json_each() expands the whole key list from
    // a single bound JSON-string parameter instead, so this scales to any
    // number of keys with exactly one placeholder.
    const row = await db.prepare(
      `SELECT MAX(updated_at) AS updated_at FROM settings WHERE key IN (SELECT value FROM json_each(@keysJson))`,
    ).get<{ updated_at: string | null }>({ keysJson: JSON.stringify(keys) })
    if (row?.updated_at) return row.updated_at
  }
  // System-owned rows (cron state, *_last_run) are not user edits: they never move this stamp.
  const row = await db.prepare(`SELECT MAX(updated_at) AS updated_at FROM settings WHERE ${NOT_SYSTEM_OWNED_SETTING_SQL}`).get<{ updated_at: string | null }>()
  return row?.updated_at || new Date().toISOString()
}

type StoredSettingRow = { key: string; value: string; updated_at: string | null }

// ONE read of the keys a save names, taken once and reused by every check in
// POST / (admin-only keys, the version check, the conflict payload, the
// payment-method and language lookups, the audit before-image and the
// changed-keys diff). Each of those used to run its own SELECT. It also keeps
// the conflict payload scoped to exactly the fields the client was editing:
// sending the whole table would leak unrelated configuration and make it far
// too easy for a retry to overwrite another page's work.
async function loadStoredSettingRows(env: Env, keys: string[]): Promise<Map<string, StoredSettingRow>> {
  const stored = new Map<string, StoredSettingRow>()
  if (!keys.length) return stored
  const rows = await getDb(env).prepare(
    `SELECT key, value, updated_at FROM settings WHERE key IN (SELECT value FROM json_each(@keysJson))`,
  ).all<StoredSettingRow>({ keysJson: JSON.stringify(keys) })
  for (const row of rows) stored.set(row.key, row)
  return stored
}

function storedSettingValues(stored: Map<string, StoredSettingRow>): Record<string, string> {
  const values: Record<string, string> = {}
  for (const [key, row] of stored) values[key] = row.value
  return values
}

// Same answer getSettingsUpdatedAt(env, keys) gives, from rows already read:
// the newest stamp among the named keys, else (none of them exist yet) the
// table-wide newest.
async function scopedUpdatedAt(env: Env, stored: Map<string, StoredSettingRow>): Promise<string | null> {
  let newest: string | null = null
  for (const row of stored.values()) {
    if (row.updated_at && (newest === null || row.updated_at > newest)) newest = row.updated_at
  }
  return newest ?? await getSettingsUpdatedAt(env)
}

app.get('/', async (c) => {
  const user = c.get('user')
  const db = getDb(c.env)
  // One statement, one pass over the table: the stamp is getSettingsUpdatedAt()'s unscoped answer (the newest updated_at outside the system-owned rows,
  // falling back to now when the table has none) computed from the same rows by the JS twin of NOT_SYSTEM_OWNED_SETTING_SQL.
  const rows = await db.prepare('SELECT key, value, updated_at FROM settings').all<{ key: string; value: string; updated_at: string | null }>()
  const updatedAt = newestNonSystemOwnedStamp(rows) || new Date().toISOString()
  const map: Record<string, string> = {}
  for (const row of rows) map[row.key] = row.value
  // Secret-bearing keys (Drive OAuth tokens etc.) never leave the Worker --
  // see lib/settingsSensitive.ts. requireAuth alone is not enough here:
  // every logged-in cashier gets this map. Rows only the Settings screen reads
  // (Telegram routing, Drive sync, audit retention) go to accounts with
  // Settings access alone -- see lib/settingsVisibility.ts.
  return c.json({ ...settingsVisibleTo(user, map), updatedAt })
})

// Real, confirmed bug (traced from a live user report of "Portal settings
// changed on another device" firing on essentially every save of the
// customer-portal editor, even though nothing else was touching those
// fields): this endpoint always returned the GLOBAL max updated_at across
// EVERY row in the settings table, but POST /'s own conflict check scopes
// its comparison to only the specific keys being written
// (`getSettingsUpdatedAt(c.env, attemptedKeys)` above). Any settings save
// ANYWHERE in the app -- switching theme, editing receipt settings, an
// unrelated toggle -- bumps that global max. The portal editor writes ~60
// customer_portal_* keys in one request; by the time the person clicks
// Save, it's overwhelmingly likely some unrelated setting was touched more
// recently than those specific keys, so the client's cached global
// "expectedUpdatedAt" almost never equals the server's per-key-scoped
// actual value -- a near-guaranteed false conflict, not an occasional one.
// A small single-key save (e.g. a lone toggle) rarely hits this in
// practice since it's often itself the most-recently-touched row, which is
// why "the other pages are working" while the portal editor reliably
// failed. Fix: accept an optional `keys` query param (comma-separated) and
// scope the same way POST / already does, so a caller that knows which
// keys it's about to write can ask "what's the real current version of
// THOSE keys" instead of "what's the newest anything in this whole table".
app.get('/meta', async (c) => {
  const user = c.get('user')
  const keysParam = c.req.query('keys')
  const keys = keysParam
    ? keysParam.split(',').map((key) => key.trim()).filter((key) => key && canReadSettingKey(user, key))
    : undefined
  return c.json({ updatedAt: await getSettingsUpdatedAt(c.env, keys) })
})

// POST / -- bulk upsert, matching the real backend's shape exactly (not a
// PUT /:key single-setting endpoint, which is what an earlier version of
// this port invented and which the real frontend never calls). Any key in
// the body except expectedUpdatedAt/expected_updated_at/updatedAt is
// treated as a setting to write.
const METADATA_KEYS = new Set(['expectedUpdatedAt', 'expected_updated_at', 'updatedAt', 'updated_at', 'clearKeys'])
const DEDICATED_ENDPOINT_SETTING_KEYS = new Set([POS_ADDRESS_PRESETS_KEY.toLowerCase(), 'session_idle_days'])
const AUDIT_LOG_RETENTION_KEY = 'audit_log_retention_days'

// The website assistant's prompt and provider (FX-sec2, refuter R-sec F2).
// The public portal config never carries them, so an editor that had not
// loaded them sent them back blank and wiped the stored prompt. A blank
// (empty, whitespace or null) value for these keys is left as stored unless
// the request names the key in `clearKeys`, its explicit clear list.
const CLEAR_ONLY_ON_REQUEST_SETTING_KEYS = new Set(['customer_portal_ai_prompt', 'customer_portal_ai_provider_id'])

// Drops each unrequested blank from the body and returns the dropped keys.
function keepUnclearedBlankSettings(body: Record<string, unknown>): string[] {
  const clearKeys = new Set(Array.isArray(body.clearKeys) ? body.clearKeys.filter((key) => typeof key === 'string') : [])
  const kept: string[] = []
  for (const key of Object.keys(body)) {
    const raw = body[key]
    if (!CLEAR_ONLY_ON_REQUEST_SETTING_KEYS.has(key) || (raw != null && (typeof raw !== 'string' || raw.trim() !== ''))) continue
    if (clearKeys.has(key)) {
      body[key] = ''
    } else {
      delete body[key]
      kept.push(key)
    }
  }
  return kept
}

function isDedicatedEndpointSettingKey(key: string): boolean {
  return DEDICATED_ENDPOINT_SETTING_KEYS.has(String(key || '').trim().toLowerCase())
}

// Per-field settings permissions (this session). The Permission Editor has
// long offered `business_identity`/`sales_policy` as independently
// grantable rows under the Settings section ("Business identity, logo,
// public profile" / "Sales, return, and financial policy"), but this route
// used to check only the single blanket `settings` key for every field in
// the body -- a real looks-wired-but-isn't gap: granting a user just
// `business_identity` let them see the Permission Editor say so, but they
// still couldn't save a single settings field, including their own
// business-identity ones, because the route never looked at that key.
// Fixed by partitioning the write into buckets and checking each key
// against the bucket it actually belongs to. Any settings key NOT listed
// in a bucket below (appearance/typography, navigation layout, timezone,
// notifications, etc.) still falls under the plain `settings` grant only --
// those were never offered as their own Permission Editor row, so narrowing
// them now would be a scope change, not a bug fix. Audit log retention is
// not in that group: PUT /audit-log-retention below needs an administrator
// and the current password.
//
// `security_settings` ("Security and sign-in settings") is deliberately
// NOT wired to a bucket here -- traced this against the whole app and
// found no admin-configurable security/sign-in settings feature exists
// anywhere to gate (UserProfileModal.tsx's own "security settings
// updated" toast is a user's own password/2FA self-service, unrelated to
// this admin grant and correctly ungated since it's their own account).
// `security_settings` stays a defined, grantable permission key with
// nothing behind it yet -- flagged in progress.md as needing either a
// real feature or a decision to remove the row, not guessed at here.
const BUSINESS_IDENTITY_KEYS = new Set([
  'business_name',
  'business_legal_name',
  'business_registration_number',
  'business_phone',
  'business_address',
  'business_email',
  'tax_id',
  'license_number',
  'business_website',
  'ui_app_favicon_image',
  'ui_app_favicon_fit',
  'ui_app_favicon_zoom',
  'ui_app_favicon_position_x',
  'ui_app_favicon_position_y',
])

function isRegisteredBusinessIdentityKey(key: string): boolean {
  return key === 'business_legal_name' || key === 'business_registration_number'
}
// Receipt/print settings (Sep 16 2026 owner request: "Receipt settings
// should also show for employees as well"). These three keys are the only
// ones the standalone Receipt Settings page (ReceiptSettings.tsx /
// PrintSettings.tsx) ever writes -- see this file's own
// sanitizeReceiptTemplateValue/sanitizeReceiptPrintSettingsValue just below,
// which already special-case two of them. Bucketed on their own permission
// (`receipt_settings`) rather than the blanket `settings` grant so an
// Employee can be given the print/receipt tool without also getting Settings
// as a whole -- mirrors the business_identity/sales_policy split above.
const RECEIPT_SETTINGS_KEYS = new Set([
  'receipt_template',
  'receipt_footer',
  'receipt_print_settings',
])
const SALES_POLICY_KEYS = new Set([
  'currency_usd_symbol',
  'currency_khr_symbol',
  'exchange_rate',
  // Separate USD->KHR rate applied only to change handed back to the customer
  // (business rule, Aug 31 2026). Buckets with the main rate under sales_policy.
  'change_exchange_rate',
  'tax_rate',
  // S4-30: the owner's on/off for tax. Buckets with the rate it governs, so a
  // 'sales_policy' settings user can turn tax off without needing 'all'.
  'tax_enabled',
  'display_currency',
  'pos_show_item_discount',
  'pos_payment_methods',
  // Recorded-sale edits are available to permitted employees by default.
  // Set a positive number to impose a window; 0 keeps the window open.
  'sale_amendment_window_minutes',
  // The wholesale auto-apply automation ("wholesale only > N", 2026-09-04).
  // It decides what a customer is charged, so it belongs with tax_rate and
  // the exchange rates under sales_policy rather than the blanket `settings`
  // grant -- a shop can hand someone pricing policy without handing them the
  // whole settings table.
  'pos_wholesale_auto_enabled',
  'pos_wholesale_auto_min_qty',
  // The owner's master switch for membership points (user, Sep 4 2026: "make
  // the membership points on off in settings"). Buckets here with tax_enabled
  // for the same reason: it decides what a customer is charged and what they
  // accrue, so a shop can hand someone sales policy without handing them the
  // whole settings table.
  'loyalty_points_enabled',
  // From which discount at the till an administrator must confirm (lib/discountLimit.ts); only an administrator changes it.
  'pos_discount_admin_percent',
])

type PaymentMethodContext = Context<{ Bindings: Env; Variables: { user: SessionUser } }>

function denyUnlessPaymentMethodPermission(c: PaymentMethodContext) {
  const user = c.get('user')
  if (!hasPermission(user, 'sales_policy')) return c.json({ error: 'No permission' }, 403)
  return null
}

// The payment-method reads disclose which labels sales use and which sales carry
// malformed payment details. A read-only Settings account (the VIEW tier) is
// shown what it cannot change, so the reads ask for any tier above none.
function denyUnlessPaymentMethodRead(c: PaymentMethodContext) {
  const user = c.get('user')
  if (getPermissionTier(user, 'sales_policy') === 'none' && getPermissionTier(user, 'settings') === 'none') return c.json({ error: 'No permission' }, 403)
  return null
}

function normalizeReferenceName(value: unknown): string {
  return paymentMethodKey(value)
}

const PAYMENT_METHOD_VARIANT_LIMIT = 1000

type PaymentMethodSettingSnapshot = {
  raw: string
  updatedAt: string | null
  methods: string[]
  kindsRaw: string | null
}

type PaymentMethodSaleRow = {
  id: number
  payment_method: string | null
  payment_details: string | null
}

type PaymentMethodImpactSummary = {
  candidateCount: number
  linkedSales: number
  linkedDetails: number
  summaryMatches: number
  splitSummarySales: number
  malformedSales: number
  malformedSaleIds: number[]
  sourceVariants: string[]
  identityVariants: string[]
  variantLimitExceeded: boolean
  /** A sale already names the target. */
  targetUsed: boolean
}

const PAYMENT_SUMMARY_SOURCE_MATCH_SQL = `EXISTS(
  WITH RECURSIVE split(rest,token) AS (
    SELECT COALESCE(s.payment_method,'') || '+',''
    UNION ALL
    SELECT substr(rest,instr(rest,'+')+1),trim(substr(rest,1,instr(rest,'+')-1))
    FROM split WHERE rest!=''
  )
  SELECT 1 FROM split WHERE token IN (SELECT CAST(value AS TEXT) FROM json_each(@sourceVariants))
)`

const PAYMENT_METHOD_CANDIDATE_WHERE = `(
  ${PAYMENT_SUMMARY_SOURCE_MATCH_SQL}
  OR EXISTS(
    SELECT 1 FROM json_each(CASE WHEN json_valid(s.payment_details) THEN s.payment_details ELSE '[]' END) detail
    WHERE trim(COALESCE(json_extract(detail.value,'$.method'),'')) IN (SELECT CAST(value AS TEXT) FROM json_each(@sourceVariants))
  )
  OR (
    s.payment_details IS NOT NULL AND NOT json_valid(s.payment_details)
    AND EXISTS(SELECT 1 FROM json_each(@sourceVariants) variant WHERE instr(s.payment_details,CAST(variant.value AS TEXT))>0)
  )
)`

const VALID_PAYMENT_DETAILS_SQL = `(
  s.payment_details IS NOT NULL AND trim(s.payment_details)!=''
  AND json_valid(s.payment_details) AND json_type(s.payment_details)='array'
)`

// An exchange refund credit row keeps the method it was booked under when a rename would change its drawer kind (the drawer reads the credit
// by its own method). When the kind is kept (@renameCredits=1; since 1 Jan 2027 every rename that is allowed keeps it) it is the same method under a new name, so it is renamed with the rest. Appended to every row test below that decides what a rename rewrites or counts (alias `detail`).
const REFUND_CREDIT_UNTOUCHED_SQL = `AND (@renameCredits=1 OR json_extract(detail.value,'$.refund_credit') IS NOT 1)`

const PAYMENT_DETAILS_RENAME_SQL = `(
  SELECT json_group_array(json(
    CASE WHEN trim(COALESCE(json_extract(detail.value,'$.method'),'')) IN (SELECT CAST(value AS TEXT) FROM json_each(@identityVariants)) ${REFUND_CREDIT_UNTOUCHED_SQL}
      THEN json_set(detail.value,'$.method',@target)
      ELSE detail.value END
  ))
  FROM json_each(s.payment_details) detail
)`

const PAYMENT_SUMMARY_FROM_DETAILS_SQL = `(
  SELECT group_concat(method,' + ') FROM (
    SELECT method,MIN(ordinal) AS first_ordinal FROM (
      SELECT CASE WHEN trim(COALESCE(json_extract(detail.value,'$.method'),'')) IN (SELECT CAST(value AS TEXT) FROM json_each(@identityVariants)) ${REFUND_CREDIT_UNTOUCHED_SQL}
        THEN @target ELSE trim(COALESCE(json_extract(detail.value,'$.method'),'')) END AS method,
        CASE WHEN trim(COALESCE(json_extract(detail.value,'$.method'),'')) IN (SELECT CAST(value AS TEXT) FROM json_each(@identityVariants)) ${REFUND_CREDIT_UNTOUCHED_SQL}
          THEN '__target__' ELSE lower(trim(COALESCE(json_extract(detail.value,'$.method'),''))) END AS identity,
        CAST(detail.key AS INTEGER) AS ordinal
      FROM json_each(s.payment_details) detail
    ) renamed_methods
    WHERE method!=''
    GROUP BY identity
    ORDER BY first_ordinal
  )
)`

const PAYMENT_SUMMARY_FROM_TEXT_SQL = `(
  WITH RECURSIVE split(rest,token,ordinal) AS (
    SELECT COALESCE(s.payment_method,'') || '+','',0
    UNION ALL
    SELECT substr(rest,instr(rest,'+')+1),trim(substr(rest,1,instr(rest,'+')-1)),ordinal+1
    FROM split WHERE rest!=''
  ), renamed AS (
    SELECT CASE WHEN token IN (SELECT CAST(value AS TEXT) FROM json_each(@identityVariants)) THEN @target ELSE token END AS method,
      CASE WHEN token IN (SELECT CAST(value AS TEXT) FROM json_each(@identityVariants)) THEN '__target__' ELSE lower(token) END AS identity,ordinal
    FROM split WHERE token!=''
  )
  SELECT group_concat(method,' + ') FROM (
    SELECT method,MIN(ordinal) AS first_ordinal FROM renamed
    GROUP BY identity
    ORDER BY first_ordinal
  )
)`

const PAYMENT_METHOD_RENAMED_SUMMARY_SQL = `CASE
  WHEN ${VALID_PAYMENT_DETAILS_SQL} AND json_array_length(s.payment_details)>0
    THEN ${PAYMENT_SUMMARY_FROM_DETAILS_SQL}
  ELSE ${PAYMENT_SUMMARY_FROM_TEXT_SQL}
END`

const PAYMENT_METHOD_SEARCH_SQL = normalizedHaystackSql(`(
  COALESCE(s.receipt_number,'') || ' ' || COALESCE(s.cashier_name,'') || ' ' ||
  COALESCE(s.customer_name,'') || ' ' || COALESCE(s.customer_phone,'') || ' ' ||
  COALESCE(s.branch_name,'') || ' ' || COALESCE(${PAYMENT_METHOD_RENAMED_SUMMARY_SQL},'')
)`)

// A sale whose ONLY source-method row is an exchange refund credit: the rename leaves that row alone, so writing the sale would change
// nothing but bump its revision (and break a pending undo). It is neither counted (preview, audit) nor written.
const PAYMENT_METHOD_CREDIT_ONLY_SQL = `(
  @renameCredits=0
  AND ${VALID_PAYMENT_DETAILS_SQL} AND json_array_length(s.payment_details)>0
  AND NOT EXISTS(
    SELECT 1 FROM json_each(s.payment_details) detail
    WHERE trim(COALESCE(json_extract(detail.value,'$.method'),'')) IN (SELECT CAST(value AS TEXT) FROM json_each(@sourceVariants))
      AND json_extract(detail.value,'$.refund_credit') IS NOT 1
  )
  AND EXISTS(
    SELECT 1 FROM json_each(s.payment_details) detail
    WHERE trim(COALESCE(json_extract(detail.value,'$.method'),'')) IN (SELECT CAST(value AS TEXT) FROM json_each(@sourceVariants))
      AND json_extract(detail.value,'$.refund_credit') = 1
  )
)`

/** The sales a linked rename writes and the audit row counts: the candidates, less those whose only match is a refund credit. */
const PAYMENT_METHOD_RENAME_WHERE = `(${PAYMENT_METHOD_CANDIDATE_WHERE} AND NOT ${PAYMENT_METHOD_CREDIT_ONLY_SQL})`

const PAYMENT_METHOD_MALFORMED_RELEVANT_SQL = `(
  ${PAYMENT_METHOD_CANDIDATE_WHERE}
  AND s.payment_details IS NOT NULL AND trim(s.payment_details)!=''
  AND (
    NOT json_valid(s.payment_details)
    OR json_type(s.payment_details)!='array'
    OR EXISTS(
      SELECT 1 FROM json_each(CASE WHEN json_valid(s.payment_details) AND json_type(s.payment_details)='array' THEN s.payment_details ELSE '[]' END) detail
      WHERE json_type(detail.value)!='object'
        OR trim(COALESCE(json_extract(detail.value,'$.method'),''))=''
        OR length(trim(COALESCE(json_extract(detail.value,'$.method'),'')))>${MAX_METHOD_LENGTH}
        OR EXISTS(
          SELECT 1 FROM json_each(json_array('amount_usd','amount_khr')) amount_field
          WHERE json_type(detail.value,'$.' || amount_field.value) NOT IN ('null','integer','real','text')
            OR (
              json_type(detail.value,'$.' || amount_field.value) IN ('integer','real')
              AND CAST(json_extract(detail.value,'$.' || amount_field.value) AS REAL)<0
            )
            OR (
              json_type(detail.value,'$.' || amount_field.value)='text'
              AND trim(CAST(json_extract(detail.value,'$.' || amount_field.value) AS TEXT))!=''
              AND (
                NOT json_valid('[' || trim(CAST(json_extract(detail.value,'$.' || amount_field.value) AS TEXT)) || ']')
                OR json_type('[' || trim(CAST(json_extract(detail.value,'$.' || amount_field.value) AS TEXT)) || ']','$[0]') NOT IN ('integer','real')
                OR CAST(json_extract(detail.value,'$.' || amount_field.value) AS REAL)<0
              )
            )
        )
    )
  )
)`

// The refunds that name the method (returns.refund_payments). Whether a part was cash is stored in the part, so the kind of the new name does not reach it.
const refundPartNamedSql = (names: string) => `lower(trim(COALESCE(json_extract(part.value,'$.method'),''))) IN (${names})`
const REFUND_RENAME_WHERE = `r.refund_payments IS NOT NULL AND EXISTS(SELECT 1 FROM json_each(r.refund_payments) part
  WHERE ${refundPartNamedSql('lower(@from)')} AND trim(json_extract(part.value,'$.method'))<>@target)`
const REFUND_RENAME_COUNT_SQL = `(SELECT COUNT(*) FROM returns r WHERE ${REFUND_RENAME_WHERE})`
const REFUND_RENAME_SQL = `UPDATE returns AS r SET refund_payments=(
    SELECT json_group_array(json(CASE WHEN ${refundPartNamedSql('lower(@from),lower(@target)')} THEN json_set(part.value,'$.method',@target) ELSE part.value END)) FROM json_each(r.refund_payments) part
  ),updated_at=@stamp WHERE ${REFUND_RENAME_WHERE}`

function validMethodName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const method = value.trim()
  return method && method.length <= MAX_METHOD_LENGTH ? method : null
}

function paymentMethodListForWrite(raw: unknown): string[] | null {
  let values: unknown = raw
  if (typeof raw === 'string') {
    try { values = JSON.parse(raw) } catch { return null }
  }
  if (!Array.isArray(values) || values.length === 0 || values.length > MAX_CONFIGURED_METHODS) return null
  if (values.some((value) => !validMethodName(value))) return null
  const normalized = parseConfiguredMethods(values)
  return normalized.length ? normalized : null
}

async function loadPaymentMethodSetting(env: Env): Promise<PaymentMethodSettingSnapshot | null> {
  const settingRows = await getDb(env).prepare(
    "SELECT key,value,updated_at FROM settings WHERE key IN ('pos_payment_methods','pos_payment_method_kinds')",
  ).all<{ key: string; value: string; updated_at: string | null }>()
  const row = settingRows.find((entry) => entry.key === 'pos_payment_methods')
  const kindsRow = settingRows.find((entry) => entry.key === PAYMENT_METHOD_KINDS_SETTING)
  const parsed = parseConfiguredMethodsStrict(row?.value)
  if (!row || !parsed.ok) return null
  let supplied: unknown
  try { supplied = JSON.parse(row.value) } catch { return null }
  if (!Array.isArray(supplied) || supplied.length !== parsed.methods.length || supplied.some((value) => !validMethodName(value))) return null
  const suppliedKeys = supplied.map(paymentMethodKey)
  if (new Set(suppliedKeys).size !== suppliedKeys.length) return null
  return { raw: row.value, updatedAt: row.updated_at ?? null, methods: parsed.methods, kindsRaw: kindsRow?.value ?? null }
}

function paymentSummaryMatches(raw: unknown, source: string): { matches: number; split: boolean } {
  const tokens = String(raw ?? '').split('+').map((part) => part.trim()).filter(Boolean)
  return {
    matches: tokens.filter((token) => paymentMethodKey(token) === source).length,
    split: tokens.length > 1,
  }
}

function malformedPaymentDetails(raw: unknown): boolean {
  if (raw == null || String(raw).trim() === '') return false
  let parsed: unknown
  try { parsed = JSON.parse(String(raw)) } catch { return true }
  if (!Array.isArray(parsed)) return true
  return parsed.some((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return true
    const detail = entry as Record<string, unknown>
    if (!validMethodName(detail.method)) return true
    return ['amount_usd', 'amount_khr'].some((field) => {
      const value = detail[field]
      if (value == null || value === '') return false
      if (!['number', 'string'].includes(typeof value)) return true
      if (typeof value === 'string') {
        const text = value.trim()
        if (!text) return false
        try {
          const parsed = JSON.parse(`[${text}]`)
          if (!Array.isArray(parsed) || typeof parsed[0] !== 'number') return true
        } catch { return true }
      }
      const numeric = Number(value)
      return !Number.isFinite(numeric) || numeric < 0
    })
  })
}

/** A rename keeps the drawer kind (cash to cash, or non-cash to non-cash): the exchange refund credit is then the same method under a new name. */
function renameKeepsDrawerKind(setting: PaymentMethodSettingSnapshot, from: string, to: string): boolean {
  const kinds = parsePaymentMethodKinds(setting.kindsRaw)
  return resolvePaymentMethodKind(from, kinds) === resolvePaymentMethodKind(to, kinds)
}

/**
 * Before 1 Jan 2027 a rename stored no kind, so a cash method given a name like "Till" has read as not cash since. True when the audit log shows that this
 * name, whose kind was never stored, was given to a cash method, and it now gets a name that is cash again. A merge into a name already in the list proves nothing.
 */
async function renamedFromCash(env: Env, setting: PaymentMethodSettingSnapshot, from: string, to: string): Promise<boolean> {
  const kinds = parsePaymentMethodKinds(setting.kindsRaw)
  if (kinds[paymentMethodKey(from)] || renameKeepsDrawerKind(setting, from, to) || !isCashPaymentMethod(to, kinds)) return false
  const rows = await getDb(env).prepare("SELECT details FROM audit_logs WHERE entity='payment_method' AND action='replace' ORDER BY id DESC").all<{ details: string }>()
  // Back to the oldest name, which says what the method was; a rename that noted the kind settles it sooner.
  let name = paymentMethodKey(from), renamed = false
  for (const row of rows) {
    let rename: { from?: unknown; to?: unknown; kind?: unknown; configuredBefore?: unknown }
    try { rename = JSON.parse(row.details) || {} } catch { continue }
    const given = paymentMethodKey(rename.to) === name
    if (given === (paymentMethodKey(rename.from) === name)) continue
    if (given && rename.kind) return rename.kind === 'cash'
    // Given away since, or in the list already: the method began under this name.
    if (!given || !Array.isArray(rename.configuredBefore) || rename.configuredBefore.some((method) => paymentMethodKey(method) === name)) break
    name = paymentMethodKey(rename.from)
    renamed = true
  }
  return renamed && isCashPaymentMethod(name)
}

/**
 * Past sales are judged by the name of their method, so a rename into a method of the other drawer kind would move their money between drawer and bank,
 * in closed shifts too. Where the new name is in use (in the list or on a sale) it is refused; where it is free it takes over the kind (kindsAfterRename).
 */
function renameKindRefusal(setting: PaymentMethodSettingSnapshot, from: string, to: string, usedBySales: boolean, wasCash: boolean) {
  const target = paymentMethodKey(to)
  if (wasCash || paymentMethodKey(from) === target || renameKeepsDrawerKind(setting, from, to)) return null
  if (!usedBySales && !setting.methods.some((method) => paymentMethodKey(method) === target)) return null
  return { error: 'Cash cannot be merged with a method that is not cash: use the right one for new sales, past sales keep theirs.', code: 'payment_method_kind_differs' }
}

/**
 * The stored kinds after an allowed rename, or null when they stay. A new name of the other kind takes the old kind along when past sales take the name, or
 * when the kind was stored. A name that no sale keeps loses its stored kind, so a method added under it later starts clean.
 * A kind that was never stored is a guess: a new name that is cash decides when the method was cash before, or when the shop lists no cash method at all.
 */
function kindsAfterRename(setting: PaymentMethodSettingSnapshot, from: string, to: string, linked: boolean, wasCash: boolean): string | null {
  const source = paymentMethodKey(from), target = paymentMethodKey(to)
  const before = parsePaymentMethodKinds(setting.kindsRaw)
  if (source === target || (!linked && !before[source])) return null
  const after = { ...before }
  if (linked) delete after[source]
  const nameDecides = !before[source] && isCashPaymentMethod(to, before) && (wasCash || !hasConfiguredCashMethod(setting.methods, before))
  if (!nameDecides && !renameKeepsDrawerKind(setting, from, to)) after[target] = resolvePaymentMethodKind(from, before)
  return JSON.stringify(after) === JSON.stringify(before) ? null : JSON.stringify(after)
}

async function loadPaymentMethodCandidates(
  env: Env,
  from: string,
  to: string,
  renameCredits: boolean,
): Promise<PaymentMethodImpactSummary> {
  const db = getDb(env)
  const source = paymentMethodKey(from)
  const target = paymentMethodKey(to)
  const sourceVariants = new Set<string>([from])
  const identityVariants = new Set<string>([from, to])
  const summary: PaymentMethodImpactSummary = {
    candidateCount: 0,
    linkedSales: 0,
    linkedDetails: 0,
    summaryMatches: 0,
    splitSummarySales: 0,
    malformedSales: 0,
    malformedSaleIds: [],
    sourceVariants: [],
    identityVariants: [],
    variantLimitExceeded: false,
    targetUsed: false,
  }
  // One D1 call per page (planTier.ts paymentMethodScanPageSize). Keyset on the
  // unique sales.id, so a page edge never splits a sale; only the three columns
  // the classification below reads. A sale written between pages is caught by
  // the replace route's revision-sum guard, snapshotted before this scan.
  const pageSize = getPlanLimits(env).paymentMethodScanPageSize
  let afterId = 0
  for (;;) {
    const rows = await db.prepare(`
      SELECT id,payment_method,payment_details FROM sales
      WHERE id>@afterId
      ORDER BY id LIMIT @pageSize
    `).all<PaymentMethodSaleRow>({ afterId, pageSize })
    if (!rows.length) break
    for (const row of rows) {
      const malformed = malformedPaymentDetails(row.payment_details)
      const labels = String(row.payment_method ?? '').split('+').map((part) => part.trim()).filter(Boolean)
      // PAYMENT_METHOD_CREDIT_ONLY_SQL, restated for the preview.
      let creditOnly = false
      if (!malformed && row.payment_details != null && String(row.payment_details).trim()) {
        const parsed = JSON.parse(String(row.payment_details)) as Array<Record<string, unknown>>
        for (const detail of parsed) labels.push(String(detail.method ?? '').trim())
        const sourceRows = Array.isArray(parsed) ? parsed.filter((detail) => paymentMethodKey(String(detail.method ?? '').trim()) === source) : []
        creditOnly = !renameCredits && Array.isArray(parsed) && parsed.length > 0 && sourceRows.length > 0 && sourceRows.every((detail) => detail.refund_credit === true)
      }
      let sourceMatched = false
      for (const label of labels) {
        const key = paymentMethodKey(label)
        if (key === source) {
          identityVariants.add(label)
          if (label !== to) {
            sourceMatched = true
            sourceVariants.add(label)
          }
        } else if (key === target) {
          summary.targetUsed = true
          identityVariants.add(label)
        }
      }
      if (sourceVariants.size > PAYMENT_METHOD_VARIANT_LIMIT || identityVariants.size > PAYMENT_METHOD_VARIANT_LIMIT) {
        summary.variantLimitExceeded = true
      }
      if (malformed) {
        if (sourceMatched || String(row.payment_details ?? '').toLocaleLowerCase('en-US').includes(source)) {
          summary.candidateCount += 1
          summary.malformedSales += 1
          if (summary.malformedSaleIds.length < 20) summary.malformedSaleIds.push(Number(row.id))
        }
        continue
      }
      const renamed = renameSalePaymentMethod(row.payment_method, row.payment_details, from, to, renameCredits)
      if (!renamed.ok) {
        if (renamed.relevant) {
          summary.candidateCount += 1
          summary.malformedSales += 1
          if (summary.malformedSaleIds.length < 20) summary.malformedSaleIds.push(Number(row.id))
        }
        continue
      }
      if (!sourceMatched || creditOnly) continue
      summary.candidateCount += 1
      if (!renamed.changed) continue
      const currentSummary = paymentSummaryMatches(row.payment_method, source)
      summary.linkedSales += 1
      summary.linkedDetails += renamed.detailMatches
      summary.summaryMatches += currentSummary.matches
      if (currentSummary.matches > 0 && currentSummary.split) summary.splitSummarySales += 1
    }
    afterId = Number(rows[rows.length - 1].id)
    if (rows.length < pageSize) break
  }
  summary.sourceVariants = [...sourceVariants]
  summary.identityVariants = [...identityVariants]
  return summary
}

/**
 * Methods that sales already use but Settings does not list (a read; the POST below is the write). Read from the summary column, except that a sale
 * carrying an exchange refund credit contributes its other rows' methods, so a renamed-away credit method is never offered back. One scan of sales.
 */
const USED_PAYMENT_METHODS_SQL = `
  SELECT DISTINCT method AS payment_method FROM (
    SELECT CASE WHEN s.has_credit=1 THEN trim(json_extract(detail.value,'$.method')) ELSE s.payment_method END AS method
    FROM (
      SELECT payment_method,payment_details,
        CASE WHEN payment_details LIKE '%refund_credit%' AND json_valid(payment_details) AND json_type(payment_details)='array' THEN 1 ELSE 0 END AS has_credit
      FROM sales
    ) s
    LEFT JOIN json_each(CASE WHEN s.has_credit=1 THEN s.payment_details ELSE '[]' END) detail
      ON json_type(detail.value)='object' AND json_extract(detail.value,'$.refund_credit') IS NOT 1 AND json_type(detail.value,'$.method')='text'
  ) WHERE method IS NOT NULL AND trim(method)!=''
`

app.get('/payment-methods/unregistered', async (c) => {
  const denied = denyUnlessPaymentMethodRead(c)
  if (denied) return denied
  const rows = await getDb(c.env).prepare(USED_PAYMENT_METHODS_SQL).all<{ payment_method: string }>()
  const configured = parseConfiguredMethods((await getDb(c.env).prepare("SELECT value FROM settings WHERE key = 'pos_payment_methods'").get<{ value: string }>())?.value)
  const used = rows.flatMap((row) => saleMethodsUsed({ payment_method: row.payment_method }))
  const merged = mergePaymentMethods(configured, used)
  return c.json({ configured, missing: merged.added, missing_count: merged.added.length })
})

app.post('/payment-methods/backfill', async (c) => {
  const denied = denyUnlessPaymentMethodPermission(c)
  if (denied) return denied
  const user = c.get('user')
  const db = getDb(c.env)
  const rows = await db.prepare(USED_PAYMENT_METHODS_SQL).all<{ payment_method: string }>()
  const configured = parseConfiguredMethods((await db.prepare("SELECT value FROM settings WHERE key = 'pos_payment_methods'").get<{ value: string }>())?.value)
  const merged = mergePaymentMethods(configured, rows.flatMap((row) => saleMethodsUsed({ payment_method: row.payment_method })))
  if (!merged.changed) return c.json({ methods: merged.methods, added: [] })
  await db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES ('pos_payment_methods', @value, CURRENT_TIMESTAMP)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
  ).run({ value: JSON.stringify(merged.methods) })
  // Sibling of the rename below: the configured list before and after the
  // backfill, in the columns the Audit Log's diff actually reads.
  await audit(c.env, user?.id ?? null, actorSnapshot(user), 'update', 'settings', 'pos_payment_methods', {
    action: 'payment_methods_backfill',
    added: merged.added,
  }, changedFields({ configured_methods: configured }, { configured_methods: merged.methods }))
  await bumpVersions(c.env, ['settings', 'sales'])
  return c.json({ methods: merged.methods, added: merged.added })
})

// Preview and exact replacement for configured payment methods. Report/audit
// evidence is explicit: linked mode updates the live sales reporting dimension
// and itemized tender JSON, while audit logs remain immutable.
app.get('/payment-methods/impact', async (c) => {
  const denied = denyUnlessPaymentMethodRead(c)
  if (denied) return denied
  const from = String(c.req.query('from') || '').trim()
  const to = String(c.req.query('to') || '').trim()
  if (!from || !to || from.length > MAX_METHOD_LENGTH || to.length > MAX_METHOD_LENGTH) {
    return c.json({ error: `Source and target payment methods are required and must be at most ${MAX_METHOD_LENGTH} characters.` }, 400)
  }
  if (from === to) return c.json({ error: 'Source and target payment methods are already identical.' }, 400)
  const setting = await loadPaymentMethodSetting(c.env)
  if (!setting) {
    return c.json({ error: 'Configured payment methods are unreadable. Repair them before renaming a method.', code: 'invalid_payment_methods_setting' }, 409)
  }
  const impact = await loadPaymentMethodCandidates(c.env, from, to, true)
  if (impact.variantLimitExceeded) {
    return c.json({ error: 'Too many distinct historical spellings match this payment method. Repair the labels before renaming it.', code: 'payment_method_variant_limit' }, 409)
  }
  const wasCash = await renamedFromCash(c.env, setting, from, to)
  const kindRefused = renameKindRefusal(setting, from, to, impact.targetUsed, wasCash)
  if (kindRefused) return c.json(kindRefused, 409)
  const refunds = Number((await getDb(c.env).prepare(`SELECT ${REFUND_RENAME_COUNT_SQL} AS refunds`).get<{ refunds: number }>({ from, target: to }))?.refunds || 0)
  const sourceKey = paymentMethodKey(from)
  const targetKey = paymentMethodKey(to)
  return c.json({
    from,
    to,
    configured: setting.methods.some((method) => paymentMethodKey(method) === sourceKey),
    configured_methods: setting.methods,
    target_exists: setting.methods.some((method) => paymentMethodKey(method) === targetKey),
    settings_updated_at: setting.updatedAt,
    live_snapshots: {
      sales: impact.linkedSales,
      payment_detail_lines: impact.linkedDetails,
      summary_matches: impact.summaryMatches,
      split_summary_sales: impact.splitSummarySales,
      malformed_sales: impact.malformedSales,
      refunds,
    },
    malformed_sale_ids: impact.malformedSaleIds,
    linked_records: impact.linkedSales + impact.linkedDetails + refunds,
    historical_snapshots_preserved: ['audit_logs', 'action history payloads'],
  })
})

app.post('/payment-methods/replace', async (c) => {
  const denied = denyUnlessPaymentMethodPermission(c)
  if (denied) return denied
  const user = c.get('user')
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>))
  const from = String(body.from || '').trim()
  const to = String(body.to || '').trim()
  if (body.scope !== 'linked' && body.scope !== 'settings_only') return c.json({ error: 'Choose whether linked sales should be updated.' }, 400)
  const scope = body.scope
  if (!from || !to || from.length > MAX_METHOD_LENGTH || to.length > MAX_METHOD_LENGTH) {
    return c.json({ error: `Source and target payment methods are required and must be at most ${MAX_METHOD_LENGTH} characters.` }, 400)
  }
  if (from === to) return c.json({ error: 'Source and target payment methods are already identical.' }, 400)
  // Rewriting the method on every linked sale is a bulk edit of money records,
  // so it asks for the caller's current password, as the other destructive
  // routes (lib/destructiveStepUp.ts). A settings-only rename touches the
  // configured list alone, which the ordinary settings save already allows.
  // After the cheap validation, before any read of sales or any write.
  if (scope === 'linked') {
    const { denyUnlessCurrentPassword } = await import('../lib/destructiveStepUp')
    const passwordDenied = await denyUnlessCurrentPassword(c, body, 403)
    if (passwordDenied) return passwordDenied
  }
  const fromKey = normalizeReferenceName(from)
  const toKey = normalizeReferenceName(to)
  if (fromKey === toKey && scope !== 'linked') {
    return c.json({ error: 'A spelling-only rename must update linked sales at the same time.', code: 'linked_rename_required' }, 409)
  }
  const setting = await loadPaymentMethodSetting(c.env)
  if (!setting) {
    return c.json({ error: 'Configured payment methods are unreadable. Repair them before renaming a method.', code: 'invalid_payment_methods_setting' }, 409)
  }
  const expectedUpdatedAt = getExpectedUpdatedAt(body)
  if (expectedUpdatedAt && expectedUpdatedAt !== setting.updatedAt) {
    return c.json({
      error: 'Payment methods changed after this review. Refresh and try again.',
      code: 'write_conflict',
      conflict: true,
      expectedUpdatedAt,
      actualUpdatedAt: setting.updatedAt,
      current: { updated_at: setting.updatedAt, configured_methods: setting.methods },
    }, 409)
  }
  if (!setting.methods.some((method) => paymentMethodKey(method) === fromKey)) {
    return c.json({
      error: 'The source payment method is no longer configured. Refresh and review the rename again.',
      code: 'write_conflict',
      conflict: true,
      current: { updated_at: setting.updatedAt, configured_methods: setting.methods },
    }, 409)
  }
  const next: string[] = []
  const seen = new Set<string>()
  for (const method of setting.methods) {
    const keyBefore = normalizeReferenceName(method)
    const replaced = keyBefore === fromKey || keyBefore === toKey ? to : method
    const key = normalizeReferenceName(replaced)
    if (!key || seen.has(key)) continue
    seen.add(key)
    next.push(replaced)
  }
  if (!seen.has(toKey)) next.push(to)
  if (!next.length || next.length > MAX_CONFIGURED_METHODS) {
    return c.json({ error: 'The resulting payment-method list is invalid.', code: 'invalid_payment_methods_setting' }, 400)
  }
  const db = getDb(c.env)
  // Snapshot the monotonic sale revision total before the paged scan. Any
  // sale inserted or edited while the scan is running must invalidate the
  // batch; taking this snapshot afterwards could accidentally bless a row
  // that the scan never observed.
  const saleRevisionRow = scope === 'linked'
    ? await db.prepare('SELECT COALESCE(SUM(revision),0) AS revision_sum FROM sale_write_revisions').get<{ revision_sum: number }>()
    : null
  const expectedSaleRevisionSum = Number(saleRevisionRow?.revision_sum || 0)
  const impact = await loadPaymentMethodCandidates(c.env, from, to, true)
  if (impact.variantLimitExceeded) {
    return c.json({ error: 'Too many distinct historical spellings match this payment method. Repair the labels before renaming it.', code: 'payment_method_variant_limit' }, 409)
  }
  const wasCash = await renamedFromCash(c.env, setting, from, to)
  const kindRefused = renameKindRefusal(setting, from, to, impact.targetUsed, wasCash)
  if (kindRefused) return c.json(kindRefused, 409)
  if (scope === 'linked' && impact.malformedSales > 0) {
    return c.json({
      error: `${impact.malformedSales} linked sale${impact.malformedSales === 1 ? '' : 's'} have unreadable payment allocations. Repair them before renaming this method.`,
      code: 'malformed_payment_details',
      malformed_sales: impact.malformedSales,
      malformed_sale_ids: impact.malformedSaleIds,
    }, 409)
  }

  const stamp = new Date().toISOString()
  const operationId = crypto.randomUUID()
  const nextRaw = JSON.stringify(next)
  const renameCredits = 1
  const nextKinds = kindsAfterRename(setting, from, to, scope === 'linked', wasCash)
  const sourceVariants = JSON.stringify(impact.sourceVariants)
  const identityVariants = JSON.stringify(impact.identityVariants)
  // The configured-methods before/after already existed, but only nested in
  // `details`, where the Audit Log's Field | Before | After renderer never
  // looks. `details` keeps its exact shape for existing consumers; the same
  // pair is also written to old_value/new_value.
  const paymentMethodChange = auditChangeColumns(changedFields(
    { payment_method: from, configured_methods: setting.methods },
    { payment_method: to, configured_methods: next },
  ))
  const auditDetails = {
    action: 'payment_method_replace',
    operationId,
    from,
    to,
    scope,
    kind: resolvePaymentMethodKind(to, parsePaymentMethodKinds(nextKinds ?? setting.kindsRaw)),
    configuredBefore: setting.methods,
    configuredAfter: next,
  }
  const statements: Array<{ sql: string; params: Record<string, unknown> }> = [
    { sql: 'DELETE FROM sale_mutation_guards', params: {} },
    {
      sql: `INSERT INTO sale_mutation_guards(id,guard_value)
            SELECT 1,CASE WHEN
              EXISTS(SELECT 1 FROM settings WHERE key='pos_payment_methods' AND value=@expectedRaw)
              AND (SELECT value FROM settings WHERE key='${PAYMENT_METHOD_KINDS_SETTING}') IS @expectedKinds
              ${scope === 'linked' ? `AND COALESCE((SELECT SUM(revision) FROM sale_write_revisions),0)=@expectedSaleRevisionSum
              AND NOT EXISTS(SELECT 1 FROM sales s WHERE ${PAYMENT_METHOD_MALFORMED_RELEVANT_SQL})` : ''}
            THEN 1 ELSE 0 END`,
      params: { expectedRaw: setting.raw, expectedKinds: setting.kindsRaw, expectedSaleRevisionSum, sourceVariants, identityVariants, renameCredits },
    },
    {
      sql: `INSERT INTO audit_logs(user_id,user_name,action,entity,entity_id,details,table_name,record_id,old_value,new_value,device_name,device_tz,created_at)
            SELECT @userId,@userName,'replace','payment_method',@operationId,
              json_set(@details,'$.linkedRefunds',${scope === 'linked' ? REFUND_RENAME_COUNT_SQL : '0'},'$.linkedSales',${scope === 'linked' ? `(SELECT COUNT(*) FROM sales s WHERE ${PAYMENT_METHOD_RENAME_WHERE})` : '0'},
                '$.linkedDetails',${scope === 'linked' ? `(SELECT COUNT(*) FROM sales s,json_each(CASE WHEN json_valid(s.payment_details) AND json_type(s.payment_details)='array' THEN s.payment_details ELSE '[]' END) detail WHERE trim(COALESCE(json_extract(detail.value,'$.method'),'')) IN (SELECT CAST(value AS TEXT) FROM json_each(@sourceVariants)) ${REFUND_CREDIT_UNTOUCHED_SQL})` : '0'}),
              'payment_method',@operationId,@old_value,@new_value,
              ${requestDeviceColumnSql('@userId', 'device_name', '(SELECT device_name FROM user_sessions WHERE user_id=@userId AND revoked_at IS NULL ORDER BY last_seen_at DESC,id DESC LIMIT 1)')},
              ${requestDeviceColumnSql('@userId', 'device_tz', '(SELECT device_tz FROM user_sessions WHERE user_id=@userId AND revoked_at IS NULL ORDER BY last_seen_at DESC,id DESC LIMIT 1)')},
              @stamp`,
      params: { userId: user?.id ?? null, userName: actorSnapshot(user), operationId, details: JSON.stringify(auditDetails), sourceVariants, identityVariants, renameCredits, from, target: to, stamp, ...paymentMethodChange, ...requestDeviceParams() },
    },
    {
      sql: `INSERT INTO settings(key,value,updated_at) VALUES('pos_payment_methods',@value,@stamp)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`,
      params: { value: nextRaw, stamp },
    },
  ]
  if (nextKinds !== null) {
    statements.push({
      sql: `INSERT INTO settings(key,value,updated_at) VALUES('${PAYMENT_METHOD_KINDS_SETTING}',@value,@stamp)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`,
      params: { value: nextKinds, stamp },
    })
  }
  if (scope === 'linked') {
    statements.push({
      sql: `UPDATE sales AS s SET
              payment_method=${PAYMENT_METHOD_RENAMED_SUMMARY_SQL},
              payment_details=CASE WHEN ${VALID_PAYMENT_DETAILS_SQL} THEN ${PAYMENT_DETAILS_RENAME_SQL} ELSE s.payment_details END,
              search_normalized=${PAYMENT_METHOD_SEARCH_SQL},
              updated_at=@stamp
            WHERE ${PAYMENT_METHOD_RENAME_WHERE}`,
      params: { sourceVariants, identityVariants, renameCredits, target: to, stamp },
    }, { sql: REFUND_RENAME_SQL, params: { from, target: to, stamp } })
  }
  statements.push({ sql: 'DELETE FROM sale_mutation_guards', params: {} })
  try {
    await db.batch(statements)
  } catch (error) {
    if (/guard_value/i.test(String(error))) {
      return c.json({ error: 'Payment methods or linked sales changed during the rename. Refresh and try again.', code: 'write_conflict', conflict: true }, 409)
    }
    throw error
  }
  const auditRow = await db.prepare('SELECT details FROM audit_logs WHERE entity_id=@operationId AND entity=\'payment_method\'').get<{ details: string }>({ operationId })
  let committedCounts = { linkedSales: scope === 'linked' ? impact.linkedSales : 0, linkedDetails: scope === 'linked' ? impact.linkedDetails : 0, linkedRefunds: 0 }
  try {
    const parsed = JSON.parse(auditRow?.details || '{}') as { linkedSales?: number; linkedDetails?: number; linkedRefunds?: number }
    committedCounts = { linkedSales: Number(parsed.linkedSales || 0), linkedDetails: Number(parsed.linkedDetails || 0), linkedRefunds: Number(parsed.linkedRefunds || 0) }
  } catch { /* the committed audit row remains the authoritative evidence */ }
  await bumpVersions(c.env, ['settings', 'sales', 'returns'])
  c.executionCtx.waitUntil(broadcast(c.env, 'settings', { action: 'payment_method_replace', from, to, scope }))
  return c.json({ success: true, methods: next, scope, ...committedCounts, settings_updated_at: stamp })
})

// Customer-portal content buckets (Part 557 slice 8): the storefront editor is
// broken into per-area grants so a role (e.g. an employee) can be given exactly
// the areas it should manage. Posts/FAQ/About each get their own key; every
// OTHER customer_portal_* key (branding, theme, catalog display, social, AI,
// maps, translations, publish, loyalty, submissions) falls under the catch-all
// `customer_portal` "portal config" grant. Each bucket is its own grant: the broad
// `settings` grant no longer satisfies them (migration 0270 wrote each bucket for every
// Settings Full holder, so no existing Settings admin regressed).
const PORTAL_POSTS_KEYS = new Set([
  'customer_portal_promo_items',
  'customer_portal_promotions_title',
  'customer_portal_promotions_intro',
  'customer_portal_show_promotions',
])
const PORTAL_FAQ_KEYS = new Set([
  'customer_portal_faq_items',
  'customer_portal_faq_title',
  'customer_portal_show_faq',
])
const PORTAL_ABOUT_KEYS = new Set([
  'customer_portal_about_title',
  'customer_portal_about_content',
  'customer_portal_about_blocks',
  'customer_portal_show_about',
  'customer_portal_about_image',
  'customer_portal_about_image_alt',
])

export function settingsBucketPermissionFor(key: string): string | null {
  if (BUSINESS_IDENTITY_KEYS.has(key)) return 'business_identity'
  if (SALES_POLICY_KEYS.has(key)) return 'sales_policy'
  if (RECEIPT_SETTINGS_KEYS.has(key)) return 'receipt_settings'
  if (PORTAL_POSTS_KEYS.has(key)) return 'portal_posts'
  if (PORTAL_FAQ_KEYS.has(key)) return 'portal_faq'
  if (PORTAL_ABOUT_KEYS.has(key)) return 'portal_about'
  // Every remaining storefront-editor key is "portal config".
  if (key.startsWith('customer_portal_')) return 'customer_portal'
  return null
}

// Human labels for the bucket error message, so a rejected save names the exact
// grant the caller is missing rather than a bare permission key.
const SETTINGS_BUCKET_LABELS: Record<string, string> = {
  business_identity: 'Business identity',
  sales_policy: 'Sales policy',
  receipt_settings: 'Receipt settings',
  portal_posts: 'Manage portal posts',
  portal_faq: 'Manage portal FAQ',
  portal_about: 'Manage portal About',
  customer_portal: 'Manage portal config',
}

// The 403 text for the first key the user may not save, or null when every
// key is allowed. A bucket key needs its own grant; `settings` Full does not stand in for it.
export function settingsPermissionRefusal(user: SessionUser, keys: string[]): string | null {
  const missing = keys.find((key) => {
    const bucket = settingsBucketPermissionFor(key)
    if (bucket) return !hasPermission(user, bucket)
    return !hasPermission(user, 'settings')
  })
  if (!missing) return null
  const bucket = settingsBucketPermissionFor(missing)
  return bucket
    ? `You do not have permission to change "${missing}" (requires ${SETTINGS_BUCKET_LABELS[bucket] || bucket} access).`
    : 'You do not have permission to perform this action'
}

// Section 4 (2026-09-02 RC): the receipt's "Text contrast" setting
// (Normal | Maximum black) lives inside the opaque receipt_template JSON
// blob, same as font family/size/alignment/etc. Every other template field
// is untouched here -- the frontend already merges it against its own
// defaults (receiptAppliedConfig.ts's normalizeReceiptTemplate) and this
// route otherwise just stores whatever JSON string the client sent, like
// every other settings key. text_contrast gets its own server-side guard
// because an invalid value here would change how EVERY future receipt
// renders (all-black vs normal), not just redraw one widget, so it is
// enum-validated on write rather than trusted like the rest of the blob.
// Anything other than the literal 'maximum' resolves to the 'normal'
// default. Mirrors frontend/src/utils/receiptTextContrast.ts's
// normalizeReceiptTextContrast -- duplicated rather than imported because
// the Worker and the frontend are separate packages (cloudflare/tsconfig.json
// only includes "src"; there is no cross-package import path).
function sanitizeReceiptTemplateValue(raw: unknown): string {
  const asString = typeof raw === 'string' ? raw : JSON.stringify(raw)
  let parsed: Record<string, unknown>
  try {
    const candidate = JSON.parse(asString)
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return asString
    parsed = candidate as Record<string, unknown>
  } catch {
    // Malformed JSON is preserved as-is (same "never guess at unparsable
    // legacy data" stance the rest of this file takes), not discarded.
    return asString
  }
  parsed.text_contrast = parsed.text_contrast === 'maximum' ? 'maximum' : 'normal'
  return JSON.stringify(parsed)
}

// Same stance as sanitizeReceiptTemplateValue above, and for the same reason:
// pageSizeMode decides whether every future continuous-roll print gets an
// explicit `@page size` at all (see frontend/src/utils/printReceipt.ts). An
// invalid value here would silently misprint every receipt from then on, so
// it is enum-validated on write instead of trusted like the rest of the
// receipt_print_settings blob. Mirrors
// frontend/src/utils/receiptAppliedConfig.ts's normalizeReceiptPrintSettings
// -- duplicated rather than imported for the same cross-package reason as
// sanitizeReceiptTemplateValue.
//
// 2026-09-16 (owner report + two Chrome print-dialog photos): 'driver-forms'
// added as the DEFAULT fallback (was 'measured') -- a saved blob with no
// pageSizeMode, or an unrecognized one, now resolves to printing on the
// printer's own paper instead of repeating the measured/driver width
// mismatch the owner photographed.
const RECEIPT_PAGE_SIZE_MODES = new Set(['measured', 'fixed', 'driver', 'auto-longest', 'driver-forms'])
// The owner's photographed Chrome dialog for their 72mm-head printer.
// Mirrors frontend/src/utils/receiptAppliedConfig.ts's
// DEFAULT_DRIVER_FORM_WIDTH_MM.
const DEFAULT_DRIVER_FORM_WIDTH_MM = 72
function sanitizeReceiptPrintSettingsValue(raw: unknown): string {
  const asString = typeof raw === 'string' ? raw : JSON.stringify(raw)
  let parsed: Record<string, unknown>
  try {
    const candidate = JSON.parse(asString)
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return asString
    parsed = candidate as Record<string, unknown>
  } catch {
    // Malformed JSON is preserved as-is, same "never guess at unparsable
    // legacy data" stance as the rest of this file.
    return asString
  }
  parsed.pageSizeMode = RECEIPT_PAGE_SIZE_MODES.has(String(parsed.pageSizeMode)) ? String(parsed.pageSizeMode) : 'driver-forms'
  const fixedLength = Number.parseFloat(String(parsed.fixedPageLengthMm ?? ''))
  parsed.fixedPageLengthMm = Number.isFinite(fixedLength) && fixedLength > 0 ? String(fixedLength) : '100'
  const formWidth = Number.parseFloat(String(parsed.driverFormWidthMm ?? ''))
  parsed.driverFormWidthMm = Number.isFinite(formWidth) && formWidth > 0 ? String(formWidth) : String(DEFAULT_DRIVER_FORM_WIDTH_MM)
  // Retired 2026-09-23: driver-forms sends no @page size, so no form height
  // is ever picked; a list an older client still sends is dropped on save.
  delete parsed.driverFormHeightsMm
  return JSON.stringify(parsed)
}

const PORTAL_LANGUAGE_KEY = 'customer_portal_language'
const PORTAL_TRANSLATIONS_KEY = 'customer_portal_translations'

// A language stored before the English/Khmer decision comes back unchanged from the editor; it already publishes as automatic.
function portalLanguageForWrite(stored: string | undefined, sent: unknown): string | null {
  const language = portalLanguageSetting(sent)
  if (language) return language
  return sent === stored ? AUTOMATIC_PORTAL_LANGUAGE : null
}

app.post('/', async (c) => {
  const user = c.get('user')
  const body = await c.req.json<Record<string, unknown>>()
  const keptAsStored = keepUnclearedBlankSettings(body)
  const attemptedKeys = Object.keys(body).filter((key) => !METADATA_KEYS.has(key))
  if (attemptedKeys.length === 0) {
    // Only unrequested blanks were sent: nothing to write, nothing changed.
    // The answer carries updatedAt, so it needs the grant a real save of
    // those keys needs.
    if (keptAsStored.length) {
      const refused = settingsPermissionRefusal(user, keptAsStored)
      if (refused) return c.json({ error: refused }, 403)
      return c.json({ updatedAt: await getSettingsUpdatedAt(c.env), keys: [] })
    }
    return c.json({ error: 'No settings provided' }, 400)
  }

  // Dedicated settings carry their own permission, validation, optimistic
  // concurrency, and audit contract. Reject every case/whitespace alias here,
  // before permission-specific lookups or conflict reads can expose the raw
  // row through currentSettings. Sync's settings.update alias reaches this
  // same handler, so it cannot bypass the dedicated POS endpoint either.
  const dedicatedKey = attemptedKeys.find(isDedicatedEndpointSettingKey)
  if (dedicatedKey) {
    return c.json({
      error: `"${dedicatedKey}" must be changed through its dedicated endpoint.`,
      code: 'dedicated_setting_endpoint_required',
    }, 400)
  }

  // System-owned rows (cron state, *_last_run stamps) are written only by the
  // Worker's cron code, directly. GET never returns them, so a genuine form
  // cannot carry one back: refuse for everyone, administrators included.
  const systemOwnedKey = attemptedKeys.find(isSystemOwnedSettingKey)
  if (systemOwnedKey) {
    return c.json({
      error: 'That setting is maintained by the system and cannot be changed.',
      code: 'system_owned_setting',
    }, 403)
  }

  // No shortcuts on writes: this is an all-or-nothing check across every
  // key in the request, not a silent per-key partial apply -- a save that
  // includes one field the caller can't touch is rejected outright, named
  // by permission bucket, matching the app's own "no silent partial
  // writes" standard elsewhere. A key with its own bucket permission
  // (`business_identity`/`sales_policy`/receipt/portal buckets) needs exactly that grant
  // (the `settings` grant implies none of them since migration 0270 wrote each one out
  // explicitly). A key with no bucket requires plain `settings`.
  const permissionRefusal = settingsPermissionRefusal(user, attemptedKeys)
  if (permissionRefusal) return c.json({ error: permissionRefusal }, 403)

  // What the client sent, as text, before any normalisation below: the
  // answer names every key the Worker stored differently from this.
  const sentAsText: Record<string, string> = {}
  for (const key of attemptedKeys) {
    const raw = body[key]
    sentAsText[key] = typeof raw === 'string' ? raw : JSON.stringify(raw)
  }
  // The one read every check below shares (see loadStoredSettingRows).
  const stored = await loadStoredSettingRows(c.env, attemptedKeys)
  await keepHiddenContactValues(body, (key) => stored.get(key)?.value, async (keys) => {
    const switches = await loadStoredSettingRows(c.env, keys)
    return (key) => switches.get(key)?.value
  })

  // The website assistant's settings are not part of every plan. A form sends everything it loaded, so only a
  // CHANGED value is refused.
  const changesAssistant = attemptedKeys.some((key) => (
    key.trim().toLowerCase().startsWith('customer_portal_ai_') && (storedSettingValues(stored)[key] ?? '') !== sentAsText[key]
  ))
  const notInPlan = changesAssistant ? planGate(c, 'ai') : null
  if (notInPlan) return notInPlan

  // P1-3: routing, retention and credential rows (lib/settingsAdminKeys.ts)
  // need administrator control to CHANGE here. An unchanged value -- the
  // Settings form resending what it loaded -- is a no-op and stays allowed.
  if (!isAdminControlUser(user)) {
    const changedAdminOnlyKey = firstChangedAdminOnlySettingKey(attemptedKeys, storedSettingValues(stored), (key) => {
      const raw = body[key]
      return typeof raw === 'string' ? raw : JSON.stringify(raw)
    })
    if (changedAdminOnlyKey) {
      return c.json({
        error: `Only an administrator can change "${changedAdminOnlyKey}".`,
        code: 'admin_control_setting_required',
      }, 403)
    }
  }

  // The customers' Telegram sign-in goes on only with a connected bot that passed the try. Off is always possible.
  if (attemptedKeys.includes(TELEGRAM_SIGNIN_SWITCH_KEY) && sentAsText[TELEGRAM_SIGNIN_SWITCH_KEY] === 'true' && stored.get(TELEGRAM_SIGNIN_SWITCH_KEY)?.value !== 'true') {
    const proof = await loadStoredSettingRows(c.env, [TELEGRAM_TRIED_KEY, TELEGRAM_SIGNIN_BOT_KEY])
    const signinEnv = c.env as TelegramSigninEnv
    if (!proof.get(TELEGRAM_TRIED_KEY) || !telegramBotName(signinEnv, proof.get(TELEGRAM_SIGNIN_BOT_KEY)?.value) || !(await telegramSigninConfigured(signinEnv))) {
      return c.json({ error: 'Try Telegram sign-in first.', code: 'telegram_try_required' }, 409)
    }
  }

  // How long the audit trail lives is changed only through its own endpoint,
  // which asks for the current password; resending the stored value stays a no-op.
  // Every spelling in the request is checked, not the first: a case or whitespace
  // variant is never the stored key, so it is refused whatever it carries.
  const retentionKey = attemptedKeys
    .filter((key) => key.trim().toLowerCase() === AUDIT_LOG_RETENTION_KEY)
    .find((key) => key !== AUDIT_LOG_RETENTION_KEY || (storedSettingValues(stored)[key] ?? '') !== sentAsText[key])
  if (retentionKey) {
    return c.json({
      error: `"${retentionKey}" must be changed through its dedicated endpoint.`,
      code: 'dedicated_setting_endpoint_required',
    }, 400)
  }

  if (attemptedKeys.includes(DISCOUNT_LIMIT_SETTING)) {
    const text = sentAsText[DISCOUNT_LIMIT_SETTING].trim()
    if (text !== '' && !(Number(text) >= 0 && Number(text) <= 100)) {
      return c.json({ error: 'Enter a discount from 0 to 100 percent.', code: 'invalid_discount_limit' }, 400)
    }
  }

  // The website's accounts are one list. A changed list is checked and brings the older one-account fields along; a page from before the list
  // that changes one of those fields on its own is refused once a list exists (lib/portalSocialAccountsStore.ts).
  const accountsBefore = stored.get(SOCIAL_ACCOUNTS_KEY)?.value
  let accountRows: Record<string, string> | null = null
  let accountRowsBefore: Map<string, StoredSettingRow> | null = null
  if (attemptedKeys.includes(SOCIAL_ACCOUNTS_KEY)) {
    accountRowsBefore = new Map([...await loadStoredSettingRows(c.env, ACCOUNT_ROW_KEYS.filter((key) => !attemptedKeys.includes(key))), ...stored])
    const plan = planSocialAccountsWrite(body[SOCIAL_ACCOUNTS_KEY], (key) => accountRowsBefore?.get(key)?.value)
    if (plan.refusal) return c.json(plan.refusal.body, plan.refusal.status)
    accountRows = plan.values
    if (accountRows) Object.assign(body, accountRows)
    else body[SOCIAL_ACCOUNTS_KEY] = accountsBefore
  }
  const changedOldAccountKeys = accountRows ? [] : attemptedKeys.filter((key) => isOldAccountKey(key) && stored.get(key)?.value !== sentAsText[key] && stored.get(key)?.value !== body[key])
  if (changedOldAccountKeys.length) {
    const listIsStored = parseSocialAccounts((await loadStoredSettingRows(c.env, [SOCIAL_ACCOUNTS_KEY])).get(SOCIAL_ACCOUNTS_KEY)?.value) !== null
    const refusal = oldAccountFieldsRefusal(Object.fromEntries(changedOldAccountKeys.map((key) => [key, body[key]])), listIsStored)
    if (refusal) return c.json(refusal.body, refusal.status)
  }

  // Registered seller identity is displayed by the public portal only after
  // staff have supplied it. Keep these two values as deliberate plain text:
  // trim surrounding whitespace, allow an empty string to clear an unverified
  // value, and reject object/array coercion into JSON text.
  const invalidRegisteredIdentityKey = attemptedKeys.find((key) => (
    isRegisteredBusinessIdentityKey(key) && typeof body[key] !== 'string'
  ))
  if (invalidRegisteredIdentityKey) {
    return c.json({
      error: `"${invalidRegisteredIdentityKey}" must be plain text.`,
      code: 'invalid_business_identity_value',
    }, 400)
  }
  for (const key of attemptedKeys) {
    if (isRegisteredBusinessIdentityKey(key)) body[key] = (body[key] as string).trim()
  }

  // Every storefront visitor loads the About picture, so only this site's own upload is stored.
  if (attemptedKeys.includes('customer_portal_about_image')) {
    const raw = body.customer_portal_about_image
    const cleared = raw == null || (typeof raw === 'string' && !raw.trim())
    const uploadPath = cleared ? '' : normalizePortalUploadPath(raw)
    if (uploadPath === null) {
      return c.json({ error: 'The About picture must be a picture uploaded to this site.', code: 'invalid_about_image' }, 400)
    }
    body.customer_portal_about_image = uploadPath
  }
  if (attemptedKeys.includes('customer_portal_about_image_alt')) {
    body.customer_portal_about_image_alt = normalizePortalImageAlt(body.customer_portal_about_image_alt)
  }
  // The announcement bar is shown to every storefront visitor, so its text, link and days are checked here and
  // stored normalised. A save naming only one end of the day range reads the other end for the range check.
  if (attemptedKeys.some((key) => key.startsWith('customer_portal_announcement_'))) {
    const { start, end } = PORTAL_ANNOUNCEMENT_KEYS
    const missingDay = attemptedKeys.includes(start) === attemptedKeys.includes(end) ? null : (attemptedKeys.includes(start) ? end : start)
    const otherDay = missingDay ? await loadStoredSettingRows(c.env, [missingDay]) : stored
    const announcement = validatePortalAnnouncementWrite(body, (key) => stored.get(key)?.value ?? otherDay.get(key)?.value)
    if (!announcement.ok) return c.json({ error: announcement.error, code: announcement.code }, 400)
    Object.assign(body, announcement.values)
  }
  if (attemptedKeys.includes(PORTAL_LANGUAGE_KEY)) {
    const language = portalLanguageForWrite(stored.get(PORTAL_LANGUAGE_KEY)?.value, body[PORTAL_LANGUAGE_KEY])
    if (!language) {
      return c.json({ error: 'The website language must be English or Khmer.', code: 'invalid_portal_language' }, 400)
    }
    body[PORTAL_LANGUAGE_KEY] = language
  }
  if (attemptedKeys.includes(PORTAL_TRANSLATIONS_KEY)) {
    const sent = body[PORTAL_TRANSLATIONS_KEY]
    const translations = withoutOtherLanguageTranslations(typeof sent === 'string' ? sent : JSON.stringify(sent))
    const privateKey = privateTranslationKey(translations)
    if (privateKey) {
      return c.json({ error: `A translation entry cannot be named "${privateKey}". Rename it and save again.`, code: 'portal_translation_private_key', key: privateKey }, 400)
    }
    body[PORTAL_TRANSLATIONS_KEY] = translations
  }

  // The low-stock alert switch and its threshold decide what the WHOLE
  // catalog is coloured by (Dashboard card, Inventory/Products/Branches
  // badges and filters, the POS grid, the bell, the Telegram report), so
  // unlike most keys here they are validated on write instead of trusted.
  // Rejected, never clamped: a threshold quietly rounded or capped is how a
  // shop ends up alerting on a number nobody chose. The validated whole
  // number is also what makes lowStockThresholdSql safe to inline.
  const lowStockError = validateLowStockSettingsWrite(body)
  if (lowStockError) {
    return c.json({
      error: lowStockError === 'invalid_low_stock_threshold'
        ? `Low stock alert amount must be a whole number between 0 and ${MAX_LOW_STOCK_THRESHOLD}.`
        : lowStockError === 'invalid_low_stock_threshold_mode'
          ? 'Low stock alert scope must be "product" or "global".'
          : 'Low stock alert switch must be on or off.',
      code: lowStockError,
    }, 400)
  }

  // The Website Editor's own Low / Out of stock levels decide the storefront badges, the filter pills and what "hide out of stock" lists, so the Editor's
  // rule (empty, or a number from 0 up; CatalogPage.tsx websiteStockLevel) is enforced here too. Rejected, never clamped.
  const badStockLevelKey = invalidPortalStockLevelKey(body)
  if (badStockLevelKey) {
    return c.json({
      error: 'The website Low stock and No stock levels must be empty or a number from 0 up.',
      code: 'invalid_portal_stock_level',
      key: badStockLevelKey,
    }, 400)
  }

  if (attemptedKeys.includes('sale_amendment_window_minutes')) {
    const rawWindow = body.sale_amendment_window_minutes
    const parsedWindow = typeof rawWindow === 'number'
      ? rawWindow
      : Number(String(rawWindow ?? '').trim())
    if (!Number.isFinite(parsedWindow) || parsedWindow < 0 || parsedWindow > 525600 || !Number.isInteger(parsedWindow)) {
      return c.json({
        error: 'Sale edit window must be a whole number of minutes from 0 (always open) to 525600.',
        code: 'invalid_sale_amendment_window',
      }, 400)
    }
    body.sale_amendment_window_minutes = String(parsedWindow)
  }

  // Riel for one dollar: a whole number above 0. An empty change rate means the main one (frontend utils/exchangeRate.ts).
  for (const key of ['exchange_rate', 'change_exchange_rate']) {
    if (!attemptedKeys.includes(key)) continue
    const raw = String(body[key] ?? '').trim()
    if (!raw && key === 'change_exchange_rate') continue
    if (!/^\d+(\.0+)?$/.test(raw) || !(Number(raw) > 0)) {
      return c.json({ error: 'The exchange rate must be a whole number above 0. អត្រាប្តូរប្រាក់ត្រូវតែជាចំនួនគត់ធំជាង 0។', code: 'invalid_exchange_rate' }, 400)
    }
  }

  // A Telegram forum topic id: a positive whole number, or empty (General).
  // Rejected rather than silently dropped, so a mistyped topic id does not
  // quietly start sending to the wrong topic -- or nowhere, if Telegram
  // rejects it at send time instead.
  for (const key of TELEGRAM_TOPIC_KEYS) {
    if (!attemptedKeys.includes(key)) continue
    const raw = String(body[key] ?? '').trim()
    // The one write rule, shared with the Telegram /settopic save.
    if (!isTelegramTopicSettingValue(raw)) {
      return c.json({
        error: 'Telegram topic ID must be a whole number, or left empty for General.',
        code: 'invalid_telegram_topic_id',
      }, 400)
    }
    body[key] = raw
  }

  for (const key of Object.values(TELEGRAM_SUMMARY_SWITCHES)) {
    if (!attemptedKeys.includes(key)) continue
    const raw = String(body[key] ?? '').trim()
    if (!isTelegramSwitchValue(raw)) {
      return c.json({ error: 'A Telegram summary section switch must be on or off.', code: 'invalid_telegram_switch' }, 400)
    }
    body[key] = raw
  }

  // The ordinary Settings save may add, remove, or reorder methods, but it
  // must not provide a quiet second route for changing the canonical casing
  // of a method that is already present on sales. That correction belongs to
  // the impact-reviewed linked replacement above. Normalize duplicate input
  // identities here so the persisted chooser can never contain FCB and fcb.
  let paymentMethodsRawBefore: string | null | undefined
  if (attemptedKeys.includes('pos_payment_methods')) {
    const normalized = paymentMethodListForWrite(body.pos_payment_methods)
    if (!normalized) {
      return c.json({ error: 'Payment methods must be a non-empty JSON list of bounded names.', code: 'invalid_payment_methods_setting' }, 400)
    }
    paymentMethodsRawBefore = stored.get('pos_payment_methods')?.value ?? null
    const current = await loadPaymentMethodSetting(c.env)
    if (current) {
      const spellingOnlyChange = current.methods.find((method) => {
        const replacement = normalized.find((candidate) => paymentMethodKey(candidate) === paymentMethodKey(method))
        return replacement !== undefined && replacement !== method
      })
      if (spellingOnlyChange) {
        return c.json({
          error: `Rename "${spellingOnlyChange}" through the reviewed payment-method rename action so linked sales stay consistent.`,
          code: 'linked_rename_required',
        }, 409)
      }
    }
    body.pos_payment_methods = JSON.stringify(normalized)
  }

  const expectedUpdatedAt = getExpectedUpdatedAt(body)
  if (expectedUpdatedAt) {
    const currentUpdatedAt = await scopedUpdatedAt(c.env, stored)
    try {
      assertUpdatedAtMatch('settings', { updated_at: currentUpdatedAt }, expectedUpdatedAt)
    } catch (error) {
      if (error instanceof WriteConflictError) {
        const { body: conflictBody, status } = writeConflictResponse(error)
        // The client uses these values to distinguish an unrelated update
        // from a real edit to one of its own fields before it retries.  The
        // generic `current` record only has an updated_at timestamp here.
        return c.json({
          ...conflictBody,
          currentSettings: storedSettingValues(stored),
        }, status)
      }
      throw error
    }
  }

  // Only a key whose value actually changes is written. The Settings form and
  // the Website Editor resend every field they loaded; upserting each one cost
  // a D1 write apiece, moved its updated_at (so another device's next save of
  // that key looked like a conflict) and, on the Free plan, still invalidated
  // the storefront cache. The stored text is compared with the text this save
  // would store, after the sanitising above.
  const settingsAfter: Record<string, unknown> = {}
  const changedKeys: string[] = []
  // Added after the conflict check above, which compares only the keys this save named.
  const unsentAccountKeys = Object.keys(accountRows ?? {}).filter((key) => !attemptedKeys.includes(key))
  for (const key of unsentAccountKeys) {
    const row = accountRowsBefore?.get(key)
    if (row) stored.set(key, row)
  }
  for (const key of [...attemptedKeys, ...unsentAccountKeys]) {
    const raw = body[key]
    const value = key === 'receipt_template' ? sanitizeReceiptTemplateValue(raw)
      : key === 'receipt_print_settings' ? sanitizeReceiptPrintSettingsValue(raw)
        : (typeof raw === 'string' ? raw : JSON.stringify(raw))
    const existing = stored.get(key)
    if (existing && existing.value === value) continue
    settingsAfter[key] = value
    changedKeys.push(key)
  }
  if (changedKeys.length === 0) {
    // Nothing to write, audit, cache-bump or broadcast.
    return c.json({ updatedAt: await scopedUpdatedAt(c.env, stored), keys: [], unchanged: attemptedKeys })
  }

  const db = getDb(c.env)
  const statements: Array<{ sql: string; params: Record<string, unknown> }> = changedKeys.map((key) => ({
    sql: `INSERT INTO settings (key, value, updated_at) VALUES (@key, @value, CURRENT_TIMESTAMP)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
    params: { key, value: settingsAfter[key] },
  }))
  // Two people may save the same list at the same moment: the batch is stopped when a row is no longer the one this save was checked against.
  const checkedRows: Record<string, string | null> = {}
  if (changedKeys.includes('pos_payment_methods')) checkedRows.pos_payment_methods = paymentMethodsRawBefore ?? null
  if (accountRows) for (const key of ACCOUNT_ROW_KEYS) checkedRows[key] = accountRowsBefore?.get(key)?.value ?? null
  if (Object.keys(checkedRows).length) {
    statements.unshift(
      { sql: 'DELETE FROM sale_mutation_guards', params: {} },
      {
        sql: `INSERT INTO sale_mutation_guards(id,guard_value)
              SELECT 1,CASE WHEN EXISTS(
                SELECT 1 FROM json_each(@checkedRows) AS checked LEFT JOIN settings ON settings.key=checked.key
                WHERE settings.value IS NOT checked.value
              ) THEN 0 ELSE 1 END`,
        params: { checkedRows: JSON.stringify(checkedRows) },
      },
    )
    statements.push({ sql: 'DELETE FROM sale_mutation_guards', params: {} })
  }
  try {
    await db.batch(statements)
  } catch (error) {
    if (/guard_value/i.test(String(error))) {
      const accountsNow = accountRows ? await loadStoredSettingRows(c.env, [...ACCOUNT_ROW_KEYS]) : null
      if (accountsNow && ACCOUNT_ROW_KEYS.some((key) => accountsNow.get(key)?.value !== accountRowsBefore?.get(key)?.value)) {
        const refusal = accountsChangedRefusal((key) => accountsNow.get(key)?.value)
        return c.json(refusal.body, refusal.status)
      }
      return c.json({ error: 'Payment methods changed while this save was being prepared. Refresh and try again.', code: 'write_conflict', conflict: true }, 409)
    }
    throw error
  }

  // The audit row says what each CHANGED key moved from and to; secret-bearing
  // keys (settings' own isSensitiveSettingKey, widened by the audit module's
  // secret-shaped-key test) record that they changed without either value.
  await audit(c.env, user?.id ?? null, actorSnapshot(user), 'update', 'settings', null, { keys: changedKeys },
    changedFields(storedSettingValues(stored), settingsAfter, {
      keys: changedKeys,
      redact: (key) => isSensitiveSettingKey(key) || isSecretShapedAuditKey(key),
    }))
  // 6.3 (reproduced live by the Part-400 sweep): the portal caches its
  // config/catalog responses keyed on a version this route never bumped,
  // so every customer_portal_* save -- map embed included, the user's
  // "stale cache of embedded sites" -- served the OLD value until the TTL
  // died (~60s). Settings writes now carry their own version; the portal
  // cache key composes it (see portalCacheVersion).
  // This isolate's memoised low-stock config (lib/lowStockSettings.ts) must not outlive the save that
  // just changed it; other isolates re-confirm against the `settings` version bumped below.
  invalidateLowStockConfigMemo()
  await bumpVersion(c.env, 'settings')
  // `writeId` lets the saving tab recognise this broadcast as its own echo.
  const writeId = crypto.randomUUID()
  c.executionCtx.waitUntil(broadcast(c.env, 'settings', { action: 'update', keys: changedKeys, writeId }))
  // Values the Worker stored differently from what was sent (a trimmed link,
  // a normalised language, the receipt template's text contrast, ...): the
  // saver adopts these instead of re-reading the whole settings table.
  const saved: Record<string, string> = {}
  for (const key of changedKeys) {
    if (settingsAfter[key] !== sentAsText[key] && !isSensitiveSettingKey(key) && !isSecretShapedAuditKey(key)) saved[key] = settingsAfter[key] as string
  }
  return c.json({
    // Scoped to the keys just written: a primary-key read of those rows, not
    // the table-wide MAX(updated_at) scan this answer used to run.
    updatedAt: await getSettingsUpdatedAt(c.env, changedKeys),
    writeId,
    keys: changedKeys,
    ...(changedKeys.length < attemptedKeys.length ? { unchanged: attemptedKeys.filter((key) => !changedKeys.includes(key)) } : {}),
    ...(Object.keys(saved).length ? { saved } : {}),
  })
})

app.put('/audit-log-retention', async (c) => {
  const user = c.get('user')
  if (!hasPermission(user, 'settings') || !isAdminControlUser(user)) {
    return c.json({ error: 'Only an administrator can change "audit_log_retention_days".', code: 'admin_control_setting_required' }, 403)
  }
  const body = await c.req.json<{ days?: unknown; currentPassword?: unknown }>().catch(() => ({}) as { days?: unknown; currentPassword?: unknown })
  const days = parseAuditRetentionDays(body.days)
  if (days === null) {
    return c.json({
      error: `Keep audit logs for ${AUDIT_LOG_RETENTION_FLOOR_DAYS} to ${AUDIT_LOG_RETENTION_MAX_DAYS} days.`,
      code: 'invalid_audit_retention_days',
    }, 400)
  }
  const { denyUnlessCurrentPassword } = await import('../lib/destructiveStepUp')
  const passwordDenied = await denyUnlessCurrentPassword(c, body, 403)
  if (passwordDenied) return passwordDenied
  const db = getDb(c.env)
  const before = await db.prepare("SELECT value FROM settings WHERE key = 'audit_log_retention_days'").get<{ value: string }>()
  const value = String(days)
  await db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES ('audit_log_retention_days', @value, CURRENT_TIMESTAMP)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
  ).run({ value })
  const keys = ['audit_log_retention_days']
  await audit(c.env, user?.id ?? null, actorSnapshot(user), 'update', 'settings', null, { keys },
    changedFields({ audit_log_retention_days: before?.value ?? null }, { audit_log_retention_days: value }, { keys }))
  await bumpVersion(c.env, 'settings')
  c.executionCtx.waitUntil(broadcast(c.env, 'settings', { action: 'update', keys, writeId: crypto.randomUUID() }))
  return c.json({ key: keys[0], value, updatedAt: await getSettingsUpdatedAt(c.env, keys) })
})

export default app
