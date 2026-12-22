'use strict'
// No import cycle among cloudflare/src/lib/inventoryCheck*.ts and the lib files they import (a cycle makes module load order decide which export is undefined).
// Edges are runtime imports only: `import ... from './x'`, `import './x'` and `export ... from './x'`; `import type` / `export type` and imports whose every specifier is `type` are erased and excluded.
// Run: node scripts/test-inventory-check-import-cycles-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const srcRoot = path.resolve(__dirname, '../src')
const libDir = path.join(srcRoot, 'lib')

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

function runtimeImports(source) {
  const found = []
  const statement = /^[ \t]*(import|export)\s+(type\s+)?(?:([^;'"]*?)\s*from\s*)?['"](\.{1,2}\/[^'"]+)['"]/gm
  for (const match of stripComments(source).matchAll(statement)) {
    const [, , typeOnly, specifiers, target] = match
    if (typeOnly) continue
    const braces = specifiers && specifiers.match(/^\s*\{([\s\S]*)\}\s*$/)
    if (braces) {
      const names = braces[1].split(',').map(name => name.trim()).filter(Boolean)
      if (names.length && names.every(name => /^type\s/.test(name))) continue
    }
    found.push(target)
  }
  return found
}

function resolveTarget(fromFile, target) {
  const base = path.resolve(path.dirname(fromFile), target)
  for (const candidate of [`${base}.ts`, path.join(base, 'index.ts')]) if (fs.existsSync(candidate)) return candidate
  return null
}

function findCycle(graph) {
  const state = new Map()
  const stack = []
  const visit = node => {
    state.set(node, 'open'); stack.push(node)
    for (const next of graph.get(node) || []) {
      if (state.get(next) === 'open') return [...stack.slice(stack.indexOf(next)), next]
      if (!state.has(next)) { const cycle = visit(next); if (cycle) return cycle }
    }
    state.set(node, 'done'); stack.pop()
    return null
  }
  for (const node of graph.keys()) if (!state.has(node)) { const cycle = visit(node); if (cycle) return cycle }
  return null
}

{ // the parser: what is an edge and what is not
  const sample = [
    "import { a } from './kept1'", "import type { B } from './dropped1'", "import { type C, type D } from './dropped2'", "import { e, type F } from './kept2'",
    "import {\n  g,\n  h,\n} from './kept3'", "import './kept4'", "export { i } from './kept5'", "export * from './kept6'", "export type { J } from './dropped3'",
    "// import { k } from './dropped4'", "/* import { l } from './dropped5' */", "export const m = 1", "import n from 'node:fs'",
  ].join('\n')
  assert.deepEqual(runtimeImports(sample), ['./kept1', './kept2', './kept3', './kept4', './kept5', './kept6'])
}
{ // the detector: a cycle is found and named, a diamond is not one
  assert.deepEqual(findCycle(new Map([['a', ['b']], ['b', ['c']], ['c', ['a']]])), ['a', 'b', 'c', 'a'])
  assert.equal(findCycle(new Map([['a', ['b', 'c']], ['b', ['d']], ['c', ['d']], ['d', []]])), null)
}

const roots = fs.readdirSync(libDir).filter(name => /^inventoryCheck.*\.ts$/.test(name)).map(name => path.join(libDir, name))
assert.ok(roots.length >= 10, `expected the inventoryCheck lib files, found ${roots.length}`)
const graph = new Map()
const pending = [...roots]
while (pending.length) {
  const file = pending.pop()
  if (graph.has(file)) continue
  const edges = runtimeImports(fs.readFileSync(file, 'utf8')).map(target => resolveTarget(file, target)).filter(Boolean)
  graph.set(file, edges)
  pending.push(...edges)
}
const name = file => path.relative(srcRoot, file).replace(/\\/g, '/')
const cycle = findCycle(graph)
assert.equal(cycle, null, `import cycle: ${cycle ? cycle.map(name).join(' -> ') : ''}`)
assert.ok([...graph.values()].reduce((sum, edges) => sum + edges.length, 0) >= 20, 'the graph has edges (the parser still finds imports)')
console.log(`test-inventory-check-import-cycles-pure passed: ${graph.size} files, ${[...graph.values()].reduce((sum, edges) => sum + edges.length, 0)} runtime imports, no cycle`)
