// Owner A230 (26 Dec): every staff pager is a rectangle no wider than its content, with the words Back and
// Next, no pill inside it and no white band behind it. The public shop's `centered` pager is left alone.
//
// Run: node tests/pagerRectangle.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { compactPager, elements, language } from '../e2e/support/compactPagerFixture.ts'

const variants: Array<[string, Record<string, unknown>]> = [
  ['default', { compact: false }],
  ['compact', {}],
  ['compactPageInput', { compactPageInput: true }],
  ['range', { rangeAsPageSize: true }],
  ['rangeCentered', { rangeAsPageSize: true, compactCentered: true }],
]
const read = (file: string) => fs.readFileSync(new URL(`../src/components/${file}`, import.meta.url), 'utf8')
const pack = language('en')
const classOf = (node: any) => String(node.props.className || '')

for (const [name, props] of variants) {
  test(`${name}: rectangle, fits its content, no band and no pill`, () => {
    const nodes = elements(compactPager({ ...props, t: (key: string) => pack[key] }))
    for (const node of nodes) assert.doesNotMatch(classOf(node), /rounded-(?:[lr]-)?full/, `no pill: ${classOf(node)}`)
    const painted = nodes.filter((node) => /(^| )(bg-white|shadow-sm|border-slate-\d+)/.test(classOf(node)) && node.type !== 'button')
    assert.equal(painted.length, 1, `exactly one painted box, got ${painted.map(classOf).join(' | ')}`)
    assert.match(classOf(painted[0]), /(^| )w-fit( |$)/, 'the painted box is only as wide as its content')
    assert.match(classOf(painted[0]), /(^| )rounded-lg( |$)/)
    for (const node of nodes.filter((entry) => entry.props['data-pager-range'] !== undefined)) {
      assert.doesNotMatch(classOf(node), /(^| )(bg-|border|rounded)/, 'the item range is plain text')
    }
  })
}

test('no page puts a card behind a pager', () => {
  assert.doesNotMatch(read('files/FilesPage.tsx'), /className="card [^"]*">(?:<TopPager>)?\{(?:<TopPager>)?pager\}/)
})

test('the closed-tasks pager says Back and Next in a rectangle no wider than its content', () => {
  const source = read('inventory/InventoryCheckTasksPager.tsx')
  assert.match(source, /label\(t, 'back', 'Back'\)/)
  assert.doesNotMatch(source, /'previous'/)
  assert.match(source, /w-fit[^"'`]*rounded-lg/)
  assert.doesNotMatch(source, /justify-between/)
})

test('no staff screen uses the public shop pager', () => {
  assert.doesNotMatch(read('products/SelectedConflictMergeReviewModal.tsx'), /layout="centered"/)
})
