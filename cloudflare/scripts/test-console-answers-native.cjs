// Every console answer: the security headers, no exception text, pages with no inline or
// third-party code, an audit log nothing removes, both languages complete, and the processor
// time of a sign-in. Run: node scripts/test-console-answers-native.cjs
'use strict'
const assert = require('node:assert/strict')
const nodeCrypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { createConsole, suite, ROOT } = require('../console/test/harness.cjs')

const { check, mutant, run } = suite()
const INDEX = 'console/src/index.ts'
const read = (...parts) => fs.readFileSync(path.join(ROOT, 'console', ...parts), 'utf8')

// For the checks that read files: the same scenario over one file with a fault put into it.
const faulty = (file, find, replace) => (...parts) => {
  const text = read(...parts)
  if (parts.join('/') !== file) return text
  assert.ok(text.includes(find), `mutant text not found in ${file}: ${find}`)
  return text.replace(find, replace)
}
const faultCaught = (name, scenario, file, find, replace) => check(`red when ${name}`, async () => {
  const source = faulty(file, find, replace)
  assert.ok(read(...file.split('/')).includes(find), `mutant text not found in ${file}`)
  await assert.rejects(async () => scenario({ source }), assert.AssertionError)
})

async function headersEverywhere(options) {
  const t = createConsole(options)
  const b = t.browser()
  const seen = [await b.get('/setup')]
  await t.setup()
  seen.push(await t.signIn(b))
  for (const url of ['/', '/signin', '/home', '/plans', '/setup', '/app.js', '/app.css', '/console-id.txt', '/api/me', '/api/plans', '/no-such-page']) seen.push(await b.get(url))
  seen.push(await b.post('/api/signin', {}), await b.post('/api/signin', {}, { headers: { Origin: 'https://evil.example' } }))
  seen.push(await b.request('POST', '/api/signin', { body: '{' }), await b.request('DELETE', '/api/me'))
  seen.push(await t.browser().get('/api/me'))
  t.log.failOn = /FROM owner_account/
  seen.push(await b.get('/api/me'))
  t.env.CONSOLE_LIMITER = { limit: async () => ({ success: false }) }
  seen.push(await b.get('/api/me'))
  for (const res of seen) {
    const csp = res.headers.get('content-security-policy') || ''
    assert.ok(csp.includes("default-src 'none'") && csp.includes("script-src 'self'") && csp.includes("style-src 'self'"), `csp on ${res.status}`)
    assert.ok(csp.includes("frame-ancestors 'none'") && !csp.includes('unsafe') && !csp.includes('http'))
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(res.headers.get('referrer-policy'), 'same-origin')
    assert.equal(res.headers.get('cache-control'), 'no-store')
    assert.equal(res.headers.get('x-robots-tag'), 'noindex')
    assert.ok(res.headers.get('permissions-policy').includes('camera=()'))
    assert.ok(/max-age=\d{7,}/.test(res.headers.get('strict-transport-security')))
    assert.equal(res.headers.get('access-control-allow-origin'), null)
  }
  assert.deepEqual([...new Set(seen.map((r) => r.status))].sort(), [200, 302, 400, 401, 403, 404, 429, 500])
}
check('every answer carries the security headers', headersEverywhere)
mutant('no-store is dropped', { file: INDEX, find: "'Cache-Control': 'no-store',", replace: '' }, headersEverywhere)
mutant('headers are skipped on refusals', { file: INDEX, find: '  for (const [name, value] of Object.entries(SECURITY_HEADERS))', replace: '  if (response.status === 200) for (const [name, value] of Object.entries(SECURITY_HEADERS))' }, headersEverywhere)

async function errorsSayNothing(options) {
  const t = createConsole(options)
  await t.setup()
  const b = t.browser()
  t.log.failOn = /FROM owner_account/
  const res = await t.signIn(b)
  assert.equal(res.status, 500)
  assert.deepEqual(Object.keys(res.body).sort(), ['code', 'requestId'])
  assert.equal(res.body.code, 'server_error')
  t.log.failOn = null
  const malformed = await b.request('POST', '/api/signin', { body: '{"username":' })
  assert.deepEqual(Object.keys(malformed.body).sort(), ['code', 'requestId'])
  const big = await b.request('POST', '/api/signin', { body: JSON.stringify({ x: 'x'.repeat(9000) }) })
  assert.equal(big.status, 413)
  const form = await b.request('POST', '/api/signin', { body: 'a=b', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })
  assert.equal(form.status, 415)
}
check('errors answer a short code and a request id only', errorsSayNothing)
mutant('the exception message is returned', { file: INDEX, find: "return refuse(context, 500, 'server_error')", replace: "return refuse(context, 500, 'server_error', { error: String(error) })" }, errorsSayNothing)

// Every file of the folder is judged, so a new page cannot be missed.
const PUBLIC = fs.readdirSync(path.join(ROOT, 'console', 'public'))
// The style and script tags of a page, with tag and attribute names in small letters.
const loads = (html) => (html.match(/<(?:script|link)\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi) || [])
  .map((tag) => tag.replace(/^<[a-z]+|\s[a-z-]+(?=[\s=>/])/gi, (word) => word.toLowerCase()))
const style = (file) => `<link rel="stylesheet" href="/${file}">`
const script = (file) => `<script src="/${file}" defer>`
const OWN = [style('app.css'), script('text.js'), script('app.js')]
const OWN_BY_PAGE = { 'shops.html': [style('app.css'), style('shops.css'), script('text.js'), script('shops.js')] }

async function pagesAreOwnCode({ source: from = read }) {
  for (const name of PUBLIC.filter((file) => file.endsWith('.html'))) {
    const html = from('public', name)
    assert.deepEqual(loads(html), OWN_BY_PAGE[name] || OWN, `${name}: scripts and styles`)
    assert.ok(!/\son[a-z]+=|\sstyle=|<style|javascript:/i.test(html), `${name}: inline handler or style`)
    assert.ok(!/(src|href|action)\s*=\s*["']?\s*(https?:)?\/\//i.test(html), `${name}: third-party address`)
    // A base address would send the page's own "/x.js" somewhere else.
    assert.ok(!/<base[\s/>]/i.test(html), `${name}: base address`)
    for (const form of html.match(/<form[^>]*>/g) || []) assert.ok(form.includes('method="post"'), 'a form must never put a password in the address')
  }
  const code = PUBLIC.filter((file) => !file.endsWith('.html')).map((name) => from('public', name)).join('\n')
  assert.ok(!/https?:\/\/|innerHTML|eval\(|@import|url\(/.test(code))
}
check('pages load only their own script and style', pagesAreOwnCode)
faultCaught('a page takes a third-party script', pagesAreOwnCode, 'public/signin.html', '<script src="/app.js" defer></script>', '<script src="https://cdn.example/x.js"></script>')
faultCaught('a form would send a password in the address', pagesAreOwnCode, 'public/setup.html', '<form id="start" method="post" novalidate>', '<form id="start" novalidate>')
faultCaught('the home page takes a second script', pagesAreOwnCode, 'public/home.html', '<script src="/app.js" defer></script>', '<script src="/app.js" defer></script>\n<script src="/shops.js" defer></script>')
faultCaught('the shops script writes markup', pagesAreOwnCode, 'public/shops.js', 'node.textContent = text', 'node.innerHTML = text')
const SHOPS_SCRIPT = '<script src="/shops.js" defer></script>'
for (const [name, put] of [
  ['a script tag in capitals', `${SHOPS_SCRIPT}<SCRIPT src="/app.js"></SCRIPT>`],
  ['an inline script in capitals', `${SHOPS_SCRIPT}<SCRIPT>alert(1)</SCRIPT>`],
  ['a script hides behind data-src', '<script src="/x.js" data-src="/shops.js" defer></script>'],
  ['the own script stands twice', SHOPS_SCRIPT + SHOPS_SCRIPT],
  ['the page has no script', ''],
  ['a second style file', `${SHOPS_SCRIPT}<link rel="stylesheet" href="/x.css">`],
  ['an outside address in single quotes', `${SHOPS_SCRIPT}<img src='https://x.example/a.png'>`],
  ['a base address moves the own files', `<base href="/\\x.example/">${SHOPS_SCRIPT}`],
]) faultCaught(name, pagesAreOwnCode, 'public/shops.html', SHOPS_SCRIPT, put)

async function bothLanguages({ source: from = read }) {
  const source = from('public', 'app.js')
  const table = new Function(`${source.slice(source.indexOf('const TEXT'), source.indexOf('let language'))}; return TEXT`)()
  assert.deepEqual(Object.keys(table.km).sort(), Object.keys(table.en).sort())
  for (const [key, value] of Object.entries(table.km)) assert.ok(/[ក-៿]/.test(value), `no Khmer in ${key}`)
  const used = [...(read('public', 'signin.html') + read('public', 'setup.html') + read('public', 'home.html') + read('public', 'plans.html') + read('public', 'closed.html')).matchAll(/data-t="([a-z_]+)"/g)].map((m) => m[1])
  for (const key of used) assert.ok(table.en[key], `missing text ${key}`)
  const codes = ['signin_failed', 'too_many_attempts', 'setup_code_wrong', 'code_wrong', 'setup_expired', 'username_invalid',
    'password_too_short', 'password_edge_whitespace', 'password_too_long', 'password_known_leaked',
    'draft_changed', 'change_refused', 'limit_min', 'limit_order', 'limit_whole', 'needs', 'base', 'field_empty', 'six_digits', 'loading', 'limits_note']
  for (const key of codes) assert.ok(table.en[key], `no words for ${key}`)
  // The Shops page has its own table and its own words in the page.
  const shops = from('public', 'shops.js')
  const own = new Function(`${shops.slice(shops.indexOf('const TEXT'), shops.indexOf('const byId'))}; return TEXT`)()
  assert.deepEqual(Object.keys(own.km).sort(), Object.keys(own.en).sort())
  for (const [key, value] of Object.entries(own.km)) assert.ok(/[ក-៿]/.test(value), `no Khmer in shops ${key}`)
  for (const [, key] of from('public', 'shops.html').matchAll(/data-shops="([a-z_]+)"/g)) assert.ok(own.en[key], `missing shops text ${key}`)
}
check('every text exists in English and Khmer', bothLanguages)
faultCaught('a Khmer text is missing', bothLanguages, 'public/app.js', "setup_code_wrong: 'កូដរៀបចំមិនត្រឹមត្រូវ។', ", '')
faultCaught('a Khmer text of the Shops page is missing', bothLanguages, 'public/shops.js', "token_refused: 'សូមផ្ទុកឡើងវិញ។',", '')
faultCaught('a word in the Shops page has no text', bothLanguages, 'public/shops.html', 'data-shops="more"', 'data-shops="more_rows"')

async function auditOnlyGrows({ source: from = read }) {
  const dir = path.join(ROOT, 'console', 'src')
  const sources = fs.readdirSync(dir).map((f) => from('src', f)).join('\n')
  assert.ok(!/(DELETE\s+FROM|UPDATE|DROP\s+TABLE|REPLACE\s+INTO)\s+audit_log/i.test(sources))
}
check('no code path edits or deletes the audit log', auditOnlyGrows)
faultCaught('a route clears the audit log', auditOnlyGrows, 'src/session.ts', "{ sql: 'DELETE FROM sessions' }", "{ sql: 'DELETE FROM audit_log' }")

// Workers refuses to start a script that draws random values while its modules load.
async function startsInWorkers(options) {
  const real = crypto.getRandomValues
  let drawn = 0
  crypto.getRandomValues = (array) => { drawn += 1; return real.call(crypto, array) }
  try {
    createConsole({ ...options, env: { APP_ENCRYPTION_KEY: 'a'.repeat(64), PASSWORD_PEPPER: 'b'.repeat(64), SETUP_CODE: 'c'.repeat(32) } })
  } finally {
    crypto.getRandomValues = real
  }
  assert.equal(drawn, 0)
}
check('nothing random runs while the Worker loads', startsInWorkers)
mutant('a secret is generated at module scope', { file: 'console/src/signin.ts', find: "const DUMMY_TOTP_SECRET = 'A'.repeat(32)", replace: 'const DUMMY_TOTP_SECRET = String(crypto.getRandomValues(new Uint8Array(1)))' }, startsInWorkers)

// Node's clock on whatever machine runs this, not workerd's: printed, never asserted. The 10 ms Free
// limit can only be checked on a deployed Worker (see console-deploy.yml) before SETUP_CODE is set.
async function processorTime(options) {
  const t = createConsole(options)
  await t.setup()
  const { hashPassword, verifySignInPassword } = t.load('src/lib/passwordHash.ts')
  const { verifyTotpStep } = t.load('src/lib/totp.ts')
  const { decryptSecret } = t.load('src/lib/secretCrypto.ts')
  const stored = t.rows('SELECT password_hash, totp_secret FROM owner_account')[0]
  assert.ok(stored.password_hash.startsWith('$pbkdf2-sha256$i=10000$p=1$'), 'rounds raised past what fits 10 ms')
  const measure = async (rounds, fn) => {
    await fn()
    const before = process.cpuUsage()
    for (let i = 0; i < rounds; i += 1) await fn()
    const used = process.cpuUsage(before)
    return (used.user + used.system) / 1000 / rounds
  }
  const check = await measure(200, async () => {
    await verifySignInPassword(t.owner.password, stored.password_hash, t.env)
    await verifyTotpStep(await decryptSecret(stored.totp_secret, t.env.APP_ENCRYPTION_KEY), '000000', 1)
  })
  const hash = await measure(100, () => hashPassword(t.owner.password, t.env))
  // One warm-up call plus 50 measured: the database time of all 51 is taken off their average.
  t.log.ms = 0
  const whole = await measure(50, async () => { assert.equal((await t.signIn(t.browser())).status, 200) })
  const database = t.log.ms / 51
  const worker = whole - database
  const code = await measure(200, async () => verifyTotpStep(await decryptSecret(stored.totp_secret, t.env.APP_ENCRYPTION_KEY), '000000', 1))
  const derive = await measure(200, () => nodeCrypto.pbkdf2Sync(t.owner.password, 'salt-for-timing', 10000, 32, 'sha256'))
  process.stdout.write(`cpu ms per call: PBKDF2 10000 alone ${derive.toFixed(2)}, password hash ${hash.toFixed(2)}, code check ${code.toFixed(2)}, password + code check ${check.toFixed(2)}, whole sign-in request with in-process database ${whole.toFixed(2)}, of which outside the database ${worker.toFixed(2)}\n`)
}
check('the processor time of a sign-in is printed', processorTime)
// The release gate runs this file on busy machines: how long the work takes must never fail it.
check('a slow machine does not fail this file', () => processorTime({ mutate: { file: 'console/src/signin.ts', find: '  const db = getDb(c.env)\n', replace: '  const db = getDb(c.env)\n  let spin = 0\n  for (let i = 0; i < 3e7; i += 1) spin += i\n  if (spin < 0) return refuse(c, 500, \'server_error\')\n' } }))
mutant('the hashing rounds are raised', { file: 'src/lib/passwordHash.ts', find: 'PASSWORD_HASH_ITERATIONS = 10_000', replace: 'PASSWORD_HASH_ITERATIONS = 100_000' }, processorTime)

run()
