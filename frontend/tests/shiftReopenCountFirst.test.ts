import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { accessibleText, createHarness, propsOf } from './mountedComponentHarness.ts'

// A shift ended with "Closing cash" blank cannot be reopened until it is counted. The Reopen window of the till and of
// New return asks for that count itself: it is saved on the closed shift first, then the shift is reopened from it.

const en = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const t = (key: string) => en[key] ?? key

const closed = {
  id: 42, branch_id: 1, user_name: 'sokha', revision: 2, opening_float_usd: null, opening_float_khr: 40000, opening_note: 'float',
  closed_at: '2026-10-14T05:10:00.000Z', closing_counted_usd: null, closing_counted_khr: null, closing_note: 'end',
  cancelled_at: null, capabilities: { can_reopen: true },
}

const harness = await createHarness()
const calls: Array<[string, Record<string, unknown>]> = []
const page = await harness.mount({
  component: 'components/shifts/CashShiftNote.tsx',
  props: {
    gate: { kind: 'block', shiftState: 'closed', action: 'reopen', openerName: 'sokha' },
    state: { shift: closed }, branchId: 1,
  },
  app: { t, language: 'en', user: { id: 7 }, settings: {}, notify: () => {} },
  doubles: {
    'api/shiftTransport.ts': {
      amendShift: async (...args: unknown[]) => {
        const input = args[1] as Record<string, unknown>
        calls.push(['amend', input])
        return { shift: { ...closed, revision: 3, closing_counted_usd: input.closingCountedUsd, closing_counted_khr: input.closingCountedKhr } }
      },
      reopenShift: async (...args: unknown[]) => {
        calls.push(['reopen', args[1] as Record<string, unknown>])
        return { shift: { ...closed, id: 43, closed_at: null } }
      },
    },
  },
})

try {
  await page.click(page.button(en.shift_action_reopen))
  const submit = () => page.findAll((node) => node.tagName === 'BUTTON' && accessibleText(node).includes(en.shift_action_reopen)).at(-1)!
  const khr = () => page.find((node) => node.tagName === 'INPUT' && node.getAttribute('aria-label') === en.shift_counted_khr, 'the closing riel box')
  await page.type(page.find((node) => node.tagName === 'TEXTAREA', 'the reason box'), 'A sale after the close')
  assert.equal(propsOf(submit()).disabled, true, 'a blank count is not 0: nothing is sent')
  assert.ok(page.text().includes(en.shift_count_needed))
  await page.type(khr(), '50000')
  assert.equal(propsOf(submit()).disabled, false)
  await page.click(submit())
  assert.deepEqual(calls.map(([name]) => name), ['amend', 'reopen'])
  const [, amend] = calls[0]
  assert.equal(amend.closingCountedKhr, 50000)
  assert.equal(amend.closingCountedUsd, null, 'the untyped currency stays unknown')
  assert.equal(amend.openingFloatKhr, 40000, 'the opening cash is sent as stored')
  assert.equal(amend.openingNote, 'float')
  assert.equal(amend.closingNote, 'end')
  assert.equal(amend.closedAtUnchanged, true)
  assert.equal(calls[1][1].expectedRevision, 3)
  assert.equal(calls[1][1].openingFloatKhr, 50000)
  console.log('PASS the reopen window counts an uncounted drawer, then reopens from it')
} finally {
  await page.unmount()
  await harness.close()
}
