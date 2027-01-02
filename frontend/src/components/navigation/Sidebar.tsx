import { buildCacheBustedMediaPath } from '../../utils/mediaUpload.ts'
import ChevronLeft from 'lucide-react/dist/esm/icons/chevron-left.js'
import { getHubDestinations, hubAnchor, mobileGroupAction, resolveChromeSection } from '../shared/hubNavigation.ts'
import { buildMobileHomeLayout, mobileHomeSectionsPanelId } from '../../utils/mobileHomeTiles.ts'
import { mobileChromeViewportOffset, navLayerToggle } from '../../utils/mobileNavChrome.ts'
import './nav-chrome.css'
import { useMobileSectionNavMode } from '../../utils/sectionNavPreference.ts'
import { useIsCompactViewport } from '../../utils/useViewport.ts'
import { APP_NAVIGATION_EVENT, isAdminHostname } from '../../app/pathRouting.ts'
import { Suspense, type ComponentType, type CSSProperties, type ReactNode, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { getRegisteredWork, subscribeDirtyWork } from '../../utils/dirtyWork.ts'
import { restartIntoLatestApp } from '../../utils/appUpdate.ts'
import { installMenuRoute, promptAppInstall, subscribeInstallOffer } from '../../utils/standaloneNavigation.ts'
import type { LucideIcon } from 'lucide-react'
import BadgeDollarSign from 'lucide-react/dist/esm/icons/badge-dollar-sign.js'
import BookUser from 'lucide-react/dist/esm/icons/book-user.js'
import Store from 'lucide-react/dist/esm/icons/store.js'
import Gift from 'lucide-react/dist/esm/icons/gift.js'
import ScrollText from 'lucide-react/dist/esm/icons/scroll-text.js'
import UserCog from 'lucide-react/dist/esm/icons/user-cog.js'
import PackageSearch from 'lucide-react/dist/esm/icons/package-search.js'
import DatabaseBackup from 'lucide-react/dist/esm/icons/database-backup.js'
import Download from 'lucide-react/dist/esm/icons/download.js'
import FolderOpen from 'lucide-react/dist/esm/icons/folder-open.js'
import LayoutDashboard from 'lucide-react/dist/esm/icons/layout-dashboard.js'
import LogOut from 'lucide-react/dist/esm/icons/log-out.js'
import MoreHorizontal from 'lucide-react/dist/esm/icons/more-horizontal.js'
import Package from 'lucide-react/dist/esm/icons/package.js'
import StickyNote from 'lucide-react/dist/esm/icons/sticky-note.js'
import Receipt from 'lucide-react/dist/esm/icons/receipt.js'
import RefreshCw from 'lucide-react/dist/esm/icons/refresh-cw.js'
import ClipboardCheck from 'lucide-react/dist/esm/icons/clipboard-check.js'
import Server from 'lucide-react/dist/esm/icons/server.js'
import Settings from 'lucide-react/dist/esm/icons/settings.js'
import ShoppingBag from 'lucide-react/dist/esm/icons/shopping-bag.js'
import ShoppingCart from 'lucide-react/dist/esm/icons/shopping-cart.js'
import ChevronUp from 'lucide-react/dist/esm/icons/chevron-up.js'
import { useApp as useAppHook, useSync as useSyncHook } from '../../AppContext.tsx'
import { ACCOUNT_NAV_IDS, DEFAULT_MOBILE_PINNED, NAV_ITEMS as NAV_CONFIG_ITEMS, orderNavItems, parseNavSetting, type NavigationItem } from '../shared/navigationConfig'
import { APP_PAGE_INTENT_EVENT } from '../../app/appShellUtils.ts'
import { lazyRetry } from '../../utils/lazyImport.ts'
import MinimizedWorkTray from '../shared/MinimizedWorkTray.tsx'
import { translateFromPack } from '../shared/InstallPromptBand.tsx'
import IosInstallSteps from '../install/IosInstallSteps.tsx'
import { getMobileSectionIcon } from './mobileSectionIcons.ts'
import SectionTitleMenu from './SectionTitleMenu.tsx'

const QuickPreferenceToggles = lazyRetry(() => import('../shared/QuickPreferenceToggles'), 'quick-preference-toggles')

// Reserves the exact footprint of the two 40px toggle buttons (h-10 w-10,
// gap-2) so there's no layout shift while the chunk loads or retries -- the
// "space is always there" behavior from the original bug report was already
// correct and is preserved here; only the "sometimes renders nothing forever"
// failure mode is what lazyRetry()/this fallback fix.
function QuickPreferenceTogglesFallback() {
  return (
    <div className="flex items-center gap-2" aria-hidden="true">
      <div className="h-10 w-10 rounded-full bg-transparent" />
      <div className="h-10 w-10 rounded-full bg-transparent" />
    </div>
  )
}

// The account avatar. A stored avatar that fails to load (deleted from the
// Library, a legacy file the server no longer serves, offline) shows the
// same initials the sidebar shows when there is no avatar at all -- never a
// broken-image icon. Mirrors ProductImage: onError remembers the URL as
// broken for a while, so the other avatar spots skip it too, and a new URL
// (a changed avatar) is tried afresh.
const BROKEN_AVATAR_RETRY_MS = 5 * 60 * 1000
const brokenAvatarUrls = new Map<string, number>()

function isRecentlyBrokenAvatar(src: string): boolean {
  const lastFailedAt = Number(brokenAvatarUrls.get(src) || 0)
  return lastFailedAt > 0 && Date.now() - lastFailedAt < BROKEN_AVATAR_RETRY_MS
}

function AccountAvatarImage({ src, version, alt, className, fallback }: { src?: string | null; version?: string | null; alt: string; className: string; fallback: ReactNode }) {
  const safeSrc = buildCacheBustedMediaPath(src, version)
  const [, setFailureRevision] = useState(0)
  if (!safeSrc || isRecentlyBrokenAvatar(safeSrc)) return <>{fallback}</>
  return (
    <img
      src={safeSrc}
      alt={alt}
      className={className}
      loading="lazy"
      decoding="async"
      onError={() => {
        brokenAvatarUrls.set(safeSrc, Date.now())
        setFailureRevision(current => current + 1)
      }}
    />
  )
}

type TranslateFn = (key: string) => string
type IntentSource = 'focus' | 'pointer' | 'touch'

interface SidebarUser {
  name?: string | null
  role_name?: string | null
  updated_at?: string | null
  avatar_path?: string | null
}

interface SidebarSettings {
  ui_mobile_section_nav?: unknown
  ui_nav_order?: unknown
  ui_mobile_pinned?: unknown
  language?: string | null
  customer_portal_logo_image?: string | null
  business_name?: string | null
  ui_sidebar_color?: string | null
  ui_sidebar_text_color?: string | null
  customer_portal_telegram_signin_enabled?: unknown
}

interface SidebarAppContext {
  page: string
  navigateTo: (pageId: string, anchor?: string) => void
  user?: SidebarUser | null
  logout: () => void
  t: TranslateFn
  language: string
  settings?: SidebarSettings | null
  hasPermission: (permission: string) => boolean
  getPermissionTier: (key: string) => string
  // Per-action grant: a page's action-gated sections (Products' Stock-in
  // Sessions / Duplicates) are only offered in the sheet when the same
  // action that renders them on the page is actually granted.
  can: (permissionKey: string, actionKey: string) => boolean
  canAccessPage: (pageId: string) => boolean
  syncUrl?: string | null
}

type NavigationItemWithIcon = NavigationItem & {
  icon: LucideIcon
}

type UserProfileModalProps = {
  onClose: () => void
}

type SidebarProps = {
  notificationSlot?: ReactNode
  // Desktop's notification bell -- desktop no longer has its own top bar
  // (folded into this component, see the <aside> header row below), so
  // App.tsx passes its desktop-flavored notification slot down here
  // separately from the mobile one above.
  desktopNotificationSlot?: ReactNode
  showQuickPreferences?: boolean
  // Controls the mobile top bar's hide-on-scroll-down / show-on-scroll-up
  // behavior (see useMobileHeaderAutoHide in App.tsx). Defaults to visible
  // so any caller that doesn't pass this (e.g. a future test render) still
  // gets a bar that's actually on screen.
  mobileHeaderVisible?: boolean
  appUpdateVisible?: boolean
}

const useApp = useAppHook as () => SidebarAppContext
const useSync = useSyncHook as () => { syncConnected?: boolean }
const noInstallRouteOutsideBrowser = () => null
const UserProfileModal = lazyRetry(async () => ({
  default: (await import('../users/UserProfileModal')).default as ComponentType<UserProfileModalProps>,
}), 'sidebar-user-profile-modal')

const ICONS_BY_ID: Record<string, LucideIcon> = {
  dashboard: LayoutDashboard,
  notes: StickyNote,
  catalog: ShoppingBag,
  loyalty_points: Gift,
  pos: ShoppingCart,
  products: Package,
  inventory: PackageSearch,
  branches: Store,
  sales: BadgeDollarSign,
  contacts: BookUser,
  users: UserCog,
  review: ClipboardCheck,
  audit_log: ScrollText,
  receipt_settings: Receipt,
  backup: DatabaseBackup,
  files: FolderOpen,
  settings: Settings,
  server: Server,
}

function getFallbackLabel(itemId: string, language: string): string {
  void language
  if (itemId === 'server') return 'Sync Server'
  if (itemId === 'catalog') return 'Website Editor'
  if (itemId === 'loyalty_points') return 'Loyalty Points'
  return ''
}

function getNavLabel(item: NavigationItem, t: TranslateFn, language: string): string {
  if (item.id === 'server') {
    const label = t('sync_server_title')
    return label && label !== 'sync_server_title' ? label : getFallbackLabel(item.id, language)
  }
  if (item.id === 'catalog') {
    const label = t('customer_portal')
    return label && label !== 'customer_portal' ? label : getFallbackLabel(item.id, language)
  }
  if (item.id === 'loyalty_points') {
    const label = t('loyalty_points')
    return label && label !== 'loyalty_points' ? label : getFallbackLabel(item.id, language)
  }
  return t(item.key)
}

function isDarkColor(hex: string | null | undefined): boolean {
  if (!hex) return false
  const clean = hex.replace('#', '')
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return false
  const r = parseInt(clean.slice(0, 2), 16) / 255
  const g = parseInt(clean.slice(2, 4), 16) / 255
  const b = parseInt(clean.slice(4, 6), 16) / 255
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) < 0.35
}

function withAlpha(hex: string | null | undefined, alpha: string): string {
  if (!hex || !/^#?[0-9a-fA-F]{6}$/.test(hex)) return ''
  const clean = hex.startsWith('#') ? hex.slice(1) : hex
  return `#${clean}${alpha}`
}

function mergeStyles(...styles: Array<CSSProperties | undefined>): CSSProperties {
  return Object.assign({}, ...styles.filter(Boolean))
}

function announcePageIntent(pageId: string, source: IntentSource = 'pointer'): void {
  if (typeof window === 'undefined' || !pageId) return
  window.dispatchEvent(new CustomEvent(APP_PAGE_INTENT_EVENT, {
    detail: { pageId, source },
  }))
}

function getIconForItem(itemId: string): LucideIcon {
  return ICONS_BY_ID[itemId] || LayoutDashboard
}

function isNavigationItemWithIcon(item: NavigationItemWithIcon | undefined): item is NavigationItemWithIcon {
  return !!item
}

export default function Sidebar({ notificationSlot = null, desktopNotificationSlot = null, showQuickPreferences = false, mobileHeaderVisible = true, appUpdateVisible = false }: SidebarProps = {}) {
  const {
    page,
    navigateTo,
    user,
    logout,
    t,
    language: uiLanguage,
    settings,
    hasPermission,
    getPermissionTier,
    can,
    canAccessPage,
    syncUrl,
  } = useApp()
  const { syncConnected } = useSync()

  const [moreOpen, setMoreOpen] = useState(false)
  const [expandedGroup, setExpandedGroup] = useState<string | null>(null)
  const mode = useMobileSectionNavMode(settings?.ui_mobile_section_nav)
  const compact = useIsCompactViewport()
  const inline = compact && mode === 'pages'
  const [location, setLocation] = useState(() => ({ pathname: window.location.pathname, hash: window.location.hash }))
  useEffect(() => {
    const committed = () => {
      setLocation({ pathname: window.location.pathname, hash: window.location.hash })
      setMoreOpen(false)
      setAccountOpen(false)
    }
    window.addEventListener(APP_NAVIGATION_EVENT, committed)
    return () => window.removeEventListener(APP_NAVIGATION_EVENT, committed)
  }, [])
  useEffect(() => { setMoreOpen(false); setExpandedGroup(null) }, [inline])
  const destinations = (id: string) => canAccessPage(id) ? getHubDestinations(id, { getPermissionTier, hasPermission, can, canAccessPage, settings }) : []
  const currentSections = destinations(page)
  // Chrome follows the COMMITTED route, and shows page level when the route
  // names no section. It must not fall back to `bos:hub:<page>:active` (the
  // last section visited): only Sales and Contacts seed their bodies from
  // that key, so on Products/Promotions/Review/Branches the guess titled the
  // bar with the sub page just left while the body rendered the page's own
  // default. See resolveChromeSection in shared/hubNavigation.ts.
  const currentSectionId = resolveChromeSection(page, location.pathname, location.hash, currentSections.map((section) => section.id))
  const currentSection = currentSections.find((section) => section.id === currentSectionId)
  const sectionLabel = (section: { key: string; label: string }) => {
    const label = t(section.key)
    return label && label !== section.key ? label : section.label
  }
  const openMobileGroup = (id: string) => {
    const action = mobileGroupAction(expandedGroup, id, destinations(id), inline)
    setExpandedGroup(action.expanded)
    if (action.navigate) navigateTo(id)
    else { setAccountOpen(false); setMoreOpen(true) }
  }
  // The top bar's Back control. A toggle, not an opener: the pages layer now
  // covers the page it was opened from (that is what removes the band the
  // old bottom sheet left under the bar), so the scrim that used to serve as
  // "tap outside to dismiss" is gone with it. One control, both directions.
  const openSectionMenu = () => {
    const next = navLayerToggle({ open: moreOpen, expanded: expandedGroup }, page, currentSections.length > 0)
    setExpandedGroup(next.expanded)
    setMoreOpen(next.open)
  }
  const [profileOpen, setProfileOpen] = useState(false)
  // The footer account row is a full-width toggle that expands into an account
  // panel -- Profile / Settings / Receipt Settings / Update / Exit -- so
  // Settings stops being a separate sidebar nav row and lives under the
  // account instead (user request). The same panel opens as a dropdown from
  // the mobile header avatar. Receipt Settings is listed here too (Sep 16
  // 2026: "Receipt settings should be in page menu as well") AND now also
  // renders as its own normal page-menu entry via visibleItems below --
  // deliberately two entry points, not ACCOUNT_NAV_IDS-only like Settings.
  const [accountOpen, setAccountOpen] = useState(false)
  const runAppUpdate = () => {
    void restartIntoLatestApp({
      unsavedWorkMessage: t('save_or_discard_before_update') || 'Save or discard work first',
    })
  }
  const installRoute = useSyncExternalStore(subscribeInstallOffer, installMenuRoute, noInstallRouteOutsideBrowser)
  const [iosInstallStepsOpen, setIosInstallStepsOpen] = useState(false)
  const installApp = () => {
    if (installRoute === 'ios-share') setIosInstallStepsOpen(true)
    else void promptAppInstall()
  }

  // N2: which pages currently hold registered unsaved work -- drives the
  // amber dot on their nav items. Registry changes (open/close of a dirty
  // surface) re-render via the external store; isDirty() itself is cheap.
  const registeredWork = useSyncExternalStore(subscribeDirtyWork, getRegisteredWork, getRegisteredWork)
  const dirtyPageIds = useMemo(() => {
    const ids = new Set<string>()
    for (const entry of registeredWork) {
      try { if (entry.isDirty()) ids.add(entry.pageId) } catch { /* treat as clean */ }
    }
    return ids
  }, [registeredWork])

  // Real bug found and fixed this session: this used to filter on a plain
  // strict `hasPermission(item.permission)`, which can never return true
  // for a 'review' tier value (hasPermission is deliberately strict-
  // boolean, see cloudflare/src/lib/permissions.ts's own comment on why).
  // That meant every Review-Required-tier user for a REVIEW_TIER_KEYS
  // section (Products/Inventory/Branches/Returns/Fees/Contacts) had their
  // sidebar link hidden entirely, even though AppContext.tsx's own
  // canAccessPage() already correctly lets them open the page (only
  // specific actions inside it get queued for review, not the whole
  // page) -- link hidden, page reachable, the exact "sidebar and guard
  // disagree" bug class navigationConfig.test.ts already exists to catch
  // for the null-vs-string-permission case, just not this tier case. Also
  // fixes the same-shape gap for a user holding only one of Settings'
  // narrower business_identity/sales_policy/drive_credentials grants
  // (this session's Settings per-field permission work) and for
  // products_image_only users -- canAccessPage() already special-cases
  // both. Switched to canAccessPage(item.id), which every page id already
  // has a real entry for (navigationConfig.test.ts's own cross-check
  // enforces that), so this is a strict improvement, not a behavior
  // change for anyone who already saw their correct link.
  const visibleItems = useMemo<NavigationItemWithIcon[]>(() => {
    const orderedIds = parseNavSetting(settings?.ui_nav_order, [])
    const allowedItems = NAV_CONFIG_ITEMS
      .filter((item) => canAccessPage(item.id) && !ACCOUNT_NAV_IDS.has(item.id))
      .map((item) => ({ ...item, icon: getIconForItem(item.id) }))
    return orderNavItems(allowedItems, orderedIds)
  }, [canAccessPage, settings?.ui_nav_order])

  const mobilePinnedIds = useMemo<string[]>(() => {
    const saved = parseNavSetting(settings?.ui_mobile_pinned, DEFAULT_MOBILE_PINNED)
    return saved.slice(0, 4)
  }, [settings?.ui_mobile_pinned])

  const pinnedItems = useMemo<NavigationItemWithIcon[]>(() => {
    const byId = new Map(visibleItems.map((item) => [item.id, item]))
    return mobilePinnedIds.map((id) => byId.get(id)).filter(isNavigationItemWithIcon)
  }, [visibleItems, mobilePinnedIds])

  const drawerItems = visibleItems.filter((item) => !mobilePinnedIds.includes(item.id))
  const inlineItems = [
    ...visibleItems,
    ...NAV_CONFIG_ITEMS.filter((item) => item.id === 'settings' && canAccessPage(item.id)).map((item) => ({ ...item, icon: getIconForItem(item.id) })),
  ]

  const language = settings?.language || 'en'
  // What the bar names is what is ON SCREEN. With the pages layer open the
  // screen is the page (its tile unfolded over the sub page), so the bar says
  // the page; closed, it says the section the route names. Back is a pure
  // toggle and must stay one -- navigating away would discard the sub page's
  // state -- so this is the half of "it still shows the page i back from"
  // that the section-state fix could not reach: the route legitimately still
  // names the sub page, and the title was reading it unconditionally.
  const mobileTitle = (moreOpen && inline) || !currentSection
    ? getNavLabel(NAV_CONFIG_ITEMS.find((item) => item.id === page) || { id: page, key: page, permission: null }, t, language)
    : sectionLabel(currentSection)
  const brandLogo = settings?.customer_portal_logo_image || ''
  const brandName = settings?.business_name || 'FlexOS'
  const sidebarBg = settings?.ui_sidebar_color || ''
  const sidebarTextColor = settings?.ui_sidebar_text_color || ''
  const isDark = sidebarBg ? isDarkColor(sidebarBg) : null
  const textClass = isDark === true ? 'text-white' : isDark === false ? 'text-gray-800' : ''
  const subTextClass = isDark === true ? 'text-white/60' : isDark === false ? 'text-gray-500' : ''
  const borderClass = isDark === true
    ? 'border-white/10'
    : isDark === false
      ? 'border-gray-200'
      : 'border-gray-200 dark:border-slate-800'
  const activeClass = sidebarBg
    ? (isDark ? 'bg-white/15 text-white font-semibold' : 'bg-black/10 text-gray-900 font-semibold')
    : 'active'
  const hoverClass = sidebarBg ? (isDark ? 'hover:bg-white/10' : 'hover:bg-black/5') : ''

  const textStyle: CSSProperties | undefined = sidebarTextColor ? { color: sidebarTextColor } : undefined
  const subduedTextStyle: CSSProperties | undefined = sidebarTextColor ? { color: sidebarTextColor, opacity: 0.72 } : undefined
  const activeStyle: CSSProperties | undefined = sidebarTextColor
    ? {
        color: sidebarTextColor,
        backgroundColor: withAlpha(sidebarTextColor, isDark ? '24' : '18') || undefined,
      }
    : undefined
  const mobileInactiveStyle: CSSProperties | undefined = sidebarTextColor ? { color: sidebarTextColor, opacity: 0.74 } : undefined
  const mobileActiveStyle = mergeStyles(
    sidebarTextColor ? { color: sidebarTextColor } : undefined,
    sidebarTextColor ? { backgroundColor: withAlpha(sidebarTextColor, isDark ? '24' : '18') || undefined } : undefined,
  )

  // Where the fixed top chrome ends, from the top of the viewport. The pages
  // layer below anchors to exactly this, in all four (update bar x auto-hidden
  // header) states, so there is never a band between the bar and the layer --
  // and never a strip of the page underneath showing through one.
  const navLayerTop = mobileChromeViewportOffset({ headerVisible: mobileHeaderVisible, appUpdateVisible })

  // Account panel actions -- rendered inside the desktop footer expander and
  // the mobile header dropdown. Settings / Receipt Settings are both gated by
  // canAccessPage(), same as any normal nav row; Receipt Settings ALSO renders
  // as its own page-menu tile/row (visibleItems below no longer excludes it --
  // see navigationConfig.ts's ACCOUNT_NAV_IDS), so it has two entry points on
  // purpose. Profile / Update / Exit are always available to a logged-in
  // user. Update is blue, Exit red, matching the old ☰ menu.
  type AccountAction = { id: string; label: string; icon: LucideIcon; onClick: () => void; tone?: 'blue' | 'red' }
  const accountActions: AccountAction[] = [
    ...(canAccessPage('settings') ? [{ id: 'settings', label: t('settings') || 'Settings', icon: Settings, onClick: () => inline ? openMobileGroup('settings') : navigateTo('settings') } as AccountAction] : []),
    ...(canAccessPage('receipt_settings') ? [{ id: 'receipt_settings', label: t('receipt_settings') || 'Receipt Settings', icon: Receipt, onClick: () => navigateTo('receipt_settings') } as AccountAction] : []),
    ...(installRoute && isAdminHostname() ? [{ id: 'install', label: t('install_app') || 'Install app', icon: Download, onClick: installApp } as AccountAction] : []),
    { id: 'update', label: t('refresh_app') || 'Update', icon: RefreshCw, onClick: runAppUpdate, tone: 'blue' },
    { id: 'logout', label: t('logout') || 'Exit', icon: LogOut, onClick: logout, tone: 'red' },
  ]
  const renderAccountProfile = () => (
    <button type="button" data-bos-profile-action="true" aria-label={t('profile') || 'Profile'} onClick={() => { setAccountOpen(false); setProfileOpen(true) }} className="mb-1 flex min-h-11 w-full items-center gap-2.5 rounded-lg border-b border-gray-100 px-2.5 py-2 text-left hover:bg-gray-100 focus-visible:ring-2 focus-visible:ring-blue-500 dark:border-gray-700 dark:hover:bg-gray-700">
      <div className="bos-nav-avatar-face flex h-8 w-8 flex-shrink-0 items-center justify-center overflow-hidden rounded-full">
        <AccountAvatarImage src={user?.avatar_path} version={user?.updated_at} alt={user?.name || 'User'} className="h-8 w-8 object-cover" fallback={<span className="text-sm font-bold">{user?.name?.[0]?.toUpperCase()}</span>} />
      </div>
      <div className="min-w-0">
        <div className="detail-scroll-text text-sm font-medium text-gray-900 dark:text-white">{user?.name}</div>
        <div className="detail-scroll-text text-xs text-gray-400">{user?.role_name || t('no_role') || 'No role'}</div>
      </div>
    </button>
  )
  const accountActionToneClass = (tone?: 'blue' | 'red') => (
    tone === 'blue'
      ? 'text-blue-600 hover:bg-blue-50 dark:text-blue-400 dark:hover:bg-blue-900/20'
      : tone === 'red'
        ? 'text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-900/20'
        : 'text-gray-700 hover:bg-gray-100 dark:text-gray-200 dark:hover:bg-gray-700'
  )
  const renderAccountAction = (item: AccountAction) => {
    const Icon = item.icon
    return (
      <button
        key={item.id}
        type="button"
        onClick={() => { setAccountOpen(false); item.onClick() }}
        className={`flex min-h-11 w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-[13px] font-medium transition-colors md:min-h-0 ${accountActionToneClass(item.tone)}`}
      >
        <Icon className="h-4 w-4 shrink-0" />
        <span className="truncate">{item.label}</span>
      </button>
    )
  }

  return (
    <>
      {/* h-full (not a `calc(100vh-3.5rem)` vh recomputation) deliberately --
          this <aside> is the immediate flex child of App.tsx's
          `flex min-h-0 flex-1 overflow-hidden` row, whose own real height is
          already exactly (app-root's h-screen/dvh height minus the h-14
          topbar) via flex layout, not vh math. Redeclaring that same
          quantity here via a raw, non-dvh-aware `100vh` calc could drift
          from the row's real (dvh-based) height whenever the browser's
          dynamic toolbar/keyboard changes the visible viewport mid-session
          (100vh tracks the largest possible viewport, not the current one,
          so it doesn't move in lockstep with the row's actual dvh-driven
          height) -- on this page in particular, which scrolls further than
          most, that gap showed up as a solid dark strip of empty space
          below the sidebar's own last item once the two heights diverged.
          h-full inherits the parent's real, already-correct height instead
          of re-deriving a competing one, so there's nothing left to drift.
          An iPhone held sideways gets this menu too: the room for its island (0 elsewhere) is inside the menu, in the menu's own colour. */}
      <aside className={`sticky top-0 hidden h-full w-[calc(220px+env(safe-area-inset-left))] pl-[env(safe-area-inset-left)] flex-shrink-0 flex-col border-r min-h-0 md:flex ${!sidebarBg ? 'border-gray-200 bg-white dark:border-slate-800 dark:bg-slate-900' : 'border-transparent'}`}>
        {/* Desktop no longer gets its own top bar (App.tsx used to render a
            separate h-14 row above the whole layout with the logo, brand
            name, notification bell, and theme/language toggles) -- per the
            "for large screen remove topbar for pages, just merge into
            sidebar" request, all of that except the brand name (explicitly
            asked to drop) now lives here as the aside's own header row. */}
        <div className={`flex flex-shrink-0 items-center gap-2 border-b p-3 ${borderClass}`}>
          <div className={`flex h-8 w-8 flex-shrink-0 items-center justify-center overflow-hidden rounded-full ${brandLogo ? 'ring-1 ring-slate-200/80 dark:ring-slate-700/70' : 'border border-slate-200/80'}`} style={!brandLogo ? { background: 'var(--ui-accent)' } : undefined}>
            {brandLogo ? (
              <img src={brandLogo} alt={brandName} loading="eager" decoding="async" fetchPriority="high" className="h-full w-full object-cover" />
            ) : (
              <span className="grid h-full w-full place-items-center text-xs font-semibold text-white">
                {brandName.slice(0, 2).toUpperCase()}
              </span>
            )}
          </div>
          <div className="ml-auto flex items-center gap-1.5">
            <MinimizedWorkTray />
            {desktopNotificationSlot}
            {showQuickPreferences ? (
              <Suspense fallback={<QuickPreferenceTogglesFallback />}>
                <QuickPreferenceToggles />
              </Suspense>
            ) : null}
          </div>
        </div>
        <nav className="flex-1 overflow-y-auto p-3 pt-4">
          <div className="space-y-0.5">
            {visibleItems.map((item) => {
              const Icon = item.icon
              const isActiveItem = page === item.id
              const label = getNavLabel(item, t, language)
              return (
                <button
                  key={item.id}
                  aria-label={label}
                  data-bos-nav-id={item.id}
                  onFocus={() => announcePageIntent(item.id, 'focus')}
                  onClick={() => navigateTo(item.id)}
                  onPointerEnter={() => announcePageIntent(item.id, 'pointer')}
                  className={`${sidebarBg ? `flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] transition-colors ${hoverClass} ${textClass} ${isActiveItem ? activeClass : ''}` : `sidebar-item flex w-full items-center gap-2 text-left ${isActiveItem ? 'active' : ''}`} ${item.id === 'server' ? 'mt-2' : ''}`}
                  style={isActiveItem ? activeStyle : textStyle}
                >
                  <span className="flex min-w-[20px] justify-center">
                    <Icon className="h-4 w-4" />
                  </span>
                  <span className="truncate">{label}</span>
                  {/* N2: dirty-work dot -- this page holds unsaved work */}
                  {dirtyPageIds.has(item.id) ? (
                    <span className="ml-auto h-2 w-2 flex-shrink-0 rounded-full bg-amber-400" title={t('unsaved_work_title') || 'Unsaved work on this page'} />
                  ) : null}
                  {item.id === 'server' && syncUrl ? (
                    <span className={`${dirtyPageIds.has(item.id) ? '' : 'ml-auto '}h-2 w-2 flex-shrink-0 rounded-full ${syncConnected ? 'bg-green-400' : 'bg-yellow-400'}`} />
                  ) : null}
                </button>
              )
            })}
          </div>
        </nav>

        <div className={`border-t p-3 ${borderClass}`}>
          {/* The account expander -- Profile / Settings / Receipt Settings /
              Update / Exit -- opens upward above the account row. Rendered in
              a neutral panel so its item tones read regardless of a custom
              sidebar colour. Settings & Receipt Settings used to be their own
              nav rows; they live here now. */}
          {accountOpen ? (
            <div className="mb-2 space-y-0.5 rounded-xl border border-gray-200 bg-white p-1 shadow-sm dark:border-gray-700 dark:bg-gray-800">
              {renderAccountProfile()}
              {accountActions.map(renderAccountAction)}
            </div>
          ) : null}
          {/* Full-width account row -- the whole row is the toggle: click to
              expand/collapse the panel above. */}
          <button
            type="button"
            onClick={() => setAccountOpen((open) => !open)}
            aria-expanded={accountOpen}
            aria-label={t('account') || 'Account'}
            className={`flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left transition-colors ${hoverClass || 'hover:bg-gray-100 dark:hover:bg-slate-800'}`}
            style={textStyle}
          >
            <div className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full" style={{ background: 'var(--ui-accent)22' }}>
              <AccountAvatarImage
                src={user?.avatar_path}
                version={user?.updated_at}
                alt={user?.name || 'User'}
                className="h-8 w-8 rounded-full object-cover"
                fallback={(
                  <span className="bos-nav-avatar-letter text-sm font-bold" style={{ color: 'var(--ui-accent)' }}>
                    {user?.name?.[0]?.toUpperCase()}
                  </span>
                )}
              />
            </div>
            <div className="min-w-0 flex-1">
              <div className={`detail-scroll-text text-sm font-medium ${textClass || 'text-gray-900 dark:text-white'}`} style={textStyle}>
                {user?.name}
              </div>
              <div className={`detail-scroll-text text-xs ${subTextClass || 'text-gray-400'}`} style={subduedTextStyle}>
                {user?.role_name || t('no_role') || 'No role'}
              </div>
            </div>
            <ChevronUp className={`h-4 w-4 flex-shrink-0 transition-transform ${accountOpen ? 'rotate-180' : ''} ${subTextClass || 'text-gray-400'}`} style={subduedTextStyle} />
          </button>
        </div>
      </aside>

      {/* iPhone notch / Dynamic Island: a bare h-16 fixed header sits flush
          against the physical top edge, so its buttons render partially
          under the status bar/notch on any device with a safe-area inset.
          pt-[env(...)] pushes the flex row down inside a taller box whose
          background still extends fully behind the notch; App.tsx's <main>
          padding-top is matched to this same total height.

          z-50, ABOVE #mobile-nav-layer's z-40: the layer is a later DOM
          sibling of this header (not a child), so at equal z-index it paints
          over the header and the avatar/account button inside it becomes
          untappable while the page menu is open. The header must always
          win that stack -- the avatar stays reachable to close the menu.
          The bottom nav bar and its scrim keep their own z-40/z-30 order;
          only the header-vs-layer relationship changes here. */}
      <header
        data-bos-mobile-header={inline ? 'inline' : 'sections'}
        className={`bos-nav-chrome bos-nav-topbar fixed left-0 right-0 z-50 flex items-center justify-between transition-[transform,top] duration-300 ease-in-out md:hidden ${inline ? 'pl-[calc(0.25rem+env(safe-area-inset-left))] pr-[calc(0.25rem+env(safe-area-inset-right))]' : 'pl-[calc(1rem+env(safe-area-inset-left))] pr-[calc(1rem+env(safe-area-inset-right))]'} ${appUpdateVisible ? 'top-[calc(2.5rem+env(safe-area-inset-top))] h-16 pt-0' : 'top-0 h-[calc(4rem+env(safe-area-inset-top))] pt-[env(safe-area-inset-top)]'} ${mobileHeaderVisible ? 'translate-y-0' : '-translate-y-full'}`}
      >
        {inline ? (
          <div className="flex min-w-0 flex-1 items-center gap-1">
            <button
              type="button"
              onClick={openSectionMenu}
              aria-expanded={moreOpen}
              aria-controls="mobile-nav-layer"
              aria-label={moreOpen ? (t('close') || 'Close') : (t('back') || 'Back')}
              title={moreOpen ? (t('close') || 'Close') : (t('back') || 'Back')}
              className="bos-nav-back flex h-11 w-11 shrink-0 items-center justify-center rounded-lg transition-colors"
            >
              <ChevronLeft className={`h-5 w-5 transition-transform ${moreOpen ? 'rotate-90' : ''}`} />
            </button>
            {/* With the pages layer open it already lists every page and the sections, so the title is
                plain text then; otherwise a page with sections makes the title a tap-to-expand list of them. */}
            <SectionTitleMenu
              page={page}
              title={mobileTitle}
              sections={moreOpen ? [] : currentSections.map((section) => ({ id: section.id, label: sectionLabel(section) }))}
              currentId={currentSectionId}
              menuLabel={t('sections') || 'Sections'}
              onSelect={(id) => navigateTo(page, hubAnchor(page, id))}
            />
            {!moreOpen && currentSectionId === 'duplicates' && (page === 'products' || page === 'contacts') ? <span data-section-title-action-host={`${page}:duplicates`} data-section-title-action-location="mobile" className="flex shrink-0 items-center" /> : null}
          </div>
        ) : (
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-10 w-10 flex-shrink-0 items-center justify-center overflow-hidden rounded-full border border-slate-200/80 bg-slate-100 dark:border-slate-700 dark:bg-slate-800/80">
            {brandLogo ? (
              <img src={brandLogo} alt={brandName} className="h-full w-full object-cover" loading="eager" decoding="async" fetchPriority="high" />
            ) : (
              <span className="grid h-full w-full place-items-center text-base font-semibold text-white" style={{ background: 'var(--ui-accent)' }}>
                {brandName.slice(0, 2).toUpperCase()}
              </span>
            )}
          </div>
        </div>
        )}
        <div className="flex shrink-0 items-center gap-1 [&_button]:min-h-11 [&_button]:min-w-11">
          <div id="section-export-action-host" className="flex shrink-0 items-center empty:hidden" />
          {notificationSlot}
          {showQuickPreferences ? (
            <Suspense fallback={<QuickPreferenceTogglesFallback />}>
              <QuickPreferenceToggles />
            </Suspense>
          ) : null}
          <div className="relative z-50 flex-shrink-0">
            <button type="button" onClick={() => setAccountOpen((open) => !open)} aria-expanded={accountOpen} aria-label={t('account') || 'Account'} className="bos-nav-avatar flex h-11 w-11 items-center justify-center rounded-full p-0.5">
              <div className="bos-nav-avatar-face flex h-10 w-10 items-center justify-center overflow-hidden rounded-full">
                <AccountAvatarImage
                  src={user?.avatar_path}
                  version={user?.updated_at}
                  alt={user?.name || 'User'}
                  className="h-10 w-10 object-cover"
                  fallback={(
                    <span className="text-base font-bold">
                      {user?.name?.[0]?.toUpperCase()}
                    </span>
                  )}
                />
              </div>
            </button>
            {accountOpen ? (
              <>
                {/* The bar has a transform, so this layer covers the bar only; the page below needs one of its own, just under the bar. */}
                <div className="fixed inset-0 z-40" onClick={() => setAccountOpen(false)} />
                {createPortal(<div className="fixed inset-0 z-[45] md:hidden" onClick={() => setAccountOpen(false)} />, document.body)}
                <div className="absolute right-0 top-full z-50 mt-2 w-56 overflow-hidden rounded-xl border border-gray-200 bg-white p-1 shadow-xl dark:border-gray-700 dark:bg-gray-800">
                  {renderAccountProfile()}
                  {accountActions.map(renderAccountAction)}
                </div>
              </>
            ) : null}
          </div>
        </div>
      </header>

      {!inline ? (
      <nav className="safe-area-inset-bottom fixed bottom-0 left-0 right-0 z-40 flex h-14 items-stretch border-t border-gray-200 bg-white dark:border-slate-800 dark:bg-slate-900 md:hidden">
        {pinnedItems.map((item) => {
          const Icon = item.icon
          const isActiveItem = page === item.id
          const label = getNavLabel(item, t, language)
          return (
            <button
              key={item.id}
              aria-label={label}
              data-bos-nav-id={item.id}
              onFocus={() => announcePageIntent(item.id, 'focus')}
              onClick={() => openMobileGroup(item.id)}
              onPointerEnter={() => announcePageIntent(item.id, 'pointer')}
              onTouchStart={() => announcePageIntent(item.id, 'touch')}
              className={`flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 transition-colors ${!sidebarTextColor ? (isActiveItem ? 'text-blue-600 dark:text-blue-400' : 'text-gray-500 dark:text-gray-400') : ''}`}
              style={isActiveItem ? mobileActiveStyle : mobileInactiveStyle}
            >
              <Icon className="h-4 w-4 shrink-0" />
              <span className="block max-w-[68px] truncate whitespace-nowrap text-center text-[9.5px] font-medium leading-3">
                {label}
              </span>
            </button>
          )
        })}
        <button
          aria-label={t('more') || 'More'}
          data-bos-nav-id="more"
          onClick={() => { setExpandedGroup(null); setMoreOpen((open) => !open) }}
          className={`flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 transition-colors ${!sidebarTextColor ? (moreOpen ? 'text-blue-600 dark:text-blue-400' : 'text-gray-500 dark:text-gray-400') : ''}`}
          style={moreOpen ? mobileActiveStyle : mobileInactiveStyle}
        >
          <MoreHorizontal className="h-4 w-4 shrink-0" />
          <span className="block max-w-[68px] truncate whitespace-nowrap text-center text-[9.5px] font-medium leading-3">{t('more') || 'More'}</span>
        </button>
      </nav>
      ) : null}

      {moreOpen ? (
        <>
          {/* The pages layer is opaque and reaches the bottom bar, so nothing
              behind it is visible or tappable: a scrim would only be a second
              dismissal affordance for the Back toggle that already opened it.
              The legacy bottom sheet still floats over its page and keeps
              its own. */}
          {inline ? null : <div className="fixed inset-0 z-30 bg-black/40 md:hidden" onClick={() => setMoreOpen(false)} />}
          {/* Pages mode: `top` is the bottom edge of the fixed chrome
              (mobileChromeViewportOffset), so the layer is FLUSH with the top
              bar -- one merged surface, no band, and no strip of the page it
              was opened from showing above it. It used to be bottom-anchored
              with `max-h-[70vh]`, which put its top edge wherever its content
              happened to end.
              Sections mode: bottom-[...] matches the bottom nav's actual
              height (3.55rem + safe-area-inset-bottom, see
              .safe-area-inset-bottom in main.css) instead of a flat
              bottom-16, so this drawer doesn't slide in underneath -- and get
              hidden behind -- the taller nav bar that
              env(safe-area-inset-bottom) produces on notched iPhones. It also
              gets an explicit maxHeight capped at the header's own bottom
              edge (the same navLayerTop measurement pages mode uses for
              `top`): the sheet used to grow with its content up to a flat
              70vh with no bound at its TOP, so on a short viewport it could
              still reach up and under the header. min() keeps whichever cap
              is tighter. */}
          <div
            id="mobile-nav-layer"
            data-bos-nav-layer={inline ? 'pages' : 'sheet'}
            style={inline ? { top: navLayerTop } : { maxHeight: `min(calc(70 * var(--app-vh)), calc(100dvh - ${navLayerTop}))` }}
            className={`fixed left-0 right-0 z-40 overflow-y-auto md:hidden ${inline ? 'bos-nav-chrome bos-nav-layer' : 'rounded-t-2xl border-t border-gray-200 bg-white shadow-2xl dark:border-gray-700 dark:bg-gray-900'} ${inline ? 'bottom-0 pb-[env(safe-area-inset-bottom)]' : 'bottom-[calc(3.55rem+env(safe-area-inset-bottom))]'}`}
          >
            {inline ? null : (
            <div className="sticky top-0 bg-white px-3 pb-1 pt-3 dark:bg-gray-900">
              <div className="mx-auto mb-2 h-1 w-10 rounded-full bg-gray-300 dark:bg-gray-600" />
            </div>
            )}
            {inline ? (
              /* Home tiles: a 2-column grid whose tapped tile unfolds its own
                 sections as a full-width 2-column sub-grid under that tile's
                 ROW (reference images #1/#2, layout only). The order and the
                 sub-grid's insertion point are buildMobileHomeLayout's --
                 see utils/mobileHomeTiles.ts for why placing it "after the
                 tile" is the wrong-looking-right implementation. */
              <div className="grid grid-cols-2 gap-2 px-3 pb-4 pt-3">
                {buildMobileHomeLayout(inlineItems, expandedGroup, destinations).map((entry) => {
                  if (entry.kind === 'sections') return (
                    <div key={entry.key} id={mobileHomeSectionsPanelId(entry.ownerId)} className="bos-nav-sections col-span-2 grid min-w-0 grid-cols-2 gap-1 rounded-xl p-2">
                      {entry.sections.map((section) => {
                        // Active = the section the committed route names, not
                        // the last one tapped. It reads as open (gold ground,
                        // gold ink, semibold, leading rule), which nothing in
                        // this list used to do at all.
                        const isOpenSection = page === entry.ownerId && currentSectionId === section.id
                        const SectionIcon = getMobileSectionIcon(entry.ownerId, section.id)
                        return (
                        <button key={section.id} type="button" data-bos-section={`${entry.ownerId}:${section.id}`}
                          aria-current={isOpenSection ? 'page' : undefined}
                          onClick={() => navigateTo(entry.ownerId, hubAnchor(entry.ownerId, section.id))}
                          className={`bos-nav-section flex min-h-16 min-w-0 flex-col items-center justify-center gap-1.5 break-words rounded-lg px-2 py-2.5 text-center text-[13px] leading-snug transition-colors ${isOpenSection ? 'is-active' : ''}`}>
                          {SectionIcon ? <SectionIcon className="h-5 w-5 shrink-0" aria-hidden="true" /> : null}
                          <span className="min-w-0 max-w-full break-words text-center leading-tight">{sectionLabel(section)}</span>
                        </button>
                        )
                      })}
                    </div>
                  )
                  const { item, expanded, hasSections } = entry
                  const Icon = item.icon
                  return (
                    <button key={entry.key} type="button" data-bos-nav-id={item.id} aria-expanded={hasSections ? expanded : undefined}
                      aria-controls={hasSections ? mobileHomeSectionsPanelId(item.id) : undefined}
                      onClick={() => openMobileGroup(item.id)}
                      className={`bos-nav-tile relative flex min-h-16 min-w-0 flex-col items-center justify-center gap-1.5 rounded-xl px-2 py-3 text-[13px] font-medium transition-colors ${expanded ? 'is-open' : ''}`}>
                      <Icon className="h-5 w-5 shrink-0" />
                      <span className="min-w-0 break-words text-center leading-tight">{getNavLabel(item, t, language)}</span>
                      {dirtyPageIds.has(item.id) ? <span className="absolute right-2 top-2 h-2 w-2 rounded-full bg-amber-400" /> : null}
                      {hasSections ? <ChevronUp className={`absolute bottom-1.5 right-1.5 h-3.5 w-3.5 opacity-70 ${expanded ? '' : 'rotate-180'}`} /> : null}
                    </button>
                  )
                })}
              </div>
            ) : (
            <div className="grid grid-cols-4 gap-2 px-3 pb-4">
              {drawerItems.map((item) => {
                const Icon = item.icon
                const isActiveItem = page === item.id
                const label = getNavLabel(item, t, language)
                return (
                  <button
                    key={item.id}
                    aria-label={label}
                    data-bos-nav-id={item.id}
                    onFocus={() => announcePageIntent(item.id, 'focus')}
                    onClick={() => openMobileGroup(item.id)}
                    onPointerEnter={() => announcePageIntent(item.id, 'pointer')}
                    onTouchStart={() => announcePageIntent(item.id, 'touch')}
                    className={`relative flex flex-col items-center gap-1.5 rounded-xl p-3 text-xs font-medium transition-colors ${!sidebarTextColor ? (isActiveItem ? 'bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-400' : 'bg-gray-50 text-gray-600 dark:bg-gray-800 dark:text-gray-400') : (isActiveItem ? 'bg-white/70 dark:bg-slate-800/70' : 'bg-gray-50 dark:bg-gray-800')}`}
                    style={isActiveItem ? mobileActiveStyle : mobileInactiveStyle}
                  >
                    <Icon className="h-4 w-4" />
                    <span className="text-center leading-tight">{label}</span>
                    {item.id === 'server' && syncUrl ? (
                      <span className={`absolute right-1.5 top-1.5 h-2 w-2 rounded-full ${syncConnected ? 'bg-green-400' : 'bg-yellow-400'}`} />
                    ) : null}
                  </button>
                )
              })}
            </div>
            )}
          </div>
        </>
      ) : null}

      {iosInstallStepsOpen ? (
        <IosInstallSteps translate={translateFromPack(t, uiLanguage)} onClose={() => setIosInstallStepsOpen(false)} />
      ) : null}

      {profileOpen ? (
        <Suspense fallback={null}>
          <UserProfileModal onClose={() => setProfileOpen(false)} />
        </Suspense>
      ) : null}
    </>
  )
}
