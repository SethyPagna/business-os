// A till whose start-up read the database missed is not blocked, and until 6.0.4338 it went on with the built-in values (another rate, no tax,
// other payment methods) until somebody reloaded. Now it asks until the shop's own settings are there.
// The code is cut out of AppContext.tsx and run; the timers are the test's own.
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
  for (let i = 0; i < 40; i += 1) await tick()
  assert.equal(state.waits.at(-1), 60, "a shop that has used up its day is asked once a minute, not all the time")
  assert.ok(ASK_AGAIN_SECONDS.slice(0, 14).reduce((sum, wait) => sum + wait, 0) <= 64, 'the first minute is asked closely')
  const before = asked
  stop()
  await tick()
  assert.equal(asked, before, 'stopped is stopped')
}

// --- AppContext: loadSettings, the asking and startWithoutSettings, cut out and run together ---
const from = source.indexOf('  const loadSettings = useCallback('), to = source.indexOf('  type LocalBusinessStateResetOptions', from)
assert.ok(from > 0 && to > from, 'the three stand together in AppContext.tsx')
const block = ts.transpileModule(source.slice(from, to), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText

type Answer = () => Promise<Record<string, string>>
/** One page with its own state. `copy` answers an ordinary read (server first, then the device's copy), `server` only the server. */
function page(answers: { copy: Answer; server: Answer }) {
  const now = { settings: {} as Record<string, string>, owed: false, user: { id: 7 } as object | null, asked: 0 }
  let ask: null | (() => Promise<unknown>) = null
  const parts = {
    useCallback: (fn: unknown) => fn, useEffect: (run: () => (() => void) | undefined) => { run() },
    askAgain: (next: () => Promise<unknown>) => { ask = next; return () => { ask = null } },
    user: now.user, settingsOwed: false, setSettingsOwed: (value: boolean) => { now.owed = value },
    getStoredUserPayload: () => now.user, mergeSettingsWithDeviceOverrides: (value: object) => ({ ...value }), setSettings: (value: Record<string, string>) => { now.settings = value; ref.current = value },
    writeStoredSessionDuration() {}, setLanguage() {}, setTheme() {}, APP_SETTINGS_LOAD_TIMEOUT_MS: 9000, withLoaderTimeout: (run: () => Promise<unknown>) => run(),
    getAppApi: () => ({ getSettings: (options: { serverOnly?: boolean }) => { now.asked += 1; return options.serverOnly ? answers.server() : answers.copy() } }),
    getErrorMessage: String, console: { warn() {} },
  }
  const ref = { current: now.settings }
  const render = () => new Function(...Object.keys(parts), 'settingsRef', `${block}\nreturn { startWithoutSettings }`)(...Object.values({ ...parts, user: now.user, settingsOwed: now.owed }), ref) as { startWithoutSettings: () => Promise<void> }
  // What React does: the effect of the last render ends, the next one starts.
  return { now, render: () => { ask = null; return render() }, tick: async () => { await ask?.(); await settle() }, asking: () => ask !== null }
}

const shop = { exchange_rate: '4080', tax_rate: '10' }, old = { exchange_rate: '4000' }
const refused: Answer = () => Promise.reject(new Error('database_unreachable'))

// A normal start asks nothing; a missed one shows the copy of this device, then asks the server until it answers, and stops.
{
  let server: Answer = refused
  const p = page({ copy: async () => old, server: () => server() })
  let app = p.render()
  assert.deepEqual([p.asking(), p.now.asked], [false, 0], 'a normal start costs no extra request')
  await app.startWithoutSettings()
  assert.deepEqual(p.now.settings, old, "at once this device's copy, better than the built-in values")
  p.render()
  assert.equal(p.asking(), true)
  await p.tick()
  assert.deepEqual([p.now.settings, p.now.owed], [old, true], 'the copy does not count as an answer, a refused try leaves everything as it is')
  server = async () => shop
  await p.tick()
  assert.deepEqual([p.now.settings, p.now.owed], [shop, false], "the shop's own settings")
  app = p.render()
  assert.equal(p.asking(), false, 'and the asking ends')
  // Somebody else signs in later on the same page and that start is missed too.
  await app.startWithoutSettings()
  p.render()
  assert.equal(p.asking(), true, 'the second person is asked for as well')
}

// The copy may come late: nothing is asked before it is there, so it can never cover the shop's answer.
{
  let late = (_value: Record<string, string>) => {}
  const p = page({ copy: () => new Promise((done) => { late = done }), server: async () => shop })
  const started = p.render().startWithoutSettings()
  await settle()
  p.render()
  assert.equal(p.asking(), false, 'the copy is still on its way')
  late(old); await started
  p.render(); await p.tick()
  assert.deepEqual(p.now.settings, shop)
}

// Nobody signed in: nothing is asked, whatever is owed.
{
  const p = page({ copy: async () => old, server: async () => shop })
  await p.render().startWithoutSettings()
  p.now.user = null
  p.render()
  assert.equal(p.asking(), false)
}

// --- where it is used: the start (a failed read, no connection) and both sign-ins; a start that brought settings ends it ---
assert.equal(source.split('startWithoutSettings()').length - 1, 4)
assert.match(source, /if \(!bootstrap\) \{\s*runStartupHealthProbe\(\)\s*void startWithoutSettings\(\)/)
assert.match(source, /if \(bootstrap\?\.offline\) \{\s*setSyncServerUnreachable\(true\)\s*void startWithoutSettings\(\)/)
assert.match(source, /if \(Object\.keys\(payloadSettings\)\.length\) setSettingsOwed\(false\)/)

console.log('settings after a missed start: all checks passed')
