import { refreshAppData } from '../utils/appRefresh.ts'
import { getSettingsRefreshChannels } from '../utils/settingsRefresh.ts'
import { buildAttemptedSettings } from './conflicts.ts'
import { apiFetch, cacheInvalidate, isWriteConflictError, route } from './http.ts'
import { localGetSettings, localSaveSettings } from './localDb.ts'
import { routeMirrored } from './localMirrors.ts'
import { rememberOwnSettingsWrite } from '../utils/settingsSave.ts'

type SettingsPayload = Record<string, unknown>
type SettingsOptions = {
  // Caller-supplied snapshot of what the server was known to hold for these
  // fields immediately before the person started editing (see savePortalDraft
  // in CatalogPage.tsx for the real caller). Optional -- callers that don't
  // have a meaningful baseline (most small single-toggle saves) simply omit
  // it and get the old <=2-keys-only auto-retry behavior unchanged.
  baselineSettings?: SettingsPayload
  // Keys this save blanks on purpose. The Worker keeps a blank value for its
  // clear-only keys (the website assistant's prompt and provider) unless the
  // request names them here; names the save does not send are dropped.
  clearKeys?: unknown[]
  force?: boolean
  refreshChannels?: unknown[]
  reason?: string
  // Read the server's answer and nothing else: no read cache, no device copy,
  // and a failure is thrown instead of answered from this device.
  serverOnly?: boolean
  source?: string
  skipExpectedUpdatedAt?: boolean
  // The caller merges the saved values (and the Worker's normalised text) into
  // its own state from this answer (AppContext.saveSettings does), so this tab
  // need not re-read the settings table after the write or after its own
  // broadcast echo. A caller that does not adopt the answer leaves this off and
  // keeps the old behaviour: the 'settings' dispatch and the echo reload.
  answerAdopted?: boolean
}
type SettingsConflictError = Error & {
  actualUpdatedAt?: unknown
  attempted?: SettingsPayload
  code?: string
  conflict?: boolean
  currentSettings?: SettingsPayload
}

export type PaymentMethodRenameScope = 'settings_only' | 'linked'

export interface PaymentMethodImpact {
  configured?: boolean
  configured_methods?: string[]
  from: string
  historical_snapshots_preserved?: string[]
  linked_records: number
  live_snapshots?: {
    payment_detail_lines?: number
    sales?: number
  }
  settings_updated_at?: string | null
  target_exists?: boolean
  to: string
}

export interface PaymentMethodReplacePayload {
  /** Required by the Worker when scope is 'linked' (it rewrites past sales). */
  currentPassword?: string
  expected_updated_at?: string
  from: string
  scope: PaymentMethodRenameScope
  to: string
}

export interface PaymentMethodReplaceResult {
  linkedDetails?: number
  linkedSales?: number
  methods: string[]
  scope?: PaymentMethodRenameScope
  settings_updated_at?: string | null
  success?: boolean
}

let settingsSaveQueue: Promise<unknown> = Promise.resolve()

function asSettingsPayload(value: unknown): SettingsPayload {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as SettingsPayload : {}
}

function asSettingsConflictError(error: unknown): SettingsConflictError {
  return (error && typeof error === 'object' ? error : new Error(String(error || 'Settings request failed'))) as SettingsConflictError
}

async function saveSettingsLocally(updates: SettingsPayload): Promise<void> {
  await localSaveSettings(updates).catch(() => {})
}

// The Worker names the keys it actually wrote. An empty list means every value
// already matched what it stored, so nothing changed anywhere and no page needs
// to be told. An older Worker's answer (keys = everything sent) is never empty.
function workerWroteSomething(result: SettingsPayload): boolean {
  return !(Array.isArray(result.keys) && result.keys.length === 0)
}

// The Worker answers with the text it stored for any key it normalised (a
// trimmed link, a defaulted language, ...). Adopting those, and remembering the
// write id so this tab ignores its own broadcast echo, is what lets a save end
// without re-reading the settings table.
function adoptWorkerAnswer(updates: SettingsPayload, result: SettingsPayload, options: SettingsOptions): SettingsPayload {
  if (options.answerAdopted) rememberOwnSettingsWrite(result.writeId)
  return { ...updates, ...asSettingsPayload(result.saved) }
}

// Real, confirmed bug (traced from a live report of "Portal settings
// changed on another device" firing on nearly every portal-editor save):
// the old device-local settings meta (since removed) read a
// single cached GLOBAL updated_at (the newest of every row in the settings
// table), while the backend's own conflict check scopes its comparison to
// only the keys actually being written in this save. Any unrelated
// settings save anywhere in the app -- switching theme, editing receipt
// settings -- bumps that global cached value, so a save that touches
// specific keys (the portal editor writes ~60 customer_portal_* keys at
// once) almost always carried a stale, too-new "expected" value relative
// to what those specific keys were actually last set to -- a near-
// guaranteed false conflict, not an occasional real one. Fixed by asking
// the server what the real current version of THESE keys is, right before
// sending them, via GET /api/settings/meta?keys=... (added alongside this
// fix) -- matching the exact scoping POST / already uses server-side, so
// the comparison is finally apples-to-apples. If this request fails (e.g.
// offline) the save carries no version and the server skips the check; the
// device-local settings_meta fallback that used to fill in here was removed
// on 22 Sep 2026 because it, too, was stale against other devices.
async function getScopedExpectedUpdatedAt(keys: string[]): Promise<unknown> {
  if (!keys.length) return null
  try {
    const query = keys.map((key) => encodeURIComponent(key)).join(',')
    const meta = asSettingsPayload(await apiFetch('GET', `/api/settings/meta?keys=${query}`))
    return meta.updatedAt || null
  } catch (_) {
    return null
  }
}

async function getServerSettings(): Promise<SettingsPayload> {
  const settingsResponse = asSettingsPayload(await apiFetch('GET', '/api/settings'))
  const { updatedAt: _serverUpdatedAt, ...settings } = settingsResponse
  return settings
}

export async function getSettings(options: SettingsOptions = {}): Promise<SettingsPayload> {
  if (options.serverOnly) {
    // Else a read that is still under way, asked before the change, would be shared and its old answer taken for the newest.
    cacheInvalidate('settings')
    const settings = await getServerSettings()
    void saveSettingsLocally(settings)
    return settings
  }
  if (options.force) cacheInvalidate('settings')
  const settings = await routeMirrored(
    'settings:get',
    getServerSettings,
    localGetSettings,
    async (settings) => {
      await saveSettingsLocally(settings)
      return settings
    },
  )
  return asSettingsPayload(settings)
}

// A previous session (Part 101) deliberately declined to widen the small-
// save-only auto-retry to a bulk save like the portal editor's: that retry
// blindly resubmits every `attemptedSettings` value against a fresh
// `actualUpdatedAt` with no check against what the OTHER device actually
// changed, which for a 1-2-key toggle is a low-odds, low-cost trade but for
// a ~60-key save would mean a real, unrelated edit from someone else could
// get silently overwritten -- a "shortcut on writes" this project's own
// Engineering Standards rule out (see progress.md). This helper is what
// makes widening it safe instead of just wider: it only clears a key for
// auto-retry when the server's post-conflict value for that key
// (`currentSettings[key]`, always returned on a settings conflict) is
// unchanged from what the editor started from (`baselineSettings[key]`,
// the pre-edit snapshot the caller captured before the person touched
// anything). If a key's baseline and current server value differ, someone
// else genuinely changed THAT field since the person started editing, and
// this helper reports it as unsafe so the caller still gets the honest
// "someone else changed this" error instead of a silent overwrite.
function attemptedKeysAreSafeToAutoRetry(
  attemptedKeys: string[],
  currentSettings: SettingsPayload | undefined,
  baselineSettings: SettingsPayload | undefined,
): boolean {
  if (!currentSettings || !baselineSettings) return false
  return attemptedKeys.every((key) => {
    if (!Object.prototype.hasOwnProperty.call(baselineSettings, key)) return false
    if (!Object.prototype.hasOwnProperty.call(currentSettings, key)) return false
    return String(currentSettings[key] ?? '') === String(baselineSettings[key] ?? '')
  })
}

function explicitClearKeys(updates: SettingsPayload, keys: unknown): string[] {
  if (!Array.isArray(keys)) return []
  return [...new Set(keys.filter((key): key is string => typeof key === 'string' && Object.prototype.hasOwnProperty.call(updates, key)))]
}

async function saveSettingsOnce(updates: SettingsPayload, options: SettingsOptions = {}): Promise<unknown> {
  const attempted = buildAttemptedSettings(updates)
  const refreshChannels = getSettingsRefreshChannels(attempted, options.refreshChannels)
  const refreshDetail = {
    reason: String(options.reason || 'settings-saved').trim() || 'settings-saved',
    source: String(options.source || 'settings:save').trim() || 'settings:save',
    // This tab just wrote the values and adopts the answer: its own 'settings'
    // dispatch must not trigger a re-read of the table it already holds.
    ownSettingsWrite: options.answerAdopted === true,
  }
  // Request metadata the Worker never stores; the conflict retry below sends
  // it again, since a 409 answer does not echo it back.
  const clearKeys = explicitClearKeys(updates, options.clearKeys)
  const clearPayload = clearKeys.length ? { clearKeys } : {}
  let payload: Record<string, unknown> = { ...updates, ...clearPayload }
  if (!options.skipExpectedUpdatedAt) {
    const scopedUpdatedAt = await getScopedExpectedUpdatedAt(Object.keys(updates))
    if (scopedUpdatedAt) payload = { ...payload, expectedUpdatedAt: scopedUpdatedAt }
  }
  try {
    const result = asSettingsPayload(await route('settings:save', () => apiFetch('POST', '/api/settings', payload), null, true))
    await saveSettingsLocally(adoptWorkerAnswer(updates, result, options))
    if (workerWroteSomething(result)) refreshAppData(refreshChannels, refreshDetail)
    return result
  } catch (rawError) {
    let error = asSettingsConflictError(rawError)
    const attemptedSettings = asSettingsPayload(error.attempted || attempted)
    const attemptedKeys = Object.keys(attemptedSettings)
    // Small saves (<=2 keys, e.g. a single toggle) keep the original
    // unconditional retry -- unchanged behavior, already covered by
    // existing tests. Bulk saves (the portal editor's ~60-key payload)
    // only get the same self-heal when `attemptedKeysAreSafeToAutoRetry`
    // confirms none of the touched keys actually diverged from what the
    // caller's baseline expected -- see that function's comment above.
    // A caller that names its baseline gets that check for every size: one
    // setting can hold a whole list (the website's FAQ).
    const needsUnchanged = attemptedKeys.length > 2 || !!options.baselineSettings
    const canAutoRetry = attemptedKeys.length > 0 && (
      !needsUnchanged
      || attemptedKeysAreSafeToAutoRetry(attemptedKeys, error.currentSettings, options.baselineSettings)
    )
    if (isWriteConflictError(error) && error.actualUpdatedAt && canAutoRetry) {
      let nextExpectedUpdatedAt = error.actualUpdatedAt
      for (let retryAttempt = 0; retryAttempt < 3 && nextExpectedUpdatedAt; retryAttempt += 1) {
        const retryPayload = { ...attemptedSettings, ...clearPayload, expectedUpdatedAt: nextExpectedUpdatedAt }
        try {
          const retryResult = asSettingsPayload(await route('settings:save', () => apiFetch('POST', '/api/settings', retryPayload), null, true))
          await saveSettingsLocally(adoptWorkerAnswer(attemptedSettings, retryResult, options))
          if (workerWroteSomething(retryResult)) refreshAppData(refreshChannels, refreshDetail)
          return retryResult
        } catch (retryError) {
          error = asSettingsConflictError(retryError)
          if (!isWriteConflictError(error) || !error.actualUpdatedAt) break
          // Re-check safety against the NEW conflict's currentSettings before
          // looping again -- a key that was safe against the first conflict
          // could still have been changed again by the time this retry lands.
          if (needsUnchanged && !attemptedKeysAreSafeToAutoRetry(attemptedKeys, error.currentSettings, options.baselineSettings)) break
          nextExpectedUpdatedAt = error.actualUpdatedAt
        }
      }
    }
    error.attempted = error.attempted || attemptedSettings
    if (error.currentSettings) await saveSettingsLocally(error.currentSettings)
    throw error
  }
}

export function saveSettings(updates: SettingsPayload = {}, options: SettingsOptions = {}): Promise<unknown> {
  const queuedSave = settingsSaveQueue.catch(() => {}).then(() => saveSettingsOnce(updates, options))
  settingsSaveQueue = queuedSave.catch(() => {})
  return queuedSave
}

export function getPaymentMethodImpact(from: string, to: string): Promise<PaymentMethodImpact> {
  const query = new URLSearchParams({ from, to })
  return apiFetch('GET', `/api/settings/payment-methods/impact?${query.toString()}`) as Promise<PaymentMethodImpact>
}

export async function replacePaymentMethod(payload: PaymentMethodReplacePayload): Promise<PaymentMethodReplaceResult> {
  if (payload.scope === 'linked' && !payload.currentPassword) throw new Error('Renaming a payment method on past sales requires the current password.')
  const result = asSettingsPayload(await apiFetch('POST', '/api/settings/payment-methods/replace', payload))
  if (!Array.isArray(result.methods) || !result.methods.every((method) => typeof method === 'string')) {
    throw new Error('Payment method rename returned no canonical method list')
  }
  return result as unknown as PaymentMethodReplaceResult
}

/**
 * Methods money has actually come in through that nobody ever added to the
 * configured list.
 *
 * The POS method field is a free-text datalist, so a cashier can type "ACLEDA"
 * at the till, the sale records it, and Settings never hears about it. That is
 * the gap the owner hit: the list of choices was shorter than the list of
 * things the shop is paid with, so the next cashier typed it again by hand,
 * slightly differently, and the day's report grew two columns for one method.
 *
 * Read-only -- it reports, it does not write. The write is the explicit
 * `backfillPaymentMethods` below, so nothing lands in the checkout list
 * without someone deciding it should.
 */
export function getUnregisteredPaymentMethods(): Promise<unknown> {
  return apiFetch('GET', '/api/settings/payment-methods/unregistered')
}

/** How long the audit trail is kept; the Worker asks for the current password and keeps the 21-day floor. */
export function saveAuditLogRetention(days: number, confirmation: { currentPassword: string }): Promise<unknown> {
  if (!confirmation?.currentPassword) throw new Error('Changing audit log retention requires the current password.')
  return apiFetch('PUT', '/api/settings/audit-log-retention', { days, currentPassword: confirmation.currentPassword })
}

/** Append every method already used on a sale to the configured list. */
export function backfillPaymentMethods(): Promise<unknown> {
  return apiFetch('POST', '/api/settings/payment-methods/backfill', {})
}
