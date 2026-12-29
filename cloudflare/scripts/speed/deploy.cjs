'use strict'
// Makes, deploys and removes the throw-away speed Worker and everything it needs. Run only by the turso-speed workflow.
//   node scripts/speed/deploy.cjs make      a KV namespace and an R2 bucket
//   node scripts/speed/deploy.cjs deploy    the Worker, on the Turso test database
//   node scripts/speed/deploy.cjs remove    everything above; safe to run again, and alone
// Of wrangler's own output only the reason of a failure is printed, masked: the rest carries ids and the account's address.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const NAME = 'business-os-turso-speed'
const NAMES = { bucket: `${NAME}-files`, kv: `${NAME}-cache` }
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

/** The template with this run's cache. */
const configOf = (template, kvId) => template.replace('__KV_ID__', kvId)

/** The publish names the database; no config file of this repository does. */
const publishArgs = () => ['deploy', '-c', CONFIG, '--var', 'DB_BACKEND:libsql']

function make() {
  const kvId = found('cache', must('cache', ['kv', 'namespace', 'create', NAMES.kv]), /\bid"?\s*[=:]\s*"([0-9a-f]{32})"/i)
  must('file bucket', ['r2', 'bucket', 'create', NAMES.bucket])
  fs.writeFileSync(CONFIG, configOf(fs.readFileSync(TEMPLATE, 'utf8'), kvId))
}

function deploy() {
  const secrets = { SPEED_KEY: process.env.SPEED_KEY, TURSO_DB_URL: process.env.TURSO_TEST_DB_URL, TURSO_AUTH_TOKEN: process.env.TURSO_TEST_AUTH_TOKEN }
  if (Object.values(secrets).some((value) => !value)) throw new Error('a secret of this run is missing')
  const url = found('publish', must('publish', publishArgs()), /(https:\/\/business-os-turso-speed\.[a-z0-9-]+\.workers\.dev)/i)
  console.log(`::add-mask::${url}`)
  // From standard input: no secret is ever a file or an argument.
  must('secrets', ['secret', 'bulk', '-c', CONFIG], JSON.stringify(secrets))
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
  const attempt = (what, args) => {
    const result = wrangler(args)
    console.log(result.ok ? `removed: ${what}` : `not removed: ${what} (${reasonOf(result.out)})`)
  }
  attempt('the Worker', ['delete', '--name', NAME, '--force'])
  const list = wrangler(['kv', 'namespace', 'list'])
  if (list.ok) {
    // Only a namespace of exactly this name: the account holds the shop's own too.
    for (const space of jsonList(list.stdout).filter((one) => one.title === NAMES.kv)) attempt('cache', ['kv', 'namespace', 'delete', '--namespace-id', space.id])
  }
  attempt('file bucket', ['r2', 'bucket', 'delete', NAMES.bucket])
  fs.rmSync(CONFIG, { force: true })
  const left = leftovers()
  if (left.length) throw new Error(`still there, remove by hand: ${left.join(', ')}`)
  console.log('nothing of this run is left')
}

module.exports = { configOf, publishArgs, wrangler, leftovers, masked, reasonOf, NAME, NAMES }

if (require.main === module) {
  const command = process.argv[2]
  try {
    if (command === 'make') make()
    else if (command === 'deploy') deploy()
    else if (command === 'remove') remove()
    else throw new Error('make, deploy or remove')
  } catch (error) {
    console.log(`::error::${masked(String(error.message).split('\n')[0])}`)
    process.exitCode = 1
  }
}
