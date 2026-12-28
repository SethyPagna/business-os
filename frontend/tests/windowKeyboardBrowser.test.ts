import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { launchResolveFixture, openCold } from './resolveBrowserFixture.ts'

// 27 Dec 2026, three faults of the same kind, each seen in a real browser:
//   - a question asked from a window that answers Escape itself: Escape closed the window under the question and left the question standing;
//   - React 18 drops an `inert={true}` prop: an area meant to be locked while a change is being saved stayed live;
//   - a window that does not use the shared Modal did not rise above an iPhone keyboard (only the visual viewport shrinks, not the page).
const root = fileURLToPath(new URL('../src', import.meta.url))
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? files(join(dir, entry.name)) : entry.name.endsWith('.tsx') ? [join(dir, entry.name)] : [])
const sources = files(root).map(path => ({ name: path.slice(root.length + 1).replaceAll('\\', '/'), text: readFileSync(path, 'utf8') }))
assert.ok(sources.length > 300, 'control: the sources were read')
assert.deepEqual(sources.filter(({ text }) => /\sinert=\{/.test(text)).map(({ name }) => name), [], 'no inert={...} prop: use useInert (shared/useInert.ts)')

// Every window drawn over the whole screen (fixed inset-0), also on the public site, that can hold a field rises above a phone keyboard. Its fields may sit in another
// file: the window draws its children (Add customer, the shopper's account sheet), or a part it imports has the field. To rise, the window needs the class that leaves
// the room and something mounted in its file that keeps the keyboard's height current.
const FIELD = /<input\b|<textarea\b|<\w*(?:Input|Field|TextArea|Combobox)\b/
const ROOM = /modal-viewport-safe|keyboard-room/, HEIGHT_KEPT = /useVisualViewportInset\(\)|<KeyboardRoom \/>/
// Nothing to type in these; the number is how many such windows the file draws, so a new one in it is asked about again.
const NOTHING_TO_TYPE: Record<string, [number, string]> = {
  'App.tsx': [1, 'three answers about unsaved work'],
  'components/pos/POS.tsx': [2, 'the status buttons; the finished receipt'],
  'components/receipt-settings/ReceiptSettings.tsx': [1, 'the receipt preview'],
  'components/returns/NewReturnModal.tsx': [2, 'two notices; the form itself is the shared Modal'],
  'components/dashboard/Dashboard.tsx': [5, 'figures and lists'],
  'components/products/surfaces/ProductDetailReport.tsx': [1, 'a list of records'],
  'components/catalog/legal/ConsentRenewalPrompt.tsx': [1, 'a tick box and two buttons'],
  'components/catalog/ProductDetailFlyout.tsx': [1, 'the product as the shopper reads it'],
}
const byName = new Map(sources.map(source => [source.name, source.text]))
/** The files a page part draws from: './X.tsx', '../shared/X', import('./X.tsx'). */
const partsOf = (name: string, text: string) => [...text.matchAll(/(?:from |import\()'(\.[^']+)'/g)]
  .map(([, path]) => join(name, '..', path).replaceAll('\\', '/')).map(path => path.endsWith('.tsx') ? path : `${path}.tsx`).filter(path => byName.has(path))
type DrawnWindow = { name: string; line: number; classes: string }
function windowsOf(name: string, text: string): DrawnWindow[] {
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX), found: DrawnWindow[] = []
  let seen = 0
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const classes = node.attributes.properties.find(attribute => ts.isJsxAttribute(attribute) && attribute.name.getText(file) === 'className')?.getText(file) || ''
      if (/\bfixed\b/.test(classes) && /\binset-0\b/.test(classes)) {
        seen += 1
        // An element with nothing in it is the dim behind a menu, not a window.
        if (ts.isJsxOpeningElement(node)) found.push({ name, line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1, classes })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  assert.equal(seen, (text.match(/\bfixed inset-0\b/g) || []).length, `${name}: write "fixed inset-0" in the className of the element itself, so that this test sees the window`)
  return found
}
const drawn = sources.filter(({ text }) => /\bfixed inset-0\b/.test(text)).map(({ name, text }) => ({
  name, text, windows: windowsOf(name, text),
  mayHoldField: FIELD.test(text) || /\{children\}/.test(text) || partsOf(name, text).some(part => FIELD.test(byName.get(part)!)),
}))
assert.ok(drawn.flatMap(({ windows }) => windows).length >= 38 && drawn.filter(({ mayHoldField }) => mayHoldField).length >= 18, 'control: the windows were found')
for (const name of ['components/pos/QuickAddModal.tsx', 'components/catalog/PortalSheet.tsx', 'components/shared/kit/Fold.tsx']) assert.ok(drawn.find(entry => entry.name === name)?.mayHoldField, `control: ${name} has its fields in other files`)
for (const [name, [count]] of Object.entries(NOTHING_TO_TYPE)) assert.equal(drawn.find(entry => entry.name === name)?.windows.length, count, `${name}: another window than the ones without a field?`)
assert.deepEqual(drawn.filter(({ name, mayHoldField }) => mayHoldField && !NOTHING_TO_TYPE[name]).flatMap(({ text, windows }) => windows.filter(({ classes }) => !ROOM.test(classes) || !HEIGHT_KEPT.test(text)).map(({ name, line }) => `${name}:${line}`)), [],
  'every window that can hold a field rises above a phone keyboard')
// Raised above the keyboard, a card must also be that much lower, or its head and its X leave the screen at the top. That holds for a window with nothing to type
// too: on an iPhone a tap on a button leaves the keyboard of the window underneath open.
const FORGETS_KEYBOARD = /\bwindow-close-above\b[^"'\x60]*\bmax-h-\[(?![^\]]*kb-inset)[^\]]*vh/
assert.ok(FORGETS_KEYBOARD.test('window-close-above flex max-h-[calc(88*var(--app-vh))] w-full') && !FORGETS_KEYBOARD.test('window-close-above flex max-h-modal-88 w-full'), 'control')
assert.deepEqual(sources.filter(({ text }) => ROOM.test(text) && FORGETS_KEYBOARD.test(text)).map(({ name }) => name), [], 'a height of its own takes the keyboard off: use max-h-modal-NN')

const fixture = String.raw`
  import React, { useEffect, useRef, useState } from 'react'
  import { createRoot } from 'react-dom/client'
  import { AppContext, FALLBACK_APP_CONTEXT } from '/src/app/AppContextCore.tsx'
  import Modal from '/src/components/shared/Modal.tsx'
  import KeyboardRoom from '/src/components/shared/KeyboardRoom.tsx'
  import { useConfirmDialog } from '/src/components/shared/useConfirmDialog.tsx'
  import { useInert } from '/src/components/shared/useInert.ts'
  import QuickAddModal from '/src/components/pos/QuickAddModal.tsx'
  import PortalSheet from '/src/components/catalog/PortalSheet.tsx'
  import ProductDescriptionDetailModal from '/src/components/products/surfaces/ProductDescriptionDetailModal.tsx'
  import en from '/src/lang/en.json'
  import '/src/styles/main.css'
  const t = key => en[key] || key
  window.__presses = 0
  const words = 'Features:\n' + Array.from({ length: 30 }, (_, n) => '- Line ' + n).join('\n')
  function Fixture() {
    const [open, setOpen] = useState(true)
    const [locked, setLocked] = useState(false)
    const [typing, setTyping] = useState(false)
    const { askToConfirm, confirmDialog } = useConfirmDialog(t)
    const area = useRef(null)
    useInert(area, locked)
    const [form, setForm] = useState('')
    const [own, setOwn] = useState('')
    window.__lock = setLocked; window.__type = setTyping; window.__form = setForm; window.__own = setOwn
    return <>
      {own ? <OwnWindow node={own === 'window' ? window : document} onClose={() => setOwn('')} onAsk={async () => { window.__answer = await askToConfirm({ title: 'Question', message: 'Sure?' }) }} /> : null}
      {form === 'customer' ? <QuickAddModal title="Add customer" formValue="" t={t} onSave={() => {}} onClose={() => setForm('')}><input data-typed /></QuickAddModal> : null}
      {form === 'fields' ? <QuickAddModal title="Add customer" formValue="" t={t} onSave={() => {}} onClose={() => setForm('')}>{['Name', 'Phone', 'Address', 'Member', 'Note'].map(name => <div key={name}><label className="mb-1 block text-xs">{name}</label><input className="input" data-one-of-five /></div>)}</QuickAddModal> : null}
      {form === 'words' ? <><KeyboardRoom /><ProductDescriptionDetailModal productName="Serum" description={words} onClose={() => setForm('')} t={t} /></> : null}
      {form === 'account' ?<PortalSheet label="Account" copy={(key, fallback) => fallback || key} onClose={() => setForm('')}><input data-typed /><div style={{ height: 900 }} /><button type="button">Save</button></PortalSheet> : null}
      <div ref={area}><button type="button" data-area onClick={() => { window.__presses += 1 }} style={{ position: 'fixed', top: 4, left: 4, zIndex: 9999 }}>Area</button></div>
      {open ? <Modal title="Window" keyboard unsavedChanges="read-only" onClose={() => setOpen(false)}><button type="button" data-ask onClick={async () => { window.__answer = await askToConfirm({ title: 'Question', message: 'Sure?' }) }}>Ask</button></Modal> : null}
      {confirmDialog}
      {typing ? <div className="modal-viewport-safe fixed inset-0 z-[1090] flex items-end p-4"><KeyboardRoom /><div className="modal-panel-safe w-full bg-white" data-sheet><input data-field /></div></div> : null}
    </>
  }
  // A window that answers Escape itself, on the way down: the sale window on document, the stock session's option sheet on window.
  function OwnWindow({ node, onClose, onAsk }) {
    useEffect(() => {
      const onKeyDown = event => { if (event.key !== 'Escape') return; event.preventDefault(); event.stopImmediatePropagation(); onClose() }
      node.addEventListener('keydown', onKeyDown, true)
      return () => node.removeEventListener('keydown', onKeyDown, true)
    }, [])
    return <div data-own style={{ position: 'fixed', top: 60, left: 4 }}><button type="button" data-own-ask onClick={onAsk}>Ask from here</button></div>
  }
  createRoot(document.getElementById('root')).render(<AppContext.Provider value={{ ...FALLBACK_APP_CONTEXT, t }}><Fixture /></AppContext.Provider>)
`
const browser = await launchResolveFixture('window-keyboard', fixture)
const dialogs = () => browser.evaluate<string[]>("Array.from(document.querySelectorAll('[role=dialog]'), node => node.textContent.includes('Sure?') ? 'question' : 'window')")

await browser.run('PASS windows and the keyboard: Escape answers the question first, a locked area is locked, a hand-drawn window rises above a phone keyboard', async () => {
  await openCold(browser, 390, 'lang=en', "document.querySelector('[data-ask]')", 844)
  await browser.mouseClick('[data-ask]')
  await browser.pause(200)
  assert.deepEqual((await dialogs()).sort(), ['question', 'window'], 'control: the question stands over the window')
  const inQuestion = () => browser.evaluate<boolean>("Boolean(document.activeElement?.closest('[role=dialog]')?.textContent.includes('Sure?'))")
  assert.equal(await inQuestion(), true, 'control: the question has the focus')
  for (let tab = 1; tab <= 4; tab += 1) { await browser.press('Tab'); assert.equal(await inQuestion(), true, `Tab ${tab} stays in the question`) }
  await browser.press('Escape'); await browser.pause(200)
  assert.deepEqual(await dialogs(), ['window'], 'the first Escape answers the question')
  assert.equal(await browser.evaluate("document.activeElement === document.querySelector('[data-ask]')"), true, 'and the focus is back on the button that asked')
  assert.equal(await browser.evaluate('window.__answer'), false, 'with no')
  await browser.press('Escape'); await browser.pause(200)
  assert.deepEqual(await dialogs(), [], 'the next one closes the window')

  // The same for a window that catches Escape on the way down: "Discard retry" asked from the sale window closed the window under it.
  for (const node of ['document', 'window']) {
    const shown = () => browser.evaluate<[boolean, boolean]>("[Boolean(document.querySelector('[data-own]')), Array.from(document.querySelectorAll('[role=dialog]')).some(dialog => dialog.textContent.includes('Sure?'))]")
    await browser.evaluate(`(window.__answer = null, window.__own(${JSON.stringify(node)}), true)`); await browser.pause(150)
    await browser.mouseClick('[data-own-ask]'); await browser.pause(200)
    assert.deepEqual(await shown(), [true, true], `control (${node}): the question stands over the window`)
    await browser.press('Escape'); await browser.pause(200)
    assert.deepEqual(await shown(), [true, false], `${node}: Escape answers the question and leaves the window`)
    assert.equal(await browser.evaluate("document.activeElement === document.querySelector('[data-own-ask]')"), true, `${node}: the focus is back on the button that asked`)
    // Escape held down: the presses the key repeats answer nothing, so the window under the question stays.
    await browser.mouseClick('[data-own-ask]'); await browser.pause(200)
    await browser.press('Escape'); await browser.pause(100)
    await browser.evaluate("(document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', repeat: true, bubbles: true, cancelable: true })), true)"); await browser.pause(150)
    assert.deepEqual(await shown(), [true, false], `${node}: a held Escape answers the question and stops there`)
    assert.equal(await browser.evaluate('window.__answer'), false)
    await browser.press('Escape'); await browser.pause(200)
    assert.deepEqual(await shown(), [false, false], `${node}: the next one is the window's own`)
  }

  await browser.mouseClick('[data-area]')
  assert.equal(await browser.evaluate('window.__presses'), 1, 'control: the area answers a press')
  await browser.evaluate('window.__lock(true)'); await browser.pause(100)
  await browser.mouseClick('[data-area]')
  assert.equal(await browser.evaluate('window.__presses'), 1, 'locked: a press reaches nothing')
  await browser.evaluate('window.__lock(false)'); await browser.pause(100)
  await browser.mouseClick('[data-area]')
  assert.equal(await browser.evaluate('window.__presses'), 2, 'and it is open again afterwards')
  // The browser takes the focus from what became locked; when the lock ends it is back where it was (a product sheet over the sale window).
  const focused = () => browser.evaluate<boolean>("document.activeElement === document.querySelector('[data-area]')")
  await browser.evaluate("(document.querySelector('[data-area]').focus(), true)")
  assert.equal(await focused(), true, 'control: the button in the area has the focus')
  await browser.evaluate('window.__lock(true)'); await browser.pause(150)
  assert.equal(await focused(), false, 'control: locked, it has lost it')
  await browser.evaluate('window.__lock(false)'); await browser.pause(150)
  assert.equal(await focused(), true, 'open again: the focus is back on it')

  // An iPhone keyboard: the page keeps its height, only the visual viewport shrinks.
  const visible = async (height: number) => {
    await browser.evaluate(`(() => { Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: () => ${height} }); window.visualViewport.dispatchEvent(new Event('resize')); return true })()`)
    await browser.pause(250)
  }
  // The sheet has a padding class of its own, as several windows have: it took the room away while the room was padding.
  await browser.evaluate('window.__type(true)'); await browser.pause(150)
  const bottom = () => browser.evaluate<number>("document.querySelector('[data-sheet]').getBoundingClientRect().bottom")
  assert.ok(await bottom() > 700, 'control: the sheet stands at the bottom of the screen')
  await visible(460)
  assert.ok(await bottom() <= 460, `the sheet stands above the keyboard (${await bottom()})`)
  await browser.evaluate('window.__type(false)')

  // The real windows whose fields sit in another file: Add customer (and driver) at the till, the shopper's account sheet on the public site.
  const save = () => browser.evaluate<number>("(() => { const button = Array.from(document.querySelectorAll('button')).find(node => node.textContent.trim() === 'Save'); button.scrollIntoView({ block: 'nearest' }); return button.getBoundingClientRect().bottom })()")
  for (const form of ['customer', 'account']) {
    await visible(844)
    await browser.evaluate(`window.__form(${JSON.stringify(form)})`); await browser.pause(250)
    assert.ok(await save() > 460, `control (${form}): without a keyboard the button stands where a keyboard would cover it (${await save()})`)
    await visible(460)
    const field = await browser.evaluate<{ top: number; bottom: number }>("(() => { const field = document.querySelector('[data-typed]'); field.scrollIntoView({ block: 'nearest' }); const box = field.getBoundingClientRect(); return { top: box.top, bottom: box.bottom } })()")
    assert.ok(field.top >= 0 && field.bottom <= 460, `${form}: the field is in sight above the keyboard (${JSON.stringify(field)})`)
    assert.ok(await save() <= 460, `${form}: and so is Save (${await save()})`)
    await browser.evaluate("window.__form('')"); await browser.pause(100)
  }
  // Nothing to type, but the keyboard of the window underneath may still be open: the long text scrolls, and the X stays in sight.
  await browser.evaluate("window.__form('words')"); await browser.pause(250)
  const closeButton = await browser.evaluate<{ top: number; bottom: number }>("(() => { const box = document.querySelector('.window-close-room .window-close').getBoundingClientRect(); return { top: box.top, bottom: box.bottom } })()")
  assert.ok(closeButton.top >= 0 && closeButton.bottom <= 460, `the X of the product description is in sight (${JSON.stringify(closeButton)})`)

  // Add customer with the keyboard open: the field that takes the focus is whole and in sight, with its name. Held sideways the Save row covered it; upright a
  // field low in the list came to rest under that row (review of release 45).
  for (const [width, height, keyboard] of [[667, 375, 200], [844, 390, 209], [320, 568, 253]]) {
    await browser.open(width, `size=${width}`, "document.querySelector('[data-ask]')", height)
    await browser.press('Escape'); await browser.pause(200)
    assert.deepEqual(await dialogs(), [], 'control: the window of the first part is closed, nothing lies over Add customer')
    await browser.evaluate("window.__form('fields')"); await browser.pause(250)
    await visible(height - keyboard)
    const hidden: string[] = []
    for (let n = 0; n < 5; n += 1) {
      // Not covered: at its upper and lower edge the field itself is what a finger would touch.
      const seen = await browser.evaluate<string>(`(() => {
        const field = document.querySelectorAll('[data-one-of-five]')[${n}]; field.focus()
        const box = field.getBoundingClientRect(), hit = y => document.elementFromPoint(box.left + 30, y) === field
        const over = [box.top + 2, box.bottom - 2].filter(y => !hit(y)).map(y => document.elementFromPoint(box.left + 30, y)?.textContent.trim().slice(0, 20) || 'nothing')
        const name = field.previousElementSibling, named = name.getBoundingClientRect()
        if (document.elementFromPoint(named.left + 10, named.top + named.height / 2) !== name) over.push('its name is hidden')
        return !over.length && box.bottom <= ${height - keyboard} ? '' : Math.round(box.top) + '..' + Math.round(box.bottom) + ' under ' + over.join(', ')
      })()`)
      if (seen) hidden.push(`field ${n + 1} (${seen})`)
    }
    assert.deepEqual(hidden, [], `${width}x${height}, keyboard ${keyboard}: every field is whole and in sight with its name when it takes the focus`)
    const cross = await browser.evaluate<number>("document.querySelector('.window-close-room .window-close').getBoundingClientRect().top")
    assert.ok(cross >= 0, `${width}x${height}: the X is whole (${cross})`)
    const saveBottom = await save()
    assert.ok(saveBottom <= height - keyboard, `${width}x${height}: Save can be brought into sight (${saveBottom})`)
  }
})
