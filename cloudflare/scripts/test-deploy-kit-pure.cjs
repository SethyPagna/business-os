#!/usr/bin/env node
// Offline checks for the owner-run release kit (run\release.bat ->
// ops/scripts/deploy-kit/) and the GitHub deploy workflows. Nothing here
// touches the network or Cloudflare:
//   1. every npm script / file / wrangler sub-command the kit calls exists;
//   2. no step runs --remote, deploy, rollback or restore without a
//      confirmation gate (catalogue, runtime guard, and a real -DryRun walk);
//   3. the kit never reads or copies the credential files itself;
//   4. the challenge detector classifies the challenge and normal fixtures;
//   5. the workflows are manual-only, gated, and never echo a secret;
//   6. the pure helpers (counts comparison, certificates, release folder);
//   7. the live step confirms the published version through the Cloudflare API
//      when the site challenges the runner (network and Cloudflare stubbed).
'use strict'

const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
// Before child_process is taken apart below, and before the kit is loaded.
const guard = require('./harness/no_real_tools_guard.cjs')
const { spawnSync } = require('child_process')

const ROOT = path.resolve(__dirname, '..', '..')
const KIT = path.join(ROOT, 'ops', 'scripts', 'deploy-kit')
const lib = require(path.join(KIT, 'lib.cjs'))

let passed = 0
function check(name, fn) {
  try {
    fn()
    passed += 1
  } catch (err) {
    console.error(`FAIL ${name}\n  ${err.message}`)
    process.exitCode = 1
  }
}
// Normalise CRLF: Windows checkouts (core.autocrlf=true) must read the same text as CI.
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8').replace(/\r\n/g, '\n')
const pkg = (name) => JSON.parse(read(name, 'package.json')).scripts

const guardFiles = lib.GUARD_MIGRATIONS.map(file => ({ name: file.name, bytes: fs.readFileSync(path.join(ROOT, 'cloudflare', 'migrations', file.name)) }))
const guardExpected = lib.validateGuardFiles(guardFiles)
function guardState(names = lib.GUARD_MIGRATIONS.map(file => file.name)) {
  const first = names.includes(lib.GUARD_MIGRATIONS[0].name)
  return { applied: names, epoch: first ? 'legacy-separate-pool-v1' : null, boundary: first ? '42' : null, permits: 0,
    triggers: guardExpected.filter(file => names.includes(file.name)).flatMap(file => file.triggers) }
}

check('guard files reject wrong order, extra files and changed raw bytes', () => {
  assert.equal(guardExpected.length, 2)
  assert.equal(guardExpected[0].triggers.length, 18)
  assert.equal(guardExpected[1].triggers.length, 5)
  assert.throws(() => lib.validateGuardFiles([...guardFiles].reverse()), /order\/name\/hash/)
  assert.throws(() => lib.validateGuardFiles([...guardFiles, guardFiles[0]]), /exactly two/)
  assert.throws(() => lib.validateGuardFiles([{ ...guardFiles[0], bytes: Buffer.concat([guardFiles[0].bytes, Buffer.from('\n')]) }, guardFiles[1]]), /hash/)
})

check('guard preflight allows clean and0243-only resume but refuses formula exposure and corrupt guards', () => {
  for (const names of [[], [guardFiles[0].name], guardFiles.map(file => file.name)]) lib.validateGuardState(guardState(names), guardExpected)
  for (const names of [[guardFiles[1].name], ['0255_product_cost_review.sql'], [guardFiles[0].name, '0256_validated_cost.sql'], ['0257_confirmation.sql']]) assert.throws(() => lib.validateGuardState(guardState(names), guardExpected), /precede/)
  assert.throws(() => lib.validateGuardState(guardState([guardFiles[0].name]), guardExpected, true), /Both guard/)
  for (const changed of [{ permits: 1 }, { epoch: 'wrong' }, { boundary: null }, { triggers: [] }]) assert.throws(() => lib.validateGuardState({ ...guardState(), ...changed }, guardExpected, true))
  const changed = guardState(); changed.triggers = changed.triggers.map((row, i) => i ? row : { ...row, sql: 'CREATE TRIGGER wrong' })
  assert.throws(() => lib.validateGuardState(changed, guardExpected), /trigger/)
})

check('stage configuration changes only main migration directory and rejects DB/account/ledger mismatch', () => {
  const original = read('cloudflare', 'wrangler.toml')
  const stage = lib.guardStageConfig(original, '.guard-stage-fixture')
  assert.equal(stage.replace('migrations_dir = ".guard-stage-fixture"', 'migrations_dir = "migrations"'), original)
  assert.ok(stage.includes('migrations_dir = "migrations-import"'))
  for (const changed of [original.replace('49795be9-eabe-43f1-8e16-b86faed60cb1', 'wrong'), original.replace('743e5b727d139e85ed11679097f6f99e', 'wrong'), original.replace('migrations_dir = "migrations"', 'migrations_dir = "migrations"\nmigrations_table = "other"')]) assert.throws(() => lib.guardStageConfig(changed, '.guard-stage-fixture'), /mismatch/)
  assert.throws(() => lib.guardStageConfig(original, '../escape'), /directory/)
  assert.equal(lib.commandCatalog.guardStageApply('/safe/config.toml').gate, 'typeYES')
  assert.throws(() => lib.assertApproved(lib.commandCatalog.guardStageApply('/safe/config.toml'), { ok: true, gate: 'confirm' }), /confirmation/)
})

// ------------------------------------------------------------- 1. exists

check('every npm script the kit declares exists', () => {
  for (const [name, scripts] of Object.entries(lib.NPM_SCRIPTS_USED)) {
    const have = pkg(name)
    for (const s of scripts) assert.ok(have[s], `${name}/package.json has no "${s}" script`)
  }
})

check('every npm script the kit source calls is declared and exists', () => {
  const src = read('ops', 'scripts', 'deploy-kit', 'release.cjs')
  const called = [...src.matchAll(/npmLocal\('([^']+)'/g)].map((m) => m[1])
  assert.ok(called.length >= 3, 'expected npmLocal calls')
  for (const s of called) {
    assert.ok(pkg('frontend')[s] || pkg('cloudflare')[s], `npm script ${s} exists in neither package`)
  }
  for (const spec of lib.sampleCatalog()) {
    if (spec.kind === 'npm') assert.ok(pkg(spec.pkg)[spec.script], `${spec.pkg} has no ${spec.script}`)
  }
})

check('the npm scripts run\\*.bat call through PowerShell exist', () => {
  for (const [file, dir] of [['full-automation.ps1', ''], ['verify-local.ps1', '']]) {
    const src = read('ops', 'scripts', 'powershell', file)
    for (const m of src.matchAll(/npm run ([\w:.-]+)/g)) {
      assert.ok(pkg('frontend')[m[1]] || pkg('cloudflare')[m[1]], `${file}${dir}: npm run ${m[1]} does not exist`)
    }
  }
  for (const bat of ['full-automation.bat', 'verify-local.bat', 'release.bat']) {
    const src = read('run', bat)
    for (const m of src.matchAll(/%ROOT%\\([^"\s]+)/g)) {
      assert.ok(fs.existsSync(path.join(ROOT, m[1])), `${bat} points at missing ${m[1]}`)
    }
  }
})

check('the files the kit relies on exist', () => {
  for (const p of [
    'cloudflare/scripts/with-wrangler-auth.cjs', 'cloudflare/scripts/deploy.cjs',
    'cloudflare/wrangler.toml', 'cloudflare/wrangler.free.toml', 'run/verify-local.bat', 'run/full-automation.bat',
  ]) assert.ok(fs.existsSync(path.join(ROOT, p)), `${p} missing`)
  const toml = read('cloudflare', 'wrangler.toml')
  for (const db of lib.DATABASES) {
    assert.ok(toml.includes(`database_name = "${db.name}"`), `wrangler.toml has no ${db.name}`)
    assert.ok(toml.includes(`migrations_dir = "${db.migrationsDir}"`), `wrangler.toml has no ${db.migrationsDir}`)
    assert.ok(pkg('cloudflare')[db.applyScript].includes(`apply ${db.name} --remote`), `${db.applyScript} does not apply ${db.name}`)
  }
})

check('the key tables exist in the migrations', () => {
  const init = read('cloudflare', 'migrations', '0001_init.sql')
  for (const t of lib.KEY_TABLES) assert.ok(new RegExp(`CREATE TABLE (IF NOT EXISTS )?${t}\\b`).test(init), `no table ${t}`)
})

check('the guard stops a process that would start the installed wrangler, npm, npx, gh or turso', () => {
  // A folder that does not exist: were the guard broken, nothing would be there to run.
  const nowhere = path.join(ROOT, 'no-such-folder', 'node_modules', 'wrangler', 'bin', 'wrangler.js')
  for (const words of [[process.execPath, [nowhere, '--help']], ['no-such-folder/npx', ['x']], ['no-such-folder/gh.exe', []]]) assert.throws(() => spawnSync(...words), /may not start this here/)
  assert.throws(() => require('child_process').execSync('no-such-folder && npm run x'), /may not start this here/)
  assert.strictEqual(guard.blocked.splice(0).length, 4)
})

check('the guard also stops npm-cli.js, a command string given to a shell, and fork', () => {
  const childProcess = require('child_process')
  const cli = (name) => path.join(ROOT, 'no-such-folder', 'node_modules', 'npm', 'bin', name)
  // Were the guard broken: a missing script, or an `echo` of the words. Nothing real starts.
  const starts = [
    () => spawnSync(process.execPath, [cli('npm-cli.js'), 'run', 'build']),
    () => spawnSync(process.execPath, [cli('npx-cli.js')]),
    () => spawnSync('echo npm run build', { shell: true }),
    () => childProcess.execFileSync('echo npx wrangler', { shell: true }),
    () => spawnSync('cmd.exe', ['/c', 'echo npx wrangler']),
    () => childProcess.fork(cli('npm-cli.js'), { silent: true }),
  ]
  for (const start of starts) assert.throws(start, /may not start this here/, String(start))
  assert.strictEqual(guard.blocked.splice(0).length, starts.length)
})

// The names are read from the installed package's own command registry; nothing is started.
check('every wrangler sub-command the kit calls exists in the installed package', () => {
  const cli = path.join(ROOT, 'cloudflare', 'node_modules', 'wrangler', 'wrangler-dist', 'cli.js')
  if (!fs.existsSync(cli)) { console.log('  (wrangler not installed here; sub-command check skipped)'); return }
  const registered = new Set([...fs.readFileSync(cli, 'utf8').matchAll(/command: "wrangler ([a-z0-9 -]+)"/g)].map((m) => m[1]))
  assert.ok(registered.size > 50, `the command registry was not found (${registered.size} names)`)
  assert.ok(!registered.has('d1 no-such-command'))
  for (const sub of lib.WRANGLER_SUBCOMMANDS_USED) assert.ok(registered.has(sub.join(' ')), `wrangler ${sub.join(' ')} unknown`)
})

// -------------------------------------------------------------- 2. gates

check('every production command in the catalogue has a confirmation gate', () => {
  const specs = lib.sampleCatalog()
  const prod = specs.filter(lib.isProductionSpec)
  assert.ok(prod.length >= 12, `expected the production commands to be recognised, got ${prod.length}`)
  for (const s of prod) assert.ok(lib.GATE_RANK[s.gate] >= 1, `${s.id} has gate ${s.gate}`)
  for (const s of specs.filter((x) => x.args.includes('--remote') || /deploy|rollback|restore|apply|remote/.test(x.id))) {
    assert.ok(lib.isProductionSpec(s), `${s.id} is not recognised as production`)
  }
  const byId = Object.fromEntries(specs.map((s) => [s.id, s]))
  assert.strictEqual(byId['deploy:paid'].gate, 'typeYES')
  assert.strictEqual(byId['migrations-apply:business-os'].gate, 'typeYES')
  assert.strictEqual(byId['migrations-apply:business-os-import'].gate, 'typeYES')
  assert.strictEqual(byId['rollback-worker'].gate, 'double')
  assert.strictEqual(byId['restore:business-os'].gate, 'double')
  assert.ok(!lib.isProductionSpec(byId.whoami), 'whoami reads nothing from production')
})

check('the runtime guard refuses unconfirmed or under-confirmed production commands', () => {
  const deploy = lib.commandCatalog.deploy('paid')
  assert.throws(() => lib.assertApproved(deploy, null), /not confirmed/)
  assert.throws(() => lib.assertApproved(deploy, { ok: false, gate: 'typeYES' }), /not confirmed/)
  assert.throws(() => lib.assertApproved(deploy, { ok: true, gate: 'confirm' }), /needs a "typeYES"/)
  assert.ok(lib.assertApproved(deploy, { ok: true, gate: 'typeYES' }))
  const restore = lib.commandCatalog.restoreDatabase('business-os', 'b')
  assert.throws(() => lib.assertApproved(restore, { ok: true, gate: 'typeYES' }), /needs a "double"/)
  assert.throws(() => lib.assertApproved({ id: 'x', kind: 'wrangler', args: ['deploy'], gate: 'none' }, { ok: true, gate: 'double' }), /no confirmation gate/)
  assert.ok(lib.assertApproved(lib.commandCatalog.whoami(), null))
})

check('only exec.cjs starts processes, and production commands only come from the catalogue', () => {
  const release = read('ops', 'scripts', 'deploy-kit', 'release.cjs')
  const exec = read('ops', 'scripts', 'deploy-kit', 'exec.cjs')
  assert.ok(!/child_process/.test(release), 'release.cjs must not start processes itself')
  assert.ok(!/['"`]--remote['"`]/.test(release + exec), '--remote may only appear in lib.cjs commandCatalog')
  assert.ok(!/['"`](deploy|deploy:free|rollback|restore|migrate:remote|migrate:import:remote|secrets:sync)['"`]/.test(release + exec), 'production words may only appear in lib.cjs')
  assert.ok(/lib\.assertApproved\(spec, approval\)/.test(exec), 'runSpec must call assertApproved')
  assert.ok(/isProductionSpec\(spec\)\) throw/.test(exec), 'runLocal must refuse production-shaped commands')
  // Every runSpec call in release.cjs passes an approval from confirm(), except whoami.
  for (const m of release.matchAll(/ex\.runSpec\(([^,]+),\s*ctx,\s*([^,)]+)/g)) {
    if (/whoami/.test(m[1])) continue
    assert.ok(/approval|write/.test(m[2]), `runSpec(${m[1]}) without an approval`)
  }
})

check('a -DryRun walk asks for confirmation before every production command', () => {
  const records = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-kit-test-'))
  try {
    const r = spawnSync(process.execPath, [path.join(KIT, 'release.cjs'), 'menu', '-DryRun', '-Records', records], {
      encoding: 'utf8', timeout: 120000, input: '', env: { ...process.env, BUSINESS_OS_HOME: records },
    })
    assert.strictEqual(r.status, 0, `dry run failed: ${r.stderr}${r.stdout.slice(-2000)}`)
    const lines = r.stdout.split(/\r?\n/)
    let asked = ''
    let prodSeen = 0
    for (const line of lines) {
      if (/would ask for a "(confirm|typeYES|double)"/.test(line)) { asked = /"(\w+)"/.exec(line)[1]; continue }
      if (/^\[dry-run\] \(in /.test(line)) {
        const isProd = /--remote|npm run (deploy|migrate:)|wrangler (rollback|d1 time-travel|deployments)|full-automation\.bat/.test(line)
        if (isProd) {
          prodSeen += 1
          assert.ok(asked, `production command without a question before it: ${line}`)
          if (/npm run (deploy|migrate:)|full-automation/.test(line)) assert.ok(lib.GATE_RANK[asked] >= 2, `write without typed YES: ${line}`)
          if (/rollback|time-travel restore/.test(line)) assert.strictEqual(asked, 'double', `undo without double confirmation: ${line}`)
        }
      }
      if (/^={10,}/.test(line)) asked = ''
    }
    assert.ok(prodSeen >= 12, `expected the walk to reach the production commands, saw ${prodSeen}`)
    assert.ok(/Full log: /.test(r.stdout), 'the run must end by printing the log location')
  } finally {
    fs.rmSync(records, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------- 3. credentials

check('the kit never reads or copies the credential files', () => {
  const files = [
    ...fs.readdirSync(KIT).filter((f) => /\.(c?js|mjs|ps1)$/.test(f)).map((f) => path.join(KIT, f)),
    path.join(ROOT, 'run', 'release.bat'),
    path.join(ROOT, '.github', 'workflows', 'deploy.yml'),
    path.join(ROOT, '.github', 'workflows', 'deploy-rollback.yml'),
  ]
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8')
    assert.ok(!/copyFile|cpSync|\bcopy\b.*\.(wrangler-auth|dev\.vars)|Copy-Item/i.test(src), `${path.basename(file)} copies files`)
    src.split(/\r?\n/).forEach((line, i) => {
      if (/wrangler-auth\.local|\.dev\.vars/.test(line) && !/^\s*(\/\/|#|REM)/i.test(line)) {
        assert.ok(!/readFile|createReadStream|Get-Content|\btype\b|open\(/.test(line), `${path.basename(file)}:${i + 1} reads a credential file`)
        assert.ok(/existsSync/.test(line), `${path.basename(file)}:${i + 1} may only check that the file exists`)
      }
    })
  }
})

check('with-wrangler-auth.cjs passes an environment token through when no saved file exists', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wrangler-auth-test-'))
  try {
    fs.mkdirSync(path.join(tmp, 'scripts'))
    fs.copyFileSync(path.join(ROOT, 'cloudflare', 'scripts', 'with-wrangler-auth.cjs'), path.join(tmp, 'scripts', 'with-wrangler-auth.cjs'))
    const r = spawnSync(process.execPath, [
      path.join(tmp, 'scripts', 'with-wrangler-auth.cjs'), process.execPath, '-e',
      'process.exit(process.env.CLOUDFLARE_API_TOKEN === "fixture-not-a-token" ? 0 : 3)',
    ], { encoding: 'utf8', cwd: tmp, env: { ...process.env, CLOUDFLARE_API_TOKEN: 'fixture-not-a-token' } })
    assert.strictEqual(r.status, 0, `token not passed through (${r.status}) ${r.stderr}`)
    assert.ok(/using CLOUDFLARE_API_TOKEN from the environment/.test(r.stderr), 'expected the CI message')
    assert.ok(!/fixture-not-a-token/.test(r.stdout + r.stderr), 'the token value must never be printed')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

// ----------------------------------------------------------- 4. challenge

check('challenge fixtures are classified as challenge', () => {
  const fixtures = JSON.parse(fs.readFileSync(path.join(KIT, 'fixtures', 'challenge-responses.json'), 'utf8'))
  assert.ok(fixtures.length >= 2)
  for (const f of fixtures) assert.strictEqual(lib.classifyResponse(f), 'challenge', f.name)
})

check('normal fixtures are not classified as challenge', () => {
  const fixtures = JSON.parse(fs.readFileSync(path.join(KIT, 'fixtures', 'normal-responses.json'), 'utf8'))
  assert.ok(fixtures.length >= 2)
  for (const f of fixtures) assert.strictEqual(lib.classifyResponse(f), f.expect, f.name)
  assert.strictEqual(lib.classifyResponse(null), 'error')
})

// ----------------------------------------------------------- 5. workflows

for (const [file, word] of [['deploy.yml', 'DEPLOY'], ['deploy-rollback.yml', 'ROLLBACK']]) {
  check(`${file}: manual only, production environment, confirm gate, secrets never echoed`, () => {
    const y = read('.github', 'workflows', file)
    const on = /^on:\n([\s\S]*?)^\S/m.exec(y)
    assert.ok(on, 'no on: block')
    const triggers = [...on[1].matchAll(/^ {2}([a-z_]+):/gm)].map((m) => m[1])
    assert.deepStrictEqual(triggers, ['workflow_dispatch'], `triggers: ${triggers}`)
    assert.ok(!/pull_request_target|pull_request|^\s*push:|schedule:|workflow_run|repository_dispatch/m.test(y), 'extra trigger')
    assert.ok(/^\s+environment: production$/m.test(y), 'environment: production')
    assert.ok(/^permissions:\n {2}contents: read\n/m.test(y), 'permissions: contents: read')
    assert.ok(/^concurrency:\n {2}group: production-deploy\n/m.test(y), 'concurrency group')
    assert.ok(/ confirm:\n[\s\S]*?type: string/.test(y), 'confirm input')
    // Ordinal, byte for byte: PowerShell's -cne compares by culture and admits look-alikes
    // (test-ops-workflow-pure.cjs runs these checks under PowerShell with such words).
    const gate = `if (-not [string]::Equals($env:CONFIRM, '${word}', [System.StringComparison]::Ordinal)) {`
    assert.ok(y.includes(gate) && /\[System\.StringComparison\]::Ordinal\)\) \{[\s\S]*?exit 1/.test(y), `the job must stop unless confirm is exactly ${word}`)
    const confirmLines = y.split('\n').filter((l) => /\$env:CONFIRM/.test(l)).join('\n')
    assert.ok(!/\s-[ci]?(ne|eq|like|notlike|match|notmatch)\b/i.test(confirmLines), `no culture-aware comparison operator on the confirm word: ${confirmLines}`)
    for (const [i, line] of y.split('\n').entries()) {
      if (/secrets\./.test(line)) {
        assert.ok(/^\s+[A-Z_]+: \$\{\{ secrets\.(CLOUDFLARE_API_TOKEN|CLOUDFLARE_ACCOUNT_ID|TURSO_DB_URL|TURSO_CHECK_TOKEN|TURSO_MIGRATE_TOKEN) \}\}$/.test(line), `line ${i + 1}: secrets only via env: (${line.trim()})`)
      }
      assert.ok(!/(echo|Write-(Output|Host)|\bprint)\b.*(CLOUDFLARE_API_TOKEN|CLOUDFLARE_ACCOUNT_ID|TURSO_\w+|secrets\.)/i.test(line), `line ${i + 1} echoes a secret`)
    }
    // Inputs reach shell commands only through env: (no ${{ inputs.x }} inside run: bodies).
    for (const block of y.split(/\n\s+- name: /).slice(1)) {
      const run = /\n\s+run: \|?([\s\S]*)$/.exec(block)
      if (run) assert.ok(!/\$\{\{\s*inputs\./.test(run[1]), `inputs interpolated into a run: script in step "${block.split('\n')[0]}"`)
    }
    assert.ok(!/secrets:sync|secret put/.test(y), 'CI must never sync secrets')
    assert.ok(!/persist-credentials: true/.test(y), 'checkout must not persist credentials')
    for (const m of y.matchAll(/uses: ([^\s]+)/g)) assert.ok(/@v\d+$/.test(m[1]), `${m[1]} must be pinned to a major version`)
  })
}

check('deploy.yml gives no Cloudflare secret to the test step', () => {
  const y = read('.github', 'workflows', 'deploy.yml')
  const gates = /- name: Safety tests[\s\S]*?(?=\n\s+- name: )/.exec(y)
  assert.ok(gates, 'gates step')
  assert.ok(!/secrets\./.test(gates[0]), 'the test step must not see secrets')
  assert.ok(/-NoApply/.test(y) && /RUN_MIGRATIONS/.test(y), 'run_migrations input wired')
})

// ------------------------------------------------------------ 6. helpers

check('parseArgs accepts PowerShell and GNU spellings', () => {
  const a = lib.parseArgs(['deploy', '-DryRun', '-Plan', 'free', '--ref=abc'])
  assert.strictEqual(a.command, 'deploy'); assert.strictEqual(a.dryRun, true); assert.strictEqual(a.plan, 'free'); assert.strictEqual(a.ref, 'abc')
  assert.throws(() => lib.parseArgs(['-Plan', 'gold']), /paid or free/)
  assert.throws(() => lib.parseArgs(['-Force']), /Unknown option/)
})

check('counts comparison: equal ok, migration and live traffic warn, loss fails', () => {
  const pre = Object.fromEntries(lib.KEY_TABLES.map((t) => [t, 10]))
  assert.ok(lib.compareCounts(pre, { ...pre }).ok)
  const grew = lib.compareCounts(pre, { ...pre, sales: 12 })
  assert.ok(grew.ok); assert.strictEqual(grew.warnings[0].verdict, 'grew-live-traffic')
  const mig = lib.compareCounts(pre, { ...pre, products: 7 }, new Set(['products']))
  assert.ok(mig.ok); assert.strictEqual(mig.warnings[0].verdict, 'changed-by-migration')
  const lost = lib.compareCounts(pre, { ...pre, sales: 9 })
  assert.ok(!lost.ok); assert.strictEqual(lost.failed[0].table, 'sales')
  const productsGrew = lib.compareCounts(pre, { ...pre, products: 11 })
  assert.ok(!productsGrew.ok, 'products is not written by the till, so an unexplained change fails')
})

check('row counts: one D1-safe query (no compound SELECT) and a strict one-row parser', () => {
  // D1 refused the old one-UNION-ALL-term-per-table query with this exact
  // error, so the release stopped at the snapshot on its first CI run.
  const sql = lib.countsSql()
  assert.ok(!/\b(UNION|INTERSECT|EXCEPT)\b/i.test(sql), 'D1 caps compound SELECT terms; the counts query must use none')
  for (const t of lib.KEY_TABLES) assert.ok(sql.includes(`(SELECT COUNT(*) FROM ${t}) AS ${t}`), `${t} must be counted`)
  const row = Object.fromEntries(lib.KEY_TABLES.map((t, i) => [t, 100 + i]))
  const ok = lib.parseCounts(lib.parseWranglerJson(`[with-wrangler-auth] note\n${JSON.stringify([{ results: [row], success: true, meta: {} }], null, 2)}\n`))
  assert.deepStrictEqual(ok, row)
  const refused = lib.parseWranglerJson('\n{\n  "error": {\n    "text": "too many terms in compound SELECT: SQLITE_ERROR"\n  }\n}\n')
  assert.strictEqual(lib.parseCounts(refused), null)
  const { returns: _dropped, ...partial } = row
  assert.strictEqual(lib.parseCounts([{ results: [partial] }]), null, 'a missing table is unreadable, not zero')
  assert.strictEqual(lib.parseCounts([{ results: [row, row] }]), null, 'more than the one summary row is unexpected')
})

check('the saved rollback target is the live Worker VERSION, not the deployment id listed first', () => {
  // Field order of `wrangler deployments status --json`: the deployment's own
  // id precedes versions[]. The first UUID in the text is therefore the wrong one.
  const dep = { id: 'aaaaaaaa-0000-4000-8000-000000000001', source: 'wrangler', strategy: 'percentage', annotations: {},
    versions: [{ version_id: 'bbbbbbbb-0000-4000-8000-000000000002', percentage: 100 }], created_on: '2026-09-24T21:48:00Z' }
  assert.strictEqual(lib.liveVersionId(lib.parseWranglerJson(`[with-wrangler-auth] note\n${JSON.stringify(dep, null, 2)}`)), 'bbbbbbbb-0000-4000-8000-000000000002')
  const split = { ...dep, versions: [{ version_id: 'cccccccc-0000-4000-8000-000000000003', percentage: 10 }, { version_id: 'dddddddd-0000-4000-8000-000000000004', percentage: 90 }] }
  assert.strictEqual(lib.liveVersionId(split), 'dddddddd-0000-4000-8000-000000000004', 'with split traffic, the version carrying most of it')
  assert.strictEqual(lib.liveVersionId(null), '')
  assert.strictEqual(lib.liveVersionId({ id: dep.id }), '', 'no versions[] -> unknown, never the deployment id')
  const src = read('ops', 'scripts', 'deploy-kit', 'release.cjs')
  assert.ok(/previousVersionId = lib\.liveVersionId\(dep\.json\)/.test(src), 'stepSnapshot must save the version id')
})

check('row counts stay out of the public CI log and summary; local runs still show them', () => {
  const pre = Object.fromEntries(lib.KEY_TABLES.map((t, i) => [t, 48210 + i]))
  const cmp = lib.compareCounts(pre, { ...pre, sales: pre.sales + 6, products: pre.products - 2 })
  const ci = [lib.countsLines(cmp.rows, { ci: true }), lib.countsLines(lib.KEY_TABLES.map((t) => ({ table: t, pre: pre[t] })), { ci: true }),
    ...cmp.rows.map((r) => lib.countChange(r, { ci: true }))].join('\n')
  for (const n of Object.values(pre)) assert.ok(!ci.includes(String(n)), `CI output must not show a table size (${n})`)
  assert.ok(ci.includes('grew-live-traffic (+6 rows)') && ci.includes('UNEXPECTED (-2 rows)'), 'CI output still says what changed and by how much')
  assert.ok(lib.countsLines(cmp.rows).includes(String(pre.sales)), 'a local run keeps the full numbers')
  const src = read('ops', 'scripts', 'deploy-kit', 'release.cjs')
  assert.ok(!/\$\{\s*[a-z]\.(?:pre|post)\b/.test(src), 'release.cjs must print counts through lib.countsLines / lib.countChange')
})

check('migration list parsing, first comment and touched tables', () => {
  const out = 'Migrations to be applied:\n│ 0195_example_one.sql │\n│ 0196_example-two.sql │\n'
  assert.deepStrictEqual(lib.parseMigrationNames(out), ['0195_example_one.sql', '0196_example-two.sql'])
  assert.deepStrictEqual(lib.parseMigrationNames('✅ No migrations to apply!'), [])
  assert.deepStrictEqual(lib.parseMigrationNames('\u001b[32m✅ No migrations to apply!\u001b[0m\r\n'), [])
  assert.deepStrictEqual(lib.parseMigrationNames('Migrations to be applied:\n┌──────────────────────┐\n│ Name                 │\n├──────────────────────┤\n│ 0259_inventory.sql   │\n└──────────────────────┘'), ['0259_inventory.sql'])
  for (const invalid of ['', 'unknown response', 'No migrations to apply', 'Migrations to be applied:',
    'ERROR: unreadable\n✅ No migrations to apply!', '✅ No migrations to apply!\n✅ No migrations to apply!',
    'Migrations to be applied:\n│ 0259_inventory.sql │\n│ 0259_inventory.sql │']) assert.throws(() => lib.parseMigrationNames(invalid))
  const requireUnknownRefusal = parser => assert.throws(() => parser('unknown response'))
  requireUnknownRefusal(lib.parseMigrationNames)
  assert.throws(() => requireUnknownRefusal(() => []), /Missing expected exception/)
  assert.strictEqual(lib.firstCommentLine('\n-- -----\n-- Adds the thing.\nCREATE TABLE x (a);'), 'Adds the thing.')
  const t = lib.tablesTouched('ALTER TABLE products ADD COLUMN x;\nUPDATE sales SET a=1;\n-- DELETE FROM customers\nINSERT OR IGNORE INTO settings VALUES (1);')
  assert.deepStrictEqual([...t].sort(), ['products', 'sales', 'settings'])
})

check('live version check needs the exact commit, a clean stamp and the plan', () => {
  const sha = 'a0064847eab5d52bf4bab2b89e4096f7f5d17ec8'
  assert.ok(lib.checkVersion({ revision: 'a0064847eab5', tier: 'paid' }, sha, 'paid').ok)
  assert.ok(!lib.checkVersion({ revision: 'a0064847eab5-dirty', tier: 'paid' }, sha, 'paid').ok)
  assert.ok(!lib.checkVersion({ revision: '42beebf92b46', tier: 'paid' }, sha, 'paid').ok)
  assert.ok(!lib.checkVersion({ revision: 'a0064847eab5', tier: 'free' }, sha, 'paid').ok)
  assert.ok(!lib.checkVersion(null, sha, 'paid').ok)
})

check('live plan verification accepts matching Paid and Free profiles', () => {
  const sha = 'a0064847eab5d52bf4bab2b89e4096f7f5d17ec8'
  const revision = sha.slice(0, 12)
  for (const plan of ['paid', 'free']) {
    assert.deepStrictEqual(lib.checkVersion({ revision, tier: plan }, sha, plan), { ok: true, problems: [], revision })
    const otherPlan = plan === 'paid' ? 'free' : 'paid'
    const mismatch = lib.checkVersion({ revision, tier: otherPlan }, sha, plan)
    assert.strictEqual(mismatch.ok, false)
    assert.deepStrictEqual(mismatch.problems, [`tier is ${otherPlan}, expected ${plan}`])
  }
  assert.ok(lib.checkVersion({ revision }, sha).ok, 'revision-only callers need no reported plan')
})

check('live plan verification rejects absent or empty tier with an actionable reason', () => {
  const sha = 'a0064847eab5d52bf4bab2b89e4096f7f5d17ec8'
  for (const plan of ['paid', 'free']) {
    for (const tier of [undefined, null, '']) {
      const result = lib.checkVersion({ revision: sha.slice(0, 12), tier }, sha, plan)
      assert.strictEqual(result.ok, false, `${plan}: missing tier must not pass`)
      assert.deepStrictEqual(result.problems, [`no tier reported, expected ${plan}`])
    }
  }
})

check('live plan verification rejects malformed or unknown reported profiles', () => {
  const sha = 'a0064847eab5d52bf4bab2b89e4096f7f5d17ec8'
  for (const plan of ['paid', 'free']) {
    for (const tier of [' ', 'Paid', 'enterprise', false, 0, {}, ['paid']]) {
      const result = lib.checkVersion({ revision: sha.slice(0, 12), tier }, sha, plan)
      assert.strictEqual(result.ok, false, `${plan}: malformed tier must not pass`)
      assert.deepStrictEqual(result.problems, [`invalid tier reported, expected ${plan}`])
    }
  }
})

check('certificates must name the exact full sha', () => {
  const sha = 'a0064847eab5d52bf4bab2b89e4096f7f5d17ec8'
  assert.strictEqual(lib.certFileName(sha), `release-cert-${sha}.txt`)
  assert.ok(lib.certMatches(`certified by Claude\nsha: ${sha}\n`, sha))
  assert.ok(!lib.certMatches(`sha: ${sha.slice(0, 12)}`, sha))
  assert.ok(!lib.certMatches('sha: 42beebf92b46c03b3a08d2a7788f96b6bfb65323', sha))
  assert.ok(!lib.certMatches(`sha: ${sha}`, sha.slice(0, 12)))
})

check('the release folder is never a working, branch or recovery checkout', () => {
  const base = path.resolve(os.tmpdir(), 'bos')
  const opts = { protectedPaths: [path.join(base, 'Source')], branchWorktrees: [path.join(base, 'Worktrees', 'lane')] }
  assert.strictEqual(lib.forbiddenReleasePath(path.join(base, 'Worktrees', 'release'), opts), '')
  assert.ok(lib.forbiddenReleasePath(path.join(base, 'Source'), opts))
  assert.ok(lib.forbiddenReleasePath(path.join(base, 'Worktrees', 'lane'), opts))
  assert.ok(lib.forbiddenReleasePath(path.join(base, 'Recovery', 'x'), opts))
  assert.ok(lib.forbiddenReleasePath(path.join(base, 'Worktrees', 'business-os-recovery'), opts))
})

check('the release runs every test file the package runners discover, frontend .test.cjs included', () => {
  // The frontend runner's own discovery rule, read from its source so the two cannot drift apart.
  const chain = read('frontend', 'tests', 'runTestChain.ts')
  const m = /entry\.isFile\(\) && \/((?:\\.|[^/\\])+)\/\.test\(entry\.name\)/.exec(chain)
  assert.ok(m, 'could not find the discovery pattern in frontend/tests/runTestChain.ts')
  const chainRe = new RegExp(m[1])
  const names = fs.readdirSync(path.join(ROOT, 'frontend', 'tests'), { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name)
  const discovered = names.filter((n) => chainRe.test(n)).sort()
  const gated = names.filter((n) => lib.GATE_TEST_FILES.frontend.re.test(`frontend/tests/${n}`)).sort()
  assert.ok(discovered.some((n) => n.endsWith('.test.cjs')), 'no frontend .test.cjs file exists, so this check cannot tell a .ts-only pattern apart')
  assert.deepStrictEqual(gated, discovered)
  const cfNames = fs.readdirSync(path.join(ROOT, 'cloudflare', 'scripts')).filter((n) => /^test-.+\.cjs$/.test(n))
  assert.ok(cfNames.length > 0 && cfNames.every((n) => lib.GATE_TEST_FILES.cloudflare.re.test(`cloudflare/scripts/${n}`)))
  const release = read('ops', 'scripts', 'deploy-kit', 'release.cjs')
  assert.ok(!/listAtCommit\(ctx, '[^']*', \//.test(release), 'release.cjs lists test files with its own inline pattern')
  assert.ok(/lib\.GATE_TEST_FILES\.frontend/.test(release) && /lib\.GATE_TEST_FILES\.cloudflare/.test(release))
})

// ------------------------- 7. the live step, with the network and Cloudflare stubbed

const ex = require(path.join(KIT, 'exec.cjs'))
const { COMMANDS } = require(path.join(KIT, 'release.cjs'))

async function checkAsync(name, fn) {
  try {
    await fn()
    passed += 1
  } catch (err) {
    console.error(`FAIL ${name}\n  ${err.message}`)
    process.exitCode = 1
  }
}

// Swaps the kit's side-effect layer for the duration of fn; always restores it.
async function withStubs(stubs, fn) {
  const saved = Object.fromEntries(Object.keys(stubs).map((k) => [k, ex[k]]))
  const said = []
  const write = process.stdout.write
  const env = { GITHUB_STEP_SUMMARY: process.env.GITHUB_STEP_SUMMARY, RELEASE_CONFIRM: process.env.RELEASE_CONFIRM }
  const summaryFile = path.join(os.tmpdir(), `test-deploy-kit-summary-${process.pid}.md`)
  fs.writeFileSync(summaryFile, '')
  Object.assign(ex, stubs)
  ex.log.say = (t = '') => { said.push(String(t)) }
  process.stdout.write = () => true
  process.env.GITHUB_STEP_SUMMARY = summaryFile
  process.env.RELEASE_CONFIRM = 'DEPLOY'
  try {
    const result = await fn()
    return { result, text: said.join('\n'), summary: fs.readFileSync(summaryFile, 'utf8') }
  } finally {
    Object.assign(ex, saved)
    delete ex.log.say
    process.stdout.write = write
    for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
    fs.rmSync(summaryFile, { force: true })
  }
}

const SHA = 'c64eced5c2311ed361aa1cad25a83bca5811aafe'
const V_BEFORE = 'aaaaaaaa-0000-4000-8000-000000000001'
const V_PUBLISHED = 'bbbbbbbb-0000-4000-8000-000000000002'
const V_OTHER = 'cccccccc-0000-4000-8000-000000000003'
const CHALLENGE = { status: 403, headers: { 'cf-mitigated': 'challenge', 'content-type': 'text/html' }, body: '<!DOCTYPE html><title>Just a moment...</title>' }

// One live step. challenged: the site answers every request with a bot challenge
// (what GitHub's runner gets). api: the version `deployments status` reports,
// or 'fail' when the Cloudflare API does not answer.
function runLive({ ci = true, challenged = true, api = V_PUBLISHED, published = V_PUBLISHED }) {
  const counts = Object.fromEntries(lib.KEY_TABLES.map((t, i) => [t, 10 + i]))
  const ctx = { ci, dryRun: false, sha: SHA, subject: 'test', site: 'https://site.invalid', plan: 'paid', ciConfirmWord: 'DEPLOY', recordDir: '', args: {},
    state: { deploy: published ? { versionId: published } : {}, snapshot: { previousVersionId: V_BEFORE, preCounts: counts } } }
  const stubs = {
    httpGet: async (url) => {
      if (challenged) return CHALLENGE
      if (url.endsWith('/api/runtime/version')) return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ revision: SHA.slice(0, 12), tier: 'paid' }) }
      if (url.endsWith('/health')) return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'ok', version: '1' }) }
      return { status: 200, headers: { 'content-type': 'text/html' }, body: '<!doctype html><div id="root"></div>' }
    },
    runSpec: async (spec, _ctx, approval) => {
      lib.assertApproved(spec, approval)
      if (spec.id === 'deployments-status') {
        return api === 'fail' ? { code: 1, out: 'Authentication error [code: 10000]' }
          : { code: 0, out: JSON.stringify({ id: 'dddddddd-0000-4000-8000-000000000009', versions: [{ version_id: api, percentage: 100 }] }) }
      }
      if (spec.id === 'counts') return { code: 0, out: JSON.stringify([{ results: [counts], success: true }]) }
      throw new Error(`unexpected command ${spec.id}`)
    },
    // CI uses the real confirm (RELEASE_CONFIRM); a keyboard run would read stdin.
    ...(ci ? {} : { confirm: async () => ({ ok: true, gate: 'confirm' }) }),
  }
  return withStubs(stubs, () => COMMANDS.live(ctx))
}

async function runGuardMigrationProbe(options = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'test-guard-stage-'))
  const cf = path.join(tmp, 'cloudflare')
  fs.mkdirSync(path.join(cf, 'migrations'), { recursive: true })
  fs.mkdirSync(path.join(cf, 'migrations-import'))
  fs.writeFileSync(path.join(cf, 'migrations-import', '0001_import_staging.sql'), '-- fixture\n')
  fs.mkdirSync(path.join(cf, 'node_modules', 'wrangler'), { recursive: true })
  fs.writeFileSync(path.join(cf, 'wrangler.toml'), options.config || read('cloudflare', 'wrangler.toml'))
  fs.writeFileSync(path.join(cf, 'package-lock.json'), JSON.stringify({ packages: { 'node_modules/wrangler': { version: '4.116.0' } } }))
  fs.writeFileSync(path.join(cf, 'node_modules', 'wrangler', 'package.json'), '{"version":"4.116.0"}')
  for (const file of guardFiles) fs.writeFileSync(path.join(cf, 'migrations', file.name), file.bytes)
  const later = ['0251_loyalty_reset.sql', '0255_product_review.sql', '0256_validated_cost.sql', '0257_confirmation.sql', '0259_inventory_check_sessions.sql']
  for (const name of later) fs.writeFileSync(path.join(cf, 'migrations', name), '-- fixture pending lower-numbered file\n')
  const calls = []
  let installed = false
  const before = options.allApplied ? guardState([...guardFiles.map(file => file.name), ...later]) : options.before || guardState([])
  // siteLive: the commit the site reports ('' = it answers with a challenge); tag: the one on the live version; lost: its commits this version lacks;
  // changed: those of them whose change this version lacks too; serving and versions: what Cloudflare lists.
  const { siteLive = SHA.slice(0, 12), tag = '', lost = '0', changed = lost, known = true, serving = [{ version_id: V_BEFORE, percentage: 100 }], versions = [] } = options
  const ctx = { sha: SHA, args: { noApply: !!options.noApply, allowOlder: !!options.allowOlder }, ci: true, dryRun: false, site: 'https://site.invalid',
    releaseDir: tmp, recordDir: tmp, state: {} }
  try {
    const result = await withStubs({
      gitRead: args => args[0] === 'rev-parse' ? (args.at(-1).includes('^{commit}') && !known ? '' : SHA) : args[0] === 'rev-list' ? (args.includes('--cherry-pick') ? changed : lost) : args[0] === 'log' ? '      1234567 6.0.1 a newer fix' : '',
      httpGet: async () => siteLive ? { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ revision: siteLive }) } : CHALLENGE,
      confirm: async (_ctx, gate) => ({ ok: true, gate }),
      runSpec: async (spec, _ctx, approval) => {
        lib.assertApproved(spec, approval)
        calls.push(spec.id)
        if (spec.id === 'deployments-status') return { code: 0, out: JSON.stringify({ id: V_OTHER, versions: serving }) }
        if (spec.id === 'version-view') {
          assert.deepEqual(spec.args.slice(0, 2), ['versions', 'view'])
          assert.ok(serving.some(version => version.version_id === spec.args[2]))
          const own = spec.args[2] === V_BEFORE ? tag : options.otherTag
          return { code: 0, out: JSON.stringify({ id: spec.args[2], ...(own ? { annotations: { 'workers/tag': own } } : {}) }) }
        }
        if (spec.id === 'versions-list') return { code: 0, out: JSON.stringify(versions) }
        if (spec.id === 'migrations-list:business-os') {
          const remaining = [...guardFiles.map(file => file.name), ...later].filter(name => !before.applied.includes(name))
          return { code: 0, out: remaining.length ? 'Migrations to be applied:\n' + remaining.map(name => `│ ${name} │`).join('\n') : '✅ No migrations to apply!' }
        }
        if (spec.id === 'import-migration-ledger') {
          assert.deepEqual(spec.args, ['d1', 'execute', 'business-os-import', '--remote', '--json', '--command', 'SELECT name FROM d1_migrations ORDER BY name'])
          return options.importResult || { code: 0, out: JSON.stringify([{ success: true, results: [{ name: '0001_import_staging.sql' }], meta: { rows_written: 0, changes: 0, changed_db: false } }]) }
        }
        if (spec.id === 'stock-guard-state') return { code: 0, out: JSON.stringify([{ success: true, results: [{ guard_state: JSON.stringify(installed ? (options.after || guardState()) : before) }] }]) }
        if (spec.id === 'stock-guard-stage') {
          const configFile = spec.args[spec.args.indexOf('--config') + 1]
          const config = fs.readFileSync(configFile, 'utf8')
          const directory = /^migrations_dir = "(\.guard-stage-[^"]+)"/m.exec(config)?.[1]
          assert.ok(directory)
          assert.equal(path.dirname(configFile), cf)
          assert.equal(config, lib.guardStageConfig(options.config || read('cloudflare', 'wrangler.toml'), directory))
          const names = fs.readdirSync(path.join(cf, directory)).sort()
          assert.deepEqual(names, guardFiles.map(file => file.name))
          for (const file of guardFiles) assert.deepEqual(fs.readFileSync(path.join(cf, directory, file.name)), file.bytes)
          if (options.stageFails) return { code: 1, out: 'injected migration failure' }
          installed = true
          return { code: 0, out: '' }
        }
        if (spec.id === 'migrations-apply:business-os') {
          assert.equal(installed, true)
          assert.ok(calls.lastIndexOf('stock-guard-state') > calls.indexOf('stock-guard-stage'))
          const unapplied = [...guardFiles.map(file => file.name), ...later].filter(name => !guardState().applied.includes(name))
          assert.deepEqual(unapplied, later, 'higher0258 ledger name must retain lower pending formula/loyalty files')
          return { code: 0, out: '' }
        }
        throw Error(`Unexpected migration command ${spec.id}`)
      },
    }, () => (options.command || COMMANDS.migrations)(ctx))
    assert.deepEqual(fs.readdirSync(cf).filter(name => name.startsWith('.guard-stage-')), [], 'temporary config and files removed')
    return { ...result, calls }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
}

function assertImportRefused(result) {
  assert.equal(result.result, false, result.text)
  assert.ok(!result.calls.includes('stock-guard-stage'), 'import admission precedes every fence')
  assert.ok(!result.calls.some(id => id.startsWith('migrations-apply:')), 'no database may be applied')
  assert.ok(!result.calls.includes('migrations-list:business-os-import'), 'import ledger must never be initialized by migrations list')
  assert.ok(!result.calls.includes('migrations-list:business-os'), 'import admission precedes main ledger initialization')
}

;(async () => {
  await checkAsync('unexpected or unreadable import migrations refuse before any guard or migration write', async () => {
    for (const importResult of [
      { code: 0, out: JSON.stringify([{ success: true, results: [], meta: { rows_written: 0, changes: 0, changed_db: false } }]) },
      { code: 0, out: '' },
      { code: 0, out: 'unrecognized response' },
      { code: 1, out: 'no such table: d1_migrations' },
      ...[undefined, null, [], {}, { rows_written: 0, changes: 0 },
        { rows_written: false, changes: 0, changed_db: false },
        { rows_written: '0', changes: 0, changed_db: false },
        { rows_written: 0, changes: '0', changed_db: false },
        { rows_written: 0, changes: 0, changed_db: 'true' },
        { rows_written: 0, changes: 0, changed_db: true },
      ].map(meta => ({ code: 0, out: JSON.stringify([{ success: true, results: [{ name: '0001_import_staging.sql' }], meta }]) })),
      ...[
        [{ success: false, results: [{ name: '0001_import_staging.sql' }] }],
        [{ success: true, results: [{ name: '0001_import_staging.sql' }, { name: '0001_import_staging.sql' }] }],
        [{ success: true, results: [{ name: '0001_import_staging.sql' }, { name: '0002_unapproved.sql' }] }],
        [{ success: true, results: [{ name: null }] }],
        [{ success: true, results: [{ name: 'unknown' }] }],
        [{ success: true, results: [{ name: '0001_import_staging.sql' }], meta: { rows_written: 1 } }],
        [{ success: true, results: [{ name: '0001_import_staging.sql' }] }, { success: true, results: [] }],
      ].map(json => ({ code: 0, out: JSON.stringify(json.map(set => ({ meta: { rows_written: 0, changes: 0, changed_db: false }, ...set }))) })),
    ]) {
      const result = await runGuardMigrationProbe({ importResult })
      assertImportRefused(result)
    }
  })
  await checkAsync('import admission controls reject a check after guards and an unreadable-ledger-as-applied parser', async () => {
    const filename = path.join(KIT, 'release.cjs')
    const source = read('ops', 'scripts', 'deploy-kit', 'release.cjs')
    const early = 'const applied = lib.validateImportMigrationLedger(result.json, candidate)'
    assert.equal(source.split(early).length, 2)
    const anchor = '  for (const db of lib.DATABASES) {\n    if (pending[db.name]'
    assert.equal(source.split(anchor).length, 2)
    const late = source.replace(early, 'const applied = candidate; ctx.deferredImportCheck = () => lib.validateImportMigrationLedger(result.json, candidate)')
      .replace(anchor, '  try { ctx.deferredImportCheck() } catch { return false }\n' + anchor)
    const Module = require('module')
    const mutant = new Module(filename, module)
    mutant.filename = filename
    mutant.paths = Module._nodeModulePaths(KIT)
    mutant._compile(late, filename)
    const result = await runGuardMigrationProbe({ command: mutant.exports.COMMANDS.migrations,
      importResult: { code: 0, out: JSON.stringify([{ success: true, results: [], meta: { rows_written: 0, changes: 0, changed_db: false } }]) } })
    assert.throws(() => assertImportRefused(result), /precedes every fence/)
    const original = lib.validateImportMigrationLedger
    try {
      lib.validateImportMigrationLedger = (_json, candidate) => candidate
      const loose = await runGuardMigrationProbe({ importResult: { code: 0, out: 'unknown response' } })
      assert.throws(() => assertImportRefused(loose))
    } finally { lib.validateImportMigrationLedger = original }
  })
  await checkAsync('guard stage verifies both guards before ordinary lower-numbered pending migrations, including partial0243 resume', async () => {
    for (const before of [guardState([]), guardState([guardFiles[0].name]), guardState()]) {
      const result = await runGuardMigrationProbe({ before })
      assert.equal(result.result, true, result.text)
      assert.equal(result.calls.filter(id => id === 'stock-guard-stage').length, 1)
      assert.equal(result.calls.filter(id => id === 'migrations-apply:business-os').length, 1)
      assert.equal(result.calls.filter(id => id === 'import-migration-ledger').length, 1)
      assert.ok(result.calls.indexOf('import-migration-ledger') < result.calls.indexOf('migrations-list:business-os'))
      assert.ok(!result.calls.includes('migrations-list:business-os-import'))
      assert.ok(!result.calls.includes('migrations-apply:business-os-import'))
    }
  })
  await checkAsync('guard stage failures and ambiguous verification never fall through to normal apply', async () => {
    for (const options of [{ stageFails: true }, { after: guardState([guardFiles[0].name]) }, { before: guardState([guardFiles[1].name]) }, { before: guardState(['0256_validated_cost.sql']) }, { config: read('cloudflare', 'wrangler.toml').replace('49795be9-eabe-43f1-8e16-b86faed60cb1', 'wrong') }]) {
      const result = await runGuardMigrationProbe(options)
      assert.equal(result.result, false, result.text)
      assert.ok(!result.calls.includes('migrations-apply:business-os'))
    }
  })
  await checkAsync('NoApply reads safe guard state without staging or applying any migration', async () => {
    const result = await runGuardMigrationProbe({ noApply: true })
    assert.equal(result.result, true, result.text)
    assert.ok(result.calls.includes('stock-guard-state'))
    assert.ok(!result.calls.includes('stock-guard-stage'))
    assert.ok(!result.calls.some(id => id.startsWith('migrations-apply:')))
  })
  await checkAsync('an older version never replaces the live one: refused before any write, with the reason', async () => {
    const newer = { before: { ...guardState(), applied: [...guardFiles.map(file => file.name), '0999_newer_rule.sql'] } }
    for (const [options, reason] of [
      [newer, /does not contain: 0999_newer_rule\.sql/],
      [{ lost: '24' }, /has 24 commit\(s\) that this version does not contain:\n {6}1234567 6\.0\.1 a newer fix/],
      [{ lost: '' }, /an unknown number of commit/],
      [{ known: false }, /is not in this repository/],
      [{ siteLive: '', tag: 'aaaaaaaaaaaa', lost: '3' }, /aaaaaaaaaaaa has 3 commit/],
      [{ siteLive: 'aaaaaaaaaaaa-dirty', lost: '3' }, /aaaaaaaaaaaa has 3 commit/],
      [{ siteLive: 'aaaaaaaaaaaa-dirty' }, /aaaaaaaaaaaa-dirty was made from files that were changed by hand/],
      [{ siteLive: '', tag: 'aaaaaaaaaaaa-dirty' }, /changed by hand/],
      [{ lost: '3', changed: '' }, /an unknown number of commit/],
      [{ serving: [{ version_id: V_BEFORE, percentage: 90 }, { version_id: V_OTHER, percentage: 10 }], tag: SHA.slice(0, 12), otherTag: 'bbbbbbbbbbbb-dirty' }, /bbbbbbbbbbbb-dirty was made/],
    ]) {
      for (const noApply of [false, true]) {
        const result = await runGuardMigrationProbe({ ...options, noApply })
        assert.equal(result.result, false, result.text)
        assert.match(result.text, /STOP: this would put an older version live\. Nothing was changed\./)
        assert.match(result.text, reason)
        assert.match(result.summary, /STOPPED: this version is older/)
        assert.ok(!result.calls.some(id => id === 'stock-guard-stage' || id.startsWith('migrations-apply:')), result.calls.join())
      }
      const back = await runGuardMigrationProbe({ ...options, allowOlder: true, noApply: true })
      assert.equal(back.result, true, back.text)
      assert.match(back.text, /Going back on purpose\. What is lost:/)
      assert.match(back.text, reason)
    }
  })
  await checkAsync('a version that contains the live one goes on; what is live is read from the site, else from its tag, and an unknown one is said', async () => {
    const bySite = await runGuardMigrationProbe({ allApplied: true })
    assert.match(bySite.text, /contains the live one \(c64eced5c231\)/)
    assert.ok(!bySite.calls.includes('version-view'))
    const byTag = await runGuardMigrationProbe({ allApplied: true, siteLive: '', tag: 'aaaaaaaaaaaa' })
    assert.equal(byTag.result, true)
    assert.match(byTag.text, /contains the live one \(aaaaaaaaaaaa\)/)
    const unknown = await runGuardMigrationProbe({ allApplied: true, siteLive: '' })
    assert.equal(unknown.result, true)
    assert.match(unknown.text, /WARNING: could not read which version is live/)
    assert.match(unknown.summary, /WARNING: the live version could not be read/, 'the page the owner approves from says it too')
    const brought = await runGuardMigrationProbe({ allApplied: true, lost: '2', changed: '0' })
    assert.equal(brought.result, true, 'a fix that was brought over by cherry-pick is not lost')
    assert.match(brought.text, /contains every change of the live one/)
    // A secret saved at Cloudflare publishes the same code as a new version without a tag.
    const secret = { 'workers/triggered_by': 'secret' }, list = notes => notes.map((annotations, index) => ({ id: index ? `v${index}` : V_BEFORE, number: 90 - index, annotations }))
    const afterSecret = await runGuardMigrationProbe({ allApplied: true, siteLive: '', versions: list([secret, secret, { 'workers/tag': 'aaaaaaaaaaaa' }]) })
    assert.match(afterSecret.text, /contains the live one \(aaaaaaaaaaaa\)/)
    const byHand = await runGuardMigrationProbe({ allApplied: true, siteLive: '', versions: list([secret, { 'workers/triggered_by': 'upload' }, { 'workers/tag': 'aaaaaaaaaaaa' }]) })
    assert.match(byHand.text, /WARNING: could not read which version is live/, 'an upload without a tag is other code')
  })
  await checkAsync('the publish step on its own refuses an older version too', async () => {
    const releaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-kit-publish-'))
    fs.mkdirSync(path.join(releaseDir, '.git'))
    fs.mkdirSync(path.join(releaseDir, 'frontend', 'dist'), { recursive: true })
    try {
      for (const [lost, allowOlder, published] of [['24', false, false], ['24', true, true], ['0', false, true]]) {
        const calls = []
        const ctx = { sha: SHA, subject: '6.0.1 a version', args: { allowOlder }, plan: 'paid', ci: true, dryRun: false, site: 'https://site.invalid', releaseDir, recordDir: releaseDir, state: { frontendBuiltFor: SHA } }
        const run = await withStubs({
          gitRead: args => args[0] === 'rev-parse' ? SHA : args[0] === 'rev-list' ? lost : args[0] === 'log' ? '      1234567 6.0.1 a newer fix' : '',
          httpGet: async () => ({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ revision: 'aaaaaaaaaaaa' }) }),
          confirm: async (_ctx, gate) => ({ ok: true, gate }),
          runSpec: async (spec, _ctx, approval) => {
            lib.assertApproved(spec, approval)
            calls.push(spec.id)
            return { code: 0, out: spec.id === 'deployments-status' ? JSON.stringify({ versions: [{ version_id: V_BEFORE, percentage: 100 }] }) : `Current Version ID: ${V_PUBLISHED}` }
          },
        }, () => COMMANDS.deploy(ctx))
        assert.equal(run.result, published, run.text)
        assert.equal(calls.some(id => id.startsWith('deploy')  && id !== 'deployments-status'), published, calls.join())
      }
    } finally { fs.rmSync(releaseDir, { recursive: true, force: true }) }
  })
  check('deploy.yml: no version is filled in, and going back needs its own tick', () => {
    const y = read('.github', 'workflows', 'deploy.yml')
    assert.doesNotMatch(/\n {6}ref:\n([\s\S]*?)\n {6}plan:/.exec(y)[1], /default:/)
    assert.match(y, /\n {6}older_version:\n(?: {8}.*\n)*? {8}default: false\n/)
    // The two steps that can put another version live; an answer is passed, never left out.
    assert.equal(y.split(' "--allow-older=$env:OLDER_VERSION"\n').length, 3)
    assert.equal(y.split('OLDER_VERSION: ${{ inputs.older_version }}').length, 3)
    assert.equal(lib.parseArgs(['deploy', '--allow-older=false']).allowOlder, false)
    assert.equal(lib.parseArgs(['deploy', '--allow-older=true']).allowOlder, true)
    assert.equal(lib.parseArgs(['deploy', '--allow-older=']).allowOlder, false, 'an empty answer is no')
    assert.equal(lib.parseArgs(['migrations', '-CI', '-AllowOlder']).allowOlder, true)
    assert.equal(lib.parseArgs(['migrations', '-CI']).allowOlder, undefined)
  })
  await checkAsync('fully applied main and exact import ledgers resume without any migration writes', async () => {
    const result = await runGuardMigrationProbe({ allApplied: true })
    assert.equal(result.result, true, result.text)
    assert.ok(result.calls.includes('import-migration-ledger'))
    assert.ok(result.calls.includes('stock-guard-state'))
    assert.ok(!result.calls.includes('stock-guard-stage'))
    assert.ok(!result.calls.some(id => id.startsWith('migrations-apply:')))
  })
  await checkAsync('live, CI, site challenged: the Cloudflare API confirms the published version, and it says "with warnings"', async () => {
    const r = await runLive({})
    assert.strictEqual(r.result, true)
    assert.ok(r.text.includes(`Cloudflare serves Worker version ${V_PUBLISHED}, the one this release published - matches`), 'the version must be confirmed through the API')
    assert.ok(/Live checks passed with 3 warning\(s\)/.test(r.text), 'a challenged run must not end with a bare "Live checks passed."')
    assert.ok(!/^Live checks passed\.$/m.test(r.text))
    assert.ok(r.text.includes("GitHub's runner") && !/VPN/.test(r.text), 'CI wording, never the laptop VPN advice')
    assert.ok(r.summary.includes('### Live checks: OK with warnings'))
  })
  await checkAsync('live, CI, site challenged: another version live is a problem', async () => {
    const r = await runLive({ api: V_OTHER })
    assert.strictEqual(r.result, false)
    assert.ok(r.text.includes(`PROBLEM: Cloudflare serves Worker version ${V_OTHER}, not ${V_PUBLISHED} that this release published`))
    assert.ok(r.summary.includes('### Live checks: PROBLEMS'))
  })
  await checkAsync('live, CI, site challenged and the API silent: unconfirmed is a problem, not a pass', async () => {
    const r = await runLive({ api: 'fail' })
    assert.strictEqual(r.result, false)
    assert.ok(r.text.includes('PROBLEM: the live version could not be confirmed'))
  })
  await checkAsync('live, CI, no recorded version: the version from before the release still live is a problem', async () => {
    const r = await runLive({ api: V_BEFORE, published: '' })
    assert.strictEqual(r.result, false)
    assert.ok(r.text.includes(`PROBLEM: Cloudflare still serves Worker version ${V_BEFORE}, the one from before this release`))
  })
  await checkAsync('live, keyboard run, challenged and the API silent: a warning with the VPN advice, never a bare pass', async () => {
    const r = await runLive({ ci: false, api: 'fail' })
    assert.strictEqual(r.result, true)
    assert.ok(/turn the VPN off/.test(r.text))
    assert.ok(r.text.includes('WARNING: the live version could not be confirmed'))
    assert.ok(!/^Live checks passed\.$/m.test(r.text))
  })
  await checkAsync('live, CI, site readable: both the site and the API confirm, and it passes cleanly', async () => {
    const r = await runLive({ challenged: false })
    assert.strictEqual(r.result, true)
    assert.ok(r.text.includes(`/api/runtime/version reports ${SHA.slice(0, 12)} (paid) - matches`))
    assert.ok(r.text.includes(`Cloudflare serves Worker version ${V_PUBLISHED}, the one this release published - matches`))
    assert.ok(/^Live checks passed\.$/m.test(r.text))
    assert.ok(r.summary.includes('### Live checks: OK\n'))
  })
  await checkAsync('runSpec tee shows AND returns the output; a plain run returns none, so the deploy step must tee', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'test-deploy-kit-tee-'))
    try {
      const bin = path.join(tmp, 'cloudflare', 'node_modules', 'wrangler', 'bin')
      fs.mkdirSync(bin, { recursive: true })
      fs.writeFileSync(path.join(bin, 'wrangler.js'), `console.log('Current Version ID: ${V_PUBLISHED}')\n`)
      const ctx = { ci: true, dryRun: false, releaseDir: tmp, authWrapper: '' }
      const spec = { id: 'probe', kind: 'wrangler', args: ['whoami'], gate: 'none' }
      const { result } = await withStubs({}, async () => [await ex.runSpec(spec, ctx, null), await ex.runSpec(spec, ctx, null, { tee: true })])
      const [plain, tee] = result
      assert.strictEqual(plain.code, 0)
      assert.strictEqual(plain.out, '', 'a plain run returns no output: why no release ever recorded the version it published')
      assert.ok(tee.out.includes(`Current Version ID: ${V_PUBLISHED}`), 'tee returns the output')
      const src = read('ops', 'scripts', 'deploy-kit', 'release.cjs')
      assert.ok(/ex\.runSpec\(lib\.commandCatalog\.deploy\(plan\), ctx, approval, \{ tee: true \}\)/.test(src), 'the deploy step must tee its output')
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  // ---- 6.0.993: a version rollback must not run when the cron set changed
  const NEW_CRONS = read('cloudflare', 'wrangler.toml')
  const OLD_TOML = NEW_CRONS.replace(/^crons = \[.*\]$/m, 'crons = ["0 */6 * * *"]')
  const PREV = 'a'.repeat(40)
  async function runWorkerRollback({ prevToml, previousSha = PREV, ci = true }) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'test-rollback-cron-'))
    fs.mkdirSync(path.join(tmp, 'cloudflare'))
    fs.writeFileSync(path.join(tmp, 'cloudflare', 'wrangler.toml'), NEW_CRONS)
    fs.writeFileSync(path.join(tmp, 'cloudflare', 'wrangler.free.toml'), read('cloudflare', 'wrangler.free.toml'))
    const ran = []
    const ctx = { sha: SHA, ci, dryRun: false, releaseDir: tmp, recordDir: tmp, args: { target: 'worker', previousSha }, state: { snapshot: { previousVersionId: V_BEFORE } } }
    try {
      const out = await withStubs({
        gitRead: (args) => (args[0] === 'show' ? (prevToml(args[1]) || '') : ''),
        confirm: async (_ctx, gate) => ({ ok: true, gate }),
        runSpec: async (spec, _ctx, approval) => { lib.assertApproved(spec, approval); ran.push(spec.id); return { code: 0, out: '' } },
      }, () => COMMANDS.rollback(ctx))
      return { ok: out.result, text: out.text, ran }
    } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
  }
  await checkAsync('rollback pure guard compares both plan tomls and fails closed', async () => {
    const live = { 'wrangler.toml': NEW_CRONS, 'wrangler.free.toml': read('cloudflare', 'wrangler.free.toml') }
    assert.deepStrictEqual(lib.parseCrons(NEW_CRONS), ['*/15 * * * *', '*/5 * * * *', '17 */3 * * *'])
    assert.ok(lib.cronRollbackCheck(live, live).ok)
    assert.ok(!lib.cronRollbackCheck(live, { ...live, 'wrangler.toml': OLD_TOML }).ok, 'paid toml cron difference')
    assert.ok(!lib.cronRollbackCheck(live, { ...live, 'wrangler.free.toml': OLD_TOML }).ok, 'free toml cron difference')
    assert.ok(!lib.cronRollbackCheck(live, { 'wrangler.toml': '', 'wrangler.free.toml': '' }).ok, 'unreadable target is not equal')
    assert.ok(!lib.cronRollbackCheck({ 'wrangler.toml': '', 'wrangler.free.toml': '' }, live).ok, 'unreadable current is not equal')
    assert.ok(/deploy\.yml/.test(lib.ROLLBACK_REDEPLOY_ADVICE))
  })
  await checkAsync('worker rollback is refused when the target sha has different crons, and nothing runs', async () => {
    const r = await runWorkerRollback({ prevToml: () => OLD_TOML })
    assert.strictEqual(r.ok, false)
    assert.deepStrictEqual(r.ran, [], 'no rollback command may run')
    assert.ok(/Redeploy the previous sha through deploy\.yml/.test(r.text) && /crons differ/.test(r.text))
  })
  await checkAsync('worker rollback is refused without a previous sha or when the target toml cannot be read', async () => {
    const a = await runWorkerRollback({ prevToml: () => NEW_CRONS, previousSha: '' })
    assert.strictEqual(a.ok, false); assert.deepStrictEqual(a.ran, [])
    const b = await runWorkerRollback({ prevToml: () => '' })
    assert.strictEqual(b.ok, false); assert.deepStrictEqual(b.ran, [])
  })
  await checkAsync('worker rollback proceeds (control) when the crons are identical', async () => {
    const r = await runWorkerRollback({ prevToml: (spec) => read('cloudflare', spec.endsWith('free.toml') ? 'wrangler.free.toml' : 'wrangler.toml') })
    assert.strictEqual(r.ok, true)
    assert.deepStrictEqual(r.ran, ['rollback-worker'])
  })
  check('the rollback workflow and guide state the cron rule', () => {
    const wf = read('.github', 'workflows', 'deploy-rollback.yml')
    assert.ok(/previous_sha/.test(wf) && /-PreviousSha/.test(wf) && /fetch-depth: 0/.test(wf) && /Cron triggers are NOT part of a Worker version/.test(wf))
    assert.ok(/previous_sha/.test(read('docs', 'setup', 'release-setup-guide.md')) && /refuses/.test(read('docs', 'setup', 'release-setup-guide.md')))
  })

  // ---- 6.0.1043: quick row counts on a release that changes no table (RELIABILITY-PLAN 5.5)
  check('quick counts: eight high-water marks in one D1-safe query; the full query is unchanged; the choice fails closed', () => {
    const quick = lib.countsSql(lib.KEY_TABLES, 'rowid')
    assert.ok(!/COUNT\(\*\)/i.test(quick) && !/\b(UNION|INTERSECT|EXCEPT)\b/i.test(quick), 'no table scan, no compound SELECT')
    for (const t of lib.KEY_TABLES) assert.ok(quick.includes(`(SELECT COALESCE(MAX(rowid), 0) FROM ${t}) AS ${t}`), `${t} high-water mark`)
    assert.strictEqual(lib.countsSql(), lib.countsSql(lib.KEY_TABLES, 'full'), 'the default is still the full count')
    const row = Object.fromEntries(lib.KEY_TABLES.map((t, i) => [t, 900 + i]))
    assert.deepStrictEqual(lib.parseCounts([{ results: [row] }]), row, 'the same one-row parser reads both modes')
    assert.strictEqual(lib.commandCatalog.counts('rowid').gate, 'confirm')
    assert.strictEqual(lib.commandCatalog.migrationNames().gate, 'confirm')
    assert.strictEqual(lib.DEFAULT_COUNTS, 'full', 'the default row count is the full one')
    assert.deepStrictEqual(lib.COUNTS_REQUESTS, ['full', 'auto'])
    for (const pending of [0, 1, null, undefined]) assert.strictEqual(lib.chooseCountsMode(undefined, pending), 'full', `no request (waiting=${String(pending)}) must be the full count, even when nothing is waiting`)
    assert.strictEqual(lib.chooseCountsMode('auto', 0), 'rowid', 'the quick count is opt-in')
    for (const unsafe of [1, 12, null, undefined, NaN, -1, '0']) assert.strictEqual(lib.chooseCountsMode('auto', unsafe), 'full', `waiting=${String(unsafe)} must keep the full count`)
    assert.strictEqual(lib.chooseCountsMode('full', 0), 'full', '-Counts full is the old behaviour')
    assert.throws(() => lib.chooseCountsMode('quick', 0), /Unknown counts request/)
    assert.strictEqual(lib.parseArgs(['live', '-Counts', 'FULL']).counts, 'full')
    assert.throws(() => lib.parseArgs(['snapshot', '-Counts', 'none']), /full \(the default\) or auto/)
    assert.strictEqual(lib.parseArgs(['snapshot']).counts, undefined, 'no -Counts means no request, so the default applies')
    assert.strictEqual(lib.parseArgs(['snapshot', '-Counts', 'auto']).counts, 'auto')
    const applied = ['0001_a.sql', '0002_b.sql']
    assert.strictEqual(lib.pendingMigrationCount(applied, ['0001_a.sql', '0002_b.sql', 'README.md']), 0)
    assert.strictEqual(lib.pendingMigrationCount(applied, ['0001_a.sql', '0002_b.sql', '0003_c.sql']), 1)
    assert.strictEqual(lib.pendingMigrationCount([], ['0001_a.sql']), null, 'an empty ledger is unknown, not nothing waiting')
    assert.strictEqual(lib.pendingMigrationCount(null, ['0001_a.sql']), null)
  })

  check('quick counts stay a meaningful before/after: growth warns, a vanished tail or an unexplained table fails, equal passes', () => {
    const pre = Object.fromEntries(lib.KEY_TABLES.map((t, i) => [t, 5000 + i]))
    assert.ok(lib.compareCounts(pre, { ...pre }, new Set(), 'rowid').ok)
    const sold = lib.compareCounts(pre, { ...pre, sales: pre.sales + 3, sale_items: pre.sale_items + 8, inventory_movements: pre.inventory_movements + 8 }, new Set(), 'rowid')
    assert.ok(sold.ok && sold.warnings.length === 3 && sold.warnings.every((w) => w.verdict === 'grew-live-traffic'), 'the shop kept selling during the release')
    const tail = lib.compareCounts(pre, { ...pre, inventory_movements: pre.inventory_movements - 40 }, new Set(), 'rowid')
    assert.ok(!tail.ok && tail.failed[0].table === 'inventory_movements', 'the newest movements are gone')
    const catalog = lib.compareCounts(pre, { ...pre, products: pre.products + 1 }, new Set(), 'rowid')
    assert.ok(!catalog.ok && catalog.failed[0].table === 'products', 'a new product with no migration is unexplained')
    assert.strictEqual(sold.mode, 'rowid')
    assert.strictEqual(lib.compareCounts(pre, pre).mode, 'full', 'the mode defaults to the old comparison')
  })

  check('the quick count is not a loss check, which is why it is opt-in: deleted middle rows pass it and fail the full count', () => {
    // Ten middle inventory_movements deleted by the Worker (undo, a dated stock count, a merge), then one item sold. AUTOINCREMENT never
    // reuses an id, so the highest id still rises. The full count sees 50 -> 41; the high-water mark sees 50 -> 51.
    const base = Object.fromEntries(lib.KEY_TABLES.map((t) => [t, 50]))
    const full = lib.compareCounts(base, { ...base, inventory_movements: 41, sales: 51 }, new Set(), 'full')
    assert.ok(!full.ok && full.failed.some((r) => r.table === 'inventory_movements' && r.verdict === 'UNEXPECTED'), 'COUNT(*) fails the release')
    const quick = lib.compareCounts(base, { ...base, inventory_movements: 51, sales: 51 }, new Set(), 'rowid')
    assert.ok(quick.ok && quick.warnings.some((r) => r.table === 'inventory_movements' && r.verdict === 'grew-live-traffic'), 'the high-water mark passes the same release')
    assert.strictEqual(lib.countChange({ pre: 50, post: 53 }, { ci: true, mode: 'rowid' }), '+3 ids', 'a high-water change is a number of ids, not rows')
    assert.strictEqual(lib.countChange({ pre: 50, post: 51 }, { ci: true, mode: 'rowid' }), '+1 id')
    assert.strictEqual(lib.countChange({ pre: 50, post: 53 }, { ci: true }), '+3 rows')
    assert.strictEqual(lib.countChange({ pre: 50, post: 41 }, { ci: true }), '-9 rows')
  })

  check('deploy.yml cannot ask for the quick count, so CI runs the default, which is the full count', () => {
    const y = read('.github', 'workflows', 'deploy.yml')
    assert.ok(!/-Counts/i.test(y), 'deploy.yml passes no -Counts')
    const release = read('ops', 'scripts', 'deploy-kit', 'release.cjs')
    assert.ok(release.includes('const requested = ctx.args.counts || lib.DEFAULT_COUNTS'), 'the snapshot step falls back to the library default')
    assert.ok(!/ctx\.args\.counts \|\| 'auto'/.test(release), 'no hard-coded auto default')
  })

  // The stub answers each counts command by what its SQL asks for, so a step that sends the wrong mode reads the wrong numbers.
  const HIGH = Object.fromEntries(lib.KEY_TABLES.map((t, i) => [t, 70000 + i]))
  const FULL_COUNT = Object.fromEntries(lib.KEY_TABLES.map((t, i) => [t, 3000 + i]))
  const countsStub = (post = {}, seen = []) => async (spec, _c, approval) => {
    lib.assertApproved(spec, approval)
    if (spec.id === 'counts') {
      const sql = spec.args[spec.args.indexOf('--command') + 1]
      seen.push(/MAX\(rowid\)/.test(sql) ? 'rowid' : 'full')
      return { code: 0, out: JSON.stringify([{ results: [{ ...(/MAX\(rowid\)/.test(sql) ? HIGH : FULL_COUNT), ...post }], success: true }]) }
    }
    if (spec.id === 'deployments-status') return { code: 0, out: JSON.stringify({ id: 'dddddddd-0000-4000-8000-000000000009', versions: [{ version_id: V_PUBLISHED, percentage: 100 }] }) }
    throw new Error(`unexpected command ${spec.id}`)
  }
  const liveWith = (snapshot, migrations, post, seen) => {
    const ctx = { ci: true, dryRun: false, sha: SHA, subject: 'test', site: 'https://site.invalid', plan: 'paid', ciConfirmWord: 'DEPLOY', recordDir: '', args: {},
      state: { deploy: { versionId: V_PUBLISHED }, snapshot: { previousVersionId: V_BEFORE, ...snapshot }, ...(migrations ? { migrations } : {}) } }
    return withStubs({ httpGet: async () => CHALLENGE, runSpec: countsStub(post, seen) }, () => COMMANDS.live(ctx))
  }

  await checkAsync('live step reads the SAME mode the snapshot recorded, and a quick snapshot compares high-water marks', async () => {
    const seen = []
    const quick = await liveWith({ preCounts: HIGH, countsMode: 'rowid' }, null, {}, seen)
    assert.strictEqual(quick.result, true)
    assert.deepStrictEqual(seen, ['rowid'])
    assert.match(quick.summary, /Row counts \(quick/)
    const tail = await liveWith({ preCounts: HIGH, countsMode: 'rowid' }, null, { inventory_movements: HIGH.inventory_movements - 40 }, [])
    assert.strictEqual(tail.result, false, 'the newest movements vanished')
    assert.match(tail.text, /inventory_movements/)
    const grew = await liveWith({ preCounts: HIGH, countsMode: 'rowid' }, null, { sales: HIGH.sales + 2 }, [])
    assert.strictEqual(grew.result, true, 'sales kept coming in: a warning, not a failure')
    const seenOld = []
    const old = await liveWith({ preCounts: FULL_COUNT }, null, {}, seenOld)
    assert.strictEqual(old.result, true)
    assert.deepStrictEqual(seenOld, ['full'], 'a snapshot with no recorded mode (an older state file) is read in full')
  })

  await checkAsync('a quick before-count followed by applied database updates is a PROBLEM, never a pass', async () => {
    const applied = await liveWith({ preCounts: HIGH, countsMode: 'rowid' }, { pending: { 'business-os': ['0300_x.sql'] }, appliedAt: '2026-11-02T00:00:00Z', touchedTables: [] }, {}, [])
    assert.strictEqual(applied.result, false)
    assert.match(applied.text, /quick one/)
    const full = await liveWith({ preCounts: FULL_COUNT, countsMode: 'full' }, { pending: { 'business-os': ['0300_x.sql'] }, appliedAt: '2026-11-02T00:00:00Z', touchedTables: ['products'] }, { products: FULL_COUNT.products }, [])
    assert.strictEqual(full.result, true, 'a full before-count is what a release with updates is meant to keep')
  })

  await checkAsync('the snapshot step chooses the mode from the waiting updates: none -> quick, some or unreadable or -Counts full -> full', async () => {
    const run = async ({ args = {}, ledger, migrations }) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-quick-counts-'))
      fs.mkdirSync(path.join(dir, 'cloudflare', 'migrations'), { recursive: true })
      for (const name of migrations) fs.writeFileSync(path.join(dir, 'cloudflare', 'migrations', name), '-- fixture\n')
      const seen = []
      const asked = []
      const ctx = { sha: SHA, args, ci: true, dryRun: false, releaseDir: dir, recordDir: dir, plan: 'paid', ciConfirmWord: 'DEPLOY', state: {} }
      const out = await withStubs({
        runSpec: async (spec, _c, approval) => {
          lib.assertApproved(spec, approval)
          if (spec.id.startsWith('time-travel-info:')) return { code: 0, out: JSON.stringify({ bookmark: '00000001-00000002-00000003-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }) }
          if (spec.id === 'deployments-status') return { code: 0, out: JSON.stringify({ id: 'dddddddd-0000-4000-8000-000000000009', versions: [{ version_id: V_BEFORE, percentage: 100 }] }) }
          asked.push(spec.id)
          if (spec.id === 'migration-names') return ledger === 'fail' ? { code: 1, out: 'no such table: d1_migrations' } : { code: 0, out: JSON.stringify([{ results: ledger.map((name) => ({ name })), success: true }]) }
          return countsStub({}, seen)(spec, _c, approval)
        },
      }, () => COMMANDS.snapshot(ctx))
      fs.rmSync(dir, { recursive: true, force: true })
      return { ...out, seen, asked, snapshot: ctx.state.snapshot }
    }
    const applied = ['0001_a.sql', '0002_b.sql']
    // THE DEFAULT: no -Counts at all. Nothing waiting and a readable ledger, and still the full count (and no ledger read at all).
    const defaulted = await run({ ledger: applied, migrations: applied })
    assert.deepStrictEqual([defaulted.seen, defaulted.snapshot.countsMode], [['full'], 'full'], 'no -Counts -> the full count, even with nothing waiting')
    assert.ok(!defaulted.asked.includes('migration-names'), 'the default needs no migration-ledger read')
    assert.match(defaulted.text, /full \(every table counted: the default\)/)
    const waiting = await run({ args: { counts: 'auto' }, ledger: ['0001_a.sql'], migrations: ['0001_a.sql', '0002_b.sql'] })
    assert.deepStrictEqual([waiting.seen, waiting.snapshot.countsMode], [['full'], 'full'], '-Counts auto, one update waiting -> full')
    const none = await run({ args: { counts: 'auto' }, ledger: applied, migrations: applied })
    assert.deepStrictEqual([none.seen, none.snapshot.countsMode], [['rowid'], 'rowid'], '-Counts auto, nothing waiting -> quick')
    assert.match(none.text, /as asked with -Counts auto/)
    assert.match(none.text, /A deleted row is NOT seen/)
    const unreadable = await run({ args: { counts: 'auto' }, ledger: 'fail', migrations: ['0001_a.sql'] })
    assert.deepStrictEqual([unreadable.seen, unreadable.snapshot.countsMode], [['full'], 'full'], '-Counts auto with an unreadable ledger keeps the full count')
    const forced = await run({ args: { counts: 'full' }, ledger: ['0001_a.sql'], migrations: ['0001_a.sql'] })
    assert.deepStrictEqual([forced.seen, forced.snapshot.countsMode], [['full'], 'full'], '-Counts full ignores the ledger')
    assert.ok(!forced.asked.includes('migration-names'))
  })

  // The kit reports some failed starts as a plain step failure, so the guard's own list is checked too.
  check('nothing above tried to start a real tool', () => assert.deepStrictEqual(guard.blocked, []))

  if (process.exitCode) {
    console.error(`test-deploy-kit-pure: FAILED (${passed} passed)`)
  } else {
    console.log(`test-deploy-kit-pure: ${passed} checks passed`)
  }
})()
