// One rule for every yes/no question (owner, 27 Dec): Escape and a tap outside answer Cancel, before the window under
// it can answer; Cancel stands alone, with no X beside it; while the answer is being saved nothing closes it.
// The real Modal and useDialogKeyboard are transpiled and run against a stub DOM (no jsdom in this tree).
//
// Run: node tests/questionsAnswerCancel.test.ts
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import ts from 'typescript'

const src = new URL('../src/', import.meta.url)
const read = (path: string) => readFileSync(new URL(path, src), 'utf8').replace(/\r\n/g, '\n')
function load(path: string, stubs: Record<string, unknown>): Record<string, any> {
  const js = ts.transpileModule(read(path), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText
  const module = { exports: {} as Record<string, any> }
  new Function('exports', 'require', 'module', js)(module.exports, (id: string) => {
    if (id in stubs) return stubs[id]
    throw new Error(`unexpected import ${id} in ${path}`)
  }, module)
  return module.exports
}

// A document that dispatches keydown in DOM order: capture listeners first, stopPropagation ends the walk.
type Listener = (event: any) => void
const listeners: Array<{ fn: Listener; capture: boolean }> = []
const focusLog: string[] = []
const element = (name: string) => ({ name, isConnected: true, getAttribute: () => null, getClientRects: () => [{}], closest: () => null, focus() { focusLog.push(name); doc.activeElement = this } })
const doc: any = {
  activeElement: null,
  addEventListener: (_: string, fn: Listener, capture = false) => listeners.push({ fn, capture }),
  removeEventListener: (_: string, fn: Listener, capture = false) => { const at = listeners.findIndex((l) => l.fn === fn && l.capture === capture); if (at >= 0) listeners.splice(at, 1) },
  querySelector: () => null,
}
doc.body = element('body')
doc.documentElement = element('html')
;(globalThis as any).document = doc
function pressEscape() {
  const event = { key: 'Escape', defaultPrevented: false, stopped: false, preventDefault() { this.defaultPrevented = true }, stopPropagation() { this.stopped = true } }
  for (const capture of [true, false]) {
    if (event.stopped) break
    for (const listener of [...listeners]) if (listener.capture === capture) listener.fn(event)
  }
}

const effects: Array<() => void | (() => void)> = []
const react = { useRef: (value: unknown) => ({ current: value }), useLayoutEffect: (fn: () => void) => { effects.push(fn) }, useState: (value: unknown) => [value, () => {}], useId: () => 'id' }
const { useDialogKeyboard } = load('components/shared/useDialogKeyboard.ts', { react })
function mount(options: Record<string, unknown>) {
  const first = element('first button')
  const panel = { ...element('panel'), querySelector: () => first, querySelectorAll: () => [], contains: () => false }
  useDialogKeyboard({ current: panel }, { enabled: true, promptOpen: false, onPromptEscape() {}, ...options })
  return effects.pop()!() as () => void
}

// The window under the question, in both ways the app has: a Modal with a keyboard, and a plain document listener.
const answers: string[] = []
doc.addEventListener('keydown', () => answers.push('page listener under it'))
const closeWindow = mount({ onEscape: () => answers.push('window under it') })
assert.deepEqual(focusLog, ['first button'])
const closeFirst = mount({ question: true, trap: false, onEscape: () => answers.push('first question') })
const closeSecond = mount({ question: true, trap: false, onEscape: () => answers.push('second question') })
assert.deepEqual(focusLog, ['first button'], 'a question moves no focus: the dialog gave Cancel or Confirm its own')
pressEscape()
assert.deepEqual(answers, ['second question'], 'the newest question alone answers; nothing under it hears the press')
closeSecond(); answers.length = 0
pressEscape()
assert.deepEqual(answers, ['first question'])
closeFirst(); answers.length = 0
pressEscape()
assert.deepEqual(answers, ['page listener under it', 'window under it'], 'with no question open the window answers as before')
closeWindow()
console.log('PASS Escape answers the newest question, ahead of the window under it')

// Tab stays in the question, and the focus goes back to what asked it. React gives Cancel or Confirm the focus before the effects run, so the opener is read in the render.
{
  const asked = element('the button that asked'), confirm = element('Confirm'), cancel = element('Cancel')
  const panel = { ...element('panel'), querySelector: () => confirm, querySelectorAll: (selector: string) => (selector.includes('aria-controls') ? [] : [confirm, cancel]), contains: (node: unknown) => node === confirm || node === cancel }
  const press = (key: string, shiftKey = false) => {
    const event = { key, shiftKey, defaultPrevented: false, preventDefault() { this.defaultPrevented = true }, stopPropagation() {} }
    for (const listener of [...listeners]) listener.fn(event)
    return event.defaultPrevented
  }
  const open = (opener: unknown) => {
    doc.activeElement = opener
    useDialogKeyboard({ current: panel }, { enabled: true, question: true, trap: false, promptOpen: false, onEscape() {}, onPromptEscape() {} })
    doc.activeElement = cancel // autoFocus
    return effects.pop()!() as () => void
  }
  let close = open(asked)
  assert.equal(press('Tab'), true)
  assert.equal(doc.activeElement, confirm, 'Tab on the last button goes to the first')
  press('Tab', true)
  assert.equal(doc.activeElement, cancel, 'and Shift+Tab back to the last')
  doc.activeElement = asked
  press('Tab')
  assert.equal(doc.activeElement, confirm, 'from the window behind it goes into the question')
  close()
  assert.equal(doc.activeElement, asked, 'closing gives the focus back to what asked')
  // On a phone nothing had it: the focus is left alone, a box under the question must not open the keyboard.
  close = open(doc.body); focusLog.length = 0; close()
  assert.deepEqual(focusLog, [], 'nobody had the focus: nobody gets it')
  // Confirm removed the row that asked.
  const gone = element('a row that is gone'); close = open(gone); gone.isConnected = false; focusLog.length = 0; close()
  assert.deepEqual(focusLog, [], 'what is gone gets nothing')
  console.log('PASS Tab stays in a question, and closing it gives the focus back')
}

// Modal as a question.
const jsx = (type: unknown, props: Record<string, any>) => ({ type, props })
const keyboardCalls: any[] = []
let roomBeside = false
const Modal = load('components/shared/Modal.tsx', {
  react,
  'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'fragment' },
  'react-dom': { createPortal: (node: unknown) => node },
  'lucide-react/dist/esm/icons/x.js': 'x-icon',
  '../../app/AppContextCore.tsx': { useApp: () => ({ t: (key: string) => key }) },
  '../../utils/useCloseGuard.ts': { useCloseGuard: (_: unknown, onClose: () => void) => ({ requestClose: onClose, dismissPrompt() {}, promptOpen: false }) },
  '../../utils/useVisualViewportInset.ts': { useVisualViewportInset() {} },
  './modalCloseContext.ts': { ModalCloseContext: { Provider: 'provider' } },
  './UnsavedChangesPrompt.tsx': 'prompt',
  './useDialogKeyboard.ts': { useDialogKeyboard: (_: unknown, options: any) => keyboardCalls.push(options) },
  './besideWindow.ts': { useBesideWindow() {} },
  './BesideDivider.tsx': 'divider',
  '../../utils/useViewport.ts': { useRoomBeside: () => roomBeside },
}).default
delete (globalThis as any).document
function render(props: Record<string, unknown>) {
  let closed = 0
  const node = Modal({ title: 'Delete?', children: null, unsavedChanges: 'read-only', onClose: () => { closed += 1 }, ...props })
  const tap = (pressedOutside = true) => {
    const overlay = { overlay: true }
    node.props.onPointerDown?.({ target: pressedOutside ? overlay : {}, currentTarget: overlay })
    node.props.onClick?.({ target: overlay, currentTarget: overlay, stopPropagation() {} })
  }
  return { node, tap, closed: () => closed }
}
const buttons = (node: any): number => !node || typeof node !== 'object' ? 0 : Array.isArray(node) ? node.reduce((sum, child) => sum + buttons(child), 0) : (node.type === 'button' ? 1 : 0) + buttons(node.props?.children)

const question = render({ question: true })
assert.equal(buttons(question.node), 0, 'no X beside Cancel')
question.tap()
assert.equal(question.closed(), 1, 'a tap outside answers Cancel')
question.tap(false)
assert.equal(question.closed(), 1, 'text dragged out of the question is not a tap outside')
assert.equal(keyboardCalls.at(-1).enabled, true)
assert.equal(keyboardCalls.at(-1).question, true)
keyboardCalls.at(-1).onEscape()
assert.equal(question.closed(), 2, 'Escape answers Cancel')

const saving = render({ question: true, closeDisabled: true })
saving.tap()
keyboardCalls.at(-1).onEscape()
assert.equal(saving.closed(), 0, 'while the answer is being saved nothing closes it')

const window_ = render({})
assert.equal(buttons(window_.node), 1, 'a window keeps its X')
window_.tap()
assert.equal(window_.closed(), 0, 'a tap outside never closes a window')

// Typed work in a window beside its list holds the list: a tap on the list goes the way of the X, which asks. Not on a phone, and not while the window runs something.
const typed = { beside: true, unsavedChanges: { dirty: true } }
for (const [wide, props, closes] of [[true, typed, 1], [false, typed, 0], [true, { beside: true }, 0], [true, { beside: 'held' }, 0], [true, { ...typed, closeDisabled: true }, 0]] as const) {
  roomBeside = wide
  const beside = render(props)
  beside.tap()
  assert.equal(beside.closed(), closes, `wide ${wide} ${JSON.stringify(props)}`)
}
console.log('PASS Modal as a question: no X, a tap outside and Escape answer, nothing while saving')

// The whole source: the shared dialog is a question, and nothing that draws one listens for Escape on its own.
assert.match(read('components/shared/ConfirmDialog.tsx'), /<Modal\b[^>]*?\n\s+question\n/, 'every ConfirmDialog is a question')
// The sale window answers for its own reviews in one listener (it must hold its focus trap too).
// The awaited question answers on window, ahead of that listener: Modal's own, on document, would come after it (confirmDialogPasswordRetry.test.ts).
const OWN_ESCAPE = new Set(['sales/SaleDetailModal.tsx', 'shared/useConfirmDialog.tsx'])
const root = new URL('components/', src)
const files = readdirSync(root, { recursive: true }).map((file) => String(file).replace(/\\/g, '/')).filter((file) => file.endsWith('.tsx'))
assert.ok(files.length > 200, `the sweep must walk the app (found ${files.length})`)
const listening = files.filter((file) => {
  const source = read(`components/${file}`)
  return /<ConfirmDialog\b|\buseAskConfirm\(/.test(source) && /addEventListener\('keydown'/.test(source) && !OWN_ESCAPE.has(file)
})
// Files that draw a question and listen for other keys or for a window of their own.
assert.deepEqual(listening.filter((file) => !/(UserProfileModal|Users)\.tsx$/.test(file)), [], 'a question answers Escape by itself')
console.log('PASS no file beside the shared parts answers Escape for a question')
