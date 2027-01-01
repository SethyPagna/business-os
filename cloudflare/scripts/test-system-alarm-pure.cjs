'use strict'
// Alarms about the system itself (lib/systemAlarm.ts, wording and send in lib/telegram.ts): a failed job, five server errors of one part, a daily limit past
// 70% and 90%, a database that refuses. Before this a failed backup or import was written down where nobody looks.
//
// What it pins: at most one message per cause per hour whatever isolate sees it; a daily job once a day; the System alarms topic, else the summary topic;
// English and Khmer; no error text, id or path in a message; nothing sent while Telegram is off; with the database down the chat comes from KV and the hour
// is still kept; an alarm never throws; and each place that knows of a failure really raises one (cron, queue, limit, errors).
// NO network and no real chat: fetch is replaced before anything loads, the bot token is a placeholder, the settings are a migrated in-memory chain.
// Run (from cloudflare/): node scripts/test-system-alarm-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
const ts = require('typescript')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const SRC = path.join(__dirname, '..', 'src')
const sent = []
let telegramStatus = 200 // 0: Telegram does not answer in time
globalThis.fetch = async (url, init) => {
  assert.ok(String(url).startsWith('https://api.telegram.org/bot'), 'only the Telegram API is ever called')
  sent.push(JSON.parse(init.body))
  if (telegramStatus === 0) throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
  return new Response(telegramStatus === 200 ? '{"ok":true}' : '{"ok":false,"description":"chat not found"}', { status: telegramStatus })
}

const rawDb = openDb(loadAll())
let databaseDown = false
const statements = []
const dbShim = {
  prepare(sql) {
    if (databaseDown) throw new Error("D1_ERROR: Your account has exceeded D1's free tier daily row write limit.")
    statements.push(sql)
    const stmt = rawDb.prepare(sql)
    return { get: async (p) => stmt.get(p), all: async (p) => stmt.all(p) || [], run: async (p) => { const r = stmt.run(p); return { changes: r.meta?.changes ?? 0 } } }
  },
  batch: (items) => rawDb.batch(items),
}
const at = (file) => path.normalize(path.join(SRC, file))
const resolveTs = (base) => { for (const c of [base, `${base}.ts`, path.join(base, 'index.ts')]) if (fs.existsSync(c) && fs.statSync(c).isFile()) return c; return base }
const compiled = new Map()
const compile = (key) => {
  if (!compiled.has(key)) {
    compiled.set(key, new Function('exports', 'require', 'module', ts.transpileModule(fs.readFileSync(key, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }, fileName: key }).outputText))
  }
  return compiled.get(key)
}
// A fresh set of modules is a fresh isolate: its own memory, the same database. The files are compiled once.
function isolate(stubs = {}) {
  const cache = new Map()
  const overrides = new Map([[at('lib/db.ts'), { getDb: () => dbShim }], ...Object.entries(stubs).map(([file, value]) => [at(file), value])])
  const load = (file) => {
    const key = path.normalize(file)
    if (overrides.has(key)) return overrides.get(key)
    if (cache.has(key)) return cache.get(key)
    const mod = { exports: {} }
    cache.set(key, mod.exports)
    const req = Module.createRequire(key)
    compile(key)(mod.exports, (r) => (r.startsWith('.') ? load(resolveTs(path.resolve(path.dirname(key), r))) : req(r)), mod)
    cache.set(key, mod.exports)
    return mod.exports
  }
  return { load: (file) => load(at(file)), alarm: load(at('lib/systemAlarm.ts')) }
}
const kv = () => {
  const store = new Map()
  return { store, puts: 0, get: async (key) => (store.has(key) ? store.get(key) : null), async put(key, value) { this.puts += 1; store.set(key, String(value)) }, delete: async (key) => { store.delete(key) } }
}
const KHMER = /[ក-៿]/
const setSetting = (key, value) => (value === null
  ? rawDb.exec(`DELETE FROM settings WHERE key = '${key}'`)
  : rawDb.exec(`INSERT INTO settings(key,value) VALUES('${key}','${value}') ON CONFLICT(key) DO UPDATE SET value=excluded.value`))
const later = (minutes) => rawDb.exec(`UPDATE quota_usage SET updated_at = datetime(updated_at, '-${minutes} minutes') WHERE resource LIKE 'alarm%'`)
const newEnv = (extra = {}) => ({ DB: {}, CACHE: kv(), TELEGRAM_BOT_TOKEN: 'PLACEHOLDER-TOKEN-NOT-A-REAL-BOT', ...extra })
const BACKUP = { kind: 'job', job: 'backup' }
let passed = 0
const check = async (name, run) => {
  sent.length = 0; statements.length = 0; databaseDown = false; telegramStatus = 200
  rawDb.exec('DELETE FROM quota_usage')
  setSetting('business_name', 'Synthetic Shop'); setSetting('telegram_chat_id', '555000111'); setSetting('telegram_topic_reports', '66'); setSetting('telegram_topic_system', null)
  setSetting('telegram_automation_enabled', null); setSetting('telegram_language', null)
  await run(); passed += 1; console.log(`PASS ${name}`)
}

async function main() {
  await check('a failed job is one message, to the summary topic, in English and Khmer; the hour is shared by every isolate', async () => {
    const env = newEnv()
    assert.equal(await isolate().alarm.raiseSystemAlarm(env, BACKUP), true)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].chat_id, '555000111')
    assert.equal(sent[0].message_thread_id, 66)
    assert.match(sent[0].text, /A job failed/); assert.match(sent[0].text, /Backup/); assert.match(sent[0].text, /Synthetic Shop/)
    assert.match(sent[0].text, KHMER)
    const second = isolate()
    assert.equal(await second.alarm.raiseSystemAlarm(env, BACKUP), false, 'another isolate, same hour')
    assert.equal(await second.alarm.raiseSystemAlarm(env, { kind: 'job', job: 'import' }), true, 'another cause is its own message')
    later(59)
    assert.equal(await isolate().alarm.raiseSystemAlarm(env, BACKUP), false)
    later(2)
    assert.equal(await isolate().alarm.raiseSystemAlarm(env, BACKUP), true, 'after an hour the same failure is said again')
    assert.equal(rawDb.prepare("SELECT COUNT(*) AS n FROM quota_usage WHERE resource = 'alarm:job:backup'").get().n, 1, 'one row per cause, reused')
  })

  await check('two isolates at the same moment send one message', async () => {
    const env = newEnv()
    const results = await Promise.all([isolate(), isolate(), isolate()].map((one) => one.alarm.raiseSystemAlarm(env, BACKUP)))
    assert.equal(results.filter(Boolean).length, 1)
    assert.equal(sent.length, 1)
  })

  await check('an isolate that has just sent asks the database nothing for the same cause', async () => {
    const env = newEnv(), one = isolate()
    await one.alarm.raiseSystemAlarm(env, BACKUP)
    statements.length = 0
    for (let i = 0; i < 50; i += 1) await one.alarm.raiseSystemAlarm(env, BACKUP)
    assert.equal(statements.length, 0)
  })

  await check('the System alarms topic is used when it is set; the allowance alert follows it, and stays in Alerts without it', async () => {
    const env = newEnv()
    setSetting('telegram_topic_system', '77'); setSetting('telegram_topic_alerts', '42')
    const one = isolate()
    await one.alarm.raiseSystemAlarm(env, BACKUP)
    await one.load('lib/telegram.ts').sendTelegramGovernorAlert(env, { zone: 'amber', percent: 71, enforcing: true })
    setSetting('telegram_topic_system', null)
    await one.load('lib/telegram.ts').sendTelegramGovernorAlert(env, { zone: 'amber', percent: 71, enforcing: true })
    assert.deepEqual(sent.map((body) => body.message_thread_id), [77, 77, 42])
    const overview = one.load('lib/telegram.ts').formatTopicsOverview({ telegram_topic_reports: 66 })
    assert.match(overview, /System alarms[^\n]*: 66/, '/topics says where an empty System alarms topic really goes')
  })

  await check('Telegram off, no chat, or a refused message: nothing thrown, false', async () => {
    const env = newEnv()
    setSetting('telegram_automation_enabled', 'false')
    assert.equal(await isolate().alarm.raiseSystemAlarm(env, BACKUP), false)
    assert.equal(sent.length, 0)
    setSetting('telegram_automation_enabled', null); setSetting('telegram_chat_id', '')
    assert.equal(await isolate().alarm.raiseSystemAlarm(env, { kind: 'job', job: 'import' }), false)
    setSetting('telegram_chat_id', '555000111'); telegramStatus = 400
    assert.equal(await isolate().alarm.raiseSystemAlarm(env, { kind: 'job', job: 'pictures' }), false)
  })

  await check('a message that could not be sent does not use up the quiet time: it is tried again ten minutes later, by whoever sees the failure', async () => {
    const realNow = Date.now
    const limit = { kind: 'limit', what: 'cache', zone: 'critical', percent: 91, day: '2026-12-27' }
    try {
      for (const [alarm, down] of [[BACKUP, false], [limit, false], [{ kind: 'database-limit', daily: true }, true]]) {
        const env = newEnv(), one = isolate()
        await one.alarm.refreshAlarmTarget(env)
        databaseDown = down; telegramStatus = 400
        assert.equal(await one.alarm.raiseSystemAlarm(env, alarm), false)
        telegramStatus = 200
        assert.equal(await one.alarm.raiseSystemAlarm(env, alarm), false, 'not at once, or a refusing Telegram would be asked at every error')
        Date.now = () => realNow() + 11 * 60_000
        assert.equal(await one.alarm.raiseSystemAlarm(env, alarm), true, JSON.stringify(alarm))
        assert.equal(await isolate().alarm.raiseSystemAlarm(env, alarm), false, 'and is then said')
        Date.now = realNow; databaseDown = false
        rawDb.exec('DELETE FROM quota_usage')
      }
    } finally { Date.now = realNow }
  })

  await check('when Telegram only does not answer, the message may have arrived: the same cause is quiet for its hour', async () => {
    const realNow = Date.now, env = newEnv(), one = isolate()
    try {
      telegramStatus = 0
      assert.equal(await one.alarm.raiseSystemAlarm(env, BACKUP), false)
      const tries = sent.length
      assert.ok(tries >= 1)
      telegramStatus = 200
      Date.now = () => realNow() + 11 * 60_000
      assert.equal(await one.alarm.raiseSystemAlarm(env, BACKUP), false, 'the same isolate, ten minutes later')
      assert.equal(await isolate().alarm.raiseSystemAlarm(env, BACKUP), false, 'another isolate')
      assert.equal(sent.length, tries, 'nobody is told twice')
      later(61)
      assert.equal(await isolate().alarm.raiseSystemAlarm(env, BACKUP), true, 'after the hour it is said again')
    } finally { Date.now = realNow }
  })

  await check('with no chat yet nothing is used up: the first failure after a chat is chosen is said', async () => {
    const env = newEnv()
    setSetting('telegram_chat_id', '')
    assert.equal(await isolate().alarm.raiseSystemAlarm(env, BACKUP), false)
    assert.equal(rawDb.prepare("SELECT COUNT(*) AS n FROM quota_usage WHERE resource LIKE 'alarm:%'").get().n, 0)
    setSetting('telegram_chat_id', '555000111')
    assert.equal(await isolate().alarm.raiseSystemAlarm(env, BACKUP), true)
    assert.equal(sent.length, 1)
  })

  await check('errors of one part of the app do not silence another part, and made-up addresses share one line', async () => {
    const env = newEnv(), one = isolate()
    for (let i = 0; i < 9; i += 1) await one.alarm.noteServerError(env, '/api/auth/login')
    for (let i = 0; i < 5; i += 1) await one.alarm.noteServerError(env, '/api/sales')
    assert.deepEqual(sent.map((body) => /Where[^\n]*: ([A-Za-z ]+)/.exec(body.text)?.[1].trim()), ['Sign in', 'Sales'])
    for (let i = 0; i < 40; i += 1) await one.alarm.noteServerError(env, `/api/made-up-${i}/x`)
    assert.equal(sent.length, 3); assert.ok(!/Where|made-up/.test(sent[2].text))
    assert.equal(rawDb.prepare("SELECT COUNT(*) AS n FROM quota_usage WHERE resource LIKE 'alarm%'").get().n, 6, 'two rows per part')
  })

  await check('five server errors close to each other, counted across isolates; four, or five with a pause between them, say nothing', async () => {
    const env = newEnv()
    const a = isolate(), b = isolate()
    for (const one of [a, b, a, b]) await one.alarm.noteServerError(env, '/api/sales/12345?search=dara')
    assert.equal(sent.length, 0)
    await a.alarm.noteServerError(env, '/api/sales/12345?search=dara')
    assert.equal(sent.length, 1)
    assert.match(sent[0].text, /failed 5 times/); assert.match(sent[0].text, /Where[^\n]*Sales/)
    assert.ok(!/12345|dara|\/api/.test(sent[0].text), 'no id, no search text, no path')
    sent.length = 0
    rawDb.exec('DELETE FROM quota_usage')
    for (let i = 0; i < 4; i += 1) await isolate().alarm.noteServerError(env, '/api/returns')
    later(11)
    await isolate().alarm.noteServerError(env, '/api/returns')
    assert.equal(sent.length, 0, 'a pause of ten minutes starts the count anew')
    assert.equal(a.alarm.alarmArea('/api/import-jobs/7/apply'), 'import')
    assert.equal(a.alarm.alarmArea('/uploads/x.jpg'), null)
  })

  await check('a storm of errors costs a bounded number of statements in one isolate', async () => {
    const env = newEnv(), one = isolate()
    for (let i = 0; i < 300; i += 1) await one.alarm.noteServerError(env, '/api/pos/checkout')
    assert.equal(sent.length, 1)
    assert.ok(statements.length < 12, `${statements.length} statements`)
  })

  await check('a daily limit: one message at 70% and one at 90%, through the real counter; the next day says it again', async () => {
    const env = newEnv({ PLAN_TIER: 'free' })
    const one = isolate({ 'lib/analytics.ts': { recordAnalytics() {} } })
    const quota = one.load('lib/quotaGuard.ts')
    const day = quota.windowKeyFor('day')
    const usedTo = (n) => rawDb.exec(`INSERT INTO quota_usage(resource, window_key, used) VALUES('kv_write','${day}',${n}) ON CONFLICT(resource, window_key) DO UPDATE SET used = ${n}`)
    usedTo(699); await one.alarm.alarmForDailyLimit(env)
    assert.equal(sent.length, 0)
    statements.length = 0
    await quota.consumeQuota(env, 'kv_write', 1)
    assert.equal(statements.length, 1, 'counting a write asks the database once, also above the line: a request may ask 50 times')
    assert.equal(sent.length, 0)
    await one.alarm.alarmForDailyLimit(env)
    assert.equal(sent.length, 1); assert.match(sent[0].text, /70% used/); assert.match(sent[0].text, /Nothing stops/)
    for (const used of [750, 900, 1200]) { usedTo(used); await one.alarm.alarmForDailyLimit(env) }
    assert.equal(sent.length, 2); assert.match(sent[1].text, /90% used/)
    const other = isolate({ 'lib/analytics.ts': { recordAnalytics() {} } })
    await other.alarm.alarmForDailyLimit(env)
    assert.equal(sent.length, 2, 'another isolate the same day adds nothing')
    later(60 * 24)
    assert.equal(await isolate().alarm.raiseSystemAlarm(env, { kind: 'limit', what: 'cache', zone: 'warn', percent: 70, day }), false, 'the same day never says it twice, however long it is')
    assert.equal(await isolate().alarm.raiseSystemAlarm(env, { kind: 'limit', what: 'cache', zone: 'warn', percent: 70, day: '2099-01-01' }), true, 'a new day does')
  })

  await check('the database is down: the chat kept in KV is used, one message an hour, and the shop is told it cannot save', async () => {
    const env = newEnv()
    await isolate().alarm.refreshAlarmTarget(env)
    databaseDown = true
    assert.equal(await isolate().alarm.raiseSystemAlarm(env, { kind: 'database-limit', daily: true }), true)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].chat_id, '555000111'); assert.equal(sent[0].message_thread_id, 66)
    assert.match(sent[0].text, /cannot save/); assert.match(sent[0].text, /07:00/); assert.match(sent[0].text, KHMER)
    assert.equal(await isolate().alarm.raiseSystemAlarm(env, { kind: 'database-limit', daily: true }), false)
    for (let i = 0; i < 5; i += 1) await isolate().alarm.noteServerError(env, '/api/sales')
    assert.equal(sent.length, 1, 'one error in each of five isolates cannot be counted without a database')
    const one = isolate()
    for (let i = 0; i < 5; i += 1) await one.alarm.noteServerError(env, '/api/sales')
    assert.equal(sent.length, 2, 'five in one isolate can')
    assert.equal(await isolate().alarm.raiseSystemAlarm(newEnv(), { kind: 'database-limit', daily: false }), false, 'no chat known: nothing sent, nothing thrown')
  })

  await check('a database that does not answer: the third such read in one isolate says so, once an hour, through the chat in KV', async () => {
    const env = newEnv()
    await isolate().alarm.refreshAlarmTarget(env)
    databaseDown = true
    const one = isolate()
    const realNow = Date.now
    let ahead = 0
    Date.now = () => realNow() + ahead
    for (let i = 0; i < 9; i += 1) await one.alarm.noteDatabaseUnreachable(env)
    ahead += 6_000
    await one.alarm.noteDatabaseUnreachable(env)
    assert.equal(sent.length, 0, 'the nine reads of one page and one more try are not an outage')
    for (let i = 0; i < 8; i += 1) { ahead += 6_000; await one.alarm.noteDatabaseUnreachable(env) }
    assert.equal(sent.length, 1)
    assert.match(sent[0].text, /does not answer/); assert.match(sent[0].text, KHMER); assert.equal(sent[0].message_thread_id, 66)
    const other = isolate()
    for (let i = 0; i < 5; i += 1) { ahead += 6_000; await other.alarm.noteDatabaseUnreachable(env) }
    Date.now = realNow
    assert.equal(sent.length, 1, 'another isolate in the same hour is quiet')
  })

  await check('the kept chat is written only when it changes, and says off when Telegram is turned off', async () => {
    const env = newEnv()
    await isolate().alarm.refreshAlarmTarget(env); await isolate().alarm.refreshAlarmTarget(env)
    assert.equal(env.CACHE.puts, 1)
    assert.ok(!env.CACHE.store.get('alarm:target').includes('PLACEHOLDER'), 'the bot token is never stored')
    setSetting('telegram_automation_enabled', 'false')
    await isolate().alarm.refreshAlarmTarget(env)
    assert.equal(env.CACHE.store.get('alarm:target'), 'off')
    databaseDown = true
    assert.equal(await isolate().alarm.raiseSystemAlarm(env, BACKUP), false)
  })

  await check('a cron visit: a step that fails, and one whose last visit was killed, are announced; a good, skipped or lost one is not', async () => {
    const env = newEnv(), one = isolate()
    const cron = one.load('lib/cronRotation.ts')
    let saved = null
    const store = { load: async () => saved, save: async (state) => { saved = JSON.parse(JSON.stringify(state)); return true } }
    const T = Date.UTC(2026, 11, 27, 15, 17)
    const failing = await cron.runRotationTick([{ id: 'backup', run: async () => { throw new Error('SQLITE_SECRET detail') } }], store, T, { slot: 1 })
    await one.alarm.alarmForCronVisit(env, { lane: 'heavy', tick: failing })
    assert.equal(sent.length, 1); assert.match(sent[0].text, /Backup/); assert.ok(!sent[0].text.includes('SQLITE_SECRET'), 'no error text in a message')
    const good = await cron.runRotationTick([{ id: 'image-audit', run: async () => ({}) }], store, T, { slot: 2 })
    assert.equal(good.killedBefore, undefined)
    await one.alarm.alarmForCronVisit(env, { lane: 'heavy', tick: good })
    await one.alarm.alarmForCronVisit(env, { lane: 'rotation', tick: { stepId: 'image-audit', ok: false, skipped: 'lost-race' } })
    await one.alarm.alarmForCronVisit(env, { lane: 'telegram' })
    assert.equal(sent.length, 1)
    saved.steps['image-audit'] = { startedAt: new Date(T).toISOString(), finishedAt: null, okAt: null, error: null, failures: 0, killed: 0, runs: 0 }
    const after = await cron.runRotationTick([{ id: 'image-audit', run: async () => ({}) }], store, T + 3 * 3600e3, { slot: 3 })
    assert.equal(after.ok, true); assert.equal(after.killedBefore, true)
    await one.alarm.alarmForCronVisit(env, { lane: 'heavy', tick: after })
    assert.equal(sent.length, 2); assert.match(sent[1].text, /Picture check/)
  })

  await check('the real clean-up jobs: one that cannot do its work is a failed visit, though it throws nothing', async () => {
    const T = Date.UTC(2026, 11, 27, 15, 17)
    const visit = async (one, id, run) => {
      let saved = null
      const store = { load: async () => saved, save: async (state) => { saved = JSON.parse(JSON.stringify(state)); return true } }
      return one.load('lib/cronRotation.ts').runRotationTick([{ id, run }], store, T, { slot: 1 })
    }
    const env = newEnv({ PLAN_TIER: 'paid', ASSETS: { list: async () => { throw new Error('storage refused') }, delete: async () => {} } })
    const refusing = { getDb: () => ({ ...dbShim, staging: dbShim, prepare(sql) { if (/^\s*(DELETE|SELECT id\b|SELECT s\.|SELECT key)/i.test(sql) && !/FROM settings/i.test(sql)) throw new Error('disk I/O error'); return dbShim.prepare(sql) } }) }
    const one = isolate({ 'lib/db.ts': refusing })
    for (const [id, file, run] of [
      ['ephemeral-retention:rate_limit', 'lib/ephemeralRetention.ts', (lib) => lib.maybeRunScheduledEphemeralRetention(env, 'rate_limit')],
      ['ephemeral-retention:auth', 'lib/ephemeralRetention.ts', (lib) => lib.maybeRunScheduledEphemeralRetention(env, 'auth')],
      ['import-retention', 'lib/importRetention.ts', (lib) => lib.maybeRunScheduledImportRetention(env)],
      ['image-audit', 'lib/imageAudit.ts', (lib) => lib.maybeRunScheduledImageAudit(env)],
    ]) {
      const tick = await visit(one, id, () => run(one.load(file)))
      assert.equal(tick.ok, false, id)
      await isolate().alarm.alarmForCronVisit(env, { lane: 'rotation', tick })
    }
    assert.deepEqual(sent.map((body) => /Clean-up|Picture check/.exec(body.text)?.[0]), ['Clean-up', 'Picture check'])
    const healthy = isolate()
    const good = await visit(healthy, 'ephemeral-retention:rate_limit', () => healthy.load('lib/ephemeralRetention.ts').maybeRunScheduledEphemeralRetention(env, 'rate_limit'))
    assert.equal(good.ok, true)
  })

  await check('a backup set whose picture copy stopped half way is announced once a day; one still copying is not', async () => {
    const env = newEnv()
    const since = (hours) => new Date(Date.now() - hours * 3600e3).toISOString()
    const visit = (result) => isolate().alarm.alarmForBackupVisit(env, result)
    const copying = (hours) => ({ skipped: true, reason: 'backup-in-progress', latest: { uploaded: since(hours) } })
    for (const quiet of [copying(1), { skipped: true, reason: 'backup-in-progress', latest: {} }, { skipped: true, reason: 'recent-backup-exists', latest: { uploaded: since(20) } }, { backup: { status: 'finalized' } }, { backup: { status: 'copying' } }, undefined]) await visit(quiet)
    assert.equal(sent.length, 0)
    await visit(copying(3)); later(180); await visit(copying(6))
    assert.equal(sent.length, 1); assert.match(sent[0].text, /Backup/)
    await visit({ backup: { status: 'failed' } })
    assert.equal(sent.length, 2, 'a set that then ends failed is news')
    assert.match(fs.readFileSync(path.join(SRC, 'lib/backup.ts'), 'utf8'), /reason: 'backup-in-progress', incomplete: true, pollOnly: true, latest: activeCopy/, 'the words the backup answers with')
  })

  await check('a backup whose marks could not be read is said once, and is not a failed job; an older answer says nothing', async () => {
    const env = newEnv()
    const visit = (result) => isolate().alarm.alarmForBackupVisit(env, result)
    for (const quiet of [{ backup: { status: 'finalized', summary: { marks: 7 } } }, { backup: { status: 'finalized', summary: {} } }, { skipped: true, reason: 'recent-backup-exists', latest: {} }]) await visit(quiet)
    assert.equal(sent.length, 0)
    await visit({ backup: { status: 'finalized', summary: { marks: null } } })
    await visit({ skipped: true, reason: 'recent-backup-exists', latest: {} })
    assert.equal(sent.length, 1)
    assert.match(sent[0].text, /Backup lacks some settings[^]*Sales, stock and customers are in it\. Open Backup and make one more\./)
    assert.doesNotMatch(sent[0].text, /failed/)
    await visit({ backup: { status: 'failed', summary: { marks: 7 } } })
    assert.equal(sent.length, 2, 'its own cause: a failed backup is still said')
  })

  await check('the daily clean-up jobs share one message a day', async () => {
    const env = newEnv()
    const visit = (stepId) => isolate().alarm.alarmForCronVisit(env, { lane: 'rotation', tick: { stepId, ok: false } })
    await visit('audit-log-retention'); await visit('ephemeral-retention:sessions'); later(180); await visit('import-retention')
    assert.equal(sent.length, 1); assert.match(sent[0].text, /Clean-up/)
    later(23 * 60)
    await visit('import-retention')
    assert.equal(sent.length, 2)
  })

  await check('the queues: an import given up, a backup set that ended failed; a set still copying says nothing', async () => {
    const env = newEnv()
    let status = 'copying'
    const none = async () => {}
    const one = isolate({
      'lib/importMaintenanceFence.ts': { getImportFencedDb: async () => dbShim, isImportMaintenanceFenceError: () => false },
      'lib/importEngine.ts': { runImportAnalyze: none, runImportApply: none, markJobFailed: none, isImportApplyAuthorizationError: () => false },
      'lib/bulkDeleteEngine.ts': { runBulkDeleteJob: none },
      'lib/backup.ts': { continueCloudflareBackupAssetCopy: async () => ({ skipped: false, status }) },
      'lib/driveSyncQueue.ts': { runQueuedDriveSync: none, runQueuedDriveRestoreStage: none },
      'lib/imageAudit.ts': { normalizeStoredImage: none },
      'lib/queueDispatch.ts': { registerInlineImportRunner: () => {} },
      'lib/importIncomingFiles.ts': { purgeImportIncomingFiles: none },
      'lib/productPlan.ts': { planHasFeature: () => true },
    })
    const queue = one.load('queue.ts')
    const message = (body) => ({ body, attempts: 1, acked: 0, ack() { this.acked += 1 }, retry() { throw new Error('retried') } })
    const copy = message({ kind: 'backup-continue', backupName: 'x', nextIndex: 1 })
    await queue.handleBackupQueue({ messages: [copy] }, env)
    assert.equal(sent.length, 0)
    status = 'failed'
    await queue.handleBackupQueue({ messages: [copy] }, env)
    assert.equal(sent.length, 1); assert.match(sent[0].text, /Backup/); assert.equal(copy.acked, 2)
    const dead = message({ jobId: 'job-1', kind: 'apply' })
    await queue.handleImportDeadLetterQueue({ messages: [dead] }, env)
    assert.equal(sent.length, 2); assert.match(sent[1].text, /Import/); assert.equal(dead.acked, 1)
  })

  await check('a line of the Audit Log that cannot be written: the change stands, the shop is told once an hour', async () => {
    const env = newEnv(), one = isolate()
    const { audit, auditRefusalOnce } = one.load('lib/audit.ts')
    await audit(env, null, 'Synthetic', 'update', 'product', 1, { name: 'x' })
    assert.equal(sent.length, 0, 'a line that was written says nothing')
    const refuse = (words) => rawDb.exec(`CREATE TRIGGER fixture_audit_refuses BEFORE INSERT ON audit_logs BEGIN SELECT RAISE(ABORT, '${words}'); END`)
    refuse('Your account has exceeded D1_s free tier daily row write limit')
    try { await auditRefusalOnce(env, null, 'Synthetic', '/api/system/factory-reset', 'incorrect_password') } finally { rawDb.exec('DROP TRIGGER fixture_audit_refuses') }
    assert.equal(sent.length, 0, 'the daily limit has its own message, and a refusal changed nothing')
    refuse('fixture')
    try {
      for (let i = 0; i < 3; i += 1) await audit(env, null, 'Synthetic', 'update', 'product', 1, { name: 'x' })
      await auditRefusalOnce(env, null, 'Synthetic', '/api/system/reset-data', 'incorrect_password')
    } finally { rawDb.exec('DROP TRIGGER fixture_audit_refuses') }
    assert.equal(sent.length, 1); assert.match(sent[0].text, /Audit Log/); assert.match(sent[0].text, KHMER)
  })

  await check('every message is in both languages, short, and has no blank line', async () => {
    const { formatSystemAlarm } = isolate().load('lib/telegram.ts')
    const jobs = ['backup', 'backup-settings', 'drive-copy', 'import', 'bulk-delete', 'pictures', 'cleanup', 'daily-totals', 'audit-log'].map((job) => ({ kind: 'job', job }))
    const areas = [...fs.readFileSync(path.join(SRC, 'index.ts'), 'utf8').matchAll(/late\('\/api\/([a-z-]+)/g)].map((match) => isolate().alarm.alarmArea(`/api/${match[1]}`)).filter(Boolean)
    assert.ok(new Set(areas).size >= 14, 'the parts are read from the real addresses')
    for (const alarm of [...jobs, ...areas.map((area) => ({ kind: 'server-errors', count: 5, area })), { kind: 'server-errors', count: 9, area: null }, { kind: 'limit', what: 'cache', zone: 'warn', percent: 70.4, day: '2026-12-27' }, { kind: 'database-limit', daily: true }, { kind: 'database-limit', daily: false }, { kind: 'database-unreachable' }]) {
      const lines = formatSystemAlarm('Synthetic Shop', alarm).split('\n')
      assert.ok(lines.length >= 3 && lines.length <= 4, JSON.stringify(alarm))
      for (const line of lines) { assert.ok(line.trim()); assert.match(line, KHMER, `${JSON.stringify(alarm)}: ${line}`); assert.match(line, /[A-Za-z]/) }
    }
  })

  await check('the Worker raises them: errors after the answer, the two database refusals, the cron visit, the backup set, the stalled import', () => {
    const index = fs.readFileSync(path.join(SRC, 'index.ts'), 'utf8').replace(/\r\n/g, '\n')
    assert.match(index, /await next\(\)\n  if \(c\.res\.status === 500\) await deferRequestWork\(\(\) => noteServerError\(c\.env, c\.req\.path\)\)/)
    assert.ok(index.indexOf('runWithRequestDefer(waitUntil') < index.indexOf('noteServerError(c.env'), 'inside the scope that owns waitUntil')
    assert.match(index, /raiseSystemAlarm\(c\.env, \{ kind: 'database-limit', daily \}\)\n  try \{ c\.executionCtx\.waitUntil\(announced\) \}/, 'kept alive on every road, /ws too')
    assert.deepEqual(index.match(/^ +announceDatabaseLimit\(c, (?:true|false)\)$/gm).map((line) => line.trim()), ['announceDatabaseLimit(c, true)', 'announceDatabaseLimit(c, false)'])
    const jobs = fs.readFileSync(path.join(SRC, 'jobs.ts'), 'utf8').replace(/\r\n/g, '\n')
    assert.match(jobs, /await alarmForCronVisit\(env, visit\)/)
    assert.match(jobs, /=== CRON_ROTATION\) await alarmForDailyLimit\(env\)\n/)
    assert.match(jobs, /const result = await backup\.run\(\)\n +await alarmForBackupVisit\(env, result\)\n +return result/)
    const kept = jobs.indexOf('=== CRON_HEAVY) await refreshAlarmTarget(env)')
    assert.ok(kept > 0 && kept < jobs.indexOf('await dispatchCron('), 'the chat is kept before the heavy step, which may be cut off')
    for (const file of ['wrangler.toml', 'wrangler.free.toml']) {
      const toml = fs.readFileSync(path.join(SRC, '..', file), 'utf8')
      const consumer = toml.slice(toml.lastIndexOf('\nqueue = "business-os-backup-assets"')) // the first one is the producer
      const deliveries = 1 + Number(/^max_retries = (\d+)/m.exec(consumer)[1])
      assert.match(fs.readFileSync(path.join(SRC, 'queue.ts'), 'utf8'), new RegExp(`BACKUP_QUEUE_DELIVERIES = ${deliveries}\\s`), `${file}: a Drive copy is announced at its last try`)
    }
    assert.match(fs.readFileSync(path.join(SRC, 'routes/importJobs.ts'), 'utf8'), /raiseSystemAlarmLater\(env, \{ kind: 'job', job: 'import' \}\)/)
    assert.equal((fs.readFileSync(path.join(SRC, 'lib/driveSyncQueue.ts'), 'utf8').match(/await alarmDriveCopyFailed\(env\)/g) || []).length, 2)
  })

  console.log(`${passed} checks passed`)
}
main().catch((error) => { console.error(error); process.exit(1) })
