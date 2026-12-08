import assert from 'node:assert/strict'
import fs from 'node:fs'
import { getHubDestinations, hubAnchor, mobileGroupAction, resolveHubSection, navigationHash, needsNavigationGuard } from '../src/components/shared/hubNavigation.ts'
import { DEFAULT_MOBILE_PINNED, NAV_ITEMS, orderNavItems, parseNavSetting } from '../src/components/shared/navigationConfig.ts'

const appContextSource = fs.readFileSync(new URL('../src/AppContext.tsx', import.meta.url), 'utf8')
const settingsSource = fs.readFileSync(new URL('../src/components/utils-settings/Settings.tsx', import.meta.url), 'utf8')

let failed = 0

type TestCallback = () => void | Promise<void>

async function runTest(name: string, fn: TestCallback): Promise<void> {
  try {
    await fn()
    console.log(`PASS ${name}`)
  } catch (error: unknown) {
    failed += 1
    console.error(`FAIL ${name}`)
    console.error(error)
  }
}

await runTest('parseNavSetting keeps only non-empty string ids', () => {
  assert.deepEqual(parseNavSetting('["sales", "", 4, "pos", "  "]'), ['sales', 'pos'])
  assert.deepEqual(parseNavSetting('not json', DEFAULT_MOBILE_PINNED), DEFAULT_MOBILE_PINNED)
  assert.deepEqual(parseNavSetting({ invalid: true }, ['dashboard']), ['dashboard'])
})

await runTest('orderNavItems applies saved order while preserving unknown items', () => {
  const items = [
    { id: 'dashboard' },
    { id: 'sales' },
    { id: 'pos' },
    { id: 'files' },
  ]
  assert.deepEqual(orderNavItems(items, ['pos', 'sales']).map((item) => item.id), ['pos', 'sales', 'dashboard', 'files'])
})

await runTest('navigation config keeps dashboard and mobile defaults available', () => {
  assert.equal(NAV_ITEMS[0].id, 'dashboard')
  assert.deepEqual(DEFAULT_MOBILE_PINNED, ['dashboard', 'pos', 'products', 'sales'])
})

await runTest('Customer Portal stays configurable in navigation and the editor supports drag reordering', () => {
  const customerPortalItem = NAV_ITEMS.find((item) => item.id === 'catalog')
  assert.ok(customerPortalItem, 'Customer Portal navigation item should remain available')
  assert.equal(customerPortalItem?.permission, 'customer_portal')
  assert.match(settingsSource, /const \[dragNavId, setDragNavId\] = useState<string \| null>\(null\)/)
  assert.match(settingsSource, /const moveNavBefore = \(dragId: string \| null, targetId: string\) =>/)
  assert.match(settingsSource, /\sdraggable(?:\s|\n|$)/)
  assert.match(settingsSource, /onDragOver=\{\(event\) => event\.preventDefault\(\)\}[\s\S]{0,240}onDrop=\{\(\) => \{[\s\S]{0,240}moveNavBefore\(dragNavId, item\.id\)/)
  assert.doesNotMatch(settingsSource, /\.filter\(item => item\.id !== 'catalog'\)/)
})

await runTest('every nav item has an explicit, matching route-access entry in AppContext PAGE_PERMISSIONS', () => {
  // navigationConfig.ts's `permission` field only controls whether the
  // sidebar *link* is shown -- the actual page-load guard is a separate
  // map (PAGE_PERMISSIONS) in AppContext.tsx's canAccessPage(). Two ways
  // that can go wrong, both checked here:
  //  1. A page id missing from PAGE_PERMISSIONS entirely -- canAccessPage
  //     treats a missing entry the same as `null` (always accessible).
  //     This was the 'files' page's bug.
  //  2. A page id present in both places but with DIFFERENT required
  //     permissions -- the sidebar shows/hides the link based on one
  //     permission while the page-load guard checks another, so a user can
  //     see a link they can't actually use (or vice versa). This was
  //     'receipt_settings': nav said 'settings', the guard said 'all'.
  const permissionsBlockMatch = appContextSource.match(/const PAGE_PERMISSIONS: Record<string, string \| null> = \{([\s\S]*?)\n\}/)
  assert.ok(permissionsBlockMatch, 'PAGE_PERMISSIONS map should be present in AppContext.tsx')
  const permissionsBlock = permissionsBlockMatch?.[1] || ''
  const declaredPermissions = new Map(
    [...permissionsBlock.matchAll(/^\s*([a-zA-Z_]+):\s*(?:'([^']*)'|(null)),/gm)].map((match) => [match[1], match[2] ?? null]),
  )
  const missing = NAV_ITEMS.map((item) => item.id).filter((id) => !declaredPermissions.has(id))
  assert.deepEqual(missing, [], `PAGE_PERMISSIONS is missing an explicit entry for: ${missing.join(', ')}`)

  const mismatched = NAV_ITEMS
    .filter((item) => declaredPermissions.has(item.id) && declaredPermissions.get(item.id) !== item.permission)
    .map((item) => `${item.id} (nav: ${item.permission}, guard: ${declaredPermissions.get(item.id)})`)
  assert.deepEqual(mismatched, [], `nav link visibility and page-load guard disagree for: ${mismatched.join(', ')}`)
})

await runTest('inline groups expand without navigation; legacy and standalone actions navigate', () => {
  const access = { getPermissionTier: () => 'full', hasPermission: () => true }
  const sales = getHubDestinations('sales', access)
  assert.deepEqual(mobileGroupAction(null, 'sales', sales, true), { expanded: 'sales', navigate: false })
  assert.deepEqual(mobileGroupAction('sales', 'sales', sales, true), { expanded: null, navigate: false })
  assert.deepEqual(mobileGroupAction('sales', 'branches', getHubDestinations('branches', access), true), { expanded: 'branches', navigate: false })
  assert.equal(mobileGroupAction(null, 'sales', sales, false).navigate, true)
  assert.equal(mobileGroupAction(null, 'pos', [], true).navigate, true)
})

await runTest('destinations retain section permission gates and never expose unsupported ids', () => {
  const restricted = (tiers: Record<string, string>, grants: string[] = []) => ({ getPermissionTier: (key: string) => tiers[key] || 'none', hasPermission: (key: string) => grants.includes(key) })
  const ids = (page: string, tiers: Record<string, string>, grants: string[] = []) => getHubDestinations(page, restricted(tiers, grants)).map((item) => item.id)
  assert.deepEqual(ids('branches', { inventory: 'view' }), ['rfid'])
  assert.deepEqual(ids('sales', { returns: 'review' }), ['returns', 'reports'])
  assert.deepEqual(ids('settings', { business_identity: 'full', users: 'full' }), ['settings'])
  assert.deepEqual(ids('settings', { backup: 'view' }, ['all']), ['users', 'backup'])
  assert.deepEqual(ids('review', { audit_log: 'view' }), ['audit'])
  assert.deepEqual(ids('review', { audit_log: 'full' }), ['audit', 'deleted'])
  assert.deepEqual(ids('contacts', {}), [])
  assert.deepEqual(ids('contacts', { contacts: 'review' }), ['customers', 'delivery', 'duplicates'])
  assert.deepEqual(ids('contacts', { contacts: 'full' }, ['contacts_suppliers']), ['customers', 'suppliers', 'delivery', 'duplicates'])
  assert.deepEqual(ids('promotions', { customer_portal: 'view' }), ['loyalty'])
  // Owner, 6 Oct 2026: a product discount is a price change, so the Discounts tile needs Edit product and the price
  // action; a caller that cannot answer for actions is not offered it (asserted with real actions below).
  assert.deepEqual(ids('promotions', { products: 'review' }), [])
  assert.deepEqual(ids('inventory', { inventory: 'full' }), [], 'Inventory Full no longer opens the count pages')
  assert.deepEqual(ids('inventory', { inventory_checks: 'full' }), ['products', 'sessions', 'tasks'], 'Tasks follows the right to view the page (owner, 4 Dec 2026), not an action')

  // Products' four sections are the compact navigation's only route into
  // them (N7). Three are gated on a per-ACTION grant inside the page (Stock
  // Changes on products:history, Stock-in Sessions on products:history plus
  // inventory:adjust, Duplicates on products:merge_duplicates; owner, 5 Oct
  // 2026 evening: an Employee sees only the main Products page), so
  // getHubDestinations must be able to see actions -- a caller that cannot
  // answer for actions gets the one ungated section rather than a tile the
  // page would then refuse to render.
  const withActions = (tiers: Record<string, string>, actions: string[]) => ({
    ...restricted(tiers),
    can: (permissionKey: string, actionKey: string) => actionKey === 'view'
      ? !!tiers[permissionKey] && tiers[permissionKey] !== 'none' && !actions.includes(`${permissionKey}:deny_view`)
      : actions.includes(`${permissionKey}:${actionKey}`),
  })
  const actionIds = (tiers: Record<string, string>, actions: string[]) => getHubDestinations('products', withActions(tiers, actions)).map((item) => item.id)
  assert.deepEqual(ids('products', { products: 'full', inventory: 'full' }), ['products'], 'action-gated sections stay hidden from a caller with no per-action grant')
  const promoIds = (tiers: Record<string, string>, actions: string[]) => getHubDestinations('promotions', withActions(tiers, actions)).map((item) => item.id)
  assert.deepEqual(promoIds({ products: 'full' }, ['products:edit', 'products:price']), ['discounts'])
  assert.deepEqual(promoIds({ products: 'full' }, ['products:edit']), [], 'Edit product without the price action is not offered the discount editor')
  assert.deepEqual(promoIds({ products: 'full' }, ['products:price']), [], 'the price action without Edit product is not either')
  assert.deepEqual(actionIds({ products: 'full', inventory: 'full' }, ['products:history', 'inventory:adjust', 'products:merge_duplicates']), ['products', 'stock_changes', 'stock_in_sessions', 'duplicates'])
  assert.deepEqual(actionIds({ products: 'full' }, ['products:history', 'products:merge_duplicates']), ['products', 'stock_changes', 'duplicates'])
  // Inventory's Tasks: picking up and counting (the Tasks action with the count grant) or issuing (the Issue extra with the count grant).
  const inventoryIds = (actions: string[], grants: string[] = []) => getHubDestinations('inventory', { ...withActions({ inventory_checks: 'full' }, actions), hasPermission: (key: string) => grants.includes(key) }).map((item) => item.id)
  assert.deepEqual(inventoryIds(['inventory_checks:check', 'inventory_checks:tasks']), ['products', 'sessions', 'tasks'])
  assert.deepEqual(inventoryIds(['inventory_checks:check']), ['products', 'sessions', 'tasks'], 'counting without the Tasks action and without the Issue extra still sees the board (owner, 4 Dec 2026)')
  assert.deepEqual(inventoryIds(['inventory_checks:check'], ['inventory_check_issue']), ['products', 'sessions', 'tasks'], 'an issuer without the Tasks action still sees the board')
  assert.deepEqual(inventoryIds(['inventory_checks:tasks'], ['inventory_check_issue']), ['products', 'sessions', 'tasks'], 'the Tasks tab follows the right to view the page, not the action buttons')
  assert.deepEqual(actionIds({ products: 'full', inventory: 'full' }, ['inventory:adjust']), ['products'], 'without products:history neither ledger section is offered')
  assert.deepEqual(actionIds({ inventory: 'full' }, ['inventory:adjust']), [])
  assert.deepEqual(actionIds({}, []), [])
  assert.deepEqual(actionIds({ products: 'full', inventory: 'full' }, ['products:deny_view', 'products:history', 'inventory:adjust', 'products:merge_duplicates']), [])
  assert.deepEqual(getHubDestinations('contacts', withActions({ contacts: 'full' }, ['contacts:deny_view'])), [])
  assert.deepEqual(
    getHubDestinations('products', withActions({ products: 'full', inventory: 'full' }, ['products:history', 'inventory:adjust', 'products:merge_duplicates'])).map((item) => item.key),
    ['products', 'stock_change_ledger', 'stock_in_sessions', 'product_duplicates_section'],
    'the sheet labels the sections with the keys the page already ships in both packs',
  )
})

await runTest('section URLs round-trip, reject hidden/foreign ids, preserve old links and unrelated anchors', () => {
  const access = { getPermissionTier: () => 'full', hasPermission: () => true, can: () => true }
  for (const page of ['branches', 'inventory', 'sales', 'settings', 'contacts', 'promotions', 'review', 'products']) {
    const sections = getHubDestinations(page, access)
    const ids = sections.map((section) => section.id)
    for (const section of sections) assert.equal(resolveHubSection(page, `/${page}`, `#${hubAnchor(page, section.id)}`, ids, ids[0]), section.id)
  }
  assert.equal(resolveHubSection('sales', '/sales', '#hub:settings:backup', ['sales', 'returns'], 'sales'), 'sales')
  assert.equal(resolveHubSection('settings', '/settings', '#hub:settings:users', ['backup'], 'users'), 'backup')
  assert.equal(resolveHubSection('sales', '/returns', '', ['sales', 'returns'], 'sales'), 'returns')
  assert.equal(resolveHubSection('promotions', '/loyalty-points', '', ['rules', 'loyalty'], 'rules'), 'loyalty')
  assert.equal(navigationHash('sales', 'contacts', '#hub:sales:fees'), '')
  assert.equal(navigationHash('settings', 'sales', '#notification-anchor'), '#notification-anchor')
  assert.equal(navigationHash('sales', 'sales', '#hub:sales:fees', 'hub:sales:returns'), '#hub:sales:returns')
  assert.equal(needsNavigationGuard('sales', 'sales', '#hub:sales:fees', '#hub:sales:returns'), true)
  assert.equal(needsNavigationGuard('sales', 'sales', '#hub:sales:fees', '#hub:sales:fees'), false)
  assert.equal(needsNavigationGuard('settings', 'settings', '#business', '#appearance'), false)
})

if (failed > 0) {
  process.exitCode = 1
}
