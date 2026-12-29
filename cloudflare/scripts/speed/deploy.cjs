'use strict'
// Makes, deploys and removes the throw-away speed Worker and everything it needs. Run only by the turso-speed workflow.
//   node scripts/speed/deploy.cjs make          two D1 databases, a KV namespace, an R2 bucket; fills the D1 (SPEED_SHOP_SQL)
//   node scripts/speed/deploy.cjs deploy d1     the Worker on its own D1
//   node scripts/speed/deploy.cjs deploy turso  the same Worker on the Turso test database
//   node scripts/speed/deploy.cjs remove        everything above; safe to run again, and alone
// Wrangler's own output is never printed: it carries ids and the account's address.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const NAME = 'business-os-turso-speed'
const NAMES = { db: `${NAME}-db`, importDb: `${NAME}-import`, bucket: `${NAME}-files`, kv: `${NAME}-cache` }
const HERE = __dirname
const TEMPLATE = path.join(HERE, 'wrangler.speed.toml')
const CONFIG = path.join(HERE, 'wrangler.speed.generated.toml')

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

/** Runs one command that must work. What failed is named with Cloudflare's error code and nothing else. */
function must(step, args, input) {
  const result = wrangler(args, input)
  if (!result.ok) throw new Error(`${step} failed ${/\[code: (\d+)\]/.exec(result.out)?.[1] ?? ''}`.trim())
  console.log(`${step}: done`)
  return result.out
}

const found = (step, out, pattern) => {
  const value = pattern.exec(out)?.[1]
  if (!value) throw new Error(`${step}: no id in the answer`)
  return value
}

/** The template with this run's ids. */
const configOf = (template, ids) => template.replace('__DB_ID__', ids.db).replace('__IMPORT_DB_ID__', ids.importDb).replace('__KV_ID__', ids.kv)

/** The Turso publish alone names the database; no config file of this repository does. */
const publishArgs = (backend) => ['deploy', '-c', CONFIG, ...(backend === 'turso' ? ['--var', 'DB_BACKEND:libsql'] : [])]

const IDS = path.join(HERE, 'speed-ids.generated.json')
const writeConfig = () => fs.writeFileSync(CONFIG, configOf(fs.readFileSync(TEMPLATE, 'utf8'), JSON.parse(fs.readFileSync(IDS, 'utf8'))))

function make() {
  const uuid = /database_id\s*=\s*"([0-9a-f-]{36})"|"database_id"\s*:\s*"([0-9a-f-]{36})"/i
  const database = (step, name) => {
    const match = uuid.exec(must(step, ['d1', 'create', name, '--location', 'apac']))
    if (!match) throw new Error(`${step}: no id in the answer`)
    return match[1] ?? match[2]
  }
  const ids = { db: database('database', NAMES.db), importDb: database('import database', NAMES.importDb) }
  ids.kv = found('cache', must('cache', ['kv', 'namespace', 'create', NAMES.kv]), /\bid"?\s*[=:]\s*"([0-9a-f]{32})"/i)
  must('file bucket', ['r2', 'bucket', 'create', NAMES.bucket])
  fs.writeFileSync(IDS, JSON.stringify(ids))
  writeConfig()
  must('database updates', ['d1', 'migrations', 'apply', NAMES.db, '--remote', '-c', CONFIG])
  must('import database updates', ['d1', 'migrations', 'apply', NAMES.importDb, '--remote', '-c', CONFIG])
  must('the made-up shop', ['d1', 'execute', NAMES.db, '--remote', '-y', '-c', CONFIG, '--file', process.env.SPEED_SHOP_SQL])
}

function deploy(backend) {
  writeConfig()
  const out = must(`publish on ${backend}`, publishArgs(backend))
  const url = found('publish', out, /(https:\/\/business-os-turso-speed\.[a-z0-9-]+\.workers\.dev)/i)
  const secrets = { SPEED_KEY: process.env.SPEED_KEY }
  if (backend === 'turso') Object.assign(secrets, { TURSO_DB_URL: process.env.TURSO_TEST_DB_URL, TURSO_AUTH_TOKEN: process.env.TURSO_TEST_AUTH_TOKEN })
  if (Object.values(secrets).some((value) => !value)) throw new Error('a secret of this run is missing')
  // From standard input: no secret is ever a file or an argument.
  must('secrets', ['secret', 'bulk', '-c', CONFIG], JSON.stringify(secrets))
  console.log(`::add-mask::${url}`)
  if (process.env.GITHUB_ENV) fs.appendFileSync(process.env.GITHUB_ENV, `SPEED_URL=${url}\n`)
}

const jsonList = (text) => JSON.parse(text.slice(text.indexOf('['), text.lastIndexOf(']') + 1))

/** What of ours is still on the account, by looking. What cannot be read counts as still there. */
function leftovers(run = wrangler) {
  const left = []
  const listed = (what, args, namesIn) => {
    const result = run(args)
    try {
      if (!result.ok) throw new Error('refused')
      left.push(...namesIn(result.stdout).filter((name) => name.startsWith(NAME)).map((name) => `${what} ${name}`))
    } catch {
      left.push(`${what} (list not read)`)
    }
  }
  listed('database', ['d1', 'list', '--json'], (text) => jsonList(text).map((one) => one.name))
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
  absent(`the Worker ${NAME}`, ['deployments', 'list', '--name', NAME, '--json'], /code: 10007|Worker does not exist/i)
  return [...new Set(left)]
}

/** Every step is tried, whatever the one before did; then the account is read, and what is still there is named. */
function remove() {
  const attempt = (what, args) => console.log(`${wrangler(args).ok ? 'removed' : 'not removed'}: ${what}`)
  attempt('the Worker', ['delete', '--name', NAME, '--force'])
  attempt('database', ['d1', 'delete', NAMES.db, '-y'])
  attempt('import database', ['d1', 'delete', NAMES.importDb, '-y'])
  const list = wrangler(['kv', 'namespace', 'list'])
  if (list.ok) {
    // Only a namespace of exactly this name: the account holds the shop's own too.
    for (const space of jsonList(list.stdout).filter((one) => one.title === NAMES.kv)) attempt('cache', ['kv', 'namespace', 'delete', '--namespace-id', space.id])
  }
  attempt('file bucket', ['r2', 'bucket', 'delete', NAMES.bucket])
  for (const file of [CONFIG, IDS]) fs.rmSync(file, { force: true })
  const left = leftovers()
  if (left.length) throw new Error(`still there, remove by hand: ${left.join(', ')}`)
  console.log('nothing of this run is left')
}

module.exports = { configOf, publishArgs, wrangler, leftovers, NAME, NAMES }

if (require.main === module) {
  const [command, backend] = process.argv.slice(2)
  try {
    if (command === 'make') make()
    else if (command === 'deploy' && ['d1', 'turso'].includes(backend)) deploy(backend)
    else if (command === 'remove') remove()
    else throw new Error('make, deploy d1|turso, or remove')
  } catch (error) {
    console.log(`::error::${String(error.message).split('\n')[0].replace(/https?:\/\/\S+/g, '[address]')}`)
    process.exitCode = 1
  }
}
