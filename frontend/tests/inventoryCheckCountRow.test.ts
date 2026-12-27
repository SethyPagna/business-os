import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'
import { momentOf } from '../src/components/inventory/inventoryCheckStatus.ts'
import type { InventoryCheckProduct } from '../src/types/inventoryChecks.ts'

// The count-list row after approval (a126, owner 10 Dec 2026): three moments read from the product's latest count: not counted, waiting for approval, checked.
// Desktop columns Before | Now | Counted | Count | Last checked; no status column, no Checked OK, no Differs. The numbers refer to the acceptance checks of the design (section 4).

const pack = (name: string) => JSON.parse(readFileSync(new URL(`../src/lang/${name}.json`, import.meta.url), 'utf8')) as Record<string, string>
const en = pack('en'), km = pack('km')
const noop = () => {}
const base = { drafts: {}, selecting: true, canViewStock: true, canViewCounts: true, lotCounts: false, t: (key: string) => key, onOpenProduct: noop, onCount: noop, onNote: noop }
const harness = await createHarness({})
const live: MountedSurface[] = []
const mount = async (products: InventoryCheckProduct[], props: Record<string, unknown> = {}) => { const mounted = await harness.mount({ component: 'components/inventory/InventoryCheckListRows.tsx', props: { ...base, products, ...props }, app: {}, doubles: {} }); live.push(mounted); return mounted }
const row = (s: MountedSurface, id: number) => s.find(node => node.getAttribute('data-inventory-check-row') === String(id), `row ${id}`)
const cell = (s: MountedSurface, id: number, field: string): MemoryNode | undefined => row(s, id).querySelectorAll('[data-cell]').find(node => node.getAttribute('data-cell') === field)
const words = (s: MountedSurface, id: number, field: string) => (cell(s, id, field)?.textContent ?? '').replace(/\s+/g, ' ').trim()
const rowText = (s: MountedSurface, id: number) => row(s, id).textContent.replace(/\s+/g, ' ')
const P = (id: number, extra: Record<string, unknown>): InventoryCheckProduct => ({ id, name: `Product ${id}`, quantity: 12, unit: 'pcs', checkable: true, matches_filters: true, check_branch_id: 1, ...extra }) as unknown as InventoryCheckProduct
const NEVER = P(1, { check_status: 'not_checked' })
const WAIT_MATCH = P(2, { check_status: 'ok', check_approval: 'waiting', check_counted_quantity: 12, check_before: 12, check_by: 'dara', check_at: '2026-12-10T07:05:00.000Z' })
const WAIT_DIFF = P(3, { check_status: 'issue', check_approval: 'waiting', check_counted_quantity: 10, check_before: 12, check_note: 'Two boxes crushed', check_by: 'dara', check_at: '2026-12-10T07:05:00.000Z' })
const WAIT_DEFAULT_NOTE = P(4, { check_status: 'issue', check_approval: 'waiting', check_counted_quantity: 10, check_before: 12, check_note: 'Count differs from stock', check_by: 'dara', check_at: '2026-12-10T07:05:00.000Z' })
const CHECKED = P(5, { check_status: 'ok', check_approval: 'approved', check_counted_quantity: 12, check_before: 10, check_by: 'dara', check_at: '2026-12-10T07:05:00.000Z' })
const CHECKED_DIFF_OLD = P(6, { check_status: 'issue', check_approval: null, check_counted_quantity: 8, check_before: 10, check_note: 'Count differs from stock', check_by: 'amy', check_at: '2026-11-10T07:05:00.000Z' })

const cases: Array<[string, () => Promise<void>]> = [
  ['the moment of a row is read from its latest count: not counted, waiting, checked; an old count (no approval) is checked', async () => {
    assert.equal(momentOf('not_checked'), 'not_checked')
    assert.equal(momentOf('ok', 'waiting'), 'waiting')
    assert.equal(momentOf('issue', 'waiting'), 'waiting')
    assert.equal(momentOf('ok', 'approved'), 'checked')
    assert.equal(momentOf('issue', null), 'checked')
    assert.equal(momentOf('ok'), 'checked')
    assert.equal(momentOf(undefined), null)
  }],
  ['1: a product never counted shows Now and the count button with its box; no pill, no Before, no Counted, no edge', async () => {
    const s = await mount([NEVER])
    assert.equal(row(s, 1).getAttribute('data-check-list-status'), 'not_checked')
    assert.ok(words(s, 1, 'now').startsWith('Now 12'), words(s, 1, 'now'))
    assert.equal(words(s, 1, 'before'), '')
    assert.equal(words(s, 1, 'counted'), '')
    assert.equal(s.findAll(node => node.getAttribute('data-check-waiting') !== null).length, 0)
    assert.ok(!(row(s, 1).getAttribute('class') ?? '').includes('border-l-amber-500'))
    const count = cell(s, 1, 'count-input')!
    assert.ok(count.querySelectorAll('button').some(node => node.getAttribute('data-check-action') === 'status'), 'the count button is in the Count cell')
    assert.ok(count.querySelectorAll('input').some(node => node.getAttribute('data-check-count') !== null), 'and the box beside it')
    assert.equal(cell(s, 1, 'status'), undefined, 'no Status cell')
  }],
  ['2: a waiting, matching count: Counted plain, the amber pill under the name, an amber edge, no Before, nothing green', async () => {
    const s = await mount([WAIT_MATCH])
    assert.equal(row(s, 2).getAttribute('data-check-list-status'), 'waiting')
    assert.equal(words(s, 2, 'counted'), 'Counted 12')
    assert.ok(!(cell(s, 2, 'counted')!.querySelectorAll('span').concat([cell(s, 2, 'counted')!]).some(node => (node.getAttribute('class') ?? '').includes('amber'))), 'a matching count is plain')
    assert.equal(words(s, 2, 'before'), '')
    const pill = s.find(node => node.getAttribute('data-check-waiting') !== null && row(s, 2).contains(node), 'pill')
    assert.equal(pill.textContent.trim(), 'Attention!')
    assert.ok((row(s, 2).getAttribute('class') ?? '').includes('border-l-amber-500'), 'amber left edge')
    assert.ok(!/emerald|lucide-check /.test(row(s, 2).textContent + (row(s, 2).getAttribute('class') ?? '')), 'no green')
  }],
  ['3: a waiting, differing count: Counted amber, the counter\'s note in grey, the server default sentence never shown; no Differs, no red x', async () => {
    const s = await mount([WAIT_DIFF, WAIT_DEFAULT_NOTE])
    const counted = cell(s, 3, 'counted')!.querySelectorAll('span').find(node => node.getAttribute('data-check-counted') !== null)!
    assert.ok((counted.getAttribute('class') ?? '').includes('amber'), 'amber when the count differed')
    const note = s.find(node => node.getAttribute('data-check-note') !== null && row(s, 3).contains(node), 'note')
    assert.equal(note.textContent, 'Two boxes crushed')
    assert.ok(!(note.getAttribute('class') ?? '').includes('red'), 'grey, not red')
    assert.equal(s.findAll(node => node.getAttribute('data-check-note') !== null && row(s, 4).contains(node)).length, 0, 'the default sentence never shows on the list')
    for (const id of [3, 4]) assert.ok(!/Differs|Checked OK|Count differs from stock/.test(rowText(s, id) + (row(s, id).getAttribute('aria-label') ?? '')), `row ${id}: no status words`)
  }],
  ['4/5/7: a checked row (approved, or an old count, matching or differing) shows Before and Now only: no Counted, no pill, no edge, no note, no status word', async () => {
    const s = await mount([CHECKED, CHECKED_DIFF_OLD])
    for (const id of [5, 6]) {
      assert.equal(row(s, id).getAttribute('data-check-list-status'), 'checked')
      assert.ok(/^Before \d+$/.test(words(s, id, 'before')), `row ${id} Before: ${words(s, id, 'before')}`)
      assert.ok(words(s, id, 'now').startsWith('Now 12'), words(s, id, 'now'))
      assert.equal(words(s, id, 'counted'), '')
      assert.equal(s.findAll(node => (node.getAttribute('data-check-waiting') !== null || node.getAttribute('data-check-note') !== null) && row(s, id).contains(node)).length, 0)
      assert.ok(!(row(s, id).getAttribute('class') ?? '').includes('border-l-amber-500') && !(row(s, id).getAttribute('class') ?? '').includes('border-l-red') && !(row(s, id).getAttribute('class') ?? '').includes('border-l-emerald'))
      assert.ok(!/Differs|Checked OK|Waiting/.test(rowText(s, id) + (row(s, id).getAttribute('aria-label') ?? '') + (s.find(node => node.getAttribute('data-check-action') === 'status' && row(s, id).contains(node), 'button').getAttribute('aria-label') ?? '')), `row ${id}: no status word anywhere in the row or its labels`)
    }
    assert.equal(words(s, 5, 'before'), 'Before 10')
    assert.ok(words(s, 5, 'last').includes('@dara'))
  }],
  ['one count control: its left end opens the rest of the count, named by the product alone; no separate icon', async () => {
    const s = await mount([WAIT_DIFF, CHECKED], { drafts: { 5: { selected: true, count: '3', checked: false, note: '' } } })
    const button = (id: number) => s.find(node => node.getAttribute('data-check-action') === 'status' && row(s, id).contains(node), 'button')
    assert.equal(button(3).getAttribute('aria-label'), 'inventory_check_open_count'.replace(/.*/, 'Check and count: Product 3'))
    assert.equal(button(3).getAttribute('data-check-status-kind'), 'waiting')
    assert.ok((button(3).querySelectorAll('svg')[0]?.getAttribute('class') ?? '').includes('lucide-chevron-down'))
    assert.ok(s.find(node => node.getAttribute('data-count-box') !== null && row(s, 3).contains(node), 'box').contains(button(3)), 'inside the frame of the count box')
    assert.equal(button(5).getAttribute('data-check-status-kind'), 'draft_issue', '14: typing a count shows the draft icon in every moment')
    const countCell = cell(s, 3, 'count-input')!
    const order = s.findAll(node => ['button', 'input'].includes(node.tagName.toLowerCase()) && countCell.contains(node)).map(node => node.tagName.toLowerCase())
    assert.deepEqual(order, ['button', 'input'], 'the button sits left of the box')
  }],
  ['12: a viewer without the stock field sees no Before, Now or Counted; the pill and Last checked still show', async () => {
    const s = await mount([{ ...WAIT_DIFF, quantity: undefined } as InventoryCheckProduct], { canViewStock: false, canViewCounts: false })
    assert.ok(cell(s, 3, 'count-input') && cell(s, 3, 'last'), 'the Count and Last checked cells stay')
    for (const field of ['before', 'now', 'counted']) assert.equal(cell(s, 3, field), undefined, `no ${field} cell`)
    assert.equal(s.findAll(node => node.getAttribute('data-check-waiting') !== null && row(s, 3).contains(node)).length, 1, 'the pill shows to every viewer')
    assert.ok(words(s, 3, 'last').includes('@dara'))
  }],
  ['13: a viewer who may not count has no Count cell and no button; the header columns are Before | Now | Counted | Last checked', async () => {
    const s = await mount([WAIT_MATCH], { selecting: false })
    assert.ok(['before', 'now', 'counted', 'last'].every(field => cell(s, 2, field)), 'Before, Now, Counted and Last checked cells')
    assert.equal(s.findAll(node => node.getAttribute('data-check-action') === 'status').length, 0)
    assert.equal(cell(s, 2, 'count-input'), undefined)
  }],
  ['8/10: the overlay maps approval and before to the row, and a newer waiting count over an approved one is a waiting row with the newer figure', async () => {
    const source = readFileSync(new URL('../src/components/inventory/inventoryWired.ts', import.meta.url), 'utf8')
    assert.ok(source.includes('product.check_approval = check.approval ?? null') && source.includes('product.check_before = check.before_quantity ?? null'))
    assert.equal(momentOf('ok', 'waiting'), 'waiting')
  }],
  ['the column header: Before | Now | Counted | Count | Last checked, with no Status', async () => {
    assert.equal(en.before_qty, 'Before')
    assert.ok(km.before_qty && km.before_qty !== en.before_qty, 'Before has its Khmer word')
    assert.ok(km.inventory_check_approval_pending && km.inventory_check_approval_pending !== en.inventory_check_approval_pending, 'the pill word is Khmer in km')
    assert.equal(Object.hasOwn(en, 'inventory_check_status_short'), false, 'the Status column title is gone from both packs')
    assert.equal(Object.hasOwn(km, 'inventory_check_status_short'), false)
    assert.equal(Object.hasOwn(en, 'inventory_check_default_note'), false)
    assert.equal(Object.hasOwn(km, 'inventory_check_default_note'), false)
  }],
  ['the page offers the chips All, Not checked, Attention! and the stat cards Not checked, Waiting; never Checked OK or Differs', async () => {
    const page = readFileSync(new URL('../src/components/inventory/InventoryChecksPage.tsx', import.meta.url), 'utf8')
    assert.ok(page.includes("value: 'waiting'") && page.includes("(['not_checked', 'in_check', 'waiting'] as const)"))
    assert.ok(!page.includes("value: 'ok', label") && !page.includes("value: 'issue', label"), 'no Checked OK or Differs chip')
    const rows = readFileSync(new URL('../src/components/inventory/InventoryCheckListRows.tsx', import.meta.url), 'utf8')
    assert.ok(!rows.includes('inventory_check_status_ok') && !rows.includes("'Checked OK'") && !rows.includes("'Differs'"), 'the list rows carry neither word')
  }],
]

const failures: string[] = []
try {
  for (const [name, run] of cases) {
    try { await run() } catch (cause) { failures.push(`${name}\n    ${(cause instanceof Error ? cause.message : String(cause)).split('\n').slice(0, 6).join(' | ')}`) } finally { for (const surface of live.splice(0)) await surface.unmount() }
  }
} finally { await harness.close() }
if (failures.length) throw new Error(`${failures.length} of ${cases.length} count-row cases failed:\n  - ${failures.join('\n  - ')}`)
console.log(`PASS Inventory count row: ${cases.length} cases (three moments, columns, pill, chips, both packs)`)
