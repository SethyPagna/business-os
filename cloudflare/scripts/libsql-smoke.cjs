'use strict'

// Prints status codes, timings and counts only. Never the address, the key or a raw error text.

const address = process.env.TURSO_TEST_DB_URL || ''
const key = process.env.TURSO_TEST_AUTH_TOKEN || ''

const stop = (line) => {
  console.log(line)
  process.exit(1)
}

if (!address) stop('MISSING secret: TURSO_TEST_DB_URL')
if (!key) stop('MISSING secret: TURSO_TEST_AUTH_TOKEN')

const trimmedAddress = address.trim()
const trimmedKey = key.trim()
console.log('address: looks like a Turso address =', /^(libsql|https):\/\/[a-z0-9.-]+\.turso\.io\/?$/i.test(trimmedAddress), '| stray spaces or line break =', address !== trimmedAddress)
console.log('key: three parts =', trimmedKey.split('.').length === 3, '| stray spaces or line break =', key !== trimmedKey)

const base = trimmedAddress.replace(/^libsql:/i, 'https:').replace(/\/+$/, '')
let host = ''
try {
  host = new URL(base).host
} catch {
  stop('address: not a valid address')
}

const safe = (text) => String(text || '').split(host).join('<host>').split(trimmedKey).join('<key>').slice(0, 160)

async function pipeline(path, statements) {
  const started = Date.now()
  let response
  try {
    response = await fetch(base + path, {
      method: 'POST',
      headers: { authorization: `Bearer ${trimmedKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ requests: [...statements.map((sql) => ({ type: 'execute', stmt: { sql } })), { type: 'close' }] }),
    })
  } catch (error) {
    return { status: 0, ms: Date.now() - started, network: (error && error.cause && error.cause.code) || 'failed', results: [] }
  }
  let body = null
  try {
    body = await response.json()
  } catch {
    body = null
  }
  return { status: response.status, ms: Date.now() - started, results: (body && body.results) || [] }
}

const firstValue = (result) => {
  const rows = result && result.response && result.response.result && result.response.result.rows
  return rows && rows[0] && rows[0][0] ? rows[0][0].value : undefined
}

const describe = (result) => (result && result.type === 'ok' ? 'ok' : `error ${safe(result && result.error && (result.error.code || result.error.message))}`)

async function main() {
  let failed = false
  for (const path of ['/v2/pipeline', '/v3/pipeline']) {
    const read = await pipeline(path, ['SELECT sqlite_version()', "SELECT count(*) FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_litestream%' AND name NOT LIKE 'libsql_%'"])
    console.log(`${path} read: http ${read.status}${read.network ? ` network ${read.network}` : ''} in ${read.ms} ms | statement 1 ${describe(read.results[0])} | sqlite ${firstValue(read.results[0]) || '?'} | tables in the database ${firstValue(read.results[1]) === undefined ? '?' : firstValue(read.results[1])}`)
    if (read.status !== 200 || !read.results[0] || read.results[0].type !== 'ok') failed = failed || path === '/v2/pipeline'
  }
  const write = await pipeline('/v2/pipeline', [
    'CREATE TABLE IF NOT EXISTS _parity_smoke (id INTEGER PRIMARY KEY, note TEXT)',
    "INSERT INTO _parity_smoke (note) VALUES ('smoke')",
    'SELECT count(*) FROM _parity_smoke',
    'DROP TABLE _parity_smoke',
  ])
  console.log(`write: http ${write.status} in ${write.ms} ms | create ${describe(write.results[0])} | insert ${describe(write.results[1])} | rows ${firstValue(write.results[2]) || '?'} | drop ${describe(write.results[3])}`)
  if (write.status !== 200 || write.results.slice(0, 4).some((result) => !result || result.type !== 'ok')) failed = true
  console.log(failed ? 'SMOKE FAILED' : 'SMOKE OK')
  process.exit(failed ? 1 : 0)
}

main()
