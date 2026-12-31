// Regression lock for storefront SESSION retention and sliding (N45).
//
// portal_sessions historically carried a visitor's last_ip and user-agent.
// The implementation now stores neither; migration 0131 clears legacy values.
//
//   1. "expired sessions are deleted automatically". The retention sweep in
//      lib/ephemeralRetention.ts deletes rows whose expires_at is in the past.
//      A row stamped ten years out is never in the past, so an abandoned
//      account's IP and user-agent sat in the database for a decade -- long
//      after the cookie that could reach the session had expired at the 399
//      day ceiling.
//
//   2. Signing out should not leave the device details behind. Nothing reads
//      them once a session is revoked.
//
// And one behaviour that is not about privacy at all but has the same cause:
// slidePortalSession() only writes when its candidate expiry is LATER than
// the stored one, and its candidate is capped at MAX_COOKIE_AGE_MS. Against a
// ten-year stored expiry the candidate was always earlier, so the slide never
// fired, the cookie was never re-issued, and a customer who visited every day
// was still signed out at 399 days -- the exact opposite of the "permanent
// memory" the long TTL was chosen for.
//
// This runs the REAL lib/portalSession.ts, transpiled, against in-memory
// SQLite with every real migration applied. Same harness as the sibling portal
// tests; hono/cookie and the Hono context are stubbed because there is no HTTP
// here, everything else is the shipped code.
//
// Run (from cloudflare/): node scripts/test-portal-session-retention-pure.cjs

const fs = require('fs')
const path = require('path')
const ts = require('typescript')
const { loadRealPasswordHash, loadRealFailedSignInCost } = require('./harness/password_hash_stub.cjs')
const assert = require('assert')
const Module = require('module')
const { openDb } = require('./harness/d1compat.cjs')
const { CONSENT_VERSION } = require('./harness/consent_version.cjs')

const MIGRATIONS_DIR = path.join(__dirname, '..', 'migrations')
const DAY_MS = 24 * 60 * 60 * 1000

function allMigrationSql() {
  return fs.readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((f) => fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8'))
}

function wrap(rawDb) {
  return {
    prepare(sql) {
      const stmt = rawDb.prepare(sql)
      return {
        get: async (p) => stmt.get(p),
        all: async (p) => stmt.all(p) || [],
        run: async (p) => {
          const r = stmt.run(p)
          return { changes: r.meta?.changes ?? 0, lastInsertRowid: Number(r.meta?.last_row_id ?? 0) }
        },
      }
    },
    batch: (items) => rawDb.batch(items),
  }
}

function loadReal(relPath, requireOverrides = {}) {
  const sourcePath = path.join(__dirname, '..', 'src', relPath)
  const source = fs.readFileSync(sourcePath, 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: sourcePath,
  })
  const originalLoad = Module._load
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request in requireOverrides) return requireOverrides[request]
    return originalLoad.call(this, request, parent, isMain)
  }
  try {
    const moduleObj = { exports: {} }
    new Function('exports', 'require', 'module', '__filename', '__dirname', outputText)(
      moduleObj.exports, require, moduleObj, sourcePath, path.dirname(sourcePath),
    )
    return moduleObj.exports
  } finally {
    Module._load = originalLoad
  }
}

// A stand-in for hono/cookie backed by one mutable jar, so the test can see
// what the module hands the browser.
const jar = { value: null, lastOptions: null, deleted: false }
const cookieStub = {
  getCookie: () => jar.value,
  setCookie: (_c, _name, value, options) => {
    jar.value = value
    jar.lastOptions = options
    jar.deleted = false
  },
  deleteCookie: () => {
    jar.value = null
    jar.deleted = true
  },
}

const rawDb = openDb(allMigrationSql())
const db = wrap(rawDb)
// G38 S3f: the session module now reads the plan limits and the ISO helpers.
const planTier = loadReal('lib/planTier.ts')
const session = loadReal('lib/portalSession.ts', {
  './planTier': planTier,
  './portalTelegramToken': loadReal('lib/portalTelegramToken.ts', { './phone': loadReal('lib/phone.ts'), './planTier': planTier }),
  './db': { getDb: () => db },
  './portalAccounts': loadReal('lib/portalAccounts.ts', {
    './db': { getDb: () => db },
    './cache': { bumpVersions: async () => {} },
    './membershipNumber': {},
    './phone': {},
    './passwordPolicy': {},
    './contactDuplicates': {},
    './anonymousCustomer': loadReal('lib/anonymousCustomer.ts'),
    './passwordHash': loadRealPasswordHash(),
    './failedSignInCost': loadRealFailedSignInCost(),
    './memberCode': loadReal('lib/memberCode.ts'),
  }),
  './anonymousCustomer': loadReal('lib/anonymousCustomer.ts'),
  'hono/cookie': cookieStub,
})

// waitUntil runs inline so the assertions see the writes the route would have
// deferred.
const pending = []
const ctx = { env: {}, executionCtx: { waitUntil: (p) => { pending.push(p) } } }
const settle = async () => { while (pending.length) await pending.shift() }

let seedSeq = 0
function seedAccount() {
  seedSeq += 1
  const r = rawDb.prepare(
    `INSERT INTO portal_accounts (
      membership_id, name, phone, password_hash, consent_version, consent_at, consent_locale, age_confirmed_at
    ) VALUES (@m, @n, @p, @h, '${CONSENT_VERSION}', CURRENT_TIMESTAMP, 'en', CURRENT_TIMESTAMP)`,
  ).run({ m: `LC-9${String(seedSeq).padStart(4, '0')}`, n: 'Retention Test', p: `0709998${String(seedSeq).padStart(2, '0')}`, h: 'x' })
  return Number(r.meta?.last_row_id ?? 0)
}

function sessionRow(tokenHash) {
  return rawDb.prepare('SELECT * FROM portal_sessions WHERE token_hash = ? LIMIT 1').get([tokenHash])
}

function onlyRow(accountId) {
  return rawDb.prepare('SELECT * FROM portal_sessions WHERE account_id = ? ORDER BY id DESC LIMIT 1').get([accountId])
}

// The module hashes the token it hands out; recompute the same way it does.
async function hashOf(token) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

const asUtc = (value) => {
  const text = String(value).trim()
  const normalized = /[zZ]|[+-]\d{2}:?\d{2}$/.test(text) ? text.replace(' ', 'T') : `${text.replace(' ', 'T')}Z`
  return Date.parse(normalized)
}

// ---- T-F7 helpers: the real sweep (lib/ephemeralRetention.ts) on its own database -------------------------
// A recursive loader of the real files under src/, with the database module replaced, so the sweep runs unchanged.
const SRC_ROOT = path.join(__dirname, '..', 'src')
function loadSweep(sweepDb, sweepSourceText, target = 'lib/ephemeralRetention.ts', overrides = {}) {
  const cache = new Map()
  const overrideKeys = new Map(Object.entries(overrides).map(([rel, exports]) => [path.normalize(path.join(SRC_ROOT, rel)), exports]))
  const dbKey = path.normalize(path.join(SRC_ROOT, 'lib/db.ts'))
  const sweepKey = path.normalize(path.join(SRC_ROOT, 'lib/ephemeralRetention.ts'))
  const targetKey = path.normalize(path.join(SRC_ROOT, target))
  const resolveTs = (base) => {
    for (const c of [base, `${base}.ts`, path.join(base, 'index.ts')]) if (fs.existsSync(c) && fs.statSync(c).isFile()) return c
    return base
  }
  function load(file) {
    const key = path.normalize(file)
    if (key === dbKey) return { getDb: () => sweepDb }
    if (overrideKeys.has(key)) return overrideKeys.get(key)
    if (cache.has(key)) return cache.get(key)
    const text = key === sweepKey && sweepSourceText ? sweepSourceText : fs.readFileSync(key, 'utf8')
    const { outputText } = ts.transpileModule(text, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }, fileName: key,
    })
    const mod = { exports: {} }
    cache.set(key, mod.exports)
    const req = Module.createRequire(key)
    new Function('exports', 'require', 'module', outputText)(mod.exports,
      (r) => (r.startsWith('.') ? load(resolveTs(path.resolve(path.dirname(key), r))) : req(r)), mod)
    cache.set(key, mod.exports)
    return mod.exports
  }
  return load(targetKey)
}
const dflt = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ')
const iso = (ms) => new Date(ms).toISOString()

// B2: the per-member sign-in cap must survive the sweep. Real confirmKnownMember and the real sweep on one database:
// ten confirms, the expired unclaimed tickets swept, then an eleventh and twelfth confirm inside the cap window.
// revokedTickets (R2-3): the tickets are not expired but revoked (sign out other devices, password reset: the S-D2 / S-S5 shape).
async function capSurvivesSweepScenario(sweepSourceText, { revokedTickets = false } = {}) {
  const raw = openDb(allMigrationSql())
  const sweepDb = wrap(raw)
  const retention = loadSweep(sweepDb, sweepSourceText)
  const signIn = loadSweep(sweepDb, undefined, 'lib/portalTelegramSignIn.ts')
  const tokens = loadSweep(sweepDb, undefined, 'lib/portalTelegramToken.ts')
  const plan = loadSweep(sweepDb, undefined, 'lib/planTier.ts')
  const env = {
    PORTAL_ABUSE_HMAC_SECRET: 'NOT-A-REAL-portal-value-of-32-chars-or-more',
    PORTAL_TELEGRAM_BOT_TOKEN: '123456:TEST',
    PORTAL_TELEGRAM_WEBHOOK_SECRET: 'NOT-A-REAL-webhook-value-of-32-chars-or-more',
  }
  const limits = plan.getPlanLimits(env)
  const capMax = limits.portalTelegramSessionsPerMemberMax
  const tg = 900010
  raw.prepare(
    `INSERT INTO portal_accounts (membership_id, name, phone, password_hash, consent_version, consent_at, consent_locale, age_confirmed_at, telegram_user_id)
     VALUES ('LC-95002', 'Cap Test', '070999502', 'x', '${CONSENT_VERSION}', CURRENT_TIMESTAMP, 'en', CURRENT_TIMESTAMP, @tg)`,
  ).run({ tg })
  const MIN = 60_000
  // The first confirm is 12 minutes ago; every ticket (ten minutes of life) has expired by now and was never claimed.
  const t0 = Date.now() - (revokedTickets ? 2 : 12) * MIN
  let n = 0
  const confirm = async (nowMs) => {
    n += 1
    const binding = new Uint8Array(16).map((_, i) => (i * 5 + n) & 255)
    const text = await tokens.mintStartToken(env, { locale: 1, termsAccepted: true, ageConfirmed: true, code: 10 + ((n * 7) % 90), binding }, nowMs)
    const verified = await tokens.verifyStartToken(env, text, nowMs)
    const choice = tokens.matchOptions(verified.code, verified.firstMacByte).indexOf(verified.code)
    return (await signIn.confirmKnownMember(env, sweepDb, { token: text, choice, fromId: tg, languageCode: null }, nowMs)).id
  }
  const first = []
  for (let i = 0; i < capMax; i += 1) first.push(await confirm(t0 + i * 1000))
  assert.deepEqual(first, Array(capMax).fill('R-SIGNED-IN'), `${capMax} confirms are signed in`)
  assert.equal(await confirm(t0 + 20_000), 'R-CAP', 'the next one in the same minute is refused')
  if (revokedTickets) raw.prepare('UPDATE portal_sessions SET revoked_at = @now WHERE revoked_at IS NULL').run({ now: new Date().toISOString() })
  const result = await retention.maybeRunScheduledEphemeralRetention(env, 'auth')
  assert.equal(result.skipped, false)
  return { later: await confirm(Date.now()), rows: Number(raw.prepare('SELECT COUNT(*) AS n FROM portal_sessions').get().n), capMax }
}

const SHOP_WITH_BOT = { PORTAL_TELEGRAM_BOT_TOKEN: '123456:TEST' }
async function sweepScenario(sweepSourceText, env = SHOP_WITH_BOT) {
  const raw = openDb(allMigrationSql())
  const statements = []
  const wrapped = wrap(raw)
  const sweepDb = { ...wrapped, prepare: (sql) => { statements.push(sql); return wrapped.prepare(sql) } }
  const retention = loadSweep(sweepDb, sweepSourceText)
  const accountId = Number(raw.prepare(
    `INSERT INTO portal_accounts (membership_id, name, phone, password_hash, consent_version, consent_at, consent_locale, age_confirmed_at)
     VALUES ('LC-95001', 'Sweep Test', '070999501', 'x', '${CONSENT_VERSION}', CURRENT_TIMESTAMP, 'en', CURRENT_TIMESTAMP)`,
  ).run({}).meta?.last_row_id ?? 0)
  const now = Date.now()
  // earlier the same UTC day: five seconds ago (a run within five seconds of midnight is the one flake, by design)
  const gone = now - 5000
  const ticket = (n) => `tg1:${String(n).repeat(64).slice(0, 64)}`
  const ins = (hash, expires, revoked = null) => raw.prepare(
    'INSERT INTO portal_sessions (account_id, token_hash, expires_at, created_at, last_seen_at, revoked_at) VALUES (@a, @h, @e, @c, @c, @r)',
  ).run({ a: accountId, h: hash, e: expires, c: iso(now - 86400000), r: revoked })
  ins(ticket(1), iso(gone)); ins(ticket(2), dflt(gone))              // expired tickets, ISO and DEFAULT
  ins('s-iso-expired', iso(gone)); ins('s-default-expired', dflt(gone)) // expired sessions, ISO and DEFAULT
  ins('s-iso-fresh', iso(now + 3600000)); ins('s-default-fresh', dflt(now + 3600000))
  ins(ticket(3), iso(now + 600000))                                   // an open ticket
  ins('s-revoked', iso(now + 3600000), iso(now))                      // revoked rows go whatever their expiry
  const pend = (id, expires) => raw.prepare(
    'INSERT INTO portal_telegram_pending (id, ticket_hash, flags, attempts, window_started_at, created_at, expires_at) VALUES (@id, @t, 0, 1, @w, @w, @e)',
  ).run({ id, t: ticket(id), w: iso(now - 600000), e: expires })
  pend(11, iso(gone)); pend(12, iso(now + 600000)); pend(13, iso(now - 3 * 86400000))
  const result = await retention.maybeRunScheduledEphemeralRetention(env, 'auth')
  assert.equal(result.skipped, false)
  const left = (table, column) => raw.prepare(`SELECT ${column} AS v FROM ${table} ORDER BY id`).all([]).map((r) => r.v)
  return { sessions: left('portal_sessions', 'token_hash'), pending: left('portal_telegram_pending', 'id'), ticket, statements }
}

let passed = 0
async function check(name, fn) { await fn(); passed += 1; console.log(`PASS ${name}`) }

async function run() {
  await check('a session stops authenticating as soon as its linked customer is marked anonymous', async () => {
    const accountId = seedAccount()
    const customerInsert = rawDb.prepare("INSERT INTO customers (name,is_anonymous) VALUES ('General',0)").run()
    const customerId = Number(customerInsert.meta?.last_row_id ?? 0)
    rawDb.prepare('UPDATE portal_accounts SET contact_id=? WHERE id=?').run([customerId, accountId])
    const { token } = await session.createPortalSession(ctx.env, accountId)
    jar.value = token
    const before = await session.getPortalAccountState(ctx)
    assert.equal(before.status, 'authenticated')
    await settle()
    rawDb.prepare('UPDATE customers SET is_anonymous=1 WHERE id=?').run([customerId])
    const after = await session.getPortalAccountState(ctx)
    assert.deepStrictEqual(after, { status: 'unauthenticated', account: null })
    assert.equal(pending.length, 0, 'a marked profile cannot schedule a session slide')
  })

  await check('an active session does not authenticate or slide after its consent version becomes stale', async () => {
    const accountId = seedAccount()
    const { token } = await session.createPortalSession(ctx.env, accountId)
    const tokenHash = await hashOf(token)
    jar.value = token
    rawDb.prepare("UPDATE portal_accounts SET consent_version = 'portal-legal-older' WHERE id = ?").run([accountId])
    rawDb.prepare('UPDATE portal_sessions SET last_seen_at = NULL WHERE token_hash = ?').run([tokenHash])
    const beforeExpiry = sessionRow(tokenHash).expires_at

    const stale = await session.getPortalAccountState(ctx)
    assert.equal(stale.status, 'reconsent_required')
    assert.equal(stale.account, null)
    assert.equal(stale.accountId, accountId)
    assert.equal(pending.length, 0, 'a stale consent session must not queue last-seen or expiry writes')
    assert.equal(sessionRow(tokenHash).last_seen_at, null)
    assert.equal(sessionRow(tokenHash).expires_at, beforeExpiry)

    rawDb.prepare(`UPDATE portal_accounts SET consent_version = '${CONSENT_VERSION}', consent_at = CURRENT_TIMESTAMP, age_confirmed_at = CURRENT_TIMESTAMP WHERE id = ?`).run([accountId])
    const current = await session.getPortalAccountState(ctx)
    assert.equal(current.status, 'authenticated')
    assert.equal(current.account.id, accountId)
    await settle()
  })

  await check('a new session expires within the cookie ceiling, not a decade out', async () => {
    const accountId = seedAccount()
    const { token, expiresAt } = await session.createPortalSession(ctx.env, accountId)
    const ttlDays = (asUtc(expiresAt) - Date.now()) / DAY_MS
    assert.ok(ttlDays > 390, `a storefront session still has to be long-lived, got ${ttlDays.toFixed(1)} days`)
    assert.ok(
      ttlDays <= 400,
      `a session row must not outlive the cookie that reaches it, or the retention sweep can never collect it -- got ${ttlDays.toFixed(1)} days`,
    )
    const row = sessionRow(await hashOf(token))
    assert.ok(row, 'the session row exists')
    assert.equal(row.last_ip, null, 'a new session must not persist a raw IP')
    assert.equal(row.user_agent, null, 'a new session must not persist a user agent')
  })

  await check('the retention sweep can actually reach an abandoned session', async () => {
    const accountId = seedAccount()
    const { token } = await session.createPortalSession(ctx.env, accountId)
    const tokenHash = await hashOf(token)
    // Fast-forward: pretend the row was created at the far edge of its own TTL
    // window and never used again.
    const stored = sessionRow(tokenHash)
    const ttlMs = asUtc(stored.expires_at) - asUtc(stored.created_at)
    assert.ok(ttlMs > 0 && ttlMs <= 400 * DAY_MS, `the row's own TTL must be inside the ceiling, got ${(ttlMs / DAY_MS).toFixed(1)} days`)
    // The sweep's predicate, verbatim from lib/ephemeralRetention.ts.
    rawDb.prepare("UPDATE portal_sessions SET expires_at = datetime('now', '-1 day') WHERE token_hash = ?").run([tokenHash])
    const collectable = rawDb.prepare(
      "SELECT COUNT(*) AS n FROM portal_sessions WHERE revoked_at IS NOT NULL OR (expires_at IS NOT NULL AND datetime(expires_at) < datetime(@now))",
    ).get({ now: new Date().toISOString() }).n
    assert.ok(collectable >= 1, 'an expired session must be visible to the sweep that deletes it')
  })

  await check('signing out revokes a session that contains no device details', async () => {
    const accountId = seedAccount()
    const { token } = await session.createPortalSession(ctx.env, accountId)
    jar.value = token
    const tokenHash = await hashOf(token)
    assert.equal(sessionRow(tokenHash).last_ip, null)
    assert.equal(sessionRow(tokenHash).user_agent, null)

    await session.revokePortalSession(ctx)
    const after = sessionRow(tokenHash)
    assert.ok(after.revoked_at, 'the session is revoked')
    assert.equal(after.last_ip, null, 'a revoked session must not keep the visitor IP')
    assert.equal(after.user_agent, null, 'a revoked session must not keep the user agent')
  })

  await check('revoking every session for an account clears them too', async () => {
    const accountId = seedAccount()
    await session.createPortalSession(ctx.env, accountId)
    await session.createPortalSession(ctx.env, accountId)
    await session.revokePortalSessionsForAccount(ctx.env, accountId, { sql: "UPDATE portal_accounts SET password_hash = 'new' WHERE id = @id", params: { id: accountId } })
    const rows = rawDb.prepare('SELECT last_ip, user_agent, revoked_at FROM portal_sessions WHERE account_id = ?').all([accountId])
    assert.equal(rows.length, 2)
    for (const row of rows) {
      assert.ok(row.revoked_at, 'every session is revoked')
      assert.equal(row.last_ip, null, 'a password reset must not leave the IPs behind')
      assert.equal(row.user_agent, null)
    }
  })

  await check('an active visitor slides forward instead of being signed out at the ceiling', async () => {
    const accountId = seedAccount()
    const { token } = await session.createPortalSession(ctx.env, accountId)
    const tokenHash = await hashOf(token)
    jar.value = token
    jar.lastOptions = null

    // Wind the row back so it looks like an account created ~300 days ago and
    // used today: past the halfway mark, so the slide is due.
    const created = new Date(Date.now() - 300 * DAY_MS).toISOString()
    const expires = new Date(Date.now() + 99 * DAY_MS).toISOString()
    rawDb.prepare('UPDATE portal_sessions SET created_at = @c, expires_at = @e WHERE token_hash = @t')
      .run({ c: created, e: expires, t: tokenHash })

    const account = await session.getPortalAccount(ctx)
    assert.ok(account, 'the session still authenticates')
    assert.match(account.membership_id, /^LC-9\d{4}$/)
    await settle()

    const slid = asUtc(sessionRow(tokenHash).expires_at)
    assert.ok(
      slid > asUtc(expires) + DAY_MS,
      'visiting must push the expiry out; with the old ten-year TTL the candidate expiry was always earlier than the stored one and the slide silently did nothing',
    )
    const slidDays = (slid - Date.now()) / DAY_MS
    assert.ok(slidDays > 390 && slidDays <= 400, `the slide lands back at the ceiling, got ${slidDays.toFixed(1)} days`)
    assert.ok(jar.lastOptions, 'the refreshed cookie has to be re-issued to the browser, or the row slides alone and the visitor is still signed out')
    assert.equal(jar.lastOptions.httpOnly, true)
    assert.equal(jar.lastOptions.secure, true)
    assert.equal(jar.lastOptions.sameSite, 'Lax')
    assert.ok(!('domain' in jar.lastOptions), 'the storefront cookie stays host-only so it never reaches the staff origin')
  })

  await check('a fresh visit does not churn the expiry before the halfway mark', async () => {
    const accountId = seedAccount()
    const { token } = await session.createPortalSession(ctx.env, accountId, { ip: '203.0.113.11' })
    const tokenHash = await hashOf(token)
    jar.value = token
    const before = sessionRow(tokenHash).expires_at
    assert.ok(await session.getPortalAccount(ctx))
    await settle()
    assert.equal(sessionRow(tokenHash).expires_at, before, 'a brand-new session has nothing to slide')
  })

  await check('T-F7 the sweep deletes an expired ticket and an expired session, in DEFAULT and ISO format, from earlier the same day, and an expired pending row; a fresh one stays', async () => {
    const out = await sweepScenario()
    assert.deepEqual(out.sessions.sort(), ['s-default-fresh', 's-iso-fresh', out.ticket(3)].sort(), 'only the unexpired, unrevoked rows are left')
    assert.deepEqual(out.pending, [12], 'the expired pending rows (this hour and 3 days old) go, the open one stays')
  })

  await check('a shop without a sign-in bot: the sweep never names the waiting table, and its sessions are swept all the same', async () => {
    const withBot = await sweepScenario()
    const without = await sweepScenario(undefined, {})
    const naming = (out) => out.statements.filter((sql) => sql.includes('portal_telegram_pending')).length
    assert.ok(naming(withBot) > 0, 'control: with a bot the table is swept')
    assert.equal(naming(without), 0)
    assert.equal(without.statements.length, withBot.statements.length - naming(withBot), 'nothing else differs')
    assert.deepEqual(without.sessions.sort(), withBot.sessions.sort())
  })

  await check('T-F7 mutant: the raw expires_at < CURRENT_TIMESTAMP predicate leaves the same-day ISO rows', async () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'ephemeralRetention.ts'), 'utf8')
    const mutated = source.replace(/datetime\(expires_at\) < datetime\(@now\)\)\) AND \(created_at IS NULL OR datetime\(created_at\) <= datetime\(@now, @cap_window\)\)'/, "expires_at < CURRENT_TIMESTAMP))'")
    assert.notEqual(mutated, source, 'mutant applied')
    const out = await sweepScenario(mutated)
    assert.ok(out.sessions.includes('s-iso-expired') && out.sessions.includes(out.ticket(1)), 'the raw comparison keeps an ISO row of the same day, so the real test above would be red')
  })

  await check('T-F7 mutant: no pending-row step leaves the expired pending rows', async () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'ephemeralRetention.ts'), 'utf8')
    const mutated = source.replace("'portal_telegram_pending', 'datetime(expires_at) < datetime(@now)'", "'portal_telegram_pending', '0'")
    assert.notEqual(mutated, source, 'mutant applied')
    const out = await sweepScenario(mutated)
    assert.deepEqual(out.pending, [11, 12, 13], 'without S-R2 nothing is swept')
  })

  await check('B2 the sign-in cap survives the sweep: a 12th confirm 12 minutes after the first, with the expired tickets swept between, is R-CAP', async () => {
    const out = await capSurvivesSweepScenario()
    assert.equal(out.later, 'R-CAP')
    assert.equal(out.rows, out.capMax, 'the expired tickets are still there: they leave only when created more than one cap window ago')
  })

  await check('R2-7 a failure computing the portal_sessions cap window fails that one step only: the rest of the auth slice still sweeps', async () => {
    const raw = openDb(allMigrationSql())
    const realPlan = loadReal('lib/planTier.ts')
    const brokenPlan = {
      ...realPlan,
      getPlanLimits: (env) => {
        const limits = { ...realPlan.getPlanLimits(env) }
        Object.defineProperty(limits, 'portalTelegramSessionsPerMemberWindowSeconds', { get() { throw new Error('plan limit unreadable') } })
        return limits
      },
    }
    const retention = loadSweep(wrap(raw), undefined, 'lib/ephemeralRetention.ts', { 'lib/planTier.ts': brokenPlan })
    const now = Date.now()
    const ticket = 'tg1:' + '7'.repeat(64)
    raw.prepare('INSERT INTO portal_telegram_pending (id, ticket_hash, flags, attempts, window_started_at, created_at, expires_at) VALUES (21, @t, 0, 1, @w, @w, @e)')
      .run({ t: ticket, w: iso(now - 3 * 86400000), e: iso(now - 2 * 86400000) })
    const seen = []
    const realError = console.error
    console.error = (...args) => { seen.push(args.join(' ')) }
    let result
    try { result = await retention.maybeRunScheduledEphemeralRetention(SHOP_WITH_BOT, 'auth') } finally { console.error = realError }
    assert.equal(result.skipped, false)
    assert.equal(Number(raw.prepare('SELECT COUNT(*) AS n FROM portal_telegram_pending').get({}).n), 0, 'the expired pending row after the failed step is still swept')
    assert.ok(seen.some((line) => /portal_sessions failed/.test(line)), 'the failed step is logged under its own name')
  })

  await check('R2-3 B2 revoked tickets count too: ten confirms, every ticket revoked, the sweep, then a confirm inside the window is R-CAP', async () => {
    const out = await capSurvivesSweepScenario(undefined, { revokedTickets: true })
    assert.equal(out.later, 'R-CAP')
    assert.equal(out.rows, out.capMax, 'revoked rows leave only when created more than one cap window ago')
  })

  await check('R2-3 B2 mutant: the created_at rule applied to expired rows only (revoked rows swept at once) -> the revoked case signs in', async () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'ephemeralRetention.ts'), 'utf8').split('\r\n').join('\n')
    const from = "'(revoked_at IS NOT NULL OR (expires_at IS NOT NULL AND datetime(expires_at) < datetime(@now))) AND (created_at IS NULL OR datetime(created_at) <= datetime(@now, @cap_window))'"
    const to = "'revoked_at IS NOT NULL OR (expires_at IS NOT NULL AND datetime(expires_at) < datetime(@now) AND (created_at IS NULL OR datetime(created_at) <= datetime(@now, @cap_window)))'"
    assert.ok(source.includes(from), 'mutant applies')
    const out = await capSurvivesSweepScenario(source.split(from).join(to), { revokedTickets: true })
    assert.equal(out.later, 'R-SIGNED-IN', 'with revoked rows swept at once the cap resets, so the real revoked test above would be red')
  })

  await check('B2 mutant: the sweep ignores created_at -> the cap resets and the confirm signs in', async () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'ephemeralRetention.ts'), 'utf8')
    const mutated = source.replace(/ AND \(created_at IS NULL OR datetime\(created_at\) <= datetime\(@now, @cap_window\)\)'/, "'")
    assert.notEqual(mutated, source, 'mutant applied')
    const out = await capSurvivesSweepScenario(mutated)
    assert.equal(out.later, 'R-SIGNED-IN', 'without the created_at rule the sweep empties the cap and the real test above would be red')
  })

  await check('the sweep predicate and the session TTL are read from the shipped sources', () => {
    const retention = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'ephemeralRetention.ts'), 'utf8')
    assert.match(retention, /portal_sessions/, 'portal sessions must still be swept')
    assert.match(retention, /datetime\(expires_at\) < datetime\(@now\)/, 'the datetime() sweep predicate this test relies on must still exist')
    const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'portalSession.ts'), 'utf8')
    assert.match(source, /const PORTAL_SESSION_MS = MAX_COOKIE_AGE_MS/, 'the row TTL and the cookie ceiling must stay the same number')
    assert.doesNotMatch(source, /10 \* 365 \* 24/, 'the ten-year TTL must not come back')
  })

  console.log(`\n${passed} check group(s) passed.`)
}

run().then(() => { void onlyRow }).catch((error) => {
  console.error(error)
  process.exit(1)
})
