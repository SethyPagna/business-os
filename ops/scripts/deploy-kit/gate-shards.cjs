#!/usr/bin/env node
'use strict'
// Splits the gate's test files across parallel runners by their measured time and proves
// afterwards that every file ran exactly once and was green. Used by release.cjs (-Shard i/n)
// and by the "Plan" and "Verdict" jobs of .github/workflows/gate.yml:
//
//   node gate-shards.cjs plan --release <checkout> --sha <40-hex> --shards <n>
//   (prints the parts and hands `shards=[1,...,n]` to the workflow's matrix; fails when a file is in no part or in two)
//   node gate-shards.cjs verdict --release <checkout> --manifests <dir> --shards <n>
//        --sha <40-hex> --kit-commit <40-hex> --input-ref <text> --out <file>
//        --plan-result <r> --static-result <r> --shard-result <r>
//   (r is the job result, `${{ needs.<job>.result }}` in the workflow; the verdict is written only when all three are `success`)
//   node gate-shards.cjs times --manifests <dir> --out gate-times.json
//   (after a finished run: writes the seconds every file took. Only the balance of the parts depends on that table, never which files run)
//
// Each shard builds the app (some safety tests read the built files) and records a digest of
// frontend/dist in its manifest. The verdict requires every shard to agree on that digest and
// carries it, so Deploy can prove the app it publishes is byte for byte the app the tests saw.

const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')
const lib = require('./lib.cjs')

const MANIFEST_NAME = 'gate-shard-manifest.json'
const MANIFEST_VERSION = 3
const VERDICT_VERSION = 3
const FULL_SHA = /^[0-9a-f]{40}$/
const DIGEST = /^[0-9a-f]{64}$/
const BUILD_INFO_FILE = 'business-os-build.json'
const TIMES_FILE = path.join(__dirname, 'gate-times.json')
const LONG_FILE_SECONDS = 600

// vite.config.ts stamps every build with a clock value (Date.now() in the build id, new Date() in
// business-os-build.json), so two builds of one commit never match byte for byte. The gate and Deploy
// builds therefore pin the build id to the commit (gateBuildHash) and the digest ignores the one clock
// field left (builtAt). Every other byte of every file counts.
function gateBuildHash(sha) {
  return crypto.createHash('sha256').update(`business-os-gate-build:${sha}`).digest('hex').slice(0, 16)
}

function digestBytes(rel, bytes) {
  if (rel !== BUILD_INFO_FILE) return bytes
  const info = JSON.parse(bytes.toString('utf8'))
  delete info.builtAt
  return Buffer.from(JSON.stringify(Object.fromEntries(Object.entries(info).sort(([a], [b]) => (a < b ? -1 : 1)))), 'utf8')
}

function distDigest(dir) {
  const files = []
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.isFile()) files.push(path.relative(dir, p).split(path.sep).join('/'))
      else throw new Error(`${p} is not a regular file`)
    }
  }
  walk(dir)
  if (!files.length) throw new Error(`${dir} has no files`)
  const hash = crypto.createHash('sha256')
  for (const rel of files.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) {
    const bytes = digestBytes(rel, fs.readFileSync(path.join(dir, rel)))
    hash.update(`${rel}\0${bytes.length}\0`)
    hash.update(bytes)
  }
  return { digest: hash.digest('hex'), fileCount: files.length }
}

// ------------------------------------------------------------- the split

function readTimes(file = TIMES_FILE) {
  return JSON.parse(fs.readFileSync(file, 'utf8')).seconds
}

function kindOf(file) {
  if (file.startsWith('frontend/')) return /Browser[^/]*$/.test(file) ? 'page-browser' : 'page'
  return /-(native|workerd)\.cjs$/.test(file) ? 'server-native' : 'server'
}

// A file nobody has timed yet counts as the average of its own kind: the kinds differ more than tenfold,
// and a guess of zero would pile every new file onto one part.
const GUESS = { 'server-native': 60, server: 12, 'page-browser': 20, page: 3 }
function secondsOf(times) {
  const sums = {}
  for (const [file, s] of Object.entries(times)) {
    const k = (sums[kindOf(file)] ||= { s: 0, n: 0 })
    k.s += s
    k.n += 1
  }
  return (file) => {
    if (Object.hasOwn(times, file)) return Math.max(1, times[file])
    const k = sums[kindOf(file)]
    return k ? Math.max(1, k.s / k.n) : GUESS[kindOf(file)]
  }
}

function longestFirst(files, times = readTimes()) {
  const seconds = secondsOf(times)
  return [...files].sort((a, b) => seconds(b) - seconds(a) || (a < b ? -1 : a > b ? 1 : 0))
}

function parseShard(text) {
  const m = /^([1-9][0-9]*)\/([1-9][0-9]*)$/.exec(String(text))
  if (!m || Number(m[1]) > Number(m[2])) throw new Error(`-Shard must look like 3/8 (shard 3 of 8), not ${text}`)
  return { index: Number(m[1]), count: Number(m[2]) }
}

// Longest file first, each to the part with the least work so far. Every job of a run works this out again
// from the same commit and the same kit, so all of them get the same answer without passing it around.
function splitFiles(files, count, times = readTimes()) {
  const seconds = secondsOf(times)
  const parts = Array.from({ length: count }, () => ({ files: [], load: 0 }))
  for (const file of longestFirst(files, times)) {
    const lightest = parts.reduce((best, p) => (p.load < best.load ? p : best))
    lightest.files.push(file)
    lightest.load += seconds(file)
  }
  const split = parts.map((p) => p.files.sort())
  const problems = checkSplit(files, split)
  if (problems.length) throw new Error(`the split is wrong: ${problems.join('; ')}`)
  return split
}

function checkSplit(files, parts) {
  const holders = new Map([...files].map((f) => [f, 0]))
  const problems = []
  if (!holders.size) problems.push('there are no test files to split')
  if (holders.size !== [...files].length) problems.push('the list of test files names a file twice')
  for (const file of parts.flat()) {
    if (!holders.has(file)) problems.push(`${file} is in a part but is no test file of this commit`)
    else holders.set(file, holders.get(file) + 1)
  }
  for (const [file, n] of holders) if (n !== 1) problems.push(n ? `${file} is in ${n} parts` : `${file} is in no part`)
  parts.forEach((p, i) => { if (!p.length) problems.push(`part ${i + 1} has no files`) })
  return problems
}

function selectShard(files, index, count, times = readTimes()) {
  return splitFiles(files, count, times)[index - 1]
}

function filesDigest(files) {
  return crypto.createHash('sha256').update([...files].sort().join('\n')).digest('hex')
}

function filesAtCommit(cwd, ref, ...dirs) {
  return execFileSync('git', ['ls-tree', '-r', '--name-only', ref, '--', ...dirs], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split(/\r?\n/).filter(Boolean)
}

function listGateFiles(cwd, ref) {
  return Object.values(lib.GATE_TEST_FILES).flatMap((spec) => filesAtCommit(cwd, ref, spec.dir).filter((f) => spec.re.test(f))).sort()
}

// Files that are named like tests but that no job of the gate runs: easily believed to be checked. The browser
// suite runs the e2e specs and the static job runs site/tests.
const LOOKS_LIKE_A_TEST = /(^|\/)(test-[^/]+\.(cjs|mjs|js|ts)|[^/]+\.(test|spec)\.(ts|tsx|cjs|mjs|js))$/
const RUN_ELSEWHERE = [/^frontend\/e2e\/[^/]+\.spec\.ts$/, /^site\/tests\/[^/]+\.test\.cjs$/]
function testsNobodyRuns(cwd, ref) {
  const specs = Object.values(lib.GATE_TEST_FILES).map((s) => s.re)
  return filesAtCommit(cwd, ref).filter((f) => LOOKS_LIKE_A_TEST.test(f) && ![...specs, ...RUN_ELSEWHERE].some((re) => re.test(f)))
}

// ------------------------------------------------------------- the proof

// `tests` has one entry per file that really ran, written by the runner after the file ended:
// { file, green, first: 'green' | 'red' | 'timeout', tries, seconds, silent }. The list of files is
// taken from it, never from the plan, so a file the runner skipped is missing here and the verdict sees it.
function buildManifest({ sha, shard, tests, red, attempt, dist }) {
  return {
    version: MANIFEST_VERSION,
    sha,
    shard: shard.index,
    shards: shard.count,
    attempt,
    files: tests.map((t) => t.file).sort(),
    tests: [...tests].sort((a, b) => (a.file < b.file ? -1 : 1)),
    red: [...red].sort(),
    ok: red.length === 0,
    dist_sha256: dist,
  }
}

function sameList(a, b) {
  return a.length === b.length && a.every((x, i) => x === b[i])
}

// A re-run of the whole workflow leaves the earlier attempt's manifests next to the new ones: per shard
// the latest attempt counts. Two manifests of one shard from the same attempt are still refused.
function latestPerShard(manifests) {
  const best = new Map()
  const twice = new Set()
  for (const m of manifests) {
    const held = best.get(m.shard)
    if (!held || m.attempt > held.attempt) {
      best.set(m.shard, m)
      twice.delete(m.shard)
    } else if (m.attempt === held.attempt) twice.add(m.shard)
  }
  return { latest: [...best.values()], twice }
}

function wellFormed(m) {
  return !!m && m.version === MANIFEST_VERSION && Array.isArray(m.files) && Array.isArray(m.tests) && Array.isArray(m.red) && Number.isInteger(m.attempt) && m.attempt >= 1
}

function checkManifests({ manifests, shards, sha, fullFiles, maxAttempt }) {
  const problems = []
  const usable = []
  for (const m of manifests) {
    if (!wellFormed(m)) { problems.push('a shard manifest is malformed'); continue }
    if (!Number.isInteger(m.shard) || m.shard < 1 || m.shard > shards) { problems.push(`a manifest names shard ${m.shard}, outside 1..${shards}`); continue }
    usable.push(m)
  }
  const { latest, twice } = latestPerShard(usable)
  for (const n of twice) problems.push(`shard ${n} reported twice`)
  const seen = new Map(latest.map((m) => [m.shard, m]))
  const split = splitFiles(fullFiles, shards)
  for (const m of latest) {
    if (m.shards !== shards) problems.push(`shard ${m.shard} was split for ${m.shards} shards, expected ${shards}`)
    if (maxAttempt && m.attempt > maxAttempt) problems.push(`shard ${m.shard} is from attempt ${m.attempt}, later than this run's attempt ${maxAttempt}`)
    if (m.sha !== sha) problems.push(`shard ${m.shard} tested ${m.sha}, expected ${sha}`)
    if (m.ok !== true || m.red.length) problems.push(`shard ${m.shard} reported red files`)
    if (!sameList(m.files, split[m.shard - 1])) problems.push(`shard ${m.shard} ran a different file list than its split`)
    if (!sameList(m.tests.map((t) => t && t.file).sort(), [...m.files].sort())) problems.push(`shard ${m.shard} has no result for some of its files`)
    for (const t of m.tests) if (!t || t.green !== true) problems.push(`shard ${m.shard}: ${t && t.file} did not end green`)
    if (!DIGEST.test(String(m.dist_sha256))) problems.push(`shard ${m.shard} did not report a digest of the app it tested`)
  }
  for (let i = 1; i <= shards; i += 1) if (!seen.has(i)) problems.push(`shard ${i} never reported`)
  const digests = new Set(latest.map((m) => m.dist_sha256))
  if (digests.size > 1) problems.push(`the shards tested different builds of the app (${digests.size} different digests of frontend/dist)`)
  const ran = latest.flatMap((m) => m.files).sort()
  if (!sameList(ran, [...fullFiles].sort())) problems.push('the union of the shards is not the full test file list')
  if (new Set(ran).size !== ran.length) problems.push('a test file ran in more than one shard')
  return problems
}

const testsOf = (manifests) => latestPerShard(manifests.filter(wellFormed)).latest.flatMap((m) => m.tests)

function testedDist(manifests) {
  const digests = new Set(latestPerShard(manifests.filter(wellFormed)).latest.map((m) => m.dist_sha256))
  return digests.size === 1 ? [...digests][0] : null
}

function buildVerdict({ sha, kitCommit, repository, runId, runAttempt, inputRef, shards, files, dist, repeated = [] }) {
  return {
    version: VERDICT_VERSION,
    result: 'pass',
    sha,
    kit_commit: kitCommit,
    repository,
    run_id: String(runId),
    run_attempt: Number(runAttempt),
    input_ref: inputRef,
    shards,
    file_count: files.length,
    files_digest: filesDigest(files),
    dist_sha256: dist,
    green_only_when_repeated: repeated,
    created_at: new Date().toISOString(),
  }
}

function readManifests(dir) {
  const out = []
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.name === MANIFEST_NAME) out.push(JSON.parse(fs.readFileSync(p, 'utf8')))
    }
  }
  walk(dir)
  return out
}

// ------------------------------------------------------------ the commands

function cliArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const m = /^--([a-z-]+)$/.exec(argv[i])
    if (!m) throw new Error(`Unexpected argument ${argv[i]}`)
    out[m[1]] = argv[i + 1]
    i += 1
  }
  return out
}

const say = (line) => process.stdout.write(`${line}\n`)

function shardCount(a) {
  const shards = Number(a.shards)
  if (!Number.isInteger(shards) || shards < 1) throw new Error('--shards must be a positive integer')
  return shards
}

function runPlan(a) {
  const shards = shardCount(a)
  if (!FULL_SHA.test(a.sha || '')) throw new Error('--sha must be a full 40-hex commit id')
  const files = listGateFiles(a.release, a.sha)
  const times = readTimes()
  const seconds = secondsOf(times)
  const split = splitFiles(files, shards, times)
  split.forEach((part, i) => {
    const total = part.reduce((n, f) => n + seconds(f), 0)
    const longest = longestFirst(part, times)[0]
    say(`part ${i + 1} of ${shards}: ${part.length} files, ${Math.round(total / 60)} minutes of tests in a row, longest ${longest} (${Math.round(seconds(longest))} s)`)
  })
  const untimed = files.filter((f) => !Object.hasOwn(times, f)).length
  say(`Each of ${files.length} test files is in exactly one of ${shards} parts. ${untimed} of them have no measured time yet and count as the average of their kind.`)
  const nobody = testsNobodyRuns(a.release, a.sha)
  if (nobody.length) say(`::notice::${nobody.length} files are named like tests but belong to no job of this check (gate-shards.cjs, testsNobodyRuns).`)
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `shards=${JSON.stringify(split.map((_, i) => i + 1))}\n`)
  return 0
}

function runVerdict(a) {
  const problems = []
  for (const key of ['plan-result', 'static-result', 'shard-result']) {
    if (a[key] !== 'success') problems.push(`${key.replace('-result', '')} job result was ${a[key] || 'missing'}, not success`)
  }
  const shards = shardCount(a)
  if (!FULL_SHA.test(a.sha || '')) throw new Error('--sha must be a full 40-hex commit id')
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: a.release, encoding: 'utf8' }).trim()
  if (head !== a.sha) problems.push(`the checkout is at ${head}, expected ${a.sha}`)
  const fullFiles = listGateFiles(a.release, a.sha)
  const manifests = readManifests(a.manifests)
  problems.push(...checkManifests({ manifests, shards, sha: a.sha, fullFiles, maxAttempt: Number(process.env.GITHUB_RUN_ATTEMPT) }))
  if (problems.length) {
    for (const p of problems) say(`::error::${p}`)
    return 1
  }
  const tests = testsOf(manifests)
  const repeated = tests.filter((t) => t.first !== 'green').map(({ file, first, tries }) => ({ file, first, tries }))
  const verdict = buildVerdict({
    sha: a.sha,
    kitCommit: a['kit-commit'],
    repository: process.env.GITHUB_REPOSITORY,
    runId: process.env.GITHUB_RUN_ID,
    runAttempt: process.env.GITHUB_RUN_ATTEMPT,
    inputRef: a['input-ref'],
    shards,
    files: fullFiles,
    dist: testedDist(manifests),
    repeated,
  })
  fs.mkdirSync(path.dirname(path.resolve(a.out)), { recursive: true })
  fs.writeFileSync(a.out, `${JSON.stringify(verdict, null, 2)}\n`)
  if (repeated.length) say(`::warning title=${repeated.length} test files were green only when repeated::${repeated.map((t) => `${t.file} (first ${t.first})`).join(', ')}`)
  const silent = tests.filter((t) => t.silent).map((t) => t.file)
  if (silent.length) say(`::warning title=${silent.length} test files ended green without printing anything::${silent.join(' ')}`)
  const long = tests.filter((t) => t.seconds >= LONG_FILE_SECONDS).sort((x, y) => y.seconds - x.seconds)
  if (long.length) say(`::warning title=${long.length} test files take over ${LONG_FILE_SECONDS / 60} minutes and should be split::${long.map((t) => `${t.file} ${t.seconds} s`).join(', ')}`)
  say(`Every one of ${fullFiles.length} test files ran exactly once across ${shards} shards at ${a.sha}, on the app with digest ${verdict.dist_sha256}.`)
  return 0
}

function runTimes(a) {
  const { latest } = latestPerShard(readManifests(a.manifests).filter(wellFormed))
  if (!latest.length || latest.length !== latest[0].shards) throw new Error(`need the manifest of every shard of one run, found ${latest.length} of ${latest.length ? latest[0].shards : 'unknown'}`)
  if (new Set(latest.map((m) => m.sha)).size !== 1) throw new Error('the manifests are of different commits')
  const seconds = Object.fromEntries(latest.flatMap((m) => m.tests).map((t) => [t.file, t.seconds]).sort(([x], [y]) => (x < y ? -1 : 1)))
  fs.writeFileSync(a.out, `${JSON.stringify({ measured_at: latest[0].sha, seconds }, null, 1)}\n`)
  say(`Wrote the seconds of ${Object.keys(seconds).length} test files.`)
  return 0
}

const COMMANDS = { plan: runPlan, verdict: runVerdict, times: runTimes }

function main(argv) {
  const [command, ...rest] = argv
  if (!Object.hasOwn(COMMANDS, String(command))) throw new Error('Usage: gate-shards.cjs plan|verdict|times ... (the options are listed at the top of the file)')
  return COMMANDS[command](cliArgs(rest))
}

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)) } catch (err) { process.stdout.write(`::error::${err.message}\n`); process.exitCode = 1 }
}

module.exports = {
  MANIFEST_NAME, MANIFEST_VERSION, VERDICT_VERSION, FULL_SHA, DIGEST, BUILD_INFO_FILE, TIMES_FILE,
  readTimes, kindOf, secondsOf, longestFirst, parseShard, selectShard, splitFiles, checkSplit, filesDigest, listGateFiles, testsNobodyRuns,
  gateBuildHash, distDigest, buildManifest, checkManifests, testedDist, buildVerdict, readManifests,
}
