// The Worker names its router, answers a few addresses at its door (src/frontDoor.ts) and loads the files behind /api with the first request
// for them (src/index.ts, appFor). This walks every address of the whole Worker and proves that none of it changes an answer:
//   1. the router finds the same handlers, in the same order and with the same parameters, as Hono's default one;
//   2. the app a request gets finds the same handlers as an app that holds every file;
//   3. the door answers exactly the addresses whose answer is the door's own in the whole app too;
//   4. a route nobody named in the list, and a file mounted in the usual way, are found.
//
// Run: node scripts/test-route-table-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { build } = require('esbuild')
const { Hono } = require('hono')
const { findTargetHandler } = require('hono/utils/handler')

const ROOT = path.join(__dirname, '..')
const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']

async function workerParts() {
  const out = await build({
    stdin: { contents: "export * from './src/index'\nexport { frontDoor, hasAnswer } from './src/frontDoor'", resolveDir: ROOT, loader: 'ts' }, bundle: true, write: false, platform: 'node', format: 'esm', target: 'es2022',
    conditions: ['workerd', 'worker', 'browser'], logLevel: 'error', alias: { 'cloudflare:workers': path.join(__dirname, 'read-budget', 'cloudflare-workers-stub.mjs') },
    plugins: [{ name: 'export-parts', setup: (b) => b.onLoad({ filter: /src[\\/]index\.ts$/ }, (args) => ({ contents: `${fs.readFileSync(args.path, 'utf8')}\nexport { app, files, areas, areaOf, appFor }\n`, loader: 'ts' })) }],
  })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-table-'))
  try {
    fs.writeFileSync(path.join(dir, 'worker.mjs'), out.outputFiles[0].text)
    return await import(`file:///${path.join(dir, 'worker.mjs').replace(/\\/g, '/')}`)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

// Addresses a registered path answers, and near misses: a value for every parameter, two values for a star, a longer and a shorter address, a closing slash.
function addresses(route) {
  const filled = route.replace(/:(\w+)(\{[^}]*\})?\??/g, (_all, _name, rule) => (rule && /[\\][dD]|0-9/.test(rule) ? '42' : 'some-value'))
  const whole = filled.includes('*') ? [filled.replace('*', ''), filled.replace('/*', ''), filled.replace('*', 'one'), filled.replace('*', 'one/two')] : [filled]
  return whole.flatMap((one) => [one, `${one}/`, `${one}/more`, one.replace(/\/[^/]*$/, '')]).filter((one) => one.startsWith('/'))
}

// What a router found, as [what was registered, parameters]: the routers hand their answers over in two shapes.
function found(router, method, address) {
  const [handlers, stash] = router.match(method, address)
  return handlers.map(([entry, params]) => [entry, Object.fromEntries(Object.entries(params).map(([name, value]) => [name, stash ? stash[value] : value]))])
}
// The handlers of an app, as [handler, path, parameters]. A file with its own error answer is wrapped each time it is mounted: the handler inside counts.
const chain = (app, method, address) => found(app.router, method, address).map(([[handler, route], params]) => [findTargetHandler(handler), route.path, params])
const same = (one, other) => one.length === other.length && one.every(([handler, route, params], i) => handler === other[i][0] && route === other[i][1] && JSON.stringify(params) === JSON.stringify(other[i][2]))
const show = (found) => found.map(([handler, route]) => `${route} ${handler.name || '(no name)'}`).join('\n')

async function main() {
  const { app, files, areas, areaOf, appFor, frontDoor, hasAnswer } = await workerParts()
  for (const file of files) { const routes = await file.load(); file.load = async () => routes } // sync.ts builds its routes at every load: here once, to compare them
  const whole = await areaOf(files)
  assert.ok(whole.routes.length > 800 && app.routes.length < 250, `the whole Worker (${whole.routes.length} routes), and the part every request goes through (${app.routes.length})`)
  areas.clear()

  const before = new Hono().router
  const now = new app.router.constructor()
  whole.routes.forEach((route, place) => { for (const router of [before, now]) router.add(route.method, route.path, place) })

  const list = [...new Set([...whole.routes.flatMap((route) => addresses(route.path)), '/', '/api', '/api/', '/api//settings', '/api/%73ettings', '/API/settings', '/nothing', '/assets/x.js'])]
  let answered = 0, atTheDoor = 0
  const loaded = new Map()
  for (const address of list) for (const method of METHODS) {
    const expected = found(before, method, address)
    assert.deepEqual(found(now, method, address), expected, `the router: ${method} ${address}`)
    answered += expected.some(([place]) => whole.routes[place].method !== 'ALL') ? 1 : 0

    const request = new Request(`https://admin.example.test${address}`, { method })
    const asked = app.getPath(request)
    const verb = method === 'HEAD' ? 'GET' : method
    const area = await appFor(request)
    const [all, part] = [chain(whole, verb, asked), chain(area, verb, asked)]
    assert.ok(same(all, part), `${method} ${address}: the whole app has\n${show(all)}\n\nits own app has\n${show(part)}`)
    loaded.set(area, (loaded.get(area) ?? new Set()).add(address))

    const own = ([handler, route]) => !route.endsWith('*') || frontDoor.routes.some((one) => one.handler === handler && one.method !== 'ALL')
    const first = all.find(own)
    const doors = !!first && frontDoor.routes.some((route) => route.handler === first[0])
    assert.equal(hasAnswer(frontDoor, request), doors, `${method} ${address}: the door answers what the whole app answers with the door's own handler, and nothing else`)
    if (doors) {
      atTheDoor += 1
      assert.equal(chain(frontDoor, verb, asked).find(own)[0], first[0], `${method} ${address}: with the same handler`)
    }
  }
  assert.ok(answered > 800 && atTheDoor > 100, 'control: the addresses reach the routes and the door')
  console.log(`PASS ${whole.routes.length} routes: ${list.length} addresses by ${METHODS.length} methods find the same handlers and parameters with both routers (${answered} with a handler of their own)`)
  console.log(`PASS each of them finds the same handlers in the app it loads (${loaded.size} apps) as in the whole one`)
  console.log(`PASS the door answers ${atTheDoor} of them, each with the handler the whole app has for it`)

  assert.equal(before.name, 'SmartRouter + TrieRouter', 'control: with these routes the default router ends as TrieRouter, after a failed attempt')
  for (const one of [app, frontDoor, ...areas.values()]) assert.equal(one.router.name, 'TrieRouter', 'the Worker names the router itself, so no fresh copy builds the other one first')

  // A file at /api itself is loaded for the words it is listed with: each of them is needed.
  for (const file of files.filter(({ at }) => at === '/api')) {
    assert.deepEqual([...new Set((await file.load()).routes.map((route) => route.path.split('/')[1]))].sort(), [...file.words].sort(), 'the words of a file at /api are the first words of its routes')
  }
  const users = files.find(({ words }) => words.includes('users'))
  users.words = ['roles']
  app.route('/api/brand-new', new Hono().get('/list', (c) => c.text('here')))
  areas.clear()
  for (const address of ['/api/users', '/api/brand-new/list']) {
    const request = new Request(`https://admin.example.test${address}`)
    assert.ok(hasAnswer(await appFor(request), request), `${address} is found all the same`)
  }
  console.log('PASS a word nobody listed and a file mounted in the usual way are found')
}

main().catch((error) => { console.error(error); process.exit(1) })
