import assert from 'node:assert/strict'
import fs from 'node:fs'
import { transformSync } from 'esbuild'
import { fitRailItems, RAIL_FOLD_QUERY } from '../src/components/shared/kit/railFold.ts'
import { neutralPrimitiveChunk } from '../build/chunkBoundaries.ts'

// What a narrow row keeps (owner, 23 Dec 2026: rows go out of bounds on small screens).
const widths = [60, 80, 90, 70, 60]

assert.deepEqual(fitRailItems(widths, 4, 376, -1, 40), [true, true, true, true, true], 'a row that fits folds nothing and needs no "..."')
assert.deepEqual(fitRailItems(widths, 4, 375, -1, 40), [true, true, true, true, false], 'one pixel short: "..." takes its own room first')
assert.deepEqual(fitRailItems(widths, 4, 355, -1, 40), [true, true, true, false, false], 'the chips and the "..." button both have to fit')
assert.deepEqual(fitRailItems(widths, 4, 240, 4, 40), [true, false, false, false, true], 'the open choice stays in the row, in its own place')
assert.deepEqual(fitRailItems(widths, 4, 50, 1, 40), [false, true, false, false, false], 'with no room the open choice is still shown')
assert.deepEqual(fitRailItems([], 4, 0, -1, 40), [], 'an empty row')

// A desktop row is left as it was; only narrower screens fold.
assert.equal(RAIL_FOLD_QUERY, '(max-width: 1023.98px)')

// The fold itself, run with a stub React over a small fake row.
class El {
  nodeType = 1
  tagName: string
  width: number
  attrs: Record<string, string>
  childNodes: Array<El | { nodeType: number; textContent: string }>
  disabled = false
  parentElement: El | null = null
  classList = { contains: () => true }
  constructor(tag: string, width: number, attrs: Record<string, string> = {}, childNodes: El['childNodes'] = []) {
    this.tagName = tag; this.width = width; this.attrs = { ...attrs }; this.childNodes = childNodes
  }
  get children(): El[] { return this.childNodes.filter((node): node is El => node.nodeType === 1) }
  get childElementCount() { return this.children.length }
  get firstElementChild() { return this.children[0] }
  get textContent(): string { return this.childNodes.map((node) => node.textContent).join('') }
  get clientWidth() { return this.width }
  hasAttribute(name: string) { return name in this.attrs }
  getAttribute(name: string) { return name in this.attrs ? this.attrs[name] : null }
  setAttribute(name: string, value: string) { this.attrs[name] = value }
  removeAttribute(name: string) { delete this.attrs[name] }
  getBoundingClientRect() { return { width: this.hasAttribute('data-folded') ? 0 : this.width } }
  querySelectorAll() { return [] }
  contains(node: unknown): boolean { return node === this || this.children.some((child) => child.contains(node)) }
}
const text = (value: string) => ({ nodeType: 3, textContent: value })
const span = (value: string) => new El('SPAN', 0, {}, [text(value)])
const chip = (label: string, width: number, on = false) => new El('BUTTON', width, { 'aria-pressed': String(on) }, [text(label)])
const wrapped = (button: El) => new El('DIV', button.width, {}, [button])
const moreButton = () => new El('DIV', 40, { 'data-folded': '' }, [text('...')])

const source = fs.readFileSync(new URL('../src/components/shared/kit/railFold.ts', import.meta.url), 'utf8')
const slots: any[] = []
let at = 0
let layout = () => {}
let stateChanges = 0
let effects: Array<{ fn: () => unknown; everyDraw: boolean }> = []
const react = {
  useState: (value: any) => { const i = at++; if (!(i in slots)) slots[i] = typeof value === 'function' ? value() : value; return [slots[i], (next: any) => { if (next !== slots[i]) stateChanges += 1; slots[i] = next }] },
  useRef: (value: any) => { const i = at++; if (!(i in slots)) slots[i] = { current: value }; return slots[i] },
  useCallback: (fn: unknown) => fn,
  useEffect: (fn: () => unknown, deps?: unknown[]) => { effects.push({ fn, everyDraw: deps === undefined }) },
  useLayoutEffect: (fn: () => void) => { layout = fn },
}
;(globalThis as any).window = { matchMedia: () => ({ matches: true }), getComputedStyle: () => ({ columnGap: '4px', paddingLeft: '0', paddingRight: '0' }) }
const loaded = { exports: {} as any }
new Function('require', 'module', 'exports', transformSync(source, { loader: 'ts', format: 'cjs' }).code)(() => react, loaded, loaded.exports)

function mount(row: El, more: El) {
  slots.length = 0
  const run = () => { at = 0; const rail = loaded.exports.useRailFold(''); rail.rowRef.current = row; rail.moreRef.current = more; return rail }
  return () => { run(); layout(); return run().hidden as Array<{ label: string; checked?: boolean; element: unknown }> }
}
const inRow = (...items: El[]) => items.filter((item) => !item.hasAttribute('data-folded')).map((item) => item.textContent)

// The open section gains its Refresh button after it was picked from "...": it stays, and the others still fold.
{
  const first = chip('Products', 80, true)
  const last = chip('Conflicts', 80)
  const items = [wrapped(first), wrapped(chip('Stock Changes', 110)), wrapped(chip('Stock-in sessions', 120)), wrapped(last)]
  const more = moreButton()
  const draw = mount(new El('DIV', 320, {}, [...items, more]), more)
  assert.deepEqual(draw().map((item) => item.label), ['Stock-in sessions', 'Conflicts'])
  first.setAttribute('aria-pressed', 'false')
  last.setAttribute('aria-pressed', 'true')
  items[3].childNodes.push(new El('SPAN', 0, { 'data-section-title-action-host': 'products:duplicates' }))
  items[3].width = 124
  const hidden = draw()
  assert.ok(inRow(...items).includes('Conflicts'), 'the open section is in the row')
  assert.deepEqual(hidden.map((item) => item.label), ['Stock Changes', 'Stock-in sessions'], 'the rest fold, and "..." lists them')
  assert.equal(more.hasAttribute('data-folded'), false)
  for (const item of items) assert.equal(item.hasAttribute('data-folded'), hidden.some((entry) => entry.element === item.children[0]), 'nothing is hidden without a row in the list')
}

// A row that stops being foldable shows everything again.
{
  const items = [wrapped(chip('A', 200, true)), wrapped(chip('B', 200))]
  const more = moreButton()
  const draw = mount(new El('DIV', 260, {}, [...items, more]), more)
  assert.equal(draw().length, 1)
  items[1].childNodes.push(span('something else'))
  assert.deepEqual(draw(), [])
  assert.deepEqual(inRow(...items), ['A', 'Bsomething else'])
}

// A count in its own element is kept apart from the words before it in the "..." list.
{
  const badged = (label: string, count: string, attrs: Record<string, string> = {}) => new El('BUTTON', 110, { 'aria-pressed': 'false', ...attrs }, [text(label), span(count)])
  const more = moreButton()
  const counted = new El('BUTTON', 110, { 'aria-pressed': 'false' }, [new El('svg', 0), text('Counted ('), text('3'), text(')')])
  const row = new El('DIV', 150, {}, [chip('All', 100, true), badged('24/12/2026', '15'), badged('23/12/2026', '8', { 'aria-label': '23 Dec, 8 products' }), counted, more])
  assert.deepEqual(mount(row, more)().map((item) => item.label), ['24/12/2026 · 15', '23 Dec, 8 products', 'Counted (3)'])
}

// Several filters on at once (Audit log): each stays while there is room, and "..." shows when one had to fold.
assert.deepEqual(fitRailItems(widths, 4, 240, [1, 4], 40), [false, true, false, false, true], 'both pressed chips stay, before any other')
{
  const items = [chip('All', 100), chip('Dara', 110, true), chip('Sok', 110, true)]
  const more = moreButton()
  const hidden = mount(new El('DIV', 250, {}, [...items, more]), more)()
  assert.deepEqual(inRow(...items), ['Dara'], 'room for one pressed chip')
  assert.deepEqual(hidden.map((item) => [item.label, item.checked]), [['All', false], ['Sok', true]])

  const roomy = [chip('All', 100), chip('Dara', 60, true), chip('Vy', 60), chip('Sok', 60, true)]
  const moreRoomy = moreButton()
  mount(new El('DIV', 180, {}, [...roomy, moreRoomy]), moreRoomy)()
  assert.deepEqual(inRow(...roomy), ['Dara', 'Sok'])

  const src = (file: string) => fs.readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')
  const railMore = src('components/shared/kit/RailMore.tsx')
  assert.match(railMore, /const on = hidden\.filter\(\(item\) => item\.checked\)/)
  assert.match(railMore, /chip-rail-item-on/)
  assert.match(railMore, /t\?\.\('selected'\)/)
  assert.match(src('styles/main.css'), /\.chip-rail-item\.chip-rail-item-on,\s*\.chip-rail-item\[aria-pressed='true'\]/)
  assert.match(src('components/receipt/ActionListMenu.tsx'), /item\.multiple \? 'menuitemcheckbox' : 'menuitemradio'/)
  assert.match(src('components/utils-settings/AuditLog.tsx'), /<ChipRail multiple [^>]*data-audit-scope-chips/)
}

// A tap or Escape meant for a list above the report panel (a select or "...") leaves the panel open. The real two
// handlers of Fold.tsx are run; both lists are portalled to <body>, outside the panel.
{
  const fold = fs.readFileSync(new URL('../src/components/shared/kit/Fold.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  const start = fold.indexOf('const closeIfOutside =')
  const code = transformSync(fold.slice(start, fold.indexOf("document.addEventListener('mousedown'", start)), { loader: 'ts' }).code
  const helper = fs.readFileSync(new URL('../src/components/shared/useDialogKeyboard.ts', import.meta.url), 'utf8')
  const keyboard = { exports: {} as any }
  new Function('require', 'module', 'exports', transformSync(helper, { loader: 'ts', format: 'cjs' }).code)(() => ({}), keyboard, keyboard.exports)

  let openList = ''
  ;(globalThis as any).document = { querySelector: (selector: string) => (openList && selector.includes(openList) ? {} : null) }
  class Node { inside: string; constructor(inside = '') { this.inside = inside } }
  class Element extends Node { closest(selector: string) { return this.inside && selector.includes(this.inside) ? this : null } }
  let closed = 0
  const handlers = new Function('Node', 'Element', 'panelRef', 'anchorRef', 'onCloseRef', 'listOwnsEscape', `${code}\nreturn { closeIfOutside, closeIfEscape }`)(
    Node, Element, { current: { contains: () => false } }, { current: null }, { current: () => { closed += 1 } }, keyboard.exports.listOwnsEscape)

  for (const list of ['data-app-select-menu', 'data-portal-menu-content']) {
    closed = 0
    handlers.closeIfOutside({ target: new Element(list) })
    assert.equal(closed, 0, `a press inside ${list} keeps the panel`)
    openList = list
    handlers.closeIfEscape({ key: 'Escape' })
    assert.equal(closed, 0, `Escape with ${list} open keeps the panel`)
    openList = ''
  }
  handlers.closeIfOutside({ target: new Element() })
  handlers.closeIfEscape({ key: 'Escape' })
  assert.equal(closed, 2, 'a press elsewhere and a plain Escape still close it')
}

// A filter turned off by keyboard can fold the very chip that has focus: focus moves to "...", not to nowhere.
{
  const first = chip('All', 100)
  const last = chip('Sok', 100, true)
  let focused: unknown = last
  const more = moreButton()
  const opener = new El('BUTTON', 40)
  ;(more as any).querySelector = () => ({ focus: () => { focused = opener } })
  ;(globalThis as any).document = { get activeElement() { return focused } }
  const draw = mount(new El('DIV', 250, {}, [first, chip('Dara', 100), last, more]), more)
  draw()
  assert.equal(focused, last, 'a chip that stays in the row keeps focus')
  last.setAttribute('aria-pressed', 'false')
  draw()
  assert.ok(last.hasAttribute('data-folded'))
  assert.equal(focused, opener)
  delete (globalThis as any).document
}

// Each chip is watched for its own size, once: the Refresh button grows a chip without any redraw of the row.
{
  const observed: unknown[] = []
  ;(globalThis as any).ResizeObserver = class { observe(node: unknown) { observed.push(node) } disconnect() {} }
  const items = [chip('A', 50, true)]
  const more = moreButton()
  const row = new El('DIV', 400, {}, [...items, more])
  const draw = mount(row, more)
  // As React commits: every effect after the first draw, only those without a dependency list after that.
  const commit = (first: boolean) => {
    effects = []
    draw()
    const perDraw = effects.length / 2
    for (const effect of effects.slice(perDraw)) if (first || effect.everyDraw) effect.fn()
  }
  commit(true)
  assert.equal(observed.filter((node) => node === items[0]).length, 1)
  const late = chip('B', 50)
  row.childNodes.splice(1, 0, late)
  commit(false)
  commit(false)
  assert.equal(observed.filter((node) => node === late).length, 1, 'a chip that arrives later is watched, once')
  assert.equal(observed.filter((node) => node === items[0]).length, 1)
  delete (globalThis as any).ResizeObserver
}

// The browser reports the size changes a fold made itself. Folding again inside that report is the "ResizeObserver
// loop" error, so: nothing for sizes the fold left, and at most one pass in the next frame for a real change.
{
  let report: (entries: Array<{ target: El }>) => void = () => {}
  const frames: Array<() => void> = []
  ;(globalThis as any).ResizeObserver = class { constructor(callback: typeof report) { report = callback } observe() {} disconnect() {} }
  ;(globalThis as any).window.requestAnimationFrame = (fn: () => void) => frames.push(fn)
  const items = [chip('A', 100, true), chip('B', 100), chip('C', 100)]
  const more = moreButton()
  const row = new El('DIV', 280, {}, [...items, more])
  const draw = mount(row, more)
  const everything = () => [row, ...items, more].map((target) => ({ target }))
  effects = []
  stateChanges = 0
  draw()
  for (const effect of effects.slice(effects.length / 2)) effect.fn()
  draw()
  assert.equal(stateChanges, 1, 'the same widths measured again change no state')
  assert.deepEqual(inRow(...items), ['A', 'B'])

  report(everything())
  assert.equal(frames.length, 0, 'the sizes a fold left behind schedule no second pass')

  items[0].width = 160
  report([{ target: items[0] }])
  report([{ target: items[0] }])
  assert.equal(frames.length, 1, 'a real change: one pass, in the next frame')
  assert.deepEqual(inRow(...items), ['A', 'B'], 'nothing is folded inside the report itself')
  frames.shift()!()
  assert.deepEqual(inRow(...items), ['A'])
  report(everything())
  assert.equal(frames.length, 0)
  delete (globalThis as any).ResizeObserver
}

// New buttons with the same words replace the old ones: the list presses the new ones.
{
  const items = [chip('A', 200, true), chip('B', 200)]
  const more = moreButton()
  const row = new El('DIV', 260, {}, [...items, more])
  const draw = mount(row, more)
  assert.equal(draw()[0].element, items[1])
  const next = chip('B', 200)
  row.childNodes[1] = next
  assert.equal(draw()[0].element, next)
}

// The End key, a wider screen and two "..." buttons on one page.
{
  const src = (file: string) => fs.readFileSync(new URL(`../src/components/shared/${file}`, import.meta.url), 'utf8')
  assert.match(src('kit/ChipRail.tsx'), /!chip\.closest\('\[data-folded\]'\)/)
  assert.match(src('kit/railFold.ts'), /observer\?\.observe\(row\.parentElement\)/)
  assert.match(src('kit/RailMore.tsx'), /\[t\?\.\('more'\) \|\| 'More', rowLabel\]\.filter\(Boolean\)\.join\(', '\)/)
  assert.match(src('kit/ChipRail.tsx'), /<RailMore [^>]*rowLabel=\{label\}/)
}

// The "..." button names its row and at most two of the folded filters that are on; the list still has them all.
{
  const code = transformSync(fs.readFileSync(new URL('../src/components/shared/kit/RailMore.tsx', import.meta.url), 'utf8'), { loader: 'tsx', format: 'cjs', jsx: 'automatic' }).code
  const words: Record<string, string> = { more: 'More', selected: 'Selected' }
  const loadedMore = { exports: {} as any }
  new Function('require', 'module', 'exports', code)((id: string) => {
    if (id.includes('AppContextCore')) return { useApp: () => ({ t: (key: string) => words[key] }) }
    if (id === 'react/jsx-runtime') return { jsx: (type: unknown, props: unknown) => ({ type, props }), jsxs: (type: unknown, props: unknown) => ({ type, props }) }
    return { __esModule: true, default: () => null }
  }, loadedMore, loadedMore.exports)
  const draw = (names: string[], rowLabel?: string) => loadedMore.exports.default({ moreRef: { current: null }, className: 'x', rowLabel, hidden: names.map((label) => ({ label, checked: true, disabled: false, element: null })) }).props.children.props
  assert.equal(draw(['Dara', 'Sok'], 'Filters').label, 'More, Filters, Selected: Dara, Sok')
  const many = draw(['Dara', 'Sok', 'Vy', 'Ny', 'Lina'], 'Filters')
  assert.equal(many.label, 'More, Filters, Selected: Dara, Sok, +3')
  assert.equal(many.groups[0].items.length, 5)
  assert.equal(draw([]).label, 'More')
}

// The five rows without a caption still give their "..." the page's name, from words both packs already have.
{
  const src = (file: string) => fs.readFileSync(new URL(`../src/components/${file}`, import.meta.url), 'utf8')
  assert.match(src('shared/SectionSwitcher.tsx'), /<RailMore [^>]*rowLabel=\{name \|\| \(typeof label === 'string' \? label : undefined\)\}/)
  assert.match(src('utils-settings/Settings.tsx'), /<SectionSwitcher[\s\S]{0,120}name=\{t\('settings'\)/)
  assert.match(src('utils-settings/Backup.tsx'), /<SectionSwitcher[\s\S]{0,120}name=\{copy\('backup'/)
  assert.match(src('inventory/Inventory.tsx'), /<SectionSwitcher[\s\S]{0,120}name=\{t\('inventory'\)/)
  assert.match(src('files/FilesPage.tsx'), /<RailMore [^>]*rowLabel=\{tr\('library', 'Library'\)\}/)
  assert.match(src('server/ServerPage.tsx'), /<RailMore [^>]*rowLabel=\{copy\('server'/)
  for (const pack of ['en', 'km']) {
    const words = JSON.parse(fs.readFileSync(new URL(`../src/lang/${pack}.json`, import.meta.url), 'utf8'))
    for (const key of ['settings', 'backup', 'inventory', 'library', 'server']) assert.ok(words[key], `${pack} ${key}`)
  }
}

// The rows are staff screens: every module of them sits outside the chunk the customer website downloads.
for (const file of ['kit/ChipRail.tsx', 'kit/chipRailMath.ts', 'kit/railFold.ts', 'kit/RailMore.tsx', 'DateTimeRangePicker.tsx', 'StatsRangeRow.tsx', 'StatsStrip.tsx', 'ExportRangeDialog.tsx', 'HubSectionNav.tsx', 'SectionSwitcher.tsx']) {
  assert.equal(neutralPrimitiveChunk(`/x/src/components/shared/${file}`), 'staff-rows', file)
}
assert.equal(neutralPrimitiveChunk('/x/src/components/receipt/ActionListMenu.tsx'), 'staff-rows')

// The list presses the real button, so a folded choice keeps its handler, permission and disabled state.
const more = fs.readFileSync(new URL('../src/components/shared/kit/RailMore.tsx', import.meta.url), 'utf8')
assert.match(more, /disabled: item\.disabled, onSelect: \(\) => item\.element\.click\(\)/)

console.log('railFold tests passed')
