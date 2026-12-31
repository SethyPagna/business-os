'use strict'
// The same questions to two versions of the Worker on the same made-up shop, and every answer compared whole. No network, no live data.
//
//   node scripts/same-answers/run.cjs [--old=<commit or cloudflare folder>] [--new=<commit or folder>] [--shop=lived,large] [--seed=1] [--parts=4] [--only=<pattern of addresses>]
//
// `old` is the released version named in base.txt when it is left out, `new` this checkout; the parts run beside each other. Each question is asked three times: on a Worker that knows nothing yet, at once again (what it kept), and at the end in another
// order (what it kept for somebody else's question). The first answers are compared between the versions, the others with the first answer of their own version.
// Ends with exit code 1 when an answer of the new version differs in more than an added field, and with 2 when the comparison itself could not be made.
const { execFileSync, spawn } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createExactWorld } = require('../harness/exact-world.cjs')
const { report } = require('./compare.cjs')
const { LIST, listed, matchRoute, largeShop, livedShop } = require('./shops.cjs')

const here = path.resolve(__dirname, '..', '..')

/** A commit as a folder of its own under `into`; a folder stays what it is. */
function checkoutOf(name, into) {
  if (!name) return here
  if (fs.existsSync(path.join(name, 'src', 'index.ts'))) return path.resolve(name)
  const git = (...args) => execFileSync('git', ['-C', path.join(here, '..'), ...args], { encoding: 'utf8', maxBuffer: 1 << 28 }).trim()
  const sha = git('rev-parse', '--verify', `${name}^{commit}`), to = path.join(into, sha.slice(0, 12))
  if (!fs.existsSync(to)) {
    fs.mkdirSync(to)
    git('archive', '-o', path.join(to, 'tree.tar'), sha, 'cloudflare/src', 'cloudflare/migrations', 'cloudflare/package.json', 'cloudflare/wrangler.toml')
    execFileSync('tar', ['-xf', 'tree.tar'], { cwd: to })
    fs.rmSync(path.join(to, 'tree.tar'))
  }
  return path.join(to, 'cloudflare')
}

/** Asks both versions; `edits` plants a fault in the new one, `spoil` in its rows (the controls). */
async function askBoth({ old, now, database, questions, folder, edits, spoil, again = true }) {
  const routes = {}
  const open = async (checkout, name, sourceEdits) => {
    globalThis.__sameAnswers = { routes: [] }
    const file = path.join(folder, `${name}.sqlite`)
    fs.copyFileSync(database.file, file)
    const world = await createExactWorld({ checkout, database: { ...database, file }, sourceEdits: { bundle: [LIST, ...sourceEdits] } })
    routes[name] = await listed(world)
    world.fresh()
    world.raw.exec('PRAGMA synchronous = OFF')
    return world
  }
  const before = await open(old, 'old', []), after = await open(now, 'new', edits ?? [])
  try {
    if (spoil) spoil(after)
    const between = report(), kept = { old: report(), new: report() }, firsts = [], statuses = new Map(), slow = { old: 0, new: 0 }, statements = { old: 0, new: 0 }
    let switches = null
    const ask = async (world, q, name) => { const t = performance.now(); const answer = await world.send(q.method ?? 'GET', q.url, q.body, { as: q.as }); slow[name] += performance.now() - t; statements[name] += answer.statements; return answer }
    const ready = (q) => {
      const wanted = q.switches.join()
      if (switches === wanted) return
      for (const world of [before, after]) { world.setSwitches(q.switches); world.fresh() }
      switches = wanted
    }
    const text = (q) => `${q.method ?? 'GET'} ${q.url}  as ${q.as ?? 'a visitor'}${q.switches.length ? `, switches ${q.switches.length > 4 ? `${q.switches.length} on` : q.switches.join(' ')}` : ''}`
    // An address the old version does not have has no answer to compare with.
    const place = (name, q) => matchRoute(routes[name], q.method ?? 'GET', q.url.split('?')[0])?.route, had = new Set(routes.old.map((r) => r.route)), added = new Set()
    const known = (q) => { const route = place('new', q); if (!route || had.has(route)) return true; added.add(route); return false }
    const ordered = questions.filter(known).sort((a, b) => a.switches.join().localeCompare(b.switches.join()))
    for (const q of ordered) {
      ready(q)
      const one = await ask(before, q, 'old')
      const two = await ask(after, q, 'new')
      statuses.set(one.status, (statuses.get(one.status) ?? 0) + 1)
      between.add(q.address, text(q), one, two)
      if (again) { kept.old.add(q.address, text(q), one, await ask(before, q, 'old')); kept.new.add(q.address, text(q), two, await ask(after, q, 'new')); firsts.push([q, one, two]) }
    }
    // The same questions once more in another order, on Workers that still hold what they kept.
    if (again) for (const [q, one, two] of firsts.map((entry, i) => [(i * 7919) % 104729, entry]).sort((a, b) => a[1][0].switches.join().localeCompare(b[1][0].switches.join()) || a[0] - b[0]).map(([, entry]) => entry)) {
      ready(q)
      kept.old.add(q.address, `${text(q)}, later`, one, await ask(before, q, 'old')); kept.new.add(q.address, `${text(q)}, later`, two, await ask(after, q, 'new'))
    }
    // What the old version answers differently the second time as well is not the new version's doing.
    const oldToo = new Set(kept.old.faults().map((line) => `${line.address}|${line.path}`))
    return { between, statuses, slow, statements, added: [...added], forgetful: kept.new.faults().filter((line) => !oldToo.has(`${line.address}|${line.path}`)) }
  } finally { before.dispose(); after.dispose() }
}

/** A file somebody still holds must not hide what went wrong before. */
const forget = (folder) => { try { fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }) } catch (error) { console.error(`left behind: ${folder} (${error.code})`) } }

/** One part of the questions about one saved shop; what it found goes to a file, so that several parts can run beside each other. */
async function part({ old, now, folder, kind, index, parts, only }) {
  const { database, questions } = JSON.parse(fs.readFileSync(path.join(folder, `${kind}.json`), 'utf8'))
  const own = path.join(folder, `${kind}-${index}`)
  fs.mkdirSync(own)
  const wanted = questions.filter((q) => !only || new RegExp(only).test(q.address)).filter((_, i) => i % parts === index)
  const { between, forgetful, statuses, slow, statements, added } = await askBoth({ old, now, database, questions: wanted, folder: own })
  fs.writeFileSync(path.join(folder, `${kind}-${index}.json`), JSON.stringify({ asked: between.asked, equal: between.equal, moments: [...between.moments], lines: between.lines(), forgetful, statuses: [...statuses], slow, statements, added }))
}

const print = (kind, results) => {
  const joined = (name) => { const all = new Map(); for (const result of results) for (const line of result[name]) { const key = `${line.address}|${line.path}|${line.kind}`, one = all.get(key); if (one) { one.times += line.times; one.questions += line.questions } else all.set(key, { ...line }) } return [...all.values()].sort((x, y) => (y.kind === 'field added') - (x.kind === 'field added') || x.address.localeCompare(y.address)) }
  const lines = joined('lines'), forgetful = joined('forgetful'), sum = (of) => results.reduce((all, result) => all + of(result), 0), statuses = new Map()
  for (const result of results) for (const [status, n] of result.statuses) statuses.set(status, (statuses.get(status) ?? 0) + n)
  for (const line of lines) console.log(`${line.kind === 'field added' ? 'note' : 'DIFF'} ${line.address}  ${line.path || '(whole answer)'}  ${line.kind}, ${line.times} times in ${line.questions} questions | ${line.example.question} | before ${line.example.before} | after ${line.example.after}`)
  for (const line of forgetful) console.log(`KEPT ${line.address}  ${line.path}  ${line.kind}, ${line.times} times: the new version answers its own question differently the next time | ${line.example.question} | first ${line.example.before} | then ${line.example.after}`)
  if (!sum((r) => r.asked)) throw new Error(`the ${kind} shop was asked nothing`)
  const asked = sum((r) => r.asked), equal = sum((r) => r.equal), faults = lines.filter((line) => line.kind !== 'field added').length + forgetful.length
  console.log(`${kind} shop: ${asked} questions, ${equal} answered the same, ${asked - equal} not; answers of the old version ${[...statuses].sort().map(([status, n]) => `${status}: ${n}`).join(', ')}`)
  console.log(`${kind} shop: statements ${sum((r) => r.statements.old)} before and ${sum((r) => r.statements.new)} after; moments left out: ${[...new Set(results.flatMap((r) => r.moments))].sort().join(', ') || 'none'}; only in the new version, not asked: ${[...new Set(results.flatMap((r) => r.added))].sort().join(', ') || 'nothing'}`)
  return faults
}

async function main() {
  const given = Object.fromEntries(process.argv.slice(2).map((arg) => { const at = arg.indexOf('='); return at < 0 ? [arg.replace(/^--/, ''), true] : [arg.slice(2, at), arg.slice(at + 1)] }))
  if (given.job) return part(JSON.parse(given.job))
  const folder = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'same-answers-')), started = Date.now(), seconds = () => `${Math.round((Date.now() - started) / 1000)} s`
  let faults = 0
  try {
    const old = checkoutOf(given.old || fs.readFileSync(path.join(__dirname, 'base.txt'), 'utf8').trim(), folder), now = checkoutOf(given.new, folder), parts = Number(given.parts ?? 4)
    for (const kind of given.shop ? given.shop.split(',') : ['lived', 'large']) {
      const file = path.join(folder, `${kind}.sqlite`)
      const { failure, ...shop } = kind === 'large' ? await largeShop(old, file) : await livedShop(old, file, { seed: Number(given.seed ?? 1), length: Number(given.length ?? 60) })
      fs.writeFileSync(path.join(folder, `${kind}.json`), JSON.stringify(shop))
      console.log(`${kind} shop: ${shop.questions.length} questions, built after ${seconds()}${failure ? `; its walk stopped at step ${failure.at + 1}: ${failure.message}` : ''}`)
      // Every part is waited for, also when one has failed: the folder can only go when nobody reads it.
      const ends = await Promise.allSettled(Array.from({ length: parts }, (_, index) => new Promise((done, failed) => {
        const child = spawn(process.execPath, [__filename, `--job=${JSON.stringify({ old, now, folder, kind, index, parts, only: given.only })}`], { stdio: ['ignore', 'inherit', 'inherit'] })
        child.on('error', failed); child.on('close', (code) => (code === 0 ? done() : failed(new Error(`part ${index + 1} of the ${kind} shop ended with ${code}`))))
      })))
      for (const end of ends) if (end.status === 'rejected') throw end.reason
      faults += print(kind, Array.from({ length: parts }, (_, index) => JSON.parse(fs.readFileSync(path.join(folder, `${kind}-${index}.json`), 'utf8'))))
      console.log(`${kind} shop: done after ${seconds()}`)
    }
  } finally { forget(folder) }
  console.log(faults ? `NOT THE SAME: ${faults} kinds of difference` : 'SAME ANSWERS')
  process.exitCode = faults ? 1 : 0
}

if (require.main === module) main().catch((error) => { console.error(error); process.exitCode = 2 })
module.exports = { askBoth, checkoutOf, forget, here }
