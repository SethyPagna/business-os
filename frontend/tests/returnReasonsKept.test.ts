// The saved return reasons are one list, written whole. Written before it was read, the built-in reasons would replace the shop's own.
// And a reason somebody typed stays in the box until it is saved. The functions are cut out of the window and run.
// Run: node tests/returnReasonsKept.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const source = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/components/returns/ReturnReasonManagerModal.tsx'), 'utf8').replace(/\r\n/g, '\n')
const from = source.indexOf('  const readFirst = async ('), to = source.indexOf('  const rename = async (', from)
assert.ok(from > 0 && to > from, 'persist and add stand in the window')
const body = ts.transpileModule(source.slice(from, to), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText

async function typed(label: string, { read, saveFails = false }: { read: boolean; saveFails?: boolean }) {
  const seen = { saved: [] as unknown[], loads: 0, box: label, said: [] as string[] }
  const wasRead = { current: read }
  const parts = {
    wasRead, load: async () => { seen.loads += 1; wasRead.current = true }, setSaving() {}, setPresets() {}, onChanged() {},
    saveReturnReasonPresets: async (next: unknown) => { if (saveFails) throw new Error('not saved'); seen.saved.push(next); return next },
    resolveReturnReasonPresets: (response: unknown) => response, normalizeReturnReasonList: (list: string[]) => [...new Set(list)],
    notify: (text: string) => { seen.said.push(text) }, tr: (_key: string, fallback: string) => fallback,
    presets: { customer: ['Wrong size'], supplier: [] }, scope: 'customer', setDraft: (value: string) => { seen.box = value },
  }
  const add = new Function(...Object.keys(parts), `${body}\nreturn add`)(...Object.values(parts)) as (label: string) => Promise<void>
  await add(label)
  return seen
}

assert.deepEqual(await typed('Broken', { read: true }), { saved: [{ customer: ['Wrong size', 'Broken'], supplier: [] }], loads: 0, box: '', said: ['Saved return reason added.'] })
assert.deepEqual(await typed('Broken', { read: false }), { saved: [], loads: 1, box: 'Broken', said: ['Reasons not saved'] }, 'the list was never read: it is read now, nothing is saved, the word stays and the person is told')
assert.deepEqual(await typed('Broken', { read: true, saveFails: true }), { saved: [], loads: 0, box: 'Broken', said: ['not saved'] }, 'not saved: the word stays')

assert.match(source, /const rename = async[\s\S]{0,160}if \(!await readFirst\(\)\) return false/, 'a rename waits for the list too, and says so')
assert.match(source, /busy=\{saving \|\| loading\}/, 'nothing can be pressed while the list is on its way')

console.log('return reasons are kept: all checks passed')
