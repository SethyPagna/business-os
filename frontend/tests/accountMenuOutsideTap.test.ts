// The account menu of the phone's top bar: a tap anywhere beside it closes it and presses nothing else.
// The bar is moved with a transform, so a "full screen" layer drawn inside the bar is only as big as the bar: a tap on the page below left the menu open and
// pressed what lay there. The page needs a layer of its own, outside the bar, under it (z-50) and over the page menu (z-40).
import assert from 'node:assert/strict'
import { createHarness, propsOf, type MemoryNode } from './mountedComponentHarness.ts'

const harness = await createHarness()
const app: Record<string, unknown> = {
  page: 'products', user: { id: 1, name: 'Admin', role_name: 'Administrator' }, settings: { language: 'en' },
  t: (key: string) => ({ account: 'Account', profile: 'Profile' } as Record<string, string>)[key] || key,
  navigateTo: () => {}, logout: () => {}, notify: () => {}, hasPermission: () => false, getPermissionTier: () => 'none', can: () => false, canAccessPage: () => false, syncUrl: window.location.origin,
}
;(window as unknown as { api: unknown }).api = { getSyncServerUrl: () => window.location.origin }
const sidebar = await harness.mount({ component: 'components/navigation/Sidebar.tsx', props: { showQuickPreferences: false }, app, doubles: {} })
const classes = (node: MemoryNode) => String(propsOf(node).className || '')
const insideBar = (node: MemoryNode): boolean => { for (let at: MemoryNode | null = node; at; at = at.parentElement) if (at.tagName === 'HEADER') return true; return false }
const layers = () => sidebar.findAll(node => /\bfixed inset-0\b/.test(classes(node)))
const menuOpen = () => sidebar.findAll(node => propsOf(node)['data-bos-profile-action'] === 'true').length > 0
const barButton = () => sidebar.findAll(node => node.tagName === 'BUTTON' && propsOf(node)['aria-label'] === 'Account').find(insideBar)!

try {
  const bar = sidebar.findAll(node => node.tagName === 'HEADER').at(-1)!
  assert.match(classes(bar), /\bfixed\b.*\bz-50\b.*\btranslate-y-0\b/, 'control: the bar is fixed, moved with a transform, and at z-50')
  assert.equal(layers().length, 0, 'control: no layer while the menu is closed')
  for (const where of ['page', 'bar'] as const) {
    await sidebar.click(barButton())
    assert.ok(menuOpen(), 'control: the menu is open')
    const layer = layers().find(node => insideBar(node) === (where === 'bar'))
    assert.ok(layer, `a tap on the ${where} beside the menu meets a layer`)
    if (where === 'page') {
      const z = Number(/\bz-\[?(\d+)\]?/.exec(classes(layer))?.[1])
      assert.ok(z > 40 && z < 50, `over the page and its menu, under the bar (${z})`)
      assert.match(classes(layer), /\bmd:hidden\b/, 'the PC layout opens the same menu inside the side menu: no layer there')
    }
    await sidebar.click(layer)
    assert.ok(!menuOpen(), `that tap on the ${where} closes the menu`)
    assert.equal(layers().length, 0, 'and the layers go with it')
  }
  console.log('PASS a tap beside the open account menu closes it, on the page and on the bar')
} finally { await harness.close() }
