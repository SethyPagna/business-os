// The Worker names its router (src/index.ts). This proves that every address still finds the same handlers, in the same order and
// with the same parameters, as with Hono's default, and that the default is still the slow way round (it ends with the same router).
//
// Run: node scripts/test-route-table-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { build } = require('esbuild')
const { Hono } = require('hono')

const ROOT = path.join(__dirname, '..')
const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']

async function workerApp() {
  const out = await build({
    stdin: { contents: "export { app } from './src/index'", resolveDir: ROOT, loader: 'ts' }, bundle: true, write: false, platform: 'node', format: 'esm', target: 'es2022',
    conditions: ['workerd', 'worker', 'browser'], logLevel: 'error', alias: { 'cloudflare:workers': path.join(__dirname, 'read-budget', 'cloudflare-workers-stub.mjs') },
    plugins: [{ name: 'export-app', setup: (b) => b.onLoad({ filter: /src[\\/]index\.ts$/ }, (args) => ({ contents: `${fs.readFileSync(args.path, 'utf8')}\nexport { app }\n`, loader: 'ts' })) }],
  })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-table-'))
  try {
    fs.writeFileSync(path.join(dir, 'worker.mjs'), out.outputFiles[0].text)
    return (await import(`file:///${path.join(dir, 'worker.mjs').replace(/\\/g, '/')}`)).app
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

// Addresses a registered path answers, and near misses: a value for every parameter, two values for a star, a longer and a shorter address, a closing slash.
function addresses(route) {
  const filled = route.replace(/:(\w+)(\{[^}]*\})?\??/g, (_all, _name, rule) => (rule && /[\\][dD]|0-9/.test(rule) ? '42' : 'some-value'))
  const whole = filled.includes('*') ? [filled.replace('*', ''), filled.replace('/*', ''), filled.replace('*', 'one'), filled.replace('*', 'one/two')] : [filled]
  return whole.flatMap((one) => [one, `${one}/`, `${one}/more`, one.replace(/\/[^/]*$/, '')]).filter((one) => one.startsWith('/'))
}

// What a router found, as [place in the list of routes, parameters]: the routers hand their answers over in two shapes.
function found(router, method, address) {
  const [handlers, stash] = router.match(method, address)
  return handlers.map(([place, params]) => [place, Object.fromEntries(Object.entries(params).map(([name, value]) => [name, stash ? stash[value] : value]))])
}

async function main() {
  const app = await workerApp()
  assert.ok(app.routes.length > 800, `the whole Worker is loaded, not a part of it (${app.routes.length} routes)`)

  const before = new Hono().router
  const now = new app.router.constructor()
  app.routes.forEach((route, place) => { for (const router of [before, now]) router.add(route.method, route.path, place) })

  const list = [...new Set(app.routes.flatMap((route) => addresses(route.path)))]
  let answered = 0
  for (const address of list) for (const method of METHODS) {
    const expected = found(before, method, address)
    assert.deepEqual(found(now, method, address), expected, `${method} ${address}`)
    answered += expected.some(([place]) => app.routes[place].method !== 'ALL') ? 1 : 0
  }
  console.log(`PASS ${app.routes.length} routes: ${list.length} addresses by ${METHODS.length} methods find the same handlers and parameters (${answered} with a handler of their own)`)
  assert.ok(answered > 800, 'control: the addresses reach the routes')

  assert.equal(before.name, 'SmartRouter + TrieRouter', 'control: with these routes the default router ends as TrieRouter, after a failed attempt')
  assert.equal(app.router.name, 'TrieRouter', 'the Worker names the router itself, so no fresh copy builds the other one first')
  console.log('PASS the Worker starts with the router that the default one ends with')
}

main().catch((error) => { console.error(error); process.exit(1) })
