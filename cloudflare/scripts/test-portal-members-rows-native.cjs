'use strict'
// What Contacts > Members costs the database: the real route on D1's own engine (Miniflare reports the rows D1 bills), in a shop with
// 5,000 customers and 500 website members. A page reads what it shows, not the shop.
// Run (under the native-tests lock): node scripts/test-portal-members-rows-native.cjs
const assert = require('node:assert/strict')
const path = require('node:path')
const { Miniflare } = require('miniflare')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')
const { SETUP, SWITCH } = require('./harness/telegram-signin-world.cjs')

const root = path.join(__dirname, '..')
const CUSTOMERS = 5000
const MEMBERS = 500
const TABLES = ['portal_accounts', 'portal_sessions', 'portal_member_events', 'customers', 'users', 'settings', 'audit_logs']

// The route itself; only the sign-in of staff is replaced, by one user who may edit contacts.
async function membersRoute() {
  const signedIn = { name: 'signed-in', setup(build) {
    build.onResolve({ filter: /lib\/auth$/ }, () => ({ path: 'auth', namespace: 'signed-in' }))
    build.onLoad({ filter: /.*/, namespace: 'signed-in' }, () => ({ contents: "export const requireAuth = async (c, next) => { c.set('user', { id: 1, username: 'sok', name: 'Sok', permissions: '{\"contacts\":true}' }); return next() }", loader: 'ts' }))
  } }
  const out = await require('esbuild').build({
    entryPoints: [path.join(root, 'src/routes/portalMembers.ts')], bundle: true, write: false, platform: 'node', format: 'cjs', target: 'es2022',
    conditions: ['workerd', 'worker', 'browser'], external: ['node:*', 'cloudflare:*'], logLevel: 'error', plugins: [signedIn],
  })
  const mod = { exports: {} }
  new Function('exports', 'require', 'module', out.outputFiles[0].text)(mod.exports, (name) => (name.startsWith('cloudflare:') ? {} : require(name)), mod)
  return mod.exports.default
}

function metered(database) {
  const cost = { calls: 0, rows_read: 0, rows_written: 0 }
  const inner = new Map()
  const add = ({ meta }) => { cost.rows_read += meta.rows_read; cost.rows_written += meta.rows_written }
  const note = async (answer) => { const result = await answer; cost.calls += 1; add(result); return result }
  const wrap = (statement) => {
    const wrapped = { bind: (...values) => wrap(statement.bind(...values)), all: () => note(statement.all()), run: () => note(statement.run()), first: async () => (await note(statement.all())).results[0] ?? null }
    inner.set(wrapped, statement)
    return wrapped
  }
  return { cost, prepare: (sql) => wrap(database.prepare(sql)), async batch(statements) { const results = await database.batch(statements.map((each) => inner.get(each))); cost.calls += 1; results.forEach(add); return results } }
}

async function main() {
  const route = await membersRoute()
  const mf = new Miniflare({ modules: true, script: '', d1Databases: ['DB'] })
  try {
    const database = await mf.getD1Database('DB')
    const schema = openDb(loadAll()).db.prepare(`SELECT sql FROM sqlite_master WHERE type IN ('table', 'index', 'trigger') AND sql IS NOT NULL AND tbl_name IN (${TABLES.map(() => '?').join(',')})
      AND (type != 'trigger' OR name = 'portal_accounts_close_clears_identity') ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, rowid`).all(...TABLES)
    await database.batch([database.prepare('PRAGMA defer_foreign_keys = on'), ...schema.map(({ sql }) => database.prepare(sql))])
    const phone = "'0' || CAST(12000000 + n AS TEXT)"
    const numbers = (many) => `WITH RECURSIVE counted(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM counted WHERE n < ${many})`
    await database.batch([
      `${numbers(CUSTOMERS)} INSERT INTO customers (id, name, phone, phone_normalized, membership_number) SELECT n, 'Customer ' || n, ${phone}, ${phone}, 'LC-' || n FROM counted`,
      // Every second member is linked to the customer with the same phone.
      `${numbers(MEMBERS)} INSERT INTO portal_accounts (id, name, phone, member_code, contact_id, status, link_version, telegram_user_id, telegram_verified_at, consent_version, consent_at, age_confirmed_at)
        SELECT n, 'Member ' || n, ${phone}, printf('W-0000-%04d', n), CASE WHEN n % 2 = 0 THEN n END, 'active', 0, 5550000 + n, '2026-12-20T03:00:00.000Z', 'v', '2026-12-20T03:00:00.000Z', '2026-12-20T03:00:00.000Z' FROM counted`,
      // A phone and a PC each.
      `${numbers(2 * MEMBERS)} INSERT INTO portal_sessions (account_id, token_hash, expires_at, created_at, last_seen_at)
        SELECT (n + 1) / 2, 'session-' || n, '2099-01-01T00:00:00.000Z', '2026-12-20T03:00:00.000Z', '2026-12-27T03:00:00.000Z' FROM counted`,
      `${numbers(5)} INSERT INTO portal_member_events (account_id, link_version, action, customer_after, user_id, created_at) SELECT 500, n, 'pause', 500, 1, '2026-12-21T03:00:00.000Z' FROM counted`,
      'UPDATE portal_accounts SET link_version = 5 WHERE id = 500',
      `INSERT INTO settings (key, value) VALUES ('${SWITCH}', 'true')`,
    ].map((sql) => database.prepare(sql)))

    const env = { ...SETUP, PLAN_TIER: 'paid', DB: null }
    const ask = async (url, body) => {
      env.DB = metered(database)
      const waits = []
      const answer = await route.request(url, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}, env, { waitUntil: (p) => waits.push(p), passThroughOnException() {} })
      const text = await answer.text()
      await Promise.all(waits)
      assert.equal(answer.status, 200, `${url}: ${text}`)
      return { ...env.DB.cost, json: JSON.parse(text) }
    }

    await ask('/') // the switch is read once per half minute; not part of what a page costs
    const table = {
      'the first page': await ask('/'),
      'the last page': await ask('/?page=10'),
      'not linked': await ask('/?state=unlinked'),
      'a search by phone': await ask('/?q=012000123'),
      'the history of one member': await ask('/500/history'),
      'pause one member': await ask('/499/actions', { action: 'pause', version: 0 }),
    }
    for (const [name, { calls, rows_read, rows_written }] of Object.entries(table)) console.log(`${name}: ${calls} calls, ${rows_read} rows read, ${rows_written} written`)
    const [first, last, unlinked, search, history, pause] = Object.values(table)
    assert.equal(first.json.items.length, 50)
    assert.equal(first.json.items.filter((each) => each.suggestions.length === 1).length, 25, 'half of the page has a proposal')
    assert.equal(unlinked.json.items.length, 50)
    assert.equal(search.json.items.length, 1)
    assert.equal(history.json.items.length, 5)
    assert.equal(first.json.items[0].lastSeenAt, '2026-12-27T03:00:00.000Z')
    assert.ok(first.calls <= 2 && first.rows_read <= 500, 'a page of 50 reads its members, their sessions, their customers and their proposals')
    for (const page of [last, unlinked, search]) assert.ok(page.rows_read <= 2 * MEMBERS + 500, 'at most the members once, never the customers of the shop')
    assert.ok(history.rows_read <= 50)
    assert.ok(pause.rows_read <= 60 && pause.rows_written <= 20)
    console.log('PASS Contacts > Members reads what it shows, not the shop')
  } finally { await mf.dispose() }
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
