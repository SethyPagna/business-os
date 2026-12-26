'use strict'
// A supplier save that folds into (or resolves to) a same-name supplier keeps what the person typed.
// Real mounted Contacts route and the real merge plan on Miniflare D1 with every migration applied.
// Run (from cloudflare/): node scripts/test-contact-supplier-typed-merge-native.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { build } = require('esbuild')
const { Miniflare, Log, LogLevel } = require('miniflare')
const { unstable_splitSqlQuery: split } = require('wrangler')

const root = path.resolve(__dirname, '..')
// Counts D1 statements (a batch counts each one) and can change a row between the route's reads and its first batch.
const entry = `import contacts from './src/routes/contacts.ts'
function watch(db, stats, race) {
  const real = new WeakMap()
  const wrap = (s) => {
    const w = {
      bind: (...a) => wrap(s.bind(...a)),
      first: (...a) => { stats.n++; return s.first(...a) },
      all: (...a) => { stats.n++; return s.all(...a) },
      run: (...a) => { stats.n++; return s.run(...a) },
      raw: (...a) => { stats.n++; return s.raw(...a) },
    }
    real.set(w, s)
    return w
  }
  return {
    prepare: (q) => wrap(db.prepare(q)),
    batch: async (list) => {
      if (race.sql) { const sql = race.sql; race.sql = ''; await db.prepare(sql).run() }
      stats.n += list.length
      return db.batch(list.map((x) => real.get(x)))
    },
    exec: (q) => db.exec(q),
  }
}
export default { async fetch(request, env, ctx) {
  const stats = { n: 0 }
  const race = { sql: decodeURIComponent(request.headers.get('x-race') || '') }
  const waits = []
  const response = await contacts.fetch(request, { ...env, DB: watch(env.DB, stats, race) }, { waitUntil: (p) => waits.push(p), passThroughOnException() {} })
  await Promise.allSettled(waits)
  const out = new Response(response.body, response)
  out.headers.set('x-statements', String(stats.n))
  return out
} }`
const fixtureAuth = {
  name: 'fixture-auth',
  setup(b) {
    b.onResolve({ filter: /lib\/auth$/ }, () => ({ path: 'auth', namespace: 'fixture' }))
    b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: "export const requireAuth=async(c,next)=>{const p=c.req.header('x-perms');c.set('user',p?{id:2,username:'staff2',role_code:'staff',permissions:decodeURIComponent(p),role_permissions:'{}'}:{id:1,username:'staff1',role_code:'admin',permissions:JSON.stringify({all:true}),role_permissions:'{}'});return next()};", loader: 'ts' }))
  },
}

const options = (...list) => JSON.stringify(list.map((o) => ({ label: null, name: null, phone: null, email: null, address: null, area: null, ...o })))
const phonesOf = (row) => [...new Set([row.phone, ...JSON.parse(row.address || '[]').map((o) => o.phone)].filter(Boolean))]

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
    await db.prepare("INSERT OR IGNORE INTO users (id, username, name, password) VALUES (1, 'staff1', 'Staff 1', 'x')").run()
    await db.prepare("INSERT OR IGNORE INTO users (id, username, name, password) VALUES (2, 'staff2', 'Staff 2', 'x')").run()

    const OLD = '2026-01-01 00:00:00'
    const seed = async (id, name, f = {}) => db.prepare('INSERT INTO suppliers (id, name, phone, address, notes, company, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(id, name, f.phone ?? null, f.address ?? null, f.notes ?? null, f.company ?? null, OLD).run()
    const row = async (id) => db.prepare('SELECT * FROM suppliers WHERE id = ?').bind(id).first()
    const mergeAudits = async (id) => (await db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'merge' AND entity = 'supplier' AND entity_id = ?").bind(String(id)).first()).n
    const send = async (method, url, body, headers = {}) => {
      const r = await mf.dispatchFetch(`http://local${url}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
      const text = await r.text()
      let json = null
      try { json = JSON.parse(text) } catch { /* keep text */ }
      return { status: r.status, json, text, statements: Number(r.headers.get('x-statements')) }
    }
    const put = (id, body, headers) => send('PUT', `/suppliers/${id}`, body, headers)
    const post = (body, headers) => send('POST', '/suppliers', body, headers)
    const review = { 'x-perms': encodeURIComponent(JSON.stringify({ contacts: 'review', contacts_suppliers: true })) }

    const failed = []
    const check = async (label, fn) => {
      try {
        await fn()
        console.log(`PASS ${label}`)
      } catch (error) {
        failed.push(label)
        console.log(`FAIL ${label}: ${String(error.message).split('\n').slice(0, 3).join(' | ')}`)
      }
    }

    await check('edit: typed phone, note and address survive the merge; kept phones stay', async () => {
      await seed(11, 'Lotus Co', { phone: '011 111 111', address: options({ phone: '011 111 111', address: 'Old road' }), notes: 'kept note', company: 'Kept Ltd' })
      await seed(12, 'lotus co', { phone: '012 222 222', address: options({ phone: '012 222 222' }) })
      const r = await put(12, { name: 'lotus co', phone: '015333333', address: options({ phone: '015333333', address: 'New road' }), notes: 'typed note', company: '', email: '', updated_at: OLD })
      assert.equal(r.status, 200, r.text.slice(0, 300))
      console.log(`  statements for the merging edit: ${r.statements}`)
      assert.ok(r.statements <= 50)
      assert.equal(await row(12), null)
      const kept = await row(11)
      assert.equal(kept.notes, 'typed note\nkept note', 'the typed note first, and the note that was there stays')
      assert.equal(kept.phone, '015 333 333')
      assert.equal(kept.company, 'Kept Ltd', 'an untouched field stays')
      const list = JSON.parse(kept.address)
      assert.equal(list[0].phone, '015 333 333')
      assert.equal(list[0].address, 'New road')
      assert.deepEqual(phonesOf(kept).sort(), ['011 111 111', '012 222 222', '015 333 333'])
      assert.ok(list.some((o) => o.address === 'Old road'))
    })

    await check('edit: the answer says it merged, with the ids and the operation', async () => {
      await seed(21, 'Orchid Co')
      await seed(22, 'Orchid Co', { notes: 'old' })
      const r = await put(22, { name: 'Orchid Co', notes: 'typed', updated_at: OLD })
      assert.equal(r.json.id, 21)
      assert.equal(r.json.merged.keptId, 21)
      assert.equal(r.json.merged.mergedId, 22)
      assert.equal(r.json.merged.name, 'Orchid Co')
      const details = JSON.parse((await db.prepare("SELECT details FROM audit_logs WHERE action='merge' AND entity_id='21'").first()).details)
      assert.equal(r.json.merged.operationId, details.operationId)
    })

    await check('edit: an untouched field does not overwrite the kept record with an older value', async () => {
      await seed(31, 'Iris Co', { notes: 'new on kept', company: 'Kept', phone: '011 444 444', address: 'Plain street' })
      await seed(32, 'Iris Co', { notes: 'old on merged', company: 'Older' })
      const r = await put(32, { name: 'Iris Co', notes: 'old on merged', company: 'Older', email: '', gender: '', updated_at: OLD })
      assert.equal(r.status, 200, r.text.slice(0, 300))
      const kept = await row(31)
      assert.equal(kept.notes, 'new on kept\nold on merged', 'a note nobody changed is not lost with the record it was on')
      assert.equal(kept.company, 'Kept')
      assert.equal(kept.address, 'Plain street', 'bytes of an address nothing was added to stay')
    })

    await check('edit: a rename onto a same-name supplier keeps both notes', async () => {
      await seed(35, 'Aster Co', { notes: 'closed on Sunday\ncall first' })
      await seed(36, 'Aster Trading', { notes: 'pays in 30 days\ncall first' })
      const r = await put(36, { name: 'Aster Co', notes: 'pays in 30 days\ncall first', company: '', email: '', updated_at: OLD, __rename_cascade: 'carry' })
      assert.equal(r.status, 200, r.text.slice(0, 300))
      assert.equal((await row(35)).notes, 'closed on Sunday\ncall first\npays in 30 days')
    })

    await check('edit: a cleared field does not wipe the kept value or bring the old one back', async () => {
      await seed(41, 'Poppy Co', { notes: 'kept' })
      await seed(42, 'Poppy Co', { notes: 'mine', company: 'Gone' })
      await put(42, { name: 'Poppy Co', notes: '', company: '', updated_at: OLD })
      const kept = await row(41)
      assert.equal(kept.notes, 'kept')
      assert.equal(kept.company, null)
    })

    await check('edit: more than three contact options keep every number (in notes)', async () => {
      await seed(51, 'Tulip Co', { phone: '011 000 001', address: options({ phone: '011 000 001' }, { phone: '011 000 002' }, { phone: '011 000 003' }), notes: 'n' })
      await seed(52, 'Tulip Co', { phone: '012 000 004' })
      await put(52, { name: 'Tulip Co', address: options({ phone: '015 000 005' }), updated_at: OLD })
      const kept = await row(51)
      const list = JSON.parse(kept.address)
      assert.equal(list.length, 3)
      assert.equal(list[0].phone, '015 000 005')
      for (const phone of ['011 000 001', '011 000 002', '011 000 003', '012 000 004', '015 000 005']) {
        assert.ok(`${kept.address}\n${kept.notes}`.includes(phone), `${phone} is kept`)
      }
    })

    await check('edit: a typed phone of a third supplier is still refused', async () => {
      await seed(61, 'Aster Co')
      await seed(62, 'Aster Co')
      await seed(63, 'Other Co', { phone: '011 555 555' })
      const r = await put(62, { name: 'Aster Co', phone: '011 555 555', updated_at: OLD })
      assert.equal(r.status, 409, r.text.slice(0, 200))
      assert.ok(await row(62))
    })

    await check('edit: a stale page is refused, not merged', async () => {
      await seed(71, 'Daisy Co')
      await seed(72, 'Daisy Co', { notes: 'current' })
      const r = await put(72, { name: 'Daisy Co', notes: 'typed', updated_at: '2025-12-01 00:00:00' })
      assert.equal(r.status, 409)
      assert.equal(r.json.code, 'write_conflict')
      assert.equal((await row(72)).notes, 'current')
      assert.equal(await mergeAudits(71), 0)
    })

    await check('edit: a change between the read and the batch is a refusal, not a 500', async () => {
      await seed(81, 'Lily Co')
      await seed(82, 'Lily Co', { notes: 'current' })
      const r = await put(82, { name: 'Lily Co', notes: 'typed', updated_at: OLD }, { 'x-race': encodeURIComponent("UPDATE suppliers SET notes = 'other', updated_at = '2026-02-02 00:00:00' WHERE id = 81") })
      assert.equal(r.status, 409, `${r.status} ${r.text.slice(0, 200)}`)
      assert.equal(r.json.code, 'write_conflict')
      assert.equal((await row(81)).notes, 'other')
      assert.equal((await row(82)).notes, 'current')
    })

    await check('edit: two fast saves give one merge', async () => {
      await seed(91, 'Peony Co')
      await seed(92, 'Peony Co')
      const body = { name: 'Peony Co', notes: 'typed', updated_at: OLD }
      const both = await Promise.all([put(92, body), put(92, body)])
      const codes = both.map((r) => r.status).sort()
      assert.equal(codes[0], 200, both.map((r) => r.text.slice(0, 150)).join(' / '))
      assert.ok([404, 409].includes(codes[1]), `second save: ${codes[1]}`)
      assert.equal(await mergeAudits(91), 1)
    })

    await check('edit: a review account changes nothing it may not', async () => {
      await seed(101, 'Jasmine Co', { notes: 'kept', company: 'Kept', phone: '011 666 666' })
      await seed(102, 'Jasmine Co', { notes: 'merged' })
      const r = await put(102, { name: 'Jasmine Co', notes: 'typed', company: 'Typed', phone: '015 777 777', address: options({ phone: '015 777 777' }), updated_at: OLD }, review)
      assert.equal(r.status, 200, r.text.slice(0, 200))
      assert.equal(r.json.partial, true)
      const kept = await row(101)
      assert.equal(kept.notes, 'kept\nmerged', 'the stored note moves with the merge; what this account typed does not')
      assert.equal(kept.company, 'Kept')
      assert.equal(kept.phone, '011 666 666')
      assert.ok(!String(kept.address).includes('777'))
    })

    await check('add: typed details of an existing name are added to that supplier', async () => {
      await seed(111, 'Violet Co', { phone: '011 888 888', notes: 'before', company: 'Kept' })
      const r = await post({ name: 'violet co', phone: '015 999 999', address: options({ phone: '015 999 999', address: 'Typed road' }), notes: 'typed', company: '', email: '' })
      assert.equal(r.status, 200, r.text.slice(0, 200))
      console.log(`  statements for the resolving add: ${r.statements}`)
      assert.equal(r.json.id, 111)
      assert.equal(r.json.existing.changed, true)
      const kept = await row(111)
      assert.equal(kept.name, 'Violet Co')
      assert.equal(kept.notes, 'typed\nbefore', 'the note that was there stays')
      assert.equal(kept.company, 'Kept')
      assert.equal(kept.phone, '015 999 999')
      assert.deepEqual(phonesOf(kept).sort(), ['011 888 888', '015 999 999'])
      assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action='update' AND entity='supplier' AND entity_id='111'").first()).n, 1)
    })

    await check('add: a typed note never erases the note that is there, and a repeat adds nothing', async () => {
      await seed(97, 'Fern Co', { notes: 'pays in 30 days\ncloses on Sunday' })
      for (let i = 0; i < 2; i++) assert.equal((await post({ name: 'Fern Co', notes: 'call first\ncloses on Sunday' })).status, 200)
      assert.equal((await row(97)).notes, 'call first\ncloses on Sunday\npays in 30 days')
    })
    await check('add: nothing new typed changes nothing and says it exists', async () => {
      await seed(121, 'Clover Co', { notes: 'n' })
      const r = await post({ name: 'Clover Co', phone: '', notes: '' })
      assert.equal(r.json.id, 121)
      assert.equal(r.json.existing.changed, false)
      assert.equal((await row(121)).updated_at, OLD)
    })

    await check('add: without edit access, or replayed by undo, the existing supplier is left as it is', async () => {
      await seed(131, 'Laurel Co', { notes: 'n' })
      for (const [body, headers] of [[{ name: 'Laurel Co', notes: 'typed' }, review], [{ name: 'Laurel Co', notes: 'typed', isUndoRestore: true }, {}]]) {
        const r = await post(body, headers)
        assert.equal(r.status, 200, r.text.slice(0, 200))
        assert.equal(r.json.existing.changed, false)
        assert.equal((await row(131)).notes, 'n')
      }
    })

    await check('add: a change between the read and the write is refused', async () => {
      await seed(141, 'Maple Co', { notes: 'n' })
      const r = await post({ name: 'Maple Co', notes: 'typed' }, { 'x-race': encodeURIComponent("UPDATE suppliers SET notes = 'other' WHERE id = 141") })
      assert.equal(r.status, 409, `${r.status} ${r.text.slice(0, 200)}`)
      assert.equal((await row(141)).notes, 'other')
    })

    assert.deepEqual(failed, [], 'failed cases')
  } finally { await mf.dispose() }
}
main().catch((e) => { console.error(e); process.exit(1) })
