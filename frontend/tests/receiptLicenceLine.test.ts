// The licence number: saved as a business detail, switched in receipt settings, one printed line only when filled.
// Run: node tests/receiptLicenceLine.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8')
const receipt = read('../src/components/receipt/Receipt.tsx')
assert.match(receipt, /tpl\.show_license_number && settings\?\.license_number \? <div data-receipt-line="true"[^\n]*labelFor\(lang, 'licenseNumber'\)/, 'printed only when switched on and filled')
assert.equal(receipt.match(/licenseNumber: '/g)?.length, 2, 'named in both receipt languages')
for (const file of ['../../cloudflare/src/routes/settings.ts', '../src/utils/portalPermissions.ts', '../src/utils/settingsRefresh.ts', '../src/components/utils-settings/Settings.tsx']) {
  assert.match(read(file), /'license_number'/, `${file} knows the licence number`)
}
for (const file of ['../src/utils/receiptAppliedConfig.ts', '../src/components/receipt-settings/constants.ts']) {
  assert.match(read(file), /show_license_number: true/, `${file} switches it on`)
}
console.log('PASS the licence number has its box, its switch and one printed line')
