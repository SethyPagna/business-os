import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describeCountScope } from '../src/components/inventory/inventoryCheckScopeText.ts'

// Review, 27 Dec 2026: several choices reached the words of a count and of an issued task as raw codes ("in_stock,low_stock").
for (const language of ['en', 'km']) {
  const pack = JSON.parse(readFileSync(new URL(`../src/lang/${language}.json`, import.meta.url), 'utf8')) as Record<string, string>
  const t = (key: string) => pack[key] ?? key
  const filters = { branchId: '', stockState: 'low_stock,out_of_stock', checkState: 'not_checked,waiting', checkedOn: '', brand: 'Dior,Lancome', category: 'Serum', sortBy: 'name' as const, sortDirection: 'asc' as const, group: '' as const }
  const text = describeCountScope(t, { query: '', filters, stateApplies: true })
  assert.ok(!/low_stock|out_of_stock|not_checked|waiting/.test(text), `${language}: no codes (${text})`)
  assert.ok(text.includes(`${t('low_stock')}, ${t('out_of_stock')}`), `${language}: each stock state in words`)
  assert.ok(text.includes(`${t('inventory_check_status_not_checked')}, ${t('inventory_check_approval_pending')}`), `${language}: each check state in words`)
  assert.ok(text.includes('Dior, Lancome'), `${language}: the brands read as a list`)
}
console.log('inventoryCheckScopeWords passed: several choices are said in words')
