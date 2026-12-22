#!/usr/bin/env node
// Guard around the static home page deploy (.github/workflows/site-deploy.yml).
//
//   before  Refuses to go on when a Worker named "home" already exists in the account and is not this site, so the
//           deploy can never overwrite someone else's Worker. Reads only; changes nothing.
//   after   Waits for the public address to serve this site, then checks the files that must and must not be public.
//
// Needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in the environment. Neither value is ever printed.
// The pure parts are exported so tests can run them without the network.

import { pathToFileURL } from 'node:url'

export const WORKER_NAME = 'home'
export const SITE_MARKER = 'business-os-home'
export const API = 'https://api.cloudflare.com/client/v4'
export const MISSING_WORKER_CODE = 10007
export const REFUSAL = 'A Worker named home already exists in this account and is not this site. Nothing was changed.'

export const EXPECTED = [
  { path: '/', status: 200 },
  { path: '/pricing.html', status: 200 },
  { path: '/security.html', status: 200 },
  { path: '/privacy.html', status: 200 },
  { path: '/plans.json', status: 200 },
  { path: '/tests/site.test.cjs', status: 404 },
  { path: '/README.md', status: 404 }
]
export const REQUIRED_HEADERS = ['content-security-policy', 'x-robots-tag']

export class GuardError extends Error {}

export function subdomainFrom(response) {
  const sub = response && response.status === 200 && response.json && response.json.result ? response.json.result.subdomain : null
  if (typeof sub !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/i.test(sub)) {
    throw new GuardError('The account has no workers.dev subdomain, or it could not be read (status ' + (response ? response.status : 'none') + ').')
  }
  return sub
}

export function siteUrl(sub, path = '/') {
  return `https://${WORKER_NAME}.${sub}.workers.dev${path}`
}

export function apiErrorCodes(json) {
  return json && Array.isArray(json.errors) ? json.errors.map((e) => e && e.code).filter((c) => typeof c === 'number') : []
}

export function workerExists(response) {
  if (response && response.status === 200) return true
  if (response && response.status === 404 && apiErrorCodes(response.json).includes(MISSING_WORKER_CODE)) return false
  throw new GuardError('Could not tell whether the Worker exists (status ' + (response ? response.status : 'none') + '). Nothing was changed.')
}

export function markerMatches(status, body) {
  return status === 200 && typeof body === 'string' && body.trim() === SITE_MARKER
}

export function verdictBefore({ exists, markerStatus, markerBody }) {
  if (!exists) return { ok: true, line: 'first deploy' }
  if (markerMatches(markerStatus, markerBody)) return { ok: true, line: 'The Worker named home is this site: updating it.' }
  return { ok: false, line: REFUSAL }
}

// responses: { '/path': { status, headers: { name: value } } } with lower-case header names.
export function verdictAfter(responses, base = '') {
  const lines = []
  let ok = true
  for (const want of EXPECTED) {
    const got = responses[want.path]
    const good = !!got && got.status === want.status
    if (!good) ok = false
    lines.push(`${good ? 'ok  ' : 'FAIL'} ${want.path} answers ${got ? got.status : 'nothing'} (want ${want.status})`)
  }
  const root = responses['/']
  for (const name of REQUIRED_HEADERS) {
    const good = !!root && !!root.headers && typeof root.headers[name] === 'string' && root.headers[name].length > 0
    if (!good) ok = false
    lines.push(`${good ? 'ok  ' : 'FAIL'} / carries the ${name} header`)
  }
  return { ok, lines, base }
}

async function readResponse(res) {
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch (e) { json = null }
  return { status: res.status, text, json }
}

function makeApi(env, fetchImpl) {
  const token = env.CLOUDFLARE_API_TOKEN
  const account = env.CLOUDFLARE_ACCOUNT_ID
  if (!token || !account) throw new GuardError('CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID must be set.')
  return async (path) => {
    const res = await fetchImpl(`${API}/accounts/${account}${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(20000)
    })
    return readResponse(res)
  }
}

async function getPublic(fetchImpl, url) {
  const res = await fetchImpl(url, { cache: 'no-store', redirect: 'follow', signal: AbortSignal.timeout(15000) })
  const headers = {}
  res.headers.forEach((value, name) => { headers[name.toLowerCase()] = value })
  return { status: res.status, headers, text: await res.text() }
}

export async function runBefore(env, { fetch: fetchImpl = fetch, log = console.log } = {}) {
  const api = makeApi(env, fetchImpl)
  const sub = subdomainFrom(await api('/workers/subdomain'))
  const exists = workerExists(await api(`/workers/scripts/${WORKER_NAME}/settings`))
  let markerStatus = 0
  let markerBody = ''
  if (exists) {
    try {
      const got = await getPublic(fetchImpl, siteUrl(sub, '/site-id.txt'))
      markerStatus = got.status
      markerBody = got.text
    } catch (e) {
      markerStatus = 0
    }
  }
  const verdict = verdictBefore({ exists, markerStatus, markerBody })
  log(verdict.line)
  return verdict.ok ? 0 : 1
}

export async function runAfter(env, { fetch: fetchImpl = fetch, log = console.log, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, waitMs = 180000, everyMs = 5000, settleTries = 12 } = {}) {
  const api = makeApi(env, fetchImpl)
  const sub = subdomainFrom(await api('/workers/subdomain'))
  const started = now()
  let live = false
  for (;;) {
    try {
      const got = await getPublic(fetchImpl, siteUrl(sub, '/site-id.txt'))
      if (markerMatches(got.status, got.text)) { live = true; break }
    } catch (e) { /* not reachable yet */ }
    if (now() - started >= waitMs) break
    await sleep(everyMs)
  }
  if (!live) {
    log('FAIL the public address did not serve this site within ' + Math.round(waitMs / 1000) + ' seconds')
    return 1
  }
  // A new deploy reaches Cloudflare's edge file by file: the marker can answer before the pages do
  // (seen on the first deploy: / answered 404 for a few seconds). Ask again before calling it a miss.
  let verdict = null
  for (let attempt = 1; attempt <= settleTries; attempt += 1) {
    const responses = {}
    for (const want of EXPECTED) {
      try { responses[want.path] = await getPublic(fetchImpl, siteUrl(sub, want.path)) } catch (e) { responses[want.path] = null }
    }
    verdict = verdictAfter(responses)
    if (verdict.ok || attempt === settleTries) break
    await sleep(everyMs)
  }
  log('Public address: ' + siteUrl(sub, '/'))
  verdict.lines.forEach((l) => log(l))
  return verdict.ok ? 0 : 1
}

async function main() {
  const mode = process.argv[2]
  try {
    if (mode === 'before') return await runBefore(process.env)
    if (mode === 'after') return await runAfter(process.env)
    console.error('Usage: site-deploy-guard.mjs before|after')
    return 2
  } catch (e) {
    console.error(e instanceof GuardError ? e.message : 'The guard stopped on an unexpected error (' + (e && e.name ? e.name : 'Error') + '). Nothing was changed.')
    return 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => { process.exitCode = code })
}
