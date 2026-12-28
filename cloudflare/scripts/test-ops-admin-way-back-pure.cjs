'use strict'
// The way back for a locked-out administrator: ops/scripts/admin-way-back.mjs (makes the link on the owner's computer)
// and ops/scripts/ops-admin-way-back.mjs (the admin-way-back task of .github/workflows/ops.yml), against every migration in
// SQLite, with the REAL lib/verification.ts and routes/auth.ts using the link afterwards. The job's D1 is a fake that runs
// each command as one transaction, as D1 does.
//
// Run: node scripts/test-ops-admin-way-back-pure.cjs
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const ts = require('typescript')
const { createAuthHarness } = require('./harness/load_auth_route.cjs')

const ROOT = path.resolve(__dirname, '..', '..')
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8').replace(/\r\n/g, '\n')
const load = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href)
const squeeze = (text) => text.replace(/\s+/g, ' ').trim()

function loadTs(rel, stubs = {}) {
  const file = path.join(ROOT, rel)
  const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }, fileName: file })
  const mod = { exports: {} }
  new Function('exports', 'require', 'module', outputText)(mod.exports, (id) => (Object.prototype.hasOwnProperty.call(stubs, id) ? stubs[id] : require(id)), mod)
  return mod.exports
}

let passed = 0
async function check(name, fn) {
  try {
    await fn()
    passed += 1
  } catch (err) {
    process.exitCode = 1
    console.error(`FAIL ${name}\n  ${err && err.message ? err.message.split('\n').join('\n  ') : err}`)
  }
}

const CONTEXT = { runId: '18112233445', commit: 'c5b28762c5b28762c5b28762c5b28762c5b28762' }
// Distinctive, so a leak into the public log cannot hide inside another number or word.
const OWNER = 90817
const SECOND = 90818
const CASHIER = 90819
const NAMES = ['zelda-owner', 'Zelda Ownerperson', 'zelda@shop.test', 'quinn-second', 'Quinn Secondperson', 'milo-cashier', 'Milo Cashierperson']
const OLD_PASSWORD = 'old-password-1'
const NEW_PASSWORD = 'a fresh long pass 77'

function splitStatements(guard, sql) {
  const out = []
  let current = ''
  for (const part of guard.scanSql(sql)) {
    if (part.type !== 'code') { current += part.type === 'string' || part.type === 'ident' ? part.text : ' '; continue }
    const pieces = part.text.split(';')
    current += pieces[0]
    for (const piece of pieces.slice(1)) { out.push(current.trim()); current = piece }
  }
  out.push(current.trim())
  return out.filter(Boolean)
}

function fakeD1(guard, h, { beforeWrite } = {}) {
  const calls = []
  const sqlite = h.raw.db
  const d1 = async (sql) => {
    calls.push(sql)
    const statements = splitStatements(guard, sql)
    if (statements.length > 1 && beforeWrite) await beforeWrite(sql)
    const sets = []
    sqlite.exec('BEGIN')
    try {
      for (const statement of statements) {
        const start = sqlite.prepare('SELECT total_changes() AS n').get().n
        const results = sqlite.prepare(statement).all().map((row) => ({ ...row }))
        const changes = sqlite.prepare('SELECT total_changes() AS n').get().n - start
        sets.push({ results, success: true, meta: { changes, rows_written: changes, rows_read: results.length, duration: 0.1 } })
      }
      sqlite.exec('COMMIT')
    } catch (err) {
      sqlite.exec('ROLLBACK')
      return { code: 1, stdout: JSON.stringify({ error: { text: String(err.message) } }), stderr: '', timedOut: false }
    }
    return { code: 0, stdout: JSON.stringify(sets), stderr: '', timedOut: false }
  }
  return { d1, calls }
}

async function main() {
  const mod = await load('ops/scripts/ops-admin-way-back.mjs')
  const maker = await load('ops/scripts/admin-way-back.mjs')
  const common = await load('ops/scripts/ops-common.mjs')
  const guard = await load('ops/scripts/ops-sql-guard.mjs')
  const d1export = await load('ops/scripts/ops-d1-export.mjs')
  const permissions = loadTs('cloudflare/src/lib/permissions.ts')
  const rateLimit = loadTs('cloudflare/src/lib/rateLimit.ts', { './db': { getDb() { throw new Error('no db') } } })

  // The app: real routes/auth.ts and real lib/verification.ts over one database. Applying every migration is slow, so one
  // database is built and emptied for each case.
  let h = null
  const getDb = () => {
    const raw = h.raw
    return { prepare: (sql) => { const s = raw.prepare(sql); return { get: async (p) => s.get(p), all: async (p) => s.all(p), run: async (p) => { const i = s.run(p); return { changes: i.meta.changes } } } }, batch: (items) => raw.batch(items) }
  }
  const verification = loadTs('cloudflare/src/lib/verification.ts', { './db': { getDb }, './rateLimit': rateLimit })
  h = createAuthHarness({ overrides: { '../lib/verification': verification } })
  h.verification = verification
  h.raw.db.exec("INSERT INTO roles (name, code, permissions) SELECT 'Administrator', 'admin', '{\"all\":true}' WHERE NOT EXISTS (SELECT 1 FROM roles WHERE code = 'admin')")
  const ROLES = h.raw.db.prepare('SELECT * FROM roles').all()

  function world({ admins = 1 } = {}) {
    const sqlite = h.raw.db
    for (const table of ['users', 'roles', 'verification_codes', 'user_sessions', 'audit_logs', 'login_lockouts', 'rate_limit_events']) sqlite.exec(`DELETE FROM ${table}`)
    sqlite.exec("DELETE FROM system_flags WHERE key = 'maintenance'")
    sqlite.exec("DELETE FROM system_flags WHERE key = 'stock_transaction_permit'")
    for (const role of ROLES) {
      const columns = Object.keys(role)
      sqlite.prepare(`INSERT INTO roles (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...columns.map((c) => role[c]))
    }
    h.audits.length = 0
    h.cacheKv.store.clear()
    if (admins >= 1) h.addUser({ id: OWNER, username: NAMES[0], name: NAMES[1], email: NAMES[2], password: OLD_PASSWORD, roleCode: 'admin', otpSecret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' })
    if (admins >= 2) h.addUser({ id: SECOND, username: NAMES[3], name: NAMES[4], password: OLD_PASSWORD, roleCode: 'admin' })
    h.addUser({ id: CASHIER, username: NAMES[5], name: NAMES[6], password: OLD_PASSWORD, permissions: '{"pos":true}' })
    for (const id of [OWNER, SECOND, CASHIER]) {
      sqlite.prepare("INSERT INTO user_sessions (user_id, token_hash, expires_at) VALUES (?, ?, '2099-01-01 00:00:00')").run(id, `hash-${id}`)
    }
    return h
  }
  const rows = (h, sql) => h.raw.db.prepare(sql).all().map((row) => ({ ...row }))
  const links = (h) => rows(h, 'SELECT * FROM verification_codes ORDER BY id')
  const audits = (h) => rows(h, "SELECT * FROM audit_logs WHERE user_name = 'ops:admin-way-back' ORDER BY id")
  const snapshot = (h) => JSON.stringify({
    users: rows(h, 'SELECT * FROM users ORDER BY id'), links: links(h),
    sessions: rows(h, 'SELECT * FROM user_sessions ORDER BY id'), audit: rows(h, 'SELECT * FROM audit_logs ORDER BY id'),
  })
  const liveSessions = (h, id) => rows(h, `SELECT id FROM user_sessions WHERE user_id = ${id} AND revoked_at IS NULL`).length

  const make = () => {
    const { link, fingerprint } = maker.makeWayBack('https://admin.example.test')
    return { link, fingerprint, token: new URLSearchParams(new URL(link).hash.slice(1)).get('access_token') }
  }
  const inputsFor = (way, extra = {}) => ({ fingerprint: way.fingerprint, adminId: '', twoStep: 'keep', ...extra })
  const run = (h, rawInputs, { apply = true, fake = fakeD1(guard, h), now } = {}) => mod.runTask({ apply, rawInputs, d1: fake.d1, context: CONTEXT, ...(now ? { now } : {}) })
  const ok = (result) => assert.equal(result.ok, true, `${result.report.problems.join(',')} ${JSON.stringify(result.report.write)}`)
  const refused = (result, code) => {
    assert.equal(result.ok, false)
    assert.ok(result.report.problems.includes(code), `want ${code}, got ${result.report.problems.join(',')}`)
  }
  const complete = (h, token) => h.request('/password-reset/complete', 'POST', { accessToken: token, newPassword: NEW_PASSWORD })
  const passwordOf = (h, id) => h.userRow(id).password
  const publicText = (result) => result.lines.map(([template, values]) => common.formatPublic(template, values)).join('\n')

  // ------------------------------------------------------ the link maker

  await check('the link has the shape the sign-in page opens, and the fingerprint is the SHA-256 of its token', () => {
    const way = make()
    assert.match(way.link, /^https:\/\/admin\.example\.test\/#access_token=[A-Za-z0-9_-]{43}&type=recovery$/)
    assert.match(way.fingerprint, /^[0-9a-f]{64}$/)
    assert.equal(way.fingerprint, crypto.createHash('sha256').update(way.token).digest('hex'))
    assert.notEqual(make().token, way.token)
    const login = read('frontend', 'src', 'components', 'auth', 'Login.tsx')
    assert.ok(login.includes("hash.get('access_token')") && login.includes("tokenType === 'recovery' && accessToken"))
  })

  await check('the address: https admin host or this computer only, with no path, query, hash, sign-in name or odd spelling', () => {
    for (const [given, want] of [
      ['https://admin.example.com', 'https://admin.example.com'],
      ['https://admin.example.com/', 'https://admin.example.com'],
      ['https://ADMIN.Example.com', 'https://admin.example.com'],
      ['https://admin.example.com:8443', 'https://admin.example.com:8443'],
      ['http://localhost:5173', 'http://localhost:5173'],
      ['http://127.0.0.1:8787/', 'http://127.0.0.1:8787'],
      ['http://[::1]:8787', 'http://[::1]:8787'],
    ]) assert.equal(maker.adminOrigin(given), want, given)
    for (const given of [
      'http://admin.example.com', 'https://example.com', 'https://shop.workers.dev', 'admin.example.com', '//admin.example.com', 'ftp://admin.example.com',
      'https://admin.example.com/login', 'https://admin.example.com//', 'https://admin.example.com/?a=1', 'https://admin.example.com?', 'https://admin.example.com#',
      'https://admin.example.com/#x', 'https://admin.example.com@evil.test', 'https://user:pw@admin.example.com', 'https://admin.example.com\\@evil.test',
      ' https://admin.example.com', 'https://admin.example.com\n', 'https://admin.еxample.com', 'https://admin.example.com:99999', 'https://admin..com',
      'http://localhost.evil.test', 'http://127.0.0.1.evil.test', 'javascript:alert(1)', '', undefined,
    ]) assert.equal(maker.adminOrigin(given), null, JSON.stringify(given))
  })

  await check('the maker prints the link and fingerprint once, prints no token when it refuses, and writes no file', () => {
    const out = []
    assert.equal(maker.run(['https://admin.example.test'], (l) => out.push(l)), 0)
    assert.equal(out.filter((l) => l.startsWith('https://admin.example.test/#access_token=')).length, 1)
    assert.equal(out.filter((l) => /^[0-9a-f]{64}$/.test(l)).length, 1)
    for (const args of [[], ['http://admin.example.test'], ['https://admin.example.test', 'extra']]) {
      const lines = []
      assert.equal(maker.run(args, (l) => lines.push(l)), 1)
      assert.ok(!lines.join('\n').includes('access_token'))
    }
    const source = read('ops', 'scripts', 'admin-way-back.mjs')
    assert.ok(!/node:fs|fetch\(|node:http|child_process|writeFile/.test(source))
    assert.deepEqual([...source.matchAll(/from '([^']+)'/g)].map((m) => m[1]).sort(), ['./ops-common.mjs', 'node:crypto'])
  })

  // ------------------------------------------------------ inputs

  await check('a fingerprint with capitals, spaces or the wrong length, a bad id or a bad two_step is refused before D1 is touched', async () => {
    const h = world()
    const way = make()
    const good = way.fingerprint
    const bad = [
      [{ fingerprint: good.toUpperCase() }, 'fingerprint-invalid'], [{ fingerprint: ` ${good}` }, 'fingerprint-invalid'],
      [{ fingerprint: `${good}\n` }, 'fingerprint-invalid'], [{ fingerprint: good.slice(1) }, 'fingerprint-invalid'],
      [{ fingerprint: `${good}a` }, 'fingerprint-invalid'], [{ fingerprint: '' }, 'fingerprint-invalid'],
      [{ fingerprint: way.link }, 'fingerprint-invalid'], [{ fingerprint: `' OR 1=1 --${good}`.slice(0, 64) }, 'fingerprint-invalid'],
      [{ fingerprint: 5 }, 'fingerprint-invalid'],
      [{ adminId: '0' }, 'admin-id-invalid'], [{ adminId: '-1' }, 'admin-id-invalid'], [{ adminId: '1 OR 1=1' }, 'admin-id-invalid'],
      [{ adminId: ` ${OWNER}` }, 'admin-id-invalid'], [{ adminId: '$(Get-Date)' }, 'admin-id-invalid'],
      [{ twoStep: 'off' }, 'two-step-invalid'], [{ twoStep: 'TURN-OFF' }, 'two-step-invalid'],
    ]
    for (const [extra, code] of bad) {
      const fake = fakeD1(guard, h)
      const result = await run(h, inputsFor(way, extra), { fake })
      refused(result, code)
      assert.equal(fake.calls.length, 0, JSON.stringify(extra))
      assert.ok(!publicText(result).includes(way.token) && !JSON.stringify(result.report).includes(way.token))
    }
    const fake = fakeD1(guard, h)
    refused(await run(h, undefined, { fake }), 'fingerprint-invalid')
    assert.equal(fake.calls.length, 0)
  })

  await check('the inputs come from the event payload; a payload without them uses the workflow defaults', () => {
    const file = path.join(__dirname, `.admin-way-back-event-${process.pid}.json`)
    try {
      fs.writeFileSync(file, JSON.stringify({ inputs: { fingerprint: 'f', admin_id: '7', two_step: 'turn-off' } }))
      assert.deepEqual(mod.readInputs(file), { fingerprint: 'f', adminId: '7', twoStep: 'turn-off' })
      fs.writeFileSync(file, JSON.stringify({ inputs: {} }))
      assert.deepEqual(mod.readInputs(file), { fingerprint: '', adminId: '', twoStep: 'keep' })
    } finally {
      fs.rmSync(file, { force: true })
    }
    assert.throws(() => mod.readInputs(file), (e) => e.code === 'input-missing')
  })

  // ------------------------------------------------------ the whole way back

  await check('a dry run reads and writes nothing', async () => {
    const h = world()
    const before = snapshot(h)
    const fake = fakeD1(guard, h)
    const result = await run(h, inputsFor(make(), { twoStep: 'turn-off' }), { apply: false, fake })
    ok(result)
    assert.equal(snapshot(h), before)
    assert.ok(fake.calls.every((sql) => /^SELECT /.test(sql) && splitStatements(guard, sql).length === 1))
    assert.equal(fake.calls.length, 2)
  })

  await check('apply, then the link sets a new password once and only once, for the chosen account only', async () => {
    const h = world()
    const way = make()
    const others = passwordOf(h, CASHIER)
    const before = passwordOf(h, OWNER)
    ok(await run(h, inputsFor(way)))
    const [row] = links(h)
    assert.equal(links(h).length, 1)
    assert.deepEqual([row.user_id, row.purpose, row.code_hash, row.target, row.max_attempts, row.attempts, row.requester_ip, row.consumed_at],
      [OWNER, 'password_reset_link', way.fingerprint, 'ops', 1, 0, null, null])
    const first = await complete(h, way.token)
    assert.equal(first.status, 200, JSON.stringify(first.body))
    assert.equal(first.body.username, NAMES[0])
    assert.notEqual(passwordOf(h, OWNER), before)
    assert.equal(passwordOf(h, CASHIER), others)
    assert.equal(liveSessions(h, OWNER), 0, 'the Worker signs the account out')
    assert.equal(liveSessions(h, CASHIER), 1)
    assert.ok(h.audits.some((a) => a[3] === 'password_reset'), 'the Worker writes its own history line')
    const second = await complete(h, way.token)
    assert.equal(second.status, 400)
    assert.match(second.body.error, /invalid or already used/)
    assert.equal((await complete(h, way.fingerprint)).status, 400, 'the public fingerprint is not a key')
    assert.equal((await complete(h, make().token)).status, 400)
  })

  await check('the link works at 59 minutes and not after an hour', async () => {
    const early = world()
    const a = make()
    ok(await run(early, inputsFor(a), { now: () => Date.now() - 59 * 60 * 1000 }))
    assert.equal((await complete(early, a.token)).status, 200)
    const late = world()
    const b = make()
    ok(await run(late, inputsFor(b), { now: () => Date.now() - 61 * 60 * 1000 }))
    const before = passwordOf(late, OWNER)
    const answer = await complete(late, b.token)
    assert.equal(answer.status, 400)
    assert.match(answer.body.error, /expired/)
    assert.equal(passwordOf(late, OWNER), before)
    assert.equal(mod.LINK_TTL_MS, 60 * 60 * 1000)
  })

  await check('a new link ends the older unused links of that account and leaves other accounts\' links', async () => {
    const h = world()
    const old = make()
    const other = make()
    const insert = h.raw.db.prepare("INSERT INTO verification_codes (user_id, purpose, code_hash, target, max_attempts, expires_at, created_at) VALUES (?, 'password_reset_link', ?, 'x', 1, '2099-01-01 00:00:00', datetime('now'))")
    insert.run(OWNER, old.fingerprint)
    insert.run(CASHIER, other.fingerprint)
    const way = make()
    ok(await run(h, inputsFor(way)))
    assert.equal((await complete(h, old.token)).status, 400)
    assert.equal((await complete(h, other.token)).body.username, NAMES[5])
    assert.equal((await complete(h, way.token)).body.username, NAMES[0])
  })

  await check('the real consumePasswordResetLink names the chosen administrator of two', async () => {
    const h = world({ admins: 2 })
    const way = make()
    ok(await run(h, inputsFor(way, { adminId: String(SECOND) })))
    assert.deepEqual(await h.verification.consumePasswordResetLink(h.env, way.token), { ok: true, userId: SECOND })
    assert.deepEqual(await h.verification.consumePasswordResetLink(h.env, way.token), { ok: false, reason: 'invalid' })
  })

  await check('the audit row: ops actor, the account id, kept for good, no name and no fingerprint', async () => {
    const h = world()
    const way = make()
    ok(await run(h, inputsFor(way)))
    const [row, ...more] = audits(h)
    assert.equal(more.length, 0)
    assert.deepEqual([row.user_id, row.action, row.entity, row.entity_id, row.table_name, row.record_id], [null, 'update', 'user', String(OWNER), 'user', String(OWNER)])
    assert.deepEqual(JSON.parse(row.details), { action: 'admin_way_back_link', two_step: 'kept', source: 'ops', task: 'admin-way-back', run_id: CONTEXT.runId, commit: CONTEXT.commit })
    const text = JSON.stringify(row)
    for (const leak of [way.fingerprint, way.token, ...NAMES]) assert.ok(!text.includes(leak), leak)
    const { ROWS } = require('./harness/audit_retention_classes.cjs')
    assert.ok(ROWS.some(([entity, action, kept]) => entity === 'user' && action === 'update' && kept === true))
  })

  // ------------------------------------------------------ two-step sign-in

  await check('two_step keep leaves two-step sign-in and the sessions alone', async () => {
    const h = world()
    ok(await run(h, inputsFor(make())))
    assert.equal(h.userRow(OWNER).otp_enabled, 1)
    assert.ok(h.userRow(OWNER).otp_secret)
    assert.equal(liveSessions(h, OWNER), 1)
  })

  await check('two_step turn-off clears it and signs out that account only; the new password then signs in alone', async () => {
    const h = world({ admins: 2 })
    const way = make()
    ok(await run(h, inputsFor(way, { adminId: String(OWNER), twoStep: 'turn-off' })))
    const owner = h.userRow(OWNER)
    assert.deepEqual([owner.otp_enabled, owner.otp_secret, owner.otp_pending_secret, owner.otp_pending_created_at], [0, null, null, null])
    assert.deepEqual([liveSessions(h, OWNER), liveSessions(h, SECOND), liveSessions(h, CASHIER)], [0, 1, 1])
    assert.equal((await complete(h, way.token)).status, 200)
    const login = await h.request('/login', 'POST', { username: NAMES[0], password: NEW_PASSWORD })
    assert.equal(login.status, 200, JSON.stringify(login.body))
    assert.ok(!login.body.otpRequired && !login.body.requiresOtp, JSON.stringify(login.body))
  })

  await check('turn-off writes what POST /otp/recover and revokeUserSessions write', () => {
    const route = read('cloudflare', 'src', 'routes', 'auth.ts')
    const recover = route.slice(route.indexOf("app.post('/otp/recover'"))
    const update = squeeze(/UPDATE users\s+SET otp_enabled = 0[\s\S]*?WHERE id = @id/.exec(recover)[0])
    const sessions = squeeze(/UPDATE user_sessions SET revoked_at = CURRENT_TIMESTAMP\s+WHERE user_id = @user_id AND revoked_at IS NULL/.exec(read('cloudflare', 'src', 'lib', 'auth.ts'))[0])
    assert.ok(/await revokeUserSessions\(c\.env, target\.id, \{ change: \[/.test(recover.slice(0, recover.indexOf('return c.json({ success: true, otpEnabled: false })'))))
    const { statements } = mod.buildBatch({ account: { id: 7, role_id: 1, permissions: '{}', role_code: 'admin', role_permissions: null }, fingerprint: 'a'.repeat(64), turnOffTwoStep: true, context: CONTEXT, now: 0 })
    assert.deepEqual(statements.slice(-2), [update.replace('@id', '7'), sessions.replace('@user_id', '7')])
  })

  // ------------------------------------------------------ parity with the Worker

  await check('the insert has the columns, purpose, attempts and time format of issuePasswordResetLink', () => {
    const source = read('cloudflare', 'src', 'lib', 'verification.ts')
    const m = /INSERT INTO verification_codes \(([^)]*)\)\s+SELECT @user_id, @purpose, @code_hash, @target, (\d+),/.exec(source)
    assert.equal(squeeze(m[1]), mod.LINK_COLUMNS)
    assert.equal(m[2], '1')
    assert.ok(source.includes(`const PASSWORD_RESET_LINK_PURPOSE = '${mod.PURPOSE}'`))
    for (const at of [0, 1798000000123, Date.now()]) assert.equal(mod.timestamp(at), rateLimit.sqliteUtcTimestamp(at))
  })

  await check('who is an administrator: the same answer as isAdminControlUser', () => {
    const codes = [null, '', 'admin', ' Admin ', 'manager']
    const grants = [null, '', '{}', '{"all":true}', '{"all":false}', '{"all":"true"}', '{"all":1}', 'broken', '[]', '{"users":true}']
    let admins = 0
    for (const role_code of codes) for (const role_permissions of grants) for (const own of grants) {
      const row = { role_code, role_permissions, permissions: own }
      const want = permissions.isAdminControlUser({ ...row })
      assert.equal(mod.isAdministrator(row), want, JSON.stringify(row))
      if (want) admins += 1
    }
    assert.ok(admins > 0 && admins < codes.length * grants.length * grants.length)
  })

  // ------------------------------------------------------ refusals

  const refusesAndWritesNothing = async (h, rawInputs, code) => {
    const before = snapshot(h)
    const result = await run(h, rawInputs)
    refused(result, code)
    assert.equal(snapshot(h), before)
    return result
  }

  await check('no active administrator: stop', async () => {
    await refusesAndWritesNothing(world({ admins: 0 }), inputsFor(make()), 'no-active-administrator')
    for (const off of ['is_active = 0', "deleted_at = '2026-01-01'"]) {
      const h = world()
      h.raw.db.exec(`UPDATE users SET ${off} WHERE id = ${OWNER}`)
      await refusesAndWritesNothing(h, inputsFor(make()), 'no-active-administrator')
      await refusesAndWritesNothing(h, inputsFor(make(), { adminId: String(OWNER) }), 'no-active-administrator')
    }
  })

  await check('more than one and no admin_id: stop with the count only', async () => {
    const h = world({ admins: 2 })
    const result = await refusesAndWritesNothing(h, inputsFor(make()), 'more-than-one-administrator')
    assert.match(publicText(result), /active administrators found: 2/)
    assert.deepEqual(result.report.administrators.map((a) => a.id), [OWNER, SECOND], 'the ids are for the owner, in the encrypted file')
  })

  await check('an admin_id that is not an active administrator: another account, a switched-off, deleted or demoted one', async () => {
    const h = world({ admins: 2 })
    await refusesAndWritesNothing(h, inputsFor(make(), { adminId: String(CASHIER) }), 'admin-id-not-an-administrator')
    await refusesAndWritesNothing(h, inputsFor(make(), { adminId: '424242' }), 'admin-id-not-an-administrator')
    for (const off of ['is_active = 0', "deleted_at = '2026-01-01'", 'role_id = NULL']) {
      const world2 = world({ admins: 2 })
      world2.raw.db.exec(`UPDATE users SET ${off} WHERE id = ${SECOND}`)
      await refusesAndWritesNothing(world2, inputsFor(make(), { adminId: String(SECOND) }), 'admin-id-not-an-administrator')
    }
  })

  await check('an administrator by the all grant, own or from a custom role, is accepted', async () => {
    for (const setup of [
      `UPDATE users SET role_id = NULL, permissions = '{"all":true}' WHERE id = ${OWNER}`,
      `INSERT INTO roles (name, code, permissions) VALUES ('Boss', 'boss', '{"all":true,"note":"it''s; fine"}'); UPDATE users SET role_id = (SELECT id FROM roles WHERE code = 'boss') WHERE id = ${OWNER}`,
    ]) {
      const h = world()
      h.raw.db.exec(setup)
      const way = make()
      ok(await run(h, inputsFor(way)))
      assert.equal((await complete(h, way.token)).status, 200)
    }
  })

  // The stock triggers of migration 0243 ask for the permit before a system_flags write in this database.
  const MOVE_HOLD = [
    "INSERT OR REPLACE INTO system_flags (key, value) VALUES ('stock_transaction_permit', (SELECT value FROM system_flags WHERE key = 'stock_schema_epoch'))",
    "INSERT INTO system_flags (key, value) VALUES ('maintenance', '{\"mode\":\"database-move\",\"token\":\"t\",\"jobId\":\"j\"}')",
  ].join(';')

  await check('a running database move refuses the dry run and the write', async () => {
    const h = world()
    h.raw.db.exec(MOVE_HOLD)
    await refusesAndWritesNothing(h, inputsFor(make()), 'database-move-running')
    refused(await run(h, inputsFor(make()), { apply: false }), 'database-move-running')
  })

  await check('the same fingerprint twice is refused, also after it was used', async () => {
    const h = world()
    const way = make()
    ok(await run(h, inputsFor(way)))
    await refusesAndWritesNothing(h, inputsFor(way), 'fingerprint-already-used')
    assert.equal((await complete(h, way.token)).status, 200, 'the first link stayed good')
    await refusesAndWritesNothing(h, inputsFor(way), 'fingerprint-already-used')
  })

  // ------------------------------------------------------ changes between the read and the write

  await check('anything that changes between the read and the write aborts the whole batch', async () => {
    const changes = {
      'switched off': `UPDATE users SET is_active = 0 WHERE id = ${OWNER}`,
      deleted: `UPDATE users SET deleted_at = '2026-01-01' WHERE id = ${OWNER}`,
      'role removed': `UPDATE users SET role_id = NULL WHERE id = ${OWNER}`,
      'own grants changed': `UPDATE users SET permissions = '{"all":false}' WHERE id = ${OWNER}`,
      'role grants changed': "UPDATE roles SET permissions = '{}' WHERE code = 'admin'",
      'role renamed': "UPDATE roles SET code = 'clerk' WHERE code = 'admin'",
      'a database move started': MOVE_HOLD,
    }
    for (const [name, sql] of Object.entries(changes)) {
      const h = world()
      let after = null
      const fake = fakeD1(guard, h, { beforeWrite: () => { h.raw.db.exec(sql); after = snapshot(h) } })
      const result = await run(h, inputsFor(make(), { twoStep: 'turn-off' }), { fake })
      refused(result, 'write-wrangler-exit-nonzero')
      assert.equal(snapshot(h), after, name)
      assert.match(publicText(result), /link in place: no/)
    }
  })

  await check('two runs at the same time: the same fingerprint gives one link; two fingerprints leave only the later one live', async () => {
    const both = async (h, first, second) => {
      let waiting = []
      const gate = () => new Promise((resolve) => { waiting.push(resolve); if (waiting.length === 2) waiting.forEach((r) => r()) })
      const fake = fakeD1(guard, h, { beforeWrite: gate })
      return Promise.all([run(h, first, { fake }), run(h, second, { fake })])
    }
    const h = world()
    const way = make()
    const same = await both(h, inputsFor(way), inputsFor(way))
    assert.deepEqual(same.map((r) => r.ok).sort(), [false, true])
    assert.equal(links(h).length, 1)
    assert.equal(links(h)[0].consumed_at, null)
    assert.equal(audits(h).length, 1)
    const other = world()
    const a = make()
    const b = make()
    const [ra, rb] = await both(other, inputsFor(a), inputsFor(b))
    assert.equal(links(other).filter((l) => l.consumed_at === null).length, 1)
    // PASS is reported only for the run whose link still works.
    assert.equal((await complete(other, a.token)).status, ra.ok ? 200 : 400)
    assert.equal((await complete(other, b.token)).status, rb.ok ? 200 : 400)
    assert.deepEqual([ra.ok, rb.ok], [false, true])
    assert.ok(ra.report.problems.includes('readback-link-mismatch'))
  })

  await check('after the run: a switched-off or deleted account cannot use the link; a demoted one gains no rights with it', async () => {
    for (const off of ['is_active = 0', "deleted_at = '2026-01-01'"]) {
      const h = world()
      const way = make()
      ok(await run(h, inputsFor(way)))
      h.raw.db.exec(`UPDATE users SET ${off} WHERE id = ${OWNER}`)
      const before = passwordOf(h, OWNER)
      assert.equal((await complete(h, way.token)).status, 400)
      assert.equal(passwordOf(h, OWNER), before)
    }
    const h = world()
    const way = make()
    ok(await run(h, inputsFor(way)))
    h.raw.db.exec(`UPDATE users SET role_id = NULL, permissions = '{}' WHERE id = ${OWNER}`)
    assert.equal((await complete(h, way.token)).status, 200)
    assert.deepEqual([h.userRow(OWNER).role_id, h.userRow(OWNER).permissions], [null, '{}'])
  })

  // ------------------------------------------------------ failures and the public log

  await check('a timeout after the write committed says the link is in place and still fails the run', async () => {
    const h = world()
    const way = make()
    const fake = fakeD1(guard, h)
    const d1 = async (sql) => { const r = await fake.d1(sql); return splitStatements(guard, sql).length > 1 ? { ...r, code: 1, timedOut: true } : r }
    const result = await run(h, inputsFor(way), { fake: { d1 } })
    refused(result, 'write-wrangler-timed-out')
    assert.match(publicText(result), /link in place: yes/)
  })

  await check('the public log never holds an id, a name, an e-mail, a fingerprint or wrangler\'s text', async () => {
    const h = world({ admins: 2 })
    const way = make()
    const failing = (at) => {
      const fake = fakeD1(guard, h)
      let n = 0
      return { d1: async (sql) => (++n === at ? { code: 1, stdout: `${sql} ${NAMES.join(' ')} [code: 7500]`, stderr: way.fingerprint, timedOut: false } : fake.d1(sql)) }
    }
    const results = [
      await run(h, inputsFor(way)),
      await run(h, inputsFor(way, { adminId: String(CASHIER) })),
      await run(h, inputsFor(way, { adminId: String(OWNER) }), { apply: false }),
      await run(h, inputsFor(way, { adminId: String(OWNER) }), { fake: failing(1) }),
      await run(h, inputsFor(way, { adminId: String(OWNER) }), { fake: failing(2) }),
      await run(h, inputsFor(way, { adminId: String(OWNER) }), { fake: failing(3) }),
      await run(h, inputsFor(way, { adminId: String(OWNER) }), { fake: failing(4) }),
      await run(h, inputsFor(way, { adminId: String(SECOND), twoStep: 'turn-off' })),
      await run(h, inputsFor(make(), { adminId: String(SECOND), twoStep: 'turn-off' })),
      await run(h, inputsFor({ fingerprint: way.link })),
    ]
    for (const result of results) {
      const text = publicText(result)
      for (const leak of [way.fingerprint, way.token, 'access_token', String(OWNER), String(SECOND), String(CASHIER), ...NAMES, 'zelda', 'SELECT', 'INSERT']) {
        assert.ok(!text.includes(leak), `the public log holds ${leak}: ${text}`)
      }
    }
    assert.ok(results.some((r) => /cloudflare error code: 7500/.test(publicText(r))))
  })

  await check('"Re-run" of an old run is refused before anything is read', async () => {
    const h = world()
    const before = snapshot(h), way = make()
    const again = await mod.runTask({ apply: true, rawInputs: inputsFor(way), d1: async () => { throw new Error('nothing is asked') }, context: { ...CONTEXT, attempt: 2 } })
    assert.deepEqual([again.ok, again.report.problems], [false, ['rerun-refused-start-a-new-run']])
    assert.equal(snapshot(h), before)
    ok(await mod.runTask({ apply: true, rawInputs: inputsFor(way), d1: fakeD1(guard, h).d1, context: { ...CONTEXT, attempt: 1 } }))
  })

  await check('the link maker also runs from a linked folder', () => {
    const { spawnSync } = require('node:child_process')
    const parent = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'way-back-link-'))
    const linked = path.join(parent, 'shop')
    fs.symlinkSync(path.resolve(__dirname, '..', '..', 'ops', 'scripts'), linked, 'junction')
    try {
      const run = spawnSync(process.execPath, [path.join(linked, 'admin-way-back.mjs'), 'https://admin.shop.example'], { encoding: 'utf8', windowsHide: true })
      assert.equal(run.status, 0, run.stderr)
      assert.match(run.stdout, /access_token/)
    } finally { fs.unlinkSync(linked); fs.rmdirSync(parent) }
  })

  await check('the run is bound to the production database, as settings-upsert is', () => {
    assert.equal(mod.DATABASE, 'business-os')
    assert.ok(/database_name = "business-os"/.test(read('cloudflare', 'wrangler.toml')))
    assert.deepEqual(d1export.wranglerArgs('x').slice(0, 4), ['d1', 'execute', 'business-os', '--remote'])
    const source = read('ops', 'scripts', 'ops-admin-way-back.mjs')
    assert.ok(source.includes('runWrangler(wranglerArgs(sql), { cwd: CLOUDFLARE_DIR'))
  })

  await check('the workflow takes no expression from the three inputs', () => {
    const yml = read('.github', 'workflows', 'ops.yml').replace(/^\s*#.*$/gm, '')
    assert.ok(/^ {2}admin-way-back:$/m.test(yml))
    assert.ok(!/inputs\.(fingerprint|admin_id|two_step)|github\.event/.test(yml))
  })

  if (process.exitCode) console.error(`test-ops-admin-way-back-pure: FAILED (${passed} passed)`)
  else console.log(`test-ops-admin-way-back-pure: ${passed} checks passed`)
}

main().catch((e) => { console.error(`test-ops-admin-way-back-pure: crashed: ${e && e.stack}`); process.exitCode = 1 })
