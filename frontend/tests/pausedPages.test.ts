// Near the daily limit Inventory and Files pause. Each says until when: trying again helps nobody, and the files are not gone.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness } from './mountedComponentHarness.ts'

const packs = Object.fromEntries(['en', 'km'].map((name) => [name, JSON.parse(readFileSync(new URL(`../src/lang/${name}.json`, import.meta.url), 'utf8')) as Record<string, string>]))
const USER = { id: 7, organization_id: 1, name: 'Owner', role_code: 'admin', permissions: { all: true } }
const harness = await createHarness({ localStorage: { businessos_user: JSON.stringify(USER) } })
const PAUSED = Object.assign(new Error('Paused until 07:00'), { status: 429, code: 'read_budget_reserved', pausedUntilText: '07:00' })
const PAGES = [
  { component: 'components/inventory/InventoryChecksPage.tsx', page: 'inventory', read: ['api/inventoryChecksTransport.ts', 'readInventoryCheckList', 'readInventoryCheckProducts'], wrong: 'inventory_check_load_failed' },
  { component: 'components/files/FilesPage.tsx', page: 'files', read: ['api/fileTransport.ts', 'getFiles'], wrong: 'no_files_yet' },
] as const

async function shown(one: typeof PAGES[number], language: string, failure: Error): Promise<string> {
  const surface = await harness.mount({
    component: one.component, props: {}, app: {
      t: (key: string) => packs[language][key] ?? key, notify() {}, user: USER, authReady: true, canWriteToServer: true, page: one.page, settings: { language }, language, navigateTo() {},
      can: () => true, hasPermission: () => true, hasFeature: () => true, getPermissionTier: () => 'full', AccessDenied: () => 'Access denied',
    },
    doubles: { [one.read[0]]: Object.fromEntries(one.read.slice(1).map((name) => [name, async () => { throw failure }])), 'api/actionHistoryTransport.ts': { getActionHistory: async () => ({ items: [] }) } },
  })
  await surface.settle()
  const text = surface.text()
  await surface.unmount()
  return text
}

try {
  for (const one of PAGES) {
    for (const language of ['en', 'km']) {
      const text = await shown(one, language, PAUSED), words = packs[language]
      assert.ok(text.includes(words.read_budget_paused.replace('{time}', '07:00')), `${one.page} ${language} says until when: ${text.slice(0, 300)}`)
      assert.ok(!text.includes(words[one.wrong].split(/[.។]/)[0]), `${one.page} ${language} does not say "${words[one.wrong]}"`)
    }
    console.log(`PASS ${one.page}`)
  }
  assert.ok((await shown(PAGES[0], 'en', new Error('synthetic'))).includes('Inventory not loaded'), 'a real failure is still said')
  const files = await shown(PAGES[1], 'en', new Error('synthetic'))
  assert.ok(files.includes('synthetic') && !files.includes(packs.en.no_files_yet), 'files that could not be read are not "no files" either')
  console.log('PASS a real failure')
} finally { await harness.close() }
