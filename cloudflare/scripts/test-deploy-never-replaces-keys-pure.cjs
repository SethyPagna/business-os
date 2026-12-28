// A release must never replace the keys that stored data is locked with, and
// the two old one-command releases run only for a new shop's first set-up.
//
// sync-secrets.cjs is run here with a pretend file system and a pretend
// wrangler: nothing is read from this PC and nothing is sent anywhere.
//
// Run: node scripts/test-deploy-never-replaces-keys-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { spawnSync } = require('node:child_process')

const root = path.join(__dirname, '..', '..')
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8')

let checks = 0
function check(name, fn) {
  fn()
  checks += 1
  console.log('PASS', name)
}

function namesSentToCloudflare(devVars) {
  const sent = []
  const stubs = {
    fs: { existsSync: () => true, readFileSync: (file) => (String(file).endsWith('.dev.vars') ? devVars : '') },
    child_process: { spawnSync: (_node, argv) => { sent.push(argv[argv.length - 1]); return { status: 0 } } },
  }
  vm.runInNewContext(read('cloudflare', 'scripts', 'sync-secrets.cjs').replace(/^#!.*/, ''), {
    require: (name) => stubs[name] || require(name),
    __dirname,
    process: { env: {}, execPath: 'node', cwd: () => __dirname, exit: (code) => { throw new Error(`exit ${code}`) } },
    console: { log() {}, warn() {}, error() {} },
  })
  return sent
}

check('a filled .dev.vars never replaces the encryption key or the password pepper', () => {
  const sent = namesSentToCloudflare([
    'APP_ENCRYPTION_KEY=local-value', 'PASSWORD_PEPPER=local-value', 'RESEND_API_KEY=local-value',
  ].join('\n'))
  assert.deepEqual(sent, ['RESEND_API_KEY'])
})

function guard(env) {
  const base = { ...process.env }
  delete base.BUSINESS_OS_FIRST_SETUP
  return spawnSync(process.execPath, [path.join(__dirname, 'first-setup-only.cjs')], { env: { ...base, ...env }, encoding: 'utf8' })
}

check('the old command stops with one sentence that names the release on GitHub', () => {
  const refused = guard({})
  assert.equal(refused.status, 1)
  assert.equal(refused.stderr.trim().split(/\r?\n/).length, 1)
  assert.match(refused.stderr, /GitHub/)
  assert.match(refused.stderr, /BUSINESS_OS_FIRST_SETUP=1/)
  assert.equal(guard({ BUSINESS_OS_FIRST_SETUP: '1' }).status, 0)
})

check('every npm command that sends the secrets and publishes asks before it does anything', () => {
  const scripts = Object.entries(JSON.parse(read('cloudflare', 'package.json')).scripts).filter(([, script]) => /secrets:sync/.test(script))
  assert.deepEqual(scripts.map(([name]) => name).sort(), ['deploy:full', 'deploy:full:free'])
  for (const [name, script] of scripts) assert.ok(script.startsWith('node scripts/first-setup-only.cjs && '), name)
})

check('the one-command release for Windows asks before its first step', () => {
  const script = read('ops', 'scripts', 'powershell', 'full-automation.ps1')
  const asks = script.indexOf("if ($env:BUSINESS_OS_FIRST_SETUP -ne '1') {")
  assert.ok(asks > 0, 'no first set-up check')
  assert.ok(asks < script.indexOf('Invoke-Step "'), 'the check comes after a step')
  assert.match(script.slice(asks, script.indexOf('}', asks)), /GitHub[\s\S]*exit 1/)
})

check('both guides name the variable', () => {
  assert.match(read('DEPLOY.md'), /BUSINESS_OS_FIRST_SETUP/)
  assert.match(read('run', 'README.md'), /BUSINESS_OS_FIRST_SETUP/)
})

console.log(`\n${checks} checks passed`)
