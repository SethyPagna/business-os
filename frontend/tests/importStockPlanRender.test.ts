import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { importUnusedCount, type ImportPlan } from '../src/components/imports/importPlan.ts'

// The step before an import is applied, drawn for real: also for a person who may not see suppliers or costs, for whom the server
// replaces such a field by its bare name.
const packs = Object.fromEntries(['en', 'km'].map((language) => [language, JSON.parse(fs.readFileSync(new URL(`../src/lang/${language}.json`, import.meta.url), 'utf8')) as Record<string, string>]))
const load = async (path: string): Promise<any> => {
  const bundle = await build({ entryPoints: [fileURLToPath(new URL(path, import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], logLevel: 'error' })
  const module = { exports: {} as any }
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
  return module.exports
}
const { default: ImportStockPlan } = await load('../src/components/imports/ImportStockPlan.tsx')
const { projectSupplier } = await load('../../cloudflare/src/lib/acquisitionCostAccess.ts')

const plan: ImportPlan = {
  lines: [{ productId: 1, name: 'Night Cream', branch: 'Shop', from: 12, to: 22 }], lineCount: 1, totals: { from: 12, to: 22 }, zero: { count: 0, key: '', lines: [] }, refused: { count: 0, rows: [] }, created: 0,
  fields: [{ field: 'supplier', count: 2, examples: [{ name: 'Night Cream', from: 'Supplier One', to: 'Supplier Two' }] }, { field: 'category', count: 1, examples: [{ name: 'Night Cream', from: 'Skin', to: 'Hair' }] }],
  unused: [{ field: 'supplier', count: 1, examples: [{ name: 'Clay Mask', from: 'Supplier One', to: 'Supplier Three' }] }],
}
const draw = (shown: ImportPlan, language: 'en' | 'km') => renderToStaticMarkup(React.createElement(ImportStockPlan, { plan: shown, t: (key: string) => packs[language][key], zeroConfirmed: false, onZeroConfirmed: () => {} }))

for (const language of ['en', 'km'] as const) {
  const open = draw(plan, language)
  for (const value of ['Supplier One', 'Supplier Two', 'Supplier Three', 'Skin', 'Hair']) assert.ok(open.includes(value), `${language}: ${value}`)
  // The very answer the server gives without "View supplier".
  const hidden = projectSupplier({ plan }, { id: 5, role: 'staff', permissions: { products: true } }) as { plan: ImportPlan }
  assert.deepEqual(hidden.plan.fields?.[0], { field: 'supplier', redacted: true }, 'what the server sends')
  const closed = draw(hidden.plan, language)
  assert.ok(!/Supplier (One|Two|Three)/.test(closed), `${language}: no supplier value`)
  assert.equal(closed.split(packs[language].supplier).length - 1, 2, `${language}: the field is still named in both lists`)
  assert.ok(closed.includes('Skin') && closed.includes('Hair'), `${language}: the other fields keep their values`)
}
assert.equal(importUnusedCount([{ field: 'supplier', redacted: true }, { field: 'category', count: 3, examples: [] }]), 4)
console.log('PASS the step before an import, with and without the right to see suppliers')
