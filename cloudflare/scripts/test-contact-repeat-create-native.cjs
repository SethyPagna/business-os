'use strict'
// R1-11: a repeated name-only create (second Save, lost answer, two requests at once) answers with the first contact instead of adding another.
// A same-named contact is never refused: another staff member, a later moment or different details still make a second one.
// Real mounted Contacts route on Miniflare D1 with every migration applied; D1 calls and rows read are counted around the real binding.
// Run (from cloudflare/): node scripts/test-contact-repeat-create-native.cjs
//   CSM_ROOT=<another cloudflare folder> COUNT_ONLY=1 prints the call counts of that source instead (the before/after proof).
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { build } = require('esbuild')
const { Miniflare, Log, LogLevel } = require('miniflare')
const { unstable_splitSqlQuery: split } = require('wrangler')

const root = process.env.CSM_ROOT || path.resolve(__dirname, '..')
const entry = `import contacts from './src/routes/contacts.ts'
export default { async fetch(request, env, ctx) {
  let calls = 0, rows = 0
  const seen = (result) => { rows += Number(result?.meta?.rows_read || 0); return result }
  const wrap = (statement) => ({
    real: statement,
    bind: (...values) => wrap(statement.bind(...values)),
    all: async () => { calls += 1; return seen(await statement.all()) },
    run: async () => { calls += 1; return seen(await statement.run()) },
    first: async (...args) => { calls += 1; return statement.first(...args) },
    raw: async (...args) => { calls += 1; return statement.raw(...args) },
  })
  const DB = {
    prepare: (sql) => wrap(env.DB.prepare(sql)),
    batch: async (list) => { calls += 1; const results = await env.DB.batch(list.map((s) => s.real)); results.forEach(seen); return results },
    exec: (sql) => env.DB.exec(sql),
  }
  const waits = []
  const response = await contacts.fetch(request, { ...env, DB }, { waitUntil: (p) => waits.push(p), passThroughOnException() {} })
  await Promise.allSettled(waits)
  const out = new Response(response.body, response)
  out.headers.set('x-d1-calls', String(calls))
  out.headers.set('x-d1-rows', String(rows))
  return out
} }`
const fixtureAuth = {
  name: 'fixture-auth',
  setup(b) {
    b.onResolve({ filter: /lib\/auth$/ }, () => ({ path: 'auth', namespace: 'fixture' }))
    b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: "export const requireAuth=async(c,next)=>{const id=Number(c.req.header('x-user')||1);c.set('user',{id,username:'staff'+id,role_code:'admin',permissions:JSON.stringify({all:true}),role_permissions:'{}'});return next()};", loader: 'ts' }))
  },
}

async function main() {
  const bundle = await build({ stdin: { resolveDir: root, loader: 'ts', contents: entry }, bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022', conditions: ['workerd', 'worker', 'browser'], external: ['node:*', 'cloudflare:*'], nodePaths: [path.resolve(__dirname, '..', 'node_modules')], logLevel: 'error', plugins: [fixtureAuth] })
  const mf = new Miniflare({ modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-08-01', compatibilityFlags: ['nodejs_compat'], d1Databases: ['DB'], r2Buckets: ['ASSETS'], kvNamespaces: ['CACHE'], log: new Log(LogLevel.NONE) })
  try {
    const db = await mf.getD1Database('DB')
    const dir = path.join(root, 'migrations')
    const stmts = []
    for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.sql')).sort()) {
      for (const sql of split(fs.readFileSync(path.join(dir, name), 'utf8')).filter((s) => s.trim())) {
        if (name === '0098_user_aliases.sql' && /^INSERT OR IGNORE INTO user_aliases/i.test(sql.trim())) continue
        stmts.push(sql)
      }
    }
    for (let i = 0; i < stmts.length; i += 100) await db.batch(stmts.slice(i, i + 100).map((s) => db.prepare(s)))
    for (const id of [1, 2]) await db.prepare('INSERT OR IGNORE INTO users (id, username, name, password) VALUES (?, ?, ?, ?)').bind(id, `staff${id}`, `Staff ${id}`, 'x').run()

    const send = async (url, body, user = 1) => {
      const r = await mf.dispatchFetch('http://local' + url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-user': String(user) }, body: JSON.stringify(body) })
      const text = await r.text()
      let json = null
      try { json = JSON.parse(text) } catch { /* keep text */ }
      return { status: r.status, json, text, calls: Number(r.headers.get('x-d1-calls')), rows: Number(r.headers.get('x-d1-rows')) }
    }
    const ok = async (url, body, user) => {
      const r = await send(url, body, user)
      assert.equal(r.status, 200, `${url} ${JSON.stringify(body)}: ${r.status} ${r.text.slice(0, 300)}`)
      return r.json
    }
    const kinds = [['customers', '/customers', 'customer'], ['suppliers', '/suppliers', 'supplier'], ['delivery_contacts', '/delivery-contacts', 'delivery_contact']]
    const countOf = async (table, like) => (await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE name LIKE ?`).bind(like).first()).n
    const audits = async (entity, id) => (await db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'create' AND entity = ? AND entity_id = ?").bind(entity, String(id)).first()).n
    const age = async (seconds) => { await db.prepare(`UPDATE audit_logs SET created_at = datetime(created_at, '-${seconds} seconds')`).run() }

    const counts = {}
    for (const [label, url, body] of [
      ['customer, no phone', '/customers', { name: 'Count One' }],
      ['customer, no phone, till', '/customers', { name: 'Count Two', source: 'pos' }],
      ['customer with phone', '/customers', { name: 'Count Three', phone: '011 700 001' }],
      ['supplier, no phone', '/suppliers', { name: 'Count Four' }],
      ['delivery contact, no phone', '/delivery-contacts', { name: 'Count Five' }],
    ]) {
      const r = await send(url, body)
      assert.equal(r.status, 200, `${label}: ${r.text.slice(0, 300)}`)
      counts[label] = { d1Calls: r.calls, rowsRead: r.rows }
    }
    console.log('COUNTS ' + JSON.stringify(counts))
    if (process.env.COUNT_ONLY) return

    for (const [table, url, entity] of kinds) {
      const first = await ok(url, { name: `Twice ${table}`, client_request_id: 'a_00000001' })
      const second = await ok(url, { name: `Twice ${table}`, client_request_id: 'a_00000002' })
      assert.equal(second.id, first.id, `${table}: the repeat answers with the first contact`)
      assert.deepEqual(Object.keys(second).sort(), Object.keys(first).sort(), `${table}: same answer shape`)
      assert.equal(await countOf(table, `Twice ${table}`), 1, `${table}: one row after two saves`)
      assert.equal(await audits(entity, first.id), 1, `${table}: one audit row`)

      const five = await Promise.all([1, 2, 3, 4, 5].map(() => ok(url, { name: `Five ${table}` })))
      assert.equal(new Set(five.map((row) => row.id)).size, 1, `${table}: five at once share one id`)
      assert.equal(await countOf(table, `Five ${table}`), 1, `${table}: one row after five at once`)
      assert.equal(await audits(entity, five[0].id), 1, `${table}: one audit row for five`)
      console.log(`PASS ${table}: twice and five at once make one row`)
    }

    const base = await ok('/customers', { name: 'Sokha Zed' })
    const spaced = await ok('/customers', { name: 'Sokha\u200B  Zed' })
    assert.equal(spaced.id, base.id, 'the same name with a zero-width space and a double space is the same save')
    const otherStaff = await ok('/customers', { name: 'Sokha Zed' }, 2)
    assert.notEqual(otherStaff.id, base.id, 'another staff member makes a second customer')
    assert.equal(await countOf('customers', 'Sokha%Zed'), 2)
    console.log('PASS another staff member: two rows')

    const early = await ok('/customers', { name: 'Later Person' })
    await age(5)
    assert.equal((await ok('/customers', { name: 'Later Person' })).id, early.id, '5 seconds later is still the repeat')
    // Longer than the forms' own 12 second timeout: a Save pressed again after "it failed" is still the same save.
    await age(20)
    assert.equal((await ok('/customers', { name: 'Later Person' })).id, early.id, '25 seconds later is still the repeat')
    await age(6)
    assert.notEqual((await ok('/customers', { name: 'Later Person' })).id, early.id, 'more than 30 seconds later is a second person')
    assert.equal(await countOf('customers', 'Later Person'), 2)
    console.log('PASS more than 30 seconds apart: two rows')

    const plain = await ok('/customers', { name: 'Detail Person' })
    const noted = await ok('/customers', { name: 'Detail Person', notes: 'the taller one' })
    assert.notEqual(noted.id, plain.id, 'different details are a different save')
    const numbered = await ok('/customers', { name: 'Detail Person', membership_number: 'LC-900001' })
    assert.ok(![plain.id, noted.id].includes(numbered.id), 'a typed membership number is a different save')
    const restored = await ok('/customers', { name: 'Detail Person', isUndoRestore: true })
    assert.ok(![plain.id, noted.id, numbered.id].includes(restored.id), 'an undo restore always writes its row')
    console.log('PASS different details, a typed number and an undo restore each write a row')

    // A field the second save does not send is empty, not "whatever the first one holds".
    for (const [url, extra] of [['/customers', { notes: 'has notes' }], ['/customers', { phone: '011 700 300', notes: 'has both' }], ['/delivery-contacts', { area: 'north' }]]) {
      const name = `Full ${url} ${Object.keys(extra).join(' ')}`
      const full = await ok(url, { name, ...extra })
      assert.notEqual((await ok(url, { name })).id, full.id, `${name}: a bare name is a different save`)
    }
    console.log('PASS a bare name never answers with a contact that holds more')

    const till = await ok('/customers', { name: 'Till Person', source: 'pos' })
    assert.equal((await ok('/customers', { name: 'Till Person', source: 'pos' })).id, till.id, 'till add repeats answer with the first')
    assert.equal(await audits('customer', till.id), 1)
    console.log('PASS till add: one row')

    await ok('/customers', { name: 'Phone Person', phone: '011 700 100' })
    const again = await send('/customers', { name: 'Phone Person', phone: '011 700 100' })
    assert.equal(again.status, 409, `with a phone the second save is still asked about: ${again.status}`)
    assert.equal(again.json.code, 'contact_duplicate_decision_required')
    const separate = await ok('/customers', { name: 'Phone Person', phone: '011 700 100', duplicateDecision: { action: 'create_separate', ...again.json.duplicateReview } })
    assert.ok(separate.id)
    assert.equal(await countOf('customers', 'Phone Person'), 2)
    console.log('PASS a contact with a phone behaves as before')

    // The write guard holds the name expression two subqueries deep; D1 refuses an expression tree over 100.
    await ok('/delivery-contacts', { name: 'Driver Twice', phone: '011 700 200' })
    const asked = await send('/delivery-contacts', { name: 'Driver Twice', phone: '011 700 200' })
    assert.equal(asked.status, 409, asked.text.slice(0, 200))
    await ok('/delivery-contacts', { name: 'Driver Twice', phone: '011 700 200', duplicateDecision: { action: 'create_separate', ...asked.json.duplicateReview } })
    assert.equal(await countOf('delivery_contacts', 'Driver Twice'), 2)
    console.log('PASS a second driver with a phone is written once the person says so')
  } finally { await mf.dispose() }
}
main().catch((e) => { console.error(e); process.exit(1) })
