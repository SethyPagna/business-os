'use strict'
// GET /api/{customers,suppliers,delivery-contacts}/export: every row of a contact list, walked by id (6.0.3930). Before it, an export held only
// the rows of the page on screen. Real mounted Contacts route on Miniflare D1 with every migration applied; rows are D1's own meta.rows_read.
//
// Run (from cloudflare/): node scripts/test-contact-export-native.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { build } = require('esbuild')
const { Miniflare, Log, LogLevel } = require('miniflare')
const { unstable_splitSqlQuery: split } = require('wrangler')

const root = path.resolve(__dirname, '..')
const TOTAL = 1203
const KHMER = 'សុខ ចាន់'
const pad = (n, w) => String(n).padStart(w, '0')

const entry = `
import contacts from './src/routes/contacts.ts'
let rows = 0
globalThis[Symbol.for('business-os.request-metrics.v1')] = { d1Start() {}, cache() {}, d1Call(_wall, metas) { for (const meta of metas || []) rows += Number(meta?.rows_read) || 0 } }
export default { async fetch(request, env, ctx) {
  rows = 0
  const response = await contacts.fetch(request, env, ctx)
  const headers = new Headers(response.headers)
  headers.set('x-rows-read', String(rows))
  return new Response(response.body, { status: response.status, headers })
} }
`
const fixtureAuth = {
  name: 'fixture-auth',
  setup(b) {
    b.onResolve({ filter: /lib\/auth$/ }, () => ({ path: 'auth', namespace: 'fixture' }))
    b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: "export const requireAuth=async(c,next)=>{const permissions=c.req.header('x-test-permissions');if(!permissions)return c.json({error:'Unauthorized'},401);c.set('user',{id:7,username:'employee',role_code:'employee',permissions});return next()};", loader: 'ts' }))
  },
}

async function main() {
  const bundle = await build({ stdin: { resolveDir: root, loader: 'ts', contents: entry }, bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022', conditions: ['workerd', 'worker', 'browser'], external: ['node:*', 'cloudflare:*'], logLevel: 'error', plugins: [fixtureAuth] })
  const mf = new Miniflare({ modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-08-01', compatibilityFlags: ['nodejs_compat'], d1Databases: ['DB'], r2Buckets: ['ASSETS'], kvNamespaces: ['CACHE'], log: new Log(LogLevel.ERROR) })
  let failed = 0
  const check = async (name, fn) => { try { await fn(); console.log('PASS ' + name) } catch (error) { failed += 1; console.log('FAIL ' + name + '\n' + (error && error.stack || error)) } }
  try {
    const db = await mf.getD1Database('DB')
    const dir = path.join(root, 'migrations')
    const stmts = []
    for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.sql')).sort()) stmts.push(...split(fs.readFileSync(path.join(dir, name), 'utf8')).filter((s) => s.trim()))
    for (let i = 0; i < stmts.length; i += 100) await db.batch(stmts.slice(i, i + 100).map((s) => db.prepare(s)))
    for (const table of ['customers', 'suppliers', 'delivery_contacts']) await db.prepare(`DELETE FROM ${table}`).run()

    const genders = ['male', 'female', 'other', null]
    const inserts = []
    for (let i = 1; i <= TOTAL; i += 1) {
      inserts.push(db.prepare('INSERT INTO customers (id,name,phone,membership_number,email,gender,address,notes,is_anonymous,created_at) VALUES (?,?,?,?,?,?,?,?,0,?)')
        .bind(i, i === 7 ? KHMER : `Cust ${i}`, i % 10 === 0 ? null : `097${pad(i, 6)}`, `LC-${pad(i, 5)}`, `c${i}@example.test`, genders[i % 4], i % 3 === 0 ? `Street ${i}` : null, `note ${i}`, `${2025 + (i % 2)}-0${1 + (i % 9)}-15 03:00:00`))
    }
    for (let i = 0; i < inserts.length; i += 100) await db.batch(inserts.slice(i, i + 100))
    await db.prepare("INSERT INTO customers (id,name,is_anonymous) VALUES (9000,'Walk-in',1)").run() // never a customer of the list, so never in the file
    await db.batch([
      db.prepare("INSERT INTO suppliers (id,name,phone,email,company,contact_person,address,gender,notes) VALUES (1,'Acme','012000001','a@example.test','Acme Ltd','Dara','Road 1','male','n'), (2,'Beta',NULL,NULL,NULL,NULL,NULL,NULL,NULL)"),
      db.prepare("INSERT INTO delivery_contacts (id,name,phone,area,address,gender,notes) VALUES (1,'Rider','012000002','North','[]','female','n')"),
    ])

    const HOLDER = { contacts: true, contacts_suppliers: true }
    const call = async (url, permissions = HOLDER) => {
      const res = await mf.dispatchFetch('http://local' + url, permissions ? { headers: { 'x-test-permissions': JSON.stringify(permissions) } } : {})
      const text = await res.text()
      let body = null
      try { body = JSON.parse(text) } catch { body = text }
      return { status: res.status, body, rows: Number(res.headers.get('x-rows-read')) }
    }
    const walk = async (qs = '', during) => {
      const items = []
      let after = null
      let rows = 0
      let total = null
      let pages = 0
      do {
        const r = await call(`/customers/export?${qs}${after == null ? '' : `&after=${after}`}`)
        assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300))
        assert.deepEqual(Object.keys(r.body).sort(), ['items', 'next_after', 'total'])
        if (after == null) total = r.body.total
        else assert.equal(r.body.total, null)
        items.push(...r.body.items)
        rows += r.rows
        after = r.body.next_after
        pages += 1
        if (during && pages === 1) await during()
      } while (after != null && pages < 50)
      return { items, total, rows, pages }
    }

    await check('the walk gives every row once, ordered by id, with the columns the page exports', async () => {
      const all = await walk()
      assert.deepEqual([all.total, all.items.length, all.pages], [TOTAL, TOTAL, 3])
      assert.deepEqual(all.items.map((row) => row.id), Array.from({ length: TOTAL }, (_, i) => i + 1))
      assert.deepEqual(Object.keys(all.items[0]).sort(), ['address', 'created_at', 'email', 'gender', 'id', 'membership_number', 'name', 'notes', 'phone'])
      assert.equal(all.items[6].name, KHMER)
      assert.equal(all.items[9].phone, null)
      console.log(`     whole walk of ${TOTAL} customers: ${all.rows} rows read in ${all.pages} requests`)
      assert.ok(all.rows <= 2 * TOTAL + 20, `${all.rows} rows`)
      const small = await walk('limit=100')
      assert.deepEqual([small.items.length, small.pages], [TOTAL, 13])
    })

    await check('a row added during the walk with a higher id may appear, a deleted one is not repeated', async () => {
      const changed = await walk('limit=500', async () => {
        await db.prepare("INSERT INTO customers (id,name,is_anonymous) VALUES (5000,'Late',0)").run()
        await db.prepare('DELETE FROM customers WHERE id = 3').run()
        await db.prepare('DELETE FROM customers WHERE id = 900').run()
      })
      const ids = changed.items.map((row) => row.id)
      assert.equal(new Set(ids).size, ids.length)
      assert.ok(ids.includes(5000) && !ids.includes(900))
      assert.equal(ids.length, TOTAL, '1,203 read, one added, one removed before it was reached')
      await db.prepare('DELETE FROM customers WHERE id = 5000').run()
    })

    await check('filters give the rows and the total of the list', async () => {
      for (const qs of ['gender=male', 'gender=male,unspecified', 'year=2025', 'year=2026&month=2&gender=female', 'search=Cust%2011', 'search=097000001']) {
        const list = await call(`/customers?page=1&pageSize=200&${qs}`)
        const all = await walk(qs)
        assert.equal(all.total, list.body.total, qs)
        assert.equal(all.items.length, list.body.total, qs)
        assert.ok(list.body.total > 0 && list.body.total < TOTAL, `control: ${qs} narrows (${list.body.total})`)
      }
    })

    await check('suppliers and delivery contacts export their own columns', async () => {
      const suppliers = await call('/suppliers/export')
      assert.equal(suppliers.status, 200, JSON.stringify(suppliers.body))
      assert.deepEqual([suppliers.body.total, suppliers.body.next_after, suppliers.body.items.length], [2, null, 2])
      assert.deepEqual(Object.keys(suppliers.body.items[0]).sort(), ['address', 'company', 'contact_person', 'created_at', 'email', 'gender', 'id', 'name', 'notes', 'phone'])
      const delivery = await call('/delivery-contacts/export')
      assert.deepEqual(Object.keys(delivery.body.items[0]).sort(), ['address', 'area', 'created_at', 'gender', 'id', 'name', 'notes', 'phone'])
    })

    await check('rights: what the list asks and the contacts export right', async () => {
      for (const path of ['/customers', '/suppliers', '/delivery-contacts']) {
        for (const [who, permissions, status] of [
          ['signed out', null, 401], ['no contacts', { contacts_suppliers: true }, 403], ['export off', { ...HOLDER, 'contacts:export': false }, 403],
          // add and edit imply view (owner, 30 Sep), so view is off only with all three off
          ['view off', { ...HOLDER, 'contacts:view': false, 'contacts:add': false, 'contacts:edit': false }, 403], ['review tier', { ...HOLDER, contacts: 'review' }, 403],
        ]) assert.equal((await call(`${path}/export`, permissions)).status, status, `${path}: ${who}`)
      }
      assert.equal((await call('/suppliers/export', { contacts: true })).status, 403, 'suppliers need their own right')
      assert.equal((await call('/customers/export', { contacts: true })).status, 200)
    })

    await check('a bad after or limit is a 400, never a silent first page', async () => {
      for (const qs of ['after=abc', 'after=-1', 'after=1.5', 'after=', 'limit=0', 'limit=501', 'limit=abc', 'limit=', 'ids=5', 'ids=', `gender=${Array.from({ length: 51 }, (_, i) => `g${i}`).join(',')}`]) {
        assert.equal((await call(`/customers/export?${qs}`)).status, 400, qs)
      }
    })
  } finally {
    await mf.dispose()
  }
  if (failed) process.exit(1)
}

main().catch((error) => { console.error(error); process.exit(1) })
