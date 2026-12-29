'use strict'
// With the database down every read answered a bare 500 while /health said all is well, so the till took its "cannot reach"
// notice away and each page failed in its own way. A read the database did not answer is now 503 database_unreachable. A
// write keeps its old answer: whether it was saved is not known.
// Runs the real src/index.ts app.onError and lib/d1DailyLimit.ts; the errors are the drivers' own shapes.
// Run (from cloudflare/): node scripts/test-database-unreachable-pure.cjs
const assert = require('node:assert/strict')
const { Hono } = require('hono')
const { loadWorker } = require('./harness/index_with_stubs.cjs')

const sql = (code, message = 'libsql: no usable answer came back', cause) => Object.assign(new Error(message, cause ? { cause } : undefined), { name: 'SqlError', code })
const d1 = (text) => new Error(`D1_ERROR: ${text}`)

const UNREACHABLE = {
  'D1 lost the connection': d1('Network connection lost.'),
  'D1 cannot resolve': d1('Cannot resolve D1 due to transient issue on remote node.'),
  'D1 storage reset': d1('Internal error in D1 DB storage caused object to be reset.'),
  'D1 starting up': d1('Internal error while starting up D1 DB storage caused object to be reset.'),
  'D1 storage timeout': d1('D1 DB storage operation exceeded timeout which caused object to be reset.'),
  'Turso read without an answer': sql('network'),
  'wrapped by a caller': new Error('Failed query', { cause: sql('network') }),
}
const OTHER = {
  'Turso lost write': sql('outcome_unknown', 'libsql: the write may or may not have happened'),
  'lost write over a lost connection': sql('outcome_unknown', 'D1_ERROR: Network connection lost', d1('Network connection lost.')),
  'constraint': sql('constraint', 'libsql: UNIQUE constraint failed: sales.receipt_number'),
  'D1 constraint': d1('UNIQUE constraint failed: sales.receipt_number: SQLITE_CONSTRAINT'),
  'D1 syntax': d1('near "SELEC": syntax error: SQLITE_ERROR'),
  'D1 overloaded': d1('D1 DB is overloaded. Requests queued for too long.'),
  'D1 internal, cause unknown': d1('internal error; reference = abc'),
  'a picture store that dropped': new Error('Network connection lost.'),
  'busy': sql('busy', 'libsql: database is locked'),
  'a plain fault': new TypeError('x is not a function'),
}

const noted = []
const route = new Hono()
let thrown = null
route.all('/probe', () => { throw thrown })
const worker = loadWorker({
  routes: { settings: route },
  libs: { './lib/systemAlarm': { noteDatabaseUnreachable: async (env) => { noted.push(env) }, noteServerError: async () => {}, raiseSystemAlarm: async () => false } },
})
const env = {}
const ask = (method) => worker.fetch(new Request('https://admin.example.test/api/settings/probe', { method }), env, { waitUntil() {}, passThroughOnException() {} })

let passed = 0
const check = async (name, run) => { await run(); passed += 1; console.log(`PASS ${name}`) }

async function main() {
  console.error = () => {}
  console.warn = () => {}
  await check('a read the database did not answer is 503 with one code and one sentence, and the alarm is told', async () => {
    for (const [name, error] of Object.entries(UNREACHABLE)) {
      thrown = error
      noted.length = 0
      const response = await ask('GET')
      assert.equal(response.status, 503, name)
      assert.deepEqual(await response.json(), { success: false, code: 'database_unreachable', error: "The shop's database does not answer, so nothing can be saved." }, name)
      assert.equal(noted.length, 1, name)
    }
  })
  await check('every other fault keeps the answer it had', async () => {
    for (const [name, error] of Object.entries(OTHER)) {
      thrown = error
      noted.length = 0
      const response = await ask('GET')
      assert.equal(response.status, 500, name)
      assert.equal((await response.json()).code, undefined, name)
      assert.equal(noted.length, 0, name)
    }
  })
  await check('a write is never told that nothing was saved', async () => {
    for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) {
      for (const [name, error] of Object.entries(UNREACHABLE)) {
        thrown = error
        const response = await ask(method)
        assert.equal(response.status, 500, `${method} ${name}`)
      }
    }
    assert.equal(noted.length, 0)
  })
  console.log(`${passed} checks passed`)
}

main().catch((error) => { process.stderr.write(`${error.stack}\n`); process.exitCode = 1 })
