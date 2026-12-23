'use strict'
// src/lib/sql/d1Facade.ts for plain node, with the same SqlError class the drivers of sql_libsql_load.cjs throw: the path
// the Worker takes (selectBackend.ts: createD1Facade(createLibsqlDriver(...))).
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { sqlDriverDir } = require('./sql_driver_load.cjs')
const { loadLibsql } = require('./sql_libsql_load.cjs')

function loadFacade() {
  const shared = loadLibsql()
  const source = fs.readFileSync(path.join(sqlDriverDir(), 'd1Facade.ts'), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', js)((request) => (request === './driver' || request === './errors' ? shared : require(request)), mod, mod.exports)
  return mod.exports
}

module.exports = { loadFacade }
