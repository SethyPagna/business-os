// A fresh copy of the Worker answers the pages, the build files, robots.txt, sitemap.xml and /health from src/entry.ts alone and loads the app
// (src/index.ts) and the files behind /api when they are asked for. This holds what makes that true and safe:
//   1. the size of what a fresh copy runs before its first answer, and before any answer of /api;
//   2. the door's answers are the app's own, and the app is not loaded for them;
//   3. what the door cannot answer (an error, unusable database settings) goes to the app;
//   4. a file that hands a function to another file when it is loaded is loaded by the one that needs it: nothing is there from the start any more.
// The addresses themselves are walked by test-route-table-pure.cjs; the real runtime (timed jobs, queues, sockets) by test-light-start-native.cjs.
//
// Run: node scripts/test-light-start-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { build } = require('esbuild')

const ROOT = path.join(__dirname, '..')
const SRC = path.join(ROOT, 'src')
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/\r\n/g, '\n')
// KB of small code. A new `import` at the top of one of these files brings its whole tree along: load it where it is used, `await import(...)`.
const LIMITS = { door: 90, app: 300 }

const settings = {
  absWorkingDir: ROOT, bundle: true, format: 'esm', target: 'es2024', minify: true, keepNames: false, write: false, metafile: true, logLevel: 'error',
  conditions: ['workerd', 'worker', 'browser'], external: ['node:*', 'cloudflare:*', 'crypto'],
}

async function sizes() {
  const { metafile: { outputs } } = await build({ ...settings, entryPoints: { index: 'src/entry.ts' }, splitting: true, outdir: 'nowhere' })
  const partOf = (file) => Object.keys(outputs).find((name) => outputs[name].entryPoint === file)
  const reached = (names) => {
    const seen = new Set()
    const walk = (name) => { if (!seen.has(name)) { seen.add(name); outputs[name].imports.filter((one) => one.kind === 'import-statement' && !one.external).forEach((one) => walk(one.path)) } }
    names.forEach(walk)
    return seen
  }
  const door = reached([partOf('src/entry.ts')])
  const app = reached([partOf('src/entry.ts'), partOf('src/index.ts')])
  return { door, app, kb: (names) => Math.round([...names].reduce((sum, name) => sum + outputs[name].bytes, 0) / 1024),
    biggest: (names) => [...names].flatMap((name) => Object.entries(outputs[name].inputs)).sort((a, b) => b[1].bytesInOutput - a[1].bytesInOutput).slice(0, 12).map(([name, one]) => `${name} ${Math.round(one.bytesInOutput / 1024)} KB`).join('\n') }
}

async function worker() {
  const out = await build({ ...settings, minify: false, platform: 'node', external: ['node:*'], stdin: { contents: "export { default as entry } from './src/entry'\nexport { default as app } from './src/index'", resolveDir: ROOT, loader: 'ts' },
    alias: { 'cloudflare:workers': path.join(__dirname, 'read-budget', 'cloudflare-workers-stub.mjs') },
    plugins: [{ name: 'count-app-requests', setup: (b) => b.onLoad({ filter: /src[\\/]index\.ts$/ }, (args) => ({ contents: fs.readFileSync(args.path, 'utf8').replace(/\r\n/g, '\n').replace('  fetch: async (request: Request, env: Env, ctx: ExecutionContext) =>', (found) => `${found} (globalThis.appRequests = (globalThis.appRequests || 0) + 1) &&`), loader: 'ts' })) }] })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'light-start-'))
  try {
    fs.writeFileSync(path.join(dir, 'worker.mjs'), out.outputFiles[0].text)
    return await import(`file:///${path.join(dir, 'worker.mjs').replace(/\\/g, '/')}`)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

let passed = 0
const check = async (name, run) => { await run(); passed += 1; console.log(`PASS ${name}`) }

async function main() {
  const measured = await sizes()
  await check(`a fresh copy runs ${measured.kb(measured.door)} KB before it answers (at most ${LIMITS.door}), and ${measured.kb(measured.app)} KB before it loads a file behind /api (at most ${LIMITS.app})`, async () => {
    for (const part of ['door', 'app']) assert.ok(measured.kb(measured[part]) <= LIMITS[part], `${part}: ${measured.kb(measured[part])} KB; the biggest are\n${measured.biggest(measured[part])}`)
  })
  await check('both config files start the door', async () => {
    for (const file of ['wrangler.toml', 'wrangler.free.toml']) assert.match(read(file), /^main = "src\/entry\.ts"$/m, file)
  })

  const { entry, app } = await worker()
  const page = '<!doctype html><html><head><title>Shop</title></head><body></body></html>'
  const files = { '/': [200, 'text/html; charset=utf-8', page], '/assets/here.js': [200, 'text/javascript', 'export default 1'] }
  const assets = { fetch: async (request) => { const [status, type, body] = files[new URL(request.url).pathname] ?? files['/']; return new Response(body, { status, headers: { 'content-type': type, 'cache-control': 'public, max-age=31536000, immutable' } }) } }
  const ctx = { waitUntil() {}, passThroughOnException() {} }
  const ask = async (one, address, { method = 'GET', env = { STATIC_ASSETS: assets } } = {}) => {
    const response = await one.fetch(new Request(address, { method, headers: { accept: 'text/html' } }), env, ctx)
    return { status: response.status, headers: Object.fromEntries(response.headers), body: (await response.text()).replace(/"time":"[^"]*"/, '"time"') }
  }
  await check('the door answers as the app does (status, headers, body), on both hosts, and the app is not asked', async () => {
    for (const host of ['https://shop.example.test', 'https://admin.leangbeauty.com']) for (const address of ['/', '/index.html', '/login', '/products', '/assets/here.js', '/assets/gone.js', '/robots.txt', '/sitemap.xml', '/health']) for (const method of ['GET', 'HEAD']) {
      const expected = await ask(app, host + address, { method })
      globalThis.appRequests = 0
      const answer = await ask(entry, host + address, { method })
      assert.equal(globalThis.appRequests, 0, `${method} ${address} loaded the app`)
      assert.deepEqual(answer, expected, `${method} ${host}${address}`)
      assert.equal(answer.headers['strict-transport-security'], 'max-age=31536000; includeSubDomains', 'with the security headers')
    }
    assert.equal((await ask(entry, 'https://shop.example.test/assets/gone.js')).status, 404, 'control: a deleted build file is a 404')
    globalThis.appRequests = 0
    assert.equal((await ask(entry, 'https://shop.example.test/api/products')).status, 404, 'a staff address on the shop host')
    assert.equal(globalThis.appRequests, 1, 'control: everything else asks the app')
  })
  await check('an error at the door is answered and reported by the app; unusable database settings refuse a page as they refuse everything', async () => {
    const errors = console.error
    console.error = () => {}
    try {
      const broken = { STATIC_ASSETS: { fetch: async () => { throw new Error('synthetic') } } }
      const answer = await ask(entry, 'https://shop.example.test/', { env: broken })
      assert.equal(answer.status, 500)
      assert.equal(JSON.parse(answer.body).success, false, "the app's own answer, not the platform's error page")
      assert.equal((await ask(entry, 'https://shop.example.test/', { env: { STATIC_ASSETS: assets, DB_BACKEND: 'nonsense' } })).status, 503)
      assert.equal((await ask(entry, 'https://shop.example.test/robots.txt', { env: { DB_BACKEND: 'nonsense' } })).status, 503)
    } finally { console.error = errors }
  })

  // Every file that reaches into another one when it is loaded. `register…(` hands over a function: the file that waits for it must load the giver
  // itself. A hook on globalThis is looked up by many: its file must be part of what every request loads.
  const everywhere = fs.readdirSync(SRC, { recursive: true }).map((name) => String(name).replace(/\\/g, '/')).filter((name) => name.endsWith('.ts'))
  const text = new Map(everywhere.map((name) => [name, read(`src/${name}`)]))
  const always = new Set()
  const imports = (name) => [...text.get(name).matchAll(/^(?:import|export)\s+(?!type\b)(?:[^'"]*?\sfrom\s+)?'(\.[^']+)'/gm)].map((match) => path.posix.join(path.posix.dirname(name), `${match[1]}.ts`))
  const follow = (name) => { if (!always.has(name) && text.has(name)) { always.add(name); imports(name).forEach(follow) } }
  follow('index.ts')
  await check('a function handed over when a file is loaded is fetched by the file that waits for it', async () => {
    const givers = everywhere.flatMap((name) => [...text.get(name).matchAll(/^(register[A-Z]\w*)\(/gm)].map((match) => [name, match[1]])).filter(([name, call]) => !new RegExp(`function ${call}\\b`).test(text.get(name)))
    assert.deepEqual([...new Set(givers.map(([, call]) => call))].sort(), ['registerInlineImportRunner', 'registerMergeFold', 'registerProductMergeGroupRedo'], 'the ones known; a new one needs the same care')
    for (const [giver, call] of givers) {
      const waits = everywhere.find((name) => text.get(name).includes(`export function ${call}(`))
      const from = path.posix.relative(path.posix.dirname(waits), giver).replace(/\.ts$/, '').replace(/^(?!\.)/, './')
      assert.ok(always.has(giver) || text.get(waits).includes(`await import('${from}')`), `${waits} waits for ${call} from ${giver} and must load it`)
    }
  })
  await check('a hook on globalThis is set by a file every request loads', async () => {
    const setters = everywhere.filter((name) => /^;?\(globalThis as/m.test(text.get(name)) || /^export function installReviewAlerts/m.test(text.get(name)))
    assert.ok(setters.length >= 7, `the hooks are found (${setters.length})`)
    for (const name of setters) assert.ok(always.has(name), `${name} is loaded late: its hook would be missing until then`)
  })
  console.log(`${passed} checks passed`)
}

main().catch((error) => { console.error(error); process.exit(1) })
