// The window of a reset says in figures what goes and what stays, before it asks for the word, in both languages.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { RESET_FIGURE_WORDS, resetFigureLines, type ResetFigure } from '../src/utils/resetFigures.ts'

const read = (file: string) => fs.readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const packs = Object.fromEntries(['en', 'km'].map((name) => [name, JSON.parse(read(`lang/${name}.json`)) as Record<string, string>]))
const word = (name: string) => (key: string) => packs[name][key]
const FIGURES = { sales: 1204, returns: 35, products: 812, customers: 1, suppliers: 0, delivery_contacts: 4, fees: 60 }

assert.deepEqual(resetFigureLines(FIGURES, ['sales', 'returns'], word('en')), { gone: 'Sales 1,204 · Returns 35', kept: 'Products 812 · Customers 1 · Expenses 60' })
assert.deepEqual(resetFigureLines(FIGURES, ['delivery_contacts'], word('en')).gone, 'Delivery Contacts 4')
assert.deepEqual(resetFigureLines({}, ['sales'], word('en')), { gone: '', kept: '' }, 'an empty shop, or no answer: no line')
for (const [key, fallback] of Object.values(RESET_FIGURE_WORDS)) {
  assert.equal(packs.en[key], fallback)
  assert.match(packs.km[key], /[ក-៿]/, key)
}

// Every figure is one the server counts, and every reset names what goes.
const server = fs.readFileSync(new URL('../../cloudflare/src/routes/system.ts', import.meta.url), 'utf8')
const counted = [...(/const RESET_FIGURES = \[([^\]]+)\]/.exec(server) || ['', ''])[1].matchAll(/'([a-z_]+)'/g)].map((match) => match[1])
assert.deepEqual(counted.sort(), Object.keys(RESET_FIGURE_WORDS).sort())
const page = read('components/utils-settings/ResetData.tsx')
assert.equal((page.match(/^ {6}word: '/gm) || []).length, (page.match(/^ {6}goes: /gm) || []).length, 'each reset names what goes')
assert.equal((page.match(/<ResetFigures goes=/g) || []).length, 2, 'the shared window and the factory reset')
for (const names of page.matchAll(/^ {6}goes: \[([^\]]+)\]/gm)) for (const name of names[1].matchAll(/'([a-z_]+)'/g)) assert.ok(name[1] as ResetFigure in RESET_FIGURE_WORDS)
console.log('PASS resetFigures')
