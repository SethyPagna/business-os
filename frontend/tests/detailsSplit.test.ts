// The border between a list and the details of its open row: where it may stand, that one place holds for every page, and that the list
// is laid out once per move. The browser test e2e/system/details-split.spec.ts drags it with mouse, finger and pen.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const MENU = 220
const styles = new Map<string, string>()
const store = new Map<string, string>()
const listeners = new Set<() => void>()
let layouts = 0
const rowTop = 300
let marked = true
let looked = 0
// The rows are lower while the list is narrow: 40 px less stand above the open one.
const scroller = { scrollHeight: 2000, clientHeight: 600, scrollTop: 500, parentElement: null }
const dataset: Record<string, string> = {}
const row = {
  isConnected: true, parentElement: scroller, getClientRects: () => [1], getAttribute: () => marked ? 'true' : null,
  getBoundingClientRect: () => ({ top: rowTop - (dataset.beside ? 40 : 0) - (scroller.scrollTop - 500) }),
}
const page = {
  innerWidth: 1440,
  addEventListener: (_: string, run: () => void) => listeners.add(run),
  removeEventListener: (_: string, run: () => void) => listeners.delete(run),
}
Object.assign(globalThis, {
  window: page,
  getComputedStyle: () => ({ overflowY: 'auto' }),
  localStorage: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => store.set(key, value), removeItem: (key: string) => store.delete(key) },
  document: {
    querySelector: () => ({ getBoundingClientRect: () => ({ left: MENU }) }),
    querySelectorAll: () => { looked += 1; return [row] },
    body: { dataset, style: { setProperty: (key: string, value: string) => { layouts += 1; styles.set(key, value) }, removeProperty: (key: string) => styles.delete(key), getPropertyValue: (key: string) => styles.get(key) ?? '' } },
  },
})
const { SPLIT_STORAGE_KEY, holdSplit, moveSplit, parseShare, rememberOpenRow, splitFor } = await import('../src/components/shared/besideSplit.ts')
const later = () => new Promise<void>((done) => setTimeout(done, 0))

test('the details take about 60 per cent, and neither part gets narrower than it can be read', () => {
  for (const width of [1280, 1440, 1920]) {
    const room = width - MENU
    assert.equal(splitFor(room, 0.6).width, Math.round(room * 0.6), `${width}`)
  }
  // 1024 px with the menu: the list keeps its smallest width and the details give way.
  const small = splitFor(1024 - MENU, 0.6)
  assert.deepEqual([small.width, small.room - small.width], [384, 420])
  for (const room of [1060, 1220, 1700]) {
    assert.equal(splitFor(room, 0.99).width, room - 420, 'the list stays')
    assert.equal(splitFor(room, 0.01).width, 384, 'the details stay')
  }
})

test('a stored place that is no share is ignored', () => {
  for (const raw of [null, '', 'x', '0', '1', '-0.4', '7', 'NaN']) assert.equal(parseShare(raw), 0.6, String(raw))
  assert.equal(parseShare('0.45'), 0.45)
})

test('opening marks the page, keeps the pressed row where it is, and closing gives the page back', async () => {
  rememberOpenRow()
  rememberOpenRow()
  assert.equal(looked, 1, 'the list is searched once, not with every letter typed in the details')
  let placed = 0
  const release = holdSplit(() => { placed += 1 })
  assert.equal(placed, 1)
  assert.deepEqual([dataset.beside, styles.get('--beside-width')], ['short', '732px'])
  assert.equal(row.getBoundingClientRect().top, 300, 'the row is where it was pressed')
  assert.equal(scroller.scrollTop, 460)

  // A window of the same size: nothing is laid out again. A smaller one is.
  const before = layouts
  for (const run of listeners) run()
  assert.equal(layouts, before)
  page.innerWidth = 1280
  for (const run of listeners) run()
  assert.deepEqual([dataset.beside, styles.get('--beside-width')], ['short tight', '636px'])
  page.innerWidth = 1440

  marked = false // the list has dropped the mark before the window goes
  rememberOpenRow()
  release()
  await later()
  marked = true
  assert.deepEqual([dataset.beside, styles.has('--beside-width'), listeners.size], [undefined, false, 0])
  assert.equal(row.getBoundingClientRect().top, 300)
})

test('another row takes the window over without the list being laid out in between', async () => {
  const first = holdSplit(() => {})
  const before = layouts
  first()
  const second = holdSplit(() => {})
  await later()
  assert.equal(dataset.beside, 'short')
  assert.equal(layouts, before, 'not once')
  second()
  await later()
  assert.equal(dataset.beside, undefined)
})

test('a move is one layout, is kept on the device once for all pages, and can be taken back', async () => {
  const release = holdSplit(() => {})
  const before = layouts
  assert.equal(moveSplit(500).width, 500)
  assert.equal(layouts, before + 1)
  assert.deepEqual([...store.keys()], [SPLIT_STORAGE_KEY])
  release()
  await later()
  let found = 0
  const next = holdSplit((split) => { found = split.width })
  assert.equal(found, 500, 'the next page opens with it')
  moveSplit(20)
  assert.equal(styles.get('--beside-width'), '384px')
  moveSplit(5000)
  assert.equal(styles.get('--beside-width'), `${1440 - MENU - 420}px`)
  // A wide list has all its columns.
  page.innerWidth = 1920
  moveSplit(600)
  assert.equal(dataset.beside, 'full')
  page.innerWidth = 1440
  assert.equal(moveSplit(null).width, 732)
  assert.equal(store.size, 0, 'the normal place is not stored')
  next()
  await later()
})

test('the window draws the border after its panel, and no page sets a width of its own', () => {
  const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')
  for (const file of ['shared/Modal', 'shared/kit/Fold', 'sales/SaleDetailModal', 'products/surfaces/ProductDetailModal', 'inventory/ProductDetailModal']) assert.match(read(`components/${file}.tsx`), /<BesideDivider \/>/, file)
  const css = read('styles/main.css')
  assert.match(css, /body\[data-beside\] main \{ padding-right: calc\(var\(--beside-width\)/, 'the list is laid out in its own part')
  assert.doesNotMatch(css, /--beside-width:/, 'besideSplit.ts alone says how wide')
})

test('a border that cannot move is not drawn as one that can', () => {
  // 800 px beside the menu: both smallest widths fill it.
  const stuck = splitFor(800, 0.6)
  assert.equal(stuck.max, stuck.min)
  assert.ok(splitFor(1200, 0.6).max > splitFor(1200, 0.6).min)
  const divider = readFileSync(new URL('../src/components/shared/BesideDivider.tsx', import.meta.url), 'utf8')
  assert.match(divider, /if \(!room \|\| \(split && split\.max <= split\.min\)\) return null/)
})
