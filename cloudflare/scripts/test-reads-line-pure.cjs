'use strict'
// The one daily line about the database (lib/readsLine.ts, words and send in lib/telegram.ts): yesterday's rows read, the parts that read most, a warning
// when one address reads far more than usual, and how many requests were heavy. Only to the System alarms topic; with no topic nothing happens at all.
// Real modules, a migrated in-memory chain, no network: fetch is replaced before anything loads and the bot token is a placeholder.
// Run (from cloudflare/): node scripts/test-reads-line-pure.cjs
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
let refusal = 'chat not found'
globalThis.fetch = async (url, init) => {
  assert.ok(String(url).startsWith('https://api.telegram.org/bot'), 'only the Telegram API is ever called')
  sent.push(JSON.parse(init.body))
  if (telegramStatus === 0) throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
  return new Response(telegramStatus === 200 ? '{"ok":true}' : `{"ok":false,"description":"${refusal}"}`, { status: telegramStatus })
}
const logged = []
for (const level of ['error', 'warn']) console[level] = (...args) => logged.push(args.join(' '))

const rawDb = openDb(loadAll())
let failReads = false
const dbShim = {
  prepare(sql) {
    if (failReads && /FROM quota_usage/.test(sql) && /^\s*SELECT/i.test(sql)) throw new Error('D1_ERROR: synthetic')
    const stmt = rawDb.prepare(sql)
    return { get: async (p) => stmt.get(p), all: async (p) => stmt.all(p) || [], run: async (p) => { const r = stmt.run(p); return { changes: r.meta?.changes ?? 0 } } }
  },
}
const at = (file) => path.normalize(path.join(SRC, file))
const resolveTs = (base) => { for (const c of [base, `${base}.ts`, path.join(base, 'index.ts')]) if (fs.existsSync(c) && fs.statSync(c).isFile()) return c; return base }
let governor = 'shadow'
const stubs = new Map([
  [at('lib/db.ts'), { getDb: () => dbShim }],
  [at('lib/readSwitches.ts'), { readSwitchState: async () => ({ state: governor }), switchHeaderValue: () => 'x' }],
])
const compiled = new Map()
function load(file) {
  const key = path.normalize(file)
  if (stubs.has(key)) return stubs.get(key)
  if (compiled.has(key)) return compiled.get(key).exports
  const mod = { exports: {} }
  compiled.set(key, mod)
  const req = Module.createRequire(key)
  new Function('exports', 'require', 'module', ts.transpileModule(fs.readFileSync(key, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }, fileName: key }).outputText)(
    mod.exports, (r) => (r.startsWith('.') ? load(resolveTs(path.resolve(path.dirname(key), r))) : req(r)), mod)
  return mod.exports
}
const line = load(at('lib/readsLine.ts'))

const setSetting = (key, value) => (value === null
  ? rawDb.exec(`DELETE FROM settings WHERE key = '${key}'`)
  : rawDb.exec(`INSERT INTO settings(key,value) VALUES('${key}','${value}') ON CONFLICT(key) DO UPDATE SET value=excluded.value`))
const put = (resource, day, used) => rawDb.prepare('INSERT INTO quota_usage (resource, window_key, used) VALUES (@r, @d, @u)').run({ r: resource, d: day, u: used })
const count = (where) => rawDb.prepare(`SELECT COUNT(*) AS n FROM quota_usage WHERE ${where}`).get().n
const day = (back) => new Date(Date.parse('2026-12-29T00:00:00Z') - back * 86_400_000).toISOString().slice(0, 10)
const AT = Date.parse('2026-12-29T00:00:00Z') // the first visit of the day; yesterday is day(1)
const HOUR = 60 * 60_000
const env = { DB: {}, TELEGRAM_BOT_TOKEN: 'PLACEHOLDER-TOKEN-NOT-A-REAL-BOT' }
const route = (template, d, rows) => put(`rows_route:GET ${template}`, d, rows)
const KHMER = /[ក-៿]/

/** Yesterday 4.6 M rows, the day before 8.1 M; Products reads most. */
function yesterday() {
  put('d1_rows_read', day(1), 4_600_000)
  put('d1_rows_read', day(2), 8_100_000)
  route('/api/products/search', day(1), 2_000_000)
  route('/api/products', day(1), 1_200_000)
  route('/api/dashboard/overview', day(1), 600_000)
  route('/api/portal/products', day(1), 200_000)
  route('/api/sales', day(1), 100_000)
  seenBefore()
}
/** The new counter was at work on the two days before yesterday too, so yesterday and the day before are whole days. */
function seenBefore() { route('/api/notes', day(2), 5_000); route('/api/notes', day(3), 5_000) }

let passed = 0
const check = async (name, run) => {
  sent.length = 0; logged.length = 0; failReads = false; telegramStatus = 200; refusal = 'chat not found'; governor = 'shadow'
  rawDb.exec('DELETE FROM quota_usage')
  setSetting('business_name', 'Synthetic Shop'); setSetting('telegram_chat_id', '555000111'); setSetting('telegram_topic_reports', '66'); setSetting('telegram_topic_system', '77')
  setSetting('telegram_automation_enabled', null); setSetting('telegram_language', 'en')
  await run(); passed += 1; process.stdout.write(`PASS ${name}\n`)
}
const textAt = async (nowMs = AT) => { sent.length = 0; await line.sendReadsLine(env, nowMs); return sent[0]?.text }

async function main() {
  await check('yesterday, the day before and the parts that read most, one line, to the System alarms topic', async () => {
    yesterday()
    assert.equal(await line.sendReadsLine(env, AT), true)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].chat_id, '555000111')
    assert.equal(sent[0].message_thread_id, 77)
    assert.equal(sent[0].text, 'Database yesterday: 4.6 M rows read (day before 8.1 M). Most: Products 3.2 M, Dashboard 0.6 M, Website 0.2 M.')
  })

  await check('Khmer and both languages say the same figures', async () => {
    yesterday()
    setSetting('telegram_language', 'km')
    const km = await textAt()
    assert.match(km, KHMER); assert.ok(!/Database|Products|rows/.test(km)); assert.match(km, /4\.6 M/); assert.match(km, /8\.1 M/); assert.match(km, /3\.2 M/)
    rawDb.exec("DELETE FROM quota_usage WHERE resource = 'reads_line'")
    setSetting('telegram_language', null)
    const both = await textAt()
    assert.match(both, /Database yesterday/); assert.match(both, KHMER)
    assert.equal(both.split('\n').length, 1)
  })

  await check('no System alarms topic, or Telegram off: nothing sent, nothing kept, nothing logged; the day the topic is set the line comes', async () => {
    yesterday()
    setSetting('telegram_topic_system', null)
    assert.equal(await line.sendReadsLine(env, AT), false)
    setSetting('telegram_topic_system', '77'); setSetting('telegram_automation_enabled', 'false')
    assert.equal(await line.sendReadsLine(env, AT), false)
    assert.equal(sent.length, 0); assert.deepEqual(logged, []); assert.equal(count("resource = 'reads_line'"), 0)
    setSetting('telegram_automation_enabled', null)
    assert.equal(await line.sendReadsLine(env, AT + HOUR), true)
    assert.equal(sent.length, 1)
  })

  await check('tried on the hour only, from 00:00 to 05:00 UTC, and once a day: a later visit sends nothing', async () => {
    yesterday()
    assert.equal(await line.sendReadsLine(env, AT), true)
    assert.equal(await line.sendReadsLine(env, AT + HOUR), false)
    assert.equal(sent.length, 1)
    rawDb.exec("DELETE FROM quota_usage WHERE resource = 'reads_line'")
    for (const minutes of [5, 15, 55, 65, 6 * 60, 23 * 60]) assert.equal(await line.sendReadsLine(env, AT + minutes * 60_000), false, `${minutes} minutes`)
    assert.equal(sent.length, 1)
    assert.equal(await line.sendReadsLine(env, AT + 5 * HOUR), true)
    assert.equal(sent.length, 2)
  })

  await check('the topic was deleted or closed in Telegram: nothing goes to General, and that day is not tried again', async () => {
    for (const words of ['Bad Request: message thread not found', 'Bad Request: TOPIC_DELETED', 'Bad Request: topic closed']) {
      rawDb.exec('DELETE FROM quota_usage'); sent.length = 0
      yesterday(); telegramStatus = 400; refusal = words
      assert.equal(await line.sendReadsLine(env, AT), true)
      assert.deepEqual(sent.map((body) => body.message_thread_id), [77], words)
      assert.equal(await line.sendReadsLine(env, AT + HOUR), false)
      assert.equal(sent.length, 1)
    }
  })

  await check('a refused message gives the claim back and a later visit sends it; one Telegram did not answer keeps the claim', async () => {
    yesterday()
    telegramStatus = 400
    assert.equal(await line.sendReadsLine(env, AT), true, 'the visit is used up')
    assert.equal(count("resource = 'reads_line'"), 0)
    telegramStatus = 200; sent.length = 0
    assert.equal(await line.sendReadsLine(env, AT + HOUR), true)
    assert.equal(sent.length, 1)
    rawDb.exec("DELETE FROM quota_usage WHERE resource = 'reads_line'")
    telegramStatus = 0; sent.length = 0
    assert.equal(await line.sendReadsLine(env, AT), true)
    assert.equal(count("resource = 'reads_line'"), 1)
    telegramStatus = 200
    assert.equal(await line.sendReadsLine(env, AT + HOUR), false)
    assert.equal(sent.length, 1)
  })

  await check('no count for yesterday, the switch off, or a read that fails: not counted, never a zero', async () => {
    const NOT = 'Database yesterday: not counted.'
    assert.equal(await textAt(), NOT)
    rawDb.exec('DELETE FROM quota_usage'); put('d1_rows_read', day(1), 0)
    assert.equal(await textAt(), NOT)
    rawDb.exec('DELETE FROM quota_usage'); yesterday(); governor = 'off'
    assert.equal(await textAt(), NOT)
    rawDb.exec('DELETE FROM quota_usage'); yesterday(); governor = 'shadow'; failReads = true
    assert.equal(await textAt(), NOT)
  })

  await check('the day before is left out when it was not counted', async () => {
    put('d1_rows_read', day(1), 45_000)
    assert.equal(await textAt(), 'Database yesterday: 45 k rows read.')
  })

  await check('the first days of the counter by route: no part and no day before that was only half counted', async () => {
    const lineOf = async (...days) => {
      rawDb.exec('DELETE FROM quota_usage')
      put('d1_rows_read', day(1), 7_800_000); put('d1_rows_read', day(2), 4_300_000)
      for (const back of days) route('/api/products', day(back), 900_000)
      return textAt()
    }
    assert.equal(await lineOf(1), 'Database yesterday: 7.8 M rows read.', 'it began yesterday')
    assert.equal(await lineOf(1, 2), 'Database yesterday: 7.8 M rows read. Most: Products 0.9 M.', 'it began the day before')
    assert.equal(await lineOf(1, 2, 3), 'Database yesterday: 7.8 M rows read (day before 4.3 M). Most: Products 0.9 M.')
  })

  await check('a warning names the part whose one address read more than twice its middle day, above 500,000 rows', async () => {
    const warned = /⚠️ More than usual: Products\./
    const scene = async (yesterdayRows, earlier) => {
      rawDb.exec('DELETE FROM quota_usage')
      put('d1_rows_read', day(1), 3_000_000)
      route('/api/products', day(1), yesterdayRows)
      earlier.forEach((rows, i) => { route('/api/products', day(i + 2), rows) })
      return textAt()
    }
    assert.match(await scene(900_000, [400_000, 400_000, 400_000, 400_000]), warned)
    assert.ok(!warned.test(await scene(800_000, [400_000, 400_000, 400_000, 400_000])), 'exactly twice is not more than twice')
    assert.match(await scene(800_001, [400_000, 400_000, 400_000, 400_000]), warned)
    assert.ok(!warned.test(await scene(500_000, [10_000, 10_000, 10_000, 10_000])), 'not above 500,000')
    assert.ok(!warned.test(await scene(900_000, [400_000, 400_000, 400_000])), 'fewer than 4 counted days')
    assert.ok(!warned.test(await scene(900_000, [400_000, 500_000, 600_000, 700_000, 400_000, 400_000, 500_000, 100_000, 100_000])), 'the last 7 counted days only: middle 500,000')
    // A day the address read too little to be listed counts as nothing for it, so it takes another address to make that day a counted one.
    rawDb.exec('DELETE FROM quota_usage')
    put('d1_rows_read', day(1), 3_000_000); route('/api/products', day(1), 600_000)
    for (let i = 2; i <= 5; i += 1) route('/api/sales', day(i), 10_000)
    assert.match(await textAt(), warned)
  })

  await check('heavy requests are counted and their parts named; none is not mentioned', async () => {
    yesterday()
    assert.ok(!/100,000/.test(await textAt()))
    rawDb.exec("DELETE FROM quota_usage WHERE resource = 'reads_line'")
    put('heavy_route:GET /api/reports/overview', day(1), 2)
    put('heavy_route:GET /api/dashboard/overview', day(1), 1)
    put('heavy_route:GET /api/reports/overview', day(2), 9)
    assert.ok((await textAt()).endsWith(' 3 requests read more than 100,000 rows: Reports, Dashboard.'))
    rawDb.exec('DELETE FROM quota_usage'); put('d1_rows_read', day(1), 200_000); put('heavy_route:GET /api/notes', day(1), 1)
    assert.ok((await textAt()).endsWith(' 1 request read more than 100,000 rows: Other.'))
  })

  await check('the bell and the timed jobs are parts of their own, both requests of the Dashboard are one part, and an unknown address is Other', async () => {
    put('d1_rows_read', day(1), 3_000_000); seenBefore()
    route('/api/notifications/summary', day(1), 900_000)
    put('rows_route:BG bg:cron:image-audit', day(1), 700_000)
    route('/api/dashboard', day(1), 300_000); route('/api/analytics', day(1), 300_000)
    assert.equal(await textAt(), 'Database yesterday: 3.0 M rows read. Most: Bell 0.9 M, Timed jobs 0.7 M, Dashboard 0.6 M.')
    rawDb.exec('DELETE FROM quota_usage'); put('d1_rows_read', day(1), 2_000_000); route('/api/notes', day(1), 700_000); seenBefore()
    assert.equal(await textAt(), 'Database yesterday: 2.0 M rows read. Most: Other 0.7 M.')
  })

  await check('its own route rows older than 15 days are deleted, a bounded number at a time, and nothing else', async () => {
    put('rows_route:GET /api/sales', day(16), 9); put('heavy_route:GET /api/sales', day(16), 1); put('rows_route:GET /api/sales', day(15), 9)
    put('d1_rows_read', day(16), 9); put('alarm:job:backup', day(16), 1)
    for (let i = 0; i < 600; i += 1) put(`rows_route:GET /api/r${i}`, day(30), 1)
    put('reads_line', day(40), 1)
    setSetting('telegram_topic_system', null)
    await line.sendReadsLine(env, AT)
    const old = () => count("window_key = '" + day(16) + "' AND resource LIKE '%_route:%'") + count("window_key = '" + day(30) + "'") + count("resource = 'reads_line'")
    assert.equal(old(), 103, '500 of 603 old rows a visit')
    await line.sendReadsLine(env, AT)
    assert.equal(old(), 0)
    assert.equal(count("window_key IN ('" + day(16) + "','" + day(30) + "') AND resource LIKE '%_route:%'"), 0)
    assert.equal(count("resource IN ('d1_rows_read','alarm:job:backup')"), 2)
    assert.equal(count("window_key = '" + day(15) + "'"), 1)
  })

  await check('the Worker tries it at the 5-minute Telegram visit, by the time that visit was planned for, and does nothing else then', () => {
    const index = fs.readFileSync(path.join(SRC, 'index.ts'), 'utf8').replace(/\r\n/g, '\n')
    const call = index.indexOf('if (controller?.cron === CRON_TELEGRAM && await sendReadsLine(env, controller.scheduledTime ?? Date.now())) return\n')
    assert.ok(call > 0 && call < index.indexOf('await dispatchCron(controller?.cron'), 'before the drain')
    assert.equal(index.split('sendReadsLine(env').length, 2)
  })
  process.stdout.write(`${passed} passed\n`)
}
main().catch((error) => { process.stdout.write(`FAIL ${error.stack || error}\n`); process.exit(1) })
