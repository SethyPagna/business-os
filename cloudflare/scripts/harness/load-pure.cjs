'use strict'
// A real src module with its real relative imports, for a test whose own loader stubs a route's dependencies.
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

const cache = new Map()
function load(file) {
  if (cache.has(file)) return cache.get(file).exports
  const module = { exports: {} }
  cache.set(file, module)
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  new Function('require', 'module', 'exports', code)((id) => (id.startsWith('.') ? load(path.resolve(path.dirname(file), `${id}.ts`)) : require(id)), module, module.exports)
  return module.exports
}

module.exports = (name) => load(path.join(__dirname, '..', '..', 'src', name))
