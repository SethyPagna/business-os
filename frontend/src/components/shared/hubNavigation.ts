import { useCallback, useEffect, useRef, useState } from 'react'
import { APP_NAVIGATION_EVENT, getAdminPageFromPath } from '../../app/pathRouting.ts'

type PortalMembersSetting = { customer_portal_telegram_signin_enabled?: unknown }
export type HubAccess = {
  getPermissionTier: (key: string) => string
  hasPermission: (key: string) => boolean
  canAccessPage?: (pageId: string) => boolean
  /** Per-ACTION grant -- AppContext's `can(section, action)`. Sections whose
   *  own page gates them on an action (Products' Stock-in Sessions and
   *  Duplicates) are withheld from a caller that cannot answer for actions:
   *  offering a section the page will then refuse to render is worse than
   *  not offering it. Pages with no action-gated section never read it. */
  can?: (permissionKey: string, actionKey: string) => boolean
  /** The shop's settings, for a section that a setting brings (Contacts > Members). */
  settings?: PortalMembersSetting | null
}
/** Members exist once an administrator has used the switch of "Continue with Telegram", on or off; the Worker answers by the same rule. */
export const hasPortalMembers = (settings: PortalMembersSetting | null | undefined): boolean => settings?.customer_portal_telegram_signin_enabled !== undefined
export type HubDestination = { id: string; key: string; label: string }

/** These are the existing host section ids, not additional page routes. */
export function getHubDestinations(page: string, access: HubAccess): HubDestination[] {
  const can = (key: string) => access.can ? access.can(key, 'view') : access.getPermissionTier(key) !== 'none'
  const act = (key: string, action: string) => access.can ? access.can(key, action) : false
  const inventoryChecks = access.canAccessPage ? access.canAccessPage('inventory') : can('inventory_checks')
  const rows: Array<[string, string, string, boolean]> = page === 'branches' ? [
    ['overview', 'overview', 'Overview', can('branches')],
    ['rfid', 'rfid', 'RFID', can('inventory')],
  ] : page === 'inventory' ? [
    ['products', 'inventory', 'Inventory', inventoryChecks],
    // Tasks lists the counts too (owner, 25 Dec 2026), so it has no separate "Sessions" entry.
    // Tasks: every account that can view the Inventory page sees the board (owner, 4 Dec 2026); the action buttons stay behind their own grants.
    ['tasks', 'inventory_check_tasks', 'Tasks', inventoryChecks],
  ] : page === 'sales' ? [
    ['sales', 'sales', 'Sales', can('sales')],
    ['returns', 'returns', 'Returns', can('returns')],
    ['fees', 'fees', 'Expenses', can('fees')],
    ['reports', 'reports', 'Reports', can('sales') || can('returns') || can('fees')],
  ] : page === 'contacts' ? [
    ['customers', 'customers', 'Customers', can('contacts')],
    ['suppliers', 'suppliers', 'Suppliers', can('contacts') && access.hasPermission('contacts_suppliers')],
    ['delivery', 'pos_delivery', 'Delivery', can('contacts')],
    ['members', 'members', 'Members', can('contacts') && hasPortalMembers(access.settings)],
    ['duplicates', 'possible_duplicates', 'Conflicts', can('contacts')],
  ] : page === 'promotions' ? [
    ['rules', 'promo_tab_rules', 'Rules', can('promotions')],
    // A product discount is a price change (owner, 6 Oct 2026): the editor needs Edit product and the price action.
    ['discounts', 'promo_tab_discounts', 'Discounts', can('products') && act('products', 'edit') && act('products', 'price')],
    ['loyalty', 'loyalty_points', 'Loyalty Points', can('customer_portal')],
  ] : page === 'settings' ? [
    ['settings', 'settings', 'Settings', ['settings', 'business_identity', 'sales_policy', 'drive_credentials'].some(can)],
    ['users', 'users', 'Users', access.hasPermission('all')],
    ['backup', 'backup', 'Backup', can('backup')],
  ] : page === 'products' ? [
    // The Products page's own four sections (Products.tsx's
    // activeProductSection). Products is reached through canAccessPage
    // before this is asked, so its two always-on sections need no extra
    // tier; the other two mirror the page's per-action gates exactly --
    // canAdjustInventoryStock = can('inventory', 'adjust') and
    // canMergeDuplicates = can('products', 'merge_duplicates').
    ['products', 'products', 'Products', can('products')],
    // Owner, 5 Oct 2026 (evening): an Employee sees only the main Products page, so both ledger sections also
    // need the products:history action (the Worker's stock-ledger / stock-in-sessions reads need the same).
    ['stock_changes', 'stock_change_ledger', 'Stock Changes', can('products') && act('products', 'history')],
    ['stock_in_sessions', 'stock_in_sessions', 'Stock-in Sessions', can('products') && act('products', 'history') && act('inventory', 'adjust')],
    ['duplicates', 'product_duplicates_section', 'Conflicts', can('products') && act('products', 'merge_duplicates')],
  ] : page === 'notes' ? [
    // Messages holds the requests a person asked, and those they may answer (30 Dec 2026).
    ['notes', 'notes', 'Notes', true],
    ['messages', 'notes_messages', 'Messages', true],
  ] : page === 'review' ? [
    ['review', 'review_queue', 'Review queue', can('review')],
    ['audit', 'audit_log', 'Audit Log', can('audit_log')],
    ['deleted', 'legacy_deleted_sales', 'Deleted sales (old system)', can('audit_log') && access.getPermissionTier('audit_log') === 'full'],
  ] : []
  return rows.filter((row) => row[3]).map(([id, key, label]) => ({ id, key, label }))
}

export const hubAnchor = (page: string, section: string): string => `hub:${page}:${section}`

/** Root URLs can host the configured landing hub; a section anchor identifies it. */
export function getHubPageFromLocation(pathname: string, hash: string): string {
  const page = getAdminPageFromPath(pathname)
  if (page) return page
  return pathname === '/' ? (hash.match(/^#hub:(branches|inventory|sales|contacts|promotions|settings|review|notes):/)?.[1] || '') : ''
}

/** The root landing page has no route identity until its visible host publishes
 * the body it actually chose. Hidden retained hosts must never claim that URL. */
export function sealRootHubSection(page: string, section: string, activePage: string): boolean {
  if (typeof window === 'undefined' || page !== activePage || !section
    || window.location.pathname !== '/' || window.location.hash) return false
  const anchor = hubAnchor(page, section)
  if (getHubPageFromLocation('/', `#${anchor}`) !== page) return false
  window.history.replaceState(window.history.state, '', `/${window.location.search}#${anchor}`)
  window.dispatchEvent(new CustomEvent(APP_NAVIGATION_EVENT, { detail: { page, path: '/', anchor } }))
  return true
}

const LEGACY_SECTION_PATHS: Record<string, string> = {
  '/returns': 'returns', '/fees': 'fees',
  '/users': 'users', '/backup': 'backup', '/backups': 'backup',
  '/audit': 'audit', '/audit-log': 'audit', '/delivery-contacts': 'delivery',
  '/loyalty': 'loyalty', '/loyalty-points': 'loyalty',
}

/**
 * The section the LOCATION itself names -- the committed `#hub:<page>:<id>`
 * anchor, or a legacy path that still maps to one -- and '' when it names
 * none.
 *
 * This is what the CHROME (the mobile top bar's title, the navigation
 * layer's active/unfolded state) must read, and the reason it is a separate
 * export from resolveHubSection: the fallback resolveHubSection applies when
 * the URL is silent belongs to the HOST page, and the chrome does not have
 * it. The chrome used to guess with `localStorage['bos:hub:<page>:active']`,
 * i.e. the last section visited. For Sales and Contacts that happens to
 * agree, because their hosts seed themselves from the same key; for Products
 * (fixed 'products'), Promotions ('rules'/'loyalty'), Review and Branches it
 * does not. So on any entry that carries no anchor -- a cold PWA launch on
 * /products, a bookmark, a page tap that cleared a foreign hub hash -- the
 * bar titled itself with the sub page last visited while the body rendered
 * the page's own default: the reported "it still shows the page i back
 * from".
 *
 * '' is a real answer -- page level, no section claimed -- not a cue to
 * guess. The host publishes its choice a tick later (useHubSection's
 * `publish`) and the chrome follows the committed route from then on.
 */
/** A section that was renamed or moved: the old anchor still opens it (a bookmark, an old link). Inventory's Issues became Tasks (issuing count tasks); the old Issues list is gone. */
export const LEGACY_SECTION_ANCHORS: Record<string, string> = { 'inventory:issues': 'tasks' }

/** A view inside a section with an address of its own, which is kept: Branches' Transfer records are part of its overview. */
export const SECTION_VIEW_ANCHORS: Record<string, string> = { 'branches:transfers': 'overview', 'settings:users:devices': 'users' }

export function resolveChromeSection(page: string, pathname: string, hash: string, allowed: readonly string[]): string {
  const prefix = `#hub:${page}:`
  const typed = hash.startsWith(prefix) ? hash.slice(prefix.length) : ''
  const requested = LEGACY_SECTION_ANCHORS[`${page}:${typed}`] ?? SECTION_VIEW_ANCHORS[`${page}:${typed}`] ?? typed
  if (allowed.includes(requested)) return requested
  const oldSection = LEGACY_SECTION_PATHS[pathname.toLowerCase().replace(/\/$/, '')]
  return oldSection && allowed.includes(oldSection) ? oldSection : ''
}

export function resolveHubSection(page: string, pathname: string, hash: string, allowed: readonly string[], fallback: string): string {
  const located = resolveChromeSection(page, pathname, hash, allowed)
  if (located) return located
  return allowed.includes(fallback) ? fallback : (allowed[0] || '')
}

export function navigationHash(currentPage: string, nextPage: string, currentHash: string, anchor?: string): string {
  if (anchor !== undefined) return anchor ? `#${anchor.replace(/^#/, '')}` : ''
  return currentPage !== nextPage && currentHash.startsWith('#hub:') ? '' : currentHash
}

/** A section switch unmounts its body, so it needs the same dirty guard as a page switch. */
export function needsNavigationGuard(currentPage: string, nextPage: string, currentHash: string, nextHash: string): boolean {
  return currentPage !== nextPage || (currentHash !== nextHash && (currentHash.startsWith('#hub:') || nextHash.startsWith('#hub:')))
}

export function mobileGroupAction(expanded: string | null, page: string, sections: readonly HubDestination[], inline: boolean): { expanded: string | null; navigate: boolean } {
  return inline && sections.length > 0
    ? { expanded: expanded === page ? null : page, navigate: false }
    : { expanded: null, navigate: true }
}

/** Hosts keep their bodies and state ownership; only committed navigation changes sections.
 * Hidden retained hosts listen to their own destination, never another page's hash.
 */
export function useHubSection<S extends string>(page: string, initial: S | (() => S), allowed: readonly string[], navigateTo: (page: string, anchor?: string) => void): [S, (section: S) => void] {
  const [section, setSection] = useState<S>(() => {
    const fallback = typeof initial === 'function' ? initial() : initial
    if (typeof window === 'undefined' || getHubPageFromLocation(window.location.pathname, window.location.hash) !== page) return fallback
    return resolveHubSection(page, window.location.pathname, window.location.hash, allowed, fallback) as S
  })
  const current = useRef({ allowed, section })
  current.current = { allowed, section }
  useEffect(() => {
    const publish = (id: string) => {
      // Seal the initial/restored body into this entry without adding a layer.
      // Existing non-hub anchors (Settings fields, notifications) keep their meaning.
      if (getHubPageFromLocation(window.location.pathname, window.location.hash) !== page || !id) return
      if (window.location.hash && !window.location.hash.startsWith('#hub:')) return
      const anchor = hubAnchor(page, id)
      if (window.location.hash === `#${anchor}`) return
      if (SECTION_VIEW_ANCHORS[window.location.hash.replace(/^#hub:/, '')] === id) return
      window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}#${anchor}`)
      window.dispatchEvent(new CustomEvent(APP_NAVIGATION_EVENT, {
        detail: { page, path: window.location.pathname, anchor },
      }))
    }
    const onNavigate = (event: Event) => {
      const detail = (event as CustomEvent<{ page: string; path?: string; anchor?: string | null }>).detail
      if (detail?.page !== page) return
      const state = current.current
      const next = resolveHubSection(page, detail.path || window.location.pathname, detail.anchor ? `#${detail.anchor}` : '', state.allowed, state.section)
      setSection(next as S)
      publish(next)
    }
    window.addEventListener(APP_NAVIGATION_EVENT, onNavigate)
    publish(allowed.includes(section) ? section : allowed[0] || '')
    return () => window.removeEventListener(APP_NAVIGATION_EVENT, onNavigate)
  }, [page, allowed.join('|')])
  const choose = useCallback((id: S) => {
    if (current.current.allowed.includes(id)) navigateTo(page, hubAnchor(page, id))
  }, [navigateTo, page])
  return [(allowed.includes(section) ? section : allowed[0] || '') as S, choose]
}
