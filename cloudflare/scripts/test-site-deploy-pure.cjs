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
const { runGuards } = require('./workflow-main-check.cjs')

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
  '/site-id.txt': reply(200, 'flexos-site\n'),
  [`.workers.dev/`]: reply(200, '<html>', GOOD_HEADERS),
  '/pricing.html': reply(200, '<html>'),
  '/security.html': reply(200, '<html>'),
  '/privacy.html': reply(200, '<html>'),
  '/plans.json': reply(200, '{}'),
  '/site-info.json': reply(200, '{}'),
  '/tests/site.test.cjs': reply(404, 'nf'),
  '/README.md': reply(404, 'nf'),
  ...over
})

const FWD_HOST = 'flexos.' + SUB + '.workers.dev'
const SITE_ROOT_TEXT = '<html>'
const FWD_ROOT_TEXT = `<meta http-equiv="refresh" content="0; url=https://${FWD_HOST}/">`
const forwardPage = (p) => reply(200, `<meta http-equiv="refresh" content="0; url=https://${FWD_HOST}${p}">`, p === '/' ? GOOD_HEADERS : {})
const goodForward = (over = {}) => ({
  '/workers/subdomain': SUB_OK,
  '/site-id.txt': reply(200, 'flexos-forward\n'),
  [`.workers.dev/`]: forwardPage('/'),
  '/pricing.html': forwardPage('/pricing.html'),
  '/security.html': forwardPage('/security.html'),
  '/privacy.html': forwardPage('/privacy.html'),
  '/no-such-page': reply(404, 'nf'),
  ...over
})

function logger() {
  const lines = []
  return { lines, log: (l) => lines.push(String(l)) }
}

// ----------------------------------------------------------------------------------------------- workflow and file checks
const WF_TEXT = read('.github', 'workflows', 'site-deploy.yml')

function jobOf(text, name) {
  const start = text.indexOf('\n  ' + name + ':\n')
  if (start < 0) return ''
  const rest = text.slice(start + 1)
  const next = rest.slice(1).search(/\n {2}[a-z][a-z-]*:\n/)
  return next < 0 ? rest : rest.slice(0, next + 1)
}

// The checks every deploy job shares: gate, environment, checkout, setup-node, the ordered commands, the secrets rule.
function deployJobProblems(job, label, wanted, firstCheck) {
  const p = []
  if (!job) return [label + ' job exists']
  if (!/\n {4}needs: gate\n/.test(job)) p.push(label + ' needs gate')
  if (!/\n {4}runs-on: ubuntu-latest\n/.test(job)) p.push(label + ' runs on ubuntu-latest')
  if (!/\n {4}environment: bm\n/.test(job)) p.push(label + ' uses environment bm')
  if (!/\n {4}timeout-minutes: 15\n/.test(job)) p.push(label + ' timeout 15 minutes')
  if (!/uses: actions\/checkout@v4\n {8}with:\n {10}ref: \$\{\{ inputs\.ref \}\}\n {10}fetch-depth: 0\n {10}persist-credentials: false\n/.test(job)) p.push(label + ' checkout of inputs.ref with full history and persist-credentials: false')
  const onTip = job.indexOf('git ls-remote origin refs/heads/main')
  if (onTip < 0 || onTip < job.indexOf('actions/checkout@v4') || onTip > job.indexOf('actions/setup-node@v4')) p.push(label + ': refuse anything but the tip of main before anything from the ref runs')
  if (!/uses: actions\/setup-node@v4\n {8}with:\n {10}node-version: 24\n/.test(job)) p.push(label + ' setup-node@v4 with Node 24')
  let at = -1
  wanted.forEach((cmd) => {
    const i = job.indexOf('run: ' + cmd + '\n')
    if (i < 0) p.push(label + ' missing step: ' + cmd)
    else if (i < at) p.push(label + ' out of order: ' + cmd)
    else at = i
  })
  if (job.indexOf('actions/checkout@v4') > job.indexOf('actions/setup-node@v4') || job.indexOf('actions/setup-node@v4') > job.indexOf('run: ' + firstCheck)) p.push(label + ': checkout, then setup-node, then the commands')
  job.split(/\n {6}- name: /).slice(1).forEach((s) => {
    const name = s.split('\n')[0]
    const wantsSecrets = /site-deploy-guard|wrangler deploy/.test(s)
    const hasSecrets = /secrets\./.test(s)
    if (wantsSecrets && /\n {8}if:|\|\||;|&/.test(s)) p.push('a guard or deploy step stands alone: ' + name)
    if (wantsSecrets !== hasSecrets) p.push('secrets only on the guard and deploy steps: ' + name)
    if (wantsSecrets && !(/CLOUDFLARE_API_TOKEN: \$\{\{ secrets\.CLOUDFLARE_API_TOKEN \}\}/.test(s) && /CLOUDFLARE_ACCOUNT_ID: \$\{\{ secrets\.CLOUDFLARE_ACCOUNT_ID \}\}/.test(s))) p.push('both secrets by env: ' + name)
  })
  if (/\bgh \b|--remote|d1 |r2 |secret put|continue-on-error/.test(job)) p.push(label + ': nothing but the static deploy may run')
  const deployStep = job.split(/\n {6}- name: /).find((s) => /wrangler deploy/.test(s)) || ''
  if (!/working-directory: cloudflare\n/.test(deployStep)) p.push(label + ': wrangler runs from cloudflare/')
  return p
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
  if (!/DISPATCHED_FROM: \$\{\{ github\.ref \}\}/.test(gate) || !/\[string\]::Equals\(\$env:DISPATCHED_FROM, 'refs\/heads\/main', \[System\.StringComparison\]::Ordinal\)/.test(gate)) p.push('gate requires the run to be started from main')
  if (!/CONFIRM: \$\{\{ inputs\.confirm \}\}/.test(gate)) p.push('gate reads confirm through env')
  if (!/\n {6}target:\n {8}description: [^\n]*\n {8}required: true\n {8}default: site\n {8}type: choice\n {8}options:\n {10}- site\n {10}- forward\n/.test(text)) p.push('input target is a choice, site or forward, default site')
  const deploy = jobOf(text, 'deploy')
  const forward = jobOf(text, 'deploy-forward')
  if (!/\n {4}if: \$\{\{ inputs\.target == 'site' \}\}\n/.test(deploy)) p.push('deploy runs only for target site')
  if (!/\n {4}if: \$\{\{ inputs\.target == 'forward' \}\}\n/.test(forward)) p.push('deploy-forward runs only for target forward')
  p.push(...deployJobProblems(deploy, 'deploy', [
    'node ops/scripts/plans-build.mjs --check',
    'node site/tests/site.test.cjs',
    'node ops/scripts/site-deploy-guard.mjs before',
    'npm ci --no-audit --no-fund',
    'npx wrangler deploy --config ../ops/site/wrangler.toml',
    'node ops/scripts/site-deploy-guard.mjs after'
  ], 'node site/tests/site.test.cjs'))
  p.push(...deployJobProblems(forward, 'deploy-forward', [
    'node cloudflare/scripts/test-site-deploy-pure.cjs',
    'node ops/scripts/site-deploy-guard.mjs before forward',
    'npm ci --no-audit --no-fund',
    'npx wrangler deploy --config ../ops/site-forward/wrangler.toml',
    'node ops/scripts/site-deploy-guard.mjs after forward'
  ], 'node cloudflare/scripts/test-site-deploy-pure.cjs'))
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
  const mod = await import(pathToFileURL(path.join(ROOT, 'ops', 'scripts', 'site-deploy-guard.mjs')).href)
  // The fake public address serves a fixed index page, so the runs get that text to compare with, and the fake account is the expected one.
  const guard = {
    ...mod,
    runBefore: (env, o = {}) => mod.runBefore(env, { expectedSub: SUB, ...o }),
    runAfter: (env, o = {}) => mod.runAfter(env, { expectedSub: SUB, indexText: o.target === 'forward' ? FWD_ROOT_TEXT : SITE_ROOT_TEXT, ...o })
  }

  await check('guard: the address is flexos.<subdomain>.workers.dev (home for the forwarding target) and only a plain subdomain is accepted', () => {
    assert.strictEqual(guard.siteUrl('abc-1', '/site-id.txt'), 'https://flexos.abc-1.workers.dev/site-id.txt')
    assert.strictEqual(guard.siteUrl('abc-1', '/site-id.txt', 'site'), 'https://flexos.abc-1.workers.dev/site-id.txt')
    assert.strictEqual(guard.siteUrl('abc-1', '/site-id.txt', 'forward'), 'https://home.abc-1.workers.dev/site-id.txt')
    assert.throws(() => guard.siteUrl('abc-1', '/', 'other'), guard.GuardError)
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

  await check('guard: the marker must be exactly flexos-site (trimmed), status 200; the old home page marker is not this site', () => {
    assert.ok(guard.markerMatches(200, 'flexos-site'))
    assert.ok(guard.markerMatches(200, '  flexos-site\r\n'))
    for (const [s, b] of [[200, 'flexos-site-2'], [200, 'FlexOS-Site'], [200, ''], [200, '<html>flexos-site</html>'], [404, 'flexos-site'], [302, 'flexos-site'], [200, undefined], [200, 'business-os-home'], [200, 'flexos-forward']]) {
      assert.ok(!guard.markerMatches(s, b), `${s} ${b}`)
    }
  })

  await check('guard: the forwarding target accepts only its own marker or the old home page marker, never the new site marker', () => {
    assert.ok(guard.markerMatches(200, 'flexos-forward\n', 'forward'))
    assert.ok(guard.markerMatches(200, 'business-os-home\n', 'forward'))
    for (const [s, b] of [[200, 'flexos-site'], [200, 'something else'], [200, ''], [404, 'flexos-forward'], [200, 'business-os-home-2']]) {
      assert.ok(!guard.markerMatches(s, b, 'forward'), `${s} ${b}`)
    }
    assert.deepStrictEqual(guard.verdictBefore({ exists: false }, 'forward'), { ok: true, line: 'first deploy' })
    assert.strictEqual(guard.verdictBefore({ exists: true, markerStatus: 200, markerBody: 'business-os-home\n' }, 'forward').ok, true)
    assert.strictEqual(guard.verdictBefore({ exists: true, markerStatus: 200, markerBody: 'flexos-site\n' }, 'forward').ok, false)
  })

  await check('guard before: the first deploy of the name flexos passes the name-is-free path (exit 0), asking only the settings route of flexos', async () => {
    const out = logger()
    const seen = []
    const code = await guard.runBefore(ENV, { fetch: fakeFetch({ '/workers/subdomain': SUB_OK, '/workers/scripts/flexos/settings': MISSING }, seen), log: out.log })
    assert.strictEqual(code, 0)
    assert.deepStrictEqual(out.lines, ['first deploy'])
    assert.ok(seen.some((s) => s.url.endsWith('/workers/scripts/flexos/settings')))
    assert.ok(!seen.some((s) => /scripts\/home\//.test(s.url)), 'the site target never asks about the name home')
  })

  // routes for a forward "before" run: the site marker answers on the flexos address, homeMarker on the old address
  const fwdRoutes = (settings, homeMarker, siteMarker = reply(200, 'flexos-site\n')) => ({
    '/workers/subdomain': SUB_OK,
    '/workers/scripts/home/settings': settings,
    '/site-id.txt': (u) => (u.startsWith('https://flexos.') ? siteMarker : homeMarker)
  })

  await check('guard before: with target forward the name home is read; the old home page is replaced, an unrelated Worker is refused', async () => {
    const seen = []
    const out = logger()
    const ok = await guard.runBefore(ENV, { target: 'forward', fetch: fakeFetch(fwdRoutes(EXISTS, reply(200, 'business-os-home\n')), seen), log: out.log })
    assert.strictEqual(ok, 0)
    assert.ok(seen.some((s) => s.url === 'https://home.' + SUB + '.workers.dev/site-id.txt'))
    const again = await guard.runBefore(ENV, { target: 'forward', fetch: fakeFetch(fwdRoutes(EXISTS, reply(200, 'flexos-forward\n'))), log: () => {} })
    assert.strictEqual(again, 0)
    for (const marker of [reply(200, 'flexos-site'), reply(200, 'someone else'), reply(404, 'nf'), new Error('down')]) {
      const o = logger()
      const code = await guard.runBefore(ENV, { target: 'forward', fetch: fakeFetch(fwdRoutes(EXISTS, marker)), log: o.log })
      assert.strictEqual(code, 1)
      assert.deepStrictEqual(o.lines, ['A Worker named home already exists in this account and is neither the old home page nor the forwarding site. Nothing was changed.'])
    }
    const first = logger()
    assert.strictEqual(await guard.runBefore(ENV, { target: 'forward', fetch: fakeFetch(fwdRoutes(MISSING, reply(404, 'nf'))), log: first.log }), 0)
    assert.deepStrictEqual(first.lines, ['first deploy'])
  })

  await check('guard before (forward): refused with "Deploy the site first" while the flexos address does not serve flexos-site; nothing about home is read', async () => {
    for (const siteMarker of [reply(404, 'nf'), reply(200, 'something else'), reply(200, 'business-os-home\n'), reply(200, 'flexos-forward\n'), reply(500, 'x'), new Error('dns')]) {
      const o = logger()
      const seen = []
      const code = await guard.runBefore(ENV, { target: 'forward', fetch: fakeFetch(fwdRoutes(EXISTS, reply(200, 'business-os-home\n'), siteMarker), seen), log: o.log })
      assert.strictEqual(code, 1)
      assert.deepStrictEqual(o.lines, [guard.SITE_FIRST])
      assert.ok(/^Deploy the site first/.test(o.lines[0]))
      assert.ok(!seen.some((s) => /scripts\/home\//.test(s.url)), 'the Worker home is not even looked at')
    }
    assert.strictEqual(await guard.runBefore(ENV, { target: 'site', fetch: fakeFetch({ '/workers/subdomain': SUB_OK, '/workers/scripts/flexos/settings': MISSING }), log: () => {} }), 0, 'the site target never asks for the forward precondition')
  })

  // A workers.dev subdomain belongs to exactly one Cloudflare account, so comparing it tells the accounts apart whatever
  // the secrets hold. GitHub falls back to a repository-level secret when the environment lacks one, and says nothing about
  // it; without this comparison a deploy could create a Worker in another account.
  const otherAccount = async (g) => {
    for (const target of ['site', 'forward']) {
      for (const settings of [MISSING, EXISTS]) {
        for (const run of ['runBefore', 'runAfter']) {
          const o = logger()
          const seen = []
          const routes = { ...fwdRoutes(settings, reply(200, target === 'site' ? 'flexos-site\n' : 'flexos-forward\n')), '/workers/scripts/flexos/settings': settings }
          // No override: the real constant is compared, and the fake account (example-sub) is another one.
          await assert.rejects(g[run](ENV, { target, fetch: fakeFetch(routes, seen), log: o.log, sleep: async () => {}, now: (() => { let t = 0; return () => { t += 60000; return t } })() }),
            /^Error: This is not the account of the FlexOS sites/, `${target} ${run}`)
          assert.deepStrictEqual(seen.map((s) => s.url.split(ACCOUNT)[1]), ['/workers/subdomain'], 'nothing but the subdomain is asked')
          assert.deepStrictEqual(o.lines, [])
        }
      }
    }
  }
  await check('guard: another account is refused for both targets, before and after, whether the Worker exists or not; nothing else is asked', () => otherAccount(mod))
  await check('guard: the account check is killed by its mutants', async () => {
    const source = read('ops', 'scripts', 'site-deploy-guard.mjs')
    const broken = async (find, put) => {
      assert.ok(source.includes(find), 'mutant text not found: ' + find)
      return import('data:text/javascript;base64,' + Buffer.from(source.split(find).join(put)).toString('base64'))
    }
    for (const [find, put] of [
      ['if (sub !== expected) throw', 'if (false) throw'],
      ["const sub = await ownSubdomain(api, expectedSub, 'Nothing was changed.')", "const sub = subdomainFrom(await api('/workers/subdomain'))"],
      ["const sub = await ownSubdomain(api, expectedSub, 'Its public address was not checked.')", "const sub = subdomainFrom(await api('/workers/subdomain'))"]
    ]) {
      const g = await broken(find, put)
      await assert.rejects(otherAccount(g), assert.AssertionError, find)
    }
  })
  await check('guard: the expected account is the one of the forwarding address, and it passes', async () => {
    assert.strictEqual(mod.FORWARD_TARGET_HOST, 'flexos.' + mod.EXPECTED_SUBDOMAIN + '.workers.dev')
    const own = reply(200, { result: { subdomain: mod.EXPECTED_SUBDOMAIN } })
    assert.strictEqual(await mod.runBefore(ENV, { fetch: fakeFetch({ '/workers/subdomain': own, '/workers/scripts/flexos/settings': MISSING }), log: () => {} }), 0)
    assert.strictEqual(await mod.runBefore(ENV, { target: 'forward', fetch: fakeFetch({ ...fwdRoutes(MISSING, reply(404, 'nf')), '/workers/subdomain': own }), log: () => {} }), 0)
  })
  await check('guard: a missing or empty Cloudflare name stops the run before anything is asked', async () => {
    for (const env of [{}, { CLOUDFLARE_API_TOKEN: TOKEN }, { CLOUDFLARE_ACCOUNT_ID: ACCOUNT }, { ...ENV, CLOUDFLARE_API_TOKEN: '' }, { ...ENV, CLOUDFLARE_ACCOUNT_ID: '' }]) {
      for (const target of ['site', 'forward']) {
        for (const run of ['runBefore', 'runAfter']) {
          const seen = []
          await assert.rejects(guard[run](env, { target, fetch: fakeFetch({}, seen), log: () => {} }), /CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID must be set/)
          assert.deepStrictEqual(seen, [])
        }
      }
    }
  })

  await check('guard before: no Worker named flexos prints first deploy and exits 0', async () => {
    const out = logger()
    const seen = []
    const code = await guard.runBefore(ENV, { fetch: fakeFetch({ '/workers/subdomain': SUB_OK, '/workers/scripts/flexos/settings': MISSING }, seen), log: out.log })
    assert.strictEqual(code, 0)
    assert.deepStrictEqual(out.lines, ['first deploy'])
    assert.ok(!seen.some((s) => s.url.includes('workers.dev/site-id')), 'a first deploy must not ask the public address')
    assert.ok(seen.every((s) => s.url.startsWith('https://api.cloudflare.com/client/v4/accounts/' + ACCOUNT + '/') || s.url.startsWith('https://')), 'only https')
  })

  await check('guard before: an existing Worker that serves the marker is this site (exit 0)', async () => {
    const out = logger()
    const code = await guard.runBefore(ENV, { fetch: fakeFetch({ '/workers/subdomain': SUB_OK, '/workers/scripts/flexos/settings': EXISTS, '/site-id.txt': reply(200, 'flexos-site\n') }), log: out.log })
    assert.strictEqual(code, 0)
  })

  await check('guard before: a Worker named flexos that serves the old home page marker is not this site (exit 1)', async () => {
    const out = logger()
    const code = await guard.runBefore(ENV, { fetch: fakeFetch({ '/workers/subdomain': SUB_OK, '/workers/scripts/flexos/settings': EXISTS, '/site-id.txt': reply(200, 'business-os-home\n') }), log: out.log })
    assert.strictEqual(code, 1)
  })

  await check('guard before: an existing Worker that is not this site is refused with the exact message (exit 1)', async () => {
    for (const marker of [reply(200, 'something else'), reply(404, 'nf'), reply(200, ''), new Error('network down')]) {
      const out = logger()
      const code = await guard.runBefore(ENV, { fetch: fakeFetch({ '/workers/subdomain': SUB_OK, '/workers/scripts/flexos/settings': EXISTS, '/site-id.txt': marker }), log: out.log })
      assert.strictEqual(code, 1)
      assert.deepStrictEqual(out.lines, ['A Worker named flexos already exists in this account and is not this site. Nothing was changed.'])
    }
  })

  await check('guard before: an odd API status or a missing subdomain stops with an error, never a first deploy', async () => {
    for (const settings of [reply(500, {}), reply(403, { errors: [{ code: 10000 }] }), reply(404, { errors: [{ code: 7003 }] }), reply(429, {})]) {
      const out = logger()
      await assert.rejects(guard.runBefore(ENV, { fetch: fakeFetch({ '/workers/subdomain': SUB_OK, '/workers/scripts/flexos/settings': settings }), log: out.log }), guard.GuardError)
      assert.ok(!out.lines.includes('first deploy'))
    }
    await assert.rejects(guard.runBefore(ENV, { fetch: fakeFetch({ '/workers/subdomain': reply(200, { result: { subdomain: null } }), '/workers/scripts/flexos/settings': MISSING }), log: () => {} }), guard.GuardError)
    await assert.rejects(guard.runBefore({}, { fetch: fakeFetch({}), log: () => {} }), guard.GuardError)
  })

  await check('guard: the token and the account id are sent only to api.cloudflare.com and are never printed', async () => {
    const out = logger()
    const seen = []
    await guard.runBefore(ENV, { fetch: fakeFetch({ '/workers/subdomain': SUB_OK, '/workers/scripts/flexos/settings': EXISTS, '/site-id.txt': reply(200, 'other') }, seen), log: out.log })
    const all = out.lines.join('\n')
    assert.ok(!all.includes(TOKEN) && !all.includes(ACCOUNT))
    for (const s of seen) {
      const authed = JSON.stringify(s.headers).includes(TOKEN)
      assert.strictEqual(authed, s.url.startsWith('https://api.cloudflare.com/'), s.url)
      if (!s.url.startsWith('https://api.cloudflare.com/')) assert.ok(!s.url.includes(ACCOUNT))
    }
    const source = read('ops', 'scripts', 'site-deploy-guard.mjs')
    assert.ok(!/log\([^)]*(?:CLOUDFLARE_API_TOKEN|CLOUDFLARE_ACCOUNT_ID|token|account)\b/.test(source.replace(/\/\/.*$/gm, '')), 'no log call may name the token or the account')
    const errCode = await guard.runBefore(ENV, { fetch: fakeFetch({ '/workers/subdomain': SUB_OK, '/workers/scripts/flexos/settings': MISSING }), log: out.log })
    assert.strictEqual(errCode, 0)
    let message = ''
    try { await guard.runBefore(ENV, { fetch: fakeFetch({ '/workers/subdomain': reply(500, 'x') }), log: () => {} }) } catch (e) { message = e.message }
    assert.ok(message && !message.includes(TOKEN) && !message.includes(ACCOUNT))
  })

  await check('guard after: all checks pass, the address is printed, exit 0', async () => {
    const out = logger()
    const code = await guard.runAfter(ENV, { fetch: fakeFetch(goodSite()), log: out.log, sleep: async () => {} })
    assert.strictEqual(code, 0)
    assert.ok(out.lines[0].startsWith('Public address: https://flexos.' + SUB + '.workers.dev/'), out.lines[0])
    assert.strictEqual(out.lines.filter((l) => l.startsWith('ok  ')).length, 10)
    assert.ok(!out.lines.some((l) => l.startsWith('FAIL')))
  })

  await check('guard after: every miss is a failure (private file public, public file missing, header missing, wrong marker)', async () => {
    const cases = {
      'README public': { '/README.md': reply(200, 'x') },
      'test public': { '/tests/site.test.cjs': reply(200, 'x') },
      'pricing missing': { '/pricing.html': reply(404, 'x') },
      'plans.json missing': { '/plans.json': reply(404, 'x') },
      'site-info.json missing': { '/site-info.json': reply(404, 'x') },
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
    assert.strictEqual(rootCalls, 4, 'two misses, the hash read that goes live, then the settle read')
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
      fetch: fakeFetch(goodSite({ '/site-id.txt': () => { calls += 1; return calls < 4 ? (calls === 2 ? new Error('dns') : reply(404, 'nf')) : reply(200, 'flexos-site') } })),
      log: out.log, sleep: async (ms) => { t += ms }, now: () => t
    })
    assert.strictEqual(code, 0)
    assert.ok(calls >= 4 && t <= 180000)
  })

  await check('guard after: the live index.html must be the one of the checked-out ref (hash), for both targets; an old deploy is waited out, never accepted', async () => {
    for (const target of ['site', 'forward']) {
      const good = target === 'site' ? goodSite : goodForward
      const root = target === 'site' ? SITE_ROOT_TEXT : FWD_ROOT_TEXT
      // the previous deploy still answers with the right marker but old files
      let t = 0
      const out = logger()
      const stale = await guard.runAfter(ENV, { target, fetch: fakeFetch(good({ '.workers.dev/': reply(200, 'OLD INDEX', GOOD_HEADERS) })), log: out.log, sleep: async () => { t += 5000 }, now: () => t })
      assert.strictEqual(stale, 1, target)
      assert.ok(/not the index\.html of this commit/.test(out.lines.join('\n')), target)
      // the new files arrive after a few asks
      let asks = 0
      let t2 = 0
      const out2 = logger()
      const late = { '.workers.dev/': () => { asks += 1; return asks < 4 ? reply(200, 'OLD INDEX', GOOD_HEADERS) : reply(200, root, GOOD_HEADERS) } }
      const fresh = await guard.runAfter(ENV, { target, fetch: fakeFetch(good(late)), log: out2.log, sleep: async (ms) => { t2 += ms }, now: () => t2 })
      assert.strictEqual(fresh, 0, target)
      assert.ok(asks >= 4 && t2 <= 180000, target)
      // a change of one character is a different hash
      assert.notStrictEqual(mod.sha256(root), mod.sha256(root + ' '))
      assert.strictEqual(mod.sha256('é'), mod.sha256(Buffer.from('é', 'utf8').toString('utf8')))
    }
    // by default the guard compares with the real file of the target
    assert.strictEqual(mod.localIndexText('site'), fs.readFileSync(path.join(ROOT, 'site', 'index.html'), 'utf8'))
    assert.strictEqual(mod.localIndexText('forward'), fs.readFileSync(path.join(ROOT, 'ops', 'site-forward', 'index.html'), 'utf8'))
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

  // "Re-run failed jobs" repeats a deploy job without the gate, so each job asks for itself.
  const noRerun = (text) => {
    for (const name of ['gate', 'deploy', 'deploy-forward']) {
      const job = jobOf(text, name)
      assert.strictEqual(runGuards(job, 'tip').passed, true, name)
      assert.strictEqual(runGuards(job, 'tip', { attempt: 2 }).passed, false, `${name}: a re-run is refused`)
      assert.ok(job.indexOf('Start a new run') > 0 && job.indexOf('Start a new run') < job.indexOf('\n      - name: ', job.indexOf('- name: ') + 1), `${name}: it is the first step`)
    }
  }
  await check('workflow: a re-run of an old run is refused by the gate and by each deploy job', () => noRerun(WF_TEXT))

  const onlyTip = (text) => {
    for (const name of ['deploy', 'deploy-forward']) {
      for (const state of ['moved', 'old', 'branch', 'tag', 'unreachable']) {
        assert.strictEqual(runGuards(jobOf(text, name), state).passed, false, `${name} ${state}`)
      }
    }
  }
  await check('workflow: neither deploy job runs anything but the current tip of main, whatever ref was chosen or named', () => onlyTip(WF_TEXT))

  await check('workflow: the main checks are killed by their mutants', () => {
    for (const [name, find, replace, scenario] of [
      ['re-run check gone', /"\$RUN_ATTEMPT" != "1"/g, '"$RUN_ATTEMPT" = "x"', noRerun],
      ['tip not compared', /"\$\(git rev-parse HEAD\)" != "\$tip"/g, '"x" = "y"', onlyTip],
      ['the event\'s commit instead of the live tip', /tip="\$\([^\n]*/g, 'tip="${{ github.sha }}"', onlyTip]
    ]) {
      const changed = WF_TEXT.replace(find, replace)
      assert.notStrictEqual(changed, WF_TEXT, `mutant "${name}" changed nothing`)
      assert.throws(() => scenario(changed), assert.AssertionError, `mutant "${name}" was not caught`)
    }
    const mutants = {
      'main not required': (t) => t.replace("'refs/heads/main'", "'refs/heads/x'"),
      'history not fetched': (t) => t.replace('          fetch-depth: 0\n', ''),
      'site job has no check': (t) => t.replace('git ls-remote origin', 'git log -1'),
      'forward job has no check': (t) => t.replace(/(deploy-forward:[\s\S]*?)git ls-remote origin/, '$1git log -1')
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
    assert.strictEqual(read('site', 'site-id.txt'), 'flexos-site\n')
  })

  await check('guard: an account whose name only resembles the expected one is refused too', async () => {
    for (const near of ['khshop-2', 'KHSHOP', 'my-khshop', 'khsho', ' khshop']) {
      for (const target of ['site', 'forward']) {
        for (const run of ['runBefore', 'runAfter']) {
          const seen = []
          await assert.rejects(mod[run](ENV, { target, fetch: fakeFetch({ '/workers/subdomain': reply(200, { success: true, result: { subdomain: near } }) }, seen), log: () => {}, sleep: async () => {}, now: (() => { let t = 0; return () => { t += 60000; return t } })() }), mod.GuardError, near)
          assert.strictEqual(seen.length, 1, 'nothing but the subdomain is asked')
        }
      }
    }
  })
  // wrangler takes an account from the config before it looks at the environment, so a config that names one would send the
  // deploy past the account the guard has just approved.
  await check('guard: a config that is not exactly the site\'s own is refused before Cloudflare is asked', async () => {
    for (const [target, folder] of [['site', 'site'], ['forward', 'site-forward']]) {
      const own = read('ops', folder, 'wrangler.toml')
      assert.deepStrictEqual(mod.configProblems(own, target), [])
      const top = own.indexOf('name = ')
      const with_ = (line) => own.slice(0, top) + line + '\n' + own.slice(top)
      for (const [name, text] of [
        ['an account', with_('account_id = "0123456789abcdef0123456789abcdef"')],
        ['an account, quoted key', with_('"account_id" = "0123456789abcdef0123456789abcdef"')],
        ["an account, single quotes", with_("'account_id' = '0123456789abcdef0123456789abcdef'")],
        ['an account at the end', own + '\naccount_id = "0123456789abcdef0123456789abcdef"\n'],
        ['another environment', own + '\n[env.other]\nname = "x"\n'],
        ['a route', with_('routes = ["example.com/*"]')],
        ['code', with_('main = "index.js"')],
        ['another Worker', own.replace(/^name = .*$/m, 'name = "business-os"')],
        ['another folder', own.replace(/^directory = .*$/m, 'directory = "../.."')],
        ['no workers.dev address', own.replace(/^workers_dev = true$/m, 'workers_dev = false')],
        ['the same line twice', with_('workers_dev = true')],
        ['nothing at all', ''],
      ]) {
        assert.notStrictEqual(text, own, name)
        assert.ok(mod.configProblems(text, target).length > 0, target + ': ' + name)
        const seen = []
        await assert.rejects(guard.runBefore(ENV, { target, configText: text, fetch: fakeFetch({}, seen), log: () => {} }), /config is not this site's own/, name)
        assert.deepStrictEqual(seen, [], 'Cloudflare is not asked')
      }
    }
    assert.ok(mod.configProblems(read('ops', 'site', 'wrangler.toml'), 'forward').length > 0, 'each target has its own')
  })
  await check('workflow: a guard or deploy step cannot be skipped or forgiven', () => {
    for (const [name, find, put] of [
      ['a deploy that runs after a refusal', '        run: npx wrangler deploy', '        if: always()\n        run: npx wrangler deploy'],
      ['a guard that may fail', 'site-deploy-guard.mjs before\n', 'site-deploy-guard.mjs before || true\n'],
      ['a guard whose result is dropped', 'site-deploy-guard.mjs before\n', 'site-deploy-guard.mjs before; true\n'],
    ]) {
      const changed = WF_TEXT.replace(find, put)
      assert.notStrictEqual(changed, WF_TEXT, name)
      assert.ok(workflowProblems(changed).length > 0, name)
    }
  })
  await check('guard: no message after a deploy says that nothing was changed', () => {
    const source = read('ops', 'scripts', 'site-deploy-guard.mjs')
    assert.ok(!/unexpected error[^\n]*Nothing was changed/.test(source))
  })
  await check('ops/site/wrangler.toml: name flexos, assets-only, one address, no main, account, route or binding', () => {
    const t = read('ops', 'site', 'wrangler.toml')
    const code = t.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n')
    assert.ok(/^name = "flexos"$/m.test(code))
    assert.ok(/^compatibility_date = "\d{4}-\d{2}-\d{2}"$/m.test(code))
    assert.ok(/^workers_dev = true$/m.test(code) && /^preview_urls = false$/m.test(code))
    assert.ok(/^\[assets\]\ndirectory = "\.\.\/\.\.\/site"\nnot_found_handling = "404-page"$/m.test(code))
    for (const bad of ['main', 'account_id', 'routes', 'route', 'zone_id', 'triggers', 'crons', 'kv_namespaces', 'd1_databases', 'r2_buckets', 'services', 'vars', 'queues', 'durable_objects', 'binding', 'run_worker_first', 'env']) {
      assert.ok(!new RegExp('^\\s*(?:\\[+)?' + bad + '\\b', 'm').test(code), 'must not set ' + bad)
    }
    assert.ok(fs.existsSync(path.resolve(ROOT, 'ops', 'site', '..', '..', 'site', 'index.html')), 'the assets directory resolves to site/')
  })

  await check('guard after (forward): the old address answers 200 on the four pages, 404 elsewhere, carries the headers, and each page forwards to the same page on the flexos address', async () => {
    const out = logger()
    const code = await guard.runAfter(ENV, { target: 'forward', fetch: fakeFetch(goodForward()), log: out.log, sleep: async () => {} })
    assert.strictEqual(code, 0)
    assert.ok(out.lines[0].startsWith('Public address: https://home.' + SUB + '.workers.dev/'), out.lines[0])
    assert.ok(out.lines.some((l) => l.includes('every page forwards to https://' + FWD_HOST)))
    assert.ok(!out.lines.some((l) => l.startsWith('FAIL')))
    const cases = {
      'pricing forwards to the wrong page': { '/pricing.html': forwardPage('/') },
      'security does not forward': { '/security.html': reply(200, '<p>hi</p>') },
      'forwards to another host': { '/privacy.html': reply(200, '<meta http-equiv="refresh" content="0; url=https://evil.example/privacy.html">') },
      'a missing page answers 200': { '/no-such-page': reply(200, 'x') },
      'no csp': { '.workers.dev/': reply(200, `<meta http-equiv="refresh" content="0; url=https://${FWD_HOST}/">`, {}) }
    }
    for (const name of Object.keys(cases)) {
      const o = logger()
      const c = await guard.runAfter(ENV, { target: 'forward', fetch: fakeFetch(goodForward(cases[name])), log: o.log, sleep: async () => {}, settleTries: 2 })
      assert.strictEqual(c, 1, name)
      assert.ok(o.lines.some((l) => l.startsWith('FAIL')), name)
    }
    const o2 = logger()
    let t = 0
    const wrongSite = await guard.runAfter(ENV, { target: 'forward', fetch: fakeFetch(goodForward({ '/site-id.txt': reply(200, 'flexos-site') })), log: o2.log, sleep: async () => { t += 5000 }, now: () => t })
    assert.strictEqual(wrongSite, 1)
  })

  await check('guard: the forwarding host is written in one place and every forwarding page uses exactly it', () => {
    assert.strictEqual(guard.FORWARD_TARGET_HOST, 'flexos.khshop.workers.dev')
    const dir = path.join(ROOT, 'ops', 'site-forward')
    const pages = ['index.html', 'pricing.html', 'security.html', 'privacy.html', '404.html']
    const want = { 'index.html': '/', 'pricing.html': '/pricing.html', 'security.html': '/security.html', 'privacy.html': '/privacy.html', '404.html': '/' }
    for (const name of pages) {
      const text = read('ops', 'site-forward', name)
      const refresh = text.match(/<meta http-equiv="refresh" content="0; url=(https:\/\/[^"]+)">/)
      assert.ok(refresh, name + ' has the refresh')
      assert.strictEqual(refresh[1], 'https://' + guard.FORWARD_TARGET_HOST + want[name], name)
      const hrefs = [...text.matchAll(/href="([^"]*)"/g)].map((m) => m[1])
      assert.deepStrictEqual(hrefs, [refresh[1]], name + ' has one plain link to the same address')
      assert.ok(/lang="en"/.test(text) && /lang="km"/.test(text), name + ' says it in English and Khmer')
      assert.ok(/name="viewport"/.test(text) && /name="robots" content="noindex"/.test(text), name)
      assert.ok(!/<script|<style|\sstyle=|\son[a-z]+=|<link|<img|<iframe|<form|<input/i.test(text), name + ' runs no script and loads nothing')
      assert.ok(/(\n|^)<!DOCTYPE html>/.test(text))
    }
    const others = fs.readdirSync(dir).filter((n) => !pages.includes(n)).sort()
    assert.deepStrictEqual(others, ['.assetsignore', '_headers', 'site-id.txt', 'wrangler.toml'])
    assert.strictEqual(read('ops', 'scripts', 'site-deploy-guard.mjs').split('khshop').length, 2, 'the account subdomain is spelled once in the guard')
  })

  await check('ops/site-forward: _headers noindex with a CSP that allows nothing, wrangler.toml name home assets-only, marker, .assetsignore', () => {
    const lines = read('ops', 'site-forward', '_headers').split('\n').filter((l) => l.trim() !== '')
    assert.strictEqual(lines[0], '/*')
    assert.strictEqual(lines.filter((l) => !l.startsWith(' ')).length, 1)
    const get = (n) => { const l = lines.find((x) => x.trim().startsWith(n + ':')); return l ? l.trim().slice(n.length + 1).trim() : null }
    assert.strictEqual(get('X-Robots-Tag'), 'noindex')
    assert.strictEqual(get('X-Content-Type-Options'), 'nosniff')
    assert.strictEqual(get('X-Frame-Options'), 'DENY')
    assert.strictEqual(get('Content-Security-Policy'), "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
    assert.ok(!/script-src|unsafe-/.test(get('Content-Security-Policy')))
    const t = read('ops', 'site-forward', 'wrangler.toml')
    const code = t.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n')
    assert.ok(/^name = "home"$/m.test(code))
    assert.ok(/^compatibility_date = "\d{4}-\d{2}-\d{2}"$/m.test(code))
    assert.ok(/^workers_dev = true$/m.test(code) && /^preview_urls = false$/m.test(code))
    assert.ok(/^\[assets\]\ndirectory = "\."\nnot_found_handling = "404-page"$/m.test(code))
    for (const bad of ['main', 'account_id', 'routes', 'route', 'zone_id', 'triggers', 'crons', 'kv_namespaces', 'd1_databases', 'r2_buckets', 'services', 'vars', 'queues', 'durable_objects', 'binding', 'run_worker_first', 'env']) {
      assert.ok(!new RegExp('^\\s*(?:\\[+)?' + bad + '\\b', 'm').test(code), 'must not set ' + bad)
    }
    assert.strictEqual(read('ops', 'site-forward', 'site-id.txt'), 'flexos-forward\n')
    assert.strictEqual(guard.TARGETS.forward.marker, 'flexos-forward')
    const ignore = read('ops', 'site-forward', '.assetsignore').split('\n').map((l) => l.trim()).filter(Boolean).sort()
    assert.deepStrictEqual(ignore, ['.assetsignore', 'wrangler.toml'])
    assert.strictEqual(guard.TARGETS.site.name, read('ops', 'site', 'wrangler.toml').match(/^name = "([a-z]+)"$/m)[1])
    assert.strictEqual(guard.TARGETS.forward.name, t.match(/^name = "([a-z]+)"$/m)[1])
  })

  await check('workflow: the target input chooses between the two deploy jobs; the forward job is killed by its own mutants', () => {
    assert.ok(/\n {6}target:\n/.test(WF_TEXT))
    const forwardOnly = {
      'forward uses the site config': (t) => t.replace('--config ../ops/site-forward/wrangler.toml', '--config ../ops/site/wrangler.toml'),
      'forward guard without target': (t) => t.replace('site-deploy-guard.mjs before forward', 'site-deploy-guard.mjs before'),
      'forward after without target': (t) => t.replace('site-deploy-guard.mjs after forward', 'site-deploy-guard.mjs after'),
      'forward runs for every target': (t) => t.replace("inputs.target == 'forward'", "inputs.target != 'site'"),
      'site runs for every target': (t) => t.replace("inputs.target == 'site'", "inputs.target != 'forward'"),
      'forward without gate': (t) => t.replace(/(deploy-forward:\n[^\n]*\n) {4}needs: gate\n/, '$1'),
      'forward in another environment': (t) => t.replace(/(deploy-forward:[\s\S]*?)environment: bm/, '$1environment: production'),
      'forward credentials persisted': (t) => t.replace(/(deploy-forward:[\s\S]*?)persist-credentials: false/, '$1persist-credentials: true'),
      'forward secret on the install step': (t) => t.replace(/(deploy-forward:[\s\S]*?)run: npm ci --no-audit --no-fund/, '$1env:\n          X: ${{ secrets.CLOUDFLARE_API_TOKEN }}\n        run: npm ci --no-audit --no-fund'),
      'forward deploy without cloudflare dir': (t) => t.replace(/(Deploy the forwarding Worker\n) {8}working-directory: cloudflare\n/, '$1'),
      'forward target input removed': (t) => t.replace(/ {6}target:\n[\s\S]*?- forward\n/, ''),
      'target default forward': (t) => t.replace('default: site', 'default: forward')
    }
    for (const name of Object.keys(forwardOnly)) {
      const changed = forwardOnly[name](WF_TEXT)
      assert.notStrictEqual(changed, WF_TEXT, `mutant "${name}" changed nothing`)
      assert.ok(workflowProblems(changed).length > 0, `mutant "${name}" was not caught`)
    }
    assert.ok(!/inputs\.target/.test(WF_TEXT.split('\n').filter((l) => /^\s*run:/.test(l)).join('\n')), 'the target is never inside a run line')
  })

  console.log(`site-deploy pure: ${passed} checks passed`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
