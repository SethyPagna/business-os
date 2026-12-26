// The Add product form keeps its request id in the saved draft, so closing, minimizing or reloading the form and pressing
// Save again repeats the SAME request (the Worker then adds the starting stock once). The id goes when the save succeeds
// and when the draft is discarded.
//
// Run: node tests/productCreateRequestIdDraft.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { act } from 'react'
import { createHarness, propsOf } from './mountedComponentHarness.ts'
import { clearWorkDraft, readWorkDraft, scopedWorkDraftKey } from '../src/utils/workDrafts.ts'

const harness = await createHarness({ observe: ['api/methods.ts'] })
const user = { id: 1, organization_id: 1, role_code: 'admin', role_permissions: { all: true } }
const app = { user, page: 'products', t: () => '', notify() {}, settings: {}, language: 'en', can: () => true, hasPermission: () => true, getPermissionTier: () => 'all', canWriteToServer: true }
let matches: Array<Record<string, unknown>> = []
const doubles = { 'api/methods.ts': { searchProducts: async () => ({ items: matches }),getProductFilters: async () => ({ categories: [], brands: [] }) } }
const sent: string[] = []
let answer: 'lost' | 'saved' = 'lost'
const props = {
  product: null, draftScope: 'request-id', categories: [], units: [], branches: [], user, t: (key: string) => key === 'save' ? 'Save' : '',
  usdSymbol: '$', khrSymbol: '៛', exchangeRate: 4100, onClose() {},
  onSave: async (payload: Record<string, unknown>) => {
    sent.push(String(payload.client_request_id || ''))
    // Longer than the draft's write delay: a write made during the save must not keep the draft from being cleared.
    await new Promise(resolve => setTimeout(resolve, 1000))
    if (answer === 'lost') throw new Error('Request timed out')
  },
}
const draftKey = () => scopedWorkDraftKey('product_new_request-id')
const open = () => harness.mount({ component: 'components/products/forms/ProductForm.tsx', props, app, doubles })
type Form = Awaited<ReturnType<typeof open>>
const nameField = (form: Form) => form.find(node => node.id === 'product-name', 'name')
const typeName = (form: Form, value: string) => act(async () => { (propsOf(nameField(form)).onChange as (event: unknown) => void)({ target: { value } }) })
const press = async (form: Form) => {
  const before = sent.length
  await form.click(form.button('Save'))
  await form.click(form.button('Create Products'))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 1200)) })
  assert.equal(sent.length, before + 1, 'the save reached the host')
}

try {
  const first = await open()
  await typeName(first, 'Repeat product')
  await press(first)
  assert.ok(sent[0].length >= 8, `the form sends a request id (${JSON.stringify(sent[0])})`)
  await press(first)
  assert.equal(sent[1], sent[0], 'the same id on a second press')
  await first.unmount()

  const reopened = await open()
  assert.equal(propsOf(nameField(reopened)).value, 'Repeat product', 'the draft came back')
  await typeName(reopened, 'Repeat product corrected')
  answer = 'saved'
  await press(reopened)
  assert.equal(sent[2], sent[0], 'the same id after closing and reopening the form')
  assert.equal(readWorkDraft(draftKey()), null, 'a successful save drops the draft and its id')
  await reopened.unmount()

  const fresh = await open()
  await typeName(fresh, 'Next product')
  answer = 'lost'
  await press(fresh)
  assert.notEqual(sent[3], sent[0], 'a new id after a success')
  await fresh.unmount()
  clearWorkDraft(draftKey()) // what Discard does

  const discarded = await open()
  await typeName(discarded, 'Next product')
  await press(discarded)
  assert.notEqual(sent[4], sent[3], 'a new id after the draft is discarded')
  await discarded.unmount()
  console.log('PASS the add product request id lives as long as its draft')

  // "Use name … and group automatically" rebuilds the form between the two presses. The host adds stock once per id.
  clearWorkDraft(draftKey())
  matches = [{ id: 9, name: 'Group Name', barcode: '8801111111111', selling_price_usd: 4 }]
  const grouped = await open()
  await typeName(grouped, 'group name')
  await act(async () => { (propsOf(grouped.find(node => node.id === 'product-barcode', 'barcode')).onChange as (event: unknown) => void)({ target: { value: '8802222222222' } }) })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 900)) })
  const before = sent.length
  await grouped.click(grouped.button('Save'))
  await grouped.click(grouped.button(/group automatically/))
  await grouped.click(grouped.button('Create Products'))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 1200)) })
  assert.equal(sent.length, before + 1, 'the first save reached the host')
  assert.equal(propsOf(nameField(grouped)).value, 'Group Name', 'the button took the group spelling')
  await press(grouped)
  assert.equal(new Set(sent.slice(before)).size, 1, `one stock addition over both presses (ids ${sent.slice(before).join(', ')})`)
  await grouped.unmount()
  console.log('PASS grouping by name keeps the request id')

  // A kept draft with another product typed over it still sends its id (the first save may have added stock), so the
  // refusal has to say the way out, and that way out has to work from the screen.
  clearWorkDraft(draftKey())
  matches = []
  const kept = await open()
  await typeName(kept, 'Unconfirmed product')
  await press(kept)
  await kept.unmount()
  const overtyped = await open()
  await typeName(overtyped, 'A different product')
  await press(overtyped)
  assert.equal(sent.at(-1), sent.at(-2), 'the id stays until the draft is discarded')
  for (const pack of ['en', 'km']) {
    const sentence = JSON.parse(readFileSync(new URL(`../src/lang/${pack}.json`, import.meta.url), 'utf8')).product_already_saved
    assert.match(sentence, pack === 'en' ? /discard this form/i : /បោះបង់/, `${pack}: the refusal says to discard the form`)
  }
  await overtyped.click(overtyped.find(node => node.tagName === 'BUTTON' && String(propsOf(node).className || '') === 'btn-secondary min-h-11', 'cancel'))
  await overtyped.click(overtyped.button('Discard'))
  assert.equal(readWorkDraft(draftKey()), null, 'Cancel then Discard drops the draft')
  await overtyped.unmount()
  const next = await open()
  await typeName(next, 'A different product')
  await press(next)
  assert.notEqual(sent.at(-1), sent.at(-2), 'a new id for the new product')
  await next.unmount()
  console.log('PASS a kept draft keeps its id, and discarding it from the form frees the next product')
} finally {
  await harness.close()
}
