// The receipt's small-screen action list (owner, Dec 23 2026: the print options went out of bounds on small
// screens). What the row has no room for is one line each in the More list (receiptToolbarFold.ts).
//
// ActionList and ActionListMenu run here against stand-in React hooks, so a tap, a key and the close
// are exercised on the real handlers. Positioning, Escape and the outside tap belong to PortalMenu.
//
// Run: node tests/receiptActionMenu.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { transformSync } from 'esbuild'

const nodeRequire = createRequire(import.meta.url)
const read = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8')

type Node = { type: any; props: Record<string, any>; ref?: any }
const refs: Array<{ current: any }> = []
const reactShim = {
  forwardRef: (render: unknown) => Object.assign(() => null, { render }),
  useRef: (value: unknown) => { const ref = { current: value }; refs.push(ref); return ref },
  useCallback: (callback: unknown) => callback,
  useEffect: () => {},
}
const LazyPortalMenu = () => null

function load(): any {
  const code = transformSync(read('../src/components/receipt/ActionListMenu.tsx'), { loader: 'tsx', format: 'cjs', jsx: 'automatic' }).code
  const mod = { exports: {} as Record<string, unknown> }
  const shim = (id: string): unknown => {
    if (id === 'react') return reactShim
    if (id.includes('lucide-react')) return { __esModule: true, default: () => null }
    if (id.includes('LazyPortalMenu')) return { __esModule: true, default: LazyPortalMenu }
    return nodeRequire(id)
  }
  new Function('require', 'module', 'exports', code)(shim, mod, mod.exports)
  return mod.exports
}
const { default: ActionListMenu, ActionList } = load()

function all(node: unknown, match: (element: Node) => boolean, found: Node[] = []): Node[] {
  if (Array.isArray(node)) node.forEach((child) => all(child, match, found))
  else if (node && typeof node === 'object' && 'props' in node) {
    const element = node as Node
    if (match(element)) found.push(element)
    all(element.props.children, match, found)
  }
  return found
}
const buttons = (tree: unknown) => all(tree, (element) => element.type === 'button')

const calls: string[] = []
const groups = [
  { items: [{ label: 'PDF', onSelect: () => calls.push('pdf') }] },
  { heading: 'Language', items: [{ label: 'English', checked: true, onSelect: () => calls.push('en') }, { label: 'Khmer', checked: false, onSelect: () => calls.push('km') }] },
  { items: [{ label: 'Return', disabled: true, note: 'Already returned', onSelect: () => calls.push('return') }] },
]
const list = () => ActionList({ label: 'More', groups, close: () => calls.push('close') })

test('the list is a menu: items, a ticked choice under its heading, and an inert Return with its reason', () => {
  const tree = list()
  assert.equal(tree.props.role, 'menu')
  assert.equal(tree.props['aria-label'], 'More')
  const rows = buttons(tree)
  assert.deepEqual(rows.map((row) => row.props.role), ['menuitem', 'menuitemradio', 'menuitemradio', 'menuitem'])
  assert.deepEqual(rows.map((row) => row.props['aria-checked']), [undefined, true, false, undefined])
  assert.equal(rows[3].props.disabled, true)
  assert.ok(JSON.stringify(rows[3].props.children).includes('Already returned'))
  assert.ok(all(tree, (element) => element.props.role === 'group').some((element) => element.props['aria-label'] === 'Language'))
  for (const row of rows) assert.match(row.props.className, /\bmin-h-11\b/, 'every row is at least 44 px tall')
})

test('after a choice or a close, focus returns to the button unless what the choice opened took it', () => {
  const menu = ActionListMenu({ label: 'More', className: '', groups, children: null })
  const opener = refs.at(-1) as { current: any }
  let returned = 0
  opener.current = { focus: () => { returned += 1 } }
  const body = { closest: () => null }
  const inList = { closest: (selector: string) => (selector === '[data-portal-menu-content]' ? {} : null) }
  const inPanel = { closest: () => null }
  ;(globalThis as any).window = { requestAnimationFrame: (fn: () => void) => { fn(); return 1 } }
  const after = (activeElement: unknown, close: () => void): number => {
    ;(globalThis as any).document = { body, activeElement }
    returned = 0
    close()
    return returned
  }
  const choose = () => menu.props.content({ closeMenu: () => {}, open: true }).props.close()
  for (const close of [choose, () => menu.props.onOpenChange(false)]) {
    assert.equal(after(body, close), 1, 'focus left on the page goes back to the button')
    assert.equal(after(inList, close), 1, 'so does focus still in the closing list')
    assert.equal(after(inPanel, close), 0, 'a panel the choice opened keeps it')
  }
})

test('a tap runs the action inside the tap and then closes the list', () => {
  calls.length = 0
  buttons(list())[0].props.onClick()
  buttons(list())[2].props.onClick()
  assert.deepEqual(calls, ['pdf', 'close', 'km', 'close'])
})

test('arrows, Home and End move between the usable rows, and Tab closes', () => {
  const tree = list()
  const listRef = refs.at(-1) as { current: any }
  const rows = ['a', 'b', 'c'].map((name) => ({ name, focus: () => { focused = name; (globalThis as any).document.activeElement = rows.find((row) => row.name === name) } }))
  let focused = ''
  listRef.current = { querySelectorAll: () => rows }
  ;(globalThis as any).document = { activeElement: rows[0] }
  let prevented = 0
  const press = (key: string) => tree.props.onKeyDown({ key, preventDefault: () => { prevented += 1 } })
  const order: string[] = []
  for (const key of ['ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowUp', 'Home', 'End']) { press(key); order.push(focused) }
  assert.deepEqual(order, ['b', 'c', 'a', 'c', 'a', 'c'])
  calls.length = 0
  press('a')
  assert.deepEqual(calls, [])
  press('Tab')
  assert.deepEqual(calls, ['close'])
  assert.equal(prevented, 7)
  delete (globalThis as any).document
})

test('closing from the list closes the menu and gives focus back to the opener', () => {
  const tree = ActionListMenu({ label: 'More', className: 'x', groups, children: null })
  const openerRef = refs.at(-1) as { current: any }
  assert.equal(tree.type, LazyPortalMenu)
  const opener = tree.props.trigger
  const drawn = opener.type.render({ ...opener.props, 'aria-haspopup': true }, null)
  assert.equal(drawn.props['aria-haspopup'], 'menu', 'the portal trigger clone does not override the menu role')
  assert.equal(drawn.props['aria-label'], 'More')
  const events: string[] = []
  openerRef.current = { focus: () => events.push('focus') }
  ;(globalThis as any).window = { requestAnimationFrame: (run: () => void) => { run(); return 1 } }
  ;(globalThis as any).document = { body: null, activeElement: null }
  const content = tree.props.content({ closeMenu: () => events.push('closed'), open: true })
  content.props.close()
  assert.deepEqual(events, ['closed', 'focus'])
  delete (globalThis as any).window
})

test('a control is in the row or in the list, never both, and every action stays wired', () => {
  const receipt = read('../src/components/receipt/Receipt.tsx')
  const start = receipt.indexOf('<div ref={rowRef} data-receipt-toolbar=""')
  const row = receipt.slice(start, receipt.indexOf("{pdfBusy !== '' ? (", start))
  assert.ok(start > 0 && row.length > 0)
  assert.doesNotMatch(row, /flex-wrap|overflow-x-auto/, 'the row neither wraps nor scrolls')
  assert.doesNotMatch(row.replace(/<span className=\{`flex h-9[^\n]*/, ''), /\bh-(?:6|7|8|9|10)\b/, 'no control under 44 px')
  assert.match(row, /\{level < 3 \? \(\s*<div role="group"/, 'the language is in the row above the phone level')
  assert.match(row, /level === 3 \? \[\{ heading: [^\n]*items: languageChoices/, 'and in More only on a phone')
  assert.match(row, /\{onReturn && level === 0 \? \(/, 'Return is in the row when everything fits')
  assert.match(row, /\{level === 0 \? \(\s*compactSalesReceipt \?/, 'so is PDF')
  assert.match(row, /\{level > 0 \? \(\s*<ActionListMenu\s+label=\{t\?\.\('more'\)/, 'no More when nothing is folded')
  const wiring = receipt.slice(receipt.indexOf('const languageChoices'), receipt.indexOf("{pdfBusy !== '' ? ("))
  for (const call of [
    "exportReceiptPdf('print')", "exportReceiptPdf('print', 'compact')", "exportReceiptPdf('print', 'full')", "exportBothSeparately('print')",
    "exportReceiptPdf('image')", "exportReceiptPdf('image', 'compact')", "exportReceiptPdf('image', 'full')", "exportBothSeparately('image')",
    "exportReceiptPdf('pdf')", "exportReceiptPdf('pdf', 'compact')", "exportReceiptPdf('pdf', 'full')", "exportBothSeparately('pdf')",
    'setLang(option.value)', 'onSelect: onReturn', 'onClick={onReturn}', 'onClick={onClose}',
  ]) assert.ok(wiring.includes(call), `${call} is still wired`)
})

test('the settings preview header keeps the language behind More', () => {
  const settings = read('../src/components/receipt-settings/ReceiptSettings.tsx')
  const sheet = settings.slice(settings.indexOf('{previewOpen && ('), settings.indexOf('<ReceiptPreview', settings.indexOf('{previewOpen && (')))
  assert.match(sheet, /<ActionListMenu\b[\s\S]*setT\('receipt_language', option\.value\)/)
  assert.doesNotMatch(sheet, /<button[^>]*setT\('receipt_language'/)
})
