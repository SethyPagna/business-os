// The column "..." sits beside the close button (or at the right of the report title), and export is the download
// arrow with its word, drawn once (owner, 24 Dec).
// Run: node tests/reportColumnsPlace.test.ts
import assert from 'node:assert/strict'
import { ACCOUNTS, closeButtons, inside, isDialog, listItems, nameOf, openReports, packs } from './reportsMountedKit.ts'
import type { MemoryNode, MountedSurface } from './mountedComponentHarness.ts'

const en = packs.en
const buttons = (surface: MountedSurface) => surface.findAll((node) => node.tagName === 'BUTTON')
const chooser = (surface: MountedSurface) => buttons(surface).filter((node) => node.getAttribute('title') === en.columns)
const exportButtons = (surface: MountedSurface) => buttons(surface).filter((node) => node.className.includes('reports-export-trigger'))
const holds = (ancestor: MemoryNode, node: MemoryNode) => inside(node, (parent) => parent === ancestor)

const { harness, surface } = await openReports(ACCOUNTS[0], 800)
try {
  await surface.click(listItems(surface).find((node) => nameOf(node) === en.products)!)
  const header = closeButtons(surface)[0].parentNode!
  assert.equal(chooser(surface).length, 1, 'one column menu')
  assert.ok(holds(header, chooser(surface)[0]), 'the column menu is in the window header, beside the close button')
  const inDialog = exportButtons(surface).filter((node) => inside(node, isDialog))
  assert.equal(inDialog.length, 1, 'the window has one export button')
  assert.equal(nameOf(inDialog[0]), en.export, 'export is the download arrow with its word')
  assert.ok(holds(header, inDialog[0]), 'export is in the window header')
  const order = header.querySelectorAll('button')
  assert.ok(order.indexOf(inDialog[0]) < order.indexOf(chooser(surface)[0]) && order.indexOf(chooser(surface)[0]) < order.indexOf(closeButtons(surface)[0]), 'order: title, export, "...", close')
} finally {
  await harness.close()
}

// No export permission: no export button anywhere.
{
  const off = await openReports(ACCOUNTS[2], 800)
  try {
    assert.equal(exportButtons(off.surface).length, 0, 'no export on the Overview')
    await off.surface.click(listItems(off.surface).find((node) => nameOf(node) === en.products)!)
    assert.equal(exportButtons(off.surface).length, 0, 'no export in the window')
    assert.equal(chooser(off.surface).length, 1, 'the column menu stays')
  } finally {
    await off.harness.close()
  }
}

console.log('PASS the column menu sits beside close and export is drawn once with its word')
