import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchResolveFixture } from './resolveBrowserFixture.ts'

// 27 Dec 2026, three faults of the same kind, each seen in a real browser:
//   - a question asked from a window that answers Escape itself: Escape closed the window under the question and left the question standing;
//   - React 18 drops an `inert={true}` prop: an area meant to be locked while a change is being saved stayed live;
//   - a window that does not use the shared Modal did not rise above an iPhone keyboard (only the visual viewport shrinks, not the page).
const root = fileURLToPath(new URL('../src', import.meta.url))
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? files(join(dir, entry.name)) : entry.name.endsWith('.tsx') ? [join(dir, entry.name)] : [])
const sources = files(root).map(path => ({ name: path.slice(root.length + 1).replaceAll('\\', '/'), text: readFileSync(path, 'utf8') }))
assert.ok(sources.length > 300, 'control: the sources were read')
assert.deepEqual(sources.filter(({ text }) => /\sinert=\{/.test(text)).map(({ name }) => name), [], 'no inert={...} prop: use useInert (shared/useInert.ts)')

// A window drawn by hand that holds a field keeps the keyboard's height current. The storefront's sheets have no field a keyboard could hide.
const FIELD = /<input\b|<textarea\b|<NumberInput\b|<SearchField\b|<MoneyInput\b|<PasswordInput\b/
// Its form is the shared Modal; what it draws by hand are two notices without a field.
const NOTICES_ONLY = ['components/returns/NewReturnModal.tsx']
const byHand = sources.filter(({ name, text }) => /className=[^\n]*modal-viewport-safe/.test(text) && FIELD.test(text) && !name.startsWith('components/catalog/') && !NOTICES_ONLY.includes(name))
assert.ok(byHand.length >= 6, `control: the hand-drawn windows were found (${byHand.length})`)
assert.deepEqual(byHand.filter(({ text }) => !/useVisualViewportInset\(\)|<KeyboardRoom \/>/.test(text)).map(({ name }) => name), [], 'every hand-drawn window with a field rises above a phone keyboard')

const fixture = String.raw`
  import React, { useRef, useState } from 'react'
  import { createRoot } from 'react-dom/client'
  import { AppContext, FALLBACK_APP_CONTEXT } from '/src/app/AppContextCore.tsx'
  import Modal from '/src/components/shared/Modal.tsx'
  import KeyboardRoom from '/src/components/shared/KeyboardRoom.tsx'
  import { useConfirmDialog } from '/src/components/shared/useConfirmDialog.tsx'
  import { useInert } from '/src/components/shared/useInert.ts'
  import en from '/src/lang/en.json'
  import '/src/styles/main.css'
  const t = key => en[key] || key
  window.__presses = 0
  function Fixture() {
    const [open, setOpen] = useState(true)
    const [locked, setLocked] = useState(false)
    const [typing, setTyping] = useState(false)
    const { askToConfirm, confirmDialog } = useConfirmDialog(t)
    const area = useRef(null)
    useInert(area, locked)
    window.__lock = setLocked; window.__type = setTyping
    return <>
      <div ref={area}><button type="button" data-area onClick={() => { window.__presses += 1 }} style={{ position: 'fixed', top: 4, left: 4, zIndex: 9999 }}>Area</button></div>
      {open ? <Modal title="Window" keyboard unsavedChanges="read-only" onClose={() => setOpen(false)}><button type="button" data-ask onClick={async () => { window.__answer = await askToConfirm({ title: 'Question', message: 'Sure?' }) }}>Ask</button></Modal> : null}
      {confirmDialog}
      {typing ? <div className="modal-viewport-safe fixed inset-0 z-[1090] flex items-end"><KeyboardRoom /><div className="modal-panel-safe w-full bg-white" data-sheet><input data-field /></div></div> : null}
    </>
  }
  createRoot(document.getElementById('root')).render(<AppContext.Provider value={{ ...FALLBACK_APP_CONTEXT, t }}><Fixture /></AppContext.Provider>)
`
const browser = await launchResolveFixture('window-keyboard', fixture)
const dialogs = () => browser.evaluate<string[]>("Array.from(document.querySelectorAll('[role=dialog]'), node => node.textContent.includes('Sure?') ? 'question' : 'window')")

await browser.run('PASS windows and the keyboard: Escape answers the question first, a locked area is locked, a hand-drawn window rises above a phone keyboard', async () => {
  await browser.open(390, 'lang=en', "document.querySelector('[data-ask]')", 844)
  await browser.mouseClick('[data-ask]')
  await browser.pause(200)
  assert.deepEqual((await dialogs()).sort(), ['question', 'window'], 'control: the question stands over the window')
  await browser.press('Escape'); await browser.pause(200)
  assert.deepEqual(await dialogs(), ['window'], 'the first Escape answers the question')
  assert.equal(await browser.evaluate('window.__answer'), false, 'with no')
  await browser.press('Escape'); await browser.pause(200)
  assert.deepEqual(await dialogs(), [], 'the next one closes the window')

  await browser.mouseClick('[data-area]')
  assert.equal(await browser.evaluate('window.__presses'), 1, 'control: the area answers a press')
  await browser.evaluate('window.__lock(true)'); await browser.pause(100)
  await browser.mouseClick('[data-area]')
  assert.equal(await browser.evaluate('window.__presses'), 1, 'locked: a press reaches nothing')
  await browser.evaluate('window.__lock(false)'); await browser.pause(100)
  await browser.mouseClick('[data-area]')
  assert.equal(await browser.evaluate('window.__presses'), 2, 'and it is open again afterwards')

  await browser.evaluate('window.__type(true)'); await browser.pause(150)
  const bottom = () => browser.evaluate<number>("document.querySelector('[data-sheet]').getBoundingClientRect().bottom")
  assert.ok(await bottom() > 700, 'control: the sheet stands at the bottom of the screen')
  await browser.evaluate("(() => { Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: () => 460 }); window.visualViewport.dispatchEvent(new Event('resize')); return true })()")
  await browser.pause(250)
  assert.ok(await bottom() <= 460, `the sheet stands above the keyboard (${await bottom()})`)
})
