// A new customer's gender is chosen with one tap before Save; editing an old customer never blocks.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
const form = read('../src/components/contacts/CustomerFormModal.tsx')
const en = JSON.parse(read('../src/lang/en.json')) as Record<string, string>
const km = JSON.parse(read('../src/lang/km.json')) as Record<string, string>

assert.match(form, /useState\(Boolean\(customer\)\)/, 'nothing is chosen for a new customer; an old blank one shows Not known')
assert.match(form, /role="radiogroup"/, 'the choices are one-tap rectangles')
assert.match(form, /\['', 'not_known', 'Not known'\]/, 'Not known stores the empty value')
assert.match(form, /if \(!genderChosen\) \{\s*setLocalError\(tr\(t, 'gender_required'/, 'Save is refused until one is tapped')
assert.match(form, /\{tr\(t, 'gender', 'Gender'\)\}\{customer \? '' : ' \*'\}/, 'asterisk only for a new customer')
assert.doesNotMatch(form, /AppSelect/, 'the drop list is gone')
const list = read('../src/components/contacts/CustomersTab.tsx')
assert.match(list, /id: 'gender-unspecified', label: tr\(t, 'no_gender', 'No gender'\)/, 'the Customers filter names the blank ones No gender')

for (const key of ['not_known', 'gender_required', 'no_gender']) {
  assert.ok(en[key] && km[key], `${key} exists in both packs`)
}

console.log('customerGenderChoice: ok')
