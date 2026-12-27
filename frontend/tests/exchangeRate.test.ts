// A rate with a digit missing or 0 must not be saved: the page and the Worker refuse the same values, and a big step is
// asked once.
// Run: node tests/exchangeRate.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { RATE_KEYS, rateJumps, rateValid } from '../src/utils/exchangeRate.ts'

for (const value of ['0', '', '-4100', '4100.5', 'abc', ' ']) assert.equal(rateValid('exchange_rate', value), false, JSON.stringify(value))
for (const value of ['4100', 4000, '4100.0']) assert.equal(rateValid('exchange_rate', value), true, String(value))
assert.equal(rateValid('change_exchange_rate', ''), true, 'an empty change rate means the main one')
assert.equal(rateValid('change_exchange_rate', '0'), false)

const present = { exchange_rate: '4100', change_exchange_rate: '' }
assert.deepEqual(rateJumps({ exchange_rate: '410' }, present), [{ from: 4100, to: 410 }])
assert.deepEqual(rateJumps({ exchange_rate: '4000' }, present), [])
assert.deepEqual(rateJumps({ change_exchange_rate: '41000' }, present), [{ from: 4100, to: 41000 }])
assert.deepEqual(rateJumps({ change_exchange_rate: '' }, present), [])
assert.deepEqual(rateJumps({ tax_rate: '10' }, present), [])

const worker = readFileSync(new URL('../../cloudflare/src/routes/settings.ts', import.meta.url), 'utf8')
assert.ok(worker.includes(`for (const key of [${RATE_KEYS.map((key) => `'${key}'`).join(', ')}])`), 'the Worker checks both rates')
assert.ok(worker.includes('!/^\\d+(\\.0+)?$/.test(raw) || !(Number(raw) > 0)'), 'by the same rule')
const page = readFileSync(new URL('../src/components/utils-settings/Settings.tsx', import.meta.url), 'utf8')
assert.match(page, /rateValid\(key,[\s\S]*?rateJumps\([\s\S]*?askToConfirm\([\s\S]*?await saveSettings\(changed/, 'refused and asked before the save')
console.log('PASS exchange rates: refused when not a whole number above 0, asked when far from the present one')
