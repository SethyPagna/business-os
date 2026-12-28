// Manage reasons: an administrator marks once what a stock reason counts as; everybody else reads it (owner, A274, 28 Dec 2026).
// Run: node tests/stockReasonMarks.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness, propsOf, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'

const [en, km] = ['en', 'km'].map((name) => JSON.parse(readFileSync(new URL(`../src/lang/${name}.json`, import.meta.url), 'utf8')) as Record<string, string>)
type Item = { type: string; label: string; counts_as?: string | null }
const STORED: Item[] = [{ type: 'adjust', label: 'Broken', counts_as: 'broken' }, { type: 'adjust', label: 'Correction', counts_as: 'none' }, { type: 'adjust', label: 'Water damage', counts_as: null }, { type: 'transfer', label: 'Restock shelf' }]
const admin = { id: 1, username: 'fixture', role_code: 'admin' }
const manager = { id: 4, username: 'fixture', role_code: 'staff', role_permissions: { inventory: true, products: true } }

const harness = await createHarness()
async function open(user: object, pack = en) {
  // As the server does it: only an administrator's mark is taken, and a missing one keeps what is stored.
  let stored = structuredClone(STORED)
  const saved: Item[][] = [], notices: string[] = []
  const surface = await harness.mount({
    component: 'components/shared/StockReasonsManagerModal.tsx',
    props: { onClose() {} },
    app: { t: (key: string) => pack[key] ?? key, user, can: () => true, notify: (text: string) => { notices.push(text) } },
    doubles: {
      'api/inventoryTransport.ts': { getInventoryReasons: async () => ({ items: stored }) },
      'api/inventoryWriteTransport.ts': { saveInventoryReasons: async (items: Item[]) => {
        saved.push(structuredClone(items))
        // A marked reason that is gone or has another name: only an administrator's save is taken.
        if (user !== admin && stored.some((entry) => entry.counts_as && !items.some((item) => item.label === entry.label))) throw Object.assign(new Error('The server\'s own words'), { status: 403, code: 'stock_reason_admin_only' })
        stored = items.map(({ type, label, counts_as }) => ({ type, label, ...(type === 'adjust' ? { counts_as: counts_as ?? stored.find((entry) => entry.type === type && entry.label === label)?.counts_as ?? null } : {}) }))
        return { items: stored }
      } },
    },
  })
  await surface.settle()
  return { surface, saved, notices, others: (items: Item[]) => { stored = items } }
}
const rows = (surface: MountedSurface): MemoryNode[] => surface.findAll((node) => node.getAttribute('data-reason-row') !== null)
const row = (surface: MountedSurface, label: string): MemoryNode => rows(surface).find((node) => node.textContent.startsWith(label))!
const changes = (surface: MountedSurface): string[] => rows(surface).flatMap((entry) => surface.findAll((node) => node.tagName === 'BUTTON' && node.parentElement === entry).map((node) => String(node.getAttribute('aria-label'))))
const choice = (surface: MountedSurface, label: string): MemoryNode | undefined => surface.findAll((node) => node.getAttribute('data-app-select-button') !== null && String(node.getAttribute('aria-label')).endsWith(`: ${label}`))[0]

try {
  {
    const { surface, saved, others } = await open(admin)
    assert.equal(changes(surface).length, 6, 'an administrator can rename and delete every one')
    assert.deepEqual(['Broken', 'Correction', 'Water damage'].map((label) => choice(surface, label)?.textContent), [en.stock_kind_broken, en.stock_reason_no_loss, en.stock_reason_not_set], 'what each one counts as, at the end of its row')
    await surface.click(choice(surface, 'Water damage')!)
    assert.deepEqual(surface.findAll((node) => node.getAttribute('role') === 'option').map((node) => [node.textContent, Boolean(propsOf(node).disabled)]),
      [[en.stock_reason_not_set, true], [en.stock_reason_no_loss, false], [en.stock_kind_broken, false], [en.stock_kind_lost, false]])
    // Somebody else marks another reason in the meantime.
    others([{ type: 'adjust', label: 'Broken', counts_as: 'lost' }, ...STORED.slice(1)])
    await surface.click(surface.find((node) => node.getAttribute('data-app-select-option') === 'broken', 'Broken')); await surface.settle()
    assert.deepEqual(saved, [[
      { id: 'adjust:Broken', type: 'adjust', label: 'Broken' }, { id: 'adjust:Correction', type: 'adjust', label: 'Correction' },
      { id: 'adjust:Water damage', type: 'adjust', label: 'Water damage', counts_as: 'broken' }, { id: 'transfer:Restock shelf', type: 'transfer', label: 'Restock shelf' },
    ]], 'one save, and only this reason carries its mark')
    assert.deepEqual([choice(surface, 'Water damage')?.textContent, choice(surface, 'Broken')?.textContent], [en.stock_kind_broken, en.stock_kind_lost], 'the other one\'s mark stands')
    await surface.type(surface.find((node) => node.tagName === 'INPUT' && node.getAttribute('aria-label') === en.new_reason_placeholder, 'the new reason'), 'Sample given')
    await surface.click(surface.button(en.add)); await surface.settle()
    assert.deepEqual([saved.at(-1)!.some((item) => 'counts_as' in item), choice(surface, 'Sample given')?.textContent], [false, en.stock_reason_not_set], 'a new reason is not marked by itself')
    await surface.click(surface.button(en.transfer)); await surface.settle()
    assert.deepEqual([rows(surface).length, choice(surface, 'Restock shelf')], [1, undefined], 'only stock reasons have it')
    await surface.unmount()
  }
  {
    const { surface, notices, others } = await open(manager)
    assert.equal(surface.findAll((node) => node.getAttribute('data-app-select-button') !== null).length, 0, 'nobody else can change it')
    assert.deepEqual(['Broken', 'Correction', 'Water damage'].map((label) => row(surface, label).textContent), [`Broken${en.stock_kind_broken}`, `Correction${en.stock_reason_no_loss}`, 'Water damage'], 'he reads it as a word')
    assert.deepEqual(changes(surface), [`${en.rename} Water damage`, `${en.delete} Water damage`], 'only a reason without a mark can be renamed or deleted')
    // An administrator marks it after this list was read: the server refuses, the sentence says why, and the list shows it as it is now.
    others(STORED.map((entry) => entry.label === 'Water damage' ? { ...entry, counts_as: 'broken' } : entry))
    await surface.click(surface.find((node) => node.getAttribute('aria-label') === `${en.delete} Water damage`, 'the bin')); await surface.settle()
    await surface.click(surface.findAll((node) => node.tagName === 'BUTTON' && node.textContent === en.delete && node.getAttribute('data-reason-tab') === null).at(-1)!); await surface.settle()
    assert.deepEqual(notices, [en.stock_reason_admin_only])
    assert.deepEqual([row(surface, 'Water damage').textContent, changes(surface)], [`Water damage${en.stock_kind_broken}`, []])
    await surface.unmount()
  }
  {
    const { surface } = await open(admin, km)
    assert.ok(row(surface, km.stock_reason_correction).textContent.includes(km.stock_reason_no_loss), 'the first reasons in Khmer')
    await surface.unmount()
  }
  console.log('PASS an administrator marks what a reason counts as, one mark in one save; everybody else reads it')
} finally {
  await harness.close()
}
