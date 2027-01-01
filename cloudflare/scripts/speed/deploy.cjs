'use strict'
// Makes, deploys and removes the three throw-away speed Workers and everything they need. Run only by the turso-speed workflow.
//   node scripts/speed/deploy.cjs make      a KV namespace for each Worker, an R2 bucket, and an empty D1 of this run's own
//   node scripts/speed/deploy.cjs deploy    the same code three times: on the Turso test database, on that D1, and on Turso
//                                           again with the limits of Cloudflare's Free plan
//   node scripts/speed/deploy.cjs remove    everything above; safe to run again, and alone
// The D1 is deleted by the id Cloudflare gave this run when it made it, never by a name from a list. A run that lost the id
// (its log says it) is cleaned up by pushing lane/turso-go-r4-clean-d1-<id>. An id of a shop is refused before anything else.
// Of wrangler's own output only the reason of a failure is printed, masked: the rest carries ids and the account's address.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const NAME = 'business-os-turso-speed'
/** One Worker for each side. Each keeps its own answers. */
const WORKERS = { turso: NAME, d1: `${NAME}-d1`, free: `${NAME}-free` }
const NAMES = { bucket: `${NAME}-files`, kv: { turso: `${NAME}-cache`, d1: `${NAME}-d1-cache`, free: `${NAME}-free-cache` } }
const HERE = __dirname
const TEMPLATE = path.join(HERE, 'wrangler.speed.toml')
const CONFIGS = { turso: path.join(HERE, 'wrangler.speed.generated.toml'), d1: path.join(HERE, 'wrangler.speed-d1.generated.toml'), free: path.join(HERE, 'wrangler.speed-free.generated.toml') }
/** The D1 this run made: { id, name }. */
const MADE_D1 = path.join(HERE, 'speed-d1.generated.json')

/**
 * Every run starts in an empty folder outside the repository: started inside it, a command without `-c` would look
 * upward and take the shop's own config.
 */
function wrangler(args, input, spawn = spawnSync) {
  const bin = path.join(HERE, '..', '..', 'node_modules', 'wrangler', 'bin', 'wrangler.js')
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'speed-wrangler-'))
  try {
    const run = spawn(process.execPath, [bin, ...args], { cwd, encoding: 'utf8', input, timeout: 900_000, env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' } })
    return { ok: run.status === 0, stdout: run.stdout ?? '', out: `${run.stdout ?? ''}\n${run.stderr ?? ''}` }
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true })
  }
}

/** Whatever could name the account, a person, a database or a key. */
const PRIVATE_ENV = ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'TURSO_TEST_DB_URL', 'TURSO_TEST_AUTH_TOKEN', 'SPEED_KEY', 'SPEED_PASSWORD']
function masked(text) {
  let out = text
  for (const name of PRIVATE_ENV) if (process.env[name]) out = out.split(process.env[name]).join('[secret]')
  return out
    .replace(/\b\w+:\/\/[^\s"'`)]+/g, '[address]')
    .replace(/[^\s"'`(]+@[^\s"'`)]+/g, '[mail]')
    .replace(/\b[\w-]+(?:\.[\w-]+)+\.(?:dev|io|com|net|org)\b/gi, '[address]')
    .replace(/(["'`])(?:(?!\1).)*\baccount\b(?:(?!\1).)*\1/gi, '[account]')
    .replace(/\baccounts?\/[^\s/]+/gi, 'accounts/[id]')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{20,}|\b[0-9a-f]{24,}\b/gi, '[id]')
    .replace(/[A-Za-z0-9+/_=-]{32,}/g, '[key]')
}

/** Why a command failed: its first error line and the one after it, which often holds the reason. */
function reasonOf(out) {
  const lines = out.replace(/\x1b\[[0-9;]*m/g, '').split('\n').map((line) => line.trim()).filter(Boolean)
  const at = lines.findIndex((line) => /\[ERROR\]|\berror\b|\bfailed\b/i.test(line))
  return masked((at < 0 ? lines.slice(-2) : lines.slice(at, at + 2)).join(' ')).slice(0, 300) || 'no answer'
}

/** Runs one command that must work; a failure says why. */
function must(step, args, input) {
  const result = wrangler(args, input)
  if (!result.ok) throw new Error(`${step} failed: ${reasonOf(result.out)}`)
  console.log(`${step}: done`)
  return result.out
}

const found = (step, out, pattern) => {
  const value = pattern.exec(out)?.[1]
  if (!value) throw new Error(`${step}: no id in the answer`)
  return value
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const D1_NAME = new RegExp(`^${NAME}-d1-\\d+$`)

/** Every D1 id a config of the repository names: the shops' own. */
function shopDatabases() {
  const root = path.join(HERE, '..', '..')
  const ids = fs.readdirSync(root).filter((name) => /^wrangler.*\.toml$/.test(name))
    .flatMap((name) => [...fs.readFileSync(path.join(root, name), 'utf8').matchAll(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi)].map((match) => match[0].toLowerCase()))
  if (!ids.length) throw new Error('the shop database ids could not be read: nothing is done to any D1')
  return new Set(ids)
}

function refuseShopDatabase(id) {
  if (!UUID.test(id)) throw new Error('this is not the id of a D1: nothing is done')
  if (shopDatabases().has(id)) throw new Error('this id belongs to a shop: nothing is done')
}

/** One question to Cloudflare's D1 address. 404 is an answer, every other refusal ends the run with its reason. */
async function d1Api(method, rest, body, ask = fetch) {
  const response = await ask(`https://api.cloudflare.com/client/v4/accounts/${process.env.CLOUDFLARE_ACCOUNT_ID}/d1/database${rest}`, {
    method, signal: AbortSignal.timeout(60_000), headers: { authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`, 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}) })
  const answer = await response.json().catch(() => null)
  if (response.status === 404) return null
  if (!response.ok || !answer?.success) throw new Error(`D1 ${method} refused: ${response.status} ${masked(String(answer?.errors?.[0]?.message ?? 'no reason')).slice(0, 200)}`)
  return answer.result
}

async function makeD1(run, ask) {
  const name = `${WORKERS.d1}-${run}`
  if (!D1_NAME.test(name)) throw new Error('the D1 of a run is named with the number of the run')
  const made = await d1Api('POST', '', { name, primary_location_hint: 'apac' }, ask)
  const id = String(made?.uuid ?? '')
  refuseShopDatabase(id)
  if (made.name !== name) throw new Error('Cloudflare answered with another D1: nothing is done to it')
  fs.writeFileSync(MADE_D1, JSON.stringify({ id, name }))
  console.log(`D1 made: ${name}, id ${id}`)
  return { id, name }
}

/** Deletes one D1 by its id, after Cloudflare says that this id carries the name of a speed run. */
async function deleteD1(id, ask) {
  refuseShopDatabase(id)
  const found = await d1Api('GET', `/${id}`, undefined, ask)
  if (!found) return console.log('D1: not there')
  if (found.uuid !== id || !D1_NAME.test(found.name)) throw new Error('this D1 is not of a speed run: it is left alone')
  await d1Api('DELETE', `/${id}`, undefined, ask)
  if (await d1Api('GET', `/${id}`, undefined, ask)) throw new Error(`D1 ${found.name} is still there, delete it by hand`)
  console.log(`removed: D1 ${found.name}`)
}

/**
 * The template with a Worker's own name and cache. The D1 of this run is the shop's database of one Worker and only the copy's
 * target of another; the third has none, and the limits of Cloudflare's Free plan instead.
 */
function configOf(template, side, kvId, d1) {
  const own = template.replace('__NAME__', WORKERS[side]).replace('__KV_ID__', kvId)
  if (side === 'free') return `${own.replace('PLAN_TIER = "paid"', 'PLAN_TIER = "free"')}\n[limits]\ncpu_ms = 10\nsubrequests = 50\n`
  return `${own}\n[[d1_databases]]\nbinding = "${side === 'd1' ? 'DB' : 'DB_COPY_TARGET'}"\ndatabase_name = "${d1.name}"\ndatabase_id = "${d1.id}"\n`
}

const pause = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }
/** wrangler asks about a new Worker right after the upload, and Cloudflare may not know it yet (10007): then once more. */
function onceMore(publish, rest = () => pause(10_000)) {
  try {
    return publish()
  } catch (error) {
    if (!/\[code: 10007\]/.test(error.message)) throw error
    console.log('publish: Cloudflare did not know the new Worker yet, once more')
    rest()
    return publish()
  }
}

/** The publish names Turso; no config file of this repository does. */
const publishArgs = (side) => ['deploy', '-c', CONFIGS[side], ...(side === 'd1' ? [] : ['--var', 'DB_BACKEND:libsql'])]

async function make() {
  const d1 = await makeD1(process.env.GITHUB_RUN_ID ?? '')
  const cache = (name) => found('cache', must('cache', ['kv', 'namespace', 'create', name]), /\bid"?\s*[=:]\s*"([0-9a-f]{32})"/i)
  const kv = Object.fromEntries(Object.entries(NAMES.kv).map(([side, name]) => [side, cache(name)]))
  must('file bucket', ['r2', 'bucket', 'create', NAMES.bucket])
  for (const side of Object.keys(CONFIGS)) fs.writeFileSync(CONFIGS[side], configOf(fs.readFileSync(TEMPLATE, 'utf8'), side, kv[side], d1))
}

function deploy() {
  // The Worker on D1 gets no Turso key.
  const key = { SPEED_KEY: process.env.SPEED_KEY }
  const onTurso = { ...key, TURSO_DB_URL: process.env.TURSO_TEST_DB_URL, TURSO_AUTH_TOKEN: process.env.TURSO_TEST_AUTH_TOKEN }
  const secrets = { turso: onTurso, d1: key, free: onTurso }
  if (Object.values(onTurso).some((value) => !value)) throw new Error('a secret of this run is missing')
  const publish = (side, variable) => {
    const url = found('publish', onceMore(() => must('publish', publishArgs(side))), new RegExp(`(https://${WORKERS[side]}\\.[a-z0-9-]+\\.workers\\.dev)`, 'i'))
    console.log(`::add-mask::${url}`)
    // From standard input: no secret is ever a file or an argument.
    must('secrets', ['secret', 'bulk', '-c', CONFIGS[side]], JSON.stringify(secrets[side]))
    if (process.env.GITHUB_ENV) fs.appendFileSync(process.env.GITHUB_ENV, `${variable}=${url}\n`)
  }
  publish('turso', 'SPEED_URL')
  publish('d1', 'SPEED_D1_URL')
  // Whether an account may set limits this low is not documented: refused, the other two are measured without it.
  try {
    publish('free', 'SPEED_FREE_URL')
  } catch (error) {
    console.log(`::warning::no Worker with the Free limits: ${masked(error.message)}`)
  }
}

const jsonList = (text) => JSON.parse(text.slice(text.indexOf('['), text.lastIndexOf(']') + 1))

/** What of ours is still on the account, by looking. What cannot be read counts as still there. */
async function leftovers(run = wrangler, ask = fetch) {
  const left = []
  // Only looked at: a D1 is never deleted because it stands in this list.
  try {
    left.push(...(await d1Api('GET', `?name=${NAME}&per_page=100`, undefined, ask)).filter((one) => one.name.startsWith(NAME)).map((one) => `D1 ${one.name}, id ${one.uuid}`))
  } catch {
    left.push('D1 (list not read)')
  }
  const listed = (what, args, namesIn) => {
    const result = run(args)
    try {
      if (!result.ok) throw new Error('refused')
      left.push(...namesIn(result.stdout).filter((name) => name.startsWith(NAME)).map((name) => `${what} ${name}`))
    } catch {
      left.push(`${what} (list not read)`)
    }
  }
  listed('cache', ['kv', 'namespace', 'list'], (text) => jsonList(text).map((one) => one.title))
  listed('file bucket', ['r2', 'bucket', 'list'], (text) => {
    if (!text.includes('Listing buckets')) throw new Error('not a list')
    return [...text.matchAll(/^name:\s+(\S+)/gm)].map((match) => match[1])
  })
  // The bucket list gives one page only, so the bucket and the Worker are also asked for by name.
  const absent = (what, args, saysAbsent) => {
    const result = run(args)
    if (result.ok) left.push(what)
    else if (!saysAbsent.test(result.out)) left.push(`${what} (not read)`)
  }
  absent(`file bucket ${NAMES.bucket}`, ['r2', 'bucket', 'info', NAMES.bucket], /code: 10006|bucket does not exist/i)
  for (const name of Object.values(WORKERS)) absent(`the Worker ${name}`, ['deployments', 'list', '--name', name, '--json'], /code: 10007|Worker does not exist/i)
  return [...new Set(left)]
}

/** Every step is tried, whatever the one before did; then the account is read, and what is still there is named. */
async function remove() {
  const attempt = (what, args) => {
    const result = wrangler(args)
    console.log(result.ok ? `removed: ${what}` : `not removed: ${what} (${reasonOf(result.out)})`)
  }
  for (const name of Object.values(WORKERS)) attempt(`the Worker ${name}`, ['delete', '--name', name, '--force'])
  const list = wrangler(['kv', 'namespace', 'list'])
  if (list.ok) {
    // Only namespaces of exactly these names: the account holds the shop's own too.
    for (const space of jsonList(list.stdout).filter((one) => Object.values(NAMES.kv).includes(one.title))) attempt('cache', ['kv', 'namespace', 'delete', '--namespace-id', space.id])
  }
  attempt('file bucket', ['r2', 'bucket', 'delete', NAMES.bucket])
  for (const config of Object.values(CONFIGS)) fs.rmSync(config, { force: true })
  // The id this run got back when it made the D1, or the one a person named in the branch of a clean-up.
  const d1 = fs.existsSync(MADE_D1) ? JSON.parse(fs.readFileSync(MADE_D1, 'utf8')).id : /^lane\/turso-go-r4-clean-d1-(.+)$/.exec(process.env.GITHUB_REF_NAME ?? '')?.[1]
  if (d1) await deleteD1(d1).catch((error) => console.log(`not removed: D1 (${masked(error.message)})`))
  const left = await leftovers()
  if (left.length) throw new Error(`still there, remove by hand: ${left.join(', ')}`)
  console.log('nothing of this run is left')
}

module.exports = { configOf, publishArgs, onceMore, wrangler, leftovers, makeD1, deleteD1, shopDatabases, masked, reasonOf, NAME, NAMES, WORKERS, MADE_D1 }

if (require.main === module) {
  const run = { make, deploy, remove }[process.argv[2]]
  Promise.resolve().then(() => {
    if (!run) throw new Error('make, deploy or remove')
    return run()
  }).catch((error) => {
    console.log(`::error::${masked(String(error.message).split('\n')[0])}`)
    process.exitCode = 1
  })
}
