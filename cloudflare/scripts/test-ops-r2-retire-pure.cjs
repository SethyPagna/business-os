#!/usr/bin/env node
// Offline checks for retiring the old R2 bucket: ops/scripts/ops-r2-retire.mjs and the parts of .github/workflows/ops.yml
// that run it. Every guard is killed by a planted mutant: the same check runs against a copy of the code (or the workflow
// text) with that guard removed, and must go red. No network, no wrangler, no Cloudflare call.
//
//   - r2-apac-copy: verify-only is the default mode; copy and topup are refused once production reads the apac bucket,
//     before anything is installed or deployed.
//   - r2-old-retire: one hard-coded bucket name, a name with "apac" refused first, production must be bound to the apac
//     bucket, the confirm word, the Production environment, counts only, and delete-bucket only on an empty listing.
'use strict'

const assert = require('assert')
const fs = require('fs')
const os = require('os')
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

const ACCOUNT = '0123456789abcdef0123456789abcdef'
const V1 = 'aaaaaaaa-0000-4000-8000-000000000001'
const V2 = 'aaaaaaaa-0000-4000-8000-000000000002'
const OLD = 'business-os-assets'
const APAC = 'business-os-assets-apac'
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'r2ret-pure-'))

// A copy of the code with some text replaced, in a temp tree that mirrors ops/, so its relative imports resolve.
let variantCount = 0
async function loadVariant(replacements = []) {
  const dir = path.join(SCRATCH, `v${variantCount += 1}`)
  const scripts = path.join(dir, 'ops', 'scripts')
  const worker = path.join(dir, 'ops', 'r2-copy-worker', 'src')
  fs.mkdirSync(path.join(scripts, 'deploy-kit'), { recursive: true })
  fs.mkdirSync(worker, { recursive: true })
  for (const f of ['ops-common.mjs', 'ops-crypto.mjs', 'ops-r2-lib.mjs', 'deploy-kit/libsql.cjs']) fs.copyFileSync(path.join(ROOT, 'ops', 'scripts', f), path.join(scripts, f))
  fs.copyFileSync(path.join(ROOT, 'ops', 'r2-copy-worker', 'src', 'core.mjs'), path.join(worker, 'core.mjs'))
  let text = read('ops', 'scripts', 'ops-r2-retire.mjs')
  for (const [from, to] of replacements) {
    assert.ok(text.includes(from), `the mutant must change something: ${from.slice(0, 60)}`)
    text = text.replace(from, () => to)
  }
  fs.writeFileSync(path.join(scripts, 'ops-r2-retire.mjs'), text)
  return import(pathToFileURL(path.join(scripts, 'ops-r2-retire.mjs')).href)
}

// Fake Cloudflare API: the production binding, the old bucket's objects, lifecycle rules, and every call made.
function fakeApi({ production = 'destination', objects = [], lifecycleStored = true, deleteStatus = 200 } = {}) {
  const calls = []
  let rules = []
  let deleted = false
  async function api(method, p, opts) {
    calls.push(`${method} ${p.split('?')[0]}`)
    const prod = `/accounts/${ACCOUNT}/workers/scripts/business-os`
    if (production === 'throws' && p.startsWith(prod)) throw new Error('network down')
    if (method === 'GET' && p === `${prod}/deployments`) {
      if (production === 'error') return { ok: false, status: 503, json: { success: false, errors: [{ code: 10000 }] } }
      const versions = production === 'split' ? [{ version_id: V1, percentage: 50 }, { version_id: V2, percentage: 50 }] : [{ version_id: V1, percentage: 100 }]
      return { ok: true, status: 200, json: { success: true, result: { deployments: [{ id: 'd', created_on: '2026-09-27T00:00:00Z', versions }] } } }
    }
    if (method === 'GET' && (p === `${prod}/versions/${V1}` || p === `${prod}/versions/${V2}`)) {
      const bindings = (b) => ({ ok: true, status: 200, json: { success: true, result: { resources: { bindings: b } } } })
      if (production === 'shape') return bindings('none')
      if (production === 'renamed') return bindings([{ type: 'r2_bucket', name: 'MEDIA', bucket_name: APAC }])
      if (production === 'wrongtype') return bindings([{ type: 'kv_namespace', name: 'ASSETS', namespace_id: 'x' }])
      if (production === 'jurisdiction') return bindings([{ type: 'r2_bucket', name: 'ASSETS', bucket_name: APAC, jurisdiction: 'eu' }])
      const bucket = production === 'destination' ? APAC : production === 'source' ? OLD : production === 'split' ? (p.endsWith(V1) ? APAC : OLD) : 'someone-else'
      return bindings([{ type: 'r2_bucket', name: 'ASSETS', bucket_name: bucket }])
    }
    const base = `/accounts/${ACCOUNT}/r2/buckets/${OLD}`
    if (method === 'GET' && p.startsWith(`${base}/objects`)) {
      return deleted ? { ok: false, status: 404, json: { success: false, errors: [{ code: 10006 }] } }
        : { ok: true, status: 200, json: { success: true, result: objects, result_info: { is_truncated: false } } }
    }
    if (method === 'PUT' && p === `${base}/lifecycle`) {
      if (lifecycleStored) rules = opts.body.rules
      return { ok: true, status: 200, json: { success: true, result: {} } }
    }
    if (method === 'GET' && p === `${base}/lifecycle`) return { ok: true, status: 200, json: { success: true, result: { rules } } }
    if (method === 'DELETE' && p === base) {
      if (deleteStatus === 200) deleted = true
      return { ok: deleteStatus === 200, status: deleteStatus, json: { success: deleteStatus === 200 } }
    }
    if (method === 'GET' && p === base) {
      return deleted ? { ok: false, status: 404, json: { success: false, errors: [{ code: 10006 }] } } : { ok: true, status: 200, json: { success: true, result: { name: OLD } } }
    }
    return { ok: false, status: 404, json: { success: false, errors: [{ code: 10007 }] } }
  }
  return { api, calls }
}

const objs = (...keys) => keys.map((key, i) => ({ key, size: 100 * (i + 1), last_modified: '2026-09-27T00:00:00Z' }))
const WRITES = /^(PUT|DELETE|POST|PATCH) /
const INPUT = { bucket: OLD, confirm: 'r2-old-retire', mode: 'plan' }

async function refusal(mod, input, fake) {
  try {
    await mod.runRetire({ api: fake.api, accountId: ACCOUNT, ...input })
  } catch (err) {
    return err && err.code
  }
  return null
}

// ------------------------------------------------------------- workflow text

function jobText(text, job) {
  const start = text.indexOf(`\n  ${job}:\n`)
  assert.ok(start >= 0, `job ${job} not found`)
  const next = text.slice(start + 1).search(/\n  [a-z0-9-]+:\n/)
  return next < 0 ? text.slice(start) : text.slice(start, start + 1 + next)
}

// Returns the list of problems; empty means the workflow keeps every promise of this lane.
function workflowProblems(text) {
  const problems = []
  const mode = /\n      mode:\n([\s\S]*?)\n      pack:/.exec(text)
  if (!mode || !/\n        default: verify-only\n/.test(mode[1])) problems.push('the mode input must default to verify-only')
  const apac = jobText(text, 'r2-apac-copy')
  const guard = apac.indexOf('node ops/scripts/ops-r2-retire.mjs guard-copy-modes')
  const guardStep = guard < 0 ? '' : apac.slice(apac.lastIndexOf('- name:', guard), guard)
  if (guard < 0) problems.push('r2-apac-copy has no guard-copy-modes step')
  else {
    if (!/OPS_R2_MODE: \$\{\{ inputs\.mode \}\}/.test(guardStep)) problems.push('the guard step must read the chosen mode')
    for (const later of ['npm ci', 'ops-r2.mjs buckets', 'ops-r2.mjs run']) {
      const at = apac.indexOf(later)
      if (at < 0 || at < guard) problems.push(`the guard must run before ${later}`)
    }
  }
  const retire = jobText(text, 'r2-old-retire')
  if (!/\n    environment: production\n/.test(retire)) problems.push('r2-old-retire must run in the production environment')
  if (!/\n    needs: gate\n/.test(retire)) problems.push('r2-old-retire must wait for the gate')
  const ifLine = /\n    if: (.*)\n/.exec(retire)
  if (!ifLine || ifLine[1] !== "inputs.task == 'r2-old-retire' && github.ref == 'refs/heads/main'") problems.push('r2-old-retire must run only for its own task, and only from main')
  if (!retire.includes("[string]::Equals($env:CONFIRM, 'r2-old-retire', [System.StringComparison]::Ordinal)")) problems.push('r2-old-retire needs the ordinal confirm check')
  if (!/\n          OPS_R2_RETIRE_BUCKET: business-os-assets\n/.test(retire)) problems.push('the bucket name must be the one literal business-os-assets')
  if (/OPS_R2_RETIRE_BUCKET: .*(\$\{\{|apac)/.test(retire)) problems.push('the bucket name must not be an expression or name apac')
  if (!/OPS_R2_RETIRE_MODE: \$\{\{ inputs\.mode \}\}/.test(retire)) problems.push('the retire step must read the chosen mode')
  if (!/CONFIRM: \$\{\{ inputs\.confirm \}\}\n        run: node ops\/scripts\/ops-r2-retire\.mjs run/.test(retire)) problems.push('the retire step must pass the confirm word on')
  const code = retire.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')
  if (/wrangler/.test(code)) problems.push('r2-old-retire must not run wrangler')
  return problems
}

async function main() {
  const real = await loadVariant()
  const WF = read('.github', 'workflows', 'ops.yml')

  // ---------------------------------------------------------------- workflow
  await check('workflow: the default mode is verify-only, the guard runs first, the retire job keeps every guard', () => {
    assert.deepStrictEqual(workflowProblems(WF), [])
  })

  await check('workflow mutants: each broken promise is caught', () => {
    const mutants = [
      ['default back to copy', ['\n        default: verify-only\n', '\n        default: copy\n']],
      ['guard step removed', ['node ops/scripts/ops-r2-retire.mjs guard-copy-modes', 'node ops/scripts/ops-r2.mjs delete-worker']],
      ['guard reads no mode', ['          OPS_R2_MODE: ${{ inputs.mode }}\n        run: node ops/scripts/ops-r2-retire.mjs guard-copy-modes', '        run: node ops/scripts/ops-r2-retire.mjs guard-copy-modes']],
      ['retire not in production', ["    if: inputs.task == 'r2-old-retire' && github.ref == 'refs/heads/main'\n    runs-on: windows-latest\n    environment: production", "    if: inputs.task == 'r2-old-retire' && github.ref == 'refs/heads/main'\n    runs-on: windows-latest\n    environment: staging"]],
      ['retire job widened to another task', ["    if: inputs.task == 'r2-old-retire' && github.ref == 'refs/heads/main'\n", "    if: inputs.task == 'r2-old-retire' || inputs.task == 'r2-apac-copy'\n"]],
      ['retire job runs from any ref', ["    if: inputs.task == 'r2-old-retire' && github.ref == 'refs/heads/main'\n", "    if: inputs.task == 'r2-old-retire'\n"]],
      ['retire bucket names apac', ['OPS_R2_RETIRE_BUCKET: business-os-assets\n', 'OPS_R2_RETIRE_BUCKET: business-os-assets-apac\n']],
      ['retire bucket from an input', ['OPS_R2_RETIRE_BUCKET: business-os-assets\n', 'OPS_R2_RETIRE_BUCKET: ${{ inputs.query }}\n']],
      ['retire confirm not passed on', ['          CONFIRM: ${{ inputs.confirm }}\n        run: node ops/scripts/ops-r2-retire.mjs run', '        run: node ops/scripts/ops-r2-retire.mjs run']],
      ['retire confirm check weakened', ["'r2-old-retire', [System.StringComparison]::Ordinal", "'r2-old-retire', [System.StringComparison]::OrdinalIgnoreCase"]],
    ]
    for (const [label, [from, to]] of mutants) {
      assert.ok(WF.includes(from), `${label}: the mutant must change the workflow`)
      assert.notDeepStrictEqual(workflowProblems(WF.replace(from, () => to)), [], `${label}: the check did not go red`)
    }
  })

  // ---------------------------------------------------------- copy modes
  await check('checkCopyModeAllowed fails closed: only verify-only runs unless production reads exactly the old bucket', () => {
    for (const mode of ['copy', 'topup']) {
      for (const state of ['destination', 'mixed', 'unknown']) {
        assert.throws(() => real.checkCopyModeAllowed({ mode, productionState: { state } }), (e) => e.code === 'refused-after-switch', `${mode} ${state}`)
      }
      for (const productionState of [undefined, null, {}]) {
        assert.throws(() => real.checkCopyModeAllowed({ mode, productionState }), (e) => e.code === 'refused-after-switch', `${mode} ${String(productionState)}`)
      }
      assert.doesNotThrow(() => real.checkCopyModeAllowed({ mode, productionState: { state: 'source' } }), `${mode} before the switch is the driver's own call`)
    }
    for (const state of ['destination', 'source', 'mixed', 'unknown']) assert.doesNotThrow(() => real.checkCopyModeAllowed({ mode: 'verify-only', productionState: { state } }), state)
  })

  // The guard-copy-modes step CI runs, driven against the fake API. Returns the list of cases that behave wrongly.
  async function guardProblems(mod) {
    const problems = []
    const wrong = []
    const table = [
      ['source', { copy: 0, topup: 0, 'verify-only': 0 }],
      ['destination', { copy: 1, topup: 1, 'verify-only': 0 }],
      ['error', { copy: 1, topup: 1, 'verify-only': 0 }],
      ['throws', { copy: 1, topup: 1, 'verify-only': 0 }],
      ['renamed', { copy: 1, topup: 1, 'verify-only': 0 }],
      ['wrongtype', { copy: 1, topup: 1, 'verify-only': 0 }],
      ['shape', { copy: 1, topup: 1, 'verify-only': 0 }],
      ['split', { copy: 1, topup: 1, 'verify-only': 0 }],
      ['jurisdiction', { copy: 1, topup: 1, 'verify-only': 0 }],
      ['other', { copy: 1, topup: 1, 'verify-only': 0 }],
    ]
    const stdout = process.stdout.write
    process.stdout.write = () => true
    try {
      for (const [production, expected] of table) {
        for (const [mode, code] of Object.entries(expected)) {
          const fake = fakeApi({ production })
          let got
          try { got = await mod.guardCopyModes({ api: fake.api, accountId: ACCOUNT, mode }) } catch (err) { got = `threw ${err && err.message}` }
          if (got !== code) problems.push(`${production} ${mode}: exit ${got}, wanted ${code}`)
          if (!fake.calls.every((c) => c.startsWith('GET ') && c.includes('/workers/scripts/business-os/'))) wrong.push(`${production} ${mode}: a call outside the Worker reads`)
          if (mode === 'verify-only' && fake.calls.length) problems.push(`${production} verify-only made a call`)
        }
      }
    } finally {
      process.stdout.write = stdout
    }
    return [...problems, ...wrong]
  }

  await check('guard-copy-modes: copy and topup run only when production reads exactly the old bucket; verify-only makes no call', async () => {
    assert.deepStrictEqual(await guardProblems(real), [])
  })

  await check('guard-copy-modes mutants: a refusal that returns 0, a topup that skips the check, a fail-open check are all caught', async () => {
    const mutants = [
      ['the catch returns 0', [["{ code: err instanceof OpsError ? err : new OpsError('guard-unreadable') })\n    return 1", "{ code: err instanceof OpsError ? err : new OpsError('guard-unreadable') })\n    return 0"]]],
      ['topup skips the check', [["  if (mode === 'verify-only') return 0\n  try {", "  if (mode === 'verify-only' || mode === 'topup') return 0\n  try {"]]],
      ['copy skips the check', [["  if (mode === 'verify-only') return 0\n  try {", "  if (mode === 'verify-only' || mode === 'copy') return 0\n  try {"]]],
      ['verify-only is checked too', [["  if (mode === 'verify-only') return 0\n  try {", '  try {']]],
      ['refuses destination only', [["  if (productionState && productionState.state === 'source') return\n  throw new OpsError", "  if (!productionState || productionState.state !== 'destination') return\n  throw new OpsError"]]],
      ['an unreadable state is allowed', [["  } catch (err) {\n    say('problem: {code}', { code: err instanceof OpsError ? err : new OpsError('guard-unreadable') })", "  } catch (err) {\n    if (!(err instanceof OpsError)) return 0\n    say('problem: {code}', { code: err })"]]],
    ]
    for (const [label, replacements] of mutants) {
      const mutant = await loadVariant(replacements)
      assert.notDeepStrictEqual(await guardProblems(mutant), [], `${label}: the guard test did not go red`)
    }
  })

  // ------------------------------------------------------------ retire guards
  await check('retire: plan counts per top folder and returns no key', async () => {
    const fake = fakeApi({ objects: objs('uploads/a.webp', 'uploads/b.webp', 'backups/cloudflare/x.json', 'Alice Tan invoice.pdf') })
    const r = await real.runRetire({ api: fake.api, accountId: ACCOUNT, ...INPUT })
    assert.strictEqual(r.ok, true)
    assert.deepStrictEqual(r.counts.folders, { uploads: { objects: 2, bytes: 300 }, backups: { objects: 1, bytes: 300 }, other: { objects: 1, bytes: 400 } })
    assert.strictEqual(r.counts.objects, 4)
    assert.ok(!fake.calls.some((c) => WRITES.test(c)), 'plan wrote something')
    const text = JSON.stringify(r) + JSON.stringify(real.publicLines(r))
    assert.ok(!/Alice|invoice|a\.webp|x\.json/.test(text), 'a key name reached the result')
  })

  await check('retire: expire puts one lifecycle rule (1 day, every object) and reads it back', async () => {
    const fake = fakeApi({ objects: objs('uploads/a.webp') })
    const r = await real.runRetire({ api: fake.api, accountId: ACCOUNT, ...INPUT, mode: 'expire' })
    assert.deepStrictEqual([r.ok, r.counts.expiringRules], [true, 1])
    assert.deepStrictEqual(fake.calls.filter((c) => WRITES.test(c)), [`PUT /accounts/${ACCOUNT}/r2/buckets/${OLD}/lifecycle`])
    const body = real.lifecycleBody().rules.find((x) => x.deleteObjectsTransition)
    assert.deepStrictEqual([body.conditions.prefix, body.deleteObjectsTransition.condition], ['', { type: 'Age', maxAge: 86400 }])
    const lost = fakeApi({ lifecycleStored: false })
    const bad = await real.runRetire({ api: lost.api, accountId: ACCOUNT, ...INPUT, mode: 'expire' })
    assert.deepStrictEqual([bad.ok, bad.problems], [false, ['lifecycle-not-confirmed']], 'a rule that did not stick is not a pass')
  })

  await check('retire: delete-bucket deletes an empty bucket and confirms it is gone, and refuses a bucket with objects', async () => {
    const empty = fakeApi({ objects: [] })
    const ok = await real.runRetire({ api: empty.api, accountId: ACCOUNT, ...INPUT, mode: 'delete-bucket' })
    assert.deepStrictEqual([ok.ok, ok.counts.deleted], [true, 1])
    assert.deepStrictEqual(empty.calls.filter((c) => WRITES.test(c)), [`DELETE /accounts/${ACCOUNT}/r2/buckets/${OLD}`])
    const full = fakeApi({ objects: objs('uploads/a.webp') })
    const no = await real.runRetire({ api: full.api, accountId: ACCOUNT, ...INPUT, mode: 'delete-bucket' })
    assert.deepStrictEqual([no.ok, no.problems, no.counts.objects], [false, ['bucket-not-empty'], 1])
    assert.ok(!full.calls.some((c) => WRITES.test(c)), 'delete with objects left made a write')
  })

  await check('retire: each guard refuses before anything is changed', async () => {
    const cases = [
      ['a wrong bucket name', { bucket: 'business-os-assets-old' }, 'refused-bucket-name'],
      ['no bucket name', { bucket: undefined }, 'refused-bucket-name'],
      ['the apac name', { bucket: APAC }, 'refused-apac-bucket'],
      ['a name containing apac', { bucket: 'xAPACx' }, 'refused-apac-bucket'],
      ['a missing confirm', { confirm: '' }, 'refused-confirm'],
      ['a wrong confirm', { confirm: 'R2-OLD-RETIRE' }, 'refused-confirm'],
      ['a mode that is not a retire mode', { mode: 'copy' }, 'bad-mode'],
    ]
    for (const [label, change, code] of cases) {
      for (const mode of ['plan', 'expire', 'delete-bucket']) {
        const fake = fakeApi({ objects: [] })
        assert.strictEqual(await refusal(real, { ...INPUT, mode, ...change }, fake), code, `${label} (${mode})`)
        assert.deepStrictEqual(fake.calls, [], `${label} (${mode}): a call was made`)
      }
    }
    for (const production of ['source', 'other']) {
      for (const mode of ['plan', 'expire', 'delete-bucket']) {
        const fake = fakeApi({ production, objects: [] })
        assert.strictEqual(await refusal(real, { ...INPUT, mode }, fake), 'production-not-on-apac', `${production} ${mode}`)
        assert.ok(!fake.calls.some((c) => WRITES.test(c) || /objects/.test(c)), `${production} ${mode}: the bucket was touched`)
      }
    }
  })

  await check('retire mutants: removing any one guard turns this test red', async () => {
    const mutants = [
      ['bucket name check removed', "  if (name !== OLD_BUCKET) throw new OpsError('refused-bucket-name', 'Only the old bucket may be retired.')\n", '',
        async (m) => (await refusal(m, { ...INPUT, bucket: 'business-os-assets-old' }, fakeApi())) === 'refused-bucket-name'],
      ['apac check removed', "  if (name.toLowerCase().includes('apac')) throw new OpsError('refused-apac-bucket', 'The bucket name names the live apac bucket.')\n", '',
        async (m) => (await refusal(m, { ...INPUT, bucket: APAC }, fakeApi())) === 'refused-apac-bucket'],
      ['confirm check removed', "  if (confirm !== CONFIRM_WORD) throw new OpsError('refused-confirm', 'The confirm word is missing or wrong.')\n", '',
        async (m) => (await refusal(m, { ...INPUT, confirm: '' }, fakeApi())) === 'refused-confirm'],
      ['delete with objects left', "  if (l.objects !== 0) {\n    out.problems.push('bucket-not-empty')\n    return out\n  }\n", '',
        async (m) => { const f = fakeApi({ objects: objs('uploads/a') }); await refusal(m, { ...INPUT, mode: 'delete-bucket' }, f); return !f.calls.some((c) => WRITES.test(c)) }],
      ['production binding check removed', '  checkProduction(await productionAssetsState(api, accountId))\n', '',
        async (m) => { const f = fakeApi({ production: 'source' }); return (await refusal(m, { ...INPUT, mode: 'delete-bucket' }, f)) === 'production-not-on-apac' && !f.calls.some((c) => WRITES.test(c)) }],
    ]
    for (const [label, from, to, stillRefuses] of mutants) {
      assert.strictEqual(await stillRefuses(real), true, `${label}: the real code must pass its own probe`)
      const mutant = await loadVariant([[from, to]])
      assert.strictEqual(await stillRefuses(mutant), false, `${label}: the probe did not catch the mutant`)
    }
  })

  // Every bucket path comes from the constant. checkInputs is loosened in the probe on purpose, so a path built from the
  // passed-in name would show up in the calls; only the constant may.
  const LOOSE = [
    ["  if (name.toLowerCase().includes('apac')) throw new OpsError('refused-apac-bucket', 'The bucket name names the live apac bucket.')\n", ''],
    ["  if (name !== OLD_BUCKET) throw new OpsError('refused-bucket-name', 'Only the old bucket may be retired.')\n", ''],
  ]
  async function pathProblems(mod) {
    const problems = []
    for (const given of ['zzz-other-bucket', APAC]) {
      for (const mode of ['plan', 'expire', 'delete-bucket']) {
        const fake = fakeApi({ objects: [] })
        await refusal(mod, { ...INPUT, mode, bucket: given }, fake)
        const bucketCalls = fake.calls.filter((c) => c.includes('/r2/buckets/'))
        if (!bucketCalls.length) problems.push(`${given} ${mode}: no bucket call at all`)
        for (const c of bucketCalls) if (!c.includes(`/r2/buckets/${OLD}`) || c.includes(given)) problems.push(`${given} ${mode}: ${c}`)
      }
    }
    return problems
  }

  await check('retire: every bucket path is built from the old-bucket constant, never from a passed-in name', async () => {
    const loose = await loadVariant(LOOSE)
    assert.deepStrictEqual(await pathProblems(loose), [])
    const src = read('ops', 'scripts', 'ops-r2-retire.mjs')
    const paths = src.match(/\/r2\/buckets\/\$\{[^}]*\}(?!\/objects)/g) || []
    assert.ok(paths.length >= 1)
    for (const p of paths) assert.strictEqual(p, '/r2/buckets/${OLD_BUCKET}', p)
    assert.strictEqual((src.match(/listCounts\(api, accountId, OLD_BUCKET\)/g) || []).length, 2, 'both listings name the constant')
  })

  await check('path mutants: a path built from the input name is caught', async () => {
    const mutants = [
      ['lifecycle PUT on the input name', [["api('PUT', `${base}/lifecycle`", "api('PUT', `/accounts/${accountId}/r2/buckets/${bucket}/lifecycle`"]]],
      ['base built from the input name', [['const base = `/accounts/${accountId}/r2/buckets/${OLD_BUCKET}`', 'const base = `/accounts/${accountId}/r2/buckets/${bucket}`']]],
      ['plan listing on the input name', [['const l = await listCounts(api, accountId, OLD_BUCKET)\n    out.counts = { objects: l.objects, bytes: l.bytes, pages', 'const l = await listCounts(api, accountId, bucket)\n    out.counts = { objects: l.objects, bytes: l.bytes, pages']]],
      ['delete listing on the input name', [['  const l = await listCounts(api, accountId, OLD_BUCKET)\n  out.counts = { objects: l.objects, bytes: l.bytes }\n', '  const l = await listCounts(api, accountId, bucket)\n  out.counts = { objects: l.objects, bytes: l.bytes }\n']]],
    ]
    for (const [label, replacements] of mutants) {
      const mutant = await loadVariant([...LOOSE, ...replacements])
      assert.notDeepStrictEqual(await pathProblems(mutant), [], `${label}: the path test did not go red`)
    }
  })

  await check('retire: a name that differs only by case or space is refused (behaviour)', async () => {
    const probe = async (mod) => {
      const out = []
      for (const bucket of ['Business-OS-Assets', 'BUSINESS-OS-ASSETS', ' business-os-assets', 'business-os-assets ', 'business-os-assets\n']) {
        const fake = fakeApi()
        const code = await refusal(mod, { ...INPUT, bucket }, fake)
        if (code !== 'refused-bucket-name' || fake.calls.length) out.push(JSON.stringify(bucket))
      }
      return out
    }
    assert.deepStrictEqual(await probe(real), [])
    const folded = await loadVariant([['if (name !== OLD_BUCKET)', 'if (name.toLowerCase() !== OLD_BUCKET)']])
    assert.notDeepStrictEqual(await probe(folded), [], 'a case-insensitive name check went unnoticed')
    const trimmed = await loadVariant([['if (name !== OLD_BUCKET)', 'if (name.trim() !== OLD_BUCKET)']])
    assert.notDeepStrictEqual(await probe(trimmed), [], 'a trimmed name check went unnoticed')
  })

  await check('retire: the task refuses to run outside refs/heads/main, before any other work', async () => {
    const { spawnSync } = require('child_process')
    const script = path.join(ROOT, 'ops', 'scripts', 'ops-r2-retire.mjs')
    // Were the branch check removed, the task would go on to call Cloudflare: the child cannot reach another machine.
    const guard = path.join(__dirname, 'harness', 'no_real_tools_guard.cjs')
    for(const ref of [undefined, '', 'refs/heads/lane/ops-r2-retire', 'refs/tags/main', 'refs/heads/main2']) {
      const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, CLOUDFLARE_API_TOKEN: 'not-a-token', CLOUDFLARE_ACCOUNT_ID: ACCOUNT, OPS_OUT_DIR: SCRATCH, OPS_R2_RETIRE_MODE: 'plan', OPS_R2_RETIRE_BUCKET: OLD, CONFIRM: 'r2-old-retire' }
      if (ref !== undefined) env.GITHUB_REF = ref
      const r = spawnSync(process.execPath, ['--require', guard, script, 'run'], { env, encoding: 'utf8', timeout: 20000 })
      assert.notStrictEqual(r.status, 0, `ref ${JSON.stringify(ref)} ran`)
      assert.ok(/ref-not-main/.test(`${r.stdout}${r.stderr}`), `ref ${JSON.stringify(ref)}: ${r.stdout}${r.stderr}`)
    }
    const src = read('ops', 'scripts', 'ops-r2-retire.mjs')
    const check1 = "if (process.env.GITHUB_REF !== 'refs/heads/main') throw new OpsError('ref-not-main'"
    assert.ok(src.includes(check1), 'the ref check is in main()')
    assert.ok(src.indexOf(check1) < src.indexOf("requireEnv('OPS_OUT_DIR')") && src.indexOf(check1) < src.lastIndexOf('runRetire({ api'), 'the ref check comes before the outputs and the call')
  })

  await check('retire: the bucket name is one constant and the live bucket is never a path in a write', async () => {
    assert.strictEqual(real.OLD_BUCKET, OLD)
    assert.strictEqual(real.CONFIRM_WORD, 'r2-old-retire')
    const src = read('ops', 'scripts', 'ops-r2-retire.mjs')
    assert.strictEqual((src.match(/'business-os-assets'/g) || []).length, 1, 'the bucket name is written once')
    assert.ok(!/business-os-assets-apac/.test(src.replace(/\/\/.*$/gm, '')), 'the code never writes the apac name (it takes it from ops-r2-lib)')
    assert.ok(!/wrangler|runWrangler/i.test(src.replace(/\/\/.*$/gm, '')), 'REST only')
    for (const mode of ['plan', 'expire', 'delete-bucket']) {
      const fake = fakeApi({ objects: [] })
      await real.runRetire({ api: fake.api, accountId: ACCOUNT, ...INPUT, mode })
      assert.ok(!fake.calls.some((c) => c.includes(`/buckets/${APAC}`)), `${mode} touched the apac bucket`)
    }
  })

  await check('retire: the public lines carry counts only', async () => {
    const fake = fakeApi({ objects: objs('uploads/a.webp', 'imports/x/incoming/Person Name.xlsx') })
    const r = await real.runRetire({ api: fake.api, accountId: ACCOUNT, ...INPUT })
    const common = await import(pathToFileURL(path.join(ROOT, 'ops', 'scripts', 'ops-common.mjs')).href)
    const lines = real.publicLines(r).map(([t, v]) => common.formatPublic(t, v))
    assert.ok(lines.includes('r2-old-retire plan: counts only') && lines.includes('objects: 2') && lines.includes('folder uploads: 1 objects, 100 bytes'), lines.join(' | '))
    assert.ok(!/Person|\.xlsx|\.webp/.test(lines.join('\n')))
  })

  console.log(`test-ops-r2-retire-pure: ${passed} checks passed`)
  fs.rmSync(SCRATCH, { recursive: true, force: true })
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
