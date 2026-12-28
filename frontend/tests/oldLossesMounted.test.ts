// The window for old removals nobody sorted (owner, A263): one tap per text, for an administrator, and only the group is written.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness, type MountedSurface } from './mountedComponentHarness.ts'

const pack = (name: string) => JSON.parse(readFileSync(new URL(`../src/lang/${name}.json`, import.meta.url), 'utf8')) as Record<string, string>
const en = pack('en')
const LIST = [
  { text: 'broken box', rows: 3, quantity: 5, usd: 40, unvalued_rows: 0, first_at: '2026-09-02 03:00:00', last_at: '2026-11-09 03:00:00' },
  { text: '', rows: 2, quantity: 2, usd: 0, unvalued_rows: 2, first_at: '2026-10-01 03:00:00', last_at: '2026-10-01 05:00:00' },
]
type Call = [string, string, unknown?]
const harness = await createHarness({ observe: ['api/http.ts'] })
async function open(answers: { list?: () => Promise<unknown>; sort?: (body: { text: string; removal_kind: string }) => Promise<unknown>; undo?: () => Promise<unknown> } = {}) {
  const calls: Call[] = []
  const surface = await harness.mount({
    component: 'components/inventory/OldLossesModal.tsx',
    props: { tr: (key: string, fallback?: string) => en[key] ?? fallback ?? key, usdSymbol: '$', onClose() {} },
    app: { user: { id: 1, role_code: 'admin' }, t: (key: string) => en[key] ?? key, notify() {} },
    doubles: { 'api/http.ts': {
      route: (async (_name: string, run: () => Promise<unknown>) => run()) as never,
      apiFetch: (async (method: string, url: string, body?: unknown) => {
        calls.push(body === undefined ? [method, url] : [method, url, structuredClone(body)])
        if (method === 'GET') return answers.list ? answers.list() : { success: true, items: structuredClone(LIST) }
        if (url.includes('/undo')) return answers.undo ? answers.undo() : { success: true }
        return answers.sort ? answers.sort(body as never) : { success: true, done_already: false, text: (body as { text: string }).text, removal_kind: (body as { removal_kind: string }).removal_kind, rows: 3, action_history_id: 77 }
      }) as never,
    } },
  })
  await surface.settle()
  return { surface, calls }
}
const rows = (surface: MountedSurface) => surface.findAll((node) => node.getAttribute('data-old-loss') !== null)
const tap = async (surface: MountedSurface, row: number, label: string) => { await surface.click(surface.button(label, rows(surface)[row])); await surface.settle() }

try {
  {
    const { surface, calls } = await open()
    assert.deepEqual(rows(surface).length, 2)
    const text = rows(surface).map((row) => row.textContent)
    for (const part of ['broken box', '3 records', '5 units', '$40.00', '02/09/2026 – 09/11/2026']) assert.ok(text[0].includes(part), `${part} in ${text[0]}`)
    for (const part of [en.old_losses_no_text, '2 records', '2 without cost', '01/10/2026']) assert.ok(text[1].includes(part), `${part} in ${text[1]}`)
    assert.ok(!text[1].includes(' – '), 'one day is written once')
    await tap(surface, 0, en.stock_kind_broken)
    assert.deepEqual(calls.at(-1), ['POST', '/api/inventory/unsorted-losses', { text: 'broken box', removal_kind: 'broken' }], 'the text and the group, nothing else')
    assert.deepEqual(rows(surface).map((row) => row.getAttribute('data-old-loss')), ['broken', ''], 'the row stays in its place, the next one does not slide under the finger')
    assert.ok(rows(surface)[0].textContent.includes(en.old_losses_sorted.replace('{kind}', en.stock_kind_broken)))
    await assert.rejects(tap(surface, 0, en.stock_kind_lost), /disabled/, 'a second tap changes nothing')
    await tap(surface, 0, en.undo)
    const [method, url, body] = calls.at(-1)!
    assert.deepEqual([method, url, (body as Record<string, unknown>).require_applied, (body as Record<string, unknown>).expected_generation], ['POST', '/api/action-history/77/undo', true, 0])
    assert.equal(rows(surface)[0].getAttribute('data-old-loss'), '', 'after Undo it waits again')
    await tap(surface, 1, en.stock_kind_count)
    assert.deepEqual(calls.at(-1)?.[2], { text: '', removal_kind: 'count' }, 'the records without a text are sorted together')
    await surface.unmount()
    console.log('PASS one tap sorts one text, keeps its place, and can be undone at once')
  }
  {
    // Somebody else was faster: the row shows what he chose, and there is no Undo of his work here.
    const { surface } = await open({ sort: async () => ({ success: true, done_already: true, text: 'broken box', removal_kind: 'lost', rows: 3, action_history_id: 12 }) })
    await tap(surface, 0, en.stock_kind_broken)
    assert.equal(rows(surface)[0].getAttribute('data-old-loss'), 'lost')
    assert.ok(rows(surface)[0].textContent.includes(en.old_losses_already.replace('{kind}', en.stock_kind_lost)))
    assert.ok(!rows(surface)[0].textContent.includes(en.undo))
    await surface.unmount()
    // Refused or not reached: the reason stands in the row and the row can be pressed again.
    let fail = true
    const again = await open({ sort: async (body) => { if (fail) { fail = false; throw new Error('Not reached') } return { success: true, done_already: false, text: body.text, removal_kind: body.removal_kind, rows: 3, action_history_id: 78 } } })
    await tap(again.surface, 0, en.stock_kind_lost)
    assert.ok(rows(again.surface)[0].textContent.includes('Not reached'))
    await tap(again.surface, 0, en.stock_kind_lost)
    assert.equal(rows(again.surface)[0].getAttribute('data-old-loss'), 'lost')
    await again.surface.unmount()
    console.log('PASS what somebody else sorted is shown, and a failed tap can be repeated')
  }
  {
    const empty = await open({ list: async () => ({ success: true, items: [] }) })
    assert.ok(empty.surface.text().includes(en.old_losses_none))
    await empty.surface.unmount()
    // An answer that is no list must never read as "everything is sorted".
    let broken = true
    const failed = await open({ list: async () => { if (broken) { broken = false; return '<html>' } return { success: true, items: structuredClone(LIST) } } })
    assert.ok(failed.surface.text().includes(en.old_losses_failed) && !failed.surface.text().includes(en.old_losses_none))
    await failed.surface.click(failed.surface.button(en.try_again)); await failed.surface.settle()
    assert.equal(rows(failed.surface).length, 2)
    await failed.surface.unmount()
    console.log('PASS an empty list and a failed one are told apart')
  }
} finally { await harness.close() }

// Who gets there: only an administrator, in Inventory. The server refuses everybody else too.
const inventory = readFileSync(new URL('../src/components/inventory/Inventory.tsx', import.meta.url), 'utf8')
assert.match(inventory, /\.\.\.\(isAdmin \? \[\{ label: tr\('old_losses', 'Old losses'\)/)
assert.match(inventory, /\{oldLossesOpen && isAdmin \? \(/)
assert.match(inventory, /\.\.\.\(canAdjustStock \? \[\{ label: tr\('adjust', 'Adjust'\)/, 'and Adjust stands only where the person may adjust')
const server = readFileSync(new URL('../../cloudflare/src/routes/lossSorting.ts', import.meta.url), 'utf8')
assert.match(server, /if \(!isAdminControlUser\(c\.get\('user'\)\)\) return c\.json\([^\n]*403\)/)
console.log('PASS only an administrator reaches it, on the page and on the server')
