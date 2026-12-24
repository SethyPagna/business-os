'use strict'
// Preload for a test that walks the release kit or the ops tasks: no process of this Node, or of a Node it starts, may start
// the installed wrangler, npm, npx, gh or turso, or fetch from another machine. A stand-in that a test writes under the temp
// folder still starts.
const childProcess = require('node:child_process')
const os = require('node:os')

const slashed = (value) => String(value).replace(/\\/g, '/').toLowerCase()
const TEMP = slashed(os.tmpdir())
const TOOL = /(^|\/)(wrangler|npm|npx|gh|turso)(\.(c?js|cmd|exe|bat|ps1))?$/
const COMMAND_LINE = /(^|[\s"'&|;(])(wrangler|npm|npx|gh|turso)(\.cmd|\.exe)?([\s"']|$)/

function refuses(words, shell) {
  return words.map(slashed).some((word) => !word.startsWith(TEMP) && (TOOL.test(word) || word.includes('node_modules/wrangler/') || (shell && COMMAND_LINE.test(word))))
}

const blocked = []
for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync']) {
  const real = childProcess[name]
  childProcess[name] = function guarded(command, args, ...rest) {
    const shell = name.startsWith('exec') && !name.startsWith('execFile')
    const words = [command, ...(Array.isArray(args) ? args : [])]
    if (refuses(words, shell)) {
      blocked.push(words.join(' '))
      throw new Error(`A test may not start this here: ${words.join(' ')}`)
    }
    return real.call(this, command, args, ...rest)
  }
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
