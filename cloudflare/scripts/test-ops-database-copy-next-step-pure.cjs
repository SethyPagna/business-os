'use strict'
// The next step database-copy prints, followed to the letter: from each state a person can end in, a driver reads the line,
// does exactly that (publish a release, run a mode, wait) and repeats until a staff write is saved. A step it does not know,
// more than 8 steps, a shop line that is not true, or a second database left open is red.
// The states of the P1 findings run here; the rest run in ...-more-pure.cjs, so that each file ends within the gate's limit.
// Run: node scripts/test-ops-database-copy-next-step-pure.cjs [state names]
const assert = require('node:assert/strict')
const util = require('node:util')
const { DatabaseSync } = require('node:sqlite')
const { d1Over } = require('./harness/db_backend_world.cjs')
const { load, printed, boot, d1Fake } = require('./harness/ops_database_copy_world.cjs')

for (const name of ['log', 'warn', 'error', 'info', 'debug']) {
  const real = console[name].bind(console)
  console[name] = (...args) => { const line = util.format(...args); if (line.startsWith('PASS') || line.startsWith('RED') || line === '\nOK') real(line) }
}

const MOST_STEPS = 8
const RELEASES = [
  ['the switch release', 'to-turso', 'new'], ['publish the switch again', 'to-turso', 'new'], ['the version before the switch', 'to-turso', 'old'],
  ['the way-back release', 'to-d1', 'new'], ['the release that is on Turso', 'to-d1', 'old'],
]
const has = (db, sql) => { try { return Boolean(db.prepare(sql).get()) } catch { return false } }
const locked = (db) => has(db, "SELECT 1 FROM system_flags WHERE key = 'maintenance'")
const marked = (db) => has(db, "SELECT 1 FROM system_flags WHERE key = 'database_move_live'")
const empty = (db) => !has(db, 'SELECT 1 FROM users')

/** The shop: the release that is live, what `main` holds, and the two databases of the move. */
async function shop({ free = false } = {}) {
  const world = await boot()
  const mod = await load()
  if (free) { world.env = { ...world.env, PLAN_TIER: 'free' }; await world.restart() }
  world.idle()
  world.direction = 'to-turso'
  world.jobId = ''
  world.steps = []
  world.untrue = []
  world.writes = 0
  world.config = 'd1'
  // D1 by name: `first` is the shop's, `second` the empty one of the way back.
  world.first = world.data
  const base = world.env
  world.releases = {
    'to-turso': { old: base, new: { ...base, DB_BACKEND: 'libsql' } },
  }
  world.publish = async (which, direction = world.direction) => {
    world.live = which
    world.env = world.releases[direction][which]
    world.config = world.env.DB_BACKEND ? 'libsql' : 'd1'
    await world.restart()
  }
  world.live = 'old'
  world.onTurso = () => Boolean(world.env.DB_BACKEND)
  /** Publishes the release a printed step names. */
  world.publishNamed = async (step) => {
    const [, direction, which] = RELEASES.find(([words]) => step.includes(words)) ?? []
    assert.ok(which, `no release is named in "${step}"`)
    if (world.releases[direction]) await world.publish(which, direction)
  }
  world.d1Live = () => (world.second && world.env.DB === world.releases['to-d1']?.new.DB ? world.second : world.first)
  world.liveDb = () => (world.onTurso() ? world.server.db : world.d1Live())
  const fetch_ = globalThis.fetch
  world.loseTurso = () => {
    world.tursoGone = true
    globalThis.fetch = async (input, init) => { if (String(input?.url ?? input).includes('turso.io')) throw new TypeError('fetch failed'); return fetch_(input, init) }
  }
  world.findTurso = () => { world.tursoGone = false; globalThis.fetch = fetch_ }
  /** One run of the task, and whether its shop line was true. */
  world.run = async (mode, options = {}) => {
    world.lastMode = mode
    const run = mode === 'open-old'
      ? await printed(() => mod.openOld({ jobId: world.jobId, apply: options.apply === true, configBackend: world.config, liveNamesTurso: world.onTurso(), d1: d1Fake(world.d1Live()).d1, context: { runId: '1', commit: 'unknown' } }).then((out) => { mod.publish(mode, out); return out }))
      : await world.task(mode, { jobId: mode === 'begin' ? '' : world.jobId, direction: world.direction, waitMinutes: 30, perWait: 100, ...options })
    const lines = run.log.split('\n')
    for (const line of lines) if (line.startsWith('job id ')) world.jobId = line.slice('job id '.length)
    const said = lines.filter((line) => Object.values(mod.SHOP || {}).includes(line))
    const truth = locked(world.liveDb()) ? 'the shop is locked' : 'the shop is open'
    // "not known" is true only while Turso cannot be asked, or a config that names it stands in the way.
    const excused = said[0] === 'not known whether the shop is open' && (world.tursoGone || mode === 'open-old')
    if (said.length !== 1 || (said[0] !== truth && !excused)) world.untrue.push(`${mode}: said ${said.join(' / ') || 'nothing'}, ${truth}`)
    const next = lines.filter((line) => line.startsWith('next step: '))
    if (next.length > 1) world.untrue.push(`${mode}: ${next.length} next steps`)
    world.log = run.log
    if (mode === 'resume' && run.out.ok) world.resumed = true
    return next[0] || ''
  }
  const close = world.close
  world.close = () => { globalThis.fetch = fetch_; close() }
  return world
}

/** A copy made and checked, the release before the switch still live. */
async function verified(world) {
  await world.run('begin')
  assert.match(world.log, /^state: verified$/m, world.log)
}

async function saved(world) {
  const name = `after-${world.writes += 1}`
  let answer = await world.send('POST', '/api/units', { name })
  if (answer.status === 401) {
    const login = await world.send('POST', '/api/auth/login', { username: 'admin', password: world.adminPassword }, { cookie: null })
    if (!login.setCookie) return null
    world.cookie = login.setCookie.split(';')[0]
    answer = await world.send('POST', '/api/units', { name })
  }
  return answer.status < 300 ? name : null
}

/** What each printed step asks of the person. */
const STEPS = [
  [/nothing more is needed$|when you try again, run begin/, async () => { throw new Error('the log says nothing is left to do, and the shop takes no write') }],
  [/tick apply only if nobody has sold .* else publish the switch again/, async (w) => (w.tursoGone ? w.run('open-old', { apply: true }) : (await w.publish('new'), ''))],
  [/publish .*; the shop is open there/, async (w, step) => { await w.publishNamed(step); return '' }],
  [/publish .*, then run status/, async (w, step) => { await w.publishNamed(step); return w.run('status') }],
  [/publish .*, then run abort/, async (w, step) => { await w.publishNamed(step); return w.run('abort') }],
  [/with .* published, run unlock/, async (w, step) => { await w.publishNamed(step); return w.run('unlock') }],
  [/run status again when Turso answers; if it is gone for good, stop and restore Turso first/, async (w) => { w.findTurso(); return w.run('status') }],
  [/run status; if it says this again, look whether the shop saves a sale; only if not, publish .* and run abort/, async (w, step, again) => {
    if (!again) return w.run('status')
    if (await saved(w)) return ''
    await w.publishNamed(step)
    return w.run('abort')
  }],
  [/run abort again when Turso answers; if it is gone for good, run open-old/, async (w) => (w.tursoGone ? w.run('open-old') : w.run('abort'))],
  [/run abort again when Turso answers$/, async (w) => w.run('abort')],
  [/run status/, async (w) => w.run('status')],
  // "Again" is after a resume that was taken; one refused on the other release did not try anything.
  [/run resume with this job id; if it (fails with the same code|stalls) again/, async (w) => w.run(w.resumed ? 'abort' : 'resume')],
  [/run abort with this job id|run abort; the next try/, async (w) => w.run('abort')],
  [/run verify/, async (w) => { w.later(16); return w.run('verify') }],
  [/run unlock with this job id again|run unlock again/, async (w) => w.run('unlock')],
  [/only if Turso is gone for good, publish .*, then run open-old/, async (w, step) => { await w.publishNamed(step); return w.run('open-old') }],
  [/bring main to the version that is live, then run open-old/, async (w) => { w.config = w.env.DB_BACKEND ? 'libsql' : 'd1'; return w.run('open-old') }],
  // "On purpose" is for a person who wants to leave; a tired one who follows every line does it, and must not have been told to.
  [/^next step: run begin with the other direction/, async (w) => { w.idle(); return w.run('begin', { direction: w.direction === 'to-d1' ? 'to-turso' : 'to-d1' }) }],
  [/type the id of an administrator/, async (w) => w.run(w.lastMode)],
  [/tick apply to open the old database/, async (w) => w.run('open-old', { apply: true })],
  [/run begin again/, async (w) => { w.idle(); return w.run('begin') }],
]

// Nothing to do on an open shop; any other step is done as printed, also when the shop is open.
const NOTHING = /nothing more is needed|when you try again, run begin|run begin again/

/** Follows the printed steps until a write is saved, on `meant`, with no second database open. */
async function follow(world, first, meant) {
  let next = first
  for (;;) {
    const name = await saved(world)
    if (name && (!next || NOTHING.test(next))) {
      const sql = `SELECT 1 FROM units WHERE name = '${name}'`
      const where = has(world.server.db, sql) ? 'turso' : has(world.d1Live(), sql) || has(world.first, sql) ? 'd1' : 'nowhere'
      assert.equal(where, meant, `the write went to ${where}`)
      const others = [['turso', world.server.db], ['d1', world.first], ['second d1', world.second]].filter(([, db]) => db && db !== world.liveDb())
      for (const [label, db] of others) assert.ok(locked(db) || marked(db) || empty(db), `${label} is open as well`)
      assert.deepEqual(world.untrue, [])
      return
    }
    assert.ok(world.steps.length < MOST_STEPS, `not open after ${MOST_STEPS} steps:\n${world.steps.join('\n')}`)
    const step = STEPS.find(([pattern]) => pattern.test(next))
    assert.ok(step, `no step to follow: "${next}"\n${world.log}`)
    world.steps.push(next)
    const again = world.steps.slice(0, -1).includes(next)
    next = await step[1](world, next, again)
    assert.ok(next || await saved(world), `the step left the shop closed and printed none:\n${world.steps.join('\n')}`)
  }
}

/** Makes D1 statements that match fail `times` times. */
async function failing(world, pattern, times = 1) {
  let left = times
  const db = world.first === world.data ? world.releases['to-turso'].old.DB : world.env.DB
  const wrap = (statement, sql) => {
    const guard = (method) => async (...args) => {
      if (left > 0 && pattern.test(sql)) { left -= 1; throw new Error('D1_ERROR: D1 DB is overloaded. Requests queued for too long.') }
      return statement[method](...args)
    }
    return { ...statement, bind: (...values) => wrap(statement.bind(...values), sql), all: guard('all'), run: guard('run'), first: guard('first') }
  }
  const wrapped = { ...db, prepare: (sql) => wrap(db.prepare(sql), sql) }
  const { old, new: next } = world.releases['to-turso']
  world.releases['to-turso'] = { old: { ...old, DB: wrapped }, new: { ...next, DB: wrapped } }
  await world.publish(world.live)
}

const MARK = (world) => world.first.prepare("INSERT OR REPLACE INTO system_flags(key, value) VALUES ('database_move_live', ?)").run(world.jobId)

/** The move done, then the way back copied and checked into an empty D1. */
async function wayBack(world) {
  await verified(world)
  await world.publish('new')
  await world.run('unlock')
  world.second = new DatabaseSync(':memory:')
  world.second.exec('PRAGMA foreign_keys = ON')
  const onTurso = { ...world.releases['to-turso'].new, DB_COPY_TARGET: d1Over(world.second) }
  const back = { ...world.releases['to-turso'].old, DB: d1Over(world.second) }
  world.releases['to-d1'] = { old: onTurso, new: back }
  world.direction = 'to-d1'
  world.jobId = ''
  await world.publish('old')
  world.idle()
  world.server.db.exec("UPDATE user_sessions SET last_seen_at = datetime('now', '-2 days')")
  await verified(world)
}

// name: [where the last step means the shop to be, set the state up and answer the line of the run the person made]
const STATES = {
  // P1-1: the new database has sold, and the old release is published again.
  soldThenAbort: ['turso', async (w) => { await verified(w); await w.publish('new'); await w.run('unlock'); assert.ok(await saved(w)); await w.publish('old'); return w.run('abort') }],
  soldThenOpenOld: ['turso', async (w) => { await verified(w); await w.publish('new'); await w.run('unlock'); assert.ok(await saved(w)); await w.publish('old'); return w.run('open-old') }],
  // P1-2
  abortCutAfterTheJob: ['d1', async (w) => { await verified(w); await failing(w, /^DELETE FROM system_flags WHERE key = \? AND value = \? AND NOT EXISTS/); return w.run('abort') }],
  abortCutThenStatus: ['d1', async (w) => { await verified(w); await failing(w, /^DELETE FROM system_flags WHERE key = \? AND value = \? AND NOT EXISTS/); await w.run('abort'); return w.run('status') }],
  lockWithoutJob: ['d1', async (w) => w.run('begin', {
    send: async (action, text) => {
      const answer = await w.send_(action, text)
      if (action !== 'begin') return answer
      // What a Worker stopped between the lock and the job row leaves.
      w.server.db.exec('DROP TABLE _copy_job')
      w.queued.length = 0
      throw new Error('no answer')
    },
  })],
  // P1-3
  abortOnTheSwitch: ['d1', async (w) => { await verified(w); await w.publish('new'); return w.run('abort') }],
  unlockAfterOpenOld: ['d1', async (w) => { await verified(w); await w.run('open-old', { apply: true }); await w.publish('new'); return w.run('unlock') }],
  statusAfterOpenOld: ['d1', async (w) => { await verified(w); await w.run('open-old', { apply: true }); await w.publish('new'); return w.run('status') }],
  abortAfterOpenOld: ['d1', async (w) => { await verified(w); await w.run('open-old', { apply: true }); await w.publish('new'); return w.run('abort') }],
  // P1-4
  verifyAfterTheMove: ['turso', async (w) => { await verified(w); await w.publish('new'); await w.run('unlock'); return w.run('verify') }],
  resumeAfterTheMove: ['turso', async (w) => { await verified(w); await w.publish('new'); await w.run('unlock'); return w.run('resume') }],
  abortAfterTheMove: ['turso', async (w) => {
    await verified(w)
    await w.publish('new')
    await w.run('unlock')
    const next = await w.run('abort')
    assert.match(next, /nothing more is needed$/, `nothing was called off, and the log says "${next}"`)
    return next
  }],
  beginAfterTheMove: ['turso', async (w) => { await verified(w); await w.publish('new'); await w.run('unlock'); w.idle(); return w.run('begin') }],
  unlockOnTheWayBack: ['d1', async (w) => { await wayBack(w); return w.run('status') }],
  abortOnTheWayBackRelease: ['turso', async (w) => { await wayBack(w); await w.publish('new'); return w.run('abort') }],
  openOldAfterTheMove: ['turso', async (w) => { await verified(w); await w.publish('new'); await w.run('unlock'); return w.run('open-old') }],
  tursoGoneOnTheWayBack: ['d1', async (w) => { await wayBack(w); w.loseTurso(); return w.run('status') }],
  statusOnTheWayBack: ['d1', async (w) => { await wayBack(w); w.direction = 'to-turso'; const next = await w.run('status'); w.direction = 'to-d1'; return next }],
  // P1-5
  tursoGoneAfterTheMark: ['d1', async (w) => { await verified(w); await w.publish('new'); MARK(w); w.loseTurso(); return w.run('unlock') }],
  tursoGoneOnTheOldRelease: ['d1', async (w) => { await verified(w); MARK(w); w.config = 'libsql'; w.loseTurso(); return w.run('abort') }],
  // P2
  beginOnAUsedDatabase: ['d1', async (w) => { await verified(w); await w.run('abort'); w.idle(); return w.run('begin') }],
  busyAtUnlock: ['turso', async (w) => { await verified(w); await failing(w, /^INSERT OR REPLACE INTO system_flags \(key, value, updated_at\) SELECT 'database_move_live'/); await w.publish('new'); return w.run('unlock') }],
  statusAfterALostUnlock: ['turso', async (w) => { await verified(w); await w.publish('new'); MARK(w); return w.run('status') }],
  tursoGoneWhileCopying: ['d1', async (w) => { await w.run('begin', { perWait: 0, waitMinutes: 0 }); await w.drain(3); w.loseTurso(); return w.run('status', { perWait: 0 }) }],
  beginWithoutTurso: ['d1', async (w) => { w.loseTurso(); return w.run('begin') }],
  noAdministrator: ['d1', async (w) => { await verified(w); return w.run('abort', { actorUserId: Number.NaN }) }],
  failsEveryTime: ['d1', async (w) => {
    await w.run('begin', { perWait: 0, waitMinutes: 0 })
    await w.drain(1)
    // The name of the last index is taken: the same error on every try, and no table to name.
    const last = w.first.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY rowid DESC LIMIT 1").get().name
    w.server.db.exec(`CREATE TABLE "${last}"(x)`)
    return w.run('status')
  }],
  secondUnlock: ['turso', async (w) => { await verified(w); await w.publish('new'); await w.run('unlock'); return w.run('unlock') }],
  verifyOfAnAbortedJob: ['d1', async (w) => { await verified(w); await w.run('abort'); return w.run('verify') }],
  switchInTheMiddle: ['turso', async (w) => { await w.run('begin', { perWait: 0, waitMinutes: 0 }); await w.drain(1); await w.publish('new'); return w.run('status') }],
  // unlock too early, and the way back called off with the copy still checked.
  unlockTooEarly: ['turso', async (w) => { await w.run('begin', { perWait: 0, waitMinutes: 0 }); await w.drain(); await w.publish('new'); return w.run('unlock') }],
  abortOfTheWayBack: ['turso', async (w) => { await wayBack(w); return w.run('abort') }],
}
const FREE = new Set(['switchInTheMiddle', 'failsEveryTime'])

;(async () => {
  const named = process.argv.slice(2)
  const all = Object.keys(STATES)
  const split = all.indexOf('beginOnAUsedDatabase')
  const part = named.length ? named : process.env.NEXT_STEP_PART === 'more' ? all.slice(split) : all.slice(0, split)
  const red = []
  for (const [name, [meant, arrange]] of Object.entries(STATES)) {
    if (!part.includes(name)) continue
    const world = await shop({ free: FREE.has(name) })
    try {
      await follow(world, await arrange(world), meant)
      console.log(`PASS ${name}: open after ${world.steps.length} step(s)`)
    } catch (error) {
      red.push(name)
      console.log(`RED ${name}: ${String(error.message).split('\n')[0]}`)
      if (process.env.STEPS) process.stderr.write(`${error.message}\n${world.steps.join('\n')}\n`)
    } finally {
      world.close()
    }
  }
  assert.deepEqual(red, [])
  console.log('\nOK')
})().catch((error) => { process.stderr.write(`${util.inspect(error)}\n`); process.exitCode = 1 })
