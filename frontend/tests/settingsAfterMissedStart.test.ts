// A till whose start-up read the database missed is not blocked, and until 6.0.4338 it went on with the built-in values (another rate, no tax,
// other payment methods) until somebody reloaded. Now it asks until the shop's own settings are there.
// The effect and the two readers are cut out of AppContext.tsx and run; the timers are the test's own.
// Run: node tests/settingsAfterMissedStart.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { ASK_AGAIN_SECONDS, askAgain } from '../src/app/askAgain.ts'

const source = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/AppContext.tsx'), 'utf8').replace(/\r\n/g, '\n')
const settle = async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve() }

/** Timers that run when the test says so; `waits` holds every wait asked for, in seconds. */
function clock() {
  const state = { waits: [] as number[], pending: null as null | (() => void), visible: true }
  return {
    state,
    timers: {
      set: (run: () => void, ms: number) => { state.waits.push(ms / 1000); state.pending = run; return 1 },
      clear: () => { state.pending = null },
      visible: () => state.visible,
    },
    tick: async () => { const run = state.pending; state.pending = null; run?.(); await settle() },
  }
}

// --- one try at a time, slower later, none while the page is hidden, none after the stop ---
{
  const { state, timers, tick } = clock()
  let asked = 0
  let finish = () => {}
  const stop = askAgain(() => { asked += 1; return asked === 2 ? new Promise<void>((done) => { finish = done }) : Promise.reject(new Error('no answer')) }, timers)
  assert.deepEqual([asked, state.waits], [0, [1]], 'the first try comes after a second')
  await tick()
  assert.deepEqual([asked, state.waits], [1, [1, 3]], 'a failed try leads to the next')
  await tick()
  assert.equal(state.pending, null, 'nothing is planned while a try is under way')
  finish(); await settle()
  assert.equal(state.waits.at(-1), 5)
  state.visible = false
  await tick()
  assert.equal(asked, 2, 'a hidden page asks nothing')
  assert.ok(state.pending, 'and looks again later')
  state.visible = true
  for (let i = 0; i < 20; i += 1) await tick()
  assert.equal(state.waits.at(-1), 15, 'a long outage is asked every fifteen seconds')
  assert.equal(ASK_AGAIN_SECONDS.reduce((sum, wait) => sum + wait, 0) < 90, true, 'the first minute and a bit is asked closely')
  const before = asked
  stop()
  await tick()
  assert.equal(asked, before, 'stopped is stopped')
}

// --- when AppContext asks ---
const from = source.indexOf('  const signedIn = !!user'), to = source.indexOf('  }, [authReady, loadSettings, publicMode, shopSettingsRead, signedIn])', from)
assert.ok(from > 0 && to > from, 'the effect stands in AppContext.tsx')
const effect = ts.transpileModule(`${source.slice(from, to)}  }, [])`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
let how: unknown = null
function asks(now: { publicMode?: boolean; authReady?: boolean; user?: object | null; shopSettingsRead?: boolean }): { asks: boolean; stopped: boolean } {
  const state = { publicMode: false, authReady: true, user: { id: 7 }, shopSettingsRead: false, ...now }
  let started = false, stopped = false
  const useEffect = (run: () => (() => void) | undefined) => { run()?.() }
  new Function('useEffect', 'askAgain', 'loadSettings', 'publicMode', 'authReady', 'user', 'shopSettingsRead', effect)(
    useEffect, (ask: () => unknown) => { started = true; ask(); return () => { stopped = true } }, async (options: unknown) => { how = options; return {} }, state.publicMode, state.authReady, state.user, state.shopSettingsRead)
  return { asks: started, stopped }
}
assert.deepEqual(asks({}), { asks: true, stopped: true }, 'signed in and nothing read yet: it asks, and leaving the page ends it')
assert.deepEqual(how, { serverOnly: true }, "the copy kept on this device may be old: the server is asked")
assert.equal(asks({ shopSettingsRead: true }).asks, false, 'the settings are here')
assert.equal(asks({ user: null }).asks, false, 'nobody is signed in')
assert.equal(asks({ authReady: false }).asks, false, 'the start itself is still reading')
assert.equal(asks({ publicMode: true }).asks, false, 'the public shop has its own reading')

// --- only the shop's own settings end it ---
const reader = (head: string, tail: string) => { const at = source.indexOf(head); return source.slice(at, source.indexOf(tail, at)) }
const load = reader('  const loadSettings = useCallback(', '  const signedIn = !!user')
const answered = load.slice(load.indexOf("'App settings'"), load.indexOf('} catch'))
assert.match(answered, /if \(options\?\.serverOnly && serverSettings && Object\.keys\(serverSettings\)\.length\) setShopSettingsRead\(true\)/, 'an answer of the server ends it, the copy on this device does not')
assert.match(load, /api\.getSettings\?\.\(\{ force: [^}]*serverOnly: options\?\.serverOnly === true \}\)/, 'and the wish reaches the reader (api/settingsTransport.ts)')
assert.equal(load.split('setShopSettingsRead(').length, 2, 'and neither the built-in values nor a failed read does')
const apply = reader('  const applyBootstrapPayload = useCallback(', '    if (nextUser) {')
assert.match(apply, /if \(Object\.keys\(payloadSettings\)\.length\) setShopSettingsRead\(true\)/, 'a start that brought settings never asks a second time')
assert.equal(source.split('setShopSettingsRead(').length, 3, 'no other place ends it')

// --- right after the missed read, the copy on this device is better than the built-in values ---
const start = reader("              .then(() => readAppBootstrap('App bootstrap'))", '                if (bootstrap?.offline) {')
assert.match(start, /if \(!bootstrap\) \{\s*runStartupHealthProbe\(\)\s*loadSettings\(\)\.catch/)

console.log('settings after a missed start: all checks passed')
