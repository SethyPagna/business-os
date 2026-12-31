// Notes > Messages: the Review page's cards and buttons over For me / Mine / All, 30 a page. The REAL queue is mounted.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness, accessibleText, type MountedSurface } from './mountedComponentHarness.ts'
import { getHubDestinations } from '../src/components/shared/hubNavigation.ts'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
const words = JSON.parse(read('../src/lang/en.json')) as Record<string, string>

assert.deepEqual(getHubDestinations('notes', { getPermissionTier: () => 'none', hasPermission: () => false }).map((item) => item.id), ['notes', 'messages'])
console.log('PASS Notes has two tabs for everybody')

const row = {
  id: 41, section: 'fees', action_type: 'delete', entity_type: 'fee', entity_id: 7, payload_json: '{}', summary: 'Delete fee #7: Staff lunch', status: 'open',
  requested_by: 2, requested_by_name: 'Cashier', reviewed_by: null, reviewed_by_name: null, reviewed_at: null, reject_reason: null,
  created_at: '2026-10-13T03:00:00Z', updated_at: '2026-10-13T03:00:00Z',
}
const harness = await createHarness({ observe: ['api/http.ts', 'components/review/messageRequests.ts', 'components/shared/waitingApprovals.ts'] })
const buttons = (surface: MountedSurface, name: string) => surface.findAll((node) => node.tagName === 'BUTTON' && accessibleText(node) === name)

async function mount(tier: 'full' | 'view' | 'none', answer: (scope: string, page: number) => unknown = (_scope, page) => ({ data: [row], has_more: page === 1 }), props: Record<string, unknown> = { messages: true }) {
  const reads: unknown[][] = [], holds: unknown[] = []
  const surface = await harness.mount({
    component: 'components/review/ReviewQueue.tsx', props,
    app: {
      page: 'notes', t: (key: string) => words[key] || '', notify: () => {}, getPermissionTier: (key: string) => key === 'review' ? tier : 'full',
      can: () => true, hasPermission: () => tier === 'full', navigateTo: () => {}, user: { id: 1 },
    },
    doubles: {
      'api/http.ts': { cacheInvalidate: () => {} },
      'components/review/messageRequests.ts': {
        getMessageRequests: async (scope: string, page: number) => { reads.push([scope, page]); return answer(scope, page) },
      },
      'components/shared/waitingApprovals.ts': { useNoApprovalPopups: (where: unknown) => { holds.push(where) } },
      'api/reviewQueueTransport.ts': {
        getPendingActions: async () => { if (props.messages) throw new Error('the whole queue is not read here'); return { data: [row] } },
      },
    },
  })
  return { surface, reads, holds }
}

try {
  const full = await mount('full')
  assert.deepEqual(full.reads, [['for_me', 1]])
  for (const name of [words.messages_for_me, words.messages_mine, words.all]) assert.equal(buttons(full.surface, name).length, 1, name)
  assert.equal(buttons(full.surface, words.approve).length, 1)
  assert.equal(buttons(full.surface, words.reject).length, 1)
  await full.surface.click(buttons(full.surface, words.next)[0])
  assert.deepEqual(full.reads.at(-1), ['for_me', 2])
  assert.equal(buttons(full.surface, words.next)[0].getAttribute('disabled') !== null, true)
  await full.surface.click(buttons(full.surface, words.messages_mine)[0])
  assert.deepEqual(full.reads.at(-1), ['mine', 1], 'another chip starts at the first page')
  console.log('PASS a reviewer starts on For me, pages, and answers with the Review page buttons')

  await full.surface.unmount()

  const page30 = Array.from({ length: 30 }, (_, index) => ({ ...row, id: 100 + index }))
  const whole = await mount('full', (_scope, page) => ({ data: page30, has_more: page === 1 }))
  assert.equal(buttons(whole.surface, words.next).length, 2, 'above and below the list')
  assert.ok(buttons(whole.surface, words.next).every((button) => button.getAttribute('disabled') === null))
  assert.equal(whole.surface.findAll((node) => node.tagName === 'INPUT').length, 0, 'no page number to type: an empty page far away would be read back one by one')
  await whole.surface.click(buttons(whole.surface, words.next)[1])
  assert.deepEqual(whole.reads.at(-1), ['for_me', 2])
  assert.ok(buttons(whole.surface, words.next).every((button) => button.getAttribute('disabled') !== null), 'a full last page offers no empty one')
  await whole.surface.click(buttons(whole.surface, words.back)[0])
  assert.deepEqual(whole.reads.at(-1), ['for_me', 1])
  await whole.surface.unmount()
  const single = await mount('full', () => ({ data: page30, has_more: false }))
  assert.equal(buttons(single.surface, words.next).length, 0, 'one page needs no page buttons')
  await single.surface.unmount()
  console.log('PASS a full last page offers no empty one, and one page shows no page buttons')

  let left = 1
  const last = await mount('full', (_scope, page) => page === 1 ? { data: [row], has_more: left > 0 } : { data: left > 0 ? [row] : [], has_more: false })
  assert.equal(last.holds.at(-1), 'notes', 'the newest requests stand on the page: no pop-up lies over them')
  left = 0
  await last.surface.click(buttons(last.surface, words.next)[0])
  assert.deepEqual(last.reads.slice(-2), [['for_me', 2], ['for_me', 1]], 'a page that has become empty goes back to the one before')
  await last.surface.click(buttons(last.surface, words.messages_mine)[0])
  assert.equal(last.holds.at(-1), null, 'a new request does not stand under Mine: its pop-up comes')
  await last.surface.unmount()
  const review = await mount('full', undefined, {})
  assert.equal(review.holds.at(-1), 'review')
  await review.surface.unmount()
  console.log('PASS an empty later page goes back, and pop-ups stay away only where the request stands')

  const slow: Array<(value: unknown) => void> = []
  const quick = await mount('full', (scope) => scope === 'all' ? new Promise((resolve) => { slow.push(resolve) }) : { data: [row], has_more: false })
  await quick.surface.click(buttons(quick.surface, words.all)[0])
  assert.equal(buttons(quick.surface, words.approve).length, 0, 'the rows of the chip before do not stand under the new one')
  await quick.surface.unmount()
  console.log('PASS another chip shows its own rows only')

  const viewer = await mount('view')
  assert.deepEqual(viewer.reads, [['all', 1]])
  assert.equal(buttons(viewer.surface, words.messages_for_me).length, 0)
  assert.equal(buttons(viewer.surface, words.approve).length, 0)
  console.log('PASS a view-only reviewer has no For me and no answers')

  await viewer.surface.unmount()
  const cashier = await mount('none')
  assert.deepEqual(cashier.reads, [['mine', 1]])
  for (const name of [words.messages_for_me, words.messages_mine, words.all, words.approve, words.reject]) assert.equal(buttons(cashier.surface, name).length, 0, name)
  console.log('PASS without the review right there is Mine only and no chips')
} finally {
  await harness.close()
}
