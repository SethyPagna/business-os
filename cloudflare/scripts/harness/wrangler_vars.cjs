// Reads a wrangler config the way the identity tests need it. Line based on
// purpose (no TOML parser is a dependency of this package).
const fs = require('fs')
const path = require('path')

const CLOUDFLARE_ROOT = path.join(__dirname, '..', '..')

function readConfig(file = 'wrangler.toml') {
  return fs.readFileSync(path.join(CLOUDFLARE_ROOT, file), 'utf8').replace(/\r\n/g, '\n')
}

/** The [vars] table: every `KEY = "string"` line up to the next table header. */
function wranglerVars(file = 'wrangler.toml') {
  const text = readConfig(file)
  const start = text.search(/^\[vars\]\s*$/m)
  if (start < 0) throw new Error(`${file} has no [vars] table`)
  const vars = {}
  for (const line of text.slice(start).split('\n').slice(1)) {
    if (/^\[/.test(line)) break
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"((?:[^"\\]|\\.)*)"\s*(?:#.*)?$/.exec(line)
    if (match) vars[match[1]] = match[2].replace(/\\(.)/g, '$1')
  }
  return vars
}

/** The string entries of `key = [ ... ]`, comments inside the array ignored. */
function wranglerStringArray(key, file = 'wrangler.toml') {
  const text = readConfig(file)
  const start = text.indexOf(`${key} = [`)
  if (start < 0) throw new Error(`${file} declares no ${key}`)
  // An array written on one line ends there, not at the next array's "]" line.
  const first = /^[^\n]*\]/.exec(text.slice(start))
  const body = (first ? first[0] : text.slice(start, text.indexOf('\n]', start))).split('\n').map((line) => line.replace(/^\s*#.*$/, '')).join('\n')
  return [...body.matchAll(/"([^"]+)"/g)].map((match) => match[1])
}

/** One `key = "string"` line anywhere in the file, '' when absent. */
function wranglerString(key, file = 'wrangler.toml') {
  const match = new RegExp(`^${key}\\s*=\\s*"([^"]*)"`, 'm').exec(readConfig(file))
  return match ? match[1] : ''
}

module.exports = { CLOUDFLARE_ROOT, readConfig, wranglerVars, wranglerStringArray, wranglerString }
