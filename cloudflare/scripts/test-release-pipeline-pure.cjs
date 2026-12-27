const fs = require('node:fs')
const path = require('node:path')

const root = path.resolve(__dirname, '..', '..')
const full = fs.readFileSync(path.join(root, 'ops', 'scripts', 'powershell', 'full-automation.ps1'), 'utf8')
const verify = fs.readFileSync(path.join(root, 'ops', 'scripts', 'powershell', 'verify-local.ps1'), 'utf8')
const bat = fs.readFileSync(path.join(root, 'run', 'full-automation.bat'), 'utf8')
const frontendPackage = JSON.parse(fs.readFileSync(path.join(root, 'frontend', 'package.json'), 'utf8'))
const frontendLock = JSON.parse(fs.readFileSync(path.join(root, 'frontend', 'package-lock.json'), 'utf8'))

let failed = 0
function test(name, fn) {
  try {
    fn()
    console.log(`PASS ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}`)
    console.error(error)
  }
}
function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function indexOrFail(text, needle) {
  const index = text.indexOf(needle)
  assert(index >= 0, `missing release step: ${needle}`)
  return index
}

test('fresh frontend install has a compatible ZXing peer pair', () => {
  // 6.0.922: @zxing/browser is used by tests only, so it is a devDependency; the shipped scanner imports @zxing/library.
  const browserSpec = frontendPackage.devDependencies?.['@zxing/browser']
  assert(frontendPackage.dependencies?.['@zxing/browser'] === undefined, '@zxing/browser must not be a runtime dependency')
  const librarySpec = frontendPackage.dependencies?.['@zxing/library']
  const lockedBrowser = frontendLock.packages?.['node_modules/@zxing/browser']
  const lockedLibrary = frontendLock.packages?.['node_modules/@zxing/library']
  assert(browserSpec === '0.2.0', `@zxing/browser must stay pinned to the 0.22-compatible release; got ${browserSpec}`)
  assert(librarySpec === '^0.22.0', `@zxing/library manifest drifted; got ${librarySpec}`)
  assert(lockedBrowser?.version === '0.2.0', `lockfile browser version drifted; got ${lockedBrowser?.version}`)
  assert(lockedBrowser?.peerDependencies?.['@zxing/library'] === '^0.22.0', 'locked browser peer range must accept library 0.22.x')
  assert(lockedLibrary?.version === '0.22.0', `lockfile library version drifted; got ${lockedLibrary?.version}`)
})

test('release scripts reject unsupported Node runtimes before install/deploy', () => {
  assert(full.includes('Check Node.js runtime (24+)'), 'full automation must preflight Node 24+')
  assert(verify.includes('Check Node.js runtime (24+)'), 'local verifier must preflight Node 24+')
  assert(full.includes('$nodeMajor -lt 24'), 'full automation must enforce the frontend Node engine')
  assert(verify.includes('$nodeMajor -lt 24'), 'local verifier must enforce the frontend Node engine')
})

test('full automation blocks remote work behind local regression verification', () => {
  const verifyIndex = indexOrFail(full, 'Pre-deploy verification (typechecks + regression tests)')
  const mainMigrationIndex = indexOrFail(full, 'npm run migrate:remote')
  assert(verifyIndex < mainMigrationIndex, 'local verification must happen before any remote D1 migration')
  assert(full.includes("$env:BUSINESS_OS_SKIP_INSTALL = '1'"), 'child verifier should reuse the dependency install')
  assert(full.includes("$env:BUSINESS_OS_SKIP_BUILD = '1'"), 'child verifier should leave the one production build to the parent')
})

test('full automation migrates both production D1 databases before deploy', () => {
  const mainMigrationIndex = indexOrFail(full, 'npm run migrate:remote')
  const importMigrationIndex = indexOrFail(full, 'npm run migrate:import:remote')
  // The deploy STEP, not the first mention of the script name. The file's
  // header now documents -Plan free|paid by naming `npm run deploy` and
  // `npm run deploy:free`, and that comment sits above the migration steps --
  // a bare indexOf('npm run deploy') finds it and reads the pipeline as
  // "deploy runs before the migrations". Anchor on the Invoke-Step line, then
  // pin the plan switch inside it so NEITHER branch can drift ahead of a
  // migration: a free release must migrate both databases too.
  const deployIndex = indexOrFail(full, 'Invoke-Step "wrangler deploy')
  const planSwitchIndex = indexOrFail(full, "if ($Plan -eq 'free') { npm run deploy:free } else { npm run deploy }")
  assert(mainMigrationIndex < importMigrationIndex, 'operational DB migration should run before import staging migration')
  assert(importMigrationIndex < deployIndex, 'both D1 migrations must finish before Worker deployment')
  assert(deployIndex < planSwitchIndex, 'the plan switch must live inside the deploy step')
  assert(importMigrationIndex < planSwitchIndex, 'a free-plan deploy must migrate both databases first as well')
})

test('local verifier can run TypeScript tests on Node 22 and newer', () => {
  assert(verify.includes('node --experimental-strip-types $file.FullName'), 'frontend .ts tests need explicit type stripping for Node 22.x compatibility')
})

test('batch wrapper propagates PowerShell release failures', () => {
  assert(bat.includes('set "EXIT_CODE=%ERRORLEVEL%"'), 'batch wrapper must capture the PowerShell exit code')
  assert(bat.includes('exit /b %EXIT_CODE%'), 'batch wrapper must return the captured exit code')
})

// A secret of the whole repository is given to any workflow on any branch; one of the environment waits for the owner's approval.
test('the Cloudflare key belongs to an environment, in the guide and in every workflow that uses it', () => {
  const root = path.resolve(__dirname, '..', '..')
  const guide = fs.readFileSync(path.join(root, 'docs/setup/release-setup-guide.md'), 'utf8')
  assert(!/new repository secret/i.test(guide), 'the guide never says to make a repository secret')
  assert(/\*\*Environment secrets\*\*[\s\S]{0,120}CLOUDFLARE_API_TOKEN/.test(guide), 'the guide puts the key under Environment secrets')
  const folder = path.join(root, '.github/workflows')
  let using = 0
  for (const file of fs.readdirSync(folder).filter((name) => /\.ya?ml$/.test(name))) {
    const jobs = fs.readFileSync(path.join(folder, file), 'utf8').replace(/\r\n/g, '\n').split(/^jobs:$/m).pop().split(/(?=\n  [\w-]+:\n)/)
    for (const job of jobs) {
      if (!/secrets\.\w*CLOUDFLARE_API_TOKEN/.test(job)) continue
      using += 1
      assert(/\n    environment:/.test(job), `${file}: the job ${/\n  ([\w-]+):/.exec(job)?.[1]} uses the key without an environment`)
    }
  }
  assert(using > 5, `the jobs that use the key were found (${using})`)
})

if (failed) {
  console.error(`\n${failed} release-pipeline test(s) failed`)
  process.exit(1)
}
console.log('\nAll release-pipeline checks passed')
