import Sentences from './components/shared/Sentences.tsx'
import { replaceAssetBaseFromBootstrap } from './utils/uploadUrlKernel.ts'
import { canEditAcquisitionCosts, canViewAcquisitionCosts } from './utils/acquisitionCostAccess.ts'
import { getHubPageFromLocation, navigationHash, needsNavigationGuard } from './components/shared/hubNavigation.ts'
import { useState, useEffect, useCallback, useRef, useMemo, startTransition } from 'react'
import type { ReactNode } from 'react'
import { BUSINESS_TIME_ZONE, STORAGE_KEYS, SYNC } from './constants'
import { cacheClearAll, ensureSyncUpdateCacheListener, isTransientGatewayError, pingServerHealth, primeServerHealthFromRuntime, startHealthCheck } from './api/http.ts'
import { ACTOR_SESSION_RETRY_EVENT, acknowledgeActorCookieUser, actorCookieMutationPendingStatus, actorSessionReconciliationMarker, captureActorReadScope, isActorReadScopeCurrent, completeActorSessionReconciliation, forgetActorWriteAccount, isActorCookieMutationPending, isActorSessionQuarantined, resetActorReadSession, setActorSessionQuarantineStatus, subscribeActorSessionQuarantine } from './api/actorReadScope.ts'
import { readActorSessionRecoveryBootstrap } from './api/http.ts'
import { PASSWORD_CHANGE_REQUIRED_EVENT, currentApiRequestSequence, recoverUnresolvedSignout } from './api/http.ts'
import { SIGNOUT_RETRY_EVENT, acknowledgeConfirmedSignout, assertNoUnresolvedSignout, beginUnresolvedSignout, isSignoutBlocked, prepareConfirmedSignoutUi, readSignoutIntent } from './api/unresolvedSignout.ts'
import {
  normalizeRuntimeDescriptor,
  readStoredRuntimeDescriptor,
  resetClientRuntimeState,
  sanitizeSyncServerUrl,
  shouldResetForRuntimeChange,
  writeStoredRuntimeDescriptor,
} from './platform/runtime/clientRuntime.ts'
import { observeDataEpoch, seedDataEpoch } from './api/dataEpoch.ts'
import { installDataEpochReset } from './api/epochReset.ts'
import { requestPersistentAppStorage } from './api/syncRuntime.ts'
import { createSyncChannelScheduler, isRemoteSyncUpdate } from './api/syncRuntime.ts'
import { disconnectWS, isWSConnected, resumeWS } from './api/websocket.ts'
import { APP_NAVIGATION_EVENT, getAdminPageFromPath, getAdminPathForPage, resolveAdminLandingPage } from './app/pathRouting.ts'
import { getClientDeviceInfo } from './utils/deviceInfo.ts'
import { authErrorDetail } from './utils/authErrorText.ts'
import { getAuthStorage } from './utils/authStorage.ts'
import { watchConnection, type ConnectionWatch } from './utils/connectionWatch.ts'
import { getDirtyWork, hasDirtyWork, type DirtyWorkEntry } from './utils/dirtyWork.ts'
import { adoptOrganizationForWorkDrafts, flushPendingWorkDrafts } from './utils/workDrafts.ts'
import { isSameReconciledActor, organizationNewlyAssigned } from './utils/actorOrganization.ts'
import { keepUnresolvedPosCheckouts } from './utils/posUnresolvedCheckout.ts'
import { effectivePermissions, type PermissionTier } from './utils/permissions.ts'
import { getInventoryCheckAccess } from './utils/inventoryCheckAccess.ts'
import { normalizePriceValue, toFiniteNumber } from './utils/pricing.ts'
import { roundDisplayMoney } from './utils/displayMoney.ts'
import { fmtDayFirst } from './utils/formatters.ts'
import { withLoaderTimeout } from './utils/loaders.ts'
import { refreshAppData } from './utils/appRefresh.ts'
import { normalizeSettingsWriteOptions } from './utils/settingsWriteOptions.ts'
import { isOwnSettingsWrite, sendChangedSettings } from './utils/settingsSave.ts'
import { clearToasts, emitToast, getNotificationDuration, NOTIFICATION_ALERT_MS, userChangeClearsToasts } from './components/shared/toastChannel.ts'
import { PRODUCT_NOTES_EVENT, productNoteSentences } from './api/productNotes.ts'
import { presentWriteError, type WriteErrorDetail } from './utils/writeErrorPresentation.ts'
import { changeSessionDuration as applySessionDurationChange, normalizeSessionDuration, sessionDurationRefusalMessage, type SessionDurationOutcome } from './utils/sessionDurationChange.ts'
import type { SettingsWriteOptions } from './types/settingsContracts.ts'
import {
  beginPermissionRefresh,
  createPermissionRefreshAccumulator,
  escalatePermissionRefresh,
  finishPermissionRefresh,
  FOREGROUND_RESUME_REASON,
  notePermissionRefreshIntent,
  permissionSnapshotKey,
} from './utils/permissionRefreshAccumulator.ts'
import {
  AppContext,
  SyncContext,
  isBrokenLocalizedString,
  useApp,
  useLowStockConfig,
  useSync,
  useT,
  type AppContextCoreValue,
  type SyncContextCoreValue,
} from './app/AppContextCore.tsx'
import { askAgain } from './app/askAgain.ts'

import { planAllowsFeature, readProductPlan, type ProductPlanSummary } from './utils/productPlan.ts'

export { isBrokenLocalizedString, useApp, useLowStockConfig, useSync, useT }

/**
 * Global application context.
 *
 * Responsibilities:
 * - restore/persist the logged-in user session
 * - load settings and expose translation/theme helpers
 * - track sync/WebSocket status for the whole shell
 * - provide navigation, notifications, and shared formatters
 */

const APP_SETTINGS_LOAD_TIMEOUT_MS = 9000
const APP_BOOTSTRAP_TIMEOUT_MS = 9000
const APP_LOGIN_TIMEOUT_MS = 15000
const APP_GOOGLE_OAUTH_COMPLETE_TIMEOUT_MS = 20000
const APP_SETTINGS_SAVE_TIMEOUT_MS = 15000
const APP_SESSION_DURATION_TIMEOUT_MS = 12000
// The login duration when none is chosen or stored: the sign-in form's and the
// Worker's default. Every writer of the stored user falls back to the same one,
// so none moves it to the other storage behind another tab's back.
const DEFAULT_SESSION_DURATION = 'always'
const INITIAL_SYNC_URL_PERSIST_DELAY_MS = 1500
const INITIAL_SYNC_URL_PERSIST_IDLE_TIMEOUT_MS = 8000
const CONFLICT_ENTITY_LABELS: Record<string, string> = {
  settings: 'Settings', sale: 'Sale', return: 'Return', product: 'Product', fee: 'Expense', customer: 'Customer', supplier: 'Supplier',
  delivery_contact: 'Delivery contact', branch: 'Branch', user: 'User', role: 'Role', category: 'Category',
  ai_provider_config: 'AI provider', unit: 'Unit', 'file asset': 'File',
}

type TranslationPack = Record<string, string>
type AppRecord = Record<string, unknown>
type AppSettings = AppRecord & {
  currency_khr_symbol?: string
  currency_usd_symbol?: string
  display_currency?: string
  display_timezone?: string
  exchange_rate?: string | number
  language?: string
  login_session_duration?: string
  // The owner's low-stock alert switch/amount/scope (utils/lowStockSettings.ts).
  // Riding on this map is what puts them in the offline snapshot too, so the
  // till colours its grid the same way with no connection.
  low_stock_alert_enabled?: string
  low_stock_threshold_default?: string | number
  low_stock_threshold_mode?: string
  theme?: string
  ui_accent_color?: string
  ui_border_radius?: string
  ui_chip_font_size?: string | number
  ui_custom_accent_colors?: unknown
  ui_custom_page_bg_colors?: unknown
  ui_custom_sidebar_colors?: unknown
  ui_custom_sidebar_text_colors?: unknown
  ui_density?: string
  ui_font_family?: string
  ui_font_size?: string | number
  ui_font_weight?: string
  ui_page_bg?: string
  ui_section_font_size?: string | number
  ui_sidebar_color?: string
  ui_sidebar_font_size?: string | number
  ui_sidebar_text_color?: string
  ui_table_font_size?: string | number
  ui_title_font_size?: string | number
}
type AppUser = AppRecord & {
  id?: string | number
  name?: string
  organization_group_id?: string | number | null
  organization_group_name?: string
  organization_group_slug?: string
  organization_id?: string | number | null
  organization_name?: string
  organization_public_id?: string
  organization_slug?: string
  permissions?: unknown
}
type OrganizationPayload = AppRecord & {
  id?: string | number | null
  name?: string
  public_id?: string
  slug?: string
}
type BootstrapSystemPayload = AppRecord & {
  publicAssetBaseUrl?: string
  runtime?: AppRecord
  serverStartTime?: string
}
type BootstrapPayload = AppRecord & {
  authError?: string
  group?: OrganizationPayload
  organization?: OrganizationPayload
  settings?: AppSettings
  system?: BootstrapSystemPayload
  sessionExpiresAt?: string
  unauthorized?: boolean
  user?: AppUser | null
}
type NotificationKind = 'success' | 'error' | 'warning' | 'info'
type AppNotification = { id: number; message: string; type: NotificationKind | string }
type SyncChannelUpdate = {
  channel: string
  reason?: string | null
  source?: string | null
  // Set on the dispatch a settings save makes in the tab that saved: that tab
  // already holds the saved values, so a page need not reload for it.
  ownSettingsWrite?: boolean
  ts: number
}
type WriteConflictDetail = AppRecord & {
  actualUpdatedAt?: string | null
  attempted?: AppSettings
  code?: string
  conflict?: boolean
  current?: AppSettings
  currentSettings?: AppSettings
  entity?: string
  entityLabel?: string
  error?: string
  expectedUpdatedAt?: string | null
  id?: number
  message?: string
  refreshChannels?: string[]
}
type AuthResult = AppRecord & {
  error?: string
  sessionExpiresAt?: string
  success?: boolean
  user?: AppUser
}
type AppRuntimeApi = {
  completeGoogleOauth?: (payload: AppRecord) => Promise<AuthResult>
  getAppBootstrap?: () => Promise<BootstrapPayload>
  getSettings?: (options?: { force?: boolean; serverOnly?: boolean }) => Promise<AppSettings>
  login?: (payload: AppRecord) => Promise<AuthResult>
  logout?: () => Promise<unknown>
  saveSettings?: (settings: AppSettings, options: Required<SettingsWriteOptions>) => Promise<WriteConflictDetail | { success?: boolean }>
  ensureSessionRecoveryListeners?: () => unknown
  setPublicAssetBaseUrl?: (url: string) => unknown
  setSyncServerUrl?: (url: string | null) => unknown
  updateSessionDuration?: (payload: AppRecord) => Promise<AuthResult>
}
type AppContextValue = {
  AccessDenied: () => ReactNode
  authReady: boolean
  // Counts sign-ins: each assigns the org's landing page, which the shell may answer with the account's own landing (App.tsx)
  signInEpoch: number
  canAccessPage: (pageId: string) => boolean
  canWriteToServer: boolean
  recheckConnection: () => Promise<boolean>
  changeSessionDuration: (sessionDuration: unknown, currentPassword?: string) => Promise<SessionDurationOutcome>
  deviceTimezone: string
  dismissNotification: () => void
  dismissWriteConflict: () => void
  displayCurrency: string
  displayTimezone: string
  exchangeRate: number
  fmtKHR: (value: unknown) => string
  fmtUSD: (value: unknown) => string
  formatDateTime: (value: unknown, options?: Intl.DateTimeFormatOptions) => string
  formatPrice: (usd: unknown, khr?: unknown) => string
  getPermissions: () => Record<string, boolean>
  getPermissionTier: (key: string) => PermissionTier
  hasPermission: (key: string) => boolean
  hasFeature: (key: string) => boolean
  productPlan: ProductPlanSummary | null
  /** Per-action gate -- see AppContext's own can() comment and utils/permissionActions.ts. */
  can: (permissionKey: string, actionKey: string) => boolean
  khrSymbol: string
  khrToUsd: (value: unknown) => number
  language: string
  loadSettings: (options?: { force?: boolean }) => Promise<AppSettings>
  login: (username: string, password: string, sessionDuration?: string, organization?: string) => Promise<AuthResult>
  logout: () => Promise<void>
  navigateTo: (pageId: string, anchor?: string) => void
  // N2 navigation guard: pending target + the dirty entries blocking it,
  // and the resolver App.tsx's modal calls with the user's choice.
  navGuard: { pageId: string; anchor?: string; entries: DirtyWorkEntry[] } | null
  resolveNavGuard: (action: 'save' | 'discard' | 'stay') => Promise<void>
  notification: AppNotification | null
  notify: (message: unknown, type?: NotificationKind | string, duration?: number) => void
  page: string
  persistAuthenticatedUser: (nextUser: AppUser, sessionDuration?: string, sessionExpiresAt?: string) => Promise<void>
  reloadWriteConflict: () => Promise<void>
  saveSettings: (newSettings: AppSettings, options?: SettingsWriteOptions) => Promise<WriteConflictDetail | { success: boolean; unchanged?: boolean; normalized?: string[]; error?: unknown }>
  setPage: (page: string) => void
  settings: AppSettings
  /** C5: navigator.storage.persist()'s answer for this device, null until asked.
   *  false means the browser may evict IndexedDB -- including unsynced sales. */
  storagePersisted: boolean | null
  syncUrl: string
  t: (key: string) => string
  theme: string
  toggleLanguage: () => void
  toggleTheme: () => void
  updateSyncUrl: (url: unknown) => void
  usdSymbol: string
  usdToKhr: (value: unknown) => number
  user: AppUser | null
  writeConflict: WriteConflictDetail | null
}
type SyncContextValue = SyncContextCoreValue

function getAppApi(): AppRuntimeApi {
  if (typeof window === 'undefined') return {}
  return (window as typeof window & { api?: AppRuntimeApi }).api || {}
}

function eventDetail<T extends AppRecord = AppRecord>(event: Event | { detail?: unknown } | undefined): T {
  const detail = event && 'detail' in event ? event.detail : undefined
  return detail && typeof detail === 'object' ? detail as T : {} as T
}

function getErrorMessage(error: unknown, fallback = ''): string {
  return error instanceof Error ? error.message : fallback
}

function flattenTranslationTree(input: unknown, target: TranslationPack = {}): TranslationPack {
  if (!input || typeof input !== 'object') return target
  Object.entries(input).forEach(([key, value]) => {
    if (value == null) return
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      target[key] = String(value)
      return
    }
    if (Array.isArray(value)) return
    flattenTranslationTree(value, target)
  })
  return target
}

const CORE_ENGLISH_PACK: TranslationPack = {
  access_denied: 'Access Denied',
  access_denied_desc: 'You do not have permission to view this page. Contact your administrator.',
  action: 'Action',
  actions: 'Actions',
  active: 'Active',
  add: 'Add',
  all: 'All',
  all_brands: 'All Brands',
  all_branches: 'All Branches',
  all_statuses: 'All Statuses',
  all_users: 'All Users',
  analytics: 'Analytics',
  app_update_ready: 'New version ready',
  apply: 'Apply',
  audit_log: 'Audit Log',
  backup: 'Backup',
  branch: 'Branch',
  branches: 'Branch',
  cart: 'Cart',
  cart_empty: 'Cart is empty',
  cancel: 'Cancel',
  categories: 'Categories',
  close: 'Close',
  completed: 'Completed',
  contacts: 'Contacts',
  cogs: 'COGS',
  cogs_header: 'COGS',
  cost: 'Cost',
  cost_in_purchase: 'Cost price',
  current_stock: 'Current Stock',
  custom: 'Custom',
  customer_portal: 'Website Editor',
  dashboard: 'Dashboard',
  delete: 'Delete',
  details: 'Details',
  dismiss_notification: 'Dismiss notification',
  done: 'Done',
  edit: 'Edit',
  error: 'Error',
  export: 'Export',
  failed: 'failed',
  files: 'Files',
  filters: 'Filters',
  history: 'History',
  import: 'Import',
  inventory: 'Inventory',
  library: 'Library',
  loading: 'Loading',
  login: 'Login',
  logout: 'Logout',
  promotions: 'Promotions',
  movements: 'Movements',
  next: 'Next',
  no_recent_actions: 'No recent actions',
  net_sold: 'Net Sold',
  net_sold_header: 'Net Sold',
  offline_mode: 'Offline mode',
  offline_mode_active: 'Saving needs a connection. Cart and drafts stay here.',
  offline_mode_ready_sync: 'Server is online. Review retained sales in their original account before recovery.',
  offline_saving_blocked_title: "No connection. Can't save.",
  page: 'Page',
  password: 'Password',
  pending: 'pending',
  point_of_sale: 'POS',
  pos_delivery: 'Delivery',
  previous: 'Previous',
  product: 'Product',
  product_name: 'Product Name',
  products: 'Products',
  profit: 'Profit',
  profit_header: 'Profit',
  quantity: 'Quantity',
  receipt_settings: 'Receipt Settings',
  redo: 'Redo',
  restart_now: 'Restart now',
  restarting_app: 'Restarting...',
  returns: 'Returns',
  revenue: 'Revenue',
  revenue_header: 'Revenue',
  sales: 'Sales',
  save: 'Save',
  save_or_discard_before_update: 'Save or discard work first',
  search: 'Search',
  select_all: 'Select all',
  selling_price_label: 'Selling price',
  server_back_online: 'Back online',
  server_reconnecting: "Reconnecting. Can't save yet.",
  server_tunnel_reconnecting: 'Reconnecting. Saved data still shows.',
  settings: 'Settings',
  stock: 'Stock',
  stock_status: 'Stock',
  stock_val: 'Stock Val',
  stock_value: 'Stock Value',
  status: 'Status',
  status_active: 'Active',
  status_ready: 'Ready',
  sync_now: 'Sync now',
  sync_server_title: 'Sync Server',
  syncing: 'syncing',
  undo: 'Undo',
  units: 'Units',
  users: 'Users',
  view_details: 'View details',
  waiting_for_server: 'Waiting for server',
}
const CORE_LANGUAGE_CODES = new Set(['en'])
const CORE_LANGUAGE_PACK_IDLE_TIMEOUT_MS = 20000

const LANG_LOADERS: Record<string, () => Promise<TranslationPack>> = {
  en: async () => {
    const { default: en } = await import('./lang/en.json')
    return flattenTranslationTree(en, {})
  },
  km: async () => {
    const { default: km } = await import('./lang/km.json')
    return flattenTranslationTree(km, {})
  },
}
const loadedLangs: Record<string, TranslationPack> = { en: CORE_ENGLISH_PACK }
const fullyLoadedLangs = new Set<string>()
// How long the admin root waits for a non-English pack before it renders
// anyway (in CORE English, swapped once the pack lands). It only bounds a
// hung download: the pack normally arrives alongside the admin chunks,
// because index.html's route preload script started it before either.
const STARTUP_LANGUAGE_PACK_WAIT_MS = 3000
const OAUTH_PENDING_TTL_MS = 30 * 60 * 1000
const DEVICE_LOCAL_SETTING_KEYS = new Set([
  'theme',
  'language',
  'login_session_duration',
  'ui_font_size',
  'ui_font_weight',
  'ui_accent_color',
  'ui_border_radius',
  'ui_font_family',
  'ui_sidebar_color',
  'ui_page_bg',
  'ui_density',
  'ui_sidebar_font_size',
  'ui_title_font_size',
  'ui_section_font_size',
  'ui_table_font_size',
  'ui_chip_font_size',
  'ui_sidebar_text_color',
  'ui_custom_accent_colors',
  'ui_custom_sidebar_colors',
  'ui_custom_page_bg_colors',
  'ui_custom_sidebar_text_colors',
])
const SESSION_ONLY_STORAGE_KEYS = [
  STORAGE_KEYS.USER,
  STORAGE_KEYS.USER_EXPIRY,
]

function safeStorageGet(storage: Storage | null | undefined, key: string): string {
  try {
    return storage?.getItem?.(key) || ''
  } catch (_) {
    return ''
  }
}

function safeStorageSet(storage: Storage | null | undefined, key: string, value: unknown): void {
  try {
    storage?.setItem?.(key, String(value))
  } catch (_) {}
}

function safeStorageRemove(storage: Storage | null | undefined, key: string): void {
  try {
    storage?.removeItem?.(key)
  } catch (_) {}
}

function getStoredUserPayload() {
  return safeStorageGet(getAuthStorage('session'), STORAGE_KEYS.USER) || safeStorageGet(getAuthStorage('local'), STORAGE_KEYS.USER)
}

function getStoredUserExpiry() {
  return safeStorageGet(getAuthStorage('session'), STORAGE_KEYS.USER_EXPIRY) || safeStorageGet(getAuthStorage('local'), STORAGE_KEYS.USER_EXPIRY)
}

function readStoredUser(): AppUser | null {
  try {
    const stored = getStoredUserPayload()
    return stored ? JSON.parse(stored) as AppUser : null
  } catch (_) {
    return null
  }
}

// The Worker renews a session each time it is used and tells the app its expiry only at sign-in, so the stored expiry
// is a hint: past it the stored session is kept, not shown, and the bootstrap decides.
function storedExpiryHasPassed(): boolean {
  const expiry = getStoredUserExpiry()
  return !!expiry && Date.now() > parseInt(expiry, 10)
}

function clearPersistedAuthState() {
  SESSION_ONLY_STORAGE_KEYS.forEach((key) => {
    safeStorageRemove(getAuthStorage('local'), key)
    safeStorageRemove(getAuthStorage('session'), key)
  })
  safeStorageRemove(getAuthStorage('local'), 'businessos_auth_token')
  safeStorageRemove(getAuthStorage('session'), 'businessos_auth_token')
  safeStorageRemove(getAuthStorage('local'), STORAGE_KEYS.SERVER_START_TIME)
  safeStorageRemove(getAuthStorage('local'), STORAGE_KEYS.OAUTH_LOGIN_PENDING)
  safeStorageRemove(getAuthStorage('local'), STORAGE_KEYS.OAUTH_LINK_PENDING)
  safeStorageRemove(getAuthStorage('local'), STORAGE_KEYS.OAUTH_CALLBACK_RESULT)
}

function persistAuthState({
  user,
  expiryTime,
  sessionDuration,
}: {
  user: AppUser | null
  expiryTime: number | null
  sessionDuration?: unknown
}): void {
  const mode = String(sessionDuration || 'session').trim().toLowerCase() || 'session'
  const primaryStorage = mode === 'session' ? getAuthStorage('session') : getAuthStorage('local')
  const secondaryStorage = mode === 'session' ? getAuthStorage('local') : getAuthStorage('session')

  SESSION_ONLY_STORAGE_KEYS.forEach((key) => safeStorageRemove(secondaryStorage, key))

  safeStorageSet(primaryStorage, STORAGE_KEYS.USER, JSON.stringify(user))
  safeStorageRemove(primaryStorage, 'businessos_auth_token')
  safeStorageRemove(secondaryStorage, 'businessos_auth_token')
  if (expiryTime) safeStorageSet(primaryStorage, STORAGE_KEYS.USER_EXPIRY, String(expiryTime))
  else safeStorageRemove(primaryStorage, STORAGE_KEYS.USER_EXPIRY)
}

function computeSessionExpiryMs(sessionDuration: unknown, sessionExpiresAt: unknown = ''): number | null {
  const normalizedExpiry = String(sessionExpiresAt || '').trim()
  const parsedExpiryMs = normalizedExpiry ? new Date(normalizedExpiry).getTime() : Number.NaN
  if (Number.isFinite(parsedExpiryMs) && parsedExpiryMs > Date.now()) {
    return parsedExpiryMs
  }

  const mode = String(sessionDuration || 'session').trim().toLowerCase()
  if (mode === '30d') return Date.now() + (30 * 24 * 60 * 60 * 1000)
  if (mode === '14d') return Date.now() + (14 * 24 * 60 * 60 * 1000)
  if (mode === '7d') return Date.now() + (7 * 24 * 60 * 60 * 1000)
  if (mode === '3d') return Date.now() + (3 * 24 * 60 * 60 * 1000)
  if (mode === '1d') return Date.now() + (24 * 60 * 60 * 1000)
  return null
}

function readDeviceSettings(): AppSettings {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEYS.DEVICE_SETTINGS) || '{}')
    return parsed && typeof parsed === 'object' ? parsed as AppSettings : {}
  } catch (_) {
    return {}
  }
}

// The UI language this device last chose. `language` is a device-local
// setting (DEVICE_LOCAL_SETTING_KEYS), and mergeSettingsWithDeviceOverrides
// lets the device record win over the server's, so this is the language
// loadSettings would settle on anyway -- known before any request. The route
// preload script vite.config.ts inlines into index.html reads the same key
// to start this pack's download before React loads.
function readStoredUiLanguage(): string {
  return String(readDeviceSettings().language || 'en').trim() || 'en'
}

// I6-1: resolve the stored non-English pack BEFORE the admin root first
// renders, so a Khmer till opens in Khmer instead of painting CORE English
// and then re-rendering the whole app when the pack lands. index.tsx awaits
// this inside the AdminRoot lazy import. English is left to the idle-time
// load in AppProvider on purpose: CORE_ENGLISH_PACK already covers its first
// paint. Never rejects -- a failed or slow pack must not keep the app from
// opening; AppProvider's own effect retries the load after first paint.
export function primeStoredLanguagePack(): Promise<void> {
  const lang = readStoredUiLanguage()
  const loader = LANG_LOADERS[lang]
  if (!loader || CORE_LANGUAGE_CODES.has(lang) || fullyLoadedLangs.has(lang)) return Promise.resolve()
  let waitExpired = false
  const loaded = loader()
    .then((messages) => {
      loadedLangs[lang] = messages
      fullyLoadedLangs.add(lang)
      // Arrived after the admin root already painted: AppProvider's effect may
      // then see the pack as loaded and skip its revision bump, leaving
      // memoised text in English. Flag it so the effect re-renders once.
      if (waitExpired) lateLoadedLangs.add(lang)
    })
    .catch(() => {})
  const waitLimit = new Promise<void>((resolve) => {
    window.setTimeout(() => { waitExpired = true; resolve() }, STARTUP_LANGUAGE_PACK_WAIT_MS)
  })
  return Promise.race([loaded, waitLimit])
}

const lateLoadedLangs = new Set<string>()

function writeDeviceSettings(value: AppSettings): void {
  try {
    localStorage.setItem(STORAGE_KEYS.DEVICE_SETTINGS, JSON.stringify(value || {}))
  } catch (_) {}
}

function writeStoredSessionDuration(value: unknown): string {
  const normalized = normalizeSessionDuration(value)
  try {
    localStorage.setItem(STORAGE_KEYS.SESSION_DURATION, normalized)
  } catch (_) {}
  return normalized
}

function readPendingOauthLink(): AppRecord | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.OAUTH_LINK_PENDING) || ''
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    const startedAt = Number(parsed.startedAt || 0)
    if (!startedAt || (Date.now() - startedAt) > OAUTH_PENDING_TTL_MS) return null
    return parsed as AppRecord
  } catch (_) {
    return null
  }
}

function clearPendingOauthLink() {
  try {
    localStorage.removeItem(STORAGE_KEYS.OAUTH_LINK_PENDING)
  } catch (_) {}
}

function readOauthCallbackResult(): AppRecord | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.OAUTH_CALLBACK_RESULT) || ''
    if (!raw) return null
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed as AppRecord : null
  } catch (_) {
    return null
  }
}

function clearOauthCallbackResult() {
  try {
    localStorage.removeItem(STORAGE_KEYS.OAUTH_CALLBACK_RESULT)
  } catch (_) {}
}

function mergeSettingsWithDeviceOverrides(baseSettings: AppSettings = {}): AppSettings {
  return { ...baseSettings, ...readDeviceSettings() }
}

function normalizeDateInput(value: unknown): Date | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(String(value))
  return Number.isNaN(date?.getTime?.()) ? null : date
}

function buildRuntimeDescriptorFromBootstrap(payload: BootstrapPayload = {}) {
  const organizationPublicId = payload?.organization?.public_id || payload?.user?.organization_public_id || ''
  const runtime = payload?.system?.runtime || {}
  return normalizeRuntimeDescriptor({
    ...runtime,
    serverStartTime: String(runtime.serverStartTime || payload?.system?.serverStartTime || ''),
    organizationPublicId,
  })
}

const PAGE_PERMISSIONS: Record<string, string | null> = {
  dashboard:        'dashboard',
  notes:            null,        // Personal scratchpad -- just needs to be logged in, same as dashboard used to be
  catalog:          'customer_portal',
  promotions:       'promotions',
  pos:              'pos',
  products:         'products',
  inventory:        'inventory',
  branches:         'branches',  // Split from 'inventory' -- own key now, see navigationConfig.ts's note
  sales:            'sales',
  contacts:         'contacts',  // Requires explicit contacts permission
  review:           'review',  // Review/Approval queue page -- Full Access only, own explicit key (see navigationConfig.ts's own note)
  settings:         'settings',
  files:            null,        // Library view is unconditional for any authenticated user (this session) -- matches navigationConfig.ts's own null gate; upload/download/rename/delete still self-gate inside FilesPage.tsx/files.ts on real Full Access to `library`
  // Own key (Sep 16 2026 owner request), not the blanket 'settings' grant --
  // was 'all' (super-admin only), then loosened to 'settings', but an
  // Employee who actually prints receipts all day never carried 'settings'
  // and still couldn't reach the page to change print/paper modes. See
  // coreDataInvariants.ts's default Employee role (carries this key) and
  // routes/settings.ts's settingsBucketPermissionFor (enforces it on write).
  receipt_settings: 'receipt_settings',
  // returns/fees page rows removed (E2): both PAGE ids retired into the
  // Sales hub. Their PERMISSION keys live on unchanged -- the split noted
  // here previously ("returns was 'sales' -- own key so they can be granted
  // independently") still holds; it's only the standalone pages that are
  // gone. canAccessPage's sales-door widening below is the other half.
  server:           'settings',
}

function getInitialAdminPage(publicMode: boolean): string {
  if (publicMode || typeof window === 'undefined') return 'dashboard'
  if (window.location.pathname === '/' && window.location.hash.startsWith('#hub:')) {
    return getHubPageFromLocation(window.location.pathname, window.location.hash) || 'dashboard'
  }
  return getAdminPageFromPath(window.location.pathname) || 'dashboard'
}

function AccessDenied({ t }: { t: (key: string) => string }) {
  // Shared guard view for pages that exist in the shell but are not permitted
  // for the current role.
  return (
    <div className="flex-1 flex flex-col items-center justify-center text-center p-8">
      <div className="text-6xl mb-4">🚫</div>
      <h2 className="text-2xl font-bold text-gray-800 dark:text-white mb-2">{t('access_denied')}</h2>
      <p className="text-gray-500 dark:text-gray-400 max-w-sm"><Sentences text={t('access_denied_desc')} /></p>
    </div>
  )
}

// Module-scope so its component type never changes across AppProvider
// renders. The old inline `AccessDenied: () => <AccessDenied t={t} />` in
// appValue minted a brand-new arrow function (a new component type) on
// EVERY render; App.tsx renders it as JSX (`<AccessDenied/>`), so each
// render of the provider was forcing React to unmount and remount whatever
// was using it. Reading `t` from context here (rather than closing over the
// provider's local `t`) keeps this component reference stable while still
// re-rendering when the language/translations actually change.
function AccessDeniedConnected() {
  const { t } = useApp() as { t: (key: string) => string }
  return <AccessDenied t={t} />
}

export function AppProvider({ children, publicMode = false }: { children: ReactNode; publicMode?: boolean }) {
  // The provider owns the app session lifecycle and hands lightweight helpers
  // to page components so business workflows do not duplicate global state.
  const [user,                setUser]                = useState<AppUser | null>(() => {
    if (publicMode || storedExpiryHasPassed()) return null
    // Recover the signed-in user from sessionStorage/localStorage depending on
    // the last chosen login duration.
    return readStoredUser()
  })
  const [settings,            setSettings]            = useState<AppSettings>({})
  const [productPlan,         setProductPlan]         = useState<ProductPlanSummary | null>(null)
  // From the device record, not 'en': starting on 'en' rendered a Khmer
  // device in English until loadSettings ran, even with its pack in memory.
  const [language,            setLanguage]            = useState(readStoredUiLanguage)
  const [theme,               setTheme]               = useState('light')
  const [page,                setPage]                = useState(() => getInitialAdminPage(publicMode))
  const [signInEpoch,         setSignInEpoch]         = useState(0)
  const [notification,        setNotification]        = useState<AppNotification | null>(null)
  const [writeConflict,       setWriteConflict]       = useState<WriteConflictDetail | null>(null)
  const [langRevision,        setLangRevision]        = useState(0)
  // C5: navigator.storage.persist()'s answer for THIS device. `null` means
  // nobody has asked yet (no signed-in user, or the request is still in
  // flight) and must never be read as "granted". A browser with no Storage
  // Manager at all resolves false here on purpose: it cannot promise
  // persistence either, so the same warning applies to it.
  const [storagePersisted,    setStoragePersisted]    = useState<boolean | null>(null)
  const persistentStorageAskedForRef = useRef<number | null>(null)
  const settingsRef = useRef<AppSettings>({})
  // Settings keys with a save still in flight, so a second save of the same key
  // is never judged "unchanged" against a snapshot that has not caught up.
  const inFlightSettingKeysRef = useRef<Map<string, number>>(new Map())
  const authRecoveryRef = useRef(false)
  const authEstablishedAtRef = useRef(0)
  const writeBlockedNoticeAtRef = useRef(0)
  const lastNotificationRef = useRef<{ message: string; type: string; at: number }>({ message: '', type: '', at: 0 })
  const syncErrorLogAtRef = useRef<Record<string, number>>({})
  /** Above 0: a start or sign-in ended without the shop's settings, or another device changed them. Each call asks anew; only the server's own answer ends it. */
  const [settingsOwed, setSettingsOwed] = useState(0)
  /** Counts what is newer than any read already under way: the shop's answer, a save here, a change elsewhere. Such a read is old when it ends and is dropped. */
  const settingsNews = useRef(0)
  /** The settings may have changed elsewhere: every read under way is old now, and the server is asked. */
  const askForSettings = useCallback(() => {
    settingsNews.current += 1
    setSettingsOwed((count) => count + 1)
  }, [])
  const connectionDropped = useRef(false)
  const [authReady, setAuthReady] = useState(() => {
    if (publicMode) return true
    const hasStoredSession = !!getStoredUserPayload()
    const canProbeServerSession = typeof window !== 'undefined' && typeof getAppApi().getAppBootstrap === 'function'
    if (hasStoredSession && canProbeServerSession) return false
    if (hasStoredSession) return true
    // A user can still be authenticated by the httpOnly server cookie even
    // when local/session storage is empty. Keep the secure shell up until the
    // bootstrap probe confirms whether that cookie belongs to a valid session;
    // otherwise the login route briefly mounts and downloads auth UI on normal
    // admin startup.
    if (canProbeServerSession) return false
    return true
  })
  // Initialize from actual WS state to avoid showing a disconnected badge
  // when the websocket connected before AppContext mounted.
  const [syncConnected,       setSyncConnected]       = useState(() => isWSConnected())
  const [syncChannel,         setSyncChannel]         = useState<SyncChannelUpdate | null>(null)
  const [syncServerUnreachable, setSyncServerUnreachable] = useState(false)
  const connectionWatchRef = useRef<ConnectionWatch | null>(null)

  useEffect(() => {
    settingsRef.current = settings || {}
  }, [settings])

  // Sync URL: when served by the backend, the page origin is the API/WS server.
  // Always use it (never a stale localhost stored from a previous session) so that
  // Cloudflare Tunnel URLs, LAN IPs and localhost:4000 all connect without manual config.
  const [syncUrl, _setSyncUrl] = useState(() => {
    try {
      const isViteDev = window.location.hostname === 'localhost' &&
        (window.location.port === '5173' || window.location.port === '5174')
      if (!isViteDev) {
        // Served by the Node backend: current origin is the API server.
        // Persisting it can wait until after first paint.
        return window.location.origin
      }
      // Vite dev: use stored value (normally points to localhost:4000 backend)
      return localStorage.getItem(STORAGE_KEYS.SYNC_SERVER) || ''
    } catch { return '' }
  })

  useEffect(() => {
    if (publicMode || typeof window === 'undefined' || !syncUrl) return undefined
    const isViteDev = window.location.hostname === 'localhost' &&
      (window.location.port === '5173' || window.location.port === '5174')
    if (isViteDev || sanitizeSyncServerUrl(syncUrl) !== sanitizeSyncServerUrl(window.location.origin)) return undefined

    let idleId: number | null = null
    const persistAutoSyncUrl = () => {
      safeStorageSet(getAuthStorage('local'), STORAGE_KEYS.SYNC_SERVER, syncUrl)
    }
    const timerId = window.setTimeout(() => {
      if (typeof window.requestIdleCallback === 'function') {
        idleId = window.requestIdleCallback(persistAutoSyncUrl, { timeout: INITIAL_SYNC_URL_PERSIST_IDLE_TIMEOUT_MS })
      } else {
        persistAutoSyncUrl()
      }
    }, INITIAL_SYNC_URL_PERSIST_DELAY_MS)

    return () => {
      window.clearTimeout(timerId)
      if (idleId != null && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleId)
      }
    }
  }, [publicMode, syncUrl])

  // A plain connection drop (the browser's offline event, or a failed /health
  // probe) blocks saving at once; the banner and every gate read canWriteToServer.
  useEffect(() => {
    if (publicMode || typeof window === 'undefined') return undefined
    const watch = watchConnection(window, setSyncServerUnreachable, () => navigator.onLine !== false, () => pingServerHealth(true))
    connectionWatchRef.current = watch
    return () => {
      watch.dispose()
      if (connectionWatchRef.current === watch) connectionWatchRef.current = null
    }
  }, [publicMode])
  const recheckConnection = useCallback(() => connectionWatchRef.current?.recheck() ?? Promise.resolve(false), [])

  // Define translation lookup before any hook dependency arrays or callbacks
  // reference it, avoiding render-time TDZ crashes in production bundles.
  const t = useCallback((key: string): string => {
    const localized = loadedLangs[language]?.[key]
    if (localized !== undefined && localized !== null && !isBrokenLocalizedString(localized)) return localized
    const english = loadedLangs.en?.[key]
    if (english !== undefined && english !== null && !isBrokenLocalizedString(english)) return english
    return key
  }, [language, langRevision])

  const readAppBootstrap = useCallback((label = 'App bootstrap'): Promise<BootstrapPayload | null> => {
    const api = getAppApi()
    if (typeof api.getAppBootstrap !== 'function') return Promise.resolve(null)
    const asked = settingsNews.current
    return withLoaderTimeout(
      () => api.getAppBootstrap?.(),
      label,
      APP_BOOTSTRAP_TIMEOUT_MS,
    ).then((payload) => {
      // Its settings are older than what came in the meantime.
      if (asked !== settingsNews.current) askForSettings()
      return payload || null
    }).catch(() => null)
  }, [])

  // Settings (defined before any useEffect that uses it).
  const loadSettings = useCallback(async (options: { force?: boolean; serverOnly?: boolean } = {}): Promise<AppSettings> => {
    try {
      const hasAuthSession = !!getStoredUserPayload()
      if (!hasAuthSession) {
        const fallbackSettings = mergeSettingsWithDeviceOverrides({})
        setSettings(fallbackSettings)
        if (fallbackSettings.login_session_duration) {
          writeStoredSessionDuration(fallbackSettings.login_session_duration)
        }
        if (fallbackSettings.language) setLanguage(fallbackSettings.language)
        if (fallbackSettings.theme) setTheme(fallbackSettings.theme)
        return fallbackSettings
      }
      const api = getAppApi()
      const asked = settingsNews.current
      const serverSettings = await withLoaderTimeout(
        () => api.getSettings?.({ force: options?.force === true, serverOnly: options?.serverOnly === true }),
        'App settings',
        APP_SETTINGS_LOAD_TIMEOUT_MS,
      )
      // Whoever presses for the newest values gets them; the page itself waits for the asking.
      if (asked !== settingsNews.current) return options?.force && serverSettings && Object.keys(serverSettings).length ? mergeSettingsWithDeviceOverrides(serverSettings) : settingsRef.current
      // A transient mirrored/offline read can legitimately resolve to an
      // empty object before its local cache is hydrated. Do not replace an
      // already-rendered settings form with that empty payload: it makes the
      // Settings page appear to reset until the user manually refreshes.
      if (options?.serverOnly && serverSettings && Object.keys(serverSettings).length) {
        settingsNews.current += 1
        setSettingsOwed(0)
      }
      const currentSettings = settingsRef.current && typeof settingsRef.current === 'object' ? settingsRef.current : {}
      const sourceSettings = serverSettings && Object.keys(serverSettings).length
        ? serverSettings
        : (Object.keys(currentSettings).length ? currentSettings : {})
      const mergedSettings = mergeSettingsWithDeviceOverrides(sourceSettings)
      setSettings(mergedSettings)
      if (mergedSettings.login_session_duration) {
        writeStoredSessionDuration(mergedSettings.login_session_duration)
      }
      if (mergedSettings.language) setLanguage(mergedSettings.language)
      if (mergedSettings.theme)    setTheme(mergedSettings.theme)
      return mergedSettings
    } catch (e: unknown) {
      console.warn('[AppContext] loadSettings failed:', getErrorMessage(e, 'unknown error'))
      const currentSettings = settingsRef.current && typeof settingsRef.current === 'object' ? settingsRef.current : {}
      const hasCurrentSettings = Object.keys(currentSettings).length > 0
      const fallbackSettings = hasCurrentSettings ? currentSettings : mergeSettingsWithDeviceOverrides({})
      if (!hasCurrentSettings) setSettings(fallbackSettings)
      if (fallbackSettings.login_session_duration) {
        writeStoredSessionDuration(fallbackSettings.login_session_duration)
      }
      if (fallbackSettings.language) setLanguage(fallbackSettings.language)
      if (fallbackSettings.theme) setTheme(fallbackSettings.theme)
      return fallbackSettings
    }
  }, [])

  // A start the database missed leaves this device's old copy or the built-in values: another rate, no tax, other payment methods. Nothing
  // may be sold with them for longer than it takes to ask again.
  const signedIn = !!user
  useEffect(() => {
    if (!settingsOwed || !signedIn) return undefined
    return askAgain(() => loadSettings({ serverOnly: true }))
  }, [loadSettings, settingsOwed, signedIn])
  // The device's copy first and to its end: an old copy that comes late must not cover the answer of the asking.
  const startWithoutSettings = useCallback(async () => {
    await loadSettings()
    setSettingsOwed((count) => count + 1)
  }, [loadSettings])

  type LocalBusinessStateResetOptions = {
    clearAuth?: boolean
    preserveOrganization?: boolean
    preserveRuntimeMeta?: boolean
    preserveSessionDuration?: boolean
    preserveSyncServer?: boolean
    preserveOfflineWork?: boolean
    preserveUiDrafts?: boolean
    preserveUnresolvedCheckouts?: boolean
  }
  // Storage/cache reset without the quarantine guard or a new read-session
  // marker. Only the confirmed sign-out path calls it directly, under the
  // cookie-admission lock (see prepareConfirmedSignoutUi); everything else goes
  // through clearLocalBusinessState below.
  const resetLocalBusinessState = useCallback(async (options: LocalBusinessStateResetOptions = {}) => {
    // A till checkout sent with no confirmed answer outlives its orders:
    // re-ringing it after this reset would record the sale twice.
    if (options.preserveUnresolvedCheckouts === true) keepUnresolvedPosCheckouts()
    await resetClientRuntimeState({
      // Only an explicit clearAuth: false keeps the signed-in account: a
      // permission or runtime refresh is the same user, so its stored account
      // stays put. Sign-out and session expiry pass true. (ee4e9a3f3 dropped
      // this line, so every refresh deleted the stored user until bootstrap.)
      clearAuth: options.clearAuth !== false,
      preserveDeviceSettings: true,
      preserveSyncServer: options.preserveSyncServer !== false,
      preserveSessionDuration: options.preserveSessionDuration !== false,
      preserveRuntimeMeta: options.preserveRuntimeMeta === true,
      preserveOrganization: options.preserveOrganization === true,
      preserveOfflineWork: options.preserveOfflineWork === true,
      preserveServiceWorker: options.preserveOfflineWork === true,
      preserveUiDrafts: options.preserveUiDrafts === true,
      preserveUnresolvedCheckouts: options.preserveUnresolvedCheckouts === true,
    }).catch(() => {})
    cacheClearAll()
  }, [])

  const clearLocalBusinessState = useCallback(async (options: LocalBusinessStateResetOptions = {}) => {
    if (isActorSessionQuarantined()) return
    resetActorReadSession()
    await resetLocalBusinessState(options)
  }, [resetLocalBusinessState])

  const handleUnauthorizedSession = useCallback(async (message = 'Please sign in again to continue.'): Promise<void> => {
    if (isActorSessionQuarantined()) return
    disconnectWS()
    forgetActorWriteAccount()
    await clearLocalBusinessState({
      clearAuth: true,
      preserveSyncServer: true,
      preserveSessionDuration: true,
      preserveRuntimeMeta: true,
      preserveOfflineWork: true,
      preserveUiDrafts: true,
    })
    if (isActorSessionQuarantined()) return
    setUser(null)
    setPage('dashboard')
    setAuthReady(true)
    clearPersistedAuthState()
    setSyncConnected(false)
    setSyncServerUnreachable(false)
    setNotification({ message, type: 'error', id: Date.now() })
  }, [clearLocalBusinessState])

  const applyBootstrapPayload = useCallback(async (
    payload: BootstrapPayload | null,
    options: { fallbackUser?: AppUser | null; actorReconciliation?: boolean } = {},
  ): Promise<{
    group: OrganizationPayload | null
    organization: OrganizationPayload | null
    settings: AppSettings
    system: BootstrapSystemPayload | null
    user: AppUser | null
  }> => {
    assertNoUnresolvedSignout()
    if (isActorSessionQuarantined() && !options.actorReconciliation) throw new Error('Session reconciliation is required.')
    const safePayload = payload || {}
    const fallbackUser = options.fallbackUser || null
    const nextUser = safePayload?.user || fallbackUser || null
    const runtimeDescriptor = buildRuntimeDescriptorFromBootstrap(safePayload)
    const storedRuntimeDescriptor = readStoredRuntimeDescriptor()
    const hardRuntimeReset = shouldResetForRuntimeChange(storedRuntimeDescriptor, runtimeDescriptor)
    if (hardRuntimeReset) {
      // On Cloudflare only the organization changes the runtime: another
      // organization's account signed in here. The previous account's
      // unresolved checkouts stay theirs (bound to account, organization and
      // server) for when they sign back in.
      await clearLocalBusinessState({
        clearAuth: false,
        preserveSyncServer: true,
        preserveSessionDuration: true,
        preserveUnresolvedCheckouts: true,
      })
      if (isActorSessionQuarantined()) throw new Error('Session reconciliation is required.')
    }
    // The data epoch is the one runtime field that never resets the account's local state: a restore keeps the same database, so a
    // new epoch only drops caches (api/epochReset.ts) and the drafts and carts stay. A bootstrap that carries none (an older Worker,
    // an unreadable epoch row) leaves the stored one in place.
    installDataEpochReset()
    const storedDataEpoch = hardRuntimeReset ? '' : storedRuntimeDescriptor.dataEpoch
    seedDataEpoch(storedDataEpoch)
    observeDataEpoch(runtimeDescriptor.dataEpoch, 'bootstrap')
    writeStoredRuntimeDescriptor({ ...runtimeDescriptor, dataEpoch: runtimeDescriptor.dataEpoch || storedDataEpoch })

    // Same guard loadSettings has: the offline / invalid-session / recovery
    // bootstrap fallbacks legitimately carry `settings: {}` — replacing live
    // server settings with that empty blob mid-session silently reverts every
    // settings-driven surface to defaults (POS exchange rates, payment
    // methods, receipt settings) and blanks the Settings form. Keep what we
    // already have unless the payload actually brought settings.
    const payloadSettings = safePayload?.settings && typeof safePayload.settings === 'object'
      ? safePayload.settings as AppSettings
      : {}
    const currentSettings = settingsRef.current && typeof settingsRef.current === 'object'
      ? settingsRef.current
      : {}
    const mergedSettings = mergeSettingsWithDeviceOverrides(
      Object.keys(payloadSettings).length ? payloadSettings : currentSettings,
    )

    setSettings(mergedSettings)
    if (Object.keys(payloadSettings).length) settingsNews.current += 1
    // The offline, invalid-session and recovery fallbacks carry no system block: keep the plan already known rather than reading it as "everything allowed".
    const bootstrapPlan = readProductPlan(safePayload?.system)
    if (bootstrapPlan) setProductPlan(bootstrapPlan)
    if (mergedSettings.login_session_duration) {
      writeStoredSessionDuration(mergedSettings.login_session_duration)
    }
    if (mergedSettings.language) setLanguage(mergedSettings.language)
    if (mergedSettings.theme) setTheme(mergedSettings.theme)

    if (nextUser) {
      // A cold iOS relaunch can retain the HttpOnly session cookie while the
      // previous browsing context's sessionStorage is gone. Recreate the
      // client-side session marker before starting WS/maintenance; both are
      // intentionally gated on that marker on the protected admin host.
      const sessionDuration = String(
        mergedSettings.login_session_duration
        || safeStorageGet(getAuthStorage('local'), STORAGE_KEYS.SESSION_DURATION)
        || DEFAULT_SESSION_DURATION,
      )
      const storedExpiry = Number(getStoredUserExpiry())
      const expiryTime = Number.isFinite(storedExpiry) && storedExpiry > Date.now()
        ? storedExpiry
        : computeSessionExpiryMs(sessionDuration, safePayload.sessionExpiresAt || '')
      const storedBefore = readStoredUser()
      if (organizationNewlyAssigned(storedBefore, nextUser)) {
        adoptOrganizationForWorkDrafts(nextUser.id, nextUser.organization_id)
      }
      persistAuthState({ user: nextUser, expiryTime, sessionDuration })
      setUser(nextUser)
      getAppApi().ensureSessionRecoveryListeners?.()
      if (!options?.actorReconciliation) {
        resumeWS()
        startHealthCheck()
      }
    }

    const organization = safePayload?.organization
    const group = safePayload?.group
    if (organization?.slug || organization?.public_id || organization?.name) {
      safeStorageSet(getAuthStorage('local'), STORAGE_KEYS.ORGANIZATION, JSON.stringify({
        id: organization.id || null,
        name: organization.name || '',
        slug: organization.slug || '',
        public_id: organization.public_id || '',
        group_id: group?.id || null,
        group_name: group?.name || '',
        group_slug: group?.slug || '',
      }))
    }

    if (safePayload?.system?.serverStartTime) {
      safeStorageSet(getAuthStorage('local'), STORAGE_KEYS.SERVER_START_TIME, String(safePayload.system.serverStartTime))
    }
    replaceAssetBaseFromBootstrap(safePayload)

    return {
      user: nextUser,
      settings: mergedSettings,
      system: safePayload?.system || null,
      organization: organization || null,
      group: group || null,
    }
  }, [clearLocalBusinessState])

  const reconciledActorRef = useRef<{ marker: string | null; user: AppUser } | null>(null)
  const confirmedSignoutRef = useRef<string | null>(null)
  useEffect(() => {
    const token = confirmedSignoutRef.current
    if (!token || user !== null) return
    confirmedSignoutRef.current = null
    if (acknowledgeConfirmedSignout(token)) {
      completeActorSessionReconciliation(actorSessionReconciliationMarker())
      setAuthReady(true)
    }
  }, [user])
  useEffect(() => {
    const reconciled = reconciledActorRef.current
    if (!reconciled || reconciled.user !== user) return
    reconciledActorRef.current = null
    if (completeActorSessionReconciliation(reconciled.marker)) {
      setAuthReady(true)
      resumeWS()
      startHealthCheck()
    }
  }, [user])

  useEffect(() => {
    if (publicMode) return
    let disposed = false
    let running = 0
    let requestedMarker: string | null | undefined
    let requestedSignout: string | undefined
    const reconcile = async (force = false) => {
      if (!isActorSessionQuarantined()) return
      const signout = readSignoutIntent()
      if (signout?.phase === 'confirmed' && !isSignoutBlocked()) return
      if (signout && isSignoutBlocked()) {
        flushPendingWorkDrafts()
        disconnectWS()
        if (signout.phase === 'confirmed') {
          // The server proved the old cookie is gone: run the account cleanup a
          // completed logout always ran (A's cart, drafts, legacy pos_* keys,
          // mirrors), keeping queued offline sales and device settings. It runs
          // under the admission lock while this tombstone is current, so no
          // newer account can be signed in yet. Nothing is erased while the
          // sign-out is still unresolved (the pending branch below). No
          // resetActorReadSession here: logout already rotated the marker, and
          // rotating it again from each tab would re-quarantine the others.
          const prepared = await prepareConfirmedSignoutUi(signout.token, async () => {
            // Signed out: from now a missing stored user is nobody, as on expiry.
            forgetActorWriteAccount()
            await resetLocalBusinessState({
              clearAuth: true,
              preserveSyncServer: true,
              preserveSessionDuration: true,
              preserveRuntimeMeta: true,
              preserveOfflineWork: true,
              preserveUnresolvedCheckouts: true,
            }).catch(() => {})
            if (disposed) return
            clearPersistedAuthState()
            confirmedSignoutRef.current = signout.token
            setUser(null)
            setPage('dashboard')
          })
          if (!prepared || disposed) return
          if (user === null && acknowledgeConfirmedSignout(signout.token)) {
            confirmedSignoutRef.current = null
            completeActorSessionReconciliation(actorSessionReconciliationMarker())
            setAuthReady(true)
          }
          return
        }
        if (!force && requestedSignout === signout.token) return
        requestedSignout = signout.token
        await recoverUnresolvedSignout(signout, force).catch(() => {})
        return
      }
      const marker = actorSessionReconciliationMarker()
      if (!force && requestedMarker === marker) return
      requestedMarker = marker
      const request = ++running
      // Save registered work locally, never submit/replay it. Old components
      // remain mounted and hidden by App's independent quarantine surface.
      flushPendingWorkDrafts()
      if (marker !== actorSessionReconciliationMarker()) return
      disconnectWS()
      setAuthReady(false)
      if (isActorCookieMutationPending()) {
        setActorSessionQuarantineStatus(actorCookieMutationPendingStatus())
        return
      }
      setActorSessionQuarantineStatus('checking')
      try {
        const payload = await readActorSessionRecoveryBootstrap() as BootstrapPayload
        if (disposed || request !== running || marker !== actorSessionReconciliationMarker()) return
        const nextUser = payload?.user
        if (!isSameReconciledActor(user, nextUser)) { setActorSessionQuarantineStatus('different-account'); return }
        if (shouldResetForRuntimeChange(readStoredRuntimeDescriptor(), buildRuntimeDescriptorFromBootstrap(payload))) {
          setActorSessionQuarantineStatus('reload-required'); return
        }
        // Same actor only. React must commit the refreshed permission snapshot
        // before the effect above removes the overlay or re-enables dispatch.
        reconciledActorRef.current = { marker, user: nextUser! }
        await applyBootstrapPayload(payload, { actorReconciliation: true })
        if (marker !== actorSessionReconciliationMarker()) reconciledActorRef.current = null
      } catch {
        if (!disposed && request === running && marker === actorSessionReconciliationMarker()) {
          setActorSessionQuarantineStatus('unavailable')
        }
      }
    }
    const unsubscribe = subscribeActorSessionQuarantine(() => { void reconcile() })
    const retry = () => { void reconcile(true) }
    window.addEventListener(ACTOR_SESSION_RETRY_EVENT, retry)
    window.addEventListener(SIGNOUT_RETRY_EVENT, retry)
    void reconcile()
    return () => { disposed = true; running++; unsubscribe(); window.removeEventListener(ACTOR_SESSION_RETRY_EVENT, retry); window.removeEventListener(SIGNOUT_RETRY_EVENT, retry) }
  }, [applyBootstrapPayload, publicMode, resetLocalBusinessState, user])

  // Sync event listeners (loadSettings is defined above).
  const permissionRefreshRef = useRef(createPermissionRefreshAccumulator())
  const permissionRefreshTimerRef = useRef<number | null>(null)
  const schedulePermissionRefreshRef = useRef<() => void>(() => {})
  useEffect(() => {
    if (publicMode) {
      permissionRefreshRef.current = createPermissionRefreshAccumulator()
      return undefined
    }
    const hasRecoverableSession = !!(user?.id || getStoredUserPayload())
    if (!hasRecoverableSession) permissionRefreshRef.current = createPermissionRefreshAccumulator()
    if (!hasRecoverableSession) {
      setSyncConnected(false)
      setSyncServerUnreachable(false)
      return undefined
    }
    ensureSyncUpdateCacheListener()
    installDataEpochReset()

    let disposed = false
    const syncScheduler = createSyncChannelScheduler({
      setTimeout: (callback, delayMs) => window.setTimeout(callback, delayMs),
      clearTimeout: (timer) => window.clearTimeout(timer),
    })
    const refreshPermissions = async () => {
      permissionRefreshTimerRef.current = null
      const accumulator = permissionRefreshRef.current
      if (!beginPermissionRefresh(accumulator)) return
      try {
        if (accumulator.activeVerifyOnly) {
          // A tab resumed after its socket dropped: a users/roles push may
          // have been missed. One bootstrap read settles it; the full reset
          // (and the other tabs' quarantine it causes) runs only on a change.
          const current = await readAppBootstrap('Runtime bootstrap')
          if (disposed) return
          if (current?.unauthorized) {
            await handleUnauthorizedSession(current.authError || 'Please sign in again to continue.')
          } else if (current?.user && !current.offline && permissionSnapshotKey(current.user) !== permissionSnapshotKey(user)) {
            escalatePermissionRefresh(accumulator)
          }
          return
        }
        await clearLocalBusinessState({
          clearAuth: false,
          preserveSyncServer: true,
          preserveSessionDuration: true,
          preserveOfflineWork: true,
          preserveUiDrafts: true,
        })
        if (disposed) return
        const bootstrap = await readAppBootstrap('Runtime bootstrap')
        if (disposed) return
        if (bootstrap?.user) {
          await applyBootstrapPayload(bootstrap, { fallbackUser: user || null })
        } else if (bootstrap?.unauthorized) {
          await handleUnauthorizedSession(bootstrap.authError || 'Please sign in again to continue.')
        } else if (!getStoredUserPayload()) {
          await loadSettings().catch(() => {})
        }
      } finally {
        const needsAnotherRefresh = finishPermissionRefresh(accumulator)
        if (permissionRefreshRef.current === accumulator && needsAnotherRefresh) {
          schedulePermissionRefreshRef.current()
        }
      }
    }
    const schedulePermissionRefresh = () => {
      if (disposed) return
      if (permissionRefreshTimerRef.current != null) {
        window.clearTimeout(permissionRefreshTimerRef.current)
      }
      permissionRefreshTimerRef.current = window.setTimeout(() => {
        void refreshPermissions().catch(() => {})
      }, SYNC.EVENT_DEBOUNCE_MS)
    }
    schedulePermissionRefreshRef.current = schedulePermissionRefresh
    if (permissionRefreshRef.current.pending) schedulePermissionRefresh()

    const onUpdate = (e: Event) => {
      const detail = eventDetail<{ channel?: string; reason?: string | null; source?: string | null; ownSettingsWrite?: boolean; payload?: { action?: string; id?: string | number; writeId?: string } | null }>(e)
      const channel = String(detail.channel || '')
      if (!channel) return
      // The Worker broadcasts a settings write to every socket, this tab's
      // included. This tab saved it, already holds the values and has already
      // told its pages through its own dispatch, so the echo does nothing.
      if (channel === 'settings' && isOwnSettingsWrite(detail.payload)) return
      const roleId = (user as { role_id?: string | number | null } | null)?.role_id
      if (notePermissionRefreshIntent(permissionRefreshRef.current, detail, { userId: user?.id, roleId })) {
        schedulePermissionRefresh()
      }
      // Settings changes from other devices apply immediately; no reload needed.
      // A resume with the socket open throughout missed no settings push.
      // A save made in this tab is not re-read: its answer already carried the
      // saved values (see saveSettings). A timer of its own: the scheduler below
      // keeps only the newest event of a channel, and a change must not be lost.
      if (channel === 'settings' && detail.reason !== FOREGROUND_RESUME_REASON && !detail.ownSettingsWrite) {
        window.setTimeout(() => { if (!isOwnSettingsWrite(detail.payload)) askForSettings() }, SYNC.EVENT_DEBOUNCE_MS)
      }
      syncScheduler.schedule(channel, isRemoteSyncUpdate(detail), detail.source || null, (source) => {
        setSyncChannel({
          channel,
          ts: Date.now(),
          reason: detail.reason || null,
          source,
          ...(detail.ownSettingsWrite ? { ownSettingsWrite: true } : {}),
        })
      })
    }
    const onStatus = (e: Event) => {
      const detail = eventDetail<{ connected?: boolean }>(e)
      setSyncConnected(detail.connected === true)
      if (detail.connected !== true) connectionDropped.current = true
      else {
        setSyncServerUnreachable(false)
        // A change made while the connection was down was never told.
        if (connectionDropped.current) askForSettings()
        connectionDropped.current = false
      }
    }
    // websocket.ts announces every open and close as sync:status (onStatus
    // above). Until F2 this also polled isWSConnected() every 500 ms and then
    // every 3 s for the whole session, only to catch a socket that opened
    // before this listener existed. One read at registration covers that
    // gap; every later change arrives as an event.
    const connectedAtRegistration = isWSConnected()
    setSyncConnected(connectedAtRegistration)
    if (connectedAtRegistration) setSyncServerUnreachable(false)
    const onError = (e: Event) => {
      const detail = eventDetail<{
        channel?: string
        error?: string
        message?: string
        status?: number | string
        transient?: boolean
      }>(e)
      const status = Number(detail.status || 0)
      const transient = detail.transient === true || isTransientGatewayError(status)
      const key = `${detail.channel || 'unknown'}:${detail.error || detail.message || ''}:${status || ''}`
      const now = Date.now()
      const minIntervalMs = transient ? 30000 : 8000
      if ((now - Number(syncErrorLogAtRef.current[key] || 0)) < minIntervalMs) return
      syncErrorLogAtRef.current[key] = now
      if (transient) {
        console.warn('[sync:transient]', detail)
        return
      }
      console.error('[sync:error]', detail)
      // The SyncErrorBanner in App.tsx picks this up via its own listener.
    }
    const onWriteBlocked = (e: Event) => {
      const detail = eventDetail<{ reason?: string }>(e)
      setSyncServerUnreachable(true)
      if (detail.reason !== 'server_not_configured') {
        setSyncConnected(false)
      }
      const now = Date.now()
      if ((now - writeBlockedNoticeAtRef.current) < 4000) return
      writeBlockedNoticeAtRef.current = now
    }
    const onRuntimeMismatch = (e: Event) => {
      const detail = eventDetail<{ backend?: { frontend?: { hash?: string } } }>(e)
      const runtimeHash = String(detail.backend?.frontend?.hash || '').trim()
      setSyncServerUnreachable(true)
      // The app never restarts on its own (owner rule, CACHE-LIFECYCLE R6): a build mismatch raises the "Restart now" bar and does
      // nothing else, whether or not work is open. The bar is the one way through: restartIntoLatestApp() refuses while unfinished work
      // is open and says so there. Every debounced draft is saved now so a restart the user chooses later loses nothing.
      flushPendingWorkDrafts()
      window.dispatchEvent(new CustomEvent('sync:app-update-available', {
        detail: {
          reason: 'runtime_mismatch',
          message: 'New version ready',
          version: runtimeHash,
          ts: Date.now(),
        },
      }))
    }
    const onConflict = (e: Event) => {
      const detail = eventDetail<WriteConflictDetail>(e)
      // The open sale detail states a refused line edit beside the edit and
      // reloads that exact sale itself; a second dialog would cover it.
      if (['sales:amend', 'sales:addItems'].includes(String(detail.channel || ''))) return
      // Likewise a fee delete refused as stale and an approval refused because the record changed after it was
      // requested: the Expense page and the Review Queue say what happened in the operator's language and reload
      // themselves, so a generic "Item changed on another device" dialog over them would only contradict that.
      if (['fees:delete', 'review:approve'].includes(String(detail.channel || ''))) return
      const entity = String(detail.entity || '').trim().toLowerCase()
      const entityLabel = CONFLICT_ENTITY_LABELS[entity] || 'Item'
      if (entity === 'settings') {
        const noticeId = Date.now()
        setNotification({ message: t('settings_write_conflict') || 'Settings changed elsewhere. Latest loaded.', type: 'warning', id: noticeId })
        window.setTimeout(() => {
          setNotification((current) => (current?.id === noticeId ? null : current))
        }, 8000)
        return
      }
      const message = t('write_conflict_older_version') || 'Changed on another device.'
      const noticeId = Date.now()
      setNotification({ message, type: 'error', id: noticeId })
      window.setTimeout(() => {
        setNotification((current) => (current?.id === noticeId ? null : current))
      }, 8000)
      setWriteConflict({
        ...detail,
        entity,
        entityLabel,
        id: noticeId,
      })
    }
    const onProductNotes = (e: Event) => {
      for (const message of productNoteSentences(eventDetail(e), t)) emitToast({ message, type: 'info', duration: NOTIFICATION_ALERT_MS })
    }
    const onUnauthorized = (e: Event) => {
      const detail = eventDetail<{ error?: string }>(e)
      const message = detail.error || 'Please sign in again to continue.'
      const hasRecoverableSession = !!(user?.id || getStoredUserPayload())
      if (!hasRecoverableSession) {
        return
      }
      // A single page load/navigation can fire several API calls in the same
      // tick (bootstrap, notifications summary, import-jobs, org search,
      // etc). If one of them 401s because of a transient blip -- an edge
      // hiccup, a session cookie that hadn't finished writing yet, a brief
      // backend restart -- the rest of that same burst land here too,
      // within milliseconds of each other. This used to only run a
      // recovery check (a fresh bootstrap call confirming whether the
      // session is actually dead) for the FIRST 401, and only within 8s of
      // login -- every other 401 in the burst, and any 401 arriving later
      // in a normal session, skipped straight to an immediate logout even
      // though the very next moment's recovery check might have found the
      // session was fine all along. That's what caused "logged out on some
      // pages but not others" -- whichever request's 401 lost the race got
      // to force the logout before the others (or the shared recovery
      // check) had a chance to say otherwise.
      //
      // Now every 401 always triggers (or, if one is already pending,
      // shares) a single in-flight recovery check, regardless of how long
      // ago the session was established, and only that check's own result
      // decides whether to log out -- once, for the whole burst.
      if (authRecoveryRef.current) {
        return
      }
      authRecoveryRef.current = true
      const recoveryScope = captureActorReadScope()
      window.setTimeout(async () => {
        if (disposed || !isActorReadScopeCurrent(recoveryScope, false)) { authRecoveryRef.current = false; return }
        try {
          const bootstrap = await readAppBootstrap('Auth recovery bootstrap')
          if (disposed || !isActorReadScopeCurrent(recoveryScope, false)) { authRecoveryRef.current = false; return }
          if (bootstrap?.user) {
            await applyBootstrapPayload(bootstrap, { fallbackUser: user || null })
            authRecoveryRef.current = false
            return
          }
          if (bootstrap?.unauthorized) {
            authRecoveryRef.current = false
            await handleUnauthorizedSession(bootstrap.authError || message)
            return
          }
        } catch (_) {}
        authRecoveryRef.current = false
      }, 180)
    }
    window.addEventListener('sync:update', onUpdate)
    window.addEventListener('sync:status', onStatus)
    window.addEventListener('sync:error',  onError)
    window.addEventListener('sync:write-blocked', onWriteBlocked)
    window.addEventListener('runtime:api-mismatch', onRuntimeMismatch)
    window.addEventListener('runtime:version-mismatch', onRuntimeMismatch)
    window.addEventListener('sync:conflict', onConflict)
    window.addEventListener('auth:unauthorized', onUnauthorized)
    window.addEventListener(PRODUCT_NOTES_EVENT, onProductNotes)
    return () => {
      disposed = true
      if (permissionRefreshTimerRef.current != null) {
        window.clearTimeout(permissionRefreshTimerRef.current)
        permissionRefreshTimerRef.current = null
      }
      if (schedulePermissionRefreshRef.current === schedulePermissionRefresh) {
        schedulePermissionRefreshRef.current = () => {}
      }
      window.removeEventListener('sync:update', onUpdate)
      window.removeEventListener('sync:status', onStatus)
      window.removeEventListener('sync:error',  onError)
      window.removeEventListener('sync:write-blocked', onWriteBlocked)
      window.removeEventListener('runtime:api-mismatch', onRuntimeMismatch)
      window.removeEventListener('runtime:version-mismatch', onRuntimeMismatch)
      window.removeEventListener('sync:conflict', onConflict)
      window.removeEventListener('auth:unauthorized', onUnauthorized)
      window.removeEventListener(PRODUCT_NOTES_EVENT, onProductNotes)
      syncScheduler.dispose()
    }
  }, [applyBootstrapPayload, handleUnauthorizedSession, loadSettings, publicMode, readAppBootstrap, t, user])

  // OTP login event listener.
  useEffect(() => {
    const handleOtpLogin = async (e: Event) => {
      if (isActorSessionQuarantined()) return
      const otpUser = eventDetail<AppUser & { sessionDuration?: string; sessionExpiresAt?: string; password?: unknown; otp_secret?: unknown }>(e)
      if (!otpUser) return
      const retiredTokenKey = `auth${'Token'}`
      const { password: _pw, otp_secret: _sec, [retiredTokenKey]: _retiredAuthValue, sessionDuration = 'session', ...safeUser } = otpUser

      const expiryTime = computeSessionExpiryMs(sessionDuration, otpUser.sessionExpiresAt || '')

      try {
        persistAuthState({ user: safeUser, expiryTime, sessionDuration })
        if (safeUser?.organization_slug || safeUser?.organization_public_id || safeUser?.organization_name) {
          safeStorageSet(getAuthStorage('local'), STORAGE_KEYS.ORGANIZATION, JSON.stringify({
            id: safeUser.organization_id || null,
            name: safeUser.organization_name || '',
            slug: safeUser.organization_slug || '',
            public_id: safeUser.organization_public_id || '',
            group_id: safeUser.organization_group_id || null,
            group_name: safeUser.organization_group_name || '',
            group_slug: safeUser.organization_group_slug || '',
          }))
        }
      } catch (_) {}

      setAuthReady(false)
      authEstablishedAtRef.current = Date.now()
      const otpScope = captureActorReadScope()
      const otpMarker = actorSessionReconciliationMarker()
      const bootstrap = await readAppBootstrap('OTP login bootstrap')
      if (!isActorReadScopeCurrent(otpScope, false)) return
      if (bootstrap?.unauthorized) {
        await handleUnauthorizedSession(bootstrap.authError || 'Please sign in again to continue.')
      } else if (bootstrap && !bootstrap.offline) {
        await applyBootstrapPayload(bootstrap, { fallbackUser: safeUser })
      } else {
        setUser(safeUser)
        await startWithoutSettings()
      }
      if (isActorSessionQuarantined() || otpMarker !== actorSessionReconciliationMarker()) return
      setAuthReady(true)
      // settingsRef, not the settings state var, so this reads whatever
      // loadSettings()/applyBootstrapPayload() just wrote above rather than
      // a stale pre-login snapshot -- see settingsRef's own assignment
      // effect for why callbacks read it instead of closing over `settings`.
      setSignInEpoch((epoch) => epoch + 1)
      setPage(resolveAdminLandingPage(settingsRef.current.default_landing_page))
    }
    window.addEventListener('otp:login', handleOtpLogin)
    return () => window.removeEventListener('otp:login', handleOtpLogin)
  }, [applyBootstrapPayload, handleUnauthorizedSession, readAppBootstrap, startWithoutSettings])

  // S-auth4b owner requirement (27 Sep 2026): whichever way this account got
  // here -- a sign-in payload without the flag, a session from before it, or
  // another device signing the account in with the publicly known password --
  // a call the Worker refuses with 403 password_change_required (api/http.ts)
  // shows the change screen (App.tsx) instead of an app whose every call
  // fails. A refusal of a request sent before the flag last cleared (this
  // tab's own successful change, a bootstrap) is stale and ignored; otherwise
  // a slow poll answered after the change would bring the screen back.
  const passwordChangeClearedAtRef = useRef(0)
  const mustChangePassword = Number(user?.must_change_password || 0) === 1
  const wasMustChangePasswordRef = useRef(mustChangePassword)
  useEffect(() => {
    if (wasMustChangePasswordRef.current && !mustChangePassword) passwordChangeClearedAtRef.current = currentApiRequestSequence()
    wasMustChangePasswordRef.current = mustChangePassword
  }, [mustChangePassword])

  useEffect(() => {
    const persistUser = (next: AppUser) => {
      const expiry = getStoredUserExpiry()
      const expiryTime = expiry ? Number(expiry) : null
      const currentMode = safeStorageGet(getAuthStorage('local'), STORAGE_KEYS.SESSION_DURATION) || DEFAULT_SESSION_DURATION
      persistAuthState({
        user: next,
        expiryTime: Number.isFinite(expiryTime) ? expiryTime : null,
        sessionDuration: currentMode,
      })
    }
    const handleUserUpdated = (e: Event) => {
      if (isActorSessionQuarantined()) return
      const nextUser = eventDetail<AppUser>(e)
      if (!nextUser) return
      // The change screen's own success clears the flag here: mark it now,
      // before any refusal already on its way back can be handled.
      if ('must_change_password' in nextUser && Number(nextUser.must_change_password || 0) !== 1) {
        passwordChangeClearedAtRef.current = currentApiRequestSequence()
      }
      setUser((prev: AppUser | null) => {
        if (!prev || Number(prev.id) !== Number(nextUser.id)) return prev
        const merged = { ...prev, ...nextUser }
        persistUser(merged)
        return merged
      })
    }
    const handlePasswordChangeRequired = (e: Event) => {
      if (isActorSessionQuarantined()) return
      const sequence = Number(eventDetail<{ sequence?: number }>(e)?.sequence || 0)
      if (sequence <= passwordChangeClearedAtRef.current) return
      setUser((prev: AppUser | null) => {
        if (!prev || Number(prev.must_change_password || 0) === 1) return prev
        const flagged = { ...prev, must_change_password: 1 }
        persistUser(flagged)
        return flagged
      })
    }

    window.addEventListener('user:updated', handleUserUpdated)
    window.addEventListener(PASSWORD_CHANGE_REQUIRED_EVENT, handlePasswordChangeRequired)
    return () => {
      window.removeEventListener('user:updated', handleUserUpdated)
      window.removeEventListener(PASSWORD_CHANGE_REQUIRED_EVENT, handlePasswordChangeRequired)
    }
  }, [])

  // Startup: load settings, fetch config, and health-check the server.
  const startupDone = useRef(false)
  useEffect(() => {
    if (startupDone.current) return
    startupDone.current = true

    if (publicMode) {
      setAuthReady(true)
      setSyncConnected(false)
      setSyncServerUnreachable(false)
      return
    }

    // Non-blocking async sync URL discovery activates the sync server
    // connection without blocking the initial render.
    const adoptHeldSession = () => {
      const heldSession = isActorSessionQuarantined() ? null : readStoredUser()
      if (heldSession) setUser((current) => current || heldSession)
    }

    const discoverSyncUrl = async () => {
      try {
        const storedUser = getStoredUserPayload()
        const hasStoredSession = !!storedUser
        const canProbeServerSession = typeof getAppApi().getAppBootstrap === 'function'

        if (!hasStoredSession && !canProbeServerSession) {
          setAuthReady(true)
          loadSettings()
        }

        const isViteDev = window.location.hostname === 'localhost' &&
          (window.location.port === '5173' || window.location.port === '5174')

        // When served by the backend, the current origin IS the API/WS server.
        // Never trust a stale stored URL (e.g. localhost set from a different device).
        const effectiveUrl = isViteDev
          ? sanitizeSyncServerUrl(localStorage.getItem(STORAGE_KEYS.SYNC_SERVER) || syncUrl)
          : sanitizeSyncServerUrl(window.location.origin)

        if (effectiveUrl) {
          getAppApi().setSyncServerUrl?.(effectiveUrl)

          const runStartupHealthProbe = () => {
            pingServerHealth()
              .then((result) => {
                setSyncServerUnreachable(result.cloudflareAccessRequired ? false : !result.online)
              })
              .catch(() => setSyncServerUnreachable(true))
          }

          if (canProbeServerSession) {
            if (!hasStoredSession) {
              loadSettings().catch(() => {})
            } else {
              setAuthReady(true)
            }
            let settled = false
            const authReadyWatchdog = window.setTimeout(() => {
              if (settled) return
              console.warn(`[AppContext] App bootstrap is taking too long; showing ${hasStoredSession ? 'the shell with stored session data' : 'the sign-in shell'}.`)
              setAuthReady(true)
              loadSettings().catch(() => {})
            }, 10_000)
            Promise.resolve()
              .then(() => readAppBootstrap('App bootstrap'))
              .then(async (bootstrap) => {
                if (!bootstrap) {
                  runStartupHealthProbe()
                  void startWithoutSettings()
                  return
                }
                if (bootstrap?.offline) {
                  setSyncServerUnreachable(true)
                  void startWithoutSettings()
                  return
                }
                if (bootstrap?.unauthorized) {
                  await handleUnauthorizedSession(bootstrap.authError || 'Please sign in again to continue.')
                  setSyncServerUnreachable(false)
                  return
                }
                await applyBootstrapPayload(bootstrap)
                const runtime = bootstrap?.system?.runtime
                if (runtime && typeof runtime === 'object') {
                  primeServerHealthFromRuntime(runtime as AppRecord)
                  setSyncServerUnreachable(false)
                } else {
                  runStartupHealthProbe()
                }
              })
              .catch(() => {
                runStartupHealthProbe()
              })
              .finally(() => {
                settled = true
                window.clearTimeout(authReadyWatchdog)
                adoptHeldSession()
                setAuthReady(true)
              })
          } else {
            adoptHeldSession()
            runStartupHealthProbe()
          }
        } else {
          adoptHeldSession()
          setAuthReady(true)
        }
        if (!hasStoredSession && !canProbeServerSession) {
          setAuthReady(true)
        }
        return
      } catch (e: unknown) {
        console.debug('[AppContext] discoverSyncUrl error:', getErrorMessage(e, 'unknown error'))
        adoptHeldSession()
        setAuthReady(true)
      }

    }
    
    // Start discovery in background (no await, doesn't block UI render)
    discoverSyncUrl()
  }, [applyBootstrapPayload, handleUnauthorizedSession, publicMode, readAppBootstrap, startWithoutSettings, syncUrl, loadSettings])

  // Theme and CSS variables.
  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark')
    document.documentElement.style.colorScheme = theme === 'dark' ? 'dark' : 'light'
    document.documentElement.setAttribute('lang', String(language || 'en').trim() || 'en')
  }, [language, theme])

  useEffect(() => {
    if (publicMode) return undefined
    let cancelled = false
    let timerId: number | null = null
    let idleId: number | null = null
    let loadListener: (() => void) | null = null
    const nextLang = String(language || 'en').trim() || 'en'
    if (fullyLoadedLangs.has(nextLang)) {
      if (lateLoadedLangs.delete(nextLang)) setLangRevision((value) => value + 1)
      return undefined
    }

    const loader = LANG_LOADERS[nextLang]
    if (!loader) return undefined

    const loadLanguagePack = () => {
      loader()
      .then((messages: TranslationPack) => {
        if (cancelled || !messages) return
        loadedLangs[nextLang] = messages
        fullyLoadedLangs.add(nextLang)
        setLangRevision((value) => value + 1)
      })
      .catch(() => {})
    }

    // NOTE: this used to wait on a fixed ~9s pre-idle defer timer after
    // `load` before even queuing an idle callback (itself allowed up to
    // another 20s to fire) before fetching the full dictionary. That fixed
    // defer constant was deliberately removed -- CORE_ENGLISH_PACK
    // only covers a curated subset of keys, so any key outside it (e.g.
    // and_filter/or_filter/pos) fell through t()'s raw-key fallback for
    // that whole 9-29s window -- visible as literal key names in the UI
    // ("and_filter", "pos") until the full pack finally loaded and swapped
    // them for the real labels. English is the default fallback language,
    // not an optional extra, so fetch it right away (still off the main
    // paint via requestIdleCallback where available, just without the
    // extra fixed wait stacked in front of it).
    const scheduleDeferredLanguagePack = () => {
      const runWhenIdle = () => {
        if (cancelled) return
        if (typeof window.requestIdleCallback === 'function') {
          idleId = window.requestIdleCallback(loadLanguagePack, { timeout: CORE_LANGUAGE_PACK_IDLE_TIMEOUT_MS })
          return
        }
        loadLanguagePack()
      }

      if (document.readyState === 'complete') {
        runWhenIdle()
        return
      }

      loadListener = () => {
        runWhenIdle()
      }
      window.addEventListener('load', loadListener, { once: true })
    }

    if (CORE_LANGUAGE_CODES.has(nextLang)) scheduleDeferredLanguagePack()
    else loadLanguagePack()

    return () => {
      cancelled = true
      if (timerId != null) window.clearTimeout(timerId)
      if (idleId != null && typeof window.cancelIdleCallback === 'function') window.cancelIdleCallback(idleId)
      if (loadListener) window.removeEventListener('load', loadListener)
    }
  }, [language, publicMode])

  useEffect(() => {
    const root = document.documentElement
    const radii: Record<string, string> = { sharp: '2px', rounded: '8px', pill: '16px' }
    const fonts: Record<string, string>  = {
      system:     "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Noto Sans Khmer', sans-serif",
      inter:      "'Inter', -apple-system, 'Noto Sans Khmer', sans-serif",
      roboto:     "'Roboto', 'Noto Sans Khmer', sans-serif",
      poppins:    "'Poppins', 'Noto Sans Khmer', sans-serif",
      open_sans:  "'Open Sans', 'Noto Sans Khmer', sans-serif",
      outfit:     "'Outfit', 'Noto Sans Khmer', sans-serif",
      mono:       "'Courier New', Courier, monospace",
      serif:      "Georgia, 'Times New Roman', serif",
      khmer:      "'Noto Sans Khmer', 'Khmer OS Siemreap', 'Battambang', sans-serif",
      hanuman:    "'Hanuman', 'Noto Sans Khmer', serif",
      battambang: "'Battambang', 'Noto Sans Khmer', sans-serif",
    }
    const fs  = settings.ui_font_size    || '14'
    const fw  = settings.ui_font_weight  || 'normal'
    const ac  = settings.ui_accent_color || '#2563eb'
    const br  = settings.ui_border_radius || 'rounded'
    const ff  = settings.ui_font_family  || 'system'
    const sbc = settings.ui_sidebar_color || ''
    const pgb = settings.ui_page_bg       || ''
    const baseSize = Math.max(12, Math.min(20, parseFloat(String(fs || '14')) || 14))
    const sidebarSize = Math.max(12, Math.min(22, parseFloat(String(settings.ui_sidebar_font_size || `${Math.round(baseSize * 0.98)}`)) || Math.round(baseSize * 0.98)))
    const titleSize = Math.max(20, Math.min(40, parseFloat(String(settings.ui_title_font_size || `${Math.round(baseSize * 1.75)}`)) || Math.round(baseSize * 1.75)))
    const sectionSize = Math.max(13, Math.min(26, parseFloat(String(settings.ui_section_font_size || `${Math.round(baseSize * 1.14)}`)) || Math.round(baseSize * 1.14)))
    const tableSize = Math.max(11, Math.min(20, parseFloat(String(settings.ui_table_font_size || `${baseSize}`)) || baseSize))
    const chipSize = Math.max(10, Math.min(18, parseFloat(String(settings.ui_chip_font_size || `${Math.max(11, Math.round(baseSize * 0.92))}`)) || Math.max(11, Math.round(baseSize * 0.92))))
    root.style.setProperty('--ui-font-size', `${baseSize}px`)
    root.style.setProperty('--ui-text-size', `${baseSize}px`)
    root.style.setProperty('--ui-sidebar-size', `${sidebarSize}px`)
    root.style.setProperty('--ui-page-title-size', `${titleSize}px`)
    root.style.setProperty('--ui-section-size', `${sectionSize}px`)
    root.style.setProperty('--ui-table-size', `${tableSize}px`)
    root.style.setProperty('--ui-chip-size', `${chipSize}px`)
    root.style.setProperty('--ui-font-weight',  fw)
    root.style.setProperty('--ui-accent',       ac)
    root.style.setProperty('--ui-accent-hover', ac + 'dd')
    root.style.setProperty('--ui-radius',       radii[br] || '8px')
    const resolvedFontFamily = (language || 'en') === 'km' && ff === 'system'
      ? fonts.khmer
      : (fonts[ff] || fonts.system)
    root.style.setProperty('--ui-font-family',  resolvedFontFamily)
    root.style.fontSize = '16px'
    document.body.style.fontFamily = resolvedFontFamily
    document.body.style.fontSize   = `${baseSize}px`
    document.body.setAttribute('data-ui-font-family', ff)
    document.body.setAttribute('data-ui-language', language || 'en')
    document.body.setAttribute('data-density', settings.ui_density || 'comfortable')
    document.body.classList.toggle('lang-km', (language || 'en') === 'km')
    document.body.classList.toggle('lang-en', (language || 'en') !== 'km')

    // Sidebar and page background color overrides.
    // Dark-mode CSS sets background-color !important on aside/body.
    // Inline styles can't beat !important, so we inject a <style> tag
    // that wins in both light and dark mode without touching the theme rules.
    const hexAlpha = (hex: string, a: number): string => {
      const n = parseInt(hex.replace('#',''), 16)
      if (isNaN(n)) return hex
      const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255
      return `rgba(${r},${g},${b},${a})`
    }
    let styleEl = document.getElementById('bos-color-overrides')
    if (!styleEl) {
      styleEl = document.createElement('style')
      styleEl.id = 'bos-color-overrides'
      document.head.appendChild(styleEl)
    }
    let css = ''
    if (sbc) {
      const border = hexAlpha(sbc, 0.18)
      // Sidebar color override.
      // We build both plain and .dark-prefixed selectors so our injected
      // <style> (which is appended to <head> AFTER the compiled stylesheet)
      // beats every !important rule in main.css via source-order, regardless
      // of whether the user has dark-mode enabled.
      const sidebarSels = [
        'aside',
        'header.fixed',
        'header.md\\:hidden',
        'nav.fixed',
        'nav[class*="fixed bottom"]',
        'nav[class*="bottom-0"]',
        '.top-edge', // index.html: the strip whose colour an installed iPhone or iPad reads for the top of the page
      ]
      const allSidebarSels = [
        ...sidebarSels,
        ...sidebarSels.map(s => `.dark ${s}`),
      ].join(', ')
      css += `${allSidebarSels} { background-color: ${sbc} !important; border-color: ${border} !important; }\n`
      css += `aside > div, .dark aside > div { border-color: ${border} !important; }\n`
    }
    if (pgb) {
      // Page background color override.
      // Cover every container that could show a white/dark fallback:
      //   body            - root background
      //   #app-root       - full-screen flex wrapper (has Tailwind bg-gray-50)
      //   #app-root > main - the <main> flex child holding all page divs
      //   .page-scroll    - each page's own scrollable root div
      // Repeating with .dark prefix overrides ".dark .bg-gray-50 { !important }"
      // in main.css, which uses a class selector (specificity 0-1-0) - same as
      // ours, so source order wins and ours is later.
      const bgSels = ['body', '#app-root', '#app-root > main', '.page-scroll']
      const allBgSels = [
        ...bgSels,
        ...bgSels.map(s => `.dark ${s}`),
      ].join(', ')
      css += `${allBgSels} { background-color: ${pgb} !important; }\n`
    }
    styleEl.textContent = css
  }, [language, settings])

  // Sync URL management.
  const updateSyncUrl = useCallback((url: unknown) => {
    const clean = sanitizeSyncServerUrl(url)
    try { clean ? localStorage.setItem(STORAGE_KEYS.SYNC_SERVER, clean) : localStorage.removeItem(STORAGE_KEYS.SYNC_SERVER) } catch (_) {}
    _setSyncUrl(clean)
    getAppApi().setSyncServerUrl?.(clean || null)
    if (clean) startHealthCheck()
  }, [])

  // Authentication helpers.
  const persistAuthenticatedUser = useCallback(async (nextUser: AppUser, sessionDuration = 'session', sessionExpiresAt = ''): Promise<void> => {
    assertNoUnresolvedSignout()
    if (isActorSessionQuarantined() && !acknowledgeActorCookieUser(nextUser)) throw new Error('Resolve the changed session before signing in here.')
    resetActorReadSession()
    const expiryTime = computeSessionExpiryMs(sessionDuration, sessionExpiresAt)

    try {
      persistAuthState({ user: nextUser, expiryTime, sessionDuration })
      if (nextUser?.organization_slug || nextUser?.organization_public_id || nextUser?.organization_name) {
        safeStorageSet(getAuthStorage('local'), STORAGE_KEYS.ORGANIZATION, JSON.stringify({
          id: nextUser.organization_id || null,
          name: nextUser.organization_name || '',
          slug: nextUser.organization_slug || '',
          public_id: nextUser.organization_public_id || '',
          group_id: nextUser.organization_group_id || null,
          group_name: nextUser.organization_group_name || '',
          group_slug: nextUser.organization_group_slug || '',
        }))
      }
      const knownServerStartTime = safeStorageGet(getAuthStorage('local'), STORAGE_KEYS.SERVER_START_TIME)
      if (knownServerStartTime) {
        safeStorageSet(getAuthStorage('local'), STORAGE_KEYS.SERVER_START_TIME, knownServerStartTime)
      }
    } catch (_) {}

    setAuthReady(false)
    cacheClearAll()
    getAppApi().ensureSessionRecoveryListeners?.()
    // resumeWS() (not reconnectWS()) so a fresh login always clears any WS
    // backoff/suppression window left over from a prior session ending
    // (e.g. a password change that revoked the old session and closed the
    // socket with an auth error). Without this, logging back in during that
    // suppression window silently skipped reconnecting and the connection
    // indicator stayed yellow until something else (window focus, etc.)
    // happened to call resumeWS() later.
    resumeWS()
    startHealthCheck()
    authEstablishedAtRef.current = Date.now()
    setUser(nextUser)
    const loginScope = captureActorReadScope()
    const loginMarker = actorSessionReconciliationMarker()
    const bootstrap = await readAppBootstrap('Login bootstrap')
    assertNoUnresolvedSignout()
    if (!isActorReadScopeCurrent(loginScope, false)) return
    if (bootstrap?.unauthorized) {
      await handleUnauthorizedSession(bootstrap.authError || 'Please sign in again to continue.')
    } else if (bootstrap && !bootstrap.offline) {
      await applyBootstrapPayload(bootstrap, { fallbackUser: nextUser })
    } else {
      await startWithoutSettings()
    }
    if (isActorSessionQuarantined() || loginMarker !== actorSessionReconciliationMarker()) return
    setAuthReady(true)
    // See the OTP login handler's matching comment above -- settingsRef,
    // not the settings state var, to pick up what was just loaded.
    setSignInEpoch((epoch) => epoch + 1)
    setPage(resolveAdminLandingPage(settingsRef.current.default_landing_page))
  }, [applyBootstrapPayload, handleUnauthorizedSession, readAppBootstrap, startWithoutSettings])

  const login = useCallback(async (username: string, password: string, sessionDuration = 'session', organization = ''): Promise<AuthResult> => {
    try {
      const device = getClientDeviceInfo()
      const api = getAppApi()
      const result = await withLoaderTimeout(
        () => api.login?.({
          username, password, organization,
          sessionDuration,
          clientTime: new Date().toISOString(),
          deviceTz: device.deviceTz,
          deviceName: device.deviceName,
        }),
        'Login',
        APP_LOGIN_TIMEOUT_MS,
      )
      if (!result) return { success: false, error: 'Login API is not available' }
      if (result.success && result.user) {
        await persistAuthenticatedUser(result.user, sessionDuration, result.sessionExpiresAt || '')
      }
      return result
    } catch (e: unknown) {
      const message = getErrorMessage(e)
      const isNet = ['fetch', 'ECONNREFUSED', 'NetworkError', 'Failed to fetch']
        .some(s => message.includes(s))
      return {
        // The server's stable code and wait (I18N-4), for Login.tsx to translate.
        ...authErrorDetail(e),
        success: false,
        error: isNet
          ? 'Cannot reach sync server. Check the URL in Settings -> Server, or clear it to use local mode.'
          : (message || 'Login failed'),
      }
    }
  }, [persistAuthenticatedUser])

  const logout = useCallback(async () => {
    if (isActorSessionQuarantined()) return
    if (!user) return
    const intent = beginUnresolvedSignout(user)
    flushPendingWorkDrafts()
    resetActorReadSession()
    disconnectWS()
    // No generic runtime cleanup: unresolved logout must retain every draft,
    // encrypted/file record and cache behind the independent locked surface.
    await recoverUnresolvedSignout(intent, true).catch(() => {})
  }, [user])

  // Notifications.
  const notify = useCallback((message: unknown, type: NotificationKind | string = 'success', duration?: number) => {
    const normalizedMessage = String(message || '').trim()
    const now = Date.now()
    const last = lastNotificationRef.current
    if (
      normalizedMessage
      && last.message === normalizedMessage
      && last.type === type
      && (now - last.at) < 2500
    ) {
      return
    }
    lastNotificationRef.current = { message: normalizedMessage, type, at: now }
    // An alert is shown in full for ten seconds and is then gone; nothing about it is stored.
    emitToast({ message: normalizedMessage, type, duration: getNotificationDuration(type, duration) })
    // As before, a pop-up raised through notify replaces whatever the context's own slot was showing.
    setNotification(null)
  }, [])

  const dismissNotification = useCallback(() => {
    setNotification(null)
  }, [])

  // C5: ask the browser to make this origin's storage persistent, once per
  // authenticated session, from the BOOT path.
  //
  // Before this, requestPersistentAppStorage() had exactly one caller --
  // api/saleWriteTransport.ts, at the moment a sale was already being queued
  // offline. That is far too late on the device this matters on: a
  // non-installed iOS Safari origin is subject to ITP's 7-day cap, so the
  // whole IndexedDB store (including sales queued but never synced) can be
  // evicted before the first offline sale is ever written. Asking at boot
  // gives the browser its chance to grant persistence while there is still
  // nothing to lose.
  //
  // Keyed on the signed-in actor, never on mount: `persist()` is a
  // permission-shaped prompt on some browsers and must not be triggered on
  // the login screen or the public storefront (neither has an offline vault
  // to protect). The ref makes it once per session, and syncRuntime.ts
  // memoises the promise besides, so the sale path's later call is the same
  // single real request rather than a second one.
  //
  // Shop devices are shared by several staff accounts, so the answer is
  // recomputed per authenticated session and CLEARED on sign-out: a stale
  // `false` left behind by the previous cashier would otherwise put a
  // warning in front of the next one before their own session was measured.
  useEffect(() => {
    const actorId = user?.id == null ? null : Number(user.id)
    if (actorId == null || !Number.isFinite(actorId)) {
      persistentStorageAskedForRef.current = null
      setStoragePersisted(null)
      return undefined
    }
    if (persistentStorageAskedForRef.current === actorId) return undefined
    setStoragePersisted(null)
    persistentStorageAskedForRef.current = actorId
    let cancelled = false
    void requestPersistentAppStorage().then((persisted) => {
      if (cancelled) return
      setStoragePersisted(persisted)
    })
    return () => { cancelled = true }
  }, [user?.id])

  // One pop-up channel for the whole app lives at module level, so one user's pop-ups (a Not Paid sale, a device
  // approval) must not outlive them: cleared on sign-out and when another account takes over, here and nowhere else.
  const toastUserIdRef = useRef<unknown>(user?.id)
  useEffect(() => {
    const previousId = toastUserIdRef.current
    toastUserIdRef.current = user?.id
    if (userChangeClearsToasts(previousId, user?.id)) clearToasts()
  }, [user?.id])

  const dismissWriteConflict = useCallback(() => {
    setWriteConflict(null)
    setNotification(null)
  }, [])

  const reloadWriteConflict = useCallback(async () => {
    const detail = writeConflict
    if (!detail) return

    const refreshChannels = Array.isArray(detail.refreshChannels) ? detail.refreshChannels : []
    if (detail.entity === 'settings') {
      await loadSettings({ force: true }).catch(() => {})
    }
    refreshChannels.forEach((channel) => {
      window.dispatchEvent(new CustomEvent('sync:update', {
        detail: { channel, reason: 'write-conflict-reload-latest', ts: Date.now() },
      }))
    })
    setWriteConflict(null)
    setNotification(null)
  }, [loadSettings, writeConflict])

  useEffect(() => {
    if (typeof window === 'undefined') return undefined

    const url = new URL(window.location.href)
    const mode = String(url.searchParams.get('auth_mode') || '').trim().toLowerCase()
    if (mode !== 'link') return undefined

    const hash = new URLSearchParams((window.location.hash || '').replace(/^#/, ''))
    const accessToken = hash.get('access_token') || ''
    const provider = String(url.searchParams.get('auth_provider') || '').trim().toLowerCase()
    const errorDescription = hash.get('error_description') || url.searchParams.get('error_description') || ''
    const callbackResult = readOauthCallbackResult()
    const matchingStoredCallback = callbackResult
      && String(callbackResult.mode || '').trim().toLowerCase() === 'link'
      && (!provider || String(callbackResult.provider || '').trim().toLowerCase() === provider)
    if (!accessToken && !errorDescription && !matchingStoredCallback) return undefined

    let cancelled = false
    const clearCallbackUrl = () => {
      const cleanUrl = `${url.origin}${url.pathname}`
      window.history.replaceState({}, document.title, cleanUrl)
    }
    const clearPendingLink = () => {
      clearPendingOauthLink()
    }

    const run = async () => {
      if (matchingStoredCallback) {
        clearCallbackUrl()
        clearPendingLink()
        clearOauthCallbackResult()
        if (cancelled) return
        if (callbackResult.status === 'success' && callbackResult.user) {
          window.dispatchEvent(new CustomEvent('user:updated', { detail: callbackResult.user }))
          notify(t('identity_linked_success') || 'Sign-in method connected.', 'success')
          return
        }
        notify(callbackResult.error || (t('identity_link_failed') || 'Sign-in method not connected'), 'error')
        return
      }

      if (errorDescription) {
        clearCallbackUrl()
        clearPendingLink()
        clearOauthCallbackResult()
        if (!cancelled) notify(errorDescription, 'error')
        return
      }

      let pendingLink = null
      pendingLink = readPendingOauthLink()

      let actorId = Number(user?.id || 0)
      if (!actorId && pendingLink?.userId) actorId = Number(pendingLink.userId || 0)
      if (!actorId) {
        try {
          const storedUser = JSON.parse(localStorage.getItem(STORAGE_KEYS.USER) || 'null')
          if (storedUser?.id) actorId = Number(storedUser.id || 0)
        } catch (_) {}
      }

      if (!actorId) {
        return
      }

      try {
        const device = getClientDeviceInfo()
        let rememberedOrg = ''
        try {
          const storedOrg = JSON.parse(localStorage.getItem(STORAGE_KEYS.ORGANIZATION) || 'null')
          rememberedOrg = storedOrg?.public_id || storedOrg?.slug || ''
        } catch (_) {}
        const api = getAppApi()
        const result = await withLoaderTimeout(
          () => api.completeGoogleOauth?.({
            accessToken,
            provider,
            mode: 'link',
            currentUserId: actorId,
            organization: rememberedOrg,
            clientTime: new Date().toISOString(),
            deviceTz: device.deviceTz,
            deviceName: device.deviceName,
          }),
          'Complete Google OAuth',
          APP_GOOGLE_OAUTH_COMPLETE_TIMEOUT_MS,
        )
        clearCallbackUrl()
        clearPendingLink()
        clearOauthCallbackResult()
        if (cancelled) return
        if (result?.success && result?.user) {
          window.dispatchEvent(new CustomEvent('user:updated', { detail: result.user }))
          notify(t('identity_linked_success') || 'Sign-in method connected.', 'success')
          return
        }
        notify(result?.error || (t('identity_link_failed') || 'Sign-in method not connected'), 'error')
      } catch (error: unknown) {
        clearCallbackUrl()
        clearPendingLink()
        clearOauthCallbackResult()
        if (!cancelled) {
          notify(getErrorMessage(error, t('identity_link_failed') || 'Sign-in method not connected'), 'error')
        }
      }
    }

    run()
    return () => { cancelled = true }
  }, [notify, t, user])

  const applyDeviceSettings = useCallback((updates: AppSettings = {}) => {
    const nextUpdates = updates && typeof updates === 'object' ? updates : {}
    if (!Object.keys(nextUpdates).length) return

    const nextDeviceSettings = { ...readDeviceSettings(), ...nextUpdates }
    writeDeviceSettings(nextDeviceSettings)
    setSettings((previous) => ({ ...previous, ...nextUpdates }))

    if (Object.prototype.hasOwnProperty.call(nextUpdates, 'login_session_duration')) {
      writeStoredSessionDuration(nextUpdates.login_session_duration)
    }
    if (Object.prototype.hasOwnProperty.call(nextUpdates, 'language')) {
      setLanguage(String(nextUpdates.language || 'en').trim() || 'en')
    }
    if (Object.prototype.hasOwnProperty.call(nextUpdates, 'theme')) {
      setTheme(String(nextUpdates.theme || 'light').trim() || 'light')
    }
  }, [])

  const changeSessionDuration = useCallback((requested: unknown, currentPassword = ''): Promise<SessionDurationOutcome> => {
    const api = getAppApi()
    const canRefresh = !!user?.id && typeof api.updateSessionDuration === 'function'
    return applySessionDurationChange({
      sessionDuration: requested,
      currentPassword,
      refresh: canRefresh
        ? (normalizedSessionDuration, password) => {
          const device = getClientDeviceInfo()
          return withLoaderTimeout(
            () => api.updateSessionDuration?.({
              sessionDuration: normalizedSessionDuration,
              clientTime: new Date().toISOString(),
              deviceTz: device.deviceTz,
              deviceName: device.deviceName,
              ...(password ? { currentPassword: password } : {}),
            }),
            'Refresh session duration',
            APP_SESSION_DURATION_TIMEOUT_MS,
          )
        }
        : null,
      persist: ({ sessionDuration, sessionExpiresAt }) => {
        applyDeviceSettings({ login_session_duration: sessionDuration })
        if (user?.id) {
          persistAuthState({
            user,
            expiryTime: computeSessionExpiryMs(sessionDuration, sessionExpiresAt),
            sessionDuration,
          })
        }
      },
    })
  }, [applyDeviceSettings, user])

  // Settings save.
  const saveSettings = useCallback(async (newSettings: AppSettings, options: SettingsWriteOptions = {}) => {
    const normalizedOptions = normalizeSettingsWriteOptions(options)
    try {
      const { login_session_duration: requestedSessionDuration, ...nextSettings } = newSettings || {}
      const changesSessionDuration = !!newSettings && Object.prototype.hasOwnProperty.call(newSettings, 'login_session_duration')
      if (changesSessionDuration) {
        const durationOutcome = await changeSessionDuration(requestedSessionDuration)
        if (!durationOutcome.success) {
          const reason = sessionDurationRefusalMessage(durationOutcome, (key, fallback) => {
            const translated = t(key)
            return translated && translated !== key ? translated : fallback
          })
          if (!normalizedOptions.silentToast) {
            if (reason) notify(reason, 'error')
            else {
              const presentation = presentWriteError(durationOutcome, t)
              notify(`${presentation.title}: ${presentation.detail}`, 'error')
            }
          }
          return { success: false, error: Object.assign(new Error(durationOutcome.error || durationOutcome.code), { code: durationOutcome.code }) }
        }
      }
      const requestedServerUpdates: AppSettings = {}
      const deviceUpdates: AppSettings = {}
      Object.entries(nextSettings).forEach(([key, value]) => {
        if (DEVICE_LOCAL_SETTING_KEYS.has(key)) deviceUpdates[key] = value
        else requestedServerUpdates[key] = value
      })
      // Only what differs from the settings this tab holds is sent, and nothing
      // at all when nothing differs (see sendChangedSettings).
      const api = getAppApi()
      // answerAdopted: this function merges the answer into state below, so the
      // transport may skip the re-read of the settings table after the write.
      const sendOptions = { ...normalizedOptions, answerAdopted: true }
      const sendResult = await sendChangedSettings({
        requested: requestedServerUpdates,
        snapshot: settingsRef.current,
        inFlight: inFlightSettingKeysRef.current,
        clearKeys: normalizedOptions.clearKeys,
        send: (changed) => withLoaderTimeout(
          () => api.saveSettings?.(changed, sendOptions),
          'Save settings',
          APP_SETTINGS_SAVE_TIMEOUT_MS,
        ),
      })
      if (sendResult.conflict) return sendResult.conflict as WriteConflictDetail
      const serverUpdates: AppSettings = sendResult.sent
      const workerNormalised: AppSettings = sendResult.normalised
      const sentKeys = Object.keys(serverUpdates)
      if (Object.keys(deviceUpdates).length) {
        applyDeviceSettings(deviceUpdates)
        if (normalizedOptions.refreshChannels.length) {
          refreshAppData(normalizedOptions.refreshChannels, {
            reason: normalizedOptions.reason || 'settings-saved',
            source: normalizedOptions.source || 'settings:save',
          })
        }
      }
      if (sentKeys.length) {
        // The saved values -- and any text the Worker normalised -- are adopted
        // here, in the ref at once (a save made before the next render must diff
        // against them) and in state, so nothing is re-read from the server.
        const adopted = { ...serverUpdates, ...workerNormalised }
        settingsNews.current += 1
        settingsRef.current = { ...settingsRef.current, ...adopted }
        setSettings((prev) => ({ ...prev, ...adopted }))
      }
      const nothingChanged = !sentKeys.length && !Object.keys(deviceUpdates).length && !changesSessionDuration
      if (!normalizedOptions.silentToast) {
        if (nothingChanged) notify(t('settings_no_changes'), 'info')
        else notify(t('settings_saved'))
      }
      if (nothingChanged) return { success: true, unchanged: true }
      return { success: true, normalized: Object.keys(workerNormalised) }
    } catch (error: unknown) {
      const detail = error && typeof error === 'object' ? error as WriteConflictDetail : {}
      if (detail.conflict || detail.code === 'write_conflict' || detail.code === 'settings_conflict') {
        return {
          success: false,
          conflict: true,
          code: detail.code || 'settings_conflict',
          currentSettings: detail.currentSettings || detail.current || {},
          actualUpdatedAt: detail.actualUpdatedAt || null,
          expectedUpdatedAt: detail.expectedUpdatedAt || null,
          attempted: detail.attempted || newSettings || {},
        }
      }
      if (!normalizedOptions.silentToast) {
        const writeError = error && typeof error === 'object' ? error as WriteErrorDetail : {}
        const presentation = presentWriteError(writeError, t)
        notify(`${presentation.title}: ${presentation.detail}`, 'error')
      }
      return { success: false, error }
    }
  }, [applyDeviceSettings, changeSessionDuration, notify, t]) // eslint-disable-line

  const toggleTheme = useCallback(() => {
    applyDeviceSettings({ theme: theme === 'dark' ? 'light' : 'dark' })
  }, [applyDeviceSettings, theme])

  const toggleLanguage = useCallback(() => {
    applyDeviceSettings({ language: language === 'km' ? 'en' : 'km' })
  }, [applyDeviceSettings, language])

  // Permissions.
  // Mirrors cloudflare/src/lib/permissions.ts's getMergedPermissions(): a
  // user's effective permissions are their role's grants merged with any
  // user-level overrides, with the user-level value winning on key
  // conflicts. Reading only `user.permissions` here (as this used to do)
  // meant anyone whose access came from their role -- e.g. a POS
  // permission granted on the "Employee" role rather than set directly on
  // the individual user record -- would pass every backend check but the
  // sidebar/page-guard would never show those pages, because the frontend
  // never looked at `user.role_permissions` at all. That's what caused
  // "I only see Dashboard and Notes after logging in": those two are the
  // only nav items with permission: null (see navigationConfig.ts), so
  // they're the only ones that don't depend on this merge.
  const authority = useMemo(() => effectivePermissions(user), [user])

  const getPermissions = useCallback((): Record<string, boolean> => {
    const merged = authority.merged
    return Object.fromEntries(
      Object.entries(merged).map(([key, value]) => [key, value === true]),
    )
  }, [authority])

  const hasPermission = useCallback((key: string) => {
    // Owner, 15 Nov 2026: the two cost grants give a non-admin nothing (cost is admin only), so a component that asks for them directly
    // is answered like the Worker answers (utils/acquisitionCostAccess.ts keeps the stored grants as holdsCostViewGrant / holdsCostEditGrant).
    const normalized = String(key || '').trim().toLowerCase()
    if (normalized === 'product_cost_view') return canViewAcquisitionCosts(user)
    if (normalized === 'product_cost_edit') return canEditAcquisitionCosts(user)
    return authority.hasPermission(key)
  }, [authority, user])

  // Tier-aware read for REVIEW_TIER_KEYS sections (see utils/permissions.ts)
  // -- 'full' behaves exactly like hasPermission()===true, 'none' exactly
  // like hasPermission()===false, and 'review' is the new middle case: the
  // person can still open/use the section, but specific actions (which
  // vary per section -- see each write route's own comment) get queued
  // for approval instead of applying immediately. Components that need to
  // know which write actions to queue-vs-apply, or that render the
  // Review Required badge/explanation, should read this instead of
  // hasPermission() -- hasPermission() alone can't distinguish 'review'
  // from 'none' by design (see permissions.ts's own comment on why that's
  // deliberate on the backend too).
  const getPermissionTier = useCallback((key: string): PermissionTier => {
    return authority.getPermissionTier(key)
  }, [authority])

  // Per-ACTION gate: "may this role press this specific button?"
  //
  // getPermissionTier() answers at page granularity; this answers at button
  // granularity, reading utils/permissionActions.ts -- the same table the
  // admin permission editor renders, so a control's visibility and the
  // description an admin was shown when granting the tier can never
  // disagree. Returns true for 'queue' and 'limited' as well as 'allow':
  // in both of those the person CAN still use the control, the outcome
  // just differs (queued for approval / narrowed to the fields they may
  // edit). Call outcomeAt() directly when a caller needs to tell those
  // apart -- e.g. to label a button "Submit for approval" instead of "Save".
  // The fifth argument applies any per-action override an admin set in the
  // permissions editor (`{ "products:delete": false }`). It can only ever
  // REMOVE an action the tier granted, never add one it withheld -- see
  // utils/permissionActions.ts for why one-way is what makes it safe to
  // enforce on the server. The same rule runs in
  // cloudflare/src/lib/permissions.ts's getActionTier, so a control hidden
  // here is genuinely refused by the API rather than merely hidden.
  const can = useCallback((permissionKey: string, actionKey: string): boolean => {
    return authority.can(permissionKey, actionKey)
  }, [authority])

  const canAccessPage = useCallback((pageId: string) => {
    if (!user) return false
    if (pageId === 'inventory') return getInventoryCheckAccess(user).canView
    // `files` (Library) resolves to `null` in PAGE_PERMISSIONS below, same
    // as `notes` -- view is unconditional for any authenticated user (this
    // session's ask). See cloudflare/src/routes/files.ts's own
    // top-of-file comment for the backend-side half of this rule; the
    // page's own upload/download/rename/delete controls still self-gate
    // on real Full Access to `library` (FilesPage.tsx's `canManageLibrary`).
    if (!Object.hasOwn(PAGE_PERMISSIONS, pageId)) return false
    const required = PAGE_PERMISSIONS[pageId]
    if (required == null) return true
    // Tier-aware, not hasPermission(): a Review Required user for a
    // REVIEW_TIER_KEYS section (e.g. Fees) must still be able to open the
    // page -- only specific actions inside it get queued, not the whole
    // page. hasPermission() is strict-boolean by design and would 403 a
    // 'review'-tier user out of the page entirely, same class of bug the
    // backend's own permissions.ts comment warns callers about.
    if (can(required, 'view')) return true
    // Part 557 slice 8: the storefront editor (catalog page) is split into
    // per-area write grants. Any of posts/FAQ/About opens the page -- the
    // config grant is already covered by the `customer_portal` check above --
    // and CatalogPage then self-gates each section to what the role can save.
    if (pageId === 'catalog' && ['portal_posts', 'portal_faq', 'portal_about'].some((key) => can(key, 'view'))) return true
    // 'products_image_only' (Part 241): a restricted role with no real
    // `products` tier of its own still needs into the Products page --
    // it just gets the lightweight image-only view once there (see
    // Products.tsx's wrapper). Mirrors the backend's isImageOnlyUser()
    // shape (cloudflare/src/routes/products.ts): only relevant when the
    // real tier is 'none', since anyone with actual products access
    // already passed the check above.
    if (pageId === 'products' && getPermissionTier('products') === 'none' && can('products_image_only', 'view')) return true
    // G2: Loyalty Points lives INSIDE the Promotions page now. A user
    // whose only grant is customer_portal (the old Loyalty page's gate)
    // must still reach the page for its Loyalty section -- the promo
    // sections inside self-gate on the real 'promotions' tier, so this
    // widens the door, not the controls.
    // The door admits a role only for a section the page will then draw. Discounts is a PRICE change (owner, 6 Oct 2026), so
    // PromotionsPage and hubNavigation offer it for products view + edit + the price action; Products view alone (the Employee
    // default) used to open the page to nothing. tests/roleMatrixControlGates.test.ts pins door <=> offered sections.
    if (pageId === 'promotions' && (can('customer_portal', 'view') || (can('products', 'view') && can('products', 'edit') && can('products', 'price')))) return true
    // E3/E4 (Part 403): audit_log, users and backup retired as standalone
    // pages -- their components are sections of Review & Logs / Settings
    // now. A grant on any absorbed section opens its host page; each
    // section still self-gates on its own key inside, so this widens the
    // door, never the controls.
    if (pageId === 'review' && can('audit_log', 'view')) return true
    // Users is admin-only now (Part 557 slice 3) -- it carries no per-role
    // `users` grant, so only the backup section can open Settings for a
    // non-admin here; admins reach it via the tier-aware check above.
    if (pageId === 'settings' && can('backup', 'view')) return true
    // E2: returns and fees retired as standalone pages into the Sales hub,
    // same contract as above -- a returns- or fees-only grant still opens
    // the Sales page, whose sections self-gate on their own keys inside.
    if (pageId === 'sales' && (can('returns', 'view') || can('fees', 'view'))) return true
    // Legacy RFID and saved Inventory transfers still live under Branches.
    if (pageId === 'branches' && can('inventory', 'view')) return true
    // 'settings' page (alongside routes/settings.ts's per-field
    // business_identity/sales_policy gating): a user granted only one of the
    // narrower settings sub-permissions (business_identity, sales_policy,
    // drive_credentials) -- with no plain `settings` grant at all -- still
    // needs into the Settings page to actually use that grant. Without this,
    // the backend fix that lets a business_identity-only user save their own
    // fields would be unreachable: they'd be turned away at the page gate
    // before ever getting to try. Settings.tsx's own section-visibility (the
    // `isAdmin`/`showSettingsSection` checks that hide non-owned fields)
    // still applies once inside -- this only controls whether the page
    // itself opens, same as the tier-aware check just above.
    // 'receipt_settings' does NOT need this fallback -- it carries its own
    // key now (see PAGE_PERMISSIONS above), already covered by the
    // tier-aware `can(required, 'view')` check at the top of this function.
    if (pageId === 'settings' &&
      ['business_identity', 'sales_policy', 'drive_credentials'].some((key) => can(key, 'view'))) {
      return true
    }
    return false
  }, [user, getPermissionTier, can])

  const committedLocationRef = useRef(typeof window === 'undefined' ? null : {
    href: window.location.href,
    state: window.history.state,
  })
  const pendingTraversalRef = useRef<null | { targetHref: string; delta: number; restored: boolean; approved: boolean; resumed: boolean }>(null)
  const resumeHistoryNavigation = useCallback(() => {
    const pending = pendingTraversalRef.current
    if (!pending || !pending.restored || !pending.approved || pending.resumed) return
    pending.resumed = true
    window.history.go(pending.delta)
  }, [])
  useEffect(() => {
    const remember = () => {
      const state = window.history.state || {}
      if (!Number.isInteger(state.bosNavigationIndex)) {
        window.history.replaceState({ ...state, bosNavigationIndex: 0 }, '', window.location.href)
      }
      committedLocationRef.current = { href: window.location.href, state: window.history.state }
    }
    remember()
    window.addEventListener(APP_NAVIGATION_EVENT, remember)
    return () => window.removeEventListener(APP_NAVIGATION_EVENT, remember)
  }, [])
  const navigateNow = useCallback((pageId: string, anchor?: string) => {
    if (!canAccessPage(pageId)) return
    if (typeof window !== 'undefined') {
      const nextPath = getAdminPathForPage(pageId)
      const currentUrl = new URL(window.location.href)
      const nextHash = navigationHash(getHubPageFromLocation(currentUrl.pathname, currentUrl.hash) || resolveAdminLandingPage(settingsRef.current.default_landing_page), pageId, currentUrl.hash, anchor)
      if (nextPath && (currentUrl.pathname !== nextPath || nextHash !== currentUrl.hash)) {
        const index = Number(committedLocationRef.current?.state?.bosNavigationIndex || 0)
        window.history.pushState({ bosNavigationIndex: index + 1 }, '', `${nextPath}${currentUrl.search}${nextHash}`)
      }
      committedLocationRef.current = { href: window.location.href, state: window.history.state }
      window.dispatchEvent(new CustomEvent(APP_NAVIGATION_EVENT, {
        detail: {
          page: pageId,
          path: nextPath,
          anchor: nextHash.slice(1) || null,
        },
      }))
    }
    startTransition(() => {
      setPage(pageId)
    })
  }, [canAccessPage])

  // N2: the navigation guard. Page switches consult the dirty-work
  // registry (utils/dirtyWork.ts) first -- unsaved work opens the
  // three-option modal (App.tsx renders it off this state) instead of
  // being silently stranded. Hub section switches also consult this guard because switching bodies
  // unmounts the previous section; ordinary anchors keep their existing behavior.
  const [navGuard, setNavGuard] = useState<null | { pageId: string; anchor?: string; entries: DirtyWorkEntry[] }>(null)
  const pageRef = useRef(page)
  pageRef.current = page
  const navigateTo = useCallback((pageId: string, anchor?: string) => {
    if (pageId === 'branches' && anchor?.replace(/^#/, '') === 'hub:branches:products') {
      pageId = 'inventory'
      anchor = 'hub:inventory:products'
    }
    if (!canAccessPage(pageId)) return
    pendingTraversalRef.current = null
    const currentHash = typeof window === 'undefined' ? '' : window.location.hash
    if (needsNavigationGuard(pageRef.current, pageId, currentHash, navigationHash(pageRef.current, pageId, currentHash, anchor))) {
      const dirty = getDirtyWork()
      if (dirty.length > 0) {
        setNavGuard({ pageId, anchor, entries: dirty })
        return
      }
    }
    navigateNow(pageId, anchor)
  }, [canAccessPage, navigateNow])

  const resolveNavGuard = useCallback(async (action: 'save' | 'discard' | 'stay') => {
    const guard = navGuard
    const traversal = pendingTraversalRef.current
    setNavGuard(null)
    if (!guard || action === 'stay') { pendingTraversalRef.current = null; return }
    if (action === 'save') {
      for (const entry of guard.entries) {
        if (!entry.isDirty()) continue
        if (!entry.save) continue
        try {
          const saved = await entry.save()
          if (!saved) { pendingTraversalRef.current = null; return }
        } catch {
          pendingTraversalRef.current = null
          return
        }
      }
      // Anything dirty WITHOUT a save hook must not be silently lost by a
      // "save" choice -- staying is the safe reading (the modal only offers
      // Save & Leave when every dirty entry can save; this is the backstop).
      if (getDirtyWork().length > 0) { pendingTraversalRef.current = null; return }
    } else {
      for (const entry of guard.entries) {
        try { entry.discard?.() } catch { /* leaving anyway */ }
      }
    }
    if (traversal) {
      if (pendingTraversalRef.current !== traversal) return
      traversal.approved = true
      // history.go is asynchronous: approval may arrive before rollback finishes.
      resumeHistoryNavigation()
    } else {
      navigateNow(guard.pageId, guard.anchor)
    }
  }, [navGuard, navigateNow, resumeHistoryNavigation])

  // Browser close/reload guard -- the native confirm is all a page gets.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const handler = (event: BeforeUnloadEvent) => {
      if (hasDirtyWork()) {
        event.preventDefault()
        event.returnValue = ''
      }
    }
    window.addEventListener('beforeunload', handler)
    return () => window.removeEventListener('beforeunload', handler)
  }, [])

  // Browser BACK/FORWARD (popstate) goes through the SAME guard (Part 388
  // -- the recorded N2 limit). This also fixes a latent gap: popstate only
  // bumped a render counter before, so Back changed the URL without ever
  // changing the page. Clean state follows the history entry; dirty state
  // re-asserts the current page's URL (undoing the back) and opens the
  // guard for the intended target instead.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onPopState = () => {
      const targetUrl = new URL(window.location.href)
      if (getHubPageFromLocation(targetUrl.pathname, targetUrl.hash) === 'branches' && targetUrl.hash === '#hub:branches:products') {
        targetUrl.pathname = getAdminPathForPage('inventory')
        targetUrl.hash = '#hub:inventory:products'
      }
      const target = getHubPageFromLocation(targetUrl.pathname, targetUrl.hash) || resolveAdminLandingPage(settingsRef.current.default_landing_page)
      const previous = committedLocationRef.current
      // Fold/modal history uses the same URL. It must never change the host section.
      const pending = pendingTraversalRef.current
      if (previous?.href === window.location.href) {
        if (pending && !pending.resumed) {
          pending.restored = true
          resumeHistoryNavigation()
        }
        return
      }
      const approvedTraversal = pending?.resumed && pending.targetHref === targetUrl.href
      if (approvedTraversal) pendingTraversalRef.current = null
      const previousHash = previous ? new URL(previous.href).hash : ''
      const dirty = !approvedTraversal && needsNavigationGuard(pageRef.current, target, previousHash, targetUrl.hash) ? getDirtyWork() : []
      if (!canAccessPage(target) || dirty.length > 0) {
        if (previous) {
          const from = previous.state?.bosNavigationIndex
          const to = window.history.state?.bosNavigationIndex
          const indexed = Number.isInteger(from) && Number.isInteger(to) && from !== to
          if (dirty.length > 0 && canAccessPage(target)) {
            pendingTraversalRef.current = { targetHref: targetUrl.href, delta: indexed ? to - from : -1, restored: !indexed, approved: false, resumed: false }
            setNavGuard({ pageId: target, anchor: targetUrl.hash.slice(1), entries: dirty })
          }
          if (indexed) {
            // Return to the committed entry without destroying Forward on Stay.
            window.history.go(from - to)
          } else {
            window.history.pushState(previous.state, '', previous.href)
          }
        }
        return
      }
      if (window.location.href !== targetUrl.href) window.history.replaceState(window.history.state, '', targetUrl.href)
      committedLocationRef.current = { href: targetUrl.href, state: window.history.state }
      window.dispatchEvent(new CustomEvent(APP_NAVIGATION_EVENT, {
        detail: { page: target, path: targetUrl.pathname, anchor: targetUrl.hash.slice(1) || null },
      }))
      startTransition(() => setPage(target))
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [canAccessPage, resumeHistoryNavigation])

  // Currency helpers.
  const exchangeRate    = parseFloat(String(settings.exchange_rate || '4100'))
  const usdSymbol       = String(settings.currency_usd_symbol || '$')
  const khrSymbol       = String(settings.currency_khr_symbol || '៛')
  const displayCurrency = String(settings.display_currency || 'USD').trim().toLowerCase()
  const deviceTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone
  // Business records are interpreted and presented in the business's source
  // timezone, independent of the cashier's device locale or old per-device
  // display preferences.
  const displayTimezone = BUSINESS_TIME_ZONE

  // Displayed money rounds to the NEAREST cent (owner, 24 Sep 2026); only a selling price rounds up (normalizePriceValue).
  const fmtUSD = useCallback((n: unknown): string => {
    const amount = roundDisplayMoney(n || 0)
    return `${amount < 0 ? '-' : ''}${usdSymbol}${Math.abs(amount).toLocaleString('en-US', { minimumFractionDigits:2, maximumFractionDigits:2 })}`
  }, [usdSymbol])
  // Riel has no decimals (owner); the stored figure is untouched.
  const fmtKHR = useCallback((n: unknown): string => {
    return `${roundDisplayMoney(n || 0).toLocaleString('en-US', { maximumFractionDigits:0 })}${khrSymbol}`
  }, [khrSymbol])
  const formatPrice = useCallback((usd: unknown, khr?: unknown): string => {
    const u = normalizePriceValue(usd || 0)
    const k = khr != null ? normalizePriceValue(khr) : u * exchangeRate
    if (displayCurrency === 'khr') return fmtKHR(k)
    if (displayCurrency === 'both') return `${fmtUSD(u)} / ${fmtKHR(k)}`
    return fmtUSD(u)
  }, [displayCurrency, fmtUSD, fmtKHR, exchangeRate])
  // The reports' currency fold (display only): the exact amount converted at the main rate. It used to take the amount UP to a
  // cent first (the selling-price rounder), which put a report figure of 2.161 dollars at 2.17 x rate.
  const usdToKhr = useCallback((usd: unknown): number => toFiniteNumber(usd || 0) * exchangeRate, [exchangeRate])
  const khrToUsd = useCallback((khr: unknown): number => toFiniteNumber(khr || 0) / exchangeRate, [exchangeRate])
  const formatDateTime = useCallback((value: unknown, options: Intl.DateTimeFormatOptions = {}): string => {
    const date = normalizeDateInput(value)
    if (!date) return '--'
    const resolved: Intl.DateTimeFormatOptions = {
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      timeZone: displayTimezone,
      ...options,
    }
    return fmtDayFirst(date, resolved)
  }, [displayTimezone])

  const canWriteToServer = !!syncUrl && !syncServerUnreachable && !isActorSessionQuarantined()

  // Memoized on the actual fields so every consumer of useApp()/AppContext
  // (91 call sites) gets the SAME object reference across renders that
  // didn't change any of these values, instead of a brand-new object every
  // render forcing every context consumer to re-render. Every field below
  // is already stable (useCallback/useState setter/primitive) except
  // `settings`, which is its own useState value.
  const hasFeature = useCallback((key: string) => planAllowsFeature(productPlan, key), [productPlan])

  const appValue: AppContextValue = useMemo(() => ({
    user, login, logout, persistAuthenticatedUser,
    authReady, signInEpoch,
    page, setPage, navigateTo,
    navGuard, resolveNavGuard,
    settings, loadSettings, saveSettings, changeSessionDuration,
    language, theme, t,
    toggleTheme, toggleLanguage,
    notify, notification,
    writeConflict, dismissWriteConflict, reloadWriteConflict, dismissNotification,
    hasPermission, hasFeature, productPlan, canAccessPage, getPermissions, getPermissionTier, can,
    formatPrice, fmtUSD, fmtKHR,
    usdSymbol, khrSymbol, displayCurrency, exchangeRate,
    usdToKhr, khrToUsd,
    displayTimezone, deviceTimezone, formatDateTime,
    syncUrl, updateSyncUrl,
    canWriteToServer,
    recheckConnection,
    storagePersisted,
    AccessDenied: AccessDeniedConnected,
  }), [
    user, login, logout, persistAuthenticatedUser,
    authReady, signInEpoch,
    page, setPage, navigateTo,
    navGuard, resolveNavGuard,
    settings, loadSettings, saveSettings, changeSessionDuration,
    language, theme, t,
    toggleTheme, toggleLanguage,
    notify, notification,
    writeConflict, dismissWriteConflict, reloadWriteConflict, dismissNotification,
    hasPermission, hasFeature, productPlan, canAccessPage, getPermissions, getPermissionTier, can,
    formatPrice, fmtUSD, fmtKHR,
    usdSymbol, khrSymbol, displayCurrency, exchangeRate,
    usdToKhr, khrToUsd,
    displayTimezone, deviceTimezone, formatDateTime,
    syncUrl, updateSyncUrl,
    canWriteToServer,
    recheckConnection,
    storagePersisted,
  ])

  const syncValue: SyncContextValue = useMemo(() => ({
    syncConnected,
    syncChannel,
    syncServerUnreachable,
  }), [syncConnected, syncChannel, syncServerUnreachable])

  return (
    <AppContext.Provider value={appValue as AppContextCoreValue}>
      <SyncContext.Provider value={syncValue}>
        {children}
      </SyncContext.Provider>
    </AppContext.Provider>
  )
}
