// A fresh copy of the Worker answers the pages, the build files, robots.txt, sitemap.xml and /health from src/entry.ts alone and loads the app
// (src/index.ts) and the files behind /api when they are asked for. This holds what makes that true and safe:
//   1. the size of what a fresh copy runs before its first answer, and before any answer of /api;
//   2. the door's answers are the app's own, and the app is not loaded for them;
//   3. what the door cannot answer (an error, unusable database settings) goes to the app;
//   4. a file behind /api that cannot be loaded is an error like any other: answered, reported, and asked for again by the next request;
//   5. a file that hands a function to another file when it is loaded is loaded by the one that needs it: nothing is there from the start any more.
// The addresses themselves are walked by test-route-table-pure.cjs; the real runtime (timed jobs, queues, sockets) by test-light-start-native.cjs.
//
// Run: node scripts/test-light-start-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { build } = require('esbuild')
const ts = require('typescript')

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

/** What a file does, outside every function, to something it imported from another file here: a call whose result nobody takes, or a value written into it. */
function handOvers(name, source) {
  const tree = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true), imported = new Map(), found = []
  for (const { importClause, moduleSpecifier } of tree.statements.filter(ts.isImportDeclaration)) {
    if (!importClause || !moduleSpecifier.text.startsWith('.')) continue
    const names = importClause.namedBindings
    for (const one of [importClause, ...(names ? names.elements ?? [names] : [])]) if (one.name) imported.set(one.name.text, path.posix.join(path.posix.dirname(name), `${moduleSpecifier.text}.ts`))
  }
  const visit = (node) => {
    if (ts.isFunctionLike(node) || ts.isClassLike(node)) return
    if (ts.isExpressionStatement(node)) {
      const inner = ts.isVoidExpression(node.expression) ? node.expression.expression : node.expression
      let target = ts.isCallExpression(inner) ? inner.expression : ts.isBinaryExpression(inner) ? inner.left : null
      const call = target?.getText(tree)
      while (target?.expression) target = target.expression
      if (target && imported.has(target.text)) found.push({ giver: name, call, waits: imported.get(target.text) })
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return found
}

const LATE_FILE = "() => import('./routes/returns')"
async function worker() {
  assert.ok(read('src/index.ts').includes(LATE_FILE), 'the line whose load the test makes fail')
  const out = await build({ ...settings, minify: false, platform: 'node', external: ['node:*'], stdin: { contents: "export { default as entry } from './src/entry'\nexport { default as app } from './src/index'", resolveDir: ROOT, loader: 'ts' },
    alias: { 'cloudflare:workers': path.join(__dirname, 'read-budget', 'cloudflare-workers-stub.mjs') },
    plugins: [{ name: 'count-app-requests', setup: (b) => b.onLoad({ filter: /src[\\/]index\.ts$/ }, (args) => ({ contents: fs.readFileSync(args.path, 'utf8').replace(/\r\n/g, '\n').replace('  fetch: async (request: Request, env: Env, ctx: ExecutionContext) =>', (found) => `${found} (globalThis.appRequests = (globalThis.appRequests || 0) + 1) &&`)
      .replace(LATE_FILE, `() => ((globalThis as any).failLoads-- > 0 ? Promise.reject(new Error('synthetic load failure')) : import('./routes/returns'))`), loader: 'ts' })) }] })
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

  // A database that holds nothing; `missing` names a table it does not even have.
  const emptyDb = (missing) => {
    const statement = (sql) => { const answer = async () => { if (missing && sql.includes(missing)) throw new Error(`D1_ERROR: no such table: ${missing}: SQLITE_ERROR`); return { results: [], success: true, meta: { changes: 0 } } }; const one = { bind: () => one, all: answer, run: answer, first: async () => (await answer()).results[0] ?? null, raw: async () => (await answer()).results }; return one }
    return { prepare: statement, batch: async (list) => list.map(() => ({ results: [], success: true, meta: { changes: 0 } })), exec: async () => ({}) }
  }
  const cache = { get: async () => null, put: async () => {}, delete: async () => {}, getWithMetadata: async () => ({ value: null, metadata: null }) }
  await check('a file behind /api that cannot be loaded is answered and reported as any error, and the next request loads it', async () => {
    const [errors, network, reports] = [console.error, globalThis.fetch, []]
    console.error = () => {}
    globalThis.fetch = async (_url, init) => { reports.push(String(init.body)); return new Response('') }
    const env = { STATIC_ASSETS: assets, DB: emptyDb(), CACHE: cache, SENTRY_DSN: 'https://key@o1.ingest.example.test/2' }
    try {
      const healthy = await ask(entry, 'https://admin.example.test/api/branches', { env })
      assert.equal(healthy.status, 401, 'control: a signed-out request reaches its file')
      globalThis.failLoads = 2
      const failed = await ask(entry, 'https://admin.example.test/api/returns', { env })
      assert.equal(failed.status, 500)
      assert.deepEqual(JSON.parse(failed.body), { success: false, error: 'Something went wrong processing that request. Please try again.' })
      for (const name of ['strict-transport-security', 'x-content-type-options', 'cache-control']) assert.equal(failed.headers[name], healthy.headers[name], name)
      assert.equal(reports.length, 1, 'one report')
      assert.match(reports[0], /synthetic load failure/)
      assert.equal((await ask(entry, 'https://shop.example.test/api/returns', { env })).status, 404, 'the shop host still learns nothing of a staff address')
      assert.equal(globalThis.failLoads, 0, 'the second request asked for the file again')
      assert.equal((await ask(entry, 'https://admin.example.test/api/returns', { env })).status, 401, 'and once it loads, it answers')
    } finally { console.error = errors; globalThis.fetch = network; globalThis.failLoads = 0 }
  })
  await check('the look for a waiting shift overview says nothing on a database without its table, and speaks of any other fault', async () => {
    const [errors, now, said] = [console.error, Date.now, []]
    console.error = (...words) => { said.push(words.map(String).join(' ')) }
    try {
      for (const [missing, lines] of [['telegram_scheduled_sends', 0], ['', 1]]) {
        const real = emptyDb(missing), DB = { ...real, prepare: (sql) => { if (!missing && sql.includes('telegram_scheduled_sends')) throw new Error('synthetic'); return real.prepare(sql) } }
        const at = now() + (lines + 1) * 60_000
        Date.now = () => at
        said.length = 0
        await ask(entry, 'https://admin.example.test/api/branches', { env: { STATIC_ASSETS: assets, DB, CACHE: cache } })
        await new Promise((resolve) => setTimeout(resolve, 50))
        assert.equal(said.filter((line) => line.includes('overview drain failed')).length, lines, said.join('\n'))
      }
    } finally { console.error = errors; Date.now = now }
  })

  // Every file that reaches into another one when it is loaded: the file that waits for what it hands over must load it itself. A hook on globalThis is looked up by many: its file must be part of what every request loads.
  const everywhere = fs.readdirSync(SRC, { recursive: true }).map((name) => String(name).replace(/\\/g, '/')).filter((name) => name.endsWith('.ts'))
  const text = new Map(everywhere.map((name) => [name, read(`src/${name}`)]))
  const always = new Set()
  const imports = (name) => [...text.get(name).matchAll(/^(?:import|export)\s+(?!type\b)(?:[^'"]*?\sfrom\s+)?'(\.[^']+)'/gm)].map((match) => path.posix.join(path.posix.dirname(name), `${match[1]}.ts`))
  const follow = (name) => { if (!always.has(name) && text.has(name)) { always.add(name); imports(name).forEach(follow) } }
  follow('index.ts')
  await check('a function handed over when a file is loaded is fetched by the file that waits for it', async () => {
    const sample = "import { keep } from './keeper'\nimport * as all from './all'\nkeep(one)\nif (ready) all.list.push(two)\nall.three = 3\nfunction later() { keep(four) }\nconst five = keep(5)\nown(6)"
    assert.deepEqual(handOvers('lib/a.ts', sample).map(({ call, waits }) => `${call} ${waits}`), ['keep lib/keeper.ts', 'all.list.push lib/all.ts', 'all.three lib/all.ts'], 'control: any name, and only what happens at load')
    const givers = everywhere.flatMap((name) => handOvers(name, text.get(name)))
    assert.deepEqual(givers.map(({ call }) => call).sort(), ['addSealListener', 'installReviewAlerts', 'registerInlineImportRunner', 'registerMergeFold', 'registerProductMergeGroupRedo'], 'the ones known; a new one needs the same care')
    for (const { giver, call, waits } of givers) {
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
