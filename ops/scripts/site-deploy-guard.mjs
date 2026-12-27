#!/usr/bin/env node
// Guard around the static site deploys (.github/workflows/site-deploy.yml). Two targets:
//   site     the FlexOS home page (site/) on the Worker named "flexos".
//   forward  the script-free forwarding pages (ops/site-forward/) on the old Worker name "home".
//
//   before  Refuses a config that is not exactly this site's own, then any Cloudflare account but the expected one, then refuses to go on when a Worker with the target's name
//           already exists there and is not this site, so the deploy can never overwrite someone else's Worker, nor make
//           one in someone else's account. Reads only; changes nothing.
//   after   Checks the account again, waits for the public address to serve this site, then checks the files that must and
//           must not be public.
//
// Usage: site-deploy-guard.mjs before|after [site|forward]   (default site)
// Needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in the environment. Neither value is ever printed.
// The pure parts are exported so tests can run them without the network.

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const WORKER_NAME = 'flexos'
export const SITE_MARKER = 'flexos-site'
export const FORWARD_WORKER_NAME = 'home'
export const FORWARD_MARKER = 'flexos-forward'
// The id the home page carried while it lived on the name "home". The forwarding deploy may replace that site, and only that site.
export const OLD_SITE_MARKER = 'business-os-home'
// The one account these sites live in, as its workers.dev subdomain. A subdomain belongs to exactly one account, so this tells
// the accounts apart even when GitHub hands over the secrets of another one. The console guard has its own copy; the tests hold both.
export const EXPECTED_SUBDOMAIN = 'khshop'
// The address the old name forwards to: the FlexOS Worker in that account.
export const FORWARD_TARGET_HOST = `${WORKER_NAME}.${EXPECTED_SUBDOMAIN}.workers.dev`
export const API = 'https://api.cloudflare.com/client/v4'
export const MISSING_WORKER_CODE = 10007
export const REFUSAL = 'A Worker named flexos already exists in this account and is not this site. Nothing was changed.'
export const FORWARD_REFUSAL = 'A Worker named home already exists in this account and is neither the old home page nor the forwarding site. Nothing was changed.'

export const EXPECTED = [
  { path: '/', status: 200 },
  { path: '/pricing.html', status: 200 },
  { path: '/security.html', status: 200 },
  { path: '/privacy.html', status: 200 },
  { path: '/plans.json', status: 200 },
  { path: '/site-info.json', status: 200 },
  { path: '/tests/site.test.cjs', status: 404 },
  { path: '/README.md', status: 404 }
]
export const FORWARD_EXPECTED = [
  { path: '/', status: 200 },
  { path: '/pricing.html', status: 200 },
  { path: '/security.html', status: 200 },
  { path: '/privacy.html', status: 200 },
  { path: '/no-such-page', status: 404 }
]
export const REQUIRED_HEADERS = ['content-security-policy', 'x-robots-tag']

export const TARGETS = {
  site: { name: WORKER_NAME, marker: SITE_MARKER, accepted: [SITE_MARKER], expected: EXPECTED, refusal: REFUSAL, redirects: false, configFile: '../site/wrangler.toml', assets: '../../site', indexFile: '../../site/index.html' },
  forward: { name: FORWARD_WORKER_NAME, marker: FORWARD_MARKER, accepted: [FORWARD_MARKER, OLD_SITE_MARKER], expected: FORWARD_EXPECTED, refusal: FORWARD_REFUSAL, redirects: true, configFile: '../site-forward/wrangler.toml', assets: '.', indexFile: '../site-forward/index.html' }
}
export const SITE_FIRST = 'Deploy the site first: the FlexOS address does not serve the home page yet, so the old address has nowhere to forward to. Nothing was changed.'

export function sha256(text) {
  return createHash('sha256').update(Buffer.from(String(text), 'utf8')).digest('hex')
}

export function localIndexText(target = 'site') {
  return readFileSync(fileURLToPath(new URL(targetOf(target).indexFile, import.meta.url)), 'utf8')
}

export class GuardError extends Error {}

// wrangler takes an account from the config before it looks at the environment. So the config holds these lines and no others:
// a second account, a route, code or another folder in it stops the run.
export function configProblems(text, target = 'site') {
  const t = targetOf(target)
  const want = [`name = "${t.name}"`, 'compatibility_date = ', 'workers_dev = true', 'preview_urls = false', '[assets]', `directory = "${t.assets}"`, 'not_found_handling = "404-page"']
  const have = String(text).split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'))
    .map((line) => (/^compatibility_date = "\d{4}-\d{2}-\d{2}"$/.test(line) ? 'compatibility_date = ' : line))
  const problems = have.filter((line, i) => line !== want[i]).map((line) => `"${line.split('=')[0].trim()}" is not what this line of the config holds`)
  if (have.length < want.length) problems.push('the config is not complete')
  return problems
}

export function targetOf(name = 'site') {
  const target = TARGETS[name]
  if (!target) throw new GuardError('Unknown target ' + String(name) + '. Use site or forward.')
  return target
}

export function subdomainFrom(response) {
  const sub = response && response.status === 200 && response.json && response.json.result ? response.json.result.subdomain : null
  if (typeof sub !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/i.test(sub)) {
    throw new GuardError('The account has no workers.dev subdomain, or it could not be read (status ' + (response ? response.status : 'none') + ').')
  }
  return sub
}

export function siteUrl(sub, path = '/', target = 'site') {
  return `https://${targetOf(target).name}.${sub}.workers.dev${path}`
}

export function apiErrorCodes(json) {
  return json && Array.isArray(json.errors) ? json.errors.map((e) => e && e.code).filter((c) => typeof c === 'number') : []
}

export function workerExists(response) {
  if (response && response.status === 200) return true
  if (response && response.status === 404 && apiErrorCodes(response.json).includes(MISSING_WORKER_CODE)) return false
  throw new GuardError('Could not tell whether the Worker exists (status ' + (response ? response.status : 'none') + '). Nothing was changed.')
}

export function markerMatches(status, body, target = 'site') {
  return status === 200 && typeof body === 'string' && targetOf(target).accepted.includes(body.trim())
}

export function verdictBefore({ exists, markerStatus, markerBody }, target = 'site') {
  const t = targetOf(target)
  if (!exists) return { ok: true, line: 'first deploy' }
  if (markerMatches(markerStatus, markerBody, target)) return { ok: true, line: `The Worker named ${t.name} is this site: updating it.` }
  return { ok: false, line: t.refusal }
}

// The forwarding pages must point at the FlexOS address of this account: the page for path P holds a refresh to base + P.
export function forwardProblems(responses, base) {
  const problems = []
  for (const path of ['/', '/pricing.html', '/security.html', '/privacy.html']) {
    const got = responses[path]
    const want = `content="0; url=${base}${path === '/' ? '/' : path}"`
    if (!got || typeof got.text !== 'string' || !got.text.includes(want)) problems.push(`${path} does not forward to ${base}${path}`)
  }
  return problems
}

// responses: { '/path': { status, headers: { name: value }, text } } with lower-case header names.
// base: for the forward target, the address the pages must forward to (https://flexos.<subdomain>.workers.dev).
export function verdictAfter(responses, base = '', target = 'site') {
  const t = targetOf(target)
  const lines = []
  let ok = true
  for (const want of t.expected) {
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
  if (t.redirects) {
    const bad = forwardProblems(responses, base)
    if (bad.length) ok = false
    lines.push(bad.length ? 'FAIL ' + bad.join('; ') : 'ok   every page forwards to ' + base)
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

async function ownSubdomain(api, expected, outcome) {
  const sub = subdomainFrom(await api('/workers/subdomain'))
  if (sub !== expected) throw new GuardError('This is not the account of the FlexOS sites: its workers.dev subdomain differs. ' + outcome)
  return sub
}

export async function runBefore(env, { fetch: fetchImpl = fetch, log = console.log, target = 'site', expectedSub = EXPECTED_SUBDOMAIN, configText = null } = {}) {
  const t = targetOf(target)
  const api = makeApi(env, fetchImpl)
  const problems = configProblems(configText === null ? readFileSync(fileURLToPath(new URL(t.configFile, import.meta.url)), 'utf8') : configText, target)
  if (problems.length) {
    problems.forEach((p) => log('FAIL ' + p))
    throw new GuardError('The config is not this site\'s own. Nothing was changed.')
  }
  const sub = await ownSubdomain(api, expectedSub, 'Nothing was changed.')
  if (t.redirects) {
    // The forwarding pages name the FlexOS address in their own text. Before home is replaced, that address must already serve
    // the site: otherwise every visitor of the old address would land on an error.
    let live = false
    try {
      const got = await getPublic(fetchImpl, siteUrl(sub, '/site-id.txt', 'site'))
      live = markerMatches(got.status, got.text, 'site')
    } catch (e) {
      live = false
    }
    if (!live) {
      log(SITE_FIRST)
      return 1
    }
  }
  const exists = workerExists(await api(`/workers/scripts/${t.name}/settings`))
  let markerStatus = 0
  let markerBody = ''
  if (exists) {
    try {
      const got = await getPublic(fetchImpl, siteUrl(sub, '/site-id.txt', target))
      markerStatus = got.status
      markerBody = got.text
    } catch (e) {
      markerStatus = 0
    }
  }
  const verdict = verdictBefore({ exists, markerStatus, markerBody }, target)
  log(verdict.line)
  return verdict.ok ? 0 : 1
}

export async function runAfter(env, { fetch: fetchImpl = fetch, log = console.log, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, waitMs = 180000, everyMs = 5000, settleTries = 12, target = 'site', expectedSub = EXPECTED_SUBDOMAIN, indexText = null } = {}) {
  const t = targetOf(target)
  const api = makeApi(env, fetchImpl)
  const sub = await ownSubdomain(api, expectedSub, 'Its public address was not checked.')
  // The marker is a fixed word, so it also matches the previous deploy. What proves this commit is live is the checked-out index.html.
  const wantHash = sha256(indexText === null ? localIndexText(target) : indexText)
  const started = now()
  let live = false
  let markerSeen = false
  for (;;) {
    try {
      const got = await getPublic(fetchImpl, siteUrl(sub, '/site-id.txt', target))
      if (got.status === 200 && got.text.trim() === t.marker) {
        markerSeen = true
        const root = await getPublic(fetchImpl, siteUrl(sub, '/', target))
        if (root.status === 200 && sha256(root.text) === wantHash) { live = true; break }
      }
    } catch (e) { /* not reachable yet */ }
    if (now() - started >= waitMs) break
    await sleep(everyMs)
  }
  if (!live) {
    log(markerSeen
      ? 'FAIL the public address serves this site, but not the index.html of this commit, within ' + Math.round(waitMs / 1000) + ' seconds'
      : 'FAIL the public address did not serve this site within ' + Math.round(waitMs / 1000) + ' seconds')
    return 1
  }
  // A new deploy reaches Cloudflare's edge file by file: the marker can answer before the pages do
  // (seen on the first deploy: / answered 404 for a few seconds). Ask again before calling it a miss.
  let verdict = null
  const forwardBase = 'https://' + WORKER_NAME + '.' + sub + '.workers.dev'
  for (let attempt = 1; attempt <= settleTries; attempt += 1) {
    const responses = {}
    for (const want of t.expected) {
      try { responses[want.path] = await getPublic(fetchImpl, siteUrl(sub, want.path, target)) } catch (e) { responses[want.path] = null }
    }
    verdict = verdictAfter(responses, t.redirects ? forwardBase : '', target)
    if (verdict.ok || attempt === settleTries) break
    await sleep(everyMs)
  }
  log('Public address: ' + siteUrl(sub, '/', target))
  verdict.lines.forEach((l) => log(l))
  return verdict.ok ? 0 : 1
}

async function main() {
  const mode = process.argv[2]
  try {
    const target = process.argv[3] || 'site'
    targetOf(target)
    if (mode === 'before') return await runBefore(process.env, { target })
    if (mode === 'after') return await runAfter(process.env, { target })
    console.error('Usage: site-deploy-guard.mjs before|after [site|forward]')
    return 2
  } catch (e) {
    console.error(e instanceof GuardError ? e.message : 'The guard stopped on an unexpected error (' + (e && e.name ? e.name : 'Error') + ').')
    return 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => { process.exitCode = code })
}
