import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (path: string): string => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')

const app = read('App.tsx')
const registeredPages = [...app.matchAll(/(\w+):\s*asPageModule\(\(\)\s*=>\s*import\('([^']+)'\)\)/g)].map((match) => match[1])
const expectedPages = ['dashboard', 'notes', 'products', 'inventory', 'pos', 'sales', 'branches', 'contacts', 'catalog', 'promotions', 'review', 'receipt_settings', 'settings', 'files', 'server']
assert.deepEqual(registeredPages, expectedPages, 'every main admin page must remain represented in the nested UI audit')

// Stable state/component identifiers pin mini-sections that are easy to miss
// when a test only opens a page's default landing section.
const sectionMatrix: Record<string, { file: string; tokens: string[] }> = {
  dashboard: { file: 'components/dashboard/Dashboard.tsx', tokens: ['recentSalesOpen', 'recentSaleDetail', 'setProductDetail', 'setCustomerDetail', 'setKpiDetail'] },
  notes: { file: 'components/notes/NotesPage.tsx', tokens: ['NotesWidget', 'page-scroll'] },
  inventory: { file: 'components/inventory/InventoryChecksPage.tsx', tokens: ['InventoryCheckControls', 'InventoryCheckRows', 'StatsStrip', 'historyPage', 'detail'] },
  products: { file: 'components/products/Products.tsx', tokens: ["'products' | 'stock_changes' | 'stock_in_sessions' | 'duplicates'", 'HeaderActions', 'ManageBatchesModal', 'ProductDetailModal'] },
  pos: { file: 'components/pos/POS.tsx', tokens: ['FilterPanel', 'ProductDetailSheet', 'QuickAddModal', 'PaginationControls'] },
  sales: { file: 'components/sales/SalesHubPage.tsx', tokens: ["'sales'", "'returns'", "'fees'", "'reports'"] },
  branches: { file: 'components/branches/BranchesHubPage.tsx', tokens: ["'overview'", "'transfers'", "'rfid'", 'showSectionNavigation={false}', 'overflow-x-auto'] },
  contacts: { file: 'components/contacts/Contacts.tsx', tokens: ["'customers'", "'suppliers'", "'delivery'", "'duplicates'", 'overflow-x-auto'] },
  catalog: { file: 'components/catalog/CatalogPage.tsx', tokens: ["activeTab === 'products'", "activeTab === 'about'", "activeTab === 'faq'", "activeTab === 'ai'"] },
  promotions: { file: 'components/promotions/PromotionsPage.tsx', tokens: ["id: 'rules'", "id: 'discounts'", "id: 'loyalty'", 'overflow-x-auto'] },
  review: { file: 'components/review/ReviewLogsPage.tsx', tokens: ["key: 'review'", "key: 'audit'", "key: 'deleted'", 'overflow-x-auto'] },
  receipt_settings: { file: 'components/receipt-settings/ReceiptSettings.tsx', tokens: ["id: 'fields'", "id: 'order'", "id: 'delivery'", "id: 'style'", "id: 'language'", "id: 'footer'", "id: 'qr'", "id: 'print'", 'overflow-x-auto'] },
  settings: { file: 'components/utils-settings/SettingsHubPage.tsx', tokens: ["id: 'settings'", "id: 'users'", "id: 'backup'", 'overflow-x-auto'] },
  files: { file: 'components/files/FilesPage.tsx', tokens: ["tabButton('assets'", "tabButton('providers'", "tabButton('responses'", 'PageHeader'] },
  server: { file: 'components/server/ServerPage.tsx', tokens: ['page-scroll', 'PageHeader', 'card flex'] },
}

// The section chip row moved out of the hub pages and into the shared
// HubSectionNav (the 3-layer mobile navigation). A hub that renders it
// satisfies the row's viewport-bounded / wrapping pin through that
// component, so the row tokens are looked up there instead of in the hub.
const hubSectionNav = read('components/shared/HubSectionNav.tsx')
const delegatesRow = (source: string): boolean => /<HubSectionNav\b/.test(source)
const rowSource = (source: string): string => (delegatesRow(source) ? hubSectionNav : source)

for (const [page, contract] of Object.entries(sectionMatrix)) {
  const source = read(contract.file)
  for (const token of contract.tokens) {
    if (token === 'overflow-x-auto' && delegatesRow(source)) continue
    const haystack = token === 'overflow-x-auto' ? rowSource(source) : source
    assert.ok(haystack.includes(token), `${page}: missing nested surface/action token ${token}`)
  }
}

const branchesHub = read('components/branches/BranchesHubPage.tsx')
assert.doesNotMatch(branchesHub, /id: 'movements'/, 'Branches hub must not restore a separate generic Movement mini-section')
assert.doesNotMatch(branchesHub, /hostSection="movements"/, 'the redundant Inventory movement ledger must stay removed from Branches')
assert.match(branchesHub, /view=\{records \? 'transfers' : 'branches'\}/, 'the overview owns the transfer records without a second movement ledger')
assert.doesNotMatch(branchesHub, /hostSection="products"/, 'the standalone Inventory replaces the old Branches products list')
assert.match(branchesHub, /navigateTo\('inventory', hubAnchor\('inventory', 'products'\)\)/, 'old Branches products links redirect to Inventory')
assert.doesNotMatch(branchesHub, /active === 'inventory'/, 'Branches must not restore the redundant branch-inventory duplicate section')

for (const file of ['components/branches/BranchesHubPage.tsx', 'components/review/ReviewLogsPage.tsx', 'components/utils-settings/SettingsHubPage.tsx', 'components/promotions/PromotionsPage.tsx']) {
  const pageSource = read(file)
  const source = rowSource(pageSource)
  if (delegatesRow(pageSource)) {
    assert.match(source, /<ChipRail [^\n]*className="hub-section-pills chip-rail-tall">/, `${file}: shared section row is the ChipRail`)
    const chipRailRule = read('styles/main.css').match(/:where\(\.chip-rail\) \{[^}]*\}/)?.[0] ?? ''
    assert.match(chipRailRule, /max-width:\s*100%[\s\S]*overflow-x:\s*auto|overflow-x:\s*auto[\s\S]*max-width:\s*100%/, `${file}: shared section row must be viewport bounded and scroll inside its own box`)
    assert.match(chipRailRule, /flex-wrap:\s*nowrap/, `${file}: and stay on one row`)
  } else {
    assert.match(source, /max-w-full[^"']*overflow-x-auto|overflow-x-auto[^"']*max-w-full/, `${file}: legacy section row must remain viewport bounded`)
  }
}

const pageHeader = read('components/shared/PageHeader.tsx')
assert.match(pageHeader, /overflow-x-auto/, 'shared page actions must stay on one compact scrollable row')
assert.match(pageHeader, /max-w-full/, 'shared page actions must be bounded by the viewport')

const sectionSwitcher = read('components/shared/SectionSwitcher.tsx')
assert.match(sectionSwitcher, /section-switcher max-w-full min-w-0/, 'shared section switcher must be viewport bounded')
// Owner, 23 Dec 2026: one row on a narrow screen with the rest in "..."; a desktop still wraps.
assert.match(sectionSwitcher, /flex min-w-0 flex-nowrap [^"]*lg:flex-wrap/, 'shared section switcher must not scroll sideways')
assert.match(sectionSwitcher, /useRailFold\(''\)/, 'what does not fit folds into "..."')

const pagination = read('components/shared/PaginationControls.tsx')
// Owner 14 Nov: one dense pager row on a phone. Back/Next keep their word from 400px up; below
// that (320-375px phones) they are icon-only, with the translated word as tooltip and accessible
// name, so the item range and page number still fit on the same row (button policy).
assert.match(pagination, /const edgeTextClass = compact \? 'whitespace-nowrap max-\[339px\]:hidden' : 'whitespace-nowrap max-\[399px\]:hidden'/, 'staff pagers keep the words from 340px; the public-shop pager hides them below 400px')
for (const [name, from, to] of [
  ['compact range-as-page-size', '  if (compact && rangeAsPageSize)', '  if (compact)'],
] as const) {
  const start = pagination.indexOf(from)
  const end = pagination.indexOf(to, start + from.length)
  assert.ok(start > 0 && end > start, `pagination pill branch '${name}' must still be findable`)
  const branch = pagination.slice(start, end)
  assert.equal((branch.match(/<span className=\{edgeTextClass\}>\{(?:back|next)Label\}<\/span>/g) || []).length, 2, `${name} pager must render both Back and Next words`)
  assert.doesNotMatch(branch, /hidden sm:inline/, `${name} pager labels are never sm:-hidden (only icon-only below 400px via edgeTextClass)`)
  assert.match(branch, /<ChevronLeft[^>]*>[\s\S]*\{backLabel\}[\s\S]*\{nextLabel\}[\s\S]*<ChevronRight/, `${name} pager keeps labels paired with directional icons`)
}
const centeredStart = pagination.indexOf("  if (layout === 'centered')")
const centeredEnd = pagination.indexOf('  if (compact && rangeAsPageSize)', centeredStart)
const centered = pagination.slice(centeredStart, centeredEnd)
assert.equal((centered.match(/<span className=\{edgeTextClass\}>\{(?:back|next)Label\}<\/span>/g) || []).length, 2,
  'centered pager keeps Back and Next (word from 400px, icon + tooltip below)')
assert.doesNotMatch(centered, /hidden sm:inline/, 'centered pager labels must not disappear at 375px')
assert.match(pagination, /onPageChange\?\.\(safePage\)/, 'pager must repair stale out-of-range controlled pages')

const modal = read('components/shared/Modal.tsx')
for (const token of ['modal-viewport-safe', 'modal-panel-safe', 'modal-scroll', 'detail-scroll-text min-w-0 flex-1', 'createPortal']) assert.ok(modal.includes(token), `shared modal is missing ${token}`)

const login = read('components/auth/Login.tsx')
const mainCss = read('styles/main.css')
assert.match(login, /auth-frame grid w-full min-w-0 max-w-5xl/, 'login frame must be allowed to shrink to iPhone widths')
assert.match(login, /auth-card min-w-0 max-w-full/, 'login card must not preserve a desktop intrinsic width on phones')
assert.match(login, /min-w-0 break-words text-center text-2xl/, 'long business names must wrap inside the login card')
assert.match(mainCss, /\.auth-frame \{[\s\S]*min-width: 0;[\s\S]*max-width: 100%;/)
assert.match(mainCss, /\.auth-card \.input \{[\s\S]*min-width: 0;[\s\S]*max-width: 100%;[\s\S]*box-sizing: border-box;/)

for (const file of ['components/shared/InfoHint.tsx']) {
  const source = read(file)
  assert.match(source, /createPortal\([\s\S]*document\.body/, `${file}: explanatory content must portal to the viewport layer`)
  assert.match(source, /fixed z-\[1200\]/, `${file}: explanatory content must render above z-[1050] modals and z-[1100] notifications`)
}

// TruncatedText's reveal keeps exactly the same two properties -- a
// body-level layer, above z-[1050] modals -- but no longer portals them
// itself: the panel is one shared body-level host built by the delegated
// controller (textAffordances.ts) so that `.dense-cell-truncate` cells on
// surfaces which import nothing from it are served too, and it is styled in
// main.css because it is plain DOM rather than a React subtree. Assert the
// property where it now lives instead of pinning the component that used to
// own it.
const truncatedText = read('components/shared/TruncatedText.tsx')
assert.match(truncatedText, /ensureTextAffordances\(\)/, 'TruncatedText must mount the shared reveal controller')
const affordances = read('components/shared/textAffordances.ts')
assert.match(affordances, /document\.body\.appendChild\(host\)/, 'the reveal panel must live on the body layer')
assert.match(read('styles/main.css'), /\.text-affordance-float \{[\s\S]*position:fixed;[\s\S]*z-index:1200;/,
  'the reveal panel must render above z-[1050] modals and z-[1100] notifications')

// The rename-cascade prompt is awaited by saves that run INSIDE a z-[1050]
// shared Modal; below that layer it is invisible and the save never resolves.
// The default prompt stays above the normal form; a nested form explicitly
// raises its prompt again. Check both branches, not an obsolete static class.
const renameCascade = read('components/shared/RenameCascadeModal.tsx')
assert.match(renameCascade, /createPortal\(/, 'RenameCascadeModal must portal to the viewport layer')
assert.match(renameCascade, /layer = 'default'/, 'existing callers retain the normal prompt layer')
assert.match(renameCascade, /className=\{`fixed inset-0 \$\{layer === 'nested' \? 'z-\[1080\]' : 'z-\[1060\]'\}/,
  'rename prompts must sit above both normal 1050 and nested 1070 forms')
const productFormLayers = read('components/products/forms/ProductForm.tsx')
assert.match(productFormLayers, /<RenameCascadeModal[^>]*layer=\{modalLayer\}/,
  'nested product forms must pass their layer to rename prompts')
assert.doesNotMatch(productFormLayers, /const effectiveModalLayer\s*=/,
  'opening a child must not lower the parent behind its own session')

// Sibling-surface parity: every contact tab with live name snapshots asks the
// rename question the same way (Customers, Suppliers, Delivery) -- fetch the
// impact, await the carry / only-this-one choice, send __rename_cascade, and
// mount the prompt at the tab root. A tab missing any step saves silently
// (Delivery did until Part 582).
for (const [tab, fetcher] of [
  ['CustomersTab', 'getCustomerRenameImpact('],
  ['SuppliersTab', "getRenameImpact('supplier'"],
  ['DeliveryTab', 'getDeliveryContactRenameImpact('],
] as const) {
  const source = read(`components/contacts/${tab}.tsx`)
  assert.match(source, /import RenameCascadeModal/, `${tab} must import RenameCascadeModal`)
  assert.ok(source.includes(fetcher), `${tab} must fetch the rename impact via ${fetcher}`)
  assert.match(source, /askRenameChoice\(\{ kind: '/, `${tab} must await the rename choice`)
  assert.match(source, /__rename_cascade = /, `${tab} must send the chosen scope as __rename_cascade`)
  assert.match(source, /<RenameCascadeModal request=\{renameRequest\}/, `${tab} must mount the prompt`)
}

// The Stock Session float took over BulkAddStockModal's work (retired by
// UI-STOCK-3) and is the hand-rolled dialog that must keep these guarantees.
for (const file of ['components/inventory/FastStockInModal.tsx', 'components/promotions/PromotionsPage.tsx']) {
  const source = read(file)
  assert.match(source, /modal-viewport-safe/, `${file}: nested dialog viewport must respect safe areas`)
  assert.match(source, /modal-panel-safe/, `${file}: nested dialog must stay within the dynamic viewport`)
  assert.match(source, /overflow-y-auto/, `${file}: dialog content must remain reachable on short screens`)
}

console.log(`PASS nested UI integrity matrix: ${expectedPages.length} main pages, ${Object.values(sectionMatrix).reduce((sum, row) => sum + row.tokens.length, 0)} nested contracts`)
