// Loyalty page and sale/contact buttons show only to people the Worker accepts.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { effectivePermissions, isAdminControlUser } from '../src/utils/permissions.ts'

const ts = createRequire(new URL('../../cloudflare/package.json', import.meta.url))('typescript')
const read = (file: string): string => readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const page = read('../src/components/loyalty-points/LoyaltyPointsPage.tsx')
const settingsKeys = read('../../cloudflare/src/lib/settingsAdminKeys.ts')

const admin = { role_code: 'admin', permissions: '{"all":true}' }
const manager = { role_code: 'manager', permissions: '{"settings":true,"contacts":true,"sales":true}' }
const editor = { role_code: 'staff', permissions: '{"customer_portal":true}' }

function compile(source: string): string {
  return ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
}
function load(source: string, name: string, dependencies: Record<string, unknown>) {
  const start = source.indexOf('  async function ' + name + '(')
  assert.ok(start > 0, name)
  const end = source.indexOf('\n  }\n', start)
  const compiled = compile(source.slice(start, end + 4))
  return new Function(...Object.keys(dependencies), `${compiled}; return ${name}`)(...Object.values(dependencies))
}
const keysModule = { exports: {} as { isAdminOnlySettingKey: (key: string) => boolean } }
new Function('module', 'exports', compile(settingsKeys))(keysModule, keysModule.exports)

async function savedBody(user: unknown): Promise<Record<string, string>> {
  let body: Record<string, string> | null = null
  const handleSave = load(page, 'handleSave', {
    beginSingleAction: () => true, finishSingleAction: () => {}, saveInFlightRef: {}, setSaving: () => {},
    saveSettings: async (value: Record<string, string>) => { body = value; return {} },
    settingsSaveSucceeded: () => true, notify: () => {}, copy: (key: string) => key, getErrorMessage: () => '',
    isAdminControlUser, user,
    basis: 'usd', redeemPoints: 100, redeemValueUsd: 1, redeemValueKhr: 4100, rewardPoints: 5,
    form: { loyalty_points_enabled: true, customer_portal_points_per_usd: '1', customer_portal_show_point_value: true, customer_portal_membership_info_text: '' },
  })
  await handleSave()
  assert.ok(body, 'the page saved')
  return body as unknown as Record<string, string>
}

const managerBody = await savedBody(manager)
assert.deepEqual(Object.keys(managerBody).filter(keysModule.exports.isAdminOnlySettingKey), [], 'a manager save carries no administrator-only key')
assert.equal(managerBody.customer_portal_redeem_points, '100', 'the rest of the rules are still saved')
const adminBody = await savedBody(admin)
assert.equal(adminBody.loyalty_points_enabled, 'true', 'an administrator still saves the switch')

// Add points: rendered for administrators only, the same test the Worker applies.
assert.match(page, /\{isAdminControlUser\(user\) \? \(\n\s*<div className="rounded-2xl border border-blue-200[^\n]*\n\s*<div[^\n]*copy\('addPoints'/)
assert.equal((page.match(/onClick=\{handleAwardPoints\}/g) || []).length, 1, 'one award button, inside that block')
assert.equal(isAdminControlUser(manager), false)
assert.equal(isAdminControlUser(admin), true)

// Review queue: the real section rule, run for each kind of user.
const rule = page.match(/const canReviewSubmissions = hasPermission\('customer_portal'\)\n  const visibleSection: LoyaltySection = ([^\n]*)\n  const showLoyaltySection = \(sectionId: Exclude<LoyaltySection, 'all'>\): boolean =>\n    ([^\n]*)\n/)
assert.ok(rule, 'the review section follows customer_portal')
const shows = new Function('loyaltySection', 'canReviewSubmissions', 'sectionId', `const visibleSection = ${rule[1]}; return ${rule[2]}`)
for (const [user, allowed] of [[admin, true], [editor, true], [manager, false]] as const) {
  const can = effectivePermissions(user).hasPermission('customer_portal')
  assert.equal(can, allowed)
  assert.equal(shows('review', can, 'review'), allowed)
  assert.equal(shows('all', can, 'review'), allowed)
  assert.equal(shows('review', can, 'rules'), !allowed, 'a stored Review choice falls back to everything else')
}
assert.match(page, /LOYALTY_SECTION_OPTIONS\.filter\(\(option\) => option\.value !== 'review' \|\| canReviewSubmissions\)/)
assert.match(page, /if \(canReviewSubmissions\) void loadReviewItems\(\)/, 'the queue is not requested without the permission')
assert.match(read('../../cloudflare/src/routes/portal.ts'), /return hasPermission\(user, 'customer_portal'\)/)

// Already matching: add-items, amend and delete-contact follow the same action the Worker asks for.
const sales = read('../src/components/sales/Sales.tsx')
assert.match(sales, /onAddItems=\{canAddSaleItems \? handleAddSaleItems : undefined\}/)
assert.match(sales, /const canAddSaleItems = can\('sales', 'add_items'\)/)
assert.match(sales, /const canAmendSales = can\('sales', 'amend'\)/)
for (const tab of ['CustomersTab', 'DeliveryTab', 'SuppliersTab']) {
  const source = read(`../src/components/contacts/${tab}.tsx`)
  assert.match(source, /const canDeleteContact = can\('contacts', 'delete'\)/)
  for (const found of source.match(/onDelete=\{[^\n]*?handleDelete/g) || []) assert.match(found, /canDeleteContact (?:&& !customerRowShowsHistory\(\w+\) )?\?/, tab)
}
const reviewer = { permissions: '{"contacts":"review","sales":"view"}' }
assert.equal(effectivePermissions(reviewer).can('contacts', 'delete'), false, 'review tier cannot delete, as on the Worker')
assert.equal(effectivePermissions({ permissions: '{"contacts":true,"contacts:delete":false}' }).can('contacts', 'delete'), false)
assert.equal(effectivePermissions(reviewer).can('sales', 'add_items'), false)
assert.equal(effectivePermissions(reviewer).can('sales', 'amend'), false)

console.log('PASS loyalty permission buttons: save body, add points, review queue, sale and contact actions')
