'use strict'
// The REAL lib/stockKindRule.ts with the real modules it reads, for the tests that hand their module map to a compiled route:
//   '../lib/stockKindRule': require('./harness/stock-kind-rule.cjs'),
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

const loaded = new Map()
function load(name) {
  if (loaded.has(name)) return loaded.get(name).exports
  const file = path.join(__dirname, '../../src/lib', `${name}.ts`)
  const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }, fileName: file })
  const module = { exports: {} }
  loaded.set(name, module)
  new Function('exports', 'require', 'module', outputText)(module.exports, (request) => (request.startsWith('./') ? load(request.slice(2)) : require(request)), module)
  return module.exports
}

module.exports = load('stockKindRule')
