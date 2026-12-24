// ICONS pass 1 (owner, 24 Dec 2026): the phone menu shows, for every destination,
// the same icon as the side menu and the hub pages, so the lists cannot drift.
import assert from 'node:assert/strict'
import fs from 'node:fs'

const read = (rel: string) => fs.readFileSync(new URL(`../src/components/${rel}`, import.meta.url), 'utf8')

// Local component name -> icon file name ('ConflictIcon' is the shared alias and stays itself).
function iconNames(source: string): Map<string, string> {
  const names = new Map<string, string>([['ConflictIcon', 'ConflictIcon']])
  for (const match of source.matchAll(/^import (\w+) from 'lucide-react\/dist\/esm\/icons\/([a-z0-9-]+)\.js'/gm)) names.set(match[1], match[2])
  return names
}

function pairs(rel: string, pattern: RegExp, prefix = ''): Map<string, string> {
  const source = read(rel)
  const names = iconNames(source)
  const found = new Map<string, string>()
  for (const match of source.matchAll(pattern)) {
    const icon = names.get(match[2])
    assert.ok(icon, `${rel}: ${match[1]} draws ${match[2]}, which is not an imported icon`)
    found.set(`${prefix}${match[1]}`, icon)
  }
  assert.ok(found.size > 0, `${rel}: no destinations parsed`)
  return found
}

const phone = pairs('navigation/mobileSectionIcons.ts', /^\s*'([a-z_]+:[a-z_]+)': (\w+),$/gm)
const sidebarSource = read('navigation/Sidebar.tsx')
const sidebarBlock = /const ICONS_BY_ID[^{]*\{([\s\S]*?)\n\}/.exec(sidebarSource)
assert.ok(sidebarBlock, 'Sidebar ICONS_BY_ID is present')
const sidebarNames = iconNames(sidebarSource)
const sidebar = new Map([...sidebarBlock[1].matchAll(/^\s*([a-z_]+): (\w+),$/gm)].map((match) => [match[1], sidebarNames.get(match[2]) as string]))

const HUB_ROW = /\bid: '([a-z_]+)', label: [^\n]*?\bicon: (\w+)\b/g
const hubs = new Map<string, string>([
  ...pairs('branches/BranchesHubPage.tsx', HUB_ROW, 'branches:'),
  ...pairs('sales/SalesHubPage.tsx', HUB_ROW, 'sales:'),
  ...pairs('contacts/Contacts.tsx', HUB_ROW, 'contacts:'),
  ...pairs('promotions/PromotionsPage.tsx', HUB_ROW, 'promotions:'),
  ...pairs('utils-settings/SettingsHubPage.tsx', HUB_ROW, 'settings:'),
  ...pairs('review/ReviewLogsPage.tsx', /\bkey: '([a-z_]+)' as const, label: [^\n]*?\bicon: (\w+)\b/g, 'review:'),
])

// Phone destination -> the side menu entry that names the same place.
const SIDE_MENU: Record<string, string> = {
  'branches:overview': 'branches',
  'sales:sales': 'sales',
  'promotions:loyalty': 'loyalty_points',
  'settings:settings': 'settings',
  'settings:users': 'users',
  'settings:backup': 'backup',
  'products:products': 'products',
  'review:review': 'review',
  'review:audit': 'audit_log',
}
// Destinations no other list draws an icon for.
// inventory:products is one view inside Inventory, not the page: Count sessions already holds the page's clipboard (mobileHomeTiles wants distinct tiles).
const PHONE_ONLY = ['inventory:products', 'inventory:sessions','inventory:tasks', 'products:stock_changes', 'products:stock_in_sessions', 'products:duplicates']
// PromotionsPage.tsx was held by another builder in pass 1; remove these two when it follows.
const PENDING_HUB = ['promotions:rules', 'promotions:discounts']

let failures = 0
function runTest(name: string, fn: () => void) {
  try {
    fn()
    console.log(`PASS ${name}`)
  } catch (error) {
    failures++
    console.error(`FAIL ${name}`)
    console.error(String((error as Error).message))
  }
}

runTest('phone menu icons equal the side menu icons', () => {
  const differs = Object.entries(SIDE_MENU)
    .filter(([destination, id]) => phone.get(destination) !== sidebar.get(id))
    .map(([destination, id]) => `${destination}: phone ${phone.get(destination)} / side menu ${sidebar.get(id)}`)
  assert.deepEqual(differs, [])
})

runTest('phone menu icons equal the hub page icons', () => {
  const differs = [...hubs]
    .filter(([destination, icon]) => !PENDING_HUB.includes(destination) && phone.get(destination) !== icon)
    .map(([destination, icon]) => `${destination}: phone ${phone.get(destination)} / hub ${icon}`)
  assert.deepEqual(differs, [])
})

runTest('every phone destination is compared or named as phone only', () => {
  const uncompared = [...phone.keys()].filter((key) => !SIDE_MENU[key] && !hubs.has(key) && !PHONE_ONLY.includes(key))
  assert.deepEqual(uncompared, [])
})

runTest('the side menu never draws one icon for two entries', () => {
  assert.equal(new Set(sidebar.values()).size, sidebar.size, JSON.stringify([...sidebar]))
})

if (failures) {
  console.error(`mobileMenuIconParity: ${failures} failing case(s)`)
  process.exit(1)
}
