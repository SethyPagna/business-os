// "View supplier" (product_supplier_view), owner 26 Dec 2026: the page follows the server. Without it there is no supplier column, detail line,
// report section or export field. The server side is cloudflare/scripts/test-supplier-view-pure.cjs.
//
// Run: node tests/supplierViewRight.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { canViewSupplier } from '../src/utils/supplierAccess.ts'
import { productColumnsFor } from '../src/components/products/config/productTableColumns.ts'

const read = (file: string) => fs.readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const user = (permissions: Record<string, unknown>, role = 'employee') => ({ role_code: role, role_permissions: JSON.stringify(permissions) })

test('an explicit grant or an administrator only; absent is no', () => {
  assert.equal(canViewSupplier(user({}, 'admin')), true)
  assert.equal(canViewSupplier(user({ product_supplier_view: true })), true)
  assert.equal(canViewSupplier(user({ products: true })), false)
  assert.equal(canViewSupplier(null), false)
})

test('the Products table has no supplier column without it', () => {
  const keys = (supplier: boolean) => productColumnsFor({ canViewCosts: true, canViewSupplier: supplier }).map((column) => column.key)
  assert.ok(keys(true).includes('supplier'))
  assert.ok(!keys(false).includes('supplier'))
  assert.ok(!productColumnsFor({ canViewCosts: true }).some((column) => column.key === 'supplier'), 'absent is no')
})

test('every product surface that names a supplier asks', () => {
  for (const file of [
    'components/products/Products.tsx', 'components/products/surfaces/ProductDetailReport.tsx', 'components/pos/ProductDetailSheet.tsx',
    'components/inventory/ProductDetailModal.tsx', 'components/products/StockInSessionsSection.tsx', 'components/products/StockChangeSection.tsx',
  ]) assert.match(read(file), /canViewSupplier/, file)
})

test('the role editor offers it, on for the full role and off for the Employee default', () => {
  assert.match(read('components/users/permissionDefinitions.ts'), /key: 'product_supplier_view'/)
  const presets = read('components/users/rolePresetDefaults.ts')
  assert.equal((presets.match(/product_supplier_view: true/g) || []).length, 1)
  assert.equal((presets.match(/product_supplier_view: false/g) || []).length, 1)
})
