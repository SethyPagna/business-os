// A Khmer screen of Contacts shows no fixed English: every key the page asks for is in both packs, and the headings, the lines and
// the notices that were typed into the code go through the packs.
//
// Run: node tests/contactKhmerWords.test.ts
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { createHarness } from './mountedComponentHarness.ts'

const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')
const en = JSON.parse(read('lang/en.json')) as Record<string, string>
const km = JSON.parse(read('lang/km.json')) as Record<string, string>
const files = readdirSync(new URL('../src/components/contacts', import.meta.url)).filter((file) => /\.tsx?$/.test(file))

const missing = new Set<string>()
for (const file of files) {
  for (const [, key] of read(`components/contacts/${file}`).matchAll(/(?:\bt\??\.?\(\s*|\btr\(\s*(?:t\s*,\s*)?)'([A-Za-z0-9_]+)'/g)) {
    if (!Object.hasOwn(en, key) || !Object.hasOwn(km, key)) missing.add(`${file}: ${key}`)
  }
}
assert.deepEqual([...missing], [], 'every key Contacts asks for is in both packs')

const source = files.map((file) => read(`components/contacts/${file}`)).join('\n')
for (const fixed of [/'Membership', /, /\['Membership',/, /'Options'\]/, /`Opt \$\{/, />Up to \{/, /\['Contact Options',/, /`Deleted \$\{/, /already exists\. Use Conflicts/, /aria-label="Clear selection"/]) {
  assert.doesNotMatch(source, fixed, `typed-in English: ${fixed}`)
}

const USER = { id: 7, organization_id: 1, name: 'Owner', role_code: 'admin' }
const harness = await createHarness({ localStorage: { businessos_user: JSON.stringify(USER) } })
try {
  const surface = await harness.mount({
    component: 'components/contacts/CustomersTab.tsx', exportName: 'CustomersTab',
    props: { t: (key: string) => km[key] ?? key, notify: () => {}, active: true },
    app: { t: (key: string) => km[key] ?? key, notify: () => {}, user: { ...USER, role_permissions: { all: true } }, authReady: true, page: 'contacts', settings: {}, language: 'km', can: () => true, hasPermission: () => true, getPermissionTier: () => 'full', fmtUSD: (v: unknown) => `$${v}`, fmtKHR: (v: unknown) => `${v}`, usdSymbol: '$', khrSymbol: 'R', exchangeRate: 4100, canWriteToServer: true, navigateTo: () => {} },
    doubles: { 'api/contactReadTransport.ts': { getCustomers: async () => ({ items: [{ id: 1, name: 'Dara', address: '[{"name":"x","phone":"012"}]', created_at: '2026-12-20 03:00:00' }], total: 1 }) } },
  })
  await surface.settle()
  const headings = surface.findAll((n) => n.tagName === 'TH' && n.getAttribute('data-column') !== null).map((n) => n.textContent.trim())
  assert.ok(headings.length >= 7)
  assert.deepEqual(headings.filter((text) => /[A-Za-z]{2,}/.test(text)), [], 'headings read in Khmer')
  assert.doesNotMatch(surface.text(), /Opt 1|Membership|Options/)
  await surface.unmount()
} finally {
  await harness.close()
}
console.log('contactKhmerWords: all checks passed')
