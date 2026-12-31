// The row of section tabs may carry the page's own buttons at its right end; without them the row is drawn exactly as it always was.
//
// Run: node tests/hubSectionNavActions.test.ts
import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import React from 'react'
import { createHarness, propsOf, type MemoryNode } from './mountedComponentHarness.ts'

const harness = await createHarness()
after(() => harness.close())

const sections = [{ id: 'customers', label: 'Customers' }, { id: 'suppliers', label: 'Suppliers' }]
const app = { settings: {}, page: 'contacts', t: () => undefined }
const mount = (props: Record<string, unknown>) => harness.mount({
  component: 'components/shared/HubSectionNav.tsx', app, doubles: {},
  props: { sections, active: 'customers', onChange: () => {}, children: React.createElement('main', null, 'list'), ...props },
})
const railOf = (node: MemoryNode): MemoryNode | undefined => [node, ...descendants(node)].find((child) => /hub-section-pills/.test(String(propsOf(child).className ?? '')))
function descendants(node: MemoryNode): MemoryNode[] { return node.children.flatMap((child) => [child, ...descendants(child)]) }
/** The "..." button stays in the row unseen while everything fits; it is not one of the tabs. */
const buttonsOf = (surface: Awaited<ReturnType<typeof mount>>) => surface.findAll((node) => propsOf(node)['data-rail-more'] !== undefined).flatMap(descendants).reduce((rest, unseen) => rest.filter((node) => node !== unseen), surface.findAll((node) => node.tagName === 'BUTTON'))

test('no buttons: the tabs stand directly in the padded row, with nothing around them', async () => {
  const surface = await mount({})
  assert.equal(surface.findAll((node) => propsOf(node)['data-hub-row'] !== undefined || propsOf(node)['data-hub-actions'] !== undefined).length, 0)
  const padded = surface.find((node) => String(propsOf(node).className ?? '') === 'min-w-0 shrink-0 px-3 pt-3 sm:px-4 sm:pt-4', 'the padded row')
  assert.equal(padded.children.length, 2, 'the tabs and the rule below them')
  assert.equal(railOf(padded.children[0]!) !== undefined, true)
  await surface.unmount()
})

test('with buttons: tabs first, then the buttons, in one row where only the tabs give way', async () => {
  let pressed = 0
  const surface = await mount({ actions: React.createElement('button', { type: 'button', onClick: () => { pressed += 1 } }, 'Add') })
  const row = surface.find((node) => propsOf(node)['data-hub-row'] !== undefined, 'the row')
  assert.equal(row.children.length, 2)
  assert.deepEqual(buttonsOf(surface).map((node) => node.textContent), ['Customers', 'Suppliers', 'Add'], 'the keyboard meets the tabs first')
  const classes = (node: MemoryNode) => String(propsOf(node).className).split(' ')
  assert.ok(classes(row).includes('flex') && !classes(row).includes('flex-wrap'), 'the row never becomes two')
  assert.ok(classes(row.children[0]!).includes('min-w-0') && classes(row.children[0]!).includes('flex-1'), 'the tabs scroll in what is left')
  assert.ok(classes(row.children[1]!).includes('shrink-0'), 'the buttons keep their width')
  await surface.click(surface.button('Add'))
  assert.equal(pressed, 1)
  await surface.unmount()
})

test('one section only: no row, so no buttons in it either', async () => {
  const surface = await mount({ sections: sections.slice(0, 1), actions: React.createElement('button', { type: 'button' }, 'Add') })
  assert.equal(buttonsOf(surface).length, 0)
  assert.match(surface.text(), /list/)
  await surface.unmount()
})
