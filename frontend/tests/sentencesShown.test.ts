// The shared places a whole text is shown number its sentences when there are several (owner, 25 Dec 2026): confirm dialog, empty state, and the one component itself.
// Run: node tests/sentencesShown.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness, type MountedSurface } from './mountedComponentHarness.ts'

const harness = await createHarness({ numberedSentences: true })
const items = (surface: MountedSurface) => surface.findAll(node => node.getAttribute('role') === 'listitem').map(node => node.textContent)
const app = { t: (key: string) => key }
const two = 'Stock does not change. You can approve it later.'
// The space after the number is real text: a copy reads "1. Stock does not change.", not "1.Stock" or a number on a line of its own.
const numbered = ['1. Stock does not change.', '2. You can approve it later.']
const khmer = 'អ្នកបានរាប់កិច្ចការនេះ។ អ្នកផ្សេងត្រូវអនុម័ត។'

// ---- the component: one sentence as it is, several numbered, anything that is not text untouched ----
{
  const surface = await harness.mount({ component: 'components/shared/Sentences.tsx', props: { text: two }, app, doubles: {} })
  assert.deepEqual(items(surface), numbered)
  assert.equal(surface.findAll(node => node.getAttribute('role') === 'list').length, 1)
  // A screen reader gets the order from the list; a number it can also read would be said twice.
  const numbers = surface.findAll(node => /^\d+\. $/.test(node.textContent ?? '') && node.tagName === 'SPAN')
  assert.deepEqual(numbers.map(node => [node.textContent, node.getAttribute('aria-hidden')]), [['1. ', 'true'], ['2. ', 'true']])
  await surface.render({ text: khmer })
  assert.deepEqual(items(surface), ['1. អ្នកបានរាប់កិច្ចការនេះ។', '2. អ្នកផ្សេងត្រូវអនុម័ត។'])
  await surface.render({ text: 'Stock does not change.' })
  assert.deepEqual(items(surface), [], 'one sentence: no list, no number'); assert.equal(surface.text(), 'Stock does not change.')
  await surface.render({ text: 42 })
  assert.equal(surface.text(), '42')
  await surface.unmount()
}

// ---- the confirm dialog: its message (plain and dangerous) and its note ----
for (const danger of [false, true]) {
  const surface = await harness.mount({ component: 'components/shared/ConfirmDialog.tsx', props: { title: 'Delete?', message: two, note: khmer, danger, onConfirm: () => {}, onClose: () => {} }, app, doubles: {} })
  assert.deepEqual(items(surface), [...numbered, '1. អ្នកបានរាប់កិច្ចការនេះ។', '2. អ្នកផ្សេងត្រូវអនុម័ត។'], `danger=${danger}`)
  await surface.unmount()
}

// ---- the empty state's line ----
{
  const surface = await harness.mount({ component: 'components/shared/kit/EmptyState.tsx', props: { icon: 'i', title: 'Nothing here', text: two }, app, doubles: {} })
  assert.deepEqual(items(surface), numbered)
  await surface.unmount()
}
await harness.close()

// ---- the toast and the hint popover draw their text through the same component ----
const read = (file: string) => readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')
assert.match(read('App.tsx'), /toast\.oneLine \? toast\.message : <Sentences text=\{toast\.message\} \/>/, 'a toast numbers its sentences; a one-line toast stays one line')
assert.match(read('components/shared/InfoHint.tsx'), /children \?\? <Sentences text=\{text\} \/>/, 'a hint numbers its sentences')
console.log('PASS sentences shown')
