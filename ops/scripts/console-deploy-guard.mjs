#!/usr/bin/env node
// Guard around the console deploy (.github/workflows/console-deploy.yml).
//
//   before   Refuses unless cloudflare/console/wrangler.toml describes the console and nothing else, and
//            no other Worker already has the console's name. Then writes the id of the database named
//            flexos-console into that file in this checkout. Never creates or changes anything in the account.
//   secrets  After the deploy: makes APP_ENCRYPTION_KEY and PASSWORD_PEPPER inside this run, only when the
//            Worker does not have them. Their values are never printed. Existing ones are never replaced.
//   after    Checks the public address.
//
// Usage: console-deploy-guard.mjs before|secrets|after [path to the console's wrangler.toml]
// Needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in the environment. Neither value is ever printed.

import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const WORKER_NAME = 'flexos-console'
export const DATABASE_NAME = 'flexos-console'
export const MARKER = 'flexos-console'
export const PLACEHOLDER_ID = '00000000-0000-0000-0000-000000000000'
export const SECRET_NAMES = ['APP_ENCRYPTION_KEY', 'PASSWORD_PEPPER']
// The one account the console lives in, as its workers.dev subdomain. Secrets for another account are refused.
export const EXPECTED_SUBDOMAIN = 'khshop'
// Every table the console's migrations make; a database holding anything else is somebody else's.
export const CONSOLE_TABLES = ['owner_account', 'recovery_codes', 'sessions', 'audit_log', 'rate_counters', 'login_lockouts', 'setup_marks', 'plan_draft', 'shop_requests', 'shops']
const SYSTEM_TABLES = ['d1_migrations', '_cf_KV', '_cf_METADATA', 'sqlite_sequence']
export const API = 'https://api.cloudflare.com/client/v4'
const MISSING_WORKER_CODE = 10007
export const CONFIG_PATH = fileURLToPath(new URL('../../cloudflare/console/wrangler.toml', import.meta.url))

export class GuardError extends Error {}

// The only settings the console's config may hold, and the value of each one that decides what is deployed where.
const ALLOWED = {
  '': { name: `"${WORKER_NAME}"`, main: '"src/index.ts"', compatibility_date: null, compatibility_flags: null, workers_dev: 'true', preview_urls: 'false' },
  '[assets]': { directory: '"./public"', binding: '"ASSETS"', run_worker_first: 'true', html_handling: '"none"', not_found_handling: '"none"' },
  '[[d1_databases]]': { binding: '"DB"', database_name: `"${DATABASE_NAME}"`, database_id: null, migrations_dir: '"migrations"' },
  '[[ratelimits]]': { name: '"CONSOLE_LIMITER"', namespace_id: null, simple: null },
  '[observability]': { enabled: null },
}

// Every line must be a comment, a known table or a known key, so no route, cron, other binding or account id gets in.
export function configProblems(text) {
  const problems = []
  const seen = new Set()
  let table = ''
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('[')) {
      table = line
      if (!ALLOWED[table]) problems.push(`table ${table} is not allowed`)
      else if (seen.has(table)) problems.push(`table ${table} appears twice`)
      seen.add(table)
      continue
    }
    const match = /^([A-Za-z0-9_]+)\s*=\s*(.+)$/.exec(line)
    const allowed = ALLOWED[table] || {}
    if (!match || !Object.prototype.hasOwnProperty.call(allowed, match[1])) {
      problems.push(`${table || 'top level'}: "${line}" is not allowed`)
      continue
    }
    const [, key, value] = match
    if (seen.has(`${table}.${key}`)) problems.push(`${key} is set twice`)
    seen.add(`${table}.${key}`)
    if (allowed[key] !== null && value !== allowed[key]) problems.push(`${key} must be ${allowed[key]}`)
  }
  for (const [name, keys] of Object.entries(ALLOWED)) {
    for (const [key, value] of Object.entries(keys)) {
      if (value !== null && !seen.has(`${name}.${key}`)) problems.push(`${key} is missing`)
    }
  }
  return problems
}

// The one active (not commented out) database_id line: its index and the value between the quotes.
function databaseIdLine(text) {
  const lines = String(text).split('\n')
  const at = lines.findIndex((line) => /^\s*database_id\s*=/.test(line))
  const value = /^\s*database_id\s*=\s*"([^"]*)"\s*$/.exec(lines[at] || '')?.[1]
  return { lines, at, value }
}

function makeApi(env, fetchImpl) {
  const token = env.CLOUDFLARE_API_TOKEN
  const account = env.CLOUDFLARE_ACCOUNT_ID
  if (!token || !account) throw new GuardError('CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID must be set.')
  return async (path, { method = 'GET', body } = {}) => {
    const res = await fetchImpl(`${API}/accounts/${account}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    })
    let json = null
    try { json = JSON.parse(await res.text()) } catch (e) { json = null }
    return { status: res.status, json }
  }
}

async function getPublic(fetchImpl, url) {
  const res = await fetchImpl(url, { cache: 'no-store', redirect: 'manual', signal: AbortSignal.timeout(15000) })
  const headers = {}
  res.headers.forEach((value, name) => { headers[name.toLowerCase()] = value })
  return { status: res.status, headers, text: await res.text() }
}

// outcome: what is true at this moment. Only the first step of the run may say that nothing was changed.
async function addressOf(api, outcome) {
  const res = await api('/workers/subdomain')
  const sub = res.status === 200 ? res.json?.result?.subdomain : null
  if (typeof sub !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/i.test(sub)) throw new GuardError('The account has no workers.dev subdomain, or it could not be read. ' + outcome)
  if (sub !== EXPECTED_SUBDOMAIN) throw new GuardError('This is not the console\'s account: its workers.dev subdomain differs. ' + outcome)
  return `https://${WORKER_NAME}.${sub}.workers.dev`
}

async function workerExists(api) {
  const res = await api(`/workers/scripts/${WORKER_NAME}/settings`)
  if (res.status === 200) return true
  if (res.status === 404 && res.json?.errors?.some((e) => e?.code === MISSING_WORKER_CODE)) return false
  throw new GuardError(`Could not tell whether the Worker exists (status ${res.status}). Nothing was changed.`)
}

export async function runBefore(env, { fetch: fetchImpl = fetch, log = console.log, readConfig = () => readFileSync(CONFIG_PATH, 'utf8'), writeConfig = (text) => writeFileSync(CONFIG_PATH, text) } = {}) {
  // First, so that a missing Cloudflare name stops the run before anything is read or asked.
  const api = makeApi(env, fetchImpl)
  const config = readConfig()
  const problems = configProblems(config)
  if (problems.length) {
    problems.forEach((p) => log('FAIL ' + p))
    throw new GuardError('The config is not the console\'s own. Nothing was changed.')
  }
  const address = await addressOf(api, 'Nothing was changed.')
  if (await workerExists(api)) {
    let marker = ''
    try {
      const got = await getPublic(fetchImpl, `${address}/console-id.txt`)
      if (got.status === 200) marker = got.text.trim()
    } catch (e) { marker = '' }
    if (marker !== MARKER) throw new GuardError(`A Worker named ${WORKER_NAME} already exists in this account and does not answer as the console. Nothing was changed.`)
    log(`The Worker named ${WORKER_NAME} is the console: updating it.`)
  } else {
    log('first deploy')
  }
  const found = await api(`/d1/database?name=${DATABASE_NAME}`)
  if (found.status !== 200 || !Array.isArray(found.json?.result)) throw new GuardError(`Could not list the D1 databases (status ${found.status}). Nothing was changed.`)
  const matches = found.json.result.filter((d) => d?.name === DATABASE_NAME && /^[0-9a-f-]{36}$/i.test(d.uuid || ''))
  if (matches.length !== 1) throw new GuardError(`Create one empty D1 database named ${DATABASE_NAME} in the Cloudflare page first. Nothing was changed.`)
  const id = matches[0].uuid
  const listed = await api(`/d1/database/${id}/query`, { method: 'POST', body: { sql: "SELECT name FROM sqlite_master WHERE type = 'table'" } })
  const rows = listed.json?.result?.[0]?.results
  if (listed.status !== 200 || listed.json?.success !== true || !Array.isArray(rows)) throw new GuardError(`Could not read the tables of the database (status ${listed.status}). Nothing was changed.`)
  const names = rows.map((row) => row?.name).filter((name) => !SYSTEM_TABLES.includes(name))
  const ownTablesOnly = !names.length || (names.every((name) => CONSOLE_TABLES.includes(name)) && names.includes('owner_account') && names.includes('setup_marks'))
  if (!ownTablesOnly) throw new GuardError(`The database named ${DATABASE_NAME} holds other data than the console's. Nothing was changed.`)
  const { lines, at, value } = databaseIdLine(config)
  if (value !== PLACEHOLDER_ID && value !== id) {
    throw new GuardError('The config names another database id than the database of that name. Nothing was changed.')
  }
  lines[at] = lines[at].replace(`"${value}"`, `"${id}"`)
  writeConfig(lines.join('\n'))
  const written = readConfig()
  if (configProblems(written).length || databaseIdLine(written).value !== id) {
    throw new GuardError('The written config does not name the database of that name. The run stops here.')
  }
  log('The database is there.')
  return 0
}

export async function runSecrets(env, { fetch: fetchImpl = fetch, log = console.log, random = () => randomBytes(32).toString('hex') } = {}) {
  const api = makeApi(env, fetchImpl)
  await addressOf(api, 'No secret was made.')
  const list = await api(`/workers/scripts/${WORKER_NAME}/secrets`)
  // An unreadable list must never look like "no secrets": a new pepper or key would break the owner's sign-in.
  if (list.status !== 200 || !Array.isArray(list.json?.result)) throw new GuardError(`Could not list the secrets (status ${list.status}). No secret was made.`)
  const have = new Set(list.json.result.map((s) => s?.name))
  for (const name of SECRET_NAMES) {
    if (have.has(name)) {
      log(`${name} is there: kept.`)
      continue
    }
    const put = await api(`/workers/scripts/${WORKER_NAME}/secrets`, { method: 'PUT', body: { name, text: random(), type: 'secret_text' } })
    if (put.status !== 200) throw new GuardError(`Could not set ${name} (status ${put.status}).`)
    log(`${name} was made.`)
  }
  return 0
}

export async function runAfter(env, { fetch: fetchImpl = fetch, log = console.log, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), tries = 36, everyMs = 5000 } = {}) {
  const base = await addressOf(makeApi(env, fetchImpl), 'The public address was not checked.')
  const wanted = [['/console-id.txt', 200], ['/signin', 200], ['/app.js', 200], ['/api/me', 401], ['/no-such-page', 404]]
  let lines = []
  for (let attempt = 1; attempt <= tries; attempt += 1) {
    lines = []
    for (const [path, status] of wanted) {
      let got = null
      try { got = await getPublic(fetchImpl, base + path) } catch (e) { got = null }
      const good = !!got && got.status === status
        && (got.headers['content-security-policy'] || '').includes("frame-ancestors 'none'")
        && got.headers['cache-control'] === 'no-store'
        && (path !== '/console-id.txt' || got.text.trim() === MARKER)
      lines.push(`${good ? 'ok  ' : 'FAIL'} ${path} answers ${got ? got.status : 'nothing'} (want ${status}, with its headers)`)
    }
    if (lines.every((l) => l.startsWith('ok')) || attempt === tries) break
    await sleep(everyMs)
  }
  log('Public address: ' + base)
  lines.forEach((l) => log(l))
  return lines.every((l) => l.startsWith('ok')) ? 0 : 1
}

async function main() {
  const mode = process.argv[2]
  const run = { before: runBefore, secrets: runSecrets, after: runAfter }[mode]
  if (!run) {
    console.error('Usage: console-deploy-guard.mjs before|secrets|after')
    return 2
  }
  // The workflow runs this file from a checkout of main and names the config of the commit being deployed.
  const configPath = process.argv[3] || CONFIG_PATH
  try {
    return await run(process.env, { readConfig: () => readFileSync(configPath, 'utf8'), writeConfig: (text) => writeFileSync(configPath, text) })
  } catch (e) {
    console.error(e instanceof GuardError ? e.message : 'The guard stopped on an unexpected error (' + (e && e.name ? e.name : 'Error') + ').')
    return 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => { process.exitCode = code })
}
