#!/usr/bin/env node
// An error report holds positions in the minified Worker ("at xe (entry.js:4711:123)"). This writes the source file, line and name beside each of them.
//   1. check out the commit the report names as its release
//   2. in cloudflare/: node scripts/deploy.cjs --dry-run --outdir <folder>      (builds, uploads nothing)
//   3. node scripts/read-stack.cjs <folder> < stack.txt
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { SourceMap } = require('node:module')

function readStack(folder, stack) {
  const maps = new Map()
  const mapOf = (file) => {
    if (!maps.has(file)) {
      const at = path.join(folder, `${file}.map`)
      maps.set(file, fs.existsSync(at) ? new SourceMap(JSON.parse(fs.readFileSync(at, 'utf8'))) : null)
    }
    return maps.get(file)
  }
  return stack.replace(/(?:file:\/\/\/)?([\w][\w./-]*\.js):(\d+):(\d+)/g, (place, file, line, column) => {
    const from = mapOf(file)?.findEntry(Number(line) - 1, Number(column) - 1)
    if (!from?.originalSource) return place
    return `${from.originalSource.replace(/^.*?((?:src|node_modules)\/)/, '$1')}:${from.originalLine + 1}${from.name ? ` ${from.name}` : ''} [${place}]`
  })
}

module.exports = { readStack }

if (require.main === module) {
  if (!process.argv[2]) { console.error('usage: node scripts/read-stack.cjs <folder of the dry run> < stack.txt'); process.exit(64) }
  process.stdout.write(readStack(path.resolve(process.argv[2]), fs.readFileSync(0, 'utf8')))
}
