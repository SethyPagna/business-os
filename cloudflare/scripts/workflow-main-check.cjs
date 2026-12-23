// Runs a deploy job's own checkout choice and "is it on main" commands against a scratch git
// repository holding a commit that is not on main, under a branch or a tag named origin/main
// (git prefers either over the real remote main). Used by the workflow tests; not a test itself.
'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

// True when the off-main commit gets through to the steps that run its code.
function offMainReaches(job, shape) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-main-'))
  const git = (...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.test',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=no-hooks', ...args], { cwd: dir, env, encoding: 'utf8', stdio: 'pipe' }).trim()
  try {
    git('init', '-q')
    git('commit', '-q', '--allow-empty', '-m', 'on main')
    const main = git('rev-parse', 'HEAD')
    git('update-ref', 'refs/remotes/origin/main', main)
    git('checkout', '-q', '--detach')
    git('commit', '-q', '--allow-empty', '-m', 'not on main')
    const evil = git('rev-parse', 'HEAD')
    git(shape, 'origin/main', evil)

    const checkouts = job.split(/\n {6}- /).filter((step) => step.includes('actions/checkout@') && !/path: kit\n/.test(step))
    if (!checkouts.length) throw new Error('no checkout step found')
    const chosen = checkouts.some((step) => !/\n\s+ref: \$\{\{ github\.sha \}\}\s*\n/.test(step))
    git('checkout', '-q', '--detach', chosen ? evil : main)

    for (const line of job.split('\n')) {
      const command = /git (merge-base --is-ancestor HEAD .*?)(?: \|\||$)/.exec(line.replaceAll('${{ github.sha }}', main))
      if (line.trimStart().startsWith('#') || !command) continue
      try {
        git(...command[1].trim().split(' '))
      } catch (error) {
        if (error.status === 1) return false
        throw error
      }
    }
    return git('rev-parse', 'HEAD') !== main
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const SHAPES = ['branch', 'tag']

module.exports = { offMainReaches, SHAPES }
