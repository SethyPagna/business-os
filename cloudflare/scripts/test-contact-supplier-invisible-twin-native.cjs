'use strict'
// P1-1: two suppliers that differ only by characters the screen does not show are never folded together without being asked.
// A rename onto such a twin is refused like a customer's (409 merge_required) and changes nothing; any other edit of one
// of them is saved as typed. Plainly equal names still fold as before, and the rename preview answers what the save does.
// Real mounted Contacts route and the real preview on Miniflare D1 with every migration applied.
// Run (from cloudflare/): node scripts/test-contact-supplier-invisible-twin-native.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { build } = require('esbuild')
const { Miniflare, Log, LogLevel } = require('miniflare')
const { unstable_splitSqlQuery: split } = require('wrangler')

const root = path.resolve(__dirname, '..')
const entry = `import contacts from './src/routes/contacts.ts'
import { computeRenameImpact } from './src/lib/renameCascade.ts'
import { getDb } from './src/lib/db.ts'
export default { async fetch(request, env, ctx) {
  const url = new URL(request.url)
  if (url.pathname === '/preview') return Response.json(await computeRenameImpact(getDb(env), 'supplier', url.searchParams.get('from'), url.searchParams.get('to')))
  const waits = []
  const response = await contacts.fetch(request, env, { waitUntil: (p) => waits.push(p), passThroughOnException() {} })
  await Promise.allSettled(waits)
  return response
} }`
const fixtureAuth = {
  name: 'fixture-auth',
  setup(b) {
    b.onResolve({ filter: /lib\/auth$/ }, () => ({ path: 'auth', namespace: 'fixture' }))
    b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: "export const requireAuth=async(c,next)=>{c.set('user',{id:1,username:'staff1',role_code:'admin',permissions:JSON.stringify({all:true}),role_permissions:'{}'});return next()};", loader: 'ts' }))
  },
}

const ZWSP = '\u200B'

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

    const seed = async (id, name, notes = null) => db.prepare('INSERT INTO suppliers (id, name, notes) VALUES (?, ?, ?)').bind(id, name, notes).run()
    const row = async (id) => db.prepare('SELECT name, notes FROM suppliers WHERE id = ?').bind(id).first()
    const put = async (id, body) => {
      const r = await mf.dispatchFetch(`http://local/suppliers/${id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      const text = await r.text()
      let json = null
      try { json = JSON.parse(text) } catch { /* keep text */ }
      return { status: r.status, json, text }
    }
    const exists = async (from, to) => {
      const r = await mf.dispatchFetch(`http://local/preview?${new URLSearchParams({ from, to })}`)
      return (await r.json()).target_exists
    }

    const failed = []
    const check = async (label, fn) => {
      try {
        await fn()
        console.log(`PASS ${label}`)
      } catch (error) {
        failed.push(label)
        console.log(`FAIL ${label}: ${String(error.message).split('\n')[0]}`)
      }
    }

    await seed(101, 'Alpha Co')
    await seed(102, 'Beta Co', 'kept')
    const twin = `Alpha${ZWSP} Co`
    await check('preview: a hidden twin name is taken', async () => {
      assert.equal(await exists('Beta Co', twin), true)
    })
    await check('rename onto a hidden twin: asked first, nothing changed', async () => {
      for (const scope of ['carry', 'record_only']) {
        const r = await put(102, { name: twin, notes: 'typed', __rename_cascade: scope })
        assert.equal(r.status, 409, `${scope}: ${r.status} ${r.text.slice(0, 200)}`)
        assert.equal(r.json.code, 'merge_required')
        assert.equal(r.json.duplicate.id, 101)
        assert.deepEqual(await row(101), { name: 'Alpha Co', notes: null })
        assert.deepEqual(await row(102), { name: 'Beta Co', notes: 'kept' }, `${scope}: nothing changed`)
      }
    })

    await seed(201, 'Delta Co', 'first')
    await seed(202, `Delta${ZWSP} Co`, 'second')
    await check('notes edit of one of two hidden twins: saved, nothing merged', async () => {
      const edit = await put(202, { name: `Delta${ZWSP} Co`, notes: 'just typed', phone: '012 345 678' })
      assert.equal(edit.status, 200, edit.text.slice(0, 200))
      assert.equal(edit.json.id, 202, 'the edited record answers, not the other one')
      assert.equal((await row(202)).notes, 'just typed', 'the edit is stored')
      assert.deepEqual(await row(201), { name: 'Delta Co', notes: 'first' }, 'the other supplier is untouched')
    })

    await seed(301, `Gamma${ZWSP} Co`)
    await check('removing a hidden character from a name with no twin: saved', async () => {
      assert.equal(await exists(`Gamma${ZWSP} Co`, 'Gamma Co'), false, 'a record is not its own twin in the preview')
      const clean = await put(301, { name: 'Gamma Co', __rename_cascade: 'record_only' })
      assert.equal(clean.status, 200, clean.text.slice(0, 200))
      assert.equal((await row(301)).name, 'Gamma Co')
    })

    await seed(401, `Echo${ZWSP}`)
    await seed(402, 'Echo')
    await seed(403, 'ECHO')
    await check('plainly equal names fold as before, onto the plain one', async () => {
      const fold = await put(403, { name: 'ECHO', notes: 'typed' })
      assert.equal(fold.status, 200, fold.text.slice(0, 200))
      assert.equal(fold.json.id, 402)
      assert.equal(await row(403), null)
      assert.ok(await row(401), 'the hidden twin is left alone')
    })
    assert.deepEqual(failed, [], 'failed cases')
  } finally { await mf.dispose() }
}
main().catch((e) => { console.error(e); process.exit(1) })
