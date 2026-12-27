import { getHubDestinations, getHubPageFromLocation, hubAnchor, useHubSection } from '../shared/hubNavigation.ts'
import { APP_NAVIGATION_EVENT } from '../../app/pathRouting.ts'
import { Suspense, lazy, useEffect, useRef, useState } from 'react'
import Store from 'lucide-react/dist/esm/icons/store.js'
import Radio from 'lucide-react/dist/esm/icons/radio.js'
import { useApp as useAppHook } from '../../AppContext.tsx'
import { useIsPageActive } from '../shared/pageActivity'
import HubSectionNav, { type HubSectionDef } from '../shared/HubSectionNav.tsx'
import { todayDateTimeRange, type DateTimeRange } from '../shared/DateTimeRangePicker.tsx'

const BranchesSection = lazy(() => import('./Branches'))
const InventorySection = lazy(() => import('../inventory/Inventory.tsx'))

type BranchesHubAppContext = {
  hasPermission: (key: string) => boolean
  t: (key: string, fallback?: string) => string
  getPermissionTier: (key: string) => string
  can: (key: string, action: string) => boolean
  navigateTo: (pageId: string, anchor?: string) => void
}
const useApp = useAppHook as unknown as () => BranchesHubAppContext

type BranchesHubSection = 'overview' | 'rfid'
type DashboardFocusSection = 'products' | 'movements' | 'rfid' | ''

const DASHBOARD_INVENTORY_FOCUS_KEY = 'bos:dashboard:inventory-focus'

function peekDashboardFocusSection(): DashboardFocusSection {
  try {
    const raw = window.sessionStorage.getItem(DASHBOARD_INVENTORY_FOCUS_KEY)
    if (!raw) return ''
    const payload = JSON.parse(raw) as { section?: unknown }
    const section = String(payload?.section || '')
    return section === 'products' || section === 'movements' || section === 'rfid' ? section : ''
  } catch {
    return ''
  }
}

function clearDashboardInventoryFocus(): void {
  try {
    window.sessionStorage.removeItem(DASHBOARD_INVENTORY_FOCUS_KEY)
  } catch {
    // Nothing to clear where site data is blocked (iOS "Block All Cookies");
    // the guarded read above already degraded to "no queued focus".
  }
}

// Transfer records are a view of the overview with an address of their own, the one they had as a section. The address
// says which view is open, so a reload and Back keep it; the old stored section name opens them when none is named.
const RECORDS_ANCHOR = 'hub:branches:transfers'
const OVERVIEW_ANCHOR = 'hub:branches:overview'
const STORED_SECTION_KEY = 'bos:hub:branches:active'

function opensRecords(): boolean {
  if (typeof window === 'undefined') return false
  const hash = window.location.hash
  if (hash.startsWith('#hub:branches:')) return hash === `#${RECORDS_ANCHOR}`
  try { return window.localStorage.getItem(STORED_SECTION_KEY) === 'transfers' } catch { return false }
}

/** Writes the records address over an address of Branches that names no view. */
function keepRecordsAddress(): void {
  const { pathname, search, hash } = window.location
  if (getHubPageFromLocation(pathname, hash) !== 'branches' || (hash && !hash.startsWith('#hub:'))) return
  if (hash !== `#${RECORDS_ANCHOR}`) window.history.replaceState(window.history.state, '', `${pathname}${search}#${RECORDS_ANCHOR}`)
}

function initialSection(canBranchList: boolean, canInventory: boolean): BranchesHubSection {
  if (typeof window !== 'undefined') {
    const focus = peekDashboardFocusSection()
    if (focus === 'rfid' && canInventory) return 'rfid'
  }
  return canBranchList ? 'overview' : 'rfid'
}

export default function BranchesHubPage() {
  const { t, getPermissionTier, navigateTo, hasPermission, can } = useApp()
  const trh = (key: string, fallback: string): string => { const value = t(key); return value && value !== key ? value : fallback }
  const canBranchList = can('branches', 'view')
  const canInventory = can('inventory', 'view')
  const isActive = useIsPageActive('branches')
  const legacyProductsEntry = typeof window !== 'undefined'
    && getHubPageFromLocation(window.location.pathname, window.location.hash) === 'branches'
    && window.location.hash === '#hub:branches:products'
  useEffect(() => {
    if (canInventory && isActive && legacyProductsEntry) navigateTo('inventory', hubAnchor('inventory', 'products'))
  }, [canInventory, isActive, legacyProductsEntry, navigateTo])
  const [records, setRecords] = useState(opensRecords)
  const recordsRef = useRef(records)
  recordsRef.current = records
  // Both effects stand before useHubSection, so they run before it names the section in the address.
  useEffect(() => {
    if (recordsRef.current) keepRecordsAddress()
    const onNavigate = (event: Event) => {
      const detail = (event as CustomEvent<{ page?: string; anchor?: string | null }>).detail
      if (detail?.page !== 'branches') return
      // No anchor is the Branches entry of the menu: the view stays, as a tab did.
      if (detail.anchor) setRecords(detail.anchor === RECORDS_ANCHOR)
      else if (recordsRef.current) keepRecordsAddress()
    }
    window.addEventListener(APP_NAVIGATION_EVENT, onNavigate)
    return () => window.removeEventListener(APP_NAVIGATION_EVENT, onNavigate)
  }, [])
  const [section, setSection] = useHubSection<BranchesHubSection>('branches', () => initialSection(canBranchList, canInventory), getHubDestinations('branches', { getPermissionTier, hasPermission, can }).map((item) => item.id), navigateTo)
  const [sharedDateRange, setSharedDateRange] = useState<DateTimeRange>(() => todayDateTimeRange())

  useEffect(() => {
    if (!isActive || typeof window === 'undefined') return
    let raw: string | null = null
    try { raw = window.sessionStorage.getItem(DASHBOARD_INVENTORY_FOCUS_KEY) } catch { return }
    if (!raw) return
    let payload: { section?: unknown; stockFilter?: unknown } = {}
    try {
      payload = JSON.parse(raw) as { section?: unknown; stockFilter?: unknown }
    } catch {
      clearDashboardInventoryFocus()
      return
    }
    clearDashboardInventoryFocus()
    const focus = String(payload?.section || '')
    if (focus === 'products') {
      try {
        window.sessionStorage.setItem('bos:dashboard:products-focus', JSON.stringify({ stockFilter: payload?.stockFilter }))
      } catch { /* storage unavailable: navigate without the optional filter */ }
      navigateTo('products')
      return
    }
    if (focus === 'movements') navigateTo('products')
    else if (focus === 'rfid' && canInventory) { setSection('rfid') }
    else setSection('overview')
  }, [canBranchList, canInventory, isActive, navigateTo])

  const tabs: HubSectionDef[] = [
    { id: 'overview', label: trh('overview', 'Overview'), icon: Store, hidden: !canBranchList, description: trh('hub_desc_branches_overview', 'Stock summary and every branch') },
    { id: 'rfid', label: 'RFID', icon: Radio, hidden: !canInventory, description: trh('hub_desc_branches_rfid', 'RFID tag scans') },
  ]
  const visibleTabs = tabs.filter((tab) => !tab.hidden)
  const active = visibleTabs.some((tab) => tab.id === section) ? section : (visibleTabs[0]?.id || 'overview')

  return (
    <div className="flex min-h-0 flex-1 flex-col space-y-2">
      <HubSectionNav
        sections={tabs}
        active={active}
        onChange={(id) => setSection(id as BranchesHubSection)}
        storageKey={STORED_SECTION_KEY}
        pageId="branches"
      >
      <Suspense fallback={<p className="p-4 text-sm text-gray-500">{trh('loading', 'Loading')}...</p>}>
        {active === 'overview' ? (
          <div className="page-scroll flex min-h-0 flex-1 flex-col">
            {canBranchList ? (
              <BranchesSection
                embedded
                view={records ? 'transfers' : 'branches'}
                onViewChange={(next) => navigateTo('branches', next === 'transfers' ? RECORDS_ANCHOR : OVERVIEW_ANCHOR)}
                showSectionNavigation={false}
                dateRange={sharedDateRange}
                onDateRangeChange={setSharedDateRange}
                showDateRange
              />
            ) : null}
          </div>
        ) : active === 'rfid' && canInventory ? (
          <div className="flex min-h-0 flex-1 flex-col">
            <InventorySection hostSection="rfid" />
          </div>
        ) : null}
      </Suspense>
      </HubSectionNav>
    </div>
  )
}
