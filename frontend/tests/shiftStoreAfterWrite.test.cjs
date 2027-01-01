const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')

// A shift write moves the 'shifts' read revision. The till's controls, which do not re-render by themselves, must still
// take the answer of the write and the read that follows it, or "End shift" appears only after the page is opened again.

const root = path.resolve(__dirname, '..')
const storage = () => { const rows = new Map(); return { getItem: (k) => rows.get(k) ?? null, setItem: (k, v) => rows.set(k, String(v)), removeItem: (k) => rows.delete(k) } }
const window = { localStorage: storage(), sessionStorage: storage(), location: { origin: 'https://app.test' }, addEventListener() {}, removeEventListener() {}, setTimeout: () => 1, clearTimeout() {} }
const values = []
let cursor = 0
let effects = []
const hooks = {
  useState(initial) { const i = cursor++; if (!(i in values)) values[i] = typeof initial === 'function' ? initial() : initial; return [values[i], (next) => { values[i] = typeof next === 'function' ? next(values[i]) : next }] },
  useRef(initial) { const i = cursor++; return (values[i] ||= { current: initial }) },
  useCallback(fn) { return fn },
  useEffect(fn) { effects.push(fn) },
}
const replies = []
let scope
function load(relative, extra) {
  const js = ts.transpileModule(fs.readFileSync(path.join(root, relative), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText
  const exports = {}
  vm.runInNewContext(js, { exports, require: extra, window, globalThis: { crypto: { randomUUID: () => 'runtime' } }, Date, Math, console, Promise, navigator: { onLine: true } }, { filename: relative })
  return exports
}
const tick = () => new Promise((resolve) => setImmediate(resolve))

async function main() {
  const signout = load('src/api/unresolvedSignout.ts', () => ({ getSyncServerUrl: () => 'https://one.test' }))
  scope = load('src/api/actorReadScope.ts', (name) => (name.includes('unresolvedSignout') ? signout : { getSyncServerUrl: () => 'https://one.test' }))
  const shifts = load('src/components/pos/ShiftGate.tsx', (name) => {
    if (name === 'react') return hooks
    if (name.includes('actorReadScope')) return scope
    if (name.includes('shiftTransport')) return { fetchCurrentShift: () => new Promise((resolve) => replies.push(resolve)) }
    return {}
  })
  const render = () => { cursor = 0; effects = []; return shifts.useSharedShift(1, 7, 'per_account') }

  render(); effects.forEach((effect) => effect())
  assert.equal(replies.length, 1)
  replies[0]({ needs_registration: true }); await tick(); await tick()
  const view = render()
  assert.equal(view.state.needs_registration, true)

  // A read that is still on its way when the write lands.
  const slow = view.refresh()
  scope.invalidateActorReadChannel('shifts')
  view.publish({ is_open: true, from: 'open' })
  assert.equal(render().state?.from, 'open', 'the answer of the write reaches the mounted control')

  const after = view.refresh()
  assert.equal(replies.length, 3, 'the read after the write is its own request')
  replies[1]({ needs_registration: true, from: 'old' }); await slow
  assert.equal(render().state?.from, 'open', 'a read begun before the write is dropped')
  replies[2]({ is_open: true, from: 'current' }); await after
  assert.equal(render().state?.from, 'current', 'the read after the write is taken')
  console.log('PASS the shared shift state follows a shift write without a reload')
}

main().catch((error) => { console.error(error); process.exit(1) })
