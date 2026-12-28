// A till whose start-up read the database missed is not blocked, and until 6.0.4338 it went on with the built-in values (another rate, no tax,
// other payment methods) until somebody reloaded. Now it asks until the shop's own settings are there.
// The code is cut out of AppContext.tsx and run; the timers are the test's own.
// Run: node tests/settingsAfterMissedStart.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { setSyncServerUrl } from '../src/api/http.ts'
import { getSettings } from '../src/api/settingsTransport.ts'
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

// --- AppContext: the start-up read, loadSettings, the asking and what happens on a change or a new connection, cut out and run together ---
const from = source.indexOf('  const readAppBootstrap = useCallback('), to = source.indexOf('  type LocalBusinessStateResetOptions', from)
assert.ok(from > 0 && to > from, 'the three stand together in AppContext.tsx')
const cut = (a: string, b: string) => { const at = source.indexOf(a), end = source.indexOf(b, at); assert.ok(at > 0 && end > at, a); return source.slice(at, end) }
const ask = cut('  const askForSettings = useCallback(', '  const connectionDropped')
const change = cut("      if (channel === 'settings' && detail.reason !== FOREGROUND_RESUME_REASON", '      syncScheduler.schedule(')
const status = cut('    const onStatus = (e: Event) => {', '    // websocket.ts announces')
const block = ts.transpileModule(`${ask}${source.slice(from, to)}${status}\nconst changedElsewhere = () => { const channel = 'settings', detail = { payload: {} }; ${change} }`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText

type Answer = () => Promise<Record<string, string>>
/** One page with its own state. `copy` answers an ordinary read (server first, then the device's copy), `server` only the server. */
function page(answers: { copy: Answer; server: Answer; start?: () => Promise<unknown> }) {
  const now = { settings: {} as Record<string, string>, owed: 0, user: { id: 7 } as object | null, asked: 0 }
  let ask: null | (() => Promise<unknown>) = null
  const news = { current: 0 }, dropped = { current: false }
  const parts = {
    useCallback: (fn: unknown) => fn, useEffect: (run: () => (() => void) | undefined) => { run() },
    askAgain: (next: () => Promise<unknown>) => { ask = next; return () => { ask = null } },
    user: now.user, settingsOwed: 0, setSettingsOwed: (value: number | ((count: number) => number)) => { now.owed = typeof value === 'function' ? value(now.owed) : value }, settingsNews: news, connectionDropped: dropped,
    window: { setTimeout: (run: () => void) => run() }, SYNC: {}, isOwnSettingsWrite: () => false, FOREGROUND_RESUME_REASON: 'seen again',
    eventDetail: (value: unknown) => value, setSyncConnected() {}, setSyncServerUnreachable() {}, APP_BOOTSTRAP_TIMEOUT_MS: 9000,
    getStoredUserPayload: () => now.user, mergeSettingsWithDeviceOverrides: (value: object) => ({ ...value }), setSettings: (value: Record<string, string>) => { now.settings = value; ref.current = value },
    writeStoredSessionDuration() {}, setLanguage() {}, setTheme() {}, APP_SETTINGS_LOAD_TIMEOUT_MS: 9000, withLoaderTimeout: (run: () => Promise<unknown>) => run(),
    getAppApi: () => ({ getAppBootstrap: () => answers.start?.(), getSettings: (options: { serverOnly?: boolean }) => { now.asked += 1; return options.serverOnly ? answers.server() : answers.copy() } }),
    getErrorMessage: String, console: { warn() {} },
  }
  const ref = { current: now.settings }
  const render = () => new Function(...Object.keys(parts), 'settingsRef', `${block}\nreturn { startWithoutSettings, loadSettings, changedElsewhere, readAppBootstrap, onStatus }`)(...Object.values({ ...parts, user: now.user, settingsOwed: now.owed }), ref) as { startWithoutSettings: () => Promise<void>; loadSettings: (options?: { force?: boolean }) => Promise<unknown>; changedElsewhere: () => void; readAppBootstrap: () => Promise<unknown>; onStatus: (value: { connected: boolean }) => void }
  // What React does: the effect of the last render ends, the next one starts.
  const saveHere = (value: Record<string, string>) => { news.current += 1; now.settings = value; ref.current = value }
  return { now, saveHere, render: () => { ask = null; return render() }, tick: async () => { await ask?.(); await settle() }, asking: () => ask !== null }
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
  assert.deepEqual([p.now.settings, p.now.owed], [old, 1], 'the copy does not count as an answer, a refused try leaves everything as it is')
  server = async () => shop
  await p.tick()
  assert.deepEqual([p.now.settings, p.now.owed], [shop, 0], "the shop's own settings")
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

// Another device changes the settings: only the server's answer is taken, never the copy, and a second change asks again even when an answer to the first is under way.
{
  let answers: Array<(value: Record<string, string>) => void> = []
  let server: Answer = refused
  const p = page({ copy: async () => old, server: () => server() })
  p.saveHere(shop)
  let app = p.render()
  app.changedElsewhere(); app = p.render()
  await p.tick()
  assert.deepEqual([p.now.settings, p.now.owed], [shop, 1], 'a refused read leaves good settings alone and is asked again')
  server = () => new Promise((done) => { answers.push(done) })
  const first = p.tick()
  app.changedElsewhere(); app = p.render()
  answers[0]({ exchange_rate: '4090' }); await first
  assert.deepEqual([p.now.settings, p.now.owed > 0], [shop, true], 'an answer from before the second change is old')
  const second = p.tick()
  answers[1]({ exchange_rate: '4100' }); await second
  assert.deepEqual([p.now.settings, p.now.owed], [{ exchange_rate: '4100' }, 0])
  // A setting saved here while a read is under way stays.
  answers = []
  app.changedElsewhere(); p.render()
  const third = p.tick()
  p.saveHere({ exchange_rate: '4200' })
  answers[0]({ exchange_rate: '4100' }); await third
  assert.deepEqual([p.now.settings.exchange_rate, p.now.owed > 0], ['4200', true])
}

// A connection that dropped and came back may have missed a change: asked once. The first connection of a start asks nothing.
{
  const p = page({ copy: async () => old, server: async () => shop })
  const app = p.render()
  app.onStatus({ connected: true }); assert.equal(p.now.owed, 0)
  app.onStatus({ connected: false }); app.onStatus({ connected: false }); assert.equal(p.now.owed, 0, 'nothing is asked while it is down')
  app.onStatus({ connected: true }); app.onStatus({ connected: true }); assert.equal(p.now.owed, 1)
}

// A slow start-up read ends after a change was told: its settings are old, so the server is asked.
{
  let started = (_value: unknown) => {}
  const p = page({ copy: async () => old, server: async () => shop, start: () => new Promise((done) => { started = done }) })
  const app = p.render(), quiet = app.readAppBootstrap()
  started({}); await quiet; assert.equal(p.now.owed, 0, 'an undisturbed start asks nothing')
  const slow = app.readAppBootstrap()
  p.saveHere(shop)
  started({ settings: old }); await slow; assert.equal(p.now.owed, 1)
}

// Review after a refused rate asks for the newest values and gets them, also when the page has heard of a change meanwhile.
{
  let answer = (_value: Record<string, string>) => {}
  const p = page({ copy: () => new Promise((done) => { answer = done }), server: async () => shop })
  p.saveHere(old)
  const app = p.render(), pressed = app.loadSettings({ force: true })
  app.changedElsewhere(); answer(shop)
  assert.deepEqual([await pressed, p.now.settings], [shop, old])
}

// The asking makes its own request: an ordinary read still under way was asked before the change and may bring the old rate.
{
  const realFetch = globalThis.fetch, waiting: Array<(settings: Record<string, string>) => void> = []
  globalThis.fetch = (() => new Promise((done) => { waiting.push((settings) => done(new Response(JSON.stringify(settings), { headers: { 'content-type': 'application/json' } }))) })) as typeof fetch
  try {
    setSyncServerUrl('https://sync.example.test')
    const sent = async (count: number) => { for (let i = 0; i < 50 && waiting.length < count; i += 1) await new Promise((done) => setTimeout(done, 5)); return waiting.length }
    void getSettings().catch(() => {})
    assert.equal(await sent(1), 1)
    const asking = getSettings({ serverOnly: true })
    asking.catch(() => {})
    assert.equal(await sent(2), 2, 'not the answer of the slow read')
    waiting[1]({ exchange_rate: '4150' }); waiting[0]({ exchange_rate: '4080' })
    assert.equal((await asking).exchange_rate, '4150')
  } finally { globalThis.fetch = realFetch; setSyncServerUrl('') }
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
// A sign-in whose start-up read was lost comes back as an empty 'offline' answer: that is a missed start too.
assert.equal(source.split('else if (bootstrap && !bootstrap.offline) {').length - 1, 2)
// What was asked before a start-up answer or a save of this device is old.
assert.match(source, /if \(Object\.keys\(payloadSettings\)\.length\) settingsNews\.current \+= 1/)
assert.match(source, /settingsNews\.current \+= 1\n\s*settingsRef\.current = \{ \.\.\.settingsRef\.current, \.\.\.adopted \}/)

console.log('settings after a missed start: all checks passed')
