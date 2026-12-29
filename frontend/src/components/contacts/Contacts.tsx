import { getHubDestinations, hasPortalMembers, useHubSection } from '../shared/hubNavigation.ts'
import type { ComponentType, SVGProps } from 'react'
import { lazyRetry } from '../../utils/lazyImport.ts'
import { Suspense, useEffect, useRef, useState } from 'react'
import Truck from 'lucide-react/dist/esm/icons/truck.js'
import Users from 'lucide-react/dist/esm/icons/users.js'
import Factory from 'lucide-react/dist/esm/icons/factory.js'
import UserCheck from 'lucide-react/dist/esm/icons/user-check.js'
import { ConflictIcon } from '../shared/ConflictIcon.ts'
import { useApp as useAppHook } from '../../AppContext.tsx'
import { useIsPageActive } from '../shared/pageActivity'
import HubSectionNav, { type HubSectionDef, readStoredHubSection } from '../shared/HubSectionNav.tsx'

type TranslateFn = (key: string) => string | undefined
type NotifyFn = (message: string, tone?: string) => void
type ContactTabId = 'customers' | 'suppliers' | 'delivery' | 'members' | 'duplicates'
type ContactTabIcon = ComponentType<SVGProps<SVGSVGElement>>

interface AppContextValue {
  can: (key: string, action: string) => boolean
  t: TranslateFn
  notify: NotifyFn
  navigateTo: (page: string, anchor?: string) => void
  getPermissionTier: (key: string) => string
  hasPermission: (key: string) => boolean
  settings?: Record<string, unknown>
}

interface ContactTabDefinition {
  id: ContactTabId
  label: string
  icon: ContactTabIcon
}

interface ContactTabProps {
  t: TranslateFn
  notify: NotifyFn
  active?: boolean
  initialSearch?: string
  onLinkTaken?: () => void
  actionHost?: HTMLElement | null
}

interface ContactTabFallbackProps {
  t: TranslateFn
  label: string
}

const useApp = useAppHook as () => AppContextValue

// From this width Manage and Add of the open tab stand at the right end of the row of tabs.
const TABS_ROW_QUERY = '(min-width: 1024px)'

function useTabsRowRoom(): boolean {
  const read = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(TABS_ROW_QUERY).matches
  const [matches, setMatches] = useState(read)
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
    const media = window.matchMedia(TABS_ROW_QUERY)
    const onChange = () => setMatches(media.matches)
    onChange()
    media.addEventListener('change', onChange)
    return () => media.removeEventListener('change', onChange)
  }, [])
  return matches
}

const TABS = (t: TranslateFn): ContactTabDefinition[] => [
  { id: 'customers', label: t('customers') || 'Customers', icon: Users },
  { id: 'suppliers', label: t('suppliers') || 'Suppliers', icon: Factory },
  { id: 'delivery', label: t('pos_delivery') || 'Delivery', icon: Truck },
  { id: 'members', label: t('members') || 'Members', icon: UserCheck },
  { id: 'duplicates', label: t('possible_duplicates') || 'Conflicts', icon: ConflictIcon },
]

const CONTACTS_HUB_STORAGE_KEY = 'bos:hub:contacts:active'
const CONTACT_DESC_KEYS: Record<ContactTabId, string> = {
  customers: 'hub_desc_contacts_customers',
  suppliers: 'hub_desc_contacts_suppliers',
  delivery: 'hub_desc_contacts_delivery',
  members: 'hub_desc_contacts_members',
  duplicates: 'hub_desc_contacts_duplicates',
}

const loadCustomersTab = async (): Promise<{ CustomersTab: ComponentType<ContactTabProps> }> => (
  await import('./CustomersTab') as unknown as { CustomersTab: ComponentType<ContactTabProps> }
)
const loadSuppliersTab = async (): Promise<{ SuppliersTab: ComponentType<ContactTabProps> }> => (
  await import('./SuppliersTab') as unknown as { SuppliersTab: ComponentType<ContactTabProps> }
)
const loadDeliveryTab = async (): Promise<{ DeliveryTab: ComponentType<ContactTabProps> }> => (
  await import('./DeliveryTab') as unknown as { DeliveryTab: ComponentType<ContactTabProps> }
)
type DuplicatesTabProps = ContactTabProps & {
  includeSuppliers?: boolean
}

const loadDuplicatesTab = async (): Promise<{ default: ComponentType<DuplicatesTabProps> }> => (
  await import('./DuplicatesTab') as unknown as { default: ComponentType<DuplicatesTabProps> }
)
const CustomersTab = lazyRetry(() => loadCustomersTab().then((module) => ({ default: module.CustomersTab })), 'contacts-customers-tab')
const SuppliersTab = lazyRetry(() => loadSuppliersTab().then((module) => ({ default: module.SuppliersTab })), 'contacts-suppliers-tab')
const DeliveryTab = lazyRetry(() => loadDeliveryTab().then((module) => ({ default: module.DeliveryTab })), 'contacts-delivery-tab')
const DuplicatesTab = lazyRetry(() => loadDuplicatesTab(), 'contacts-duplicates-tab')
const MembersTab = lazyRetry(() => import('./MembersTab.tsx'), 'contacts-members-tab')

function ContactTabFallback({ t, label }: ContactTabFallbackProps) {
  return (
    <div className="space-y-3">
      <div className="rounded-xl border border-slate-200 bg-white/90 px-4 py-3 shadow-sm dark:border-slate-700 dark:bg-slate-900/80">
        <div className="mb-2 h-4 w-32 animate-pulse rounded bg-slate-200 dark:bg-slate-700" />
        <p className="text-xs text-slate-500 dark:text-slate-400">
          {(typeof t === 'function' ? t('loading') : '') || 'Loading'} {label}...
        </p>
      </div>
      <div className="hidden overflow-hidden rounded-xl border border-slate-200 dark:border-slate-700 md:block">
        <div className="flex items-center gap-3 border-b border-slate-200 bg-slate-50 px-4 py-3 dark:border-slate-700 dark:bg-slate-800/70">
          <div className="h-4 w-4 animate-pulse rounded bg-slate-200 dark:bg-slate-700" />
          <div className="h-4 w-28 animate-pulse rounded bg-slate-200 dark:bg-slate-700" />
          <div className="ml-auto h-9 w-24 animate-pulse rounded-lg bg-slate-200 dark:bg-slate-700" />
        </div>
        <div className="space-y-3 px-4 py-4">
          {Array.from({ length: 6 }, (_, index) => (
            <div key={`contacts-tab-fallback-row-${index}`} className="grid grid-cols-[32px,1.2fr,1fr,1fr,1fr,32px] items-center gap-3">
              <div className="h-4 w-4 animate-pulse rounded bg-slate-200 dark:bg-slate-700" />
              <div className="h-4 animate-pulse rounded bg-slate-100 dark:bg-slate-800" />
              <div className="h-4 animate-pulse rounded bg-slate-100 dark:bg-slate-800" />
              <div className="h-4 animate-pulse rounded bg-slate-100 dark:bg-slate-800" />
              <div className="h-4 animate-pulse rounded bg-slate-100 dark:bg-slate-800" />
              <div className="h-8 w-8 animate-pulse rounded-lg bg-slate-100 dark:bg-slate-800" />
            </div>
          ))}
        </div>
      </div>
      <div className="space-y-2 md:hidden">
        {Array.from({ length: 4 }, (_, index) => (
          <div key={`contacts-tab-fallback-card-${index}`} className="rounded-xl border border-slate-200 bg-white/90 px-3 py-3 shadow-sm dark:border-slate-700 dark:bg-slate-900/80">
            <div className="mb-3 flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1 space-y-2">
                <div className="h-4 w-28 animate-pulse rounded bg-slate-200 dark:bg-slate-700" />
                <div className="h-4 w-20 animate-pulse rounded bg-slate-100 dark:bg-slate-800" />
              </div>
              <div className="h-8 w-8 animate-pulse rounded-lg bg-slate-100 dark:bg-slate-800" />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="h-4 animate-pulse rounded bg-slate-100 dark:bg-slate-800" />
              <div className="h-4 animate-pulse rounded bg-slate-100 dark:bg-slate-800" />
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

async function presentCustomerName(id: number): Promise<string> {
  try {
    return await (await import('../../api/contactReadTransport.ts')).getCustomerPresentName(id)
  } catch {
    return ''
  }
}

export default function Contacts() {
  const { t, notify, hasPermission, getPermissionTier, can, navigateTo, settings } = useApp()
  const showMembers = hasPortalMembers(settings)
  const isActive = useIsPageActive('contacts')
  // Supplier privacy (Part 383 R2): the Suppliers section is admin-managed
  // -- an employee only sees it when granted 'contacts_suppliers' (admins
  // pass via the 'all' grant). Batches elsewhere still show the supplier
  // NAME; this hides the contact records themselves. The backend enforces
  // the same gate on every /suppliers endpoint, so hiding the tab is
  // presentation, not the security boundary.
  const canSeeSuppliers = hasPermission('contacts_suppliers')
  const [tab, setTab] = useHubSection<ContactTabId>('contacts', () => {
    const validIds = (['customers', 'suppliers', 'delivery', 'members', 'duplicates'] as ContactTabId[]).filter((id) =>
      (id !== 'suppliers' || canSeeSuppliers) && (id !== 'members' || showMembers))
    return (readStoredHubSection(CONTACTS_HUB_STORAGE_KEY, validIds) as ContactTabId | null) || 'customers'
  }, getHubDestinations('contacts', { getPermissionTier, hasPermission, can, settings }).map((item) => item.id), navigateTo)
  // Seeds a tab's own search box when an EntityLink elsewhere in the app
  // opens a contact by name or phone. Keyed per-tab (not a single shared
  // string) so switching tabs manually doesn't leave a stale search behind
  // on a tab the operator didn't ask to jump to.
  const pressRef = useRef(0)
  // Somebody who went to another tab meanwhile does not find a search there later.
  const tabRef = useRef(tab)
  useEffect(() => { tabRef.current = tab }, [tab])
  const [resolveSearch, setResolveSearch] = useState<Partial<Record<ContactTabId, string>>>({})
  // EntityLink queues the exact name/phone before guarded navigation. Consume
  // it once the Contacts hub is active so customer, supplier, and delivery
  // links land on the matching tab and search result instead of the default
  // Customers view.
  useEffect(() => {
    if (!isActive || typeof window === 'undefined') return
    const consumeFocus = () => {
      // Touching window.sessionStorage throws where site data is blocked
      // (iOS Safari "Block All Cookies"), and this runs on every activation
      // of the hub. Guarded the same way BranchesHubPage.tsx guards the twin
      // inventory-focus handoff: no queued focus just opens the default tab.
      let raw: string | null = null
      try { raw = window.sessionStorage.getItem('bos:contacts:focus') } catch { return }
      if (!raw) return
      try {
        const payload = JSON.parse(raw) as { tab?: unknown; search?: unknown; customerId?: unknown }
        const requestedTab = String(payload?.tab || '') as ContactTabId
        const validTabs: ContactTabId[] = canSeeSuppliers ? ['customers', 'suppliers', 'delivery'] : ['customers', 'delivery']
        const targetTab = validTabs.includes(requestedTab) ? requestedTab : 'customers'
        const search = String(payload?.search || '').trim()
        const customerId = Number(payload?.customerId)
        const press = (pressRef.current += 1)
        const show = (text: string) => { if (text && press === pressRef.current && tabRef.current === targetTab) setResolveSearch((current) => ({ ...current, [targetTab]: text })) }
        // A sale keeps the name it was made with. The list is searched by the name the record has now.
        if (targetTab === 'customers' && Number.isSafeInteger(customerId) && customerId > 0) void presentCustomerName(customerId).then((name) => show(name || search))
        else show(search)
        tabRef.current = targetTab
        setTab(targetTab)
      } catch {
        // A malformed handoff must not block the Contacts page.
      } finally {
        try { window.sessionStorage.removeItem('bos:contacts:focus') } catch { /* nothing to clear if the store is unusable */ }
      }
    }
    consumeFocus()
    window.addEventListener('bos:entity-focus', consumeFocus)
    return () => window.removeEventListener('bos:entity-focus', consumeFocus)
  }, [canSeeSuppliers, isActive, setTab])

  // The tab row is not drawn on a phone's page menu: the host then never appears and each tab keeps its buttons.
  const tabsRowHasRoom = useTabsRowRoom()
  const [actionHost, setActionHost] = useState<HTMLDivElement | null>(null)

  const sections: HubSectionDef[] = TABS(t).map(({ id, label, icon }) => ({
    id,
    label,
    icon,
    hidden: !can('contacts', 'view') || (id === 'suppliers' && !canSeeSuppliers) || (id === 'members' && !showMembers),
    description: t(CONTACT_DESC_KEYS[id]) || undefined,
  }))

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Page-level Import All / Export All controls were removed: they
          duplicated each tab's own scoped Import/Export/Add row (which now
          lives in the merged toolbar below that tab's search row), so this
          page keeps a single Import/Export set per tab instead of two. */}
      <HubSectionNav
        sections={sections}
        active={tab}
        onChange={(id) => setTab(id as ContactTabId)}
        storageKey={CONTACTS_HUB_STORAGE_KEY}
        pageId="contacts"
        actions={tabsRowHasRoom ? <div ref={setActionHost} className="flex items-center gap-1.5 empty:hidden" data-contacts-page-actions="" /> : undefined}
      >
      <div className="page-scroll min-h-0 flex-1 p-3 sm:p-6">
        {tab === 'customers' ? (
          <Suspense fallback={<ContactTabFallback t={t} label={t('customers') || 'customers'} />}>
            <CustomersTab t={t} notify={notify} active={isActive} initialSearch={resolveSearch.customers} onLinkTaken={() => setResolveSearch({})} actionHost={actionHost} />
          </Suspense>
        ) : null}
        {tab === 'suppliers' && canSeeSuppliers ? (
          <Suspense fallback={<ContactTabFallback t={t} label={t('suppliers') || 'suppliers'} />}>
            <SuppliersTab t={t} notify={notify} active={isActive} initialSearch={resolveSearch.suppliers} onLinkTaken={() => setResolveSearch({})} actionHost={actionHost} />
          </Suspense>
        ) : null}
        {tab === 'delivery' ? (
          <Suspense fallback={<ContactTabFallback t={t} label={t('pos_delivery') || 'delivery'} />}>
            <DeliveryTab t={t} notify={notify} active={isActive} initialSearch={resolveSearch.delivery} onLinkTaken={() => setResolveSearch({})} actionHost={actionHost} />
          </Suspense>
        ) : null}
        {tab === 'members' && showMembers ? (
          <Suspense fallback={<ContactTabFallback t={t} label={t('members') || 'Members'} />}>
            <MembersTab t={t} notify={notify} />
          </Suspense>
        ) : null}
        {tab === 'duplicates' ? (
          <Suspense fallback={<ContactTabFallback t={t} label={t('possible_duplicates') || 'conflicts'} />}>
            <DuplicatesTab t={t} notify={notify} active={isActive} includeSuppliers={canSeeSuppliers} />
          </Suspense>
        ) : null}
      </div>
      </HubSectionNav>
    </div>
  )
}
