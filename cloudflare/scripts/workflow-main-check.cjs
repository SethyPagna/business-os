// Runs a deploy job's own guard steps (the ones before its code is set up) in bash against a scratch
// git repository with its own "origin", the way GitHub would. Used by the workflow tests; not a test itself.
'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))

// On Windows a bare "bash" can be WSL's, so take the one that ships with git.
const BASH = process.platform === 'win32'
  ? path.join(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), '..', '..', '..', 'bin', 'bash.exe')
  : 'bash'

const stepsOf = (job) => job.split(/\n {6}- /).slice(1)

function scriptOf(step) {
  const block = /(?:^|\n) {8}run: \|\n((?: {10}.*\n?|\s*\n)+)/.exec(step)
  if (block) return block[1].split('\n').map((line) => line.slice(10)).join('\n')
  const line = /(?:^|\n) {8}run: (.+)/.exec(step)
  return line ? line[1] : ''
}

// The run steps a job makes before it sets up any tool: its guards.
function guardScripts(job) {
  const steps = stepsOf(job)
  const setup = steps.findIndex((step) => step.includes('actions/setup-node@'))
  return (setup < 0 ? steps.slice(0, 1) : steps.slice(0, setup)).map(scriptOf).filter(Boolean)
}

// state: 'tip' (nothing unusual), 'moved' (main gained a commit after the run started), 'old' (an
// earlier commit of main was chosen), 'branch' or 'tag' (a commit that is not on main, under a branch or
// a tag named origin/main), 'unreachable' (origin cannot be asked).
function runGuards(job, state, { attempt = 1 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-main-'))
  const origin = path.join(dir, 'origin.git')
  const work = path.join(dir, 'work')
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.test',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=no-hooks', ...args], { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trim()
  const commit = (message) => {
    git(work, 'commit', '-q', '--allow-empty', '-m', message)
    return git(work, 'rev-parse', 'HEAD')
  }
  try {
    git(dir, 'init', '-q', '--bare', origin)
    git(dir, 'init', '-q', work)
    git(work, 'remote', 'add', 'origin', origin)
    const old = commit('an earlier commit of main')
    const main = commit('the tip of main')
    git(work, 'push', '-q', 'origin', `${main}:refs/heads/main`)
    git(work, 'fetch', '-q', 'origin')
    let chosen = main
    if (state === 'old') chosen = old
    if (state === 'moved') {
      git(work, 'checkout', '-q', '--detach', main)
      git(work, 'push', '-q', 'origin', `${commit('pushed after the run started')}:refs/heads/main`)
    }
    if (state === 'branch' || state === 'tag') {
      git(work, 'checkout', '-q', '--detach', main)
      chosen = commit('not on main')
      git(work, state, 'origin/main', chosen)
      git(work, 'push', '-q', 'origin', `${chosen}:refs/${state === 'branch' ? 'heads' : 'tags'}/origin/main`)
    }
    if (state === 'unreachable') git(work, 'remote', 'set-url', 'origin', path.join(dir, 'gone.git'))

    const picksRef = stepsOf(job).some((step) => step.includes('actions/checkout@') && !/\n\s+ref: \$\{\{ github\.sha \}\}\s*\n/.test(step))
    const head = picksRef ? chosen : main
    git(work, 'checkout', '-q', '--detach', head)

    const scripts = guardScripts(job)
    if (!scripts.length) throw new Error('no guard step found')
    const passed = scripts.every((script) => {
      try {
        execFileSync(BASH, ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script.replaceAll('${{ github.sha }}', main)],
          { cwd: work, env: { ...env, RUN_ATTEMPT: String(attempt) }, stdio: 'pipe' })
        return true
      } catch (error) {
        if (error.status === 1) return false
        throw error
      }
    })
    return { passed, onTip: head === main && state !== 'moved' }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

module.exports = { runGuards }
