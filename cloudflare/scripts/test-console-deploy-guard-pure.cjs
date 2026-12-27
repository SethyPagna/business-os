// The console deploy guard and workflow, against a fake Cloudflare API (no network).
// Run: node scripts/test-console-deploy-guard-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { pathToFileURL } = require('node:url')
const { runGuards } = require('./workflow-main-check.cjs')

const ROOT = path.join(__dirname, '..', '..')
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8').replace(/\r\n/g, '\n')
const ID = '12345678-1234-1234-1234-123456789abc'
const ENV = { CLOUDFLARE_API_TOKEN: 'fake-token-for-test', CLOUDFLARE_ACCOUNT_ID: 'fake-account' }

let failed = 0
const queue = []
const check = (name, fn) => queue.push({ name, fn })

function fakeCloud({ worker = false, marker = 'flexos-console', databases = [{ name: 'flexos-console', uuid: ID }], secrets = [], secretStatus = 200, subdomain = 'khshop', tables = [], queryStatus = 200 } = {}) {
  const calls = []
  const answer = (status, body) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method || 'GET', body: options.body })
    const u = String(url)
    if (u.endsWith('/workers/subdomain')) return answer(200, { result: { subdomain } })
    if (u.endsWith(`/d1/database/${ID}/query`)) return answer(queryStatus, { success: queryStatus === 200, result: [{ success: true, results: tables.map((name) => ({ name })) }] })
    if (u.endsWith('/settings')) return worker ? answer(200, {}) : answer(404, { errors: [{ code: 10007 }] })
    if (u.includes('/d1/database')) return answer(200, { result: databases })
    if (u.endsWith('/secrets') && options.method === 'PUT') return answer(200, {})
    if (u.endsWith('/secrets')) return answer(secretStatus, { result: secrets.map((name) => ({ name })) })
    if (u.endsWith('/console-id.txt')) return answer(200, marker)
    return answer(500, '')
  }
  return { fetchImpl, calls }
}

// The guard with one rule broken, to prove the scenario notices.
async function brokenGuard(find, replace) {
  const source = read('ops', 'scripts', 'console-deploy-guard.mjs')
    .replace(/fileURLToPath\(new URL\('[^']+', import\.meta\.url\)\)/, "'unused'")
  assert.ok(source.includes(find), `mutant text not found: ${find}`)
  return import('data:text/javascript;base64,' + Buffer.from(source.split(find).join(replace)).toString('base64'))
}

async function main() {
  const real = await import(pathToFileURL(path.join(ROOT, 'ops', 'scripts', 'console-deploy-guard.mjs')).href)
  const config = read('cloudflare', 'console', 'wrangler.toml')
  const quiet = () => {}
  let guard = real
  const mutant = (name, find, replace, scenario) => check(`red when ${name}`, async () => {
    guard = await brokenGuard(find, replace)
    try {
      await scenario()
    } catch (error) {
      if (!(error instanceof assert.AssertionError)) throw error
      return
    } finally {
      guard = real
    }
    assert.fail('the scenario still passed with the guard broken')
  })
  const scenarios = {}
  const guarded = (name, fn) => { scenarios[name] = fn; check(name, fn) }

  check('the committed config is the console alone', () => {
    assert.deepEqual(guard.configProblems(config), [])
  })

  guarded('any other name, route, cron, binding or account is refused', () => {
    const bad = [
      config.replace('name = "flexos-console"', 'name = "business-os"'),
      config.replace('database_name = "flexos-console"', 'database_name = "business-os"'),
      config.replace('directory = "./public"', 'directory = "../../frontend/dist"'),
      config.replace('main = "src/index.ts"', 'main = "../src/index.ts"'),
      config.replace('workers_dev = true', 'workers_dev = true\nroutes = ["shop.example.com/*"]'),
      config.replace('workers_dev = true', 'workers_dev = true\naccount_id = "abc"'),
      `${config}\n[triggers]\ncrons = ["* * * * *"]\n`,
      `${config}\n[[r2_buckets]]\nbinding = "ASSETS2"\nbucket_name = "x"\n`,
      `${config}\n[[d1_databases]]\nbinding = "DB2"\ndatabase_name = "other"\n`,
      `${config}\n[env.production]\nname = "business-os"\n`,
      config.replace('binding = "DB"\n', ''),
    ]
    for (const text of bad) {
      assert.notEqual(text, config)
      assert.ok(guard.configProblems(text).length > 0, text.slice(-200))
    }
  })

  const before = async (cloud, text = config) => {
    let written = null
    const code = await guard.runBefore(ENV, { fetch: cloud.fetchImpl, log: quiet, readConfig: () => written ?? text, writeConfig: (t) => { written = t } })
    return { code, written }
  }

  const SHOP_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
  const idLine = `database_id = "${guard.PLACEHOLDER_ID}"`
  guarded('before: only the placeholder or the looked-up id may be the database, comments do not count', async () => {
    assert.ok(config.includes(idLine))
    for (const text of [
      config.replace(idLine, `# ${idLine}\ndatabase_id = "${SHOP_ID}"`),
      config.replace(idLine, `# database_id = "${ID}"\ndatabase_id = "${SHOP_ID}"`),
      config.replace(idLine, `database_id = "${SHOP_ID}"`),
      config.replace(idLine, `database_id = "${SHOP_ID}" # ${idLine}`),
    ]) {
      await assert.rejects(before(fakeCloud(), text), /names another database id/, text.slice(-300))
    }
    const { written } = await before(fakeCloud(), config.replace(idLine, `# was ${idLine}\n${idLine}`))
    assert.ok(written.includes(`\ndatabase_id = "${ID}"`) && written.includes(`# was ${idLine}`))
  })

  check('before: first deploy writes the database id and changes nothing in the account', async () => {
    const cloud = fakeCloud()
    const { code, written } = await before(cloud)
    assert.equal(code, 0)
    assert.ok(written.includes(`database_id = "${ID}"`) && !written.includes(guard.PLACEHOLDER_ID))
    for (const c of cloud.calls) assert.ok(c.method === 'GET' || (c.url.endsWith('/query') && /^SELECT /.test(JSON.parse(c.body).sql)), c.url)
  })

  const migrationTables = () => [...fs.readdirSync(path.join(ROOT, 'cloudflare', 'console', 'migrations'))
    .map((f) => read('cloudflare', 'console', 'migrations', f)).join('\n').matchAll(/CREATE TABLE (\w+)/g)].map((m) => m[1])

  // A workers.dev subdomain belongs to exactly one Cloudflare account, so comparing it tells the accounts apart whatever the
  // secrets hold: GitHub falls back to a repository-level secret when the environment lacks one, and says nothing about it.
  guarded('another account is refused in every step, whether the Worker exists or not; nothing else is asked', async () => {
    for (const worker of [false, true]) {
      for (const step of ['before', 'secrets', 'after']) for (const subdomain of ['someone-else', 'khshop-2', 'KHSHOP', 'my-khshop']) {
        const cloud = fakeCloud({ worker, subdomain })
        const run = { before: () => before(cloud), secrets: () => guard.runSecrets(ENV, { fetch: cloud.fetchImpl, log: quiet }), after: () => guard.runAfter(ENV, { fetch: cloud.fetchImpl, log: quiet, sleep: async () => {}, tries: 1 }) }[step]
        await assert.rejects(run(), /is not the console's account/, step)
        assert.deepEqual(cloud.calls.map((c) => c.url.split('fake-account')[1]), ['/workers/subdomain'], step)
      }
    }
  })

  guarded('a missing or empty Cloudflare name stops every step before the config is read or anything is asked', async () => {
    for (const env of [{}, { CLOUDFLARE_API_TOKEN: 'x' }, { CLOUDFLARE_ACCOUNT_ID: 'x' }, { ...ENV, CLOUDFLARE_API_TOKEN: '' }, { ...ENV, CLOUDFLARE_ACCOUNT_ID: '' }]) {
      for (const step of ['runBefore', 'runSecrets', 'runAfter']) {
        const cloud = fakeCloud()
        let reads = 0
        // A config that would be refused too: the missing name has to be the first thing said.
        const options = { fetch: cloud.fetchImpl, log: quiet, readConfig: () => { reads += 1; return 'name = "other"' }, writeConfig: () => assert.fail('nothing may be written') }
        await assert.rejects(guard[step](env, options), /CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID must be set/, step)
        assert.deepEqual([cloud.calls.length, reads], [0, 0], step)
      }
    }
  })

  guarded('before: only an empty database or the console\'s own is accepted', async () => {
    const own = [...migrationTables(), 'd1_migrations', '_cf_KV', 'sqlite_sequence']
    assert.ok(own.includes('owner_account'))
    assert.equal((await before(fakeCloud({ tables: ['_cf_KV'] }))).code, 0)
    assert.equal((await before(fakeCloud({ tables: own }))).code, 0)
    for (const tables of [['sales', 'products'], [...own, 'sales'], ['owner_account'], ['notes']]) {
      await assert.rejects(before(fakeCloud({ tables })), /holds other data/, tables.join())
    }
    await assert.rejects(before(fakeCloud({ queryStatus: 500 })), /Could not read the tables/)
  })

  check('the guard knows every table the console migrations make', () => {
    assert.deepEqual([...guard.CONSOLE_TABLES].sort(), migrationTables().sort())
  })

  guarded('before: a foreign Worker of that name, a missing database or a bad config stops the run', async () => {
    await assert.rejects(before(fakeCloud({ worker: true, marker: 'something-else' })), /does not answer as the console/)
    await assert.rejects(before(fakeCloud({ databases: [] })), /Create one empty D1 database/)
    await assert.rejects(before(fakeCloud({ databases: [{ name: 'flexos-console-old', uuid: ID }] })), /Create one empty D1 database/)
    await assert.rejects(before(fakeCloud(), config.replace('name = "flexos-console"', 'name = "business-os"')), /not the console/)
    assert.equal((await before(fakeCloud({ worker: true }))).code, 0)
  })

  guarded('secrets: only missing ones are made, none replaced, none printed', async () => {
    const lines = []
    const cloud = fakeCloud({ secrets: ['PASSWORD_PEPPER'] })
    await guard.runSecrets(ENV, { fetch: cloud.fetchImpl, log: (l) => lines.push(l) })
    const puts = cloud.calls.filter((c) => c.method === 'PUT').map((c) => JSON.parse(c.body))
    assert.deepEqual(puts.map((p) => p.name), ['APP_ENCRYPTION_KEY'])
    assert.match(puts[0].text, /^[0-9a-f]{64}$/)
    assert.ok(!lines.join('\n').includes(puts[0].text))
    const full = fakeCloud({ secrets: ['PASSWORD_PEPPER', 'APP_ENCRYPTION_KEY'] })
    await guard.runSecrets(ENV, { fetch: full.fetchImpl, log: quiet })
    assert.equal(full.calls.filter((c) => c.method === 'PUT').length, 0)
  })

  guarded('secrets: an unreadable list sets nothing', async () => {
    const cloud = fakeCloud({ secretStatus: 500 })
    await assert.rejects(guard.runSecrets(ENV, { fetch: cloud.fetchImpl, log: quiet }), /Could not list the secrets/)
    assert.equal(cloud.calls.filter((c) => c.method === 'PUT').length, 0)
  })

  check('the guard checks the config file it is given', () => {
    // Made-up values: the config is refused before anything is asked with them.
    const env = { ...process.env, ...ENV }
    const run = spawnSync(process.execPath, [path.join(ROOT, 'ops', 'scripts', 'console-deploy-guard.mjs'), 'before', path.join(ROOT, 'cloudflare', 'wrangler.toml')], { env, encoding: 'utf8' })
    assert.equal(run.status, 1)
    assert.match(run.stderr, /not the console's own/)
  })

  const workflowText = read('.github', 'workflows', 'console-deploy.yml')
  const deployJob = (yml) => yml.slice(yml.indexOf('\n  deploy:\n'))
  const workflow = (yml) => {
    const on = yml.slice(yml.indexOf('\non:\n'), yml.indexOf('\npermissions:'))
    assert.ok(on.includes('workflow_dispatch:') && !/^ {2}(push|pull_request|schedule):/m.test(on))
    // Nothing to choose: the run deploys the commit of main it was started from.
    assert.ok(!on.includes('ref:') && !yml.includes('inputs.ref'), 'no ref can be chosen')
    assert.ok(yml.includes('environment: bm') && yml.includes("'refs/heads/main'") && yml.includes('needs: gate'))
    const wrangler = yml.split('\n').filter((l) => /run: npx wrangler /.test(l))
    assert.equal(wrangler.length, 2)
    for (const line of wrangler) assert.ok(line.includes('--config console/wrangler.toml'), line)
    assert.ok(yml.indexOf('d1 migrations apply') < yml.indexOf('wrangler deploy'))
    assert.ok(yml.indexOf('guard.mjs before') < yml.indexOf('d1 migrations apply'))
    assert.ok(!/SETUP_CODE:|secrets\.SETUP_CODE|secret put/.test(yml))
    assert.equal(yml.split('actions/checkout@').length, 2, 'one checkout')
    assert.match(yml, /uses: actions\/checkout@v4\n {8}with:\n {10}ref: \$\{\{ github\.sha \}\}\n {10}persist-credentials: false\n/)
    const guardRuns = yml.split('\n').filter((l) => /run:.*console-deploy-guard\.mjs/.test(l))
    assert.equal(guardRuns.length, 3)
    assert.ok(guardRuns[0].includes('node ops/scripts/console-deploy-guard.mjs before cloudflare/console/wrangler.toml'))
  }
  check('the workflow is manual, protected, from main, always names the console config and migrates first', () => workflow(workflowText))
  // The account the guard looked at is the account wrangler writes to, and no step goes on after a refusal.
  const oneAccount = (yml) => {
    const steps = deployJob(yml).split(/\n {6}- name: /).filter((s) => /console-deploy-guard|npx wrangler/.test(s))
    assert.equal(steps.length, 5)
    for (const s of steps) {
      assert.match(s, /CLOUDFLARE_API_TOKEN: \$\{\{ secrets\.CLOUDFLARE_API_TOKEN \}\}\n/)
      assert.match(s, /CLOUDFLARE_ACCOUNT_ID: \$\{\{ secrets\.CLOUDFLARE_ACCOUNT_ID \}\}\n/)
      assert.doesNotMatch(s, /\n {8}if:|continue-on-error|\|\||;|&/)
    }
    assert.doesNotMatch(yml, /continue-on-error/)
  }
  check('every guard and wrangler step takes the same two names, and none is skipped or forgiven', () => oneAccount(workflowText))
  for (const [name, find, put] of [
    ['the migrations go to another account', /(run: npx wrangler d1)/, null],
    ['the deploy goes to another account', /(run: npx wrangler deploy)/, null],
    ['the guard may fail', /(\n {8}run: node ops\/scripts\/console-deploy-guard\.mjs before)/, '\n        continue-on-error: true$1'],
    ['the guard\'s answer is dropped', /(console-deploy-guard\.mjs before [^\n]*)/, '$1 || true'],
    ['the deploy runs after a refusal', /(\n {8}run: npx wrangler deploy)/, '\n        if: always()$1'],
  ]) {
    check(`red when ${name}`, () => {
      const at = workflowText.search(find)
      assert.ok(at > 0)
      const changed = put ? workflowText.replace(find, put) : (() => {
        const steps = workflowText.split('\n      - name: ')
        const i = steps.findIndex((s) => find.test(s))
        steps[i] = steps[i].replace('secrets.CLOUDFLARE_ACCOUNT_ID', 'secrets.OTHER_ACCOUNT_ID')
        return steps.join('\n      - name: ')
      })()
      assert.notEqual(changed, workflowText)
      assert.throws(() => oneAccount(changed), assert.AssertionError)
    })
  }
  guarded('a refusal after the deploy does not say that nothing was changed', async () => {
    for (const run of [(c) => guard.runSecrets(ENV, { fetch: c.fetchImpl, log: () => {} }), (c) => guard.runAfter(ENV, { fetch: c.fetchImpl, log: () => {}, sleep: async () => {}, tries: 1 })]) {
      await assert.rejects(run(fakeCloud({ worker: true, subdomain: 'someone-else' })), (e) => /is not the console's account/.test(e.message) && !/Nothing was changed/.test(e.message))
    }
  })
  // What no line of the workflow can enforce, because an edited copy on a branch would drop it.
  check('the workflow tells the owner what only GitHub and the deployed Worker can settle', () => {
    const notes = workflowText.split('\nname:')[0]
    assert.ok(/Environments, bm[^.]*limited to (the branch )?main/.test(notes.replace(/\n# /g, ' ')), 'the environment rule')
    assert.ok(/processor time/.test(notes) && /10 ms/.test(notes), 'the processor time measurement')
  })
  const gateJob = (yml) => yml.slice(yml.indexOf('\n  gate:\n'), yml.indexOf('\n  deploy:\n'))
  // "Re-run failed jobs" repeats the deploy job without the gate, so each job asks for itself.
  const noRerun = (yml) => {
    for (const job of [gateJob(yml), deployJob(yml)]) {
      assert.equal(runGuards(job, 'tip').passed, true)
      assert.equal(runGuards(job, 'tip', { attempt: 2 }).passed, false, 'a re-run is refused')
      assert.ok(job.indexOf('Start a new run') > 0 && job.indexOf('Start a new run') < job.indexOf('\n      - name: ', job.indexOf('- name: ') + 1), 'it is the first step')
    }
  }
  check('a re-run of an old run is refused by the gate and again by the deploy job', () => noRerun(workflowText))
  const onlyTip = (yml) => {
    for (const state of ['moved', 'unreachable']) assert.equal(runGuards(deployJob(yml), state).passed, false, state)
    for (const state of ['branch', 'tag']) {
      const run = runGuards(deployJob(yml), state)
      assert.ok(!run.passed || run.onTip, `a commit that is not on main got through (${state})`)
    }
  }
  check('only the current tip of main is deployed, asked of the live repository', () => onlyTip(workflowText))
  for (const [name, find, replace, scenario] of [
    ['the re-run check is gone', /"\$RUN_ATTEMPT" != "1"/g, '"$RUN_ATTEMPT" = "x"', noRerun],
    ['the tip is not compared', /"\$\(git rev-parse HEAD\)" != "\$tip"/, '"x" = "y"', onlyTip],
    ['the event\'s commit is compared instead of the live tip', /tip="\$\([^\n]*/, 'tip="${{ github.sha }}"', onlyTip],
  ]) {
    check(`red when ${name}`, () => {
      const changed = workflowText.replace(find, replace)
      assert.notEqual(changed, workflowText)
      assert.throws(() => scenario(changed), assert.AssertionError)
    })
  }
  for (const [name, find, replace] of [
    ['the config flag is dropped from the deploy', 'wrangler deploy --config console/wrangler.toml', 'wrangler deploy'],
    ['the main branch is not required', "'refs/heads/main'", "'refs/heads/x'"],
    ['a push would deploy', '  workflow_dispatch:\n', '  push:\n  workflow_dispatch:\n'],
    ['a chosen ref is checked out', 'ref: ${{ github.sha }}', 'ref: ${{ inputs.ref }}'],
  ]) {
    check(`red when ${name}`, () => {
      assert.ok(workflowText.includes(find))
      assert.throws(() => workflow(workflowText.replace(find, replace)), assert.AssertionError)
    })
  }

  mutant('unknown config keys are let through', 'problems.push(`${table || \'top level\'}: "${line}" is not allowed`)', '', scenarios['any other name, route, cron, binding or account is refused'])
  mutant('the marker of a same-named Worker is not checked', 'if (marker !== MARKER) throw', 'if (false) throw', scenarios['before: a foreign Worker of that name, a missing database or a bad config stops the run'])
  mutant('existing secrets are replaced', 'if (have.has(name)) {', 'if (false) {', scenarios['secrets: only missing ones are made, none replaced, none printed'])
  mutant('an unreadable secret list counts as empty', 'if (list.status !== 200 || !Array.isArray(list.json?.result)) throw', 'if (false) throw', scenarios['secrets: an unreadable list sets nothing'])

  mutant('any account is accepted', 'if (sub !== EXPECTED_SUBDOMAIN) throw', 'if (false) throw', scenarios['another account is refused in every step, whether the Worker exists or not; nothing else is asked'])
  mutant('a missing name is not refused', 'if (!token || !account) throw', 'if (false) throw', scenarios['a missing or empty Cloudflare name stops every step before the config is read or anything is asked'])
  mutant('a database with other tables is accepted', 'if (!ownTablesOnly) throw', 'if (false) throw', scenarios['before: only an empty database or the console\'s own is accepted'])

  for (const { name, fn } of queue) {
    try {
      await fn()
      process.stdout.write(`ok   ${name}\n`)
    } catch (error) {
      failed += 1
      process.stdout.write(`FAIL ${name}\n${error && error.stack}\n`)
    }
  }
  process.stdout.write(`${queue.length - failed}/${queue.length} passed\n`)
  process.exitCode = failed ? 1 : 0
}

main()
