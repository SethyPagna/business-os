import { useMobileSectionNavMode } from './utils/sectionNavPreference.ts'
import { getAuthStorage } from './utils/authStorage.ts'
import { getHubPageFromLocation } from './components/shared/hubNavigation.ts'
import { PageSlotId } from './components/shared/pageActivity.ts'
import type { CSSProperties, FocusEvent, MouseEvent } from 'react'
import { Component, Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ComponentType, ErrorInfo, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import ArrowDown from 'lucide-react/dist/esm/icons/arrow-down.js'
import ArrowUp from 'lucide-react/dist/esm/icons/arrow-up.js'
import Bell from 'lucide-react/dist/esm/icons/bell.js'
import X from 'lucide-react/dist/esm/icons/x.js'
import AlertCircle from 'lucide-react/dist/esm/icons/alert-circle.js'
import Eye from 'lucide-react/dist/esm/icons/eye.js'
import Wifi from 'lucide-react/dist/esm/icons/wifi.js'
import WifiOff from 'lucide-react/dist/esm/icons/wifi-off.js'
import InfoHint from './components/shared/InfoHint.tsx'
import Sentences from './components/shared/Sentences.tsx'
import { useApp as useAppHook } from './AppContext.tsx'
import { NotesProvider } from './components/notes/NotesContext.tsx'
import { limitForDialog, releaseHeldToasts, useDialogOpen, useNarrowViewport, useToastStack } from './app/useToastStack.ts'
import type { Toast as ToastEntry } from './app/useToastStack.ts'
import { toastStackTop } from './utils/mobileNavChrome.ts'
import { keepDocumentAtTop } from './utils/keepDocumentAtTop.ts'
import { APP_NAVIGATION_EVENT, APP_PAGE_INTENT_EVENT, getAdminPageFromPath, getMountedPageLimit, getNotificationColor, getNotificationKind, isPublicCatalogPath, MAX_MOUNTED_PAGES, resolveAdminLandingPage, updateMountedPages } from './app/appShellUtils.ts'
import type { NotificationVariant } from './app/appShellUtils.ts'
import { isPublicDomMutationError, shouldAttemptPublicDomRecovery } from './app/publicErrorRecovery.ts'
import { getScrollTarget, getScrollToPosition } from './components/shared/globalScroll.ts'
import { NAV_ITEMS } from './components/shared/navigationConfig.ts'
import { resolveRootLandingState } from './app/landingPage.ts'
import { effectivePermissions } from './utils/permissions.ts'
import { answersDiscounts } from './utils/discountApprover.ts'
import { ensureTextAffordances } from './components/shared/textAffordances.ts'
import IosInstallHint from './components/shared/IosInstallHint.tsx'
import D1LimitBanner from './components/server/D1LimitBanner.tsx'
import ReadBudgetBanner from './components/server/ReadBudgetBanner.tsx'
import { useBranchRedirectQueue } from './components/shared/useBranchRedirectQueue.ts'
import { TwinDismissalsLoader } from './components/shared/useTwinDismissalsLoader.ts'
import PullToRefreshIndicator from './components/shared/PullToRefreshIndicator.tsx'
import { usePullToRefresh } from './components/shared/usePullToRefresh.ts'
import { STORAGE_KEYS } from './constants.ts'
import { refreshAppData } from './utils/appRefresh.ts'
import { optionalAppOperation, setAppUpdateUnsavedWorkNotice } from './utils/appUpdate.ts'
import { escapeAnswersOnly, focusIfFree, restartAskingOnce } from './utils/oldAppRestart.ts'
import { useConfirmDialog } from './components/shared/useConfirmDialog.tsx'
import { translateOr } from './utils/translationFallback.ts'
import RefreshCw from 'lucide-react/dist/esm/icons/refresh-cw.js'
import AppUpdateBanner from './components/shared/AppUpdateBanner.tsx'
import { NEWER_RECORD_EVENT, takeNewerRecordNotices } from './utils/persistedRecordSchema.ts'
import { reportClientCrash } from './utils/clientCrashReport.ts'
import { installStandaloneExternalLinkGuard } from './utils/standaloneNavigation.ts'
import { useBottomActionBarVisible } from './utils/bottomActionBar.ts'
import { persistentNoticeFingerprint, shouldRenderPersistentNotice } from './utils/persistentNoticeDismissal.ts'
import { claimChunkReload, clearChunkReloadMarker } from './utils/chunkReloadGuard.ts'
import { hasDirtyWork } from './utils/dirtyWork.ts'
import { flushPendingWorkDrafts } from './utils/workDrafts.ts'
import { ACTOR_SESSION_RETRY_EVENT, actorSessionQuarantineStatus, captureActorReadScope, isActorReadScopeCurrent, isActorSessionQuarantined, subscribeActorSessionQuarantine, type ActorReadScope } from './api/actorReadScope.ts'
import { SIGNOUT_RETRY_EVENT, isSignoutBlocked } from './api/unresolvedSignout.ts'
import { captureOfflineSaleOwner, offlineSaleOwnersMatch, type OfflineSaleOwner } from './api/offlineQueueOwnership.ts'
import { hasLocalSyncProblemPresentation, subscribeSyncProblemPresentation, shouldClearResolvedSyncError, SYNC_ERROR_RESOLVED_EVENT, type SyncProblemReference } from './utils/syncProblemLifecycle.ts'
import { presentWriteError, writeRefusalHasOwnMessage } from './utils/writeErrorPresentation.ts'
import { visibleTimeout } from './utils/visibilityPolling.ts'
import { CheckConnectionButton } from './components/shared/SavingBlockedNote.tsx'
import { countLegacyQueuedRecords } from './api/legacyQueueProbe.ts'
import { releaseAllParkedCamera } from './components/products/scanning/cameraKeepAlive.ts'

declare const __FRONTEND_BUILD_HASH__: string | undefined

type PageId =
  | 'dashboard'
  | 'notes'
  | 'products'
  | 'inventory'
  | 'pos'
  | 'sales'
  | 'branches'
  | 'contacts'
  | 'catalog'
  | 'promotions'
  | 'review'
  | 'receipt_settings'
  | 'settings'
  | 'files'
  | 'server'

type AdminPageId = PageId
type ChunkImporter = () => Promise<{ default: ComponentType<Record<string, unknown>> }>
type CancelWarmup = () => void
type ScrollDirection = 'top' | 'bottom'
type TranslateFn = (key: string) => string

interface NetworkConnectionLike {
  saveData?: boolean
  effectiveType?: string
}

interface NavigatorWithConnection extends Navigator {
  connection?: NetworkConnectionLike
  mozConnection?: NetworkConnectionLike
  webkitConnection?: NetworkConnectionLike
}

interface AppUser {
  id?: number | string
  organization_id?: number | null
  name?: string
  username?: string
}

interface AppSettings {
  ui_mobile_section_nav?: unknown
  business_name?: string
  customer_portal_logo_image?: string
  customer_portal_favicon_image?: string
  ui_app_favicon_image?: string
  ui_app_favicon_fit?: string
  ui_app_favicon_zoom?: string | number
  ui_app_favicon_position_x?: string | number
  ui_app_favicon_position_y?: string | number
  default_landing_page?: string
  pos_discount_admin_percent?: unknown
}

interface AppNotification {
  type?: string
  message: string
}

interface SyncProblemDetail {
  errorId?: string | null
  reason?: string
  error?: string
  // The server's machine-readable error code (api/http.ts's sync:error).
  // Lets the banner explain a failure the user can act on instead of
  // reprinting a sentence written for a developer.
  code?: string | null
  outcome?: string | null
  timeoutMs?: number | string | null
  channel?: string
  transient?: boolean
  connected?: boolean
  active?: boolean
  status?: number | string
  message?: string
  ts?: number | string
  version?: string
  waiting?: boolean
}

interface SyncUpdateDetail {
  channel?: string
  reason?: string
  source?: string
  importJobId?: string | number
  importJobStatus?: string
  importJobType?: string
  notificationCount?: number | string
  notificationSummary?: unknown
  notificationType?: string
  unreadCount?: number | string
  ts?: number | string
}

interface AppShellApi {
  getPendingAppUpdate?: () => SyncProblemDetail | null | undefined
  clearPendingAppUpdate?: () => void
}

interface AppContextValue {
  user: AppUser | null
  authReady: boolean
  // Counts sign-ins: each assigns the org's landing page, which the shell may answer with the account's own landing (App.tsx)
  signInEpoch: number
  page: AdminPageId
  notification: AppNotification | null
  dismissNotification: () => void
  canAccessPage: (pageId: string) => boolean
  AccessDenied: ComponentType
  setPage: (pageId: AdminPageId) => void
  navigateTo: (pageId: AdminPageId, anchor?: string) => void
  navGuard: { pageId: string; entries: Array<{ key: string; label: string; save?: unknown }> } | null
  resolveNavGuard: (action: 'save' | 'discard' | 'stay') => Promise<void>
  settings: AppSettings
  writeConflict: unknown
  dismissWriteConflict: () => void
  reloadWriteConflict: () => void
  syncUrl: string
  canWriteToServer: boolean
  language: string
  theme: string
  notify: (message: string, type?: string, durationMs?: number) => void
  t: TranslateFn
  /** C5: navigator.storage.persist()'s answer, null until AppContext has asked. */
  storagePersisted: boolean | null
  clearSyncError?: () => void
}


interface PageErrorBoundaryProps {
  pageId: string
  children: ReactNode
}

interface PageErrorBoundaryState {
  error: Error | null
}

interface NotificationProps {
  notification: AppNotification | null
  onDismiss?: () => void
  // The update bar is showing, and the shell has its own mobile top bar: the stack starts below both.
  appUpdateVisible?: boolean
  headerPresent?: boolean
  // Signed-out screens: the stack starts below the sign-in screen's language and theme toggles.
  authScreen?: boolean
}

interface SyncErrorBannerProps {
  error: SyncProblemDetail | null
  onDismiss: () => void
  onGoToServer: () => void
}

interface OfflineModeBannerProps {
  canWriteToServer: boolean
  syncUrl: string
  transientOutage: SyncProblemDetail | null
}

interface PageSlotProps {
  accessDenied: ReactNode
  activePageId: AdminPageId
  canAccessPage: (pageId: string) => boolean
  pageId: AdminPageId
}

interface NotificationCenterFallbackProps {
  compact?: boolean
  onClick?: () => void
}

const useApp = useAppHook as () => AppContextValue

// The shell's bottom advisory stack, and the clearance it needs.
//
// The mobile bottom nav is `fixed` at the bottom edge, so anything else
// pinned there lands ON TOP of it and every nav destination underneath stops
// being tappable -- measured live on rc/p2-9-pwa (394919ba) at 375x812, where
// a 49px install band covered the nav completely. The clearance below is the
// SAME measurement <main> already carries as its own bottom padding
// (`pb-[calc(3.55rem+env(safe-area-inset-bottom))]`); iosInstallAndPersistence
// .test.ts asserts the two stay equal rather than trusting them by eye.
// Tailwind scans literal class strings, so these are whole class names rather
// than a shared number interpolated into a template.
const BOTTOM_STACK_CLEARS_NAV_CLASS = 'bottom-[calc(3.55rem+env(safe-area-inset-bottom))]'
/** Pages-mode compact navigation has no bottom nav: only the safe area. */
const BOTTOM_STACK_CLEARS_SAFE_AREA_CLASS = 'bottom-[env(safe-area-inset-bottom)]'
const bottomStackClass = (clearance: string) => `pointer-events-none fixed inset-x-2 z-[1020] flex flex-col gap-2 ${clearance} md:inset-x-auto md:bottom-4 md:right-[calc(1rem+env(safe-area-inset-right))] md:w-[24rem]`

function asPageModule(importer: () => Promise<unknown>): ChunkImporter {
  return () => importer() as Promise<{ default: ComponentType<Record<string, unknown>> }>
}

function getAppShellApi(): AppShellApi {
  return (window as unknown as { api?: AppShellApi }).api || {}
}

function readStorageValue(storage: Storage | null | undefined, key: string): string {
  try {
    return storage?.getItem(key) || ''
  } catch {
    return ''
  }
}

// The stored expiry is not read: the Worker renews a session on use, so the bootstrap decides, not the sign-in time.
function hasUsableStoredAuthSession(): boolean {
  if (typeof window === 'undefined') return false
  const userJson = readStorageValue(getAuthStorage('session'), STORAGE_KEYS.USER)
    || readStorageValue(getAuthStorage('local'), STORAGE_KEYS.USER)
  if (!userJson) return false
  try {
    const parsed = JSON.parse(userJson) as Record<string, unknown> | null
    if (!parsed || typeof parsed !== 'object') return false
  } catch {
    return false
  }
  return true
}

function getConnection(): NetworkConnectionLike | null {
  if (typeof navigator === 'undefined') return null
  const nav = navigator as NavigatorWithConnection
  return nav.connection || nav.mozConnection || nav.webkitConnection || null
}

function isPageId(value: unknown): value is PageId {
  return typeof value === 'string' && value in PAGE_IMPORTERS
}

function normalizePageId(value: unknown, fallback: AdminPageId = 'dashboard'): AdminPageId {
  return isPageId(value) ? value : fallback
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error || '')
}

/**
 * Frontend application shell.
 *
 * Runtime flow:
 * 1. Resolve the active page from AppContext/public route state.
 * 2. Lazy-load page bundles with one retry for transient chunk failures.
 * 3. Keep a small mounted-page cache so tab changes feel instant.
 * 4. Render shared chrome (sidebar, notifications, sync banners, page help).
 */

const PAGE_IMPORTERS = {
  dashboard: asPageModule(() => import('./components/dashboard/Dashboard')),
  notes: asPageModule(() => import('./components/notes/NotesPage.tsx')),
  products: asPageModule(() => import('./components/products/Products.tsx')),
  inventory: asPageModule(() => import('./components/inventory/InventoryChecksPage.tsx')),
  pos: asPageModule(() => import('./components/pos/POS.tsx')),
  // E2: the sales page id now hosts the Sales hub (receipts + returns + fees).
  sales: asPageModule(() => import('./components/sales/SalesHubPage.tsx')),
  branches: asPageModule(() => import('./components/branches/BranchesHubPage.tsx')),
  contacts: asPageModule(() => import('./components/contacts/Contacts')),
  catalog: asPageModule(() => import('./components/catalog/CatalogPage.tsx')),
  promotions: asPageModule(() => import('./components/promotions/PromotionsPage.tsx')),
  // E3: the review page id now hosts Review & Logs (queue + audit trail).
  review: asPageModule(() => import('./components/review/ReviewLogsPage.tsx')),
  receipt_settings: asPageModule(() => import('./components/receipt-settings/ReceiptSettings')),
  // E4: the settings page id now hosts Settings + Users + Backup.
  settings: asPageModule(() => import('./components/utils-settings/SettingsHubPage.tsx')),
  files: asPageModule(() => import('./components/files/FilesPage')),
  server: asPageModule(() => import('./components/server/ServerPage')),
} satisfies Record<PageId, ChunkImporter>


const CHUNK_IMPORT_TIMEOUT_MS = 15000
const INTENT_CHUNK_IMPORT_TIMEOUT_MS = 7000
const INTENT_CHUNK_WARMUP_DELAY_MS = 80
const LEGACY_QUEUE_PROBE_DELAY_MS = 5000
const NOTIFICATION_CENTER_INITIAL_MOUNT_DELAY_MS = 30000
const NOTIFICATION_CENTER_IDLE_TIMEOUT_MS = 45000
const QUICK_PREFERENCES_INITIAL_MOUNT_DELAY_MS = 7000
const QUICK_PREFERENCES_IDLE_TIMEOUT_MS = 20000
const IMPORT_TRACKER_INITIAL_MOUNT_DELAY_MS = 180000
const IMPORT_TRACKER_IDLE_TIMEOUT_MS = 60000
const STALE_SHELL_CACHE_DELETE_CONCURRENCY = 2
const CHUNK_IMPORT_MAX_ATTEMPTS = 3
const PAGE_LOADER_STALL_WARNING_MS = 15000
const STARTUP_STORAGE_CLEANUP_DELAY_MS = 2000
const STARTUP_STORAGE_CLEANUP_IDLE_TIMEOUT_MS = 9000
// Mobile top bar auto-hide: shown within this many px of the top of the
// active page, otherwise toggled by scroll direction once the user has
// moved at least this many px since the last toggle (a dead zone so small
// jitters -- a shaky hand, an overscroll bounce -- don't flicker it).
const MOBILE_HEADER_TOP_ZONE_PX = 24
const MOBILE_HEADER_SCROLL_DELTA_PX = 12
const CHUNK_RECOVERY_QUERY_KEYS = ['__bos_reload', '__bos_build', '__bos_reason', '__bos_server_build']
const FRONTEND_BUILD_HASH = typeof __FRONTEND_BUILD_HASH__ !== 'undefined' ? String(__FRONTEND_BUILD_HASH__ || '') : 'dev'

function getChunkErrorMessage(error: unknown): string {
  // Normalize unknown thrown values before chunk retry logic inspects them.
  return getErrorMessage(error)
}

function isChunkLoadError(message: string): boolean {
  // Covers the error strings emitted by Vite/Chrome when a lazy bundle is
  // temporarily unavailable or a previous build asset was evicted.
  return /Loading chunk/i.test(message)
    || /ChunkLoadError/i.test(message)
    || /Failed to fetch dynamically imported module/i.test(message)
    || /Importing a module script failed/i.test(message)
    || /(?:not a valid|expected a).*JavaScript.*MIME type/i.test(message)
    || /MIME type[^\n]*text\/html/i.test(message)
}

function createChunkTimeoutError(key: string, timeoutMs: number): Error {
  const error = new Error(`Page bundle timed out after ${Math.round(timeoutMs / 1000)}s (${key})`)
  error.name = 'ChunkTimeoutError'
  return error
}

function isRetryableImportError(error: unknown): boolean {
  const message = getChunkErrorMessage(error)
  return isChunkLoadError(message)
    || /timed out/i.test(message)
    || /network/i.test(message)
    || /aborted/i.test(message)
}

async function importWithTimeout(importer: ChunkImporter, key: string, timeoutMs = CHUNK_IMPORT_TIMEOUT_MS): Promise<{ default: ComponentType<Record<string, unknown>> }> {
  let timer: number | null = null
  try {
    return await Promise.race([
      importer(),
      new Promise((_, reject) => {
        timer = window.setTimeout(() => reject(createChunkTimeoutError(key, timeoutMs)), timeoutMs)
      }),
    ]) as { default: ComponentType<Record<string, unknown>> }
  } finally {
    if (timer != null) {
      window.clearTimeout(timer)
    }
  }
}

function buildChunkRecoveryUrl(reason = 'chunk-reload', serverBuild: string | null = null): string {
  if (typeof window === 'undefined') return ''
  const url = new URL(window.location.href)
  url.searchParams.set('__bos_reload', String(Date.now()))
  url.searchParams.set('__bos_reason', reason)
  if (FRONTEND_BUILD_HASH && FRONTEND_BUILD_HASH !== 'dev') {
    url.searchParams.set('__bos_build', FRONTEND_BUILD_HASH)
  }
  if (serverBuild) url.searchParams.set('__bos_server_build', serverBuild)
  return url.toString()
}

async function deleteStaleShellCaches(cacheKeys: string[]): Promise<void> {
  const keys = Array.isArray(cacheKeys) ? cacheKeys : []
  let nextIndex = 0
  const workers = Array.from({ length: Math.min(STALE_SHELL_CACHE_DELETE_CONCURRENCY, keys.length) }, async () => {
    while (nextIndex < keys.length) {
      const currentIndex = nextIndex
      nextIndex += 1
      await window.caches.delete(keys[currentIndex])
    }
  })
  await Promise.all(workers)
}

async function clearStaleShellCaches() {
  if (typeof window === 'undefined' || !('caches' in window)) return
  try {
    const keys = await window.caches.keys()
    await deleteStaleShellCaches(
      keys.filter((key) => key.startsWith('business-os-app-shell-') || key.startsWith('business-os-static-')),
    )
  } catch (_) {}
}

async function triggerChunkRecoveryReload(marker: string): Promise<boolean> {
  // Offline guard (Part-77, offline audit): a chunk import fails OFFLINE for
  // any page the SW never cached -- and this recovery then deleted the
  // business-os-app-shell-*/static-* caches, i.e. the device's ONLY copy of
  // the app, before a reload that cannot refetch anything. That bricked the
  // whole offline PWA over one missing page. Recovery is pointless without a
  // network (its entire mechanism is "refetch the newest HTML/chunks"), so
  // offline: keep the caches, leave the retry marker UNSPENT (the full
  // recovery stays available for when connectivity returns), and return
  // false so the caller surfaces the failure instead.
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false
  // A deployment mismatch must never turn into silent form/cart loss. Mobile
  // Safari does not consistently present beforeunload confirmation dialogs.
  if (hasDirtyWork()) {
    flushPendingWorkDrafts()
    return false
  }
  if (typeof window === 'undefined') return false

  // One reload per (page key, build) -- see utils/chunkReloadGuard.ts. The
  // old tab-lifetime '1' sentinel meant a single reload that did not land on
  // a good build left the tab unable to self-heal after every later deploy.
  const decision = await claimChunkReload(marker)
  if (!decision.allow) return false
  if (hasDirtyWork()) {
    flushPendingWorkDrafts()
    clearChunkReloadMarker(marker)
    return false
  }

  const target = buildChunkRecoveryUrl(`chunk:${marker}:${decision.reason}`, decision.marker.live)
  await optionalAppOperation(clearStaleShellCaches)
  if (hasDirtyWork()) {
    flushPendingWorkDrafts()
    clearChunkReloadMarker(marker)
    return false
  }
  flushPendingWorkDrafts()
  if (target) window.location.replace(target)
  else window.location.reload()
  return true
}

function lazyWithRetry(importer: ChunkImporter, key: string) {
  // Wrap React.lazy so stale chunks can trigger a hard reload and pick up the
  // newest HTML/chunk graph after deployments or proxy cache races.
  return lazy(async () => {
    const marker = `bos-lazy-reload:${key}`
    for (let attempt = 1; attempt <= CHUNK_IMPORT_MAX_ATTEMPTS; attempt += 1) {
      try {
        const loaded = await importWithTimeout(importer, key)
        // Only a successful import re-arms the guard. Clearing on a final
        // failure as well (the previous behaviour) re-armed the SAME build and
        // turned every navigation into one more reload.
        clearChunkReloadMarker(marker)
        return loaded
      } catch (error) {
        if (!isRetryableImportError(error) || typeof window === 'undefined') {
          throw error
        }

        const isFinalAttempt = attempt >= CHUNK_IMPORT_MAX_ATTEMPTS
        if (!isFinalAttempt) {
          await new Promise((resolve) => window.setTimeout(resolve, 350))
          continue
        }

        // Recovery can decline (offline / dirty-work guards above, or this
        // build already reloaded for this key) -- then fall through to the
        // thrown error so the page-level error UI shows. The declines leave
        // the marker unspent for a real recovery once the block clears.
        if (await triggerChunkRecoveryReload(marker)) {
          return await new Promise(() => {})
        }

        throw error
      }
    }

    throw createChunkTimeoutError(key, CHUNK_IMPORT_TIMEOUT_MS)
  })
}

const Dashboard = lazyWithRetry(PAGE_IMPORTERS.dashboard, 'dashboard')
const NotesPage = lazyWithRetry(PAGE_IMPORTERS.notes, 'notes')
const Products = lazyWithRetry(PAGE_IMPORTERS.products, 'products')
const InventoryChecks = lazyWithRetry(PAGE_IMPORTERS.inventory, 'inventory')
const POS = lazyWithRetry(PAGE_IMPORTERS.pos, 'pos')
const Sales = lazyWithRetry(PAGE_IMPORTERS.sales, 'sales')
const Branches = lazyWithRetry(PAGE_IMPORTERS.branches, 'branches')
const Contacts = lazyWithRetry(PAGE_IMPORTERS.contacts, 'contacts')
const CatalogPage = lazyWithRetry(PAGE_IMPORTERS.catalog, 'catalog')
const PromotionsPage = lazyWithRetry(PAGE_IMPORTERS.promotions, 'promotions')
const ReviewLogsPage = lazyWithRetry(PAGE_IMPORTERS.review, 'review')
const ReceiptSettings = lazyWithRetry(PAGE_IMPORTERS.receipt_settings, 'receipt_settings')
const SettingsHubPage = lazyWithRetry(PAGE_IMPORTERS.settings, 'settings')
const FilesPage = lazyWithRetry(PAGE_IMPORTERS.files, 'files')
const ServerPage = lazyWithRetry(PAGE_IMPORTERS.server, 'server')
const Login = lazyWithRetry(asPageModule(() => import('./components/auth/Login')), 'auth-login')
const ForcedPasswordChange = lazyWithRetry(asPageModule(() => import('./components/auth/ForcedPasswordChange.tsx')), 'auth-forced-password-change')
const NotificationCenter = lazyWithRetry(asPageModule(() => import('./components/shared/NotificationCenter')), 'notification-center')
const ApprovalPopups = lazyWithRetry(asPageModule(() => import('./components/shared/ApprovalPopups.tsx')), 'approval-popups')
const BackgroundImportTracker = lazyWithRetry(asPageModule(() => import('./components/shared/BackgroundImportTracker')), 'background-import-tracker')
const NotesWidget = lazyWithRetry(asPageModule(() => import('./components/shared/NotesWidget')), 'notes-widget')
const WriteConflictModal = lazyWithRetry(asPageModule(() => import('./components/shared/WriteConflictModal')), 'write-conflict-modal')
const BranchRedirectHost = lazyWithRetry(asPageModule(() => import('./components/shared/BranchRedirectHost')), 'branch-redirect-host')
const LegacyQueueNotice = lazyWithRetry(asPageModule(() => import('./components/server/LegacyQueueNotice.tsx')), 'legacy-queue-notice')
const Sidebar = lazyWithRetry(asPageModule(() => import('./components/navigation/Sidebar')), 'sidebar')
const PAGE_COMPONENTS: Record<AdminPageId, ReturnType<typeof lazyWithRetry>> = {
  dashboard: Dashboard,
  notes: NotesPage,
  products: Products,
  inventory: InventoryChecks,
  pos: POS,
  sales: Sales,
  branches: Branches,
  contacts: Contacts,
  review: ReviewLogsPage,
  receipt_settings: ReceiptSettings,
  settings: SettingsHubPage,
  files: FilesPage,
  server: ServerPage,
  catalog: CatalogPage,
  promotions: PromotionsPage,
}

function shouldSkipIntentWarmup(): boolean {
  if (typeof window === 'undefined') return true
  if (document.visibilityState === 'hidden') return true
  const connection = getConnection()
  if (!connection) return false
  if (connection.saveData) return true
  return ['slow-2g', '2g'].includes(String(connection.effectiveType || '').toLowerCase())
}

function getIntentPageId(event: Event): PageId | '' {
  const detail = event instanceof CustomEvent ? event.detail as { pageId?: unknown } : null
  const pageId = String(detail?.pageId || '').trim()
  return isPageId(pageId) ? pageId : ''
}

function scheduleIntentChunkLoad(pageId: PageId, onDone: (pageId: PageId) => void): CancelWarmup | null {
  const importer = PAGE_IMPORTERS[pageId]
  if (!importer) return null

  let cancelled = false
  let idleId: number | null = null
  let timerId: number | null = null
  const run = () => {
    if (cancelled || shouldSkipIntentWarmup()) return
    importWithTimeout(importer, pageId, INTENT_CHUNK_IMPORT_TIMEOUT_MS)
      .catch(() => null)
      .finally(() => {
        if (!cancelled) onDone?.(pageId)
      })
  }

  timerId = window.setTimeout(() => {
    if (typeof window.requestIdleCallback === 'function') {
      idleId = window.requestIdleCallback(run, { timeout: 600 })
    } else {
      run()
    }
  }, INTENT_CHUNK_WARMUP_DELAY_MS)

  return () => {
    cancelled = true
    if (timerId != null) window.clearTimeout(timerId)
    if (idleId != null && typeof window.cancelIdleCallback === 'function') window.cancelIdleCallback(idleId)
  }
}

function isImportTrackerWakeEvent(event: Event): boolean {
  if (event.type === 'import-job:activity') return true
  if (!(event instanceof CustomEvent)) return false
  const detail = event.detail as SyncUpdateDetail | null
  const channel = String(detail?.channel || '').trim().toLowerCase()
  if (!(channel === 'importjobs' || channel === 'import_jobs' || channel === 'imports')) return false
  const reason = String(detail?.reason || '').trim().toLowerCase()
  const source = String(detail?.source || '').trim().toLowerCase()
  return !!detail?.importJobId
    || !!detail?.importJobStatus
    || !!detail?.importJobType
    || reason.includes('import')
    || source.includes('import')
}

function isNotificationCenterWakeEvent(event: Event): boolean {
  if (event.type === 'notification:activity') return true
  if (!(event instanceof CustomEvent)) return false
  const detail = event.detail as SyncUpdateDetail | null
  const channel = String(detail?.channel || '').trim().toLowerCase()
  const reason = String(detail?.reason || '').trim().toLowerCase()
  const source = String(detail?.source || '').trim().toLowerCase()
  const notificationType = String(detail?.notificationType || '').trim().toLowerCase()
  return channel === 'notifications'
    || channel === 'notification'
    || !!detail?.notificationSummary
    || detail?.notificationCount != null
    || detail?.unreadCount != null
    || !!notificationType
    || reason.includes('notification')
    || source.includes('notification')
}

function useMountedPages(activePage: AdminPageId): AdminPageId[] {
  // Keep only a bounded set of mounted screens alive to preserve local state
  // without letting the app accumulate every page forever.
  const [shellProfile, setShellProfile] = useState(() => ({
    viewportWidth: typeof window === 'undefined' ? 1280 : Number(window.innerWidth || 1280),
    coarsePointer: typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? !!window.matchMedia('(pointer: coarse)').matches
      : false,
  }))
  const [mountedPages, setMountedPages] = useState<AdminPageId[]>(() => [activePage])

  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    const coarseMedia = typeof window.matchMedia === 'function' ? window.matchMedia('(pointer: coarse)') : null
    const syncProfile = () => {
      setShellProfile({
        viewportWidth: Number(window.innerWidth || 1280),
        coarsePointer: !!coarseMedia?.matches,
      })
    }
    syncProfile()
    window.addEventListener('resize', syncProfile)
    coarseMedia?.addEventListener?.('change', syncProfile)
    return () => {
      window.removeEventListener('resize', syncProfile)
      coarseMedia?.removeEventListener?.('change', syncProfile)
    }
  }, [])

  useEffect(() => {
    const pageLimit = getMountedPageLimit({
      viewportWidth: shellProfile.viewportWidth,
      coarsePointer: shellProfile.coarsePointer,
      maxPages: MAX_MOUNTED_PAGES,
    })
    setMountedPages((previousPages) => {
      return updateMountedPages(previousPages, activePage, pageLimit) as AdminPageId[]
    })
  }, [activePage, shellProfile.coarsePointer, shellProfile.viewportWidth])

  return mountedPages
}

// The account, organization and server writes are signed for, when the shell
// user is that account; null while signed out, quarantined or mid-switch.
function writeOwnerForUser(user: AppUser | null): OfflineSaleOwner | null {
  if (!user || isActorSessionQuarantined()) return null
  try {
    const owner = captureOfflineSaleOwner()
    return owner.actor_id === Number(user.id) && owner.organization_id === (user.organization_id ?? null) ? owner : null
  } catch { return null }
}

// Offline selling ended on 26 Sep 2026. Sales a device queued before then wait
// for the one-time manual recovery (components/server/LegacyQueueNotice.tsx).
// They are counted once per signed-in account, with plain IndexedDB
// (api/legacyQueueProbe.ts): no request, no poll, and no Dexie unless rows
// exist. A count belongs to the account it was read for.
function useLegacyQueueCount(user: AppUser | null): { ownerKey: string; count: number; recount: () => void } {
  const owner = writeOwnerForUser(user)
  const ownerKey = owner ? JSON.stringify(owner) : ''
  const ownerKeyRef = useRef(ownerKey)
  ownerKeyRef.current = ownerKey
  const [result, setResult] = useState({ ownerKey: '', count: 0 })

  const probe = useCallback((forOwnerKey: string) => {
    countLegacyQueuedRecords()
      .then((count) => { if (ownerKeyRef.current === forOwnerKey) setResult({ ownerKey: forOwnerKey, count }) })
      .catch((error) => console.warn('[legacy-queue] Retained sales on this device could not be counted:', error))
  }, [])

  useEffect(() => {
    if (!ownerKey || typeof window === 'undefined') return undefined
    return visibleTimeout(() => probe(ownerKey), LEGACY_QUEUE_PROBE_DELAY_MS)
  }, [ownerKey, probe])

  const recount = useCallback(() => { if (ownerKeyRef.current) probe(ownerKeyRef.current) }, [probe])
  return { ownerKey, count: ownerKey && result.ownerKey === ownerKey ? result.count : 0, recount }
}

function useSyncErrorBanner(user: AppUser | null) {
  // Central listener for sync write/read failures that should surface globally.
  const [syncError, setSyncError] = useState<SyncProblemDetail | null>(null)
  const [transientOutage, setTransientOutage] = useState<SyncProblemDetail | null>(null)
  const bannerScopeRef = useRef<ActorReadScope | null>(null)
  const owner = writeOwnerForUser(user)
  const ownerKey = owner ? JSON.stringify(owner) : ''
  const [appUpdate, setAppUpdate] = useState<SyncProblemDetail | null>(null)
  const dismissedAppUpdateRef = useRef('')

  // App updates are independent of authentication. A waiting worker may
  // announce itself on the login screen, during session restoration, or in
  // the signed-in shell, so keep one listener mounted for App's lifetime.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined

    const acceptAppUpdate = (detail: SyncProblemDetail) => {
      const announcedHash = String(detail.version || '').replace(/^business-os-app-shell-/, '')
      // A device's first service-worker activation announces the same build
      // the page is already running. That is not an update and must not nag
      // the user; a genuinely newer waiting/active worker has a different hash.
      if (announcedHash && FRONTEND_BUILD_HASH !== 'dev' && announcedHash === FRONTEND_BUILD_HASH) return
      if (persistentNoticeFingerprint('app-update', detail) === dismissedAppUpdateRef.current) return
      setAppUpdate(detail)
    }
    const onAppUpdate = (event: Event) => acceptAppUpdate(
      event instanceof CustomEvent
        ? event.detail as SyncProblemDetail
        : { message: 'New version ready', ts: Date.now() },
    )
    const bufferedAppUpdate = getAppShellApi().getPendingAppUpdate?.()
    if (bufferedAppUpdate) {
      acceptAppUpdate(bufferedAppUpdate)
      getAppShellApi().clearPendingAppUpdate?.()
    }
    window.addEventListener('sync:app-update-available', onAppUpdate)
    return () => window.removeEventListener('sync:app-update-available', onAppUpdate)
  }, [])

  useEffect(() => {
    setSyncError(null)
    setTransientOutage(null)
    bannerScopeRef.current = null
    if (!owner || typeof window === 'undefined') return undefined
    const scope = captureActorReadScope('sync-banner')
    bannerScopeRef.current = scope
    let disposed = false
    const isCurrent = () => !disposed && isActorReadScopeCurrent(scope, false)
      && offlineSaleOwnersMatch(owner, writeOwnerForUser(user))

    const onSyncError = (event: Event) => {
      if (!isCurrent()) return
      const detail = event instanceof CustomEvent ? event.detail as SyncProblemDetail : null
      if (detail?.transient || writeRefusalHasOwnMessage(detail)) return
      setSyncError(detail)
    }
    const onTransientOutage = (event: Event) => {
      if (!isCurrent()) return
      const detail = event instanceof CustomEvent ? event.detail as SyncProblemDetail : {}
      if (detail.active === false) {
        setTransientOutage(null)
        return
      }
      setTransientOutage(detail)
    }
    const onSyncRecovered = (event: Event) => {
      if (!isCurrent()) return
      const detail = event instanceof CustomEvent ? event.detail as SyncProblemDetail : null
      if (event.type === 'sync:reconnected' || detail?.connected) {
        setSyncError(null)
        setTransientOutage(null)
      }
    }
    const onSyncErrorResolved = (event: Event) => {
      if (!isCurrent()) return
      const detail = event instanceof CustomEvent ? event.detail as SyncProblemReference : null
      setSyncError((current) => shouldClearResolvedSyncError(current, detail) ? null : current)
    }
    window.addEventListener('sync:error', onSyncError)
    window.addEventListener('sync:write-blocked', onSyncError)
    window.addEventListener('sync:transient-outage', onTransientOutage)
    window.addEventListener('sync:status', onSyncRecovered)
    window.addEventListener('sync:reconnected', onSyncRecovered)
    window.addEventListener(SYNC_ERROR_RESOLVED_EVENT, onSyncErrorResolved)
    return () => {
      disposed = true
      window.removeEventListener('sync:error', onSyncError)
      window.removeEventListener('sync:write-blocked', onSyncError)
      window.removeEventListener('sync:transient-outage', onTransientOutage)
      window.removeEventListener('sync:status', onSyncRecovered)
      window.removeEventListener('sync:reconnected', onSyncRecovered)
      window.removeEventListener(SYNC_ERROR_RESOLVED_EVENT, onSyncErrorResolved)
    }
  }, [user, ownerKey])

  // Fence the render itself: effects run after paint and cannot hide a prior
  // actor's already-shown problem during an account/authority transition.
  const bannerCurrent = !!owner && !!bannerScopeRef.current && isActorReadScopeCurrent(bannerScopeRef.current, false)
  return {
    syncError: bannerCurrent ? syncError : null,
    transientOutage: bannerCurrent ? transientOutage : null,
    // One bar at a time: the old-app bar offers its own restart in the same place.
    appUpdate: bannerCurrent && syncError && presentWriteError(syncError, (key) => key).restart ? null : appUpdate,
    clearAppUpdate: () => {
      if (appUpdate) dismissedAppUpdateRef.current = persistentNoticeFingerprint('app-update', appUpdate)
      setAppUpdate(null)
    },
    clearSyncError: () => setSyncError(null),
  }
}

function useDeferredImportTrackerMount(user: AppUser | null): boolean {
  const [enabled, setEnabled] = useState(false)

  useEffect(() => {
    if (!user || typeof window === 'undefined') {
      setEnabled(false)
      return undefined
    }
    if (enabled) return undefined

    let cancelled = false
    let idleId: number | null = null
    let timerId: number | null = null
    const enable = () => {
      if (cancelled) return
      setEnabled(true)
    }
    const enableWhenVisible = () => {
      if (cancelled) return
      if (document.visibilityState === 'hidden') return
      enable()
    }
    const onImportJobActivity = (event: Event) => {
      if (isImportTrackerWakeEvent(event)) enable()
    }
    window.addEventListener('import-job:activity', onImportJobActivity)
    timerId = window.setTimeout(() => {
      if (typeof window.requestIdleCallback === 'function') {
        idleId = window.requestIdleCallback(enableWhenVisible, { timeout: IMPORT_TRACKER_IDLE_TIMEOUT_MS })
      } else {
        enableWhenVisible()
      }
    }, IMPORT_TRACKER_INITIAL_MOUNT_DELAY_MS)

    return () => {
      cancelled = true
      window.removeEventListener('import-job:activity', onImportJobActivity)
      if (timerId != null) window.clearTimeout(timerId)
      if (idleId != null && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleId)
      }
    }
  }, [enabled, user])

  return !!user && enabled
}

function useDeferredQuickPreferencesMount(user: AppUser | null): boolean {
  const [enabled, setEnabled] = useState(false)

  useEffect(() => {
    if (!user || typeof window === 'undefined') {
      setEnabled(false)
      return undefined
    }
    if (enabled) return undefined

    let cancelled = false
    let idleId: number | null = null
    let timerId: number | null = null
    const enable = () => {
      if (cancelled || document.visibilityState === 'hidden') return
      setEnabled(true)
    }
    timerId = window.setTimeout(() => {
      if (typeof window.requestIdleCallback === 'function') {
        idleId = window.requestIdleCallback(enable, { timeout: QUICK_PREFERENCES_IDLE_TIMEOUT_MS })
      } else {
        enable()
      }
    }, QUICK_PREFERENCES_INITIAL_MOUNT_DELAY_MS)

    return () => {
      cancelled = true
      if (timerId != null) window.clearTimeout(timerId)
      if (idleId != null && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleId)
      }
    }
  }, [enabled, user])

  return !!user && enabled
}

function useDeferredNotificationCenterMount(user: AppUser | null): {
  notificationCenterOpenRequestId: number
  shouldMountNotificationCenter: boolean
  requestNotificationCenterMount: () => void
} {
  const [enabled, setEnabled] = useState(false)
  const [openRequestId, setOpenRequestId] = useState(0)

  useEffect(() => {
    if (!user || typeof window === 'undefined') {
      setEnabled(false)
      setOpenRequestId(0)
      return undefined
    }
    if (enabled) return undefined

    let cancelled = false
    let idleId: number | null = null
    let timerId: number | null = null
    const enable = () => {
      if (cancelled) return
      setEnabled(true)
    }
    const enableWhenVisible = () => {
      if (cancelled || document.visibilityState === 'hidden') return
      enable()
    }
    const onSyncUpdate = (event: Event) => {
      if (isNotificationCenterWakeEvent(event)) enable()
    }
    const onNotificationActivity = (event: Event) => {
      if (isNotificationCenterWakeEvent(event)) enable()
    }

    window.addEventListener('sync:update', onSyncUpdate)
    window.addEventListener('notification:activity', onNotificationActivity)
    timerId = window.setTimeout(() => {
      if (typeof window.requestIdleCallback === 'function') {
        idleId = window.requestIdleCallback(enableWhenVisible, { timeout: NOTIFICATION_CENTER_IDLE_TIMEOUT_MS })
      } else {
        enableWhenVisible()
      }
    }, NOTIFICATION_CENTER_INITIAL_MOUNT_DELAY_MS)

    return () => {
      cancelled = true
      window.removeEventListener('sync:update', onSyncUpdate)
      window.removeEventListener('notification:activity', onNotificationActivity)
      if (timerId != null) window.clearTimeout(timerId)
      if (idleId != null && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleId)
      }
    }
  }, [enabled, user])

  return {
    notificationCenterOpenRequestId: openRequestId,
    shouldMountNotificationCenter: !!user && enabled,
    requestNotificationCenterMount: () => {
      setOpenRequestId((current) => current + 1)
      setEnabled(true)
    },
  }
}

function useVisibilityRecovery(enabled: boolean) {
  // Some kiosk/tablet browsers lose focus after backgrounding; these small
  // nudges help input/hover state recover without a manual refresh.
  useEffect(() => {
    if (!enabled) return undefined
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return
      setTimeout(() => {
        const focusedElement = document.activeElement
        if (!focusedElement || focusedElement === document.body) {
          document.dispatchEvent(new MouseEvent('mousemove'))
        }
      }, 150)
    }

    const onFocus = () => {
      setTimeout(() => {
        if (document.activeElement === document.body) {
          document.body.click()
        }
      }, 50)
    }

    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onFocus)

    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onFocus)
    }
  }, [enabled])
}

function useIntentChunkWarmup(user: AppUser | null, activePageId: AdminPageId, canAccessPage: (pageId: string) => boolean): void {
  useEffect(() => {
    if (!user || typeof window === 'undefined') return undefined

    const warmedPageIds = new Set<PageId>()
    let cancelCurrentWarmup: CancelWarmup | null = null

    const warmIntentPage = (event: Event) => {
      const pageId = getIntentPageId(event)
      if (!pageId || pageId === activePageId || warmedPageIds.has(pageId)) return
      if (!canAccessPage(pageId) || shouldSkipIntentWarmup()) return

      cancelCurrentWarmup?.()
      cancelCurrentWarmup = scheduleIntentChunkLoad(pageId, (loadedPageId) => {
        warmedPageIds.add(loadedPageId)
        cancelCurrentWarmup = null
      })
    }

    window.addEventListener(APP_PAGE_INTENT_EVENT, warmIntentPage)
    return () => {
      window.removeEventListener(APP_PAGE_INTENT_EVENT, warmIntentPage)
      cancelCurrentWarmup?.()
    }
  }, [activePageId, canAccessPage, user])
}

class PageErrorBoundary extends Component<PageErrorBoundaryProps, PageErrorBoundaryState> {
  constructor(props: PageErrorBoundaryProps) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error: Error): PageErrorBoundaryState {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // Page-level crashes should be isolated to the current route, not the
    // entire shell, while still leaving a useful console breadcrumb.
    console.error(`[PageErrorBoundary] Page "${this.props.pageId}" crashed:`, error.message, info.componentStack)
    // Also report it. Posted to our own Worker, not to Sentry directly:
    // the DSN stays out of the browser bundle and PII scrubbing lives in
    // one place server-side. Fire-and-forget with its own catch, because a
    // failure to REPORT a crash must never become a second crash inside
    // the handler that is already dealing with one.
    void reportClientCrash(error, this.props.pageId)
    if (shouldAttemptPublicDomRecovery(this.props.pageId, error) && typeof window !== 'undefined') {
      window.location.reload()
    }
  }

  render() {
    if (!this.state.error) {
      return this.props.children
    }

    const message = this.state.error?.message || String(this.state.error)
    const retryable = isRetryableImportError(this.state.error)
    const publicDomMutation = this.props.pageId === 'catalog-public' && isPublicDomMutationError(this.state.error)
    const buttonLabel = publicDomMutation ? 'Reload public page' : (retryable ? 'Reload page' : 'Retry')

    return (
      <div className="flex-1 flex flex-col items-center justify-center p-8 text-center">
        <div className="text-5xl mb-4">!</div>
        <h2 className="text-xl font-bold text-gray-800 dark:text-white mb-2">Page failed to load</h2>
        <p className="text-sm text-gray-500 dark:text-gray-400 mb-4 max-w-sm font-mono bg-gray-100 dark:bg-gray-800 rounded-lg p-3 text-left break-words">
          <Sentences text={message} />
        </p>
        <button
          className="btn-primary"
          onClick={() => {
            if ((retryable || publicDomMutation) && typeof window !== 'undefined') {
              window.location.reload()
              return
            }
            this.setState({ error: null })
          }}
        >
          {buttonLabel}
        </button>
      </div>
    )
  }
}

const TOAST_ICON_PATHS: Record<NotificationVariant, string> = {
  success: 'M3 8.5l3.2 3.2L13 4.8',
  error: 'M4 4l8 8M12 4l-8 8',
  warning: 'M8 3.5v5.5M8 12v.5',
  info: 'M8 7.2v4.6M8 4.2v.5',
}

function ToastIcon({ kind }: { kind: NotificationVariant }) {
  return (
    <svg className="mt-0.5 h-4 w-4 shrink-0" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="7" stroke="currentColor" strokeWidth="1.4" opacity="0.55" />
      <path d={TOAST_ICON_PATHS[kind]} stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function Notification({ notification, onDismiss, appUpdateVisible = false, headerPresent = false, authScreen = false }: NotificationProps) {
  const { t } = useApp()
  // Every pop-up is drawn here, so feature pages only enqueue messages through AppContext. The whole message
  // always shows (no clamp): an alert is read for ten seconds, not guessed at. The context's own slot message
  // (write conflict, forced sign-out) is drawn above the stack and keeps the context's lifetime.
  const { visible, slot, dismiss, pause, resume } = useToastStack(notification)
  const everyToast = slot ? [slot, ...visible] : visible
  const dialogOpen = useDialogOpen(everyToast.length > 0)
  const narrow = useNarrowViewport()
  const shown = limitForDialog(everyToast, dialogOpen, narrow)
  const stackRef = useRef<HTMLDivElement | null>(null)
  const returnFocus = useRef<HTMLElement | null>(null)
  // The stack and every pop-up body let the pointer through to whatever is underneath. Only the controls take
  // input, and not while a dialog is open. The clock never waits on the pointer: only keyboard focus on a
  // control pauses it, so a keyboard user can finish reading; focus from a click or tap does not.
  const focused = useRef(new Set<string>())
  const holdProps = (key: string, control: string) => ({
    onFocus: (event: FocusEvent<HTMLElement>) => {
      const from = event.relatedTarget as HTMLElement | null
      if (from && !stackRef.current?.contains(from)) returnFocus.current = from
      if (!event.currentTarget.matches(':focus-visible')) return
      focused.current.add(`${key}|${control}`)
      pause(key)
    },
    onBlur: () => {
      if (!focused.current.delete(`${key}|${control}`)) return
      resume(key)
    },
  })
  // A pause this component holds ends when its pop-up stops being drawn (hidden under a dialog on a phone, dismissed
  // by the clock) and when the component unmounts: no blur arrives for a node that is removed.
  const drawnKeys = shown.map((toast) => toast.key).join(',')
  useEffect(() => {
    releaseHeldToasts(focused.current, drawnKeys ? drawnKeys.split(',') : [], resume)
  }, [drawnKeys, resume])
  useEffect(() => {
    const held = focused.current
    return () => releaseHeldToasts(held, [], resume)
  }, [resume])
  const dismissToast = (toast: ToastEntry, event: MouseEvent<HTMLButtonElement>) => {
    const button = event.currentTarget
    const viaKeyboard = event.detail === 0 && document.activeElement === button
    const controls = Array.from(stackRef.current?.querySelectorAll<HTMLElement>('[data-toast-dismiss]') || [])
    const at = controls.indexOf(button)
    const next = viaKeyboard ? (controls[at + 1] || controls[at - 1] || null) : null
    if (toast.fromSlot) onDismiss?.()
    else dismiss(toast.key)
    if (!viaKeyboard) return
    window.requestAnimationFrame(() => {
      const target = next?.isConnected ? next : returnFocus.current
      if (target?.isConnected) target.focus()
    })
  }
  const kindLabel = (toast: ToastEntry) => t(`toast_type_${getNotificationKind(toast.type)}`)
  const top = toastStackTop({ headerPresent, appUpdateVisible, authScreen })
  const controlClass = dialogOpen ? 'pointer-events-none' : 'pointer-events-auto'

  const node = (
    <>
      {/* Two live regions, mounted from the start and never removed, carry the announcements (the visible
          pop-ups are not live regions themselves): a message inserted together with its own region is often not read. */}
      <div className="sr-only" aria-live="polite" aria-atomic="false">
        {everyToast.filter((toast) => toast.type !== 'error').map((toast) => <p key={toast.key}>{kindLabel(toast)}: {toast.message} {toast.detail}</p>)}
      </div>
      <div className="sr-only" aria-live="assertive" aria-atomic="false">
        {everyToast.filter((toast) => toast.type === 'error').map((toast) => <p key={toast.key}>{kindLabel(toast)}: {toast.message} {toast.detail}</p>)}
      </div>
      {shown.length ? (
        <div
          ref={stackRef}
          style={{ '--toast-top': top.phone, '--toast-top-sm': top.sm, '--toast-top-md': top.tablet, '--toast-top-lg': top.desktop } as CSSProperties}
          className="fixed right-3 top-[var(--toast-top)] sm:top-[var(--toast-top-sm)] md:right-[calc(1.25rem+env(safe-area-inset-right))] md:top-[var(--toast-top-md)] lg:top-[var(--toast-top-lg)] z-[1100] pointer-events-none flex w-[min(24rem,92vw)] flex-col gap-2"
        >
          {shown.map((toast) => {
            const kind = getNotificationKind(toast.type)
            return (
              <div
                key={toast.key}
                data-toast-type={kind}
                className={`ui-notice ${getNotificationColor(toast.type)} shadow-xl fade-in pointer-events-none`}
              >
                <ToastIcon kind={kind} />
                <span className="ui-notice-text py-1 text-left">
                  <span className={toast.oneLine ? 'block truncate' : 'block'}>{toast.oneLine ? toast.message : <Sentences text={toast.message} />}</span>
                  {toast.detail ? <span data-toast-detail="" className="block text-xs font-normal">{toast.detail}</span> : null}
                </span>
                {toast.onActivate ? (
                  <button
                    type="button"
                    tabIndex={dialogOpen ? -1 : undefined}
                    {...holdProps(toast.key, 'view')}
                    onClick={() => { toast.onActivate?.(); dismiss(toast.key) }}
                    className={`${controlClass} -my-0.5 flex min-h-10 shrink-0 items-center gap-1 rounded-full border border-current/30 px-3 text-xs font-semibold leading-relaxed hover:bg-current/10 transition-colors`}
                  >
                    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M4 1.5L8.5 6L4 10.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
                    {t('view')}
                  </button>
                ) : null}
                <button
                  type="button"
                  data-toast-dismiss
                  tabIndex={dialogOpen ? -1 : undefined}
                  aria-label={t('dismiss_notification')}
                  {...holdProps(toast.key, 'dismiss')}
                  onClick={(event) => dismissToast(toast, event)}
                  className={`${controlClass} -my-0.5 -mr-1 flex h-10 w-10 shrink-0 items-center justify-center rounded-full leading-none text-gray-500 hover:bg-current/10 dark:text-gray-300 transition-colors`}
                >
                  <svg width="14" height="14" viewBox="0 0 14 14" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                    <path d="M1 1L13 13M13 1L1 13" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                  </svg>
                </button>
              </div>
            )
          })}
        </div>
      ) : null}
    </>
  )
  return typeof document !== 'undefined' ? createPortal(node, document.body) : node
}

function SyncErrorBanner({ error, onDismiss, onGoToServer }: SyncErrorBannerProps) {
  const { t, canAccessPage, user } = useApp()
  const locallyPresented = useSyncExternalStore(subscribeSyncProblemPresentation,
    () => hasLocalSyncProblemPresentation(error, user?.id), () => false)
  const presentation = error ? presentWriteError(error, t) : null
  const raised = useDialogOpen(Boolean(presentation?.restart))
  const raisedRef = useRef(false)
  raisedRef.current = raised
  const [barHeight, setBarHeight] = useState(0)
  const [restarting, setRestarting] = useState(false)
  const pressedRef = useRef(false)
  const [notRestarted, setNotRestarted] = useState<{ error: SyncProblemDetail | null, why: 'unreachable' | 'unavailable' } | null>(null)
  const restartButtonRef = useRef<HTMLButtonElement>(null)
  const { askToConfirm, cancelConfirm, confirmDialog } = useConfirmDialog(t)
  const oldAppBarRef = useRef(false)
  oldAppBarRef.current = Boolean(presentation?.restart)
  // A question left open when its bar goes would otherwise appear again at the next save error.
  useEffect(() => { if (!presentation?.restart) cancelConfirm() }, [presentation?.restart, cancelConfirm])
  const questionOpenRef = useRef(false)
  questionOpenRef.current = confirmDialog !== null
  useEffect(() => escapeAnswersOnly(window, () => questionOpenRef.current, cancelConfirm), [cancelConfirm])
  if (!presentation) return null
  if (presentation.unknownOutcome && locallyPresented) return null
  const restartNow = async () => {
    if (pressedRef.current) return
    pressedRef.current = true
    setRestarting(true)
    setNotRestarted(null)
    const result = await restartAskingOnce(async () => {
      if (!oldAppBarRef.current) return false
      setRestarting(false)
      const agreed = await askToConfirm({
        title: translateOr(t, 'restart_unsaved_title', 'Restart?'),
        message: translateOr(t, 'restart_unsaved_message', 'Unsaved work will be lost.'),
        confirmLabel: translateOr(t, 'restart_unsaved_confirm', 'Restart'),
        danger: true,
        // Above every window, the product sheet and "Discard unsaved changes?" included.
        layer: 'top',
      })
      setRestarting(agreed)
      return agreed
    }, () => raisedRef.current)
    if (result === 'unreachable' || result === 'unavailable') setNotRestarted({ error, why: result })
    if (result !== 'reloading') {
      pressedRef.current = false
      setRestarting(false)
      // The button was disabled, and the bar moves back into the page when a question closes: focus it once it is there.
      window.setTimeout(() => focusIfFree(restartButtonRef.current), 100)
    }
  }
  // navigateTo('server') (App.tsx's onGoToServer -> AppContext.tsx's
  // navigateTo) already silently no-ops for a user without the 'settings'
  // permission the Server Sync page requires (same gate PageSlot's render
  // and the sidebar nav entry both already use) -- so a cashier-role user
  // hitting a write error previously saw a "View details" link that did
  // nothing when clicked, with no feedback explaining why. Hiding the
  // action for that role closes the gap using the exact same permission
  // check already decided elsewhere for this page, not a new gate.
  const canViewDetails = canAccessPage('server')
  const why = presentation.restart && notRestarted?.error === error ? notRestarted?.why : null
  const notRestartedText = why === 'unreachable' ? translateOr(t, 'restart_no_connection', 'No connection. Not restarted.')
    : why === 'unavailable' ? translateOr(t, 'restart_server_unreachable', 'Server unreachable. Not restarted.') : ''

  // The old-app bar must be seen: z-[1030] is above the import tracker (1000), the notes float (1001) and the bell panel (1010), which open over it on a
  // phone, and below every window (1040+). Any other save error stays at 200, so it cannot cover a panel's close button.
  const bar = (
    <div className={presentation.restart ? 'ui-notice is-error is-bar relative z-[1030] shrink-0' : 'ui-notice is-error is-bar relative z-[200] shrink-0'} role="alert">
      <AlertCircle aria-hidden="true" />
      <span className="ui-notice-text"><Sentences text={notRestartedText || presentation.barText} /></span>
      {presentation.restart ? (
        <button
          type="button"
          ref={restartButtonRef}
          onClick={() => { void restartNow() }}
          disabled={restarting}
          className="h-9 ui-notice-btn btn-primary text-sm"
        >
          {restarting ? translateOr(t, 'restarting_app', 'Restarting...') : <><RefreshCw aria-hidden="true" />{translateOr(t, 'restart_now', 'Restart now')}</>}
        </button>
      ) : <InfoHint className="shrink-0" label={presentation.title} text={presentation.detail} />}
      {canViewDetails ? (
        <button onClick={onGoToServer} type="button" className="ui-notice-btn"><Eye aria-hidden="true" />{t('view')}</button>
      ) : null}
      <button type="button" onClick={onDismiss} aria-label={t('close') || 'Close'} className="ui-notice-close">
        <X aria-hidden="true" />
      </button>
    </div>
  )

  // An open dialog covers <main>. Over one, the old-app bar takes the top of the screen and every full-screen layer starts below it,
  // so no dialog's close or save control is under the bar.
  return (
    <>
      {raised ? createPortal(
        <div ref={(node) => { if (node) setBarHeight(node.offsetHeight) }} className="pointer-events-auto fixed inset-x-0 top-0 z-[1500] bg-white pt-[env(safe-area-inset-top)] dark:bg-gray-900">
          {bar}
          <style>{`body { --old-app-bar: ${barHeight}px; } body .fixed.inset-0 { top: ${barHeight}px; } body .modal-panel-safe { max-height: calc(100 * var(--app-vh) - 1.5rem - ${barHeight}px - env(safe-area-inset-bottom, 0px) - var(--kb-inset, 0px)); }`}</style>
        </div>,
        document.body,
      ) : bar}
      {confirmDialog}
    </>
  )
}

// The mobile top bar (Sidebar.tsx's fixed `<header>`) used to be pinned in
// place permanently, unlike every other pinned element in the app -- search
// bars and filter rows -- which use `position: sticky` and so scroll out of
// view once the user moves past them. This hook gives the top bar the same
// "not actually pinned" behavior: visible on entering a page, hidden once
// the user scrolls down past a small dead zone near the top, shown again
// the moment they scroll back up. Mirrors the show-near-top /
// hide-on-scroll-down / show-on-scroll-up model CatalogPage.tsx already
// uses for the public portal's chrome, just reading scroll position off
// the currently active `.page-scroll` node via getScrollTarget() instead
// of window, since the admin shell scrolls per-page (each page has its own
// internal scroll container), not at the window level.
function useMobileHeaderAutoHide(page: string): boolean {
  const [visible, setVisible] = useState(true)
  const scrollAnchorRef = useRef(0)
  const frameRequestedRef = useRef(false)
  const scrollEpochRef = useRef(0)

  // Entering a page -- including switching between two already-mounted
  // pages -- always starts with the bar shown, and resets the anchor so
  // the next scroll delta is measured from a fresh baseline instead of
  // whatever position the previously active page happened to leave behind.
  useEffect(() => {
    const reveal = () => {
      setVisible(true)
      scrollAnchorRef.current = 0
      scrollEpochRef.current += 1
    }
    reveal()
    window.addEventListener(APP_NAVIGATION_EVENT, reveal)
    return () => window.removeEventListener(APP_NAVIGATION_EVENT, reveal)
  }, [page])

  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    const update = () => {
      frameRequestedRef.current = false
      const target = getScrollTarget(window) as { scrollTop?: number; scrollY?: number }
      const scrollTop = Math.max(0, Number(target?.scrollTop ?? target?.scrollY ?? 0))
      const delta = scrollTop - scrollAnchorRef.current
      if (scrollTop <= MOBILE_HEADER_TOP_ZONE_PX) {
        setVisible(true)
      } else if (Math.abs(delta) >= MOBILE_HEADER_SCROLL_DELTA_PX) {
        setVisible(delta < 0)
      }
      scrollAnchorRef.current = scrollTop
    }
    const handleScroll = () => {
      if (frameRequestedRef.current) return
      frameRequestedRef.current = true
      const epoch = scrollEpochRef.current
      window.requestAnimationFrame(() => {
        if (epoch !== scrollEpochRef.current) { frameRequestedRef.current = false; return }
        update()
      })
    }
    // capture: true -- the actual scrolling happens on the active
    // `.page-scroll` node nested deep inside <main>, and scroll events
    // don't bubble, so this has to observe them on the way down instead.
    // Same technique AppSelect.tsx/PortalMenu.tsx already use to reposition
    // on scroll from anywhere in the tree.
    window.addEventListener('scroll', handleScroll, true)
    return () => window.removeEventListener('scroll', handleScroll, true)
  }, [])

  return visible
}

function GlobalScrollControls({ mobileBottomNavVisible }: { mobileBottomNavVisible: boolean }) {
  const coversPinnedAction = useBottomActionBarVisible()
  const scrollTo = (direction: ScrollDirection) => {
    const target = getScrollTarget(window)
    const top = getScrollToPosition(target, direction)
    const scrollableTarget = target as { scrollTo?: (options: ScrollToOptions) => void }
    if (typeof scrollableTarget?.scrollTo === 'function') {
      scrollableTarget.scrollTo({ top, behavior: 'smooth' })
      return
    }
    if (typeof window !== 'undefined') {
      window.scrollTo({ top, behavior: 'smooth' })
    }
  }

  // The till's Complete Sale bar (and the payment rows above it) lies where these sit; its own panels scroll.
  if (coversPinnedAction) return null
  // Below md the install band spans the screen, so the buttons ride above it (--install-band-clearance is its top edge, 0 when none).
  return (
    <div className={`pointer-events-none fixed right-[calc(0.625rem+env(safe-area-inset-right))] z-[1000] flex flex-col gap-1.5 [@media(pointer:coarse)]:gap-0 ${mobileBottomNavVisible ? 'bottom-[max(calc(5rem+env(safe-area-inset-bottom)),calc(var(--install-band-clearance,0px)+0.5rem))]' : 'bottom-[max(calc(0.75rem+env(safe-area-inset-bottom)),calc(var(--install-band-clearance,0px)+0.5rem))]'} md:bottom-[calc(1rem+env(safe-area-inset-bottom))] md:right-[calc(1rem+env(safe-area-inset-right))]`}>
      <button
        type="button"
        className="pointer-events-auto flex h-8 w-8 [@media(pointer:coarse)]:h-10 [@media(pointer:coarse)]:w-10 items-center justify-center rounded-full border border-transparent bg-transparent text-gray-500 shadow-none backdrop-blur-none transition hover:bg-white/70 hover:text-blue-700 dark:text-gray-300 dark:hover:bg-gray-900/55 dark:hover:text-blue-300"
        onClick={() => scrollTo('top')}
        aria-label="Scroll to top"
        title="Scroll to top"
      >
        <ArrowUp className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        className="pointer-events-auto flex h-8 w-8 [@media(pointer:coarse)]:h-10 [@media(pointer:coarse)]:w-10 items-center justify-center rounded-full border border-transparent bg-transparent text-gray-500 shadow-none backdrop-blur-none transition hover:bg-white/70 hover:text-blue-700 dark:text-gray-300 dark:hover:bg-gray-900/55 dark:hover:text-blue-300"
        onClick={() => scrollTo('bottom')}
        aria-label="Scroll to bottom"
        title="Scroll to bottom"
      >
        <ArrowDown className="h-3.5 w-3.5" />
      </button>
    </div>
  )
}

function OfflineModeBanner({ canWriteToServer, syncUrl, transientOutage }: OfflineModeBannerProps) {
  const { t } = useApp()
  const [showRecovered, setShowRecovered] = useState(false)
  const [dismissedNotice, setDismissedNotice] = useState('')
  const [outageEpoch, setOutageEpoch] = useState(0)
  const priorOfflineRef = useRef(false)
  const wasOfflineRef = useRef(false)

  useEffect(() => {
    if (!syncUrl) {
      wasOfflineRef.current = false
      setShowRecovered(false)
      return undefined
    }
    if (!canWriteToServer) {
      wasOfflineRef.current = true
      setShowRecovered(false)
      return undefined
    }
    if (!wasOfflineRef.current) return undefined
    setShowRecovered(true)
    const timer = window.setTimeout(() => setShowRecovered(false), 12000)
    wasOfflineRef.current = false
    return () => window.clearTimeout(timer)
  }, [canWriteToServer, syncUrl])

  const offline = !!syncUrl && !canWriteToServer
  const ready = !!syncUrl && canWriteToServer
  const reconnecting = offline && !!transientOutage
  const label = ready
    ? (t('server_back_online') || 'Back online')
    : reconnecting
      ? (t('server_tunnel_reconnecting') || 'Reconnecting. Saved data still shows.')
      : (t('offline_mode_active') || 'Saving needs a connection. Cart and drafts stay here.')
  const statusSuffix = reconnecting && transientOutage?.status ? ` Status ${transientOutage.status}` : ''
  // App updates have their own top bar (AppUpdateBanner) and sidebar action;
  // this banner is only the connection: no connection = saving is blocked.
  const title = reconnecting ? (t('server_reconnecting') || "Reconnecting. Can't save yet.") : offline ? (t('offline_saving_blocked_title') || "No connection. Can't save.") : t('offline_mode') || 'Offline mode'
  const message = `${label}${statusSuffix}`
  const noticeFingerprint = persistentNoticeFingerprint(
    offline ? 'offline-outage' : 'offline-recovered',
    offline ? transientOutage : { reason: 'recovered' },
    outageEpoch,
  )

  useEffect(() => {
    if (offline && !priorOfflineRef.current) {
      setOutageEpoch((value) => value + 1)
      setDismissedNotice('')
    }
    priorOfflineRef.current = offline
  }, [offline])

  if (!offline && !showRecovered) return null
  if (!shouldRenderPersistentNotice(noticeFingerprint, dismissedNotice, false)) return null

  return (
    <div className="pointer-events-none fixed left-1/2 top-16 z-[1100] w-[min(calc(100vw-1rem),24rem)] -translate-x-1/2 md:top-[4.25rem]">
      <div role="status" className={`ui-notice pointer-events-auto shadow-lg ${ready ? 'is-ok' : 'is-warn'}`}>
        {ready ? <Wifi aria-hidden="true" /> : <WifiOff aria-hidden="true" />}
        <span className="ui-notice-text">{ready ? label : title}</span>
        {offline ? <InfoHint className="shrink-0" label={title} text={message} /> : null}
        {offline ? <CheckConnectionButton /> : null}
        <button type="button" onClick={() => setDismissedNotice(noticeFingerprint)}
          aria-label={t('dismiss_notification') || 'Dismiss notification'}
          className="ui-notice-close">
          <X aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}

function PageLoader() {
  const [stalled, setStalled] = useState(false)

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setStalled(true)
      try {
        const key = `business_os_page_loader_warning:${window.location.pathname}:${FRONTEND_BUILD_HASH || 'dev'}`
        if (!window.sessionStorage.getItem(key)) {
          window.sessionStorage.setItem(key, String(Date.now()))
          console.warn('[PageLoader] Page bundle is still loading. The app shell is waiting instead of forcing a reload.')
        }
      } catch {
        console.warn('[PageLoader] Page bundle is still loading. The app shell is waiting instead of forcing a reload.')
      }
    }, PAGE_LOADER_STALL_WARNING_MS)
    return () => window.clearTimeout(timer)
  }, [])

  return (
    <div
      className="flex-1"
      role="status"
      aria-live="polite"
    >
      {/* Same centered spinner design used everywhere else in the boot
          sequence (see index.html's static shell, InitialShellFallback in
          index.tsx, and the authReady gate below) -- previously this had
          its own distinct, bigger "card with a progress bar" design that
          showed right after the boot sequence's loader on every fresh
          page-chunk load. Now there is exactly one loading design app-wide. */}
      <div className="business-os-initial-shell">
        <div className="business-os-initial-panel">
          <div className="business-os-initial-spinner" aria-hidden="true" />
          <div className="business-os-initial-brand">
            <h1 className="business-os-initial-title">Leang Cosmetics Admin</h1>
            <p className="business-os-initial-copy">
              {stalled ? 'Page bundle is still loading' : 'Loading this workspace view...'}
            </p>
          </div>
          {stalled ? (
            <div
              className="max-w-[19rem] rounded-xl border border-slate-200 bg-white/95 p-2.5 text-xs text-slate-500 shadow-sm dark:border-slate-700 dark:bg-slate-900/95 dark:text-slate-400"
              style={{ pointerEvents: 'auto' }}
            >
              The app is still fetching this page chunk. Reload only if the connection has recovered and the page does not continue.
              <button
                type="button"
                className="mt-2 block w-full rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-semibold text-slate-600 transition hover:border-blue-400 hover:text-blue-600 dark:border-slate-700 dark:text-slate-300 dark:hover:border-blue-500 dark:hover:text-blue-300"
                onClick={() => window.location.reload()}
              >
                Reload page
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
}

function NotificationCenterFallback({ onClick }: NotificationCenterFallbackProps) {
  // Sized/styled to exactly match the real trigger button this stands in
  // for (NotificationCenter.tsx's own <button>: h-10 w-10, rounded-full,
  // icon-only, no border) and QuickPreferenceToggles' identical
  // ToggleButton -- so the theme/language/bell icon row reads as one
  // consistent set the whole time, not just once the real bell finishes
  // its deferred mount. Previously this had its own smaller
  // (`compact` shrank it to h-8/h-9) bordered-pill look, which is what
  // was actually on screen during NOTIFICATION_CENTER_INITIAL_MOUNT_DELAY_MS
  // (and longer, since mount is otherwise wake-event-gated) -- i.e. what
  // most people saw first, not an edge case.
  return (
    <button
      type="button"
      className="relative inline-flex h-10 w-10 items-center justify-center rounded-full text-slate-600 transition hover:bg-slate-100 hover:text-blue-700 dark:text-slate-200 dark:hover:bg-slate-800 dark:hover:text-blue-300"
      aria-label="Notifications"
      title="Notifications"
      onClick={onClick}
      disabled={!onClick}
    >
      <Bell className="h-5 w-5" />
    </button>
  )
}

function PageSlot({ accessDenied, activePageId, canAccessPage, pageId }: PageSlotProps) {
  const PageComponent = PAGE_COMPONENTS[pageId] || Dashboard
  const isActive = pageId === activePageId

  return (
    <div
      key={pageId}
      data-bos-page-slot={pageId}
      data-bos-active-page={isActive ? 'true' : 'false'}
      style={{
        display: isActive ? 'flex' : 'none',
        flex: '1 1 0%',
        overflow: 'hidden',
        flexDirection: 'column',
        minHeight: 0,
      }}
    >
      <PageErrorBoundary key={`${pageId}-boundary`} pageId={pageId}>
        <Suspense fallback={<PageLoader />}>
          <PageSlotId.Provider value={pageId}>{canAccessPage(pageId) ? <PageComponent /> : accessDenied}</PageSlotId.Provider>
        </Suspense>
      </PageErrorBoundary>
    </div>
  )
}

// A customer visiting the storefront must never see the admin's
// "Business OS / Loading this workspace view..." splash (that's what
// PageLoader renders -- admin chrome). While the catalog chunk streams in,
// keep the surface quiet and unbranded: just the storefront's own neutral
// background, so the page effectively loads in the background and the visitor
// only ever sees the store. Same public-surface rule that keeps admin/internal
// framing off every customer-facing page.
function PublicCatalogFallback() {
  return (
    <div
      className="flex min-h-screen items-center justify-center bg-white dark:bg-slate-950"
      role="status"
      aria-live="polite"
      aria-label="Loading catalog"
    >
      {/* Just the shared unbranded spinner (the .business-os-initial-spinner
          ring lives in index.html's <head> style block for the page's whole
          lifetime) -- deliberately WITHOUT the "Business OS / Loading this
          workspace view..." title+copy that PageLoader renders, so a customer
          sees a quiet loading ring on the storefront background, never admin
          branding. */}
      <div className="business-os-initial-spinner" aria-hidden="true" />
    </div>
  )
}

function PublicCatalogView() {
  return (
    <PageErrorBoundary pageId="catalog-public">
      <Suspense fallback={<PublicCatalogFallback />}>
        <CatalogPage publicView />
      </Suspense>
    </PageErrorBoundary>
  )
}

/** Imperative boundary deliberately lives outside the mounted app/portal tree.
 * It changes visibility/inertness, never unmounts an editor or clears a draft. */
export function installActorSessionQuarantineDom(): () => void {
  const host = document.createElement('div')
  host.id = 'businessos-session-quarantine'
  host.setAttribute('role', 'alertdialog')
  host.setAttribute('aria-modal', 'true')
  host.setAttribute('aria-label', 'Sign-in changed')
  host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:#fff;color:#111;padding:32px;display:none;overflow:auto;'
  const title = document.createElement('h2')
  title.textContent = 'Sign-in changed / ការចូលគណនីបានផ្លាស់ប្ដូរ'
  const message = document.createElement('p')
  const note = document.createElement('p')
  note.textContent = 'Existing drafts remain in this tab. Nothing will be submitted automatically. / សេចក្ដីព្រាងនៅតែរក្សាទុកក្នុងផ្ទាំងនេះ។'
  const retry = document.createElement('button')
  retry.type = 'button'; retry.textContent = 'Retry / ព្យាយាមម្ដងទៀត'; retry.dataset.sessionAction = 'retry'
  const reload = document.createElement('button')
  reload.type = 'button'; reload.textContent = 'Reload / ផ្ទុកឡើងវិញ'; reload.dataset.sessionAction = 'reload'
  for (const button of [retry, reload]) button.style.cssText = 'padding:12px 20px;margin:12px 12px 0 0;border:1px solid #999;border-radius:8px;background:#f5f5f5;color:#111;'
  host.append(title, message, note, retry, reload)
  document.body.append(host)
  const hidden = new Map<HTMLElement, { inert: boolean; visibility: string; priority: string; content: string; contentPriority: string; aria: string | null }>()
  let wasBlocked = false
  const hideOldUi = () => {
    for (const node of Array.from(document.body.children)) {
      if (!(node instanceof HTMLElement) || node === host || hidden.has(node)) continue
      hidden.set(node, { inert: node.inert, visibility: node.style.getPropertyValue('visibility'), priority: node.style.getPropertyPriority('visibility'), content: node.style.getPropertyValue('content-visibility'), contentPriority: node.style.getPropertyPriority('content-visibility'), aria: node.getAttribute('aria-hidden') })
      node.inert = true
      node.style.setProperty('visibility', 'hidden', 'important')
      node.style.setProperty('content-visibility', 'hidden', 'important')
      node.setAttribute('aria-hidden', 'true')
    }
  }
  const restore = () => {
    hidden.forEach((before, node) => {
      node.inert = before.inert
      if (before.visibility) node.style.setProperty('visibility', before.visibility, before.priority)
      else node.style.removeProperty('visibility')
      if (before.content) node.style.setProperty('content-visibility', before.content, before.contentPriority)
      else node.style.removeProperty('content-visibility')
      if (before.aria === null) node.removeAttribute('aria-hidden')
      else node.setAttribute('aria-hidden', before.aria)
    })
    hidden.clear()
  }
  const update = () => {
    const blocked = !isPublicCatalogPath(window.location.pathname) && isActorSessionQuarantined()
    host.style.display = blocked ? 'block' : 'none'
    if (blocked) {
      hideOldUi()
      const status = actorSessionQuarantineStatus()
      const signingOut = status.startsWith('signout-')
      title.textContent = signingOut ? 'Sign-out needs confirmation / ត្រូវបញ្ជាក់ការចាកចេញពីគណនី' : 'Sign-in changed / ការចូលគណនីបានផ្លាស់ប្ដូរ'
      retry.textContent = signingOut ? 'Finish signing out / បញ្ចប់ការចាកចេញពីគណនី' : 'Retry / ព្យាយាមម្ដងទៀត'
      reload.hidden = signingOut
      message.textContent = status === 'signout-different-account' ? 'Another account is signed in. This request did not sign that account out. Resolve the account change before retrying. / គណនីផ្សេងបានចូល។ សំណើនេះមិនបានឱ្យគណនីនោះចាកចេញទេ។ សូមដោះស្រាយការផ្លាស់ប្ដូរគណនី មុនព្យាយាមម្ដងទៀត។'
        : signingOut && status !== 'signout-storage-unavailable' ? 'Sign-out is not yet confirmed. Reconnect and finish signing out before handing over this device. Drafts and retained work stay locked here; nothing is submitted automatically. / ការចាកចេញមិនទាន់បានបញ្ជាក់ទេ។ សូមភ្ជាប់អ៊ីនធឺណិត ហើយបញ្ចប់ការចាកចេញ មុនប្រគល់ឧបករណ៍នេះ។ សេចក្ដីព្រាងនៅតែរក្សាទុក ហើយមិនមានអ្វីត្រូវបានផ្ញើដោយស្វ័យប្រវត្តិទេ។'
        : status === 'storage-unavailable' || status === 'signout-storage-unavailable' ? 'This site’s data is blocked or unavailable. Enable cookies and site data for this site in your browser, then retry. This screen stays locked until the session can be checked safely. / ទិន្នន័យគេហទំព័រនេះត្រូវបានរារាំង ឬមិនអាចប្រើបាន។ សូមអនុញ្ញាត Cookie និងទិន្នន័យគេហទំព័រនេះនៅក្នុងកម្មវិធីរុករក រួចព្យាយាមម្ដងទៀត។ អេក្រង់នេះនៅតែចាក់សោ រហូតដល់អាចពិនិត្យវគ្គចូលគណនីដោយសុវត្ថិភាព។'
        : status === 'authentication-pending' ? 'Sign-in is still in progress in another tab. Finish it there, then retry. / ការចូលគណនីនៅកំពុងដំណើរការក្នុងផ្ទាំងផ្សេង។ សូមបញ្ចប់នៅទីនោះ រួចព្យាយាមម្ដងទៀត។'
        : status === 'checking' ? 'Checking the current session… / កំពុងពិនិត្យវគ្គចូលគណនីបច្ចុប្បន្ន…'
          : status === 'different-account' ? 'Another account is signed in. Sign back into the original account in the other tab, then retry. Reload only when no unfinished editor work remains. / គណនីផ្សេងបានចូល។ សូមចូលគណនីដើមវិញក្នុងផ្ទាំងផ្សេង រួចព្យាយាមម្ដងទៀត។ ផ្ទុកឡើងវិញតែពេលគ្មានការកែប្រែមិនទាន់បញ្ចប់។'
            : 'This screen remains locked because the current session could not be safely restored. Retry, or reload when no unfinished editor work remains. / អេក្រង់នេះនៅតែចាក់សោ ព្រោះមិនអាចស្ដារវគ្គចូលគណនីដោយសុវត្ថិភាពបាន។ សូមព្យាយាមម្ដងទៀត ឬផ្ទុកឡើងវិញពេលគ្មានការកែប្រែមិនទាន់បញ្ចប់។'
      if (!wasBlocked) retry.focus()
    } else restore()
    wasBlocked = blocked
  }
  const act = (button: HTMLElement | null) => {
    if (button?.dataset.sessionAction === 'retry') window.dispatchEvent(new CustomEvent(isSignoutBlocked() ? SIGNOUT_RETRY_EVENT : ACTOR_SESSION_RETRY_EVENT))
    if (button?.dataset.sessionAction === 'reload') {
      flushPendingWorkDrafts()
      if (hasDirtyWork()) {
        message.textContent = 'Unfinished editors are still retained here. Sign back into the original account and retry; this tab will not discard them. / ការកែប្រែមិនទាន់បញ្ចប់នៅតែរក្សាទុកនៅទីនេះ។ សូមចូលគណនីដើមវិញ ហើយព្យាយាមម្ដងទៀត។ ផ្ទាំងនេះនឹងមិនលុបការកែប្រែទាំងនោះទេ។'
        return
      }
      window.location.reload()
    }
  }
  const blockInput = (event: Event) => {
    if (isPublicCatalogPath(window.location.pathname) || !isActorSessionQuarantined()) return
    const target = event.target instanceof HTMLElement ? event.target : null
    event.preventDefault(); event.stopImmediatePropagation()
    if (!target || !host.contains(target)) return
    if (event.type === 'click') act(target.closest('button'))
    if (event instanceof KeyboardEvent && event.type === 'keydown') {
      if (event.key === 'Tab') (reload.hidden ? retry : document.activeElement === retry ? reload : retry).focus()
      else if (event.key === 'Enter' || event.key === ' ') act(target.closest('button'))
    }
  }
  const events = ['keydown', 'keyup', 'keypress', 'click', 'dblclick', 'pointerdown', 'pointerup', 'touchstart', 'touchend', 'contextmenu', 'submit', 'input', 'change']
  events.forEach((name) => window.addEventListener(name, blockInput, { capture: true, passive: false }))
  const observer = new MutationObserver(() => { if (!isPublicCatalogPath(window.location.pathname) && isActorSessionQuarantined()) hideOldUi() })
  observer.observe(document.body, { childList: true })
  const unsubscribe = subscribeActorSessionQuarantine(update)
  update()
  return () => {
    unsubscribe(); observer.disconnect()
    events.forEach((name) => window.removeEventListener(name, blockInput, true))
    restore(); host.remove()
  }
}

export default function App() {
  useEffect(() => installActorSessionQuarantineDom(), [])
  // A scanner camera paused for the next tap (iPhone) never outlives the shell or the session.
  useEffect(() => releaseAllParkedCamera, [])
  const {
    user,
    authReady,
    signInEpoch,
    page: statePage,
    notification,
    dismissNotification,
    canAccessPage,
    AccessDenied,
    setPage,
    navigateTo,
    navGuard,
    resolveNavGuard,
    settings,
    writeConflict,
    dismissWriteConflict,
    reloadWriteConflict,
    syncUrl,
    canWriteToServer,
    notify,
    t,
    storagePersisted,
  } = useApp()
  useEffect(() => { if (!user) releaseAllParkedCamera() }, [user])
  // A write addressed to a disabled branch waits here for the operator's redirect answer (api/branchRedirect.ts).
  const branchRedirect = useBranchRedirectQueue()
  const {
    syncError,
    transientOutage,
    appUpdate,
    clearSyncError,
    clearAppUpdate,
  } = useSyncErrorBanner(authReady ? user : null)
  const legacyQueue = useLegacyQueueCount(authReady ? user : null)
  // Closing the notice hides it for this account until the app starts again.
  const [legacyQueueClosedFor, setLegacyQueueClosedFor] = useState('')
  const [shellLocation, setShellLocation] = useState(() => ({ pathname: window.location.pathname, hash: window.location.hash }))

  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    const handleLocationChange = () => setShellLocation({ pathname: window.location.pathname, hash: window.location.hash })
    // Admin Back can be temporarily rolled back by the dirty guard. Follow its
    // committed event, so the raw target URL cannot bypass that guard here.
    const handlePublicLocationChange = () => {
      if (isPublicCatalogPath(window.location.pathname)) handleLocationChange()
    }
    window.addEventListener('popstate', handlePublicLocationChange)
    window.addEventListener(APP_NAVIGATION_EVENT, handleLocationChange)
    return () => {
      window.removeEventListener('popstate', handlePublicLocationChange)
      window.removeEventListener(APP_NAVIGATION_EVENT, handleLocationChange)
    }
  }, [])

  const pathname = shellLocation.pathname
  const isPublicCatalogRoute = isPublicCatalogPath(pathname)
  // '/' resolves through the org's configurable default landing page
  // (Settings > Navigation Layout, settings.default_landing_page) instead of
  // a hardcoded 'dashboard' -- resolveAdminLandingPage falls back to
  // 'dashboard' itself for an unset/unrecognized value, and the access-guard
  // effect below still won't navigate a user to a page they can't open.
  const requestedAdminPage = pathname === '/'
    ? normalizePageId(getHubPageFromLocation(pathname, shellLocation.hash) || resolveAdminLandingPage(settings.default_landing_page), 'dashboard')
    : normalizePageId(getAdminPageFromPath(pathname), 'dashboard')

  // The page to render. For '/' with no hub page, an account that can view the Dashboard but not export it (an Employee) is shown its
  // pre-15-Nov landing from the first render (app/landingPage.ts), so the Dashboard never mounts for it and no startup read is spent.
  const atRoot = pathname === '/' && !getHubPageFromLocation(pathname, shellLocation.hash)
  const rootLandingSettled = useRef('')
  const userKey = user ? `${user.id}:${signInEpoch}` : ''
  const rootLanding = resolveRootLandingState({
    settingValue: settings.default_landing_page,
    viewOnlyDashboard: !!user && canAccessPage('dashboard') && !effectivePermissions(user as never).hasPermission('dashboard_export'),
    settled: !!userKey && rootLandingSettled.current === userKey,
    statePage: statePage,
    navIds: NAV_ITEMS.map((item) => item.id),
    canAccessPage,
  })
  const page = (atRoot && user && rootLanding.pending ? rootLanding.shown : statePage) as AdminPageId
  const mountedPages = useMountedPages(page)
  const mobileHeaderVisible = useMobileHeaderAutoHide(page)
  useEffect(() => keepDocumentAtTop(window), [])
  const inlineMobileNavigation = useMobileSectionNavMode(settings?.ui_mobile_section_nav) === 'pages'
  const mainRef = useRef<HTMLElement | null>(null)
  // Swipe-down-to-refresh: listens on the shell's <main> (an ancestor of
  // whichever page's own `.page-scroll` div is actually scrolling --
  // touch events bubble, so this doesn't need to live on that inner
  // node), and re-checks the CURRENT scroll position via the same
  // getScrollTarget() the header-hide effect above already uses, since
  // which node is "the" scrollable one can change as pages mount/unmount.
  // Firing refreshAppData() re-broadcasts every real sync channel (see
  // utils/appRefresh.ts) -- the same "refresh everything currently on
  // screen" mechanism ResetData.tsx and settingsTransport.ts's own
  // conflict-recovery path already trigger elsewhere in this app, so a
  // pull here re-fetches exactly what those already-proven paths do,
  // rather than a new, untested refresh mechanism.
  const { pullDistance, refreshing: pullRefreshing } = usePullToRefresh(
    mainRef,
    () => {
      const target = getScrollTarget(window) as { scrollTop?: number; scrollY?: number }
      return Math.max(0, Number(target?.scrollTop ?? target?.scrollY ?? 0))
    },
    () => refreshAppData(),
    Boolean(user),
  )
  const shouldMountImportTracker = useDeferredImportTrackerMount(authReady ? user : null)
  const shouldMountQuickPreferences = useDeferredQuickPreferencesMount(authReady ? user : null)
  const {
    notificationCenterOpenRequestId,
    shouldMountNotificationCenter,
    requestNotificationCenterMount,
  } = useDeferredNotificationCenterMount(authReady ? user : null)
  const desktopNotificationSlot = shouldMountNotificationCenter ? (
    <Suspense fallback={<NotificationCenterFallback compact />}>
      <NotificationCenter compact openRequestId={notificationCenterOpenRequestId} visibility="desktop" />
    </Suspense>
  ) : (
    <NotificationCenterFallback compact onClick={requestNotificationCenterMount} />
  )
  const mobileNotificationSlot = shouldMountNotificationCenter ? (
    <Suspense fallback={<NotificationCenterFallback compact />}>
      <NotificationCenter compact openRequestId={notificationCenterOpenRequestId} visibility="mobile" />
    </Suspense>
  ) : (
    <NotificationCenterFallback compact onClick={requestNotificationCenterMount} />
  )

  useVisibilityRecovery(authReady && !!user)
  useIntentChunkWarmup(authReady ? user : null, page, canAccessPage)

  // Mount once at the shell so truncated cells work on every route.
  useEffect(() => { ensureTextAffordances({ copy: t('copy'), copied: t('copied') }) }, [t])

  // The install-prompt capture is armed in index.tsx, before React mounts.
  //
  // B9: the boot moment installs the standalone external-link guard, so
  // a same-origin _blank link cannot strand an installed-app user in a
  // chromeless second window with no back button. Also idempotent, and a
  // no-op in an ordinary browser tab. Deliberately above the
  // isPublicCatalogRoute early return: the storefront can be installed too,
  // and most of the affected links live on it.
  // Idempotent, with its own teardown, so the listener is attached once and removed on unmount.
  useEffect(() => installStandaloneExternalLinkGuard(), [])

  // G10: hand appUpdate.ts the shell's own non-blocking notice, so the
  // unsaved-work refusal stops being a window.alert() that freezes the tab
  // (and, on an installed iOS PWA, puts a system sheet over a chromeless
  // window). Registered here rather than at each call site so the sidebar's
  // manual update action gets the same treatment as the update bar without
  // being touched. Long duration: this one is a refusal, not a receipt.
  useEffect(() => {
    setAppUpdateUnsavedWorkNotice((message) => notify(message, 'warning', 6000))
    return () => setAppUpdateUnsavedWorkNotice(null)
  }, [notify])

  // A cart or draft saved by a NEWER build is left untouched by this one (utils/persistedRecordSchema.ts); say so once. A screen can
  // meet one before this listener exists, so the notices wait in the module and are taken now and on every announcement.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    const show = () => {
      for (const kind of takeNewerRecordNotices()) notify(kind === 'cart' ? t('newer_cart_record_notice') : t('newer_draft_record_notice'), 'warning', 8000)
    }
    show()
    window.addEventListener(NEWER_RECORD_EVENT, show)
    return () => window.removeEventListener(NEWER_RECORD_EVENT, show)
  }, [notify, t])

  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    const url = new URL(window.location.href)
    let changed = false
    CHUNK_RECOVERY_QUERY_KEYS.forEach((key) => {
      if (url.searchParams.has(key)) {
        url.searchParams.delete(key)
        changed = true
      }
    })
    if (changed) {
      window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`)
    }

    let idleId: number | null = null
    let timerId: number | null = null
    const cleanupRecoveryStorageMarkers = () => {
      try {
        for (const key of Object.keys(window.sessionStorage)) {
          if (key.startsWith('business_os_page_loader_retry:') || key.startsWith('bos-lazy-reload:')) {
            window.sessionStorage.removeItem(key)
          }
        }
      } catch {
        // Ignore storage cleanup failures.
      }
    }
    timerId = window.setTimeout(() => {
      if (typeof window.requestIdleCallback === 'function') {
        idleId = window.requestIdleCallback(cleanupRecoveryStorageMarkers, { timeout: STARTUP_STORAGE_CLEANUP_IDLE_TIMEOUT_MS })
      } else {
        cleanupRecoveryStorageMarkers()
      }
    }, STARTUP_STORAGE_CLEANUP_DELAY_MS)

    return () => {
      if (timerId != null) window.clearTimeout(timerId)
      if (idleId != null && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleId)
      }
    }
  }, [])

  useEffect(() => { if (!user) rootLandingSettled.current = '' }, [user])
  useEffect(() => {
    if (!user || !requestedAdminPage) return
    // The landing is a once-per-sign-in decision: from here on a Dashboard the account opens on purpose (its path is also '/') stays.
    rootLandingSettled.current = userKey
    const wanted = atRoot ? normalizePageId(rootLanding.requested, 'dashboard') : requestedAdminPage
    if (wanted === statePage) return
    if (canAccessPage(wanted)) setPage(wanted)
  }, [atRoot, canAccessPage, requestedAdminPage, rootLanding.requested, setPage, statePage, user, userKey])

  // User-reported bug ("logging into other users it shows me access denied
  // then redirect me afterwards"): `page`'s initial value (AppContext's
  // getInitialAdminPage) is resolved from the URL/default landing page at
  // mount, before this component knows whether the just-logged-in user can
  // actually open it -- a real case for any role whose org-wide default
  // landing page (Settings > Navigation Layout) isn't one of their granted
  // pages (e.g. an employee role with no 'dashboard' permission logging
  // into a deployment whose default landing page is Dashboard). The effect
  // above only ever corrects `page` toward `requestedAdminPage` (the URL);
  // it never had a path OFF of an inaccessible page, so PageSlot rendered
  // AccessDenied and stayed there -- confirmed by reading canAccessPage's
  // own `!user` early return plus PageSlot's `canAccessPage(pageId) ?
  // <Page/> : accessDenied` branch, no other effect in this file ever
  // moves `page` away from a denied value. Fix: once the user is known and
  // the CURRENT page turns out to be inaccessible, jump to the first page
  // (in the sidebar's own NAV_ITEMS order, so the user lands somewhere
  // they'd naturally expect from the nav rather than an arbitrary one)
  // they're actually granted -- so AccessDenied never renders as a
  // dead end, only ever (if at all) for the one paint before this effect's
  // first run resolves it.
  useEffect(() => {
    if (!user || !page || canAccessPage(page)) return
    const fallback = NAV_ITEMS.find((item) => canAccessPage(item.id))
    if (fallback && fallback.id !== page) setPage(fallback.id as AdminPageId)
  }, [canAccessPage, page, setPage, user])

  const accessDeniedNode = useMemo(() => <AccessDenied />, [AccessDenied])

  useEffect(() => {
    if (isPublicCatalogRoute || typeof document === 'undefined') return undefined
    const businessName = String(settings.business_name || '').trim()
    if (!businessName) return undefined
    const previousTitle = document.title
    document.title = businessName
    return () => {
      document.title = previousTitle
    }
  }, [isPublicCatalogRoute, settings.business_name])

  // The admin app no longer re-brands its favicon or swaps its manifest
  // (both removed). The browser-tab / "Add to Home Screen" icon is the
  // DEFAULT app branding, not settings-customizable -- Settings changes
  // only the in-app TOPBAR organization logo. The manifest swap also built
  // a blob: URL, which Chrome refuses to treat as installable, so keeping
  // the static /manifest.json is what makes the app PWA-installable. The
  // tab TITLE re-brand (above) stays.




  if (isPublicCatalogRoute) {
    // The admin app-update prompt is deliberately absent here. A shopper on
    // the public catalog is not running the till: the prompt offers "Restart
    // now" and its guard message talks about saving unfinished work, neither
    // of which means anything to a storefront visitor. A public page updates
    // the ordinary way, by being loaded again.
    // (Named in prose rather than in code above, because the test for this
    // greps the branch for the component's tag.)
    return <PublicCatalogView />
  }

  const storedAuthSessionPending = !user && hasUsableStoredAuthSession()

  if ((!authReady && !user) || storedAuthSessionPending) {
    // Deliberately reuses the exact classNames (and CSS, defined once in
    // index.html's <style data-business-os-initial-shell> block, which
    // stays in <head> for the page's whole lifetime) as the static
    // pre-hydration shell in index.html and index.tsx's InitialShellFallback,
    // and as PageLoader below -- one single centered-spinner loading design
    // used everywhere in the app, instead of several different-looking
    // loading screens appearing back to back during boot/navigation.
    return (
      <>
        <AppUpdateBanner update={appUpdate} onDismiss={clearAppUpdate} />
        <Notification notification={notification} onDismiss={dismissNotification} appUpdateVisible={!!appUpdate} authScreen />
        <div className="business-os-initial-shell" role="status" aria-live="polite">
          <div className="business-os-initial-panel">
            <div className="business-os-initial-spinner" aria-hidden="true" />
            <div className="business-os-initial-brand">
              <h1 className="business-os-initial-title">Leang Cosmetics Admin</h1>
              <p className="business-os-initial-copy">Preparing secure sign-in...</p>
            </div>
          </div>
        </div>
      </>
    )
  }

  if (!user) {
    return (
      <>
        <AppUpdateBanner update={appUpdate} onDismiss={clearAppUpdate} />
        <Notification notification={notification} onDismiss={dismissNotification} appUpdateVisible={!!appUpdate} authScreen />
        <Suspense fallback={<PageLoader />}>
          <Login />
        </Suspense>
        <div className={bottomStackClass(BOTTOM_STACK_CLEARS_SAFE_AREA_CLASS)}>
          <IosInstallHint />
        </div>
      </>
    )
  }

  // S-auth4b: signed in with a publicly known password. The Worker refuses
  // everything else until it is changed, so the app is not mounted at all.
  if (Number((user as { must_change_password?: unknown }).must_change_password || 0) === 1) {
    return (
      <>
        <AppUpdateBanner update={appUpdate} onDismiss={clearAppUpdate} />
        <Suspense fallback={<PageLoader />}>
          <ForcedPasswordChange />
        </Suspense>
        <Notification notification={notification} onDismiss={dismissNotification} appUpdateVisible={!!appUpdate} />
      </>
    )
  }

  return (
    <div id="app-root" className={`flex h-screen flex-col overflow-hidden bg-gray-50 dark:bg-gray-900 ${appUpdate ? 'pt-[calc(2.5rem+env(safe-area-inset-top))]' : ''}`}>
      <AppUpdateBanner update={appUpdate} onDismiss={clearAppUpdate} />
      {/* Desktop's standalone top bar (logo, business name, notification
          bell, theme/language toggles in their own h-14 row above the
          sidebar+content) is gone -- per request, large screens fold all
          of that (minus the business name, which is dropped everywhere)
          into the sidebar's own header row instead. See Sidebar.tsx's
          <aside> header. The mobile top bar is untouched here; it's
          rendered by Sidebar.tsx itself as a fixed-position header. */}
      <NotesProvider>
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <Suspense fallback={null}>
            <Sidebar
              notificationSlot={mobileNotificationSlot}
              desktopNotificationSlot={desktopNotificationSlot}
              showQuickPreferences={shouldMountQuickPreferences}
              mobileHeaderVisible={mobileHeaderVisible}
              appUpdateVisible={!!appUpdate}
            />
          </Suspense>

          <main
            ref={mainRef}
            className={`relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${inlineMobileNavigation ? 'pb-[env(safe-area-inset-bottom)]' : 'pb-[calc(3.55rem+env(safe-area-inset-bottom))]'} pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] transition-[padding-top] duration-300 ease-in-out md:pb-0 md:pl-0 md:pt-0 ${mobileHeaderVisible ? (appUpdate ? 'pt-16' : 'pt-[calc(4rem+env(safe-area-inset-top))]') : (appUpdate ? 'pt-0' : 'pt-[env(safe-area-inset-top)]')}`}
          >
            <D1LimitBanner />
            <ReadBudgetBanner />
            <SyncErrorBanner
              error={syncError}
              onDismiss={clearSyncError}
              onGoToServer={() => {
                clearSyncError()
                navigateTo('server')
              }}
            />
            <PullToRefreshIndicator pullDistance={pullDistance} refreshing={pullRefreshing} />
            <div className="flex min-w-0 items-center gap-3">
            </div>
            <OfflineModeBanner
              canWriteToServer={canWriteToServer}
              syncUrl={syncUrl}
              transientOutage={transientOutage}
            />
            {shouldMountImportTracker ? (
              <Suspense fallback={null}>
                <BackgroundImportTracker />
              </Suspense>
            ) : null}
            <Suspense fallback={null}>
              <NotesWidget />
            </Suspense>
            {mountedPages.map((mountedPage) => (
              <PageSlot
                key={mountedPage}
                accessDenied={accessDeniedNode}
                activePageId={page}
                canAccessPage={canAccessPage}
                pageId={mountedPage}
              />
            ))}
          </main>
        </div>
      </NotesProvider>

      <Notification notification={notification} onDismiss={dismissNotification} appUpdateVisible={!!appUpdate} headerPresent />
      {/* One bottom stack for the shell's persistent advisories, so two of
          them can never land on top of each other, and so the clearance over
          the mobile bottom nav is decided once. Inert where empty. On desktop
          it stops short of the scroll buttons that share its corner (1rem in,
          2rem wide); the sign-in stack has none, so it keeps the full width. */}
      <div className={`${bottomStackClass(inlineMobileNavigation ? BOTTOM_STACK_CLEARS_SAFE_AREA_CLASS : BOTTOM_STACK_CLEARS_NAV_CLASS)} md:pr-14`}>
        <IosInstallHint />
      </div>
      <GlobalScrollControls mobileBottomNavVisible={!inlineMobileNavigation} />
      {legacyQueue.count > 0 && legacyQueueClosedFor !== legacyQueue.ownerKey ? (
        <Suspense fallback={null}>
          <LegacyQueueNotice
            key={legacyQueue.ownerKey}
            recordCount={legacyQueue.count}
            storagePersisted={storagePersisted}
            onClose={() => setLegacyQueueClosedFor(legacyQueue.ownerKey)}
            onChanged={legacyQueue.recount}
          />
        </Suspense>
      ) : null}
      {/* The "Keep both" rulings every list reads to decide which unmerged twins keep their Duplicate tag (utils/productTwinDismissals.ts). A component of its own, so a
          sync update re-renders it alone and not the shell. The lists that show the tag are Products, Inventory, the Transfer picker (Branches) and POS. */}
      <TwinDismissalsLoader
        accountKey={authReady && user ? `${user.id}:${signInEpoch}` : ''}
        enabled={Boolean(authReady && user) && ['products', 'inventory', 'branches', 'pos'].some((id) => canAccessPage(id))}
      />
      {authReady && user && answersDiscounts(user, settings.pos_discount_admin_percent) ? (
        <Suspense fallback={null}>
          <ApprovalPopups key={`${user.id}:${signInEpoch}`} />
        </Suspense>
      ) : null}
      {branchRedirect ? (
        <Suspense fallback={null}>
          <BranchRedirectHost key={JSON.stringify(branchRedirect.request)} request={branchRedirect.request} onAnswer={branchRedirect.answer} />
        </Suspense>
      ) : null}
      {writeConflict ? (
        <Suspense fallback={null}>
          <WriteConflictModal
            conflict={writeConflict}
            onClose={dismissWriteConflict}
            onReload={reloadWriteConflict}
          />
        </Suspense>
      ) : null}
      {/* N2: unsaved-work navigation guard -- switching pages with dirty
          work forces an explicit choice instead of silently stranding it.
          Save & Leave is only offered when EVERY dirty item can save
          itself; browser close/reload is covered by AppContext's
          beforeunload handler. */}
      {navGuard ? (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-sm rounded-2xl bg-white p-4 shadow-2xl dark:bg-gray-800">
            <h2 className="font-bold text-gray-900 dark:text-white">{t('unsaved_work_title') || 'Unsaved work on this page'}</h2>
            <ul className="mt-2 space-y-1 text-sm text-gray-600 dark:text-gray-300">
              {navGuard.entries.map((entry) => (
                <li key={entry.key} className="flex items-center gap-2">
                  <span className="h-1.5 w-1.5 flex-shrink-0 rounded-full bg-amber-500" />
                  <span className="min-w-0 truncate">{entry.label}</span>
                </li>
              ))}
            </ul>
            <p className="mt-2 text-xs text-gray-400"><Sentences text={t('unsaved_work_hint') || 'Leaving now would lose it. What should happen?'} /></p>
            <div className="mt-3 flex flex-col gap-2">
              {navGuard.entries.every((entry) => typeof entry.save === 'function') ? (
                <button type="button" className="btn-primary w-full text-sm" onClick={() => { void resolveNavGuard('save') }}>
                  {t('save_and_leave') || 'Save & Leave'}
                </button>
              ) : null}
              <button
                type="button"
                className="w-full rounded-lg border border-red-300 px-4 py-2 text-sm font-medium text-red-600 hover:bg-red-50 dark:border-red-500/40 dark:text-red-400 dark:hover:bg-red-900/20"
                onClick={() => { void resolveNavGuard('discard') }}
              >
                {t('discard_and_leave') || 'Discard & Leave'}
              </button>
              <button type="button" className="btn-secondary w-full text-sm" onClick={() => { void resolveNavGuard('stay') }}>
                {t('stay_here') || 'Stay'}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
