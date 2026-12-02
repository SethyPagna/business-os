'use strict'
// Loads cloudflare/src/lib/sql/*.ts for plain-node tests. SQL_DRIVER_DIR points the loader at another copy (a mutant).
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

const DEFAULT_DIR = path.join(__dirname, '../../src/lib/sql')

function sqlDriverDir() {
  return process.env.SQL_DRIVER_DIR ? path.resolve(process.env.SQL_DRIVER_DIR) : DEFAULT_DIR
}

const LOADED = new Map()

/** One module instance per directory, so every caller shares the same SqlError class. */
function loadSqlDriver(dir = sqlDriverDir()) {
  if (!LOADED.has(dir)) LOADED.set(dir, loadFresh(dir))
  return LOADED.get(dir)
}

function loadFresh(dir) {
  const cache = new Map()
  const load = (name) => {
    if (cache.has(name)) return cache.get(name).exports
    const mod = { exports: {} }
    cache.set(name, mod)
    const source = fs.readFileSync(path.join(dir, `${name}.ts`), 'utf8')
    const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
    new Function('require', 'module', 'exports', js)((request) => (request.startsWith('./') ? load(request.slice(2)) : require(request)), mod, mod.exports)
    return mod.exports
  }
  return { ...load('errors'), ...load('driver'), ...load('d1Driver') }
}

module.exports = { loadSqlDriver, sqlDriverDir }
