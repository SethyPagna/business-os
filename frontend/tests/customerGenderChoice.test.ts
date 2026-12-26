// A new customer's gender is chosen with one tap before Save; editing an old customer never blocks.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
const choice = read('../src/components/contacts/CustomerGenderChoice.tsx')
const form = read('../src/components/contacts/CustomerFormModal.tsx')
const quickAdd = read('../src/components/pos/POSQuickAddModals.tsx')
const pos = read('../src/components/pos/POS.tsx')
const en = JSON.parse(read('../src/lang/en.json')) as Record<string, string>
const km = JSON.parse(read('../src/lang/km.json')) as Record<string, string>

assert.match(choice, /role="radiogroup"/, 'the choices are one-tap rectangles')
assert.match(choice, /aria-invalid=/)
assert.match(choice, /\['', 'not_known', 'Not known'\]/, 'Not known stores the empty value')
assert.match(choice, /grid-cols-4/, 'one row of four')
assert.match(choice, /min-h-11/, '44 px high on touch')
assert.match(choice, /<RequiredMark show=\{required\} \/>/, 'the red asterisk follows the required prop')

assert.match(form, /useState\(Boolean\(customer\)\)/, 'nothing is chosen for a new customer; an old blank one shows Not known')
assert.match(form, /<CustomerGenderChoice[^]*?id="customer-form-gender"[^]*?required=\{!customer\}/, 'asterisk only for a new customer')
assert.match(form, /if \(!genderChosen\) \{\s*setLocalError\(tr\(t, 'gender_required'/, 'Save is refused until one is tapped')
assert.doesNotMatch(form, /AppSelect|role="radiogroup"/, 'one shared choice, no drop list')

assert.match(quickAdd, /<CustomerGenderChoice[^]*?id="pos-quick-customer-gender"[^]*?value=\{newCustomerForm\.gender\}/, 'the till box asks with the same choice')
assert.match(pos, /if \(newCustomerForm\.gender === undefined\) \{\s*setCustomerGenderRefused\(true\)/, 'the till refuses to create without a choice')
assert.match(pos, /setCustomerGenderRefused\(false\); setShowAddCustomer\(true\)/, 'the red frame is cleared when the box is opened again')

const list = read('../src/components/contacts/CustomersTab.tsx')
assert.match(list, /id: 'gender-unspecified', label: tr\(t, 'no_gender', 'No gender'\)/, 'the Customers filter names the blank ones No gender')

for (const key of ['not_known', 'gender_required', 'no_gender']) {
  assert.ok(en[key] && km[key], `${key} exists in both packs`)
}

console.log('customerGenderChoice: ok')
