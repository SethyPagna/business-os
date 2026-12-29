'use strict'
// A test that loads the same source file for every check translates it once per run; a changed text (a mutant) is another entry.
const ts = require('typescript')
const done = new Map()

/** ts.transpileModule for a test's CommonJS loader. */
function transpileOnce(text, fileName) {
  const key = `${fileName}\0${text}`
  if (!done.has(key)) done.set(key, ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }, fileName }).outputText)
  return done.get(key)
}

module.exports = { transpileOnce }
