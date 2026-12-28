// Every call to somebody else's server gives up after a while, says so in plain words, and a send without an answer is not
// repeated by itself (it may have arrived). A scan holds the first part for every file under src, so a new call cannot forget it.
//
// Also: the answer to "send me a reset link" does not wait for the email, or its time would tell which names exist.
//
// Run: node scripts/test-outside-calls-have-a-limit-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { createAuthHarness } = require('./harness/load_auth_route.cjs')

const SRC = path.join(__dirname, '..', 'src')
const read = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8')

// They hand the whole call, limit included, on from a driver that sets it itself.
const HANDS_ON = new Map([['lib/dbCopy.ts', 2], ['lib/sql/selectBackend.ts', 1]])

/** The outside calls of a file that carry no limit. A call through a binding (env.X.fetch) is not an outside call. */
function callsWithoutLimit(text, rel) {
  const file = ts.createSourceFile(rel, text, ts.ScriptTarget.ES2022, true)
  const found = []
  const visit = (node) => {
    if (ts.isCallExpression(node) && ['fetch', 'globalThis.fetch'].includes(node.expression.getText(file))) {
      const options = node.arguments[1]
      const limited = options && ts.isObjectLiteralExpression(options) && options.properties.some((property) => property.name?.getText(file) === 'signal')
      if (!limited) found.push(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

function load(rel, overrides = {}) {
  const mod = { exports: {} }
  const output = ts.transpileModule(read(rel), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText
  new Function('require', 'module', 'exports', output)((id) => (Object.hasOwn(overrides, id) ? overrides[id] : require(id)), mod, mod.exports)
  return mod.exports
}

let failures = 0
async function check(name, fn) {
  try { await fn(); console.log(`ok - ${name}`) } catch (error) { failures += 1; console.error(`not ok - ${name}\n${error.stack || error}`) }
}
const realFetch = globalThis.fetch
const silence = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })

;(async () => {
  await check('every outside call in src has a limit', () => {
    const problems = []
    let calls = 0
    for (const entry of fs.readdirSync(SRC, { recursive: true })) {
      const rel = String(entry).replaceAll('\\', '/')
      if (!rel.endsWith('.ts')) continue
      const text = read(rel)
      calls += (text.match(/\bfetch\(/g) || []).length
      const bare = callsWithoutLimit(text, rel)
      if (bare.length !== (HANDS_ON.get(rel) || 0)) problems.push(`${rel}:${bare.join(',')}`)
    }
    assert.ok(calls > 10, 'the scan sees the calls')
    assert.deepEqual(problems, [], 'add signal: AbortSignal.timeout(ms), or use lib/fetchWithin.ts')
    assert.match(read('lib/sql/libsqlDriver.ts'), /signal: AbortSignal\.timeout\(/, 'the driver behind the two that hand on')
    assert.deepEqual(callsWithoutLimit("await fetch('https://a.example/')\nawait fetch(url, { method: 'POST' })\nawait fetch(url, { signal })\nawait env.HUB.fetch(request)", 'x.ts'), [1, 2], 'the scan itself')
  })

  await check('Google silent or unreadable: the person is told to start again, never that nobody was found', async () => {
    const google = load('lib/googleOauth.ts', { '../index': {} })
    const env = { GOOGLE_LOGIN_CLIENT_ID: 'id', GOOGLE_LOGIN_CLIENT_SECRET: 'secret', BUSINESS_OS_ADMIN_URL: 'https://admin.example.test' }
    const said = 'Google did not answer. Start the Google sign-in again.'
    const broken = () => ({ ok: true, status: 200, json: async () => { throw silence } })
    for (const answer of [() => { throw silence }, broken]) {
      let calls = 0
      globalThis.fetch = async (_url, init) => { calls += 1; assert.ok(init.signal instanceof AbortSignal); return answer() }
      assert.deepEqual(await google.exchangeGoogleOauthCode(env, 'code', { codeVerifier: 'v' }), { success: false, error: said })
      assert.deepEqual(await google.getGoogleUserFromTokens({ access_token: 't' }), { success: false, error: said })
      assert.equal(calls, 2, 'a one-time code is not sent twice')
    }
    globalThis.fetch = async () => ({ ok: false, status: 400, json: async () => ({ error: 'invalid_grant', error_description: 'Code was already redeemed.' }) })
    assert.deepEqual(await google.exchangeGoogleOauthCode(env, 'code', { codeVerifier: 'v' }), { success: false, error: 'Code was already redeemed.' }, 'what Google does say is passed on')
  })

  await check('the answer to a reset request does not wait for the email, and says the same for every name', async () => {
    let sent = 0
    let finish
    const never = new Promise((resolve) => { finish = resolve })
    const h = createAuthHarness({ overrides: { '../lib/verification': {
      issuePasswordResetLink: () => { sent += 1; return never },
      consumePasswordResetLink: async () => ({ ok: false, reason: 'invalid' }),
      normalizeEmail: (value) => String(value || '').trim().toLowerCase(), isEmailConfigured: () => true,
    } } })
    h.addUser({ id: 5, username: 'synthetic', email: 'synthetic@example.test' })
    const ask = (identifier) => Promise.race([
      h.request('/password-reset/email', 'POST', { identifier }),
      new Promise((_, reject) => { setTimeout(() => reject(new Error('the answer waits for the email')), 5_000).unref() }),
    ])
    const known = await ask('synthetic')
    const unknown = await ask('nobody-here')
    assert.deepEqual([known.status, known.body], [unknown.status, unknown.body])
    assert.equal(sent, 1, 'the link is still made for the real account')
    finish()
  })

  globalThis.fetch = realFetch
  if (failures) { console.error(`${failures} check(s) failed`); process.exit(1) }
  console.log('test-outside-calls-have-a-limit-pure.cjs: all checks passed')
})()
