'use strict'
// The database-copy task against the REAL Worker over SQLite and the stand-in Turso, for the tests of
// ops/scripts/ops-database-copy.mjs.
const path = require('node:path')
const assert = require('node:assert/strict')
const { pathToFileURL } = require('node:url')
const { bootBackendWorld, ORIGIN, TURSO } = require('./db_backend_world.cjs')
const libsql = require('../../../ops/scripts/deploy-kit/libsql.cjs')

const ROOT = path.resolve(__dirname, '..', '..', '..')
const OPERATOR = 'copy-test-key-0123456789abcdefghij'
const load = () => import(pathToFileURL(path.join(ROOT, 'ops', 'scripts', 'ops-database-copy.mjs')).href)

/** What `run` printed to the public log, as one text. */
async function printed(run) {
  const real = process.stdout.write
  let log = ''
  process.stdout.write = (chunk) => { log += chunk; return true }
  try { return { out: await run(), log } } finally { process.stdout.write = real }
}

async function boot({ seed = false } = {}) {
  const mod = await load()
  const world = await bootBackendWorld({ seed, env: { PLAN_TIER: 'paid', DATABASE_COPY_OPERATOR_TOKEN: OPERATOR, TURSO_DB_URL: TURSO.url, TURSO_AUTH_TOKEN: TURSO.token } })
  world.data.exec("UPDATE users SET must_change_password = 0 WHERE username = 'admin'")
  world.actorId = world.data.prepare("SELECT id FROM users WHERE username = 'admin'").get().id
  world.idle = () => world.data.exec("UPDATE user_sessions SET last_seen_at = datetime('now', '-2 days')")
  const clock = Date.now
  let ahead = 0
  Date.now = () => clock() + ahead
  world.later = (minutes) => { ahead += minutes * 60000 }
  world.asked = []
  world.copyMessages = 0
  const send = async (action, text) => {
    world.asked.push([action, JSON.parse(text)])
    const response = await world.request(new Request(`${ORIGIN}/api/internal/database-copy/${action}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-database-copy-token': world.key ?? OPERATOR }, body: text }))
    return { status: response.status, json: await response.json() }
  }
  world.send_ = send
  world.drain = async (most = Infinity) => {
    for (let done = 0; done < most; done += 1) {
      const at = world.queued.findIndex((message) => message.body.kind === 'database-copy')
      if (at < 0) return
      const [message] = world.queued.splice(at, 1)
      await world.queue(message.queue, [message.body])
      world.copyMessages += 1
    }
  }
  /** One run of the task; while it waits, the copy goes on by `perWait` queue messages. */
  world.task = (mode, { jobId = '', perWait = 4, ...more } = {}) => printed(() => mod.runCopy({
    mode, jobId, direction: 'to-turso', actorUserId: world.actorId, send, now: () => Date.now(),
    pause: async (ms) => { world.later(ms / 60000); await world.drain(perWait) }, ...more,
  }).then((out) => { mod.publish(mode, out); return out }))
  const close = world.close
  world.close = () => { Date.now = clock; close() }
  return world
}

const has = (log, line) => assert.ok(log.split('\n').includes(line), `the log lacks "${line}":\n${log}`)

/** D1 runs one command as one transaction. */
function d1Fake(db) {
  const calls = []
  const d1 = async (sql) => {
    calls.push(sql)
    db.exec('BEGIN')
    try {
      const sets = libsql.splitStatements(sql).map((statement) => {
        const before = db.prepare('SELECT total_changes() AS n').get().n
        const results = db.prepare(statement).all().map((row) => ({ ...row }))
        const changes = db.prepare('SELECT total_changes() AS n').get().n - before
        return { success: true, results, meta: { changes } }
      })
      db.exec('COMMIT')
      return { code: 0, stdout: JSON.stringify(sets), stderr: '', timedOut: false }
    } catch (error) {
      db.exec('ROLLBACK')
      return { code: 1, stdout: '', stderr: String(error.message), timedOut: false }
    }
  }
  return { d1, calls }
}

module.exports = { ROOT, OPERATOR, TURSO, load, printed, boot, has, d1Fake }
