'use strict'
// The database-copy task (ops/scripts/ops-database-copy.mjs) against the REAL Worker over SQLite and the stand-in Turso:
// what each mode asks, what the public log says, and open-old on the old database.
// Run: node scripts/test-ops-database-copy-pure.cjs [check names]
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const util = require('node:util')
const { spawnSync } = require('node:child_process')
const { writeShapes, resetSequence } = require('./read-budget/writes.cjs')
const { ROOT, OPERATOR, TURSO, load, printed, boot, has, d1Fake } = require('./harness/ops_database_copy_world.cjs')

for (const name of ['log', 'warn', 'error', 'info', 'debug']) {
  const real = console[name].bind(console)
  console[name] = (...args) => { const line = util.format(...args); if (line.startsWith('PASS') || line === '\nOK') real(line) }
}

async function wholeMove() {
  const mod = await load()
  const world = await boot()
  world.idle()
  const begun = await world.task('begin', { perWait: 1 })
  const jobId = begun.out.jobId
  const [, body] = world.asked[0]
  assert.deepEqual([body.direction, body.pageRows, body.searchTerms], ['to-turso', 500, mod.SEARCH_TERMS])
  assert.ok(mod.SEARCH_TERMS.length <= 10 && mod.SEARCH_TERMS.some((term) => /[ក-៿]/.test(term)))
  has(begun.log, `job id ${jobId}`)
  has(begun.log, 'state: verified')
  has(begun.log, 'table trusted_devices: PASS')
  has(begun.log, 'table shop_devices: PASS')
  // The made-up shop has no supplier: that list was not tested by searching, and a person has to know it.
  has(begun.log, 'note search_found_nothing: suppliers_fts')
  assert.ok(begun.out.answer.warnings.length > 0 && begun.log.split('\n').filter((line) => line.startsWith('note ')).length === begun.out.answer.warnings.length, 'every note is printed')
  has(begun.log, 'the comparison began too early; verify runs once, at minute 17 after the lock')
  has(begun.log, 'unlock will accept this comparison: yes')
  has(begun.log, 'database-copy begin verdict: PASS')
  has(begun.log, 'the shop is locked')
  has(begun.log, 'next step: with the switch release published, run unlock with this job id')
  assert.equal(world.asked.filter(([action]) => action === 'verify').length, 1, 'begin sends verify once')
  assert.match(begun.log, /^phase rows, tables done \d+ of \d+, minutes \d+$/m)
  assert.match(begun.log, /^minutes since the lock: \d+$/m)
  assert.equal(begun.out.tables.length, begun.out.answer.tables.length)
  assert.deepEqual(begun.out.tables.filter((table) => !['same', 'not copied'].includes(table.result)), [], 'every table has a result')

  const again = await world.task('verify', { jobId })
  has(again.log, 'unlock will accept this comparison: yes')
  has(again.log, 'database-copy verify verdict: PASS')
  has(again.log, 'next step: with the switch release published, run unlock with this job id')

  const early = await world.task('unlock', { jobId })
  has(early.log, 'refused: not_the_new_database')
  has(early.log, 'the shop is locked')
  has(early.log, 'next step: with the switch release published, run unlock with this job id')
  has(early.log, 'database-copy unlock verdict: FAIL')

  world.env = { ...world.env, DB_BACKEND: 'libsql' }
  await world.restart()
  const unlocked = await world.task('unlock', { jobId })
  has(unlocked.log, 'unlocked: yes')
  has(unlocked.log, 'the shop is open')
  has(unlocked.log, 'next step: nothing more is needed')
  has(unlocked.log, 'database-copy unlock verdict: PASS')

  const log = [begun, again, early, unlocked].map((run) => run.log).join('').replaceAll(jobId, '')
  for (const word of [...mod.SEARCH_TERMS, 'admin', OPERATOR, TURSO.token, 'fake-database']) assert.ok(!log.includes(word), `the public log says ${word}`)
  world.close()
  console.log('PASS begin waits to verified, verify says unlock will accept, unlock only on the new database; the log holds no word searched and no name')
}

async function refusals() {
  const world = await boot()
  const shift = () => world.data.prepare("INSERT INTO shift_sessions(shift_code, user_id, business_date, opened_at) VALUES ('S-1', ?, '2026-12-27', '2026-12-27T02:00:00.000Z')").run(world.actorId)
  world.idle()
  shift()
  const open = await world.task('begin')
  has(open.log, 'refused: shift_open')
  has(open.log, 'number: 1')
  has(open.log, 'next step: close every shift, then run begin again')
  has(open.log, 'database-copy begin verdict: FAIL')
  world.data.exec('UPDATE shift_sessions SET closed_at = opened_at, closing_counted_usd = 0, closing_counted_khr = 0')

  world.key = 'another-key-0123456789abcdefghij'
  const wrongKey = await world.task('status', { jobId: 'some-job-0001' })
  has(wrongKey.log, 'next step: put the same key on GitHub and on the Worker')
  delete world.key

  for (const mode of ['abort', 'unlock', 'resume', 'verify']) {
    const asked = world.asked.length
    const none = await world.task(mode)
    has(none.log, 'next step: type the job id that begin printed')
    assert.ok(world.asked.slice(asked).every(([action]) => action === 'status'), `${mode} without a job id only reads`)
  }
  const idle = await world.task('status')
  has(idle.log, 'no move holds the database in use')
  has(idle.log, 'the shop is open')
  has(idle.log, 'next step: nothing more is needed')
  world.close()
  console.log('PASS a refusal is one code, its number and one next step; a mode that needs a job id only reads without it')
}

async function lostBegin() {
  const world = await boot()
  world.idle()
  let begins = 0
  const lost = async (action, text) => {
    const answer = await world.send_(action, text)
    if (action === 'begin') { begins += 1; throw new Error('the answer was lost') }
    return answer
  }
  const run = await world.task('begin', { send: lost })
  const jobId = run.out.jobId
  has(run.log, 'no answer to begin')
  has(run.log, `job id ${jobId}`)
  has(run.log, 'the shop is locked')
  has(run.log, 'next step: run status with this job id')
  assert.equal(begins, 1, 'begin is not repeated')

  // Status with no job id takes the one that holds the lock, and ends when the time is up without stopping the copy.
  const late = await world.task('status', { perWait: 0, waitMinutes: 2 })
  has(late.log, `job id ${jobId}`)
  has(late.log, 'the time is up after 2 minutes; the copy is not stopped')
  has(late.log, 'database-copy status verdict: FAIL')
  has(late.log, 'next step: run status with this job id')

  const resumed = await world.task('resume', { jobId })
  has(resumed.log, 'database-copy resume verdict: PASS')
  const done = await world.task('status', { jobId, perWait: 100 })
  has(done.log, 'database-copy status verdict: PASS')
  const aborted = await world.task('abort', { jobId })
  has(aborted.log, 'unlocked: yes')
  has(aborted.log, 'copy job stopped: yes')
  const after = await world.task('status', { jobId })
  has(after.log, 'state: aborted')
  has(after.log, 'the shop is open')
  has(after.log, 'next step: when you try again, run begin on an empty database')

  const never = await world.task('begin', { send: async (action, text) => { if (action === 'begin') throw new Error('no network'); return world.send_(action, text) } })
  has(never.log, 'next step: run begin again')
  world.close()
  console.log('PASS a lost begin is not repeated and names the job; status finds the job by the lock, waits, and can be started again')
}

/** A version of the app that does not yet say how old the lock is. */
async function olderAnswers() {
  const world = await boot()
  world.idle()
  const older = async (action, text) => {
    const { status, json } = await world.send_(action, text)
    const { tablesDone, tablesTotal, lockMinutes, comparisonLateEnough, ...rest } = json
    return { status, json: rest }
  }
  const run = await world.task('begin', { send: older, perWait: 1 })
  has(run.log, 'state: verified')
  assert.match(run.log, /^minutes of this run: \d+$/m)
  assert.match(run.log, /^phase rows, tables done \d+ of \d+, minutes \d+$/m)
  has(run.log, 'the shop is locked')
  has(run.log, 'next step: run verify with this job id, 16 minutes after the lock or later')
  has(run.log, 'database-copy begin verdict: PASS')
  assert.ok(!run.log.includes('since the lock:') && !run.log.includes('will accept'), run.log)
  assert.ok(!world.asked.some(([action]) => action === 'verify'), 'nothing is verified on a guess')
  world.close()
  console.log('PASS without the newer answers the log gives phase and minutes of the run and says to verify after 16 minutes')
}

/** A lost answer to the verify of `begin`: status is asked, and verify is not sent twice. */
async function lostVerify() {
  const world = await boot()
  world.idle()
  let sent = 0
  const lost = async (action, text) => {
    const answer = await world.send_(action, text)
    if (action === 'verify') { sent += 1; throw new Error('the answer was lost') }
    return answer
  }
  const run = await world.task('begin', { send: lost })
  has(run.log, 'no answer to verify; asking status, verify is not sent again')
  has(run.log, 'unlock will accept this comparison: yes')
  has(run.log, 'database-copy begin verdict: PASS')
  assert.equal(sent, 1)
  world.close()
  console.log('PASS a lost verify of begin is not sent again')
}

/** A copy checked too early: what status says, and the way that works once the switch release is live. */
async function tooEarly() {
  const world = await boot()
  world.idle()
  const jobId = (await world.task('begin', { perWait: 0, waitMinutes: 0 })).out.jobId
  await world.drain()
  const soon = await world.task('status', { jobId })
  has(soon.log, 'unlock will accept this comparison: no')
  has(soon.log, 'next step: run verify with this job id, 16 minutes after the lock or later')
  has(soon.log, 'the shop is locked')
  assert.ok(!world.asked.some(([action]) => action === 'verify'), 'only begin verifies by itself')
  world.later(17)
  const later = await world.task('status', { jobId })
  has(later.log, 'next step: run verify with this job id, 16 minutes after the lock or later')

  const onD1 = world.env
  world.env = { ...onD1, DB_BACKEND: 'libsql' }
  await world.restart()
  const way = 'next step: publish the version before the switch, then run status with this job id'
  const unlock = await world.task('unlock', { jobId })
  has(unlock.log, 'refused: verify_again')
  has(unlock.log, way)
  const verify = await world.task('verify', { jobId })
  has(verify.log, 'refused: source_not_d1')
  has(verify.log, way)

  world.env = onD1
  await world.restart()
  has((await world.task('verify', { jobId, perWait: 100 })).log, 'unlock will accept this comparison: yes')
  world.env = { ...onD1, DB_BACKEND: 'libsql' }
  await world.restart()
  const before = await world.task('status', { jobId })
  has(before.log, 'the shop is locked')
  has(before.log, 'next step: with the switch release published, run unlock with this job id')
  // The answer to unlock is lost; the person asks status.
  const lost = async (action, text) => { const answer = await world.send_(action, text); if (action === 'unlock') throw new Error('lost'); return answer }
  const unheard = await world.task('unlock', { jobId, send: lost })
  has(unheard.log, 'no answer to unlock')
  has(unheard.log, 'the shop is open')
  has(unheard.log, 'next step: nothing more is needed')
  const after = await world.task('status', { jobId })
  has(after.log, 'the shop is open')
  has(after.log, 'next step: nothing more is needed')
  has(after.log, 'database-copy status verdict: PASS')
  world.close()
  console.log('PASS too early is said by the minute; after the switch the step printed is the one that works; an open shop is said')
}

/** A job that differs cannot be resumed; any other failure can. */
async function failures() {
  const mod = await load()
  assert.ok(mod.verdictCodes().has('source_changed') && mod.verdictCodes().has('figures_differ') && !mod.verdictCodes().has('network'))
  const world = await boot()
  world.idle()
  const jobId = (await world.task('begin', { perWait: 0, waitMinutes: 0 })).out.jobId
  await world.drain()
  world.server.db.exec("UPDATE roles SET name = name || ' changed' WHERE id = (SELECT MIN(id) FROM roles)")
  world.later(17)
  const found = await world.task('verify', { jobId, perWait: 100 })
  has(found.log, 'differs: roles')
  has(found.log, 'next step: run abort with this job id')
  has(found.log, 'database-copy verify verdict: FAIL')
  has((await world.task('resume', { jobId })).log, 'refused: job_needs_new_target')

  const answering = (failure) => async () => ({ status: 200, json: { ok: true, jobId, lockMinutes: 3, direction: 'to-turso', state: 'failed', phase: failure.phase, failure, tables: [], figures: [], search: [] } })
  has((await world.task('status', { jobId, send: answering({ phase: 'finish', table: null, code: 'internal' }) })).log, 'next step: run resume with this job id; if it fails with the same code again, run abort')
  has((await world.task('status', { jobId, send: answering({ phase: 'finish', table: null, code: 'search_differs' }) })).log, 'next step: run abort with this job id')
  has((await world.task('status', { jobId, send: answering({ phase: 'rows', table: null, code: 'quota_blocked' }) })).log, 'next step: run abort with this job id')
  world.close()
  console.log('PASS a difference says abort and an empty database; another failure says resume')
}

async function openOld() {
  const mod = await load()
  resetSequence()
  const world = await boot({ seed: true })
  // One real sale is made and its request kept; each later one is the same request under a new id.
  let body
  const shape = writeShapes().find((one) => one.id === 'w-sale-3-lines')
  const prepared = shape.prepare ? await shape.prepare(world) : undefined
  let last
  const first = await shape.run(world, async (method, url, sent) => { if (url === '/api/sales') body = sent; return (last = await world.send(method, url, sent)) }, prepared)
  assert.ok((first || last).status < 300 && body?.client_request_id, 'control: a sale works before the move')
  let sales_ = 0
  const sell = () => world.send('POST', '/api/sales', { ...body, client_request_id: `open-old-sale-${sales_ += 1}` })
  world.data.exec('UPDATE shift_sessions SET closed_at = opened_at, closing_counted_usd = 0, closing_counted_khr = 0 WHERE closed_at IS NULL AND cancelled_at IS NULL')
  world.idle()
  // The seed dates some sales after today.
  world.data.exec("UPDATE sales SET created_at = datetime('now', '-1 day') WHERE datetime(created_at) > datetime('now', '-1 day') OR datetime(created_at) IS NULL")
  const jobId = (await world.task('begin', { perWait: 0, waitMinutes: 0 })).out.jobId
  // What `unlock` leaves on the database that was left.
  world.data.prepare("INSERT OR REPLACE INTO system_flags(key, value) VALUES ('database_move_live', ?)").run(jobId)
  world.idle()
  assert.equal((await sell()).status, 503, 'control: the old database is shut')

  const fake = d1Fake(world.data)
  const epoch = () => world.data.prepare("SELECT value FROM system_flags WHERE key = 'data_epoch'").get()?.value
  const flags = () => world.data.prepare("SELECT key, value FROM system_flags WHERE key IN ('maintenance', 'database_move_live') ORDER BY key").all().map((row) => ({ ...row }))
  const shut = flags()
  const context = { runId: '123', commit: 'unknown' }
  const open = (more) => printed(() => mod.openOld({ jobId, apply: true, configBackend: 'd1', liveNamesTurso: false, d1: fake.d1, context, ...more }).then((out) => { mod.publish('open-old', out); return out }))
  const unchanged = (label, before = shut) => assert.deepEqual([flags(), epoch()], [before, epochBefore], label)
  const epochBefore = epoch()

  const looked = await open({ apply: false })
  has(looked.log, 'lock of this job on D1: yes')
  has(looked.log, 'mark of this job on D1: yes')
  has(looked.log, 'nothing was written')
  has(looked.log, 'the shop is locked')
  has(looked.log, 'the new database was opened; what was sold there is NOT on D1')
  has(looked.log, 'next step: tick apply only if nobody has sold on the new database or it is gone for good; else publish the switch again')
  has(looked.log, 'database-copy open-old verdict: PASS')
  const noTime = (log) => assert.ok(!/\d{4}-\d{1,2}-\d{1,2}|\d{1,2}:\d{2}|hour|Cambodia/.test(log), `the public log shows a time:\n${log}`)
  noTime(looked.log)
  // The newest stored time stays in the result that is encrypted.
  assert.ok(looked.out.before.newest)
  assert.equal(fake.calls.length, 1, 'one read, no write')
  unchanged('without apply')
  const plan = world.data.prepare(`EXPLAIN QUERY PLAN ${mod.oldStateSql(jobId)}`).all().map((row) => row.detail).join('; ')
  assert.ok(/SEARCH sales USING COVERING INDEX idx_sales_created/.test(plan) && !plan.includes('TEMP B-TREE'), `one row for the newest sale: ${plan}`)

  for (const [label, more, next] of [
    ['a config that names Turso', { configBackend: 'libsql' }, 'next step: bring main to the version that is live, then run open-old'],
    ['a live version that names Turso', { liveNamesTurso: true }, 'next step: nothing more is needed if the shop saves a sale; only if Turso is gone for good, publish the version before the switch, then run open-old'],
  ]) {
    fake.calls.length = 0
    const refused = await open(more)
    has(refused.log, 'database-copy open-old verdict: FAIL')
    has(refused.log, 'not known whether the shop is open')
    has(refused.log, next)
    assert.equal(fake.calls.length, 0, `${label}: nothing is sent`)
    unchanged(label)
  }
  const wrong = await open({ jobId: 'another-job-0001' })
  has(wrong.log, 'lock of this job on D1: no')
  has(wrong.log, 'database-copy open-old verdict: FAIL')
  unchanged('a wrong job id')
  const injected = await open({ jobId: "x' OR 1=1 --" })
  has(injected.log, 'database-copy open-old verdict: FAIL')
  unchanged('not a job id')
  // The batch itself refuses as well, should the lock change between the read and the write.
  assert.equal((await fake.d1(mod.openOldBatch({ jobId: 'another-job-0001', context }))).code, 1)
  unchanged('the batch for another job')

  const lock = shut.find((row) => row.key === 'maintenance').value
  const setLock = (value) => {
    world.data.exec("INSERT OR REPLACE INTO system_flags(key, value) VALUES ('stock_transaction_permit', 'legacy-separate-pool-v1')")
    world.data.prepare("UPDATE system_flags SET value = ? WHERE key = 'maintenance'").run(value)
    world.data.exec("DELETE FROM system_flags WHERE key = 'stock_transaction_permit'")
  }
  setLock(JSON.stringify({ ...JSON.parse(lock), mode: 'restore' }))
  const other = flags()
  has((await open({})).log, 'database-copy open-old verdict: FAIL')
  assert.equal((await fake.d1(mod.openOldBatch({ jobId, context }))).code, 1)
  unchanged('a lock of another kind', other)
  setLock(lock)

  const opened = await open({})
  has(opened.log, 'old database opened: yes')
  noTime(opened.log)
  has(opened.log, 'database-copy open-old verdict: PASS')
  assert.deepEqual(flags(), [], 'lock and mark are gone')
  assert.notEqual(epoch(), epochBefore, 'the cache marker moved')
  assert.equal(world.data.prepare("SELECT count(*) AS n FROM audit_logs WHERE action = 'database_move_open_old' AND entity_id = ?").get(jobId).n, 1)
  const sold = await sell()
  assert.ok(sold.status < 300, `a sale works again: ${sold.status} ${sold.text.slice(0, 200)}`)
  has(opened.log, 'the shop is open')
  has(opened.log, 'never publish the switch again with this Turso database; the next try needs an empty one')
  has(opened.log, 'next step: nothing more is needed')
  const twice = await open({})
  has(twice.log, 'no move holds D1: it is open')
  has(twice.log, 'the shop is open')
  has(twice.log, 'database-copy open-old verdict: PASS')

  // A move that was never opened has no mark: apply is the next step, and nothing is said about sales.
  world.data.exec("INSERT OR REPLACE INTO system_flags(key, value) VALUES ('stock_transaction_permit', 'legacy-separate-pool-v1')")
  world.data.prepare("INSERT OR REPLACE INTO system_flags(key, value) VALUES ('maintenance', ?)").run(lock)
  world.data.exec("DELETE FROM system_flags WHERE key = 'stock_transaction_permit'")
  const unmarked = await open({ apply: false })
  has(unmarked.log, 'next step: tick apply to open the old database')
  assert.ok(!unmarked.log.includes('NOT on D1'), unmarked.log)

  // The statements are the app's own.
  const ts = require('typescript')
  const exported = {}
  new Function('exports', ts.transpileModule(fs.readFileSync(path.join(ROOT, 'cloudflare', 'src', 'lib', 'dataEpochSql.ts'), 'utf8'), { compilerOptions: { module: 1 } }).outputText)(exported)
  assert.deepEqual(mod.epochStatements(), [exported.ROTATE_DATA_EPOCH_SQL, exported.ROTATE_POPULATION_TOKEN_SQL].map((sql) => sql.replace(/\r\n/g, '\n')))
  world.close()
  console.log('PASS open-old reads without apply; a wrong id, config, live version or lock changes nothing; with apply a sale works again')
}

async function liveVersion() {
  const mod = await load()
  const api = (bindings) => async (method, url) => {
    assert.equal(method, 'GET')
    return url.endsWith('/deployments')
      ? { ok: true, json: { result: { deployments: [{ created_on: '2027-01-05', versions: [{ version_id: '0123456789abcdef', percentage: 100 }] }] } } }
      : { ok: true, json: { result: { resources: { bindings } } } }
  }
  assert.equal(await mod.liveNamesTurso({ api: api([{ name: 'DB_BACKEND', type: 'plain_text', text: 'libsql' }]), accountId: 'a' }), true)
  assert.equal(await mod.liveNamesTurso({ api: api([{ name: 'DB_BACKEND', type: 'secret_text' }]), accountId: 'a' }), true)
  assert.equal(await mod.liveNamesTurso({ api: api([{ name: 'DB_BACKEND', type: 'plain_text', text: '' }]), accountId: 'a' }), false)
  assert.equal(await mod.liveNamesTurso({ api: api([{ name: 'DB', type: 'd1' }]), accountId: 'a' }), false)
  await assert.rejects(() => mod.liveNamesTurso({ api: async () => ({ ok: false, status: 500 }), accountId: 'a' }), (error) => error.code === 'live-version-unreadable')
  console.log('PASS the live version is read, and an unreadable one stops the run')
}

/** Nothing starts, reads or writes without the typed confirm word and a start by hand from main. */
async function dark() {
  const yml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ops.yml'), 'utf8').replace(/\r\n/g, '\n')
  assert.match(yml, /\non:\n  workflow_dispatch:\n/)
  assert.ok(!/\n  (schedule|push|pull_request|workflow_run|repository_dispatch):/.test(yml), 'started by hand only')
  const job = yml.slice(yml.indexOf('\n  database-copy:\n'))
  assert.match(job, /\n    needs: gate\n    if: inputs\.task == 'database-copy' && github\.ref == 'refs\/heads\/main'\n/)
  assert.match(job, /\n    environment: production\n/)
  assert.match(job, /\n    steps:\n      - name: Check the confirm word\n[\s\S]{0,200}Equals\(\$env:CONFIRM, 'database-copy', \[System\.StringComparison\]::Ordinal\)/)
  assert.equal(yml.split('ops-database-copy.mjs').length, 2, 'one step runs the script')
  // The script looks at the ref before anything else, for open-old too: with everything set and another ref it stops.
  for (const mode of ['open-old', 'begin', 'status']) {
    // Nothing leaves this machine even if the check were gone.
    const noNetwork = 'data:text/javascript,globalThis.fetch=async()=>{throw new Error("no network")}'
    const child = spawnSync(process.execPath, ['--import', noNetwork, path.join(ROOT, 'ops', 'scripts', 'ops-database-copy.mjs')], {
      encoding: 'utf8', timeout: 60000,
      env: { ...process.env, GITHUB_REF: 'refs/heads/lane/x', OPS_COPY_MODE: mode, OPS_OUT_DIR: path.join(ROOT, 'no-such-dir'), OPS_APPLY: 'true', DATABASE_COPY_OPERATOR_TOKEN: 'x', CLOUDFLARE_API_TOKEN: 'x', CLOUDFLARE_ACCOUNT_ID: 'x', GITHUB_STEP_SUMMARY: '' },
    })
    assert.equal(child.status, 1, mode)
    assert.equal(child.stdout.trim(), '::error::stopped: not-main (details, when a report was written, are in the encrypted artifact)', mode)
    assert.ok(!fs.existsSync(path.join(ROOT, 'no-such-dir')), 'nothing written')
  }
  console.log('PASS the task and open-old need the confirm word and a start by hand from main')
}

;(async () => {
  const all = [dark, liveVersion, wholeMove, refusals, lostBegin, olderAnswers, lostVerify, tooEarly, failures, openOld]
  const named = process.argv.slice(2)
  for (const check of all) if (!named.length || named.includes(check.name)) await check()
  console.log('\nOK')
})().catch((error) => { process.stderr.write(`${util.inspect(error)}\n`); process.exitCode = 1 })
