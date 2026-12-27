'use strict'
// src/lib/moveCapture.ts with the pieces its tests run on, bundled for plain node.
// `mutations` replaces text in moveCapture.ts, to prove a test fails on a broken module (a mutant must still build).
const assert = require('node:assert/strict')
const fs = require('node:fs')
const Module = require('node:module')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..', '..')

function loadMoveCapture(mutations = []) {
  const { buildSync } = require('esbuild')
  let text = fs.readFileSync(path.join(ROOT, 'src/lib/moveCapture.ts'), 'utf8').replace(/\r\n/g, '\n')
  for (const [from, to] of mutations) {
    assert.equal(text.split(from).length, 2, `mutant anchor: ${from}`)
    text = text.replace(from, () => to)
  }
  const out = buildSync({
    stdin: {
      contents: [text.replace(/from '\.\//g, "from './src/lib/"), "export * from './src/lib/dbCopyCore'", "export { createD1Driver } from './src/lib/sql/d1Driver'"].join('\n'),
      resolveDir: ROOT, loader: 'ts',
    },
    bundle: true, write: false, platform: 'node', format: 'cjs', target: 'es2022', logLevel: 'error',
  })
  const filename = path.join(ROOT, 'move-capture-bundle.cjs')
  const mod = new Module(filename)
  mod.filename = filename
  mod.paths = Module._nodeModulePaths(ROOT)
  mod._compile(out.outputFiles[0].text, filename)
  return mod.exports
}

/** The whole move as one bundle, so that every part shares one SqlError; each `[file, from, to]` breaks src/lib/<file>. */
async function loadMove(changes = []) {
  const texts = new Map()
  for (const [file, from, to] of changes) {
    const text = texts.get(file) ?? fs.readFileSync(path.join(ROOT, 'src/lib', file), 'utf8').replace(/\r\n/g, '\n')
    assert.equal(text.split(from).length, 2, `mutant anchor in ${file}: ${from}`)
    texts.set(file, text.replace(from, () => to))
  }
  const broken = { name: 'mutant', setup(build) {
    build.onLoad({ filter: /[\\/]src[\\/]lib[\\/][^\\/]+\.ts$/ }, (args) => texts.has(path.basename(args.path)) ? { contents: texts.get(path.basename(args.path)), loader: 'ts', resolveDir: path.dirname(args.path) } : undefined)
  } }
  const names = ['dbCopyCore', 'moveCapture', 'moveState', 'moveTriggers', 'moveSchema', 'moveApply'].filter((name) => fs.existsSync(path.join(ROOT, `src/lib/${name}.ts`)))
  const out = await require('esbuild').build({
    stdin: {
      contents: [...names.map((name) => `export * from './src/lib/${name}'`), "export { createD1Driver } from './src/lib/sql/d1Driver'",
        "export { createLibsqlDriver, createLibsqlLoader } from './src/lib/sql/libsqlDriver'", "export { SqlError } from './src/lib/sql/errors'"].join('\n'),
      resolveDir: ROOT, loader: 'ts',
    },
    bundle: true, write: false, platform: 'node', format: 'cjs', target: 'es2022', logLevel: 'error', plugins: [broken],
  })
  const filename = path.join(ROOT, 'move-bundle.cjs')
  const mod = new Module(filename)
  mod.filename = filename
  mod.paths = Module._nodeModulePaths(ROOT)
  mod._compile(out.outputFiles[0].text, filename)
  return mod.exports
}

module.exports = { loadMoveCapture, loadMove }
