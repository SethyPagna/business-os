// Owner, 26 Dec: a field a save refuses without carries the red asterisk (shared/fieldMarks.tsx), turns red
// when it is left empty, and no label types its own asterisk or says "required".
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { buildSync } from 'esbuild'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const src = fileURLToPath(new URL('../src/', import.meta.url))

const bundle = buildSync({ entryPoints: [path.join(src, 'components/shared/fieldMarks.tsx')], bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic', external: ['react', 'react-dom'], write: false, logLevel: 'silent' })
const loaded = { exports: {} as Record<string, any> }
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), loaded, loaded.exports)
const { RequiredMark } = loaded.exports
const drawn = renderToStaticMarkup(React.createElement(RequiredMark, {}))
assert.match(drawn, /^<span aria-hidden="true"[^>]*text-red-600[^>]*>\*<\/span>$/, 'the mark is one red asterisk')
assert.equal(renderToStaticMarkup(React.createElement(RequiredMark, { show: false })), '', 'no mark once the need is met')

const FORMS = [
  'auth/password/NewPasswordFields', 'branches/BranchForm', 'branches/TransferModal', 'catalog/CatalogAccountSection', 'catalog/ManagePromotionsModal',
  'contacts/CustomerFormModal', 'contacts/CustomerGenderChoice', 'contacts/DeliveryTab', 'contacts/SuppliersTab', 'fees/FeeForm',
  'pos/POSQuickAddModals', 'products/forms/ProductForm', 'products/forms/VariantFormModal', 'promotions/PromotionsPage',
  'returns/EditReturnModal', 'users/UserProfileModal', 'users/Users',
  'shared/useConfirmDialog', 'shifts/ShiftCountFields', 'utils-settings/AuditRetentionSetting', 'utils-settings/Backup', 'utils-settings/OtpModal', 'utils-settings/ResetData',
]
for (const form of FORMS) {
  const code = fs.readFileSync(path.join(src, 'components', `${form}.tsx`), 'utf8')
  assert.match(code, /<RequiredMark[ /]/, `${form} marks its needed fields with RequiredMark`)
  assert.doesNotMatch(code, /(\}|' : ''\}) ?\*<\/(label|span)>|\? ' \*' : ''\}/, `${form} types no asterisk of its own after a label`)
}

const promotions = fs.readFileSync(path.join(src, 'components/promotions/PromotionsPage.tsx'), 'utf8')
assert.doesNotMatch(promotions, /' \*'| \*`\}/, 'no asterisk typed into a placeholder')
for (const form of ['utils-settings/AuditRetentionSetting', 'utils-settings/Backup']) {
  assert.match(fs.readFileSync(path.join(src, 'components', `${form}.tsx`), 'utf8'), /INVALID_INPUT_CLASS : ''/, `${form}: a refused empty field turns red`)
}
// Selling, Wholesale, Cost, in that order.
for (const [form, marks] of [
  ['products/forms/ProductForm', ['valueUsd={form.selling_price_usd}', 'valueUsd={form.wholesale_price_usd}', 'valueUsd={canViewCosts ? form.cost_price_usd']],
  ['products/forms/VariantFormModal', ['id="variant-form-selling-price"', 'id="variant-form-wholesale-price"', 'id="variant-form-cost-price"']],
] as const) {
  const code = fs.readFileSync(path.join(src, 'components', `${form}.tsx`), 'utf8')
  const places = marks.map((mark) => code.indexOf(mark))
  assert.ok(places.every((at) => at > 0) && places[0] < places[1] && places[1] < places[2], `${form}: Selling, Wholesale, Cost`)
}

for (const lang of ['en', 'km']) {
  const pack = JSON.parse(fs.readFileSync(path.join(src, 'lang', `${lang}.json`), 'utf8'))
  assert.doesNotMatch(pack.cancel_note_required, /[(*]/, `${lang}: the cancel note label carries no "required" word`)
}

console.log(`PASS needed fields are marked by one red asterisk on ${FORMS.length} form files`)
