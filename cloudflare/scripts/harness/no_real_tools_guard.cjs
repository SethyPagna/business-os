'use strict'
// Preload for a test that walks the release kit or the ops tasks: no process of this Node, or of a Node it starts, may start
// the installed wrangler, npm, npx, gh or turso, or fetch from another machine. A stand-in that a test writes under the temp
// folder still starts.
const childProcess = require('node:child_process')
const os = require('node:os')

const slashed = (value) => String(value).replace(/\\/g, '/').toLowerCase()
const TEMP = slashed(os.tmpdir())
const TOOL = /(^|\/)(wrangler|npm|npx|npm-cli|npx-cli|gh|turso)(\.(c?js|cmd|exe|bat|ps1))?$/
const COMMAND_LINE = /(^|[\s"'&|;(])(wrangler|npm|npx|gh|turso)(\.cmd|\.exe)?([\s"']|$)/

const SHELL = /(^|\/)(cmd|sh|bash|powershell|pwsh)(\.exe)?$/

function refuses(words, shell) {
  return words.map(slashed).some((word) => !word.startsWith(TEMP) && (TOOL.test(word) || word.includes('node_modules/wrangler/') || (shell && COMMAND_LINE.test(word))))
}

const blocked = []
function check(words, shell) {
  if (!refuses(words, shell)) return
  blocked.push(words.join(' '))
  throw new Error(`A test may not start this here: ${words.join(' ')}`)
}
for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync']) {
  const real = childProcess[name]
  childProcess[name] = function guarded(command, args, ...rest) {
    const options = Array.isArray(args) ? rest[0] : args
    // A shell is given one string, so the tool's name may sit inside a word.
    const shell = (name.startsWith('exec') && !name.startsWith('execFile')) || !!options?.shell || SHELL.test(slashed(command))
    check([command, ...(Array.isArray(args) ? args : [])], shell)
    return real.call(this, command, args, ...rest)
  }
}
// fork starts Node itself without going through the names above.
const realFork = childProcess.fork
childProcess.fork = function guardedFork(modulePath, args, ...rest) {
  check([modulePath, ...(Array.isArray(args) ? args : [])], false)
  return realFork.call(this, modulePath, args, ...rest)
}

// The same for the network: a test passes its own stand-in for fetch, and one that does not reaches only this machine.
const realFetch = globalThis.fetch
globalThis.fetch = function guardedFetch(input, init) {
  const url = String(input?.url ?? input)
  if (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])([:/]|$)/.test(url)) return realFetch(input, init)
  blocked.push(url)
  return Promise.reject(new Error(`A test may not reach this address: ${url}`))
}

const preload =`--require ${JSON.stringify(__filename.replace(/\\/g, '/'))}`
if (!String(process.env.NODE_OPTIONS || '').includes(preload)) process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS || ''} ${preload}`.trim()

module.exports = { blocked }
