import assert from 'node:assert/strict'
import { act } from 'react'
import { createTasksWorld, open, pack, viewerUser, type Surface } from './inventoryCheckTasksWorld.ts'
import { forgetDeviceDrafts } from './inventoryCheckDeviceDrafts.ts'

// Release 43, P3: the pager was taken off the screen while the next page loaded, so the keyboard focus was lost with it. A page step keeps the same buttons.
const world = await createTasksWorld({ branches: [{ id: 1, name: 'Main' }], products: 45 })
const words = pack('en')
world.user = viewerUser('admin')
const next = (surface: Surface) => surface.findAll(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === words.next)
const firstRow = (surface: Surface) => surface.findAll(node => node.getAttribute('data-inventory-check-row') !== null)[0]?.getAttribute('data-inventory-check-row')

{
  forgetDeviceDrafts(); open('products')
  const surface = await world.mount()
  const button = next(surface)[0]
  assert.ok(button, 'the list has a second page')
  let release: () => void = () => {}
  world.holdList = new Promise<void>(resolve => { release = resolve })
  await surface.click(button)
  assert.ok(next(surface).includes(button), 'while page 2 loads, the same Next button is still on screen')
  await act(async () => { release(); world.holdList = null; await new Promise(resolve => setTimeout(resolve, 40)) })
  assert.equal(firstRow(surface), '21', 'page 2 arrived')
  assert.ok(next(surface).includes(button), 'and it is still the same button')
  await surface.unmount()
}

forgetDeviceDrafts()
await world.harness.close()
console.log('inventoryCheckPagerHeld passed: the pager stays, with the same buttons, while a page loads')
