import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { buildInventoryProductsSearchParams } from '../src/components/inventory/inventoryProductsQuery.ts'

test('Inventory sends exact Cambodia endpoint timestamps and changes requests when only hours change', () => {
  const base = { branchFilter: 'all', query: '', searchMode: 'and', page: 1, pageSize: 20, salesFigures: true }
  const range = { startDate: '2026-09-05', endDate: '2026-09-06', startTime: '09:00', endTime: '11:00' }
  const query = buildInventoryProductsSearchParams({ ...base, range })
  assert.equal((query as Record<string, unknown>).createdFrom, '2026-09-05 02:00:00')
  assert.equal((query as Record<string, unknown>).createdTo, '2026-09-06 04:01:00')
  assert.notDeepEqual(query, buildInventoryProductsSearchParams({ ...base, range: { ...range, startTime: '10:00' } }))
  assert.throws(() => buildInventoryProductsSearchParams({ ...base, range: { ...range, endDate: range.startDate, startTime: '18:00', endTime: '08:00' } }), RangeError)
})

test('Inventory loaders, cache scopes and stats export retain hours with continuous picker semantics', () => {
  const source = fs.readFileSync(new URL('../src/components/inventory/Inventory.tsx', import.meta.url), 'utf8')
  assert.equal((source.match(/continuousRangeParams\(range\)|continuousRangeParams\(stripRange\)/g) || []).length, 2)
  assert.match(source, /continuousRangeParams\(range \|\| \{\}\)/, 'the movements export reads the hours chosen in its window')
  assert.match(source, /pageRange=\{movementExport\.range\}[\s\S]{0,40}showTime[\s\S]{0,40}continuous/)
  assert.match(source, /productsScope = JSON\.stringify\(\[[^\]]*salesRange\.startTime[^\]]*salesRange\.endTime/)
  assert.match(source, /setProductsPage\(1\)\s*\}, \[[^\]]*salesRange\.endTime[^\]]*salesRange\.startTime/)
  assert.match(source, /<StatsRangeRow[^>]*showTime[^>]*continuous/s)
  assert.match(source, /setStatsExportRange\(\{ \.\.\.stripRange \}\)/)
  assert.match(source, /initial=\{statsExportRange\}[\s\S]{0,300}showTime[\s\S]{0,40}continuous/)
})

test('Branch transfers send shared continuous hours in list/export and refresh when hours change', () => {
  const source = fs.readFileSync(new URL('../src/components/branches/Branches.tsx', import.meta.url), 'utf8')
  assert.equal((source.match(/continuousRangeParams\(branchDateRange\)/g) || []).length, 2)
  assert.match(source, /<StatsRangeRow[\s\S]{0,100}continuous[\s\S]{0,100}showTime=\{tab === 'transfers'\}/)
  assert.equal((source.match(/branchDateRange\.endTime, branchDateRange\.startTime/g) || []).length, 1, 'the list reloads when the hours change')
  // The export reader is made anew on every draw, so it reads the hours on screen without a list of its own.
  assert.match(source, /const readTransferExport = \(opened: [^)]*\) => async \(\{ signal, onProgress \}: ExportRequest\)/)
})
