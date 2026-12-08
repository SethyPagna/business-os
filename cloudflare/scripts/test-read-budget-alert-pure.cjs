'use strict'
// The daily allowance governor's Telegram alert (lib/readBudgetAlert.ts, lib/telegram.ts sendTelegramGovernorAlert): one message per zone per UTC day.
// What it pins: the claim is INSERT ... ON CONFLICT DO NOTHING RETURNING on quota_usage governor_alert_<zone> and only the caller whose insert returned a row
// sends (two isolates, one message); a second request the same day sends nothing and does not even claim again; a new UTC day sends again; each zone has its
// own message; green sends nothing; a claim or a send that fails never throws into the request (the promise handed to waitUntil resolves), a failed claim is
// retried by the next request and a failed send is not repeated that day; the message is English and Khmer, short, goes to the chat and the Alerts topic, and
// says "Report only" unless the governor enforces. (The middleware's own timing is pinned by test-read-budget-admission-pure.cjs.)
// NO network and no real chat: fetch is replaced before anything loads, the bot token is a placeholder, the settings are a migrated in-memory chain.
// Mutation hooks: READ_BUDGET_ALERT_SOURCE points the loader at another copy of lib/readBudgetAlert.ts.
// Run (from cloudflare/): node scripts/test-read-budget-alert-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
const ts = require('typescript')
const { openDb } = require('./harness/d1compat.cjs')

const SRC = path.join(__dirname, '..', 'src')
const ROOT = path.join(__dirname, '..')
const sent = []
globalThis.fetch = async (url, init) => {
  assert.ok(String(url).startsWith('https://api.telegram.org/bot'), 'only the Telegram API is ever called')
  sent.push({ url: String(url), body: JSON.parse(init.body) })
  return new Response('{"ok":true}', { status: 200 })
}

const rawDb = openDb(fs.readdirSync(path.join(ROOT, 'migrations')).filter((f) => f.endsWith('.sql')).sort().map((f) => fs.readFileSync(path.join(ROOT, 'migrations', f), 'utf8').replace(/\r\n/g, '\n')))
const dbShim = {
  prepare(sql) {
    const stmt = rawDb.prepare(sql)
    return { get: async (p) => stmt.get(p), all: async (p) => stmt.all(p) || [], run: async (p) => { const r = stmt.run(p); return { changes: r.meta?.changes ?? 0 } } }
  },
  batch: (items) => rawDb.batch(items),
}
const cache = new Map()
const overrides = new Map([[path.normalize(path.join(SRC, 'lib/db.ts')), { getDb: () => dbShim }]])
const sourceOverride = new Map([[path.normalize(path.join(SRC, 'lib/readBudgetAlert.ts')), process.env.READ_BUDGET_ALERT_SOURCE]].filter(([, value]) => value))
const resolveTs = (base) => { for (const c of [base, `${base}.ts`, path.join(base, 'index.ts')]) if (fs.existsSync(c) && fs.statSync(c).isFile()) return c; return base }
function load(file) {
  const key = path.normalize(file)
  if (overrides.has(key)) return overrides.get(key)
  if (cache.has(key)) return cache.get(key)
  const { outputText } = ts.transpileModule(fs.readFileSync(sourceOverride.get(key) || key, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }, fileName: key })
  const mod = { exports: {} }
  cache.set(key, mod.exports)
  const req = Module.createRequire(key)
  new Function('exports', 'require', 'module', outputText)(mod.exports, (r) => (r.startsWith('.') ? load(resolveTs(path.resolve(path.dirname(key), r))) : req(r)), mod)
  cache.set(key, mod.exports)
  return mod.exports
}
const alert = load(path.join(SRC, 'lib/readBudgetAlert.ts'))
const telegram = load(path.join(SRC, 'lib/telegram.ts'))
const KHMER = /[ក-៿]/
const setSetting = (key, value) => rawDb.exec(`INSERT INTO settings(key,value) VALUES('${key}','${value}') ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
const ENV = { DB: {}, TELEGRAM_BOT_TOKEN: 'PLACEHOLDER-TOKEN-NOT-A-REAL-BOT' }
const DAY1 = Date.UTC(2026, 11, 9, 5, 0, 0)
const DAY2 = Date.UTC(2026, 11, 10, 0, 0, 1)
const reading = (zone, readPercent = 72, writtenPercent = 3) => ({ zone, readZone: zone, writtenZone: 'green', readPercent, writtenPercent, exhausted: false })
const claimRows = () => rawDb.prepare("SELECT resource, window_key, used FROM quota_usage WHERE resource LIKE 'governor_alert_%' ORDER BY resource, window_key").all()
let passed = 0
const check = async (name, run) => { sent.length = 0; rawDb.exec("DELETE FROM quota_usage WHERE resource LIKE 'governor_alert_%'"); await run(); passed += 1; console.log(`PASS ${name}`) }

// An isolate: its own memory, the real claim against the shared database, a recording send.
function isolate(clock, extra = {}) {
  const calls = { claims: 0, sends: [], logs: [] }
  const alerter = alert.createGovernorAlerter({
    now: () => clock.t,
    claim: async (env, zone, day) => { calls.claims += 1; return alert.claimGovernorAlert(dbShim, zone, day) },
    send: async (env, detail) => { calls.sends.push(detail); return true },
    log: (message) => calls.logs.push(message),
    ...extra,
  })
  return { alerter, calls }
}

async function main() {
  setSetting('telegram_chat_id', '555000111'); setSetting('telegram_topic_alerts', '42')

  await check('the claim is one statement: the first caller for a zone and day gets a row, the second gets none, another zone or day is a new claim', async () => {
    assert.match(alert.GOVERNOR_ALERT_CLAIM_SQL, /INSERT INTO quota_usage[\s\S]*ON CONFLICT\(resource, window_key\) DO NOTHING[\s\S]*RETURNING/)
    assert.equal(await alert.claimGovernorAlert(dbShim, 'red', '2026-12-09'), true)
    assert.equal(await alert.claimGovernorAlert(dbShim, 'red', '2026-12-09'), false)
    assert.equal(await alert.claimGovernorAlert(dbShim, 'black', '2026-12-09'), true)
    assert.equal(await alert.claimGovernorAlert(dbShim, 'red', '2026-12-10'), true)
    assert.deepEqual(claimRows().map((row) => `${row.resource}@${row.window_key}`), ['governor_alert_black@2026-12-09', 'governor_alert_red@2026-12-09', 'governor_alert_red@2026-12-10'])
  })

  await check('once per zone per UTC day: a second request the same day sends nothing and does not claim again', async () => {
    const clock = { t: DAY1 }
    const one = isolate(clock)
    const detail = alert.alertDetailOf(reading('red', 86), true)
    assert.equal(one.alerter.due(reading('red', 86)), true)
    assert.equal(await one.alerter.announce(ENV, detail), true)
    assert.equal(one.alerter.due(reading('red', 86)), false, 'this isolate has done its claim for today')
    assert.equal(await one.alerter.announce(ENV, detail), false)
    assert.equal(one.calls.claims, 1)
    assert.equal(one.calls.sends.length, 1)
    assert.deepEqual(one.calls.sends[0], { zone: 'red', percent: 86, enforcing: true })
  })

  await check('two isolates see the same zone: one message (the database claim decides, not the memory)', async () => {
    const clock = { t: DAY1 }
    const a = isolate(clock), b = isolate(clock)
    const detail = alert.alertDetailOf(reading('amber'), false)
    const results = await Promise.all([a.alerter.announce(ENV, detail), b.alerter.announce(ENV, detail)])
    assert.deepEqual(results.slice().sort(), [false, true])
    assert.equal(a.calls.sends.length + b.calls.sends.length, 1)
    assert.equal(a.calls.claims + b.calls.claims, 2)
  })

  await check('a new UTC day sends again, a zone entered later the same day sends its own, and green never sends', async () => {
    const clock = { t: DAY1 }
    const one = isolate(clock)
    assert.equal(one.alerter.due(reading('green', 10)), false)
    assert.equal(alert.alertDetailOf(reading('green', 10), true), null)
    assert.equal(await one.alerter.announce(ENV, alert.alertDetailOf(reading('amber', 71), true)), true)
    assert.equal(await one.alerter.announce(ENV, alert.alertDetailOf(reading('red', 86), true)), true)
    assert.equal(await one.alerter.announce(ENV, alert.alertDetailOf(reading('red', 90), true)), false)
    clock.t = DAY2
    assert.equal(one.alerter.due(reading('red', 86)), true, 'the memory is per UTC day')
    assert.equal(await one.alerter.announce(ENV, alert.alertDetailOf(reading('red', 86), true)), true)
    assert.deepEqual(one.calls.sends.map((detail) => detail.zone), ['amber', 'red', 'red'])
    assert.equal(claimRows().length, 3)
  })

  await check('the alert shows the worse of the read and written percentages', () => {
    assert.equal(alert.alertDetailOf(reading('red', 40, 88), true).percent, 88)
    assert.equal(alert.alertDetailOf(reading('red', 91, 3), false).percent, 91)
  })

  await check('a failed send never throws into the request and is not repeated that day; a failed claim is retried by the next request', async () => {
    const clock = { t: DAY1 }
    const failingSend = isolate(clock, { send: async () => { throw new Error('telegram down') } })
    const detail = alert.alertDetailOf(reading('black', 96), true)
    assert.equal(await failingSend.alerter.announce(ENV, detail), false)
    assert.equal(await failingSend.alerter.announce(ENV, detail), false)
    assert.equal(failingSend.calls.logs.length, 1)
    const other = isolate(clock)
    assert.equal(await other.alerter.announce(ENV, detail), false, 'the claim exists, so no isolate sends it again today')
    let tries = 0
    const failingClaim = isolate(clock, { claim: async () => { tries += 1; if (tries === 1) throw new Error('d1 down'); return true } })
    assert.equal(await failingClaim.alerter.announce(ENV, alert.alertDetailOf(reading('amber'), true)), false)
    assert.equal(failingClaim.alerter.due(reading('amber')), true, 'still due after a failed claim')
    assert.equal(await failingClaim.alerter.announce(ENV, alert.alertDetailOf(reading('amber'), true)), true)
    assert.equal(failingClaim.calls.sends.length, 1)
  })

  await check('the real send: English and Khmer, short, to the chat and the Alerts topic, never muted by a category switch', async () => {
    const text = telegram.formatGovernorAlert('Leang Cosmetics', { zone: 'red', percent: 86, enforcing: true })
    assert.ok(KHMER.test(text) && /Today's database allowance is 86% used/.test(text) && /Big reports, long date ranges and exports are paused until 07:00/.test(text))
    assert.ok(text.includes('Leang Cosmetics'))
    assert.ok(!/\$|usd|riel/i.test(text), 'no money in the alert')
    assert.ok(text.length < 500, `concise: ${text.length}`)
    assert.match(telegram.formatGovernorAlert('Shop', { zone: 'black', percent: 96, enforcing: true }), /Only selling, payments, returns, shifts, sign-in, receipts and Stock In work until 07:00\./)
    const test = telegram.formatGovernorAlert('Shop', { zone: 'black', percent: 96, enforcing: false })
    assert.match(test, /Report only: nothing is paused/)
    assert.ok(test.includes('ត្រឹមតែរាយការណ៍៖ មិនមានអ្វីត្រូវបានផ្អាកទេ។'))
    const black = telegram.formatGovernorAlert('Shop', { zone: 'black', percent: 96, enforcing: true })
    assert.ok(black.includes('ការប្រគល់មកវិញ') && !black.includes('ការប្រគល់ទំនិញ'), "the app's own word for returns (km.json), not the one for handing over goods")
    assert.ok(black.includes('បានប្រើ 96% នៃដែនកំណត់មូលដ្ឋានទិន្នន័យថ្ងៃនេះ'), 'the heading reads: used 96% of today\'s database limit')
    assert.ok(!black.includes('ដែនកំណត់មូលដ្ឋានទិន្នន័យថ្ងៃនេះបានប្រើ'), 'the clumsy old heading is gone')
    assert.ok(black.includes('ស្តុកចូល') && !black.includes('ការបញ្ចូលស្តុក') && !black.includes('ការទទួលស្តុក'), "the pack's own stock_in word, said the same way as the English 'Stock In'")
    assert.ok(black.split('\n').every((line) => line.length < 200), 'every line short')
    assert.doesNotMatch(test, /Only selling/)
    for (const key of ['sales', 'status', 'returns', 'fees', 'stock_in', 'stock_out', 'products', 'reviews', 'stock_alert']) setSetting(`telegram_${key}_enabled`, 'false')
    const clock = { t: DAY1 }
    const real = alert.createGovernorAlerter({ now: () => clock.t })
    assert.equal(await real.announce(ENV, { zone: 'red', percent: 86, enforcing: false }), true)
    assert.equal(sent.length, 1)
    assert.deepEqual([sent[0].body.chat_id, sent[0].body.message_thread_id], ['555000111', 42])
    assert.ok(sent[0].body.text.includes('86%') && sent[0].body.text.includes('Report only'))
    assert.equal(await real.announce(ENV, { zone: 'red', percent: 90, enforcing: false }), false)
    assert.equal(sent.length, 1, 'the second request of the day sends nothing')
  })

  await check('Telegram off or unconfigured stays quiet, and a send that fails answers false without throwing', async () => {
    setSetting('telegram_automation_enabled', 'false')
    assert.equal(await telegram.sendTelegramGovernorAlert(ENV, { zone: 'red', percent: 86, enforcing: true }), false)
    setSetting('telegram_automation_enabled', 'true')
    assert.equal(await telegram.sendTelegramGovernorAlert({ DB: {}, TELEGRAM_BOT_TOKEN: '' }, { zone: 'red', percent: 86, enforcing: true }), false, 'no token')
    assert.equal(sent.length, 0)
    const real = globalThis.fetch
    globalThis.fetch = async () => { throw new Error('offline') }
    try { assert.equal(await telegram.sendTelegramGovernorAlert(ENV, { zone: 'red', percent: 86, enforcing: true }), false) } finally { globalThis.fetch = real }
  })

  await check('the REAL sender failing (Telegram unreachable: it answers false, it never throws) through the alerter: the promise handed to waitUntil resolves, the claim stays, nothing is resent that day', async () => {
    setSetting('telegram_automation_enabled', 'true')
    const real = globalThis.fetch
    globalThis.fetch = async () => { throw new Error('offline') }
    try {
      const clock = { t: DAY1 }
      const a = alert.createGovernorAlerter({ now: () => clock.t, log: () => {} })
      const detail = { zone: 'red', percent: 86, enforcing: true }
      assert.equal(await a.announce(ENV, detail), false)
      assert.equal(claimRows().length, 1, 'the claim row is kept')
      assert.equal(await alert.createGovernorAlerter({ now: () => clock.t, log: () => {} }).announce(ENV, detail), false, 'another isolate finds the claim and sends nothing')
    } finally { globalThis.fetch = real }
    assert.equal(sent.length, 0)
  })
  // The middleware's own behaviour (after the route, call room, Free only, never on a refusal) is pinned by running it: test-read-budget-admission-pure.cjs.

  console.log(`\n${passed} checks passed`)
}
main().catch((error) => { console.error(error); process.exit(1) })
