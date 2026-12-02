'use strict'
// Loads src/lib/sql/hrana.ts and libsqlDriver.ts for plain-node tests, on top of the modules sql_driver_load.cjs already
// holds, so the SqlError class is the same one the contract suite checks with `instanceof`.
// SQL_DRIVER_DIR points both loaders at another copy of src/lib/sql (a mutant).
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { loadSqlDriver, sqlDriverDir } = require('./sql_driver_load.cjs')

const LOADED = new Map()

function loadLibsql(dir = sqlDriverDir()) {
  if (!LOADED.has(dir)) LOADED.set(dir, loadFresh(dir))
  return LOADED.get(dir)
}

function loadFresh(dir) {
  const base = loadSqlDriver(dir)
  const cache = new Map()
  const load = (name) => {
    if (cache.has(name)) return cache.get(name).exports
    const mod = { exports: {} }
    cache.set(name, mod)
    const source = fs.readFileSync(path.join(dir, `${name}.ts`), 'utf8')
    const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
    const resolve = (request) => (request === './errors' || request === './driver' ? base : request === './hrana' ? load('hrana') : require(request))
    new Function('require', 'module', 'exports', js)(resolve, mod, mod.exports)
    return mod.exports
  }
  return { ...base, ...load('hrana'), ...load('libsqlDriver') }
}

module.exports = { loadLibsql }
