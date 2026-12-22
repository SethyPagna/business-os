#!/usr/bin/env node
// Offline checks for the static home page deploy kit: ops/scripts/site-deploy-guard.mjs, .github/workflows/site-deploy.yml,
// ops/site/wrangler.toml, site/_headers and site/.assetsignore. A fake fetch stands in for Cloudflare and for the public
// address; nothing here touches the network. The workflow and header checks are functions that also run against mutants
// (a copy with one guard removed) and must go red on each.
'use strict'

const assert = require('assert')
const fs = require('fs')
const path = require('path')
const { pathToFileURL } = require('url')

const ROOT = path.resolve(__dirname, '..', '..')
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8').replace(/\r\n/g, '\n')

let passed = 0
async function check(name, fn) {
  try {
    await fn()
    passed += 1
  } catch (err) {
    process.exitCode = 1
    console.error(`FAIL ${name}\n  ${err && err.message ? err.message.split('\n').join('\n  ') : err}`)
  }
}

const TOKEN = 'tok_SECRET_VALUE_1234567890'
const ACCOUNT = '0123456789abcdef0123456789abcdef'
const ENV = { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT }
const SUB = 'example-sub'

function reply(status, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return {
    status,
    text: async () => text,
    headers: { forEach: (fn) => Object.keys(headers).forEach((k) => fn(headers[k], k)) }
  }
}

const SUB_OK = reply(200, { success: true, result: { subdomain: SUB } })
const MISSING = reply(404, { success: false, errors: [{ code: 10007, message: 'This Worker does not exist on your account.' }] })
const EXISTS = reply(200, { success: true, result: {} })

// A fake Cloudflare plus public address. routes maps "METHOD path-suffix" to a response or a function.
function fakeFetch(routes, seen = []) {
  return async (url, opts = {}) => {
    seen.push({ url: String(url), headers: opts.headers || {} })
    const u = String(url)
    for (const key of Object.keys(routes)) {
      if (u.endsWith(key)) {
        const r = routes[key]
        const out = typeof r === 'function' ? r(u) : r
        if (out instanceof Error) throw out
        return out
      }
    }
    return reply(500, 'unexpected ' + u)
  }
}

const GOOD_HEADERS = { 'content-security-policy': "default-src 'none'", 'x-robots-tag': 'noindex' }
const goodSite = (over = {}) => ({
  '/workers/subdomain': SUB_OK,
  '/site-id.txt': reply(200, 'business-os-home\n'),
  [`.workers.dev/`]: reply(200, '<html>', GOOD_HEADERS),
  '/pricing.html': reply(200, '<html>'),
  '/security.html': reply(200, '<html>'),
  '/privacy.html': reply(200, '<html>'),
  '/plans.json': reply(200, '{}'),
  '/tests/site.test.cjs': reply(404, 'nf'),
  '/README.md': reply(404, 'nf'),
  ...over
})

function logger() {
  const lines = []
  return { lines, log: (l) => lines.push(String(l)) }
}

// ----------------------------------------------------------------------------------------------- workflow and file checks
const WF_TEXT = read('.github', 'workflows', 'site-deploy.yml')

function stepsOf(text) {
  const deploy = text.slice(text.indexOf('\n  deploy:'))
  return deploy.split(/\n {6}- name: /).slice(1).map((s) => s)
}

function workflowProblems(text) {
  const p = []
  if (!/\n {2}workflow_dispatch:\n/.test(text) || /\n {2}(push|pull_request|schedule):/.test(text)) p.push('only workflow_dispatch may start it')
  if (!/\n {6}ref:\n[\s\S]*?default: main\n/.test(text)) p.push('input ref defaults to main')
  if (!/\n {6}confirm:\n {8}description: [^\n]*\n {8}required: true\n/.test(text)) p.push('confirm is required')
  if (!/\npermissions:\n {2}contents: read\n/.test(text)) p.push('permissions: contents: read')
  if (!/\nconcurrency:\n {2}group: site-deploy\n {2}cancel-in-progress: false\n/.test(text)) p.push('concurrency group site-deploy without cancel')
  const gate = text.slice(text.indexOf('\n  gate:'), text.indexOf('\n  deploy:'))
  if (!/runs-on: ubuntu-latest/.test(gate)) p.push('gate runs on ubuntu-latest')
  if (!/\[string\]::Equals\(\$env:CONFIRM, 'site-deploy', \[System\.StringComparison\]::Ordinal\)/.test(gate)) p.push('gate compares the confirm word ordinally with site-deploy')
  if (/\s-[ci]?(ne|eq|like|match)\b/i.test(gate)) p.push('gate uses a culture-aware operator')
  if (!/CONFIRM: \$\{\{ inputs\.confirm \}\}/.test(gate)) p.push('gate reads confirm through env')
  const deploy = text.slice(text.indexOf('\n  deploy:'))
  if (!/\n {4}needs: gate\n/.test(deploy)) p.push('deploy needs gate')
  if (!/\n {4}runs-on: ubuntu-latest\n/.test(deploy)) p.push('deploy runs on ubuntu-latest')
  if (!/\n {4}environment: bm\n/.test(deploy)) p.push('deploy uses environment bm')
  if (!/\n {4}timeout-minutes: 15\n/.test(deploy)) p.push('deploy timeout 15 minutes')
  if (!/uses: actions\/checkout@v4\n {8}with:\n {10}ref: \$\{\{ inputs\.ref \}\}\n {10}persist-credentials: false\n/.test(deploy)) p.push('checkout of inputs.ref with persist-credentials: false')
  if (!/uses: actions\/setup-node@v4\n {8}with:\n {10}node-version: 24\n/.test(deploy)) p.push('setup-node@v4 with Node 24')
  // inputs.* never inside a run block
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^( *)run:(.*)$/.exec(lines[i])
    if (!m) continue
    if (/inputs\./.test(m[2])) p.push('inputs. inside a one-line run')
    if (/^\s*[|>]/.test(m[2])) {
      for (let j = i + 1; j < lines.length && (lines[j].trim() === '' || lines[j].startsWith(m[1] + '  ')); j += 1) {
        if (/inputs\./.test(lines[j])) p.push('inputs. inside a run block (line ' + (j + 1) + ')')
      }
    }
  }
  // the steps, in order
  const wanted = [
    'node site/tests/site.test.cjs',
    'node ops/scripts/site-deploy-guard.mjs before',
    'npm ci --no-audit --no-fund',
    'npx wrangler deploy --config ../ops/site/wrangler.toml',
    'node ops/scripts/site-deploy-guard.mjs after'
  ]
  let at = -1
  wanted.forEach((cmd) => {
    const i = deploy.indexOf('run: ' + cmd + '\n')
    if (i < 0) p.push('missing step: ' + cmd)
    else if (i < at) p.push('out of order: ' + cmd)
    else at = i
  })
  if (deploy.indexOf('actions/checkout@v4') > deploy.indexOf('actions/setup-node@v4') || deploy.indexOf('actions/setup-node@v4') > deploy.indexOf('run: ' + wanted[0])) p.push('checkout, then setup-node, then the commands')
  stepsOf(text).forEach((s) => {
    const name = s.split('\n')[0]
    const wantsSecrets = /site-deploy-guard|wrangler deploy/.test(s)
    const hasSecrets = /secrets\./.test(s)
    if (wantsSecrets !== hasSecrets) p.push('secrets only on the guard and deploy steps: ' + name)
    if (wantsSecrets && !(/CLOUDFLARE_API_TOKEN: \$\{\{ secrets\.CLOUDFLARE_API_TOKEN \}\}/.test(s) && /CLOUDFLARE_ACCOUNT_ID: \$\{\{ secrets\.CLOUDFLARE_ACCOUNT_ID \}\}/.test(s))) p.push('both secrets by env: ' + name)
  })
  if (/\bgh \b|--remote|d1 |r2 |secret put|continue-on-error/.test(deploy)) p.push('nothing but the static deploy may run')
  const deployStep = stepsOf(text).find((s) => /wrangler deploy/.test(s)) || ''
  if (!/working-directory: cloudflare\n/.test(deployStep)) p.push('wrangler runs from cloudflare/')
  return p
}

function headerProblems(text) {
  const p = []
  const lines = text.split('\n').filter((l) => l.trim() !== '')
  if (lines[0] !== '/*') p.push('one /* rule')
  if (lines.filter((l) => !l.startsWith(' ')).length !== 1) p.push('exactly one path line')
  const get = (n) => { const l = lines.find((x) => x.trim().startsWith(n + ':')); return l ? l.trim().slice(n.length + 1).trim() : null }
  if (get('X-Content-Type-Options') !== 'nosniff') p.push('nosniff')
  if (get('Referrer-Policy') !== 'strict-origin-when-cross-origin') p.push('referrer policy')
  if (get('X-Frame-Options') !== 'DENY') p.push('frame options')
  if (get('X-Robots-Tag') !== 'noindex') p.push('noindex')
  if (get('Cache-Control') !== 'no-cache') p.push('no-cache')
  const pp = get('Permissions-Policy') || ''
  ;['camera', 'microphone', 'geolocation', 'payment'].forEach((f) => { if (!new RegExp(`${f}=\\(\\)`).test(pp)) p.push('permissions policy switches off ' + f) })
  const csp = get('Content-Security-Policy') || ''
  if (/unsafe-inline|unsafe-eval/.test(csp)) p.push('csp has unsafe-inline or unsafe-eval')
  const want = {
    'default-src': "'none'", 'script-src': "'self'", 'style-src': "'self' https://fonts.googleapis.com", 'font-src': 'https://fonts.gstatic.com',
    'img-src': "'self' data:", 'connect-src': "'self'", 'base-uri': "'none'", 'form-action': "'none'", 'frame-ancestors': "'none'"
  }
  const got = {}
  csp.split(';').map((s) => s.trim()).filter(Boolean).forEach((d) => { const i = d.indexOf(' '); got[d.slice(0, i)] = d.slice(i + 1) })
  Object.keys(want).forEach((k) => { if (got[k] !== want[k]) p.push(`csp ${k} is ${got[k]}, want ${want[k]}`) })
  if (Object.keys(got).length !== Object.keys(want).length) p.push('csp has extra directives: ' + Object.keys(got).filter((k) => !(k in want)).join(','))
  lines.forEach((l) => { if (l.length > 2000) p.push('line over 2000 characters') })
  if (lines.length > 100) p.push('over 100 rules')
  return p
}

async function main() {
  const guard = await import(pathToFileURL(path.join(ROOT, 'ops', 'scripts', 'site-deploy-guard.mjs')).href)

  await check('guard: the address is home.<subdomain>.workers.dev and only a plain subdomain is accepted', () => {
    assert.strictEqual(guard.siteUrl('abc-1', '/site-id.txt'), 'https://home.abc-1.workers.dev/site-id.txt')
    assert.strictEqual(guard.subdomainFrom({ status: 200, json: { result: { subdomain: 'abc' } } }), 'abc')
    for (const bad of [null, '', 'a.b', 'a/b', '-a', 'a b', 'x'.repeat(64), 42]) {
      assert.throws(() => guard.subdomainFrom({ status: 200, json: { result: { subdomain: bad } } }), guard.GuardError, String(bad))
    }
    assert.throws(() => guard.subdomainFrom({ status: 403, json: { result: { subdomain: 'abc' } } }), guard.GuardError)
    assert.throws(() => guard.subdomainFrom(null), guard.GuardError)
  })

  await check('guard: 200 means the Worker exists, 404 with code 10007 means it does not, anything else stops', () => {
    assert.strictEqual(guard.workerExists({ status: 200, json: {} }), true)
    assert.strictEqual(guard.workerExists({ status: 404, json: { errors: [{ code: 10007 }] } }), false)
    for (const odd of [{ status: 404, json: { errors: [{ code: 7003 }] } }, { status: 404, json: null }, { status: 403, json: { errors: [{ code: 10007 }] } }, { status: 500, json: {} }, { status: 429, json: {} }, null]) {
      assert.throws(() => guard.workerExists(odd), guard.GuardError, JSON.stringify(odd))
    }
  })

  await check('guard: the marker must be exactly business-os-home (trimmed), status 200', () => {
    assert.ok(guard.markerMatches(200, 'business-os-home'))
    assert.ok(guard.markerMatches(200, '  business-os-home\r\n'))
    for (const [s, b] of [[200, 'business-os-home-2'], [200, 'Business-OS-Home'], [200, ''], [200, '<html>business-os-home</html>'], [404, 'business-os-home'], [302, 'business-os-home'], [200, undefined]]) {
      assert.ok(!guard.markerMatches(s, b), `${s} ${b}`)
    }
  })

  await check('guard before: no Worker named home prints first deploy and exits 0', async () => {
    const out = logger()
    const seen = []
    const code = await guard.runBefore(ENV, { fetch: fakeFetch({ '/workers/subdomain': SUB_OK, '/workers/scripts/home/settings': MISSING }, seen), log: out.log })
    assert.strictEqual(code, 0)
    assert.deepStrictEqual(out.lines, ['first deploy'])
    assert.ok(!seen.some((s) => s.url.includes('workers.dev/site-id')), 'a first deploy must not ask the public address')
    assert.ok(seen.every((s) => s.url.startsWith('https://api.cloudflare.com/client/v4/accounts/' + ACCOUNT + '/') || s.url.startsWith('https://')), 'only https')
  })

  await check('guard before: an existing Worker that serves the marker is this site (exit 0)', async () => {
    const out = logger()
    const code = await guard.runBefore(ENV, { fetch: fakeFetch({ '/workers/subdomain': SUB_OK, '/workers/scripts/home/settings': EXISTS, '/site-id.txt': reply(200, 'business-os-home\n') }), log: out.log })
    assert.strictEqual(code, 0)
  })

  await check('guard before: an existing Worker that is not this site is refused with the exact message (exit 1)', async () => {
    for (const marker of [reply(200, 'something else'), reply(404, 'nf'), reply(200, ''), new Error('network down')]) {
      const out = logger()
      const code = await guard.runBefore(ENV, { fetch: fakeFetch({ '/workers/subdomain': SUB_OK, '/workers/scripts/home/settings': EXISTS, '/site-id.txt': marker }), log: out.log })
      assert.strictEqual(code, 1)
      assert.deepStrictEqual(out.lines, ['A Worker named home already exists in this account and is not this site. Nothing was changed.'])
    }
  })

  await check('guard before: an odd API status or a missing subdomain stops with an error, never a first deploy', async () => {
    for (const settings of [reply(500, {}), reply(403, { errors: [{ code: 10000 }] }), reply(404, { errors: [{ code: 7003 }] }), reply(429, {})]) {
      const out = logger()
      await assert.rejects(guard.runBefore(ENV, { fetch: fakeFetch({ '/workers/subdomain': SUB_OK, '/workers/scripts/home/settings': settings }), log: out.log }), guard.GuardError)
      assert.ok(!out.lines.includes('first deploy'))
    }
    await assert.rejects(guard.runBefore(ENV, { fetch: fakeFetch({ '/workers/subdomain': reply(200, { result: { subdomain: null } }), '/workers/scripts/home/settings': MISSING }), log: () => {} }), guard.GuardError)
    await assert.rejects(guard.runBefore({}, { fetch: fakeFetch({}), log: () => {} }), guard.GuardError)
  })

  await check('guard: the token and the account id are sent only to api.cloudflare.com and are never printed', async () => {
    const out = logger()
    const seen = []
    await guard.runBefore(ENV, { fetch: fakeFetch({ '/workers/subdomain': SUB_OK, '/workers/scripts/home/settings': EXISTS, '/site-id.txt': reply(200, 'other') }, seen), log: out.log })
    const all = out.lines.join('\n')
    assert.ok(!all.includes(TOKEN) && !all.includes(ACCOUNT))
    for (const s of seen) {
      const authed = JSON.stringify(s.headers).includes(TOKEN)
      assert.strictEqual(authed, s.url.startsWith('https://api.cloudflare.com/'), s.url)
      if (!s.url.startsWith('https://api.cloudflare.com/')) assert.ok(!s.url.includes(ACCOUNT))
    }
    const source = read('ops', 'scripts', 'site-deploy-guard.mjs')
    assert.ok(!/log\([^)]*(?:CLOUDFLARE_API_TOKEN|CLOUDFLARE_ACCOUNT_ID|token|account)\b/.test(source.replace(/\/\/.*$/gm, '')), 'no log call may name the token or the account')
    const errCode = await guard.runBefore(ENV, { fetch: fakeFetch({ '/workers/subdomain': SUB_OK, '/workers/scripts/home/settings': MISSING }), log: out.log })
    assert.strictEqual(errCode, 0)
    let message = ''
    try { await guard.runBefore(ENV, { fetch: fakeFetch({ '/workers/subdomain': reply(500, 'x') }), log: () => {} }) } catch (e) { message = e.message }
    assert.ok(message && !message.includes(TOKEN) && !message.includes(ACCOUNT))
  })

  await check('guard after: all six checks pass, the address is printed, exit 0', async () => {
    const out = logger()
    const code = await guard.runAfter(ENV, { fetch: fakeFetch(goodSite()), log: out.log, sleep: async () => {} })
    assert.strictEqual(code, 0)
    assert.ok(out.lines[0].startsWith('Public address: https://home.' + SUB + '.workers.dev/'), out.lines[0])
    assert.strictEqual(out.lines.filter((l) => l.startsWith('ok  ')).length, 9)
    assert.ok(!out.lines.some((l) => l.startsWith('FAIL')))
  })

  await check('guard after: every miss is a failure (private file public, public file missing, header missing, wrong marker)', async () => {
    const cases = {
      'README public': { '/README.md': reply(200, 'x') },
      'test public': { '/tests/site.test.cjs': reply(200, 'x') },
      'pricing missing': { '/pricing.html': reply(404, 'x') },
      'plans.json missing': { '/plans.json': reply(404, 'x') },
      'security missing': { '/security.html': reply(500, 'x') },
      'privacy missing': { '/privacy.html': reply(404, 'x') },
      'no csp': { '.workers.dev/': reply(200, '<html>', { 'x-robots-tag': 'noindex' }) },
      'no robots': { '.workers.dev/': reply(200, '<html>', { 'content-security-policy': "default-src 'none'" }) }
    }
    for (const name of Object.keys(cases)) {
      const out = logger()
      const code = await guard.runAfter(ENV, { fetch: fakeFetch(goodSite(cases[name])), log: out.log, sleep: async () => {} })
      assert.strictEqual(code, 1, name)
      assert.ok(out.lines.some((l) => l.startsWith('FAIL')), name)
    }
    const out = logger()
    let t = 0
    const code = await guard.runAfter(ENV, { fetch: fakeFetch(goodSite({ '/site-id.txt': reply(200, 'someone else') })), log: out.log, sleep: async () => { t += 5000 }, now: () => t })
    assert.strictEqual(code, 1)
    assert.ok(/did not serve this site within 180 seconds/.test(out.lines.join('\n')))
  })

  await check('guard after: a page that answers 404 just after the deploy is asked again; a page that stays 404 still fails', async () => {
    let rootCalls = 0
    let asks = 0
    const out = logger()
    const late = { '.workers.dev/': () => { rootCalls += 1; return rootCalls < 3 ? reply(404, 'nf') : goodSite()['.workers.dev/'] } }
    const code = await guard.runAfter(ENV, { fetch: fakeFetch(goodSite(late)), log: out.log, sleep: async () => { asks += 1 } })
    assert.strictEqual(code, 0)
    assert.strictEqual(rootCalls, 3)
    assert.ok(asks >= 2)
    assert.ok(!out.lines.some((l) => l.startsWith('FAIL')))
    let stuckCalls = 0
    const out2 = logger()
    const stuck = { '/pricing.html': () => { stuckCalls += 1; return reply(404, 'nf') } }
    const code2 = await guard.runAfter(ENV, { fetch: fakeFetch(goodSite(stuck)), log: out2.log, sleep: async () => {}, settleTries: 4 })
    assert.strictEqual(code2, 1)
    assert.strictEqual(stuckCalls, 4)
    assert.strictEqual(out2.lines.filter((l) => l.startsWith('FAIL')).length, 1)
  })

  await check('guard after: waits and retries until the marker appears, within 3 minutes', async () => {
    let calls = 0
    let t = 0
    const out = logger()
    const code = await guard.runAfter(ENV, {
      fetch: fakeFetch(goodSite({ '/site-id.txt': () => { calls += 1; return calls < 4 ? (calls === 2 ? new Error('dns') : reply(404, 'nf')) : reply(200, 'business-os-home') } })),
      log: out.log, sleep: async (ms) => { t += ms }, now: () => t
    })
    assert.strictEqual(code, 0)
    assert.ok(calls >= 4 && t <= 180000)
  })

  await check('guard: a missing or unknown mode is refused by the command line', () => {
    const cp = require('child_process')
    const r = cp.spawnSync(process.execPath, [path.join(ROOT, 'ops', 'scripts', 'site-deploy-guard.mjs')], { encoding: 'utf8', env: { PATH: process.env.PATH } })
    assert.notStrictEqual(r.status, 0)
    assert.ok(/Usage/.test(r.stderr))
    const r2 = cp.spawnSync(process.execPath, [path.join(ROOT, 'ops', 'scripts', 'site-deploy-guard.mjs'), 'before'], { encoding: 'utf8', env: { PATH: process.env.PATH } })
    assert.strictEqual(r2.status, 1)
    assert.ok(/must be set/.test(r2.stderr))
  })

  await check('workflow: site-deploy.yml has the confirm gate, bm, no persisted credentials, no inputs in run, the steps in order', () => {
    assert.deepStrictEqual(workflowProblems(WF_TEXT), [])
    assert.ok(/^# [^\n]*\n#/.test(WF_TEXT) && /touches nothing else/.test(WF_TEXT.split('\nname:')[0]), 'a header comment says what it does and cannot touch')
  })

  await check('workflow: each guard is killed by a mutant', () => {
    const mutants = {
      'ordinal compare removed': (t) => t.replace(/\[string\]::Equals\(\$env:CONFIRM, 'site-deploy', \[System\.StringComparison\]::Ordinal\)/, "$env:CONFIRM -eq 'site-deploy'"),
      'other confirm word': (t) => t.replace("'site-deploy', [System", "'deploy', [System"),
      'environment changed': (t) => t.replace('environment: bm', 'environment: production'),
      'credentials persisted': (t) => t.replace('persist-credentials: false', 'persist-credentials: true'),
      'inputs in a run block': (t) => t.replace('run: node site/tests/site.test.cjs', 'run: |\n          echo ${{ inputs.ref }}\n          node site/tests/site.test.cjs'),
      'inputs in a one-line run': (t) => t.replace('run: node site/tests/site.test.cjs', 'run: echo ${{ inputs.ref }}'),
      'steps out of order': (t) => t.replace('run: node ops/scripts/site-deploy-guard.mjs before\n', 'run: node ops/scripts/site-deploy-guard.mjs after\n'),
      'wrangler without --config': (t) => t.replace('npx wrangler deploy --config ../ops/site/wrangler.toml', 'npx wrangler deploy'),
      'secret on the install step': (t) => t.replace('run: npm ci --no-audit --no-fund', 'env:\n          X: ${{ secrets.CLOUDFLARE_API_TOKEN }}\n        run: npm ci --no-audit --no-fund'),
      'secret missing on deploy': (t) => t.replace(/(Deploy the static Worker[\s\S]*?)CLOUDFLARE_ACCOUNT_ID: \$\{\{ secrets\.CLOUDFLARE_ACCOUNT_ID \}\}\n/, '$1'),
      'node 22': (t) => t.replace('node-version: 24', 'node-version: 22'),
      'no gate dependency': (t) => t.replace('    needs: gate\n', ''),
      'pushes start it': (t) => t.replace('on:\n  workflow_dispatch:', 'on:\n  push:\n  workflow_dispatch:'),
      'write permission': (t) => t.replace('contents: read', 'contents: write'),
      'cancel in progress': (t) => t.replace('cancel-in-progress: false', 'cancel-in-progress: true'),
      'timeout longer': (t) => t.replace('timeout-minutes: 15', 'timeout-minutes: 60')
    }
    for (const name of Object.keys(mutants)) {
      const changed = mutants[name](WF_TEXT)
      assert.notStrictEqual(changed, WF_TEXT, `mutant "${name}" changed nothing`)
      assert.ok(workflowProblems(changed).length > 0, `mutant "${name}" was not caught`)
    }
  })

  await check('site/_headers: one /* rule with the security headers and a CSP without unsafe-inline or unsafe-eval', () => {
    const text = read('site', '_headers')
    assert.deepStrictEqual(headerProblems(text), [])
    const mutants = {
      'unsafe-inline': (t) => t.replace("script-src 'self'", "script-src 'self' 'unsafe-inline'"),
      'unsafe-eval': (t) => t.replace("script-src 'self'", "script-src 'self' 'unsafe-eval'"),
      'default-src open': (t) => t.replace("default-src 'none'", "default-src 'self'"),
      'no nosniff': (t) => t.replace('X-Content-Type-Options: nosniff\n', ''),
      'camera allowed': (t) => t.replace('camera=()', 'camera=(self)'),
      'indexable': (t) => t.replace('X-Robots-Tag: noindex\n', ''),
      'second rule': (t) => t + '/x\n  X-A: b\n',
      'framing': (t) => t.replace("frame-ancestors 'none'", "frame-ancestors 'self'")
    }
    for (const name of Object.keys(mutants)) {
      const changed = mutants[name](text)
      assert.notStrictEqual(changed, text, name)
      assert.ok(headerProblems(changed).length > 0, `mutant "${name}" was not caught`)
    }
  })

  await check('site/.assetsignore: tests, the readme and itself stay out of the upload; nothing else is listed', () => {
    const lines = read('site', '.assetsignore').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
    assert.deepStrictEqual(lines.sort(), ['.assetsignore', 'README.md', 'tests/'])
  })

  await check('site/: every file the upload carries is a file a visitor should get', () => {
    const ignored = new Set(['tests', 'README.md', '.assetsignore'])
    const shipped = fs.readdirSync(path.join(ROOT, 'site')).filter((n) => !ignored.has(n))
    const allowed = /^(?:[a-z0-9-]+\.(?:html|js|css|json|txt)|_headers)$/
    shipped.forEach((n) => assert.ok(allowed.test(n), 'unexpected file in the upload: ' + n))
    assert.ok(shipped.includes('404.html') && shipped.includes('site-id.txt') && shipped.includes('_headers') && shipped.includes('head.js'))
    assert.strictEqual(read('site', 'site-id.txt'), 'business-os-home\n')
  })

  await check('ops/site/wrangler.toml: name home, assets-only, one address, no main, account, route or binding', () => {
    const t = read('ops', 'site', 'wrangler.toml')
    const code = t.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n')
    assert.ok(/^name = "home"$/m.test(code))
    assert.ok(/^compatibility_date = "\d{4}-\d{2}-\d{2}"$/m.test(code))
    assert.ok(/^workers_dev = true$/m.test(code) && /^preview_urls = false$/m.test(code))
    assert.ok(/^\[assets\]\ndirectory = "\.\.\/\.\.\/site"\nnot_found_handling = "404-page"$/m.test(code))
    for (const bad of ['main', 'account_id', 'routes', 'route', 'zone_id', 'triggers', 'crons', 'kv_namespaces', 'd1_databases', 'r2_buckets', 'services', 'vars', 'queues', 'durable_objects', 'binding', 'run_worker_first', 'env']) {
      assert.ok(!new RegExp('^\\s*(?:\\[+)?' + bad + '\\b', 'm').test(code), 'must not set ' + bad)
    }
    assert.ok(fs.existsSync(path.resolve(ROOT, 'ops', 'site', '..', '..', 'site', 'index.html')), 'the assets directory resolves to site/')
  })

  console.log(`site-deploy pure: ${passed} checks passed`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
