'use strict'
// Bundles the copy tool and the two drivers into one module for plain-node tests, so every part shares one SqlError class.
const fs = require('node:fs')
const Module = require('node:module')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..', '..')

let loaded

function loadDbCopy() {
  if (loaded) return loaded
  const { buildSync } = require('esbuild')
  const contents = [
    "export * from './src/lib/dbCopyCore'",
    "export { createD1Driver } from './src/lib/sql/d1Driver'",
    "export { createLibsqlDriver, createLibsqlLoader } from './src/lib/sql/libsqlDriver'",
    "export { SqlError } from './src/lib/sql/errors'",
    ...(fs.existsSync(path.join(ROOT, 'src/lib/dbCopy.ts')) ? ["export * from './src/lib/dbCopy'"] : []),
  ].join('\n')
  const out = buildSync({
    stdin: { contents, resolveDir: ROOT, loader: 'ts' },
    bundle: true, write: false, platform: 'node', format: 'cjs', target: 'es2022', logLevel: 'error',
    alias: { 'cloudflare:workers': path.join(ROOT, 'scripts/read-budget/cloudflare-workers-stub.mjs') },
  })
  const filename = path.join(ROOT, 'db-copy-bundle.cjs')
  const mod = new Module(filename)
  mod.filename = filename
  mod.paths = Module._nodeModulePaths(ROOT)
  mod._compile(out.outputFiles[0].text, filename)
  loaded = mod.exports
  return loaded
}

module.exports = { loadDbCopy, ROOT }
