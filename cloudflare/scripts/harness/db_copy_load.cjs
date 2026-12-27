'use strict'
// Bundles the copy tool and the two drivers into one module for plain-node tests, so every part shares one SqlError class.
const fs = require('node:fs')
const Module = require('node:module')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..', '..')

let loaded

const options = () => ({
  stdin: {
    contents: [
      "export * from './src/lib/dbCopyCore'",
      "export { createD1Driver } from './src/lib/sql/d1Driver'",
      "export { createLibsqlDriver, createLibsqlLoader } from './src/lib/sql/libsqlDriver'",
      "export { SqlError } from './src/lib/sql/errors'",
      ...['dbCopy', 'dbFigures'].filter((name) => fs.existsSync(path.join(ROOT, `src/lib/${name}.ts`))).map((name) => `export * from './src/lib/${name}'`),
    ].join('\n'),
    resolveDir: ROOT, loader: 'ts',
  },
  bundle: true, write: false, platform: 'node', format: 'cjs', target: 'es2022', logLevel: 'error',
  alias: { 'cloudflare:workers': path.join(ROOT, 'scripts/read-budget/cloudflare-workers-stub.mjs') },
})

function compile(code) {
  const filename = path.join(ROOT, 'db-copy-bundle.cjs')
  const mod = new Module(filename)
  mod.filename = filename
  mod.paths = Module._nodeModulePaths(ROOT)
  mod._compile(code, filename)
  return mod.exports
}

function loadDbCopy() {
  if (!loaded) loaded = compile(require('esbuild').buildSync(options()).outputFiles[0].text)
  return loaded
}

/** A mutant: each `[file, from, to]` replaces text that must occur exactly once in src/lib/<file>. */
async function loadDbCopyWith(changes) {
  const texts = new Map()
  for (const [file, from, to] of changes) {
    const text = texts.get(file) ?? fs.readFileSync(path.join(ROOT, 'src/lib', file), 'utf8')
    if (text.split(from).length !== 2) throw new Error(`the mutant's anchor is not in ${file} exactly once: ${from}`)
    texts.set(file, text.replace(from, () => to))
  }
  const sources = { name: 'mutant', setup(build) {
    build.onLoad({ filter: /[\\/]src[\\/]lib[\\/][^\\/]+\.ts$/ }, (args) => texts.has(path.basename(args.path)) ? { contents: texts.get(path.basename(args.path)), loader: 'ts', resolveDir: path.dirname(args.path) } : undefined)
  } }
  const out = await require('esbuild').build({ ...options(), plugins: [sources] })
  return compile(out.outputFiles[0].text)
}

module.exports = { loadDbCopy, loadDbCopyWith, ROOT }
