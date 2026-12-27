// A check and the code behind it always read the same parameter from an address, whatever way each of them reads it
// (src/lib/plainQueryNames.ts, mounted before every /api route), and two addresses a route answers differently never share a cached
// answer (src/lib/cacheKey.ts).
//
// Run: node scripts/test-one-reading-of-an-address-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { Hono } = require('hono')

const ROOT = path.join(__dirname, '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')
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

const HOST = 'https://admin.example.test'

;(async () => {
  const readings = (app) => { app.get('/api/x', (c) => c.json({ one: c.req.query('id') ?? null, all: c.req.query().id ?? null, list: c.req.queries('id')?.[0] ?? null, url: new URL(c.req.url).searchParams.get('id') })); return app }
  const agree = (row) => new Set(Object.values(row)).size === 1

  await check('the router alone can read one address in two ways (the reason for the rule)', async () => {
    const row = await (await readings(new Hono()).request(`${HOST}/api/x?%69d=2&id=1`)).json()
    assert.equal(agree(row), false, JSON.stringify(row))
  })

  await check('behind the rule every way of reading gives the same value, or the address is refused', async () => {
    const { plainQueryNames } = load('src/lib/plainQueryNames.ts')
    const guarded = new Hono()
    guarded.use('/api/*', plainQueryNames)
    readings(guarded)
    const parts = ['id=1', 'id=2', '%69d=3', 'i%64=4', '%2569d=5', 'id+=6', '+id=7', 'id', 'id=', 'other=8', 'ID=9', 'id=%31', 'other=%26id%3D3', 'id%3D3', '%', '%zz=1', '', '?id=4']
    let refused = 0
    for (const a of parts) for (const b of parts) for (const c of parts) {
      const query = [a, b, c].join('&')
      const answer = await guarded.request(`${HOST}/api/x?${query}`)
      if (answer.status === 400) { refused += 1; assert.equal((await answer.json()).code, 'query_name_refused'); continue }
      const row = await answer.json()
      assert.ok(agree(row), `${query}: ${JSON.stringify(row)}`)
    }
    assert.ok(refused > 0 && refused < parts.length ** 3)
  })

  await check('nothing real is refused: our pages, Google, the update check and monitors', () => {
    const { hasEncodedQueryName } = load('src/lib/plainQueryNames.ts')
    for (const address of [
      '/api/products', '/api/products?', '/api/products/search?page=1&pageSize=100&search=%E1%9E%80+a%2Bb&_v=abc123',
      '/api/customers?ids=1&ids=2&ids=3', '/api/customers/duplicate-check?phone=%2B85512345678&phone=012',
      '/api/auth/oauth/callback?state=eyJh.b%2Bc%3D&code=4%2F0Ab_x&scope=email+profile+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fuserinfo.email&authuser=0&hd=example.test&prompt=consent&iss=https%3A%2F%2Faccounts.google.com',
      '/api/auth/oauth/callback?error=access_denied&error_subtype=org_internal&state=x%2By',
      '/api/sales?id=5&limit=2&_detail=1766800000000-0.123', '/api/portal/bootstrap?lang=km', '/api/files/7/download?name=a%20b%25.pdf',
    ]) assert.equal(hasEncodedQueryName(`${HOST}${address}`), false, address)
  })

  await check('our pages write plain names only', () => {
    const src = path.join(ROOT, '..', 'frontend', 'src')
    const odd = []
    let names = 0
    for (const entry of fs.readdirSync(src, { recursive: true })) {
      const rel = String(entry)
      if (!/\.tsx?$/.test(rel)) continue
      const text = fs.readFileSync(path.join(src, rel), 'utf8')
      for (const match of text.matchAll(/(?:query|params|searchParams|search|qs)\.(?:set|append)\(\s*(['"`])(.*?)\1/gi)) {
        names += 1
        if (!/^[A-Za-z0-9._*-]+$/.test(match[2])) odd.push(`${rel}: ${match[2]}`)
      }
      for (const match of text.matchAll(/\/api\/[^'"`\s]*\?([A-Za-z0-9_%+[\]-]+)=/g)) {
        names += 1
        if (!/^[A-Za-z0-9._*-]+$/.test(match[1])) odd.push(`${rel}: ${match[1]}`)
      }
    }
    assert.ok(names > 20, `the scan sees the names (${names})`)
    assert.deepEqual(odd, [], 'a name that must be encoded would be refused by the server')
  })

  await check('the rule stands before the daily allowance, the sign-in and every route', () => {
    const index = read('src/index.ts')
    const at = index.indexOf("app.use('/api/*', plainQueryNames)")
    assert.ok(at > 0, 'mounted for every /api address')
    for (const later of ["app.use('/api/*', primePlan)", "app.use('/api/*', readBudgetAdmission)", "app.use('/api/*', phoneMaskResponses)", "app.route('/api/"]) {
      const place = index.indexOf(later)
      assert.ok(place > at, `${later} comes after it`)
    }
  })

  await check('two addresses with the same names in another order share a cached answer only when a route reads them alike', () => {
    const { canonicalParams } = load('src/lib/cacheKey.ts', { './readSwitches': {} })
    const key = (query) => canonicalParams(new URL(`${HOST}/api/x?${query}`))
    assert.equal(key('b=2&a=1&_v=9'), key('a=1&b=2'), 'the order of different names does not matter')
    assert.notEqual(key('branch=1&branch=2'), key('branch=2&branch=1'), 'the first value is the one that counts')
    assert.notEqual(key('q=%FF'), key('q=%FE'), 'bytes that are no text are two addresses, not one')
    assert.equal(key('q=%E1%9E%80'), key('q=\u1780'), 'Khmer text is one address however it is written')
  })

  if (failures) { console.error(`${failures} check(s) failed`); process.exit(1) }
  console.log('test-one-reading-of-an-address-pure.cjs: all checks passed')
})()
