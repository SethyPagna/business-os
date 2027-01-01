import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import './branchProductsSurface.test.ts'

const source = fs.readFileSync(new URL('../src/components/branches/Branches.tsx', import.meta.url), 'utf8')
const hubSource = fs.readFileSync(new URL('../src/components/branches/BranchesHubPage.tsx', import.meta.url), 'utf8')
const inventorySource = fs.readFileSync(new URL('../src/components/inventory/Inventory.tsx', import.meta.url), 'utf8')

test('Branches exposes one compact standalone date range and one Export action', () => {
  assert.equal((source.match(/<StatsRangeRow/g) || []).length, 1)
  assert.doesNotMatch(source, /<DateTimeRangePicker/)
  assert.equal((source.match(/onClick=\{openBranchExport\}/g) || []).length, 1)
  assert.match(source, /showDateRange \? \([\s\S]*?<StatsRangeRow/)
  assert.match(source, /actions=\{branchExportButton\}/)
})

test('the hub owns one range for Overview and Transfers after Inventory moves out', () => {
  assert.match(hubSource, /const \[sharedDateRange, setSharedDateRange\] = useTodayRange\(\)/)
  assert.doesNotMatch(hubSource, /hostSection="products"/)
  assert.equal((hubSource.match(/dateRange=\{sharedDateRange\}/g) || []).length, 1)
  assert.match(hubSource, /<BranchesSection[\s\S]{0,300}view=\{records \? 'transfers' : 'branches'\}[\s\S]{0,300}dateRange=\{sharedDateRange\}[\s\S]{0,160}onDateRangeChange=\{setSharedDateRange\}[\s\S]{0,160}showDateRange/)
  assert.match(inventorySource, /const stripRange = dateRange \?\? localStripRange/)
  assert.match(inventorySource, /const handleStripRangeChange = onDateRangeChange \?\? setLocalStripRange/)
  assert.match(inventorySource, /range=\{stripRange\} onRangeChange=\{handleStripRangeChange\}/)
  // The products range row lives in the same sticky wrapper as the search
  // row, per the app-wide sticky search + date rows convention, and only
  // when the stats strip is not already drawing that one control.
  assert.match(inventorySource, /showProductsSection && !showInventoryStats \? \([\s\S]{0,400}<StatsRangeRow/)
  // Stock cards stay unscoped: the stats key never grows date dimensions.
  // G37 added the ranked-search request key (the search text/ranked ids the
  // shared index produced) to that scope, which is search-only: still no
  // range, date or time dimension may enter it.
  const statsScope = inventorySource.match(/const inventoryStatsScope = JSON\.stringify\((\[[^\]]*\])\)/)?.[1] || ''
  assert.equal(statsScope, '[branchFilter, deferredSearch, searchMode, productSearchParamsKey]')
  assert.doesNotMatch(statsScope, /range|Range|date|Date|time|Time/)
})

// N10 sibling parity: SKU left the Products tab, so the Overview per-branch
// stock cards must not keep printing it either -- SKU is now shown only on a
// product's own detail surfaces, nowhere in the Branches hub.
test('Branches overview stock cards no longer print a SKU line', () => {
  assert.doesNotMatch(source, /font-mono text-\[10px\] leading-tight text-gray-400">\{product\.sku\}/)
  assert.doesNotMatch(source, /\{product\.sku \? </, 'no conditional SKU sub-line is rendered in any card')
  // The two-line rail preserves the original full name, including its suffix.
  // Native full-tail/keyboard behavior is covered by productNameRail.test.ts.
  assert.match(source, /className="min-w-0 font-medium text-gray-800 dark:text-gray-200"><ProductNameRail name=\{String\(\(product\.name\) \?\? ''\)\} \/>/, 'the stock card keeps its original product name and typography in the shared rail')
  assert.doesNotMatch(source, /<ProductNameRail[^>]*(?:truncate|line-clamp-|\.slice\()/, 'the rail must receive full text without a local truncation contract')
  // The CSV export keeps its SKU column: an extract is data, not screen copy.
  assert.match(source, /SKU: product\.sku \|\| ''/)
})

test('Branches retains Overview with its Transfer records, and RFID, without duplicate Inventory products', () => {
  assert.match(hubSource, /type BranchesHubSection = 'overview' \| 'rfid'/)
  assert.match(hubSource, /id: 'overview'.*'Overview'/)
  assert.doesNotMatch(hubSource, /id: 'products'/)
  assert.doesNotMatch(hubSource, /id: 'transfers'/, 'Transfer records are a section of the overview, not a tab')
  assert.doesNotMatch(hubSource, /hostSection="products"/)
  assert.match(hubSource, /navigateTo\('inventory', hubAnchor\('inventory', 'products'\)\)/)
  assert.doesNotMatch(hubSource, /hostSection="movements"/)
  assert.match(hubSource, /focus === 'movements'\) navigateTo\('products'\)/)
  assert.ok((hubSource.match(/showSectionNavigation=\{false\}/g) || []).length >= 1)
  assert.match(hubSource, /onViewChange=\{\(next\) => navigateTo\('branches', next === 'transfers' \? RECORDS_ANCHOR : OVERVIEW_ANCHOR\)\}/, 'the switch is a navigation, so the address carries the view')
  assert.match(source, /const tab = view \?\? internalTab/)
  assert.match(source, /data-branch-view=\{id\}/)
  assert.match(inventorySource, /export type InventoryHostSection = 'all' \| 'stats' \| 'products' \| 'movements' \| 'rfid'/)
})

test('the shared branch range scopes both transfer history and its export', () => {
  assert.match(source, /const branchDateRange = dateRange \?\? localBranchDateRange/)
  assert.equal((source.match(/continuousRangeParams\(branchDateRange\)/g) || []).length, 2)
  assert.match(source, /onRangeChange=\{\(range\) => \{\s*handleBranchDateRangeChange\(range\)\s*setTransferPage\(1\)/)
  assert.doesNotMatch(source, /transferStartDate|transferEndDate/)
})

test('embedded Branches removes its duplicate picker and keeps actions on one row', () => {
  assert.match(source, /\{!showDateRange \? <div className="flex min-w-0 items-stretch justify-end gap-1 overflow-x-auto pt-1">[\s\S]*?\{branchExportButton\}/)
  assert.equal((source.match(/const branchExportButton = canExportBranch \? \(/g) || []).length, 1)
  assert.ok((hubSource.match(/showDateRange/g) || []).length >= 1)
  assert.match(source, /data-branch-tool="history"[\s\S]{0,80}<ActionHistoryBar/)
  assert.match(source, /leading=\{tab === 'branches'[\s\S]*?aria-expanded=\{statsOpen\}/)
  assert.match(source, /actions=\{branchExportButton\}/)
})

test('Export follows the visible branch section and transfer remains icon plus label', () => {
  assert.match(source, /load: exportOpen\.tab === 'transfers' \? readTransferExport\(exportOpen\) : readStockExport\(exportOpen\)/)
  assert.match(source, /fileBaseName=\{exportOpen\.tab === 'transfers' \? 'branch-transfers' : 'branch-stock'\}/)
  assert.match(source, /runConcurrentTasks<BranchRecord, Array<Record<string, unknown>> \| null>[\s\S]*?\{ concurrency: 4 \}/)
  assert.doesNotMatch(source, /Promise\.all\(branches\.map/)
  assert.match(source, /<ArrowRightLeft className="h-4 w-4 shrink-0" \/>[\s\S]{0,180}<span>\{tr\('transfer', 'Transfer'\)\}<\/span>/)
})

test('Transfer is permission gated and available from both hub-controlled branch views', () => {
  assert.match(source, /const canTransferStock = can\('branches', 'transfer'\)/)
  assert.match(source, /\{canTransferStock \? \([\s\S]{0,900}onClick=\{\(\) => setModal\('transfer'\)\}/)
  assert.doesNotMatch(source, /tab === 'branches'[\s\S]{0,160}canTransferStock/)
  assert.ok((hubSource.match(/<BranchesSection/g) || []).length >= 1)
})

test('transfer rows use compact traceable references and restrained semantic columns', () => {
  assert.match(source, /function formatTransferReference/)
  assert.match(source, /return value \? `TRF-\$\{value\}` : 'TRF—'/)
  assert.equal((source.match(/\{formatTransferReference\(transfer\.id\)\}/g) || []).length, 2, 'mobile and desktop rows keep the TRF reference')
  assert.equal((source.match(/title=\{`\$\{tr\('transfer', 'Transfer'\)\} #\$\{transfer\.id\}`\}/g) || []).length, 2, 'both TRF references keep their full-id tooltip')
  assert.doesNotMatch(source, /formatTransferReference\(transfer\.id\)[\s\S]{0,180}tr\('transfer', 'Transfer'\)/, 'TRF already conveys the record type, so rows do not repeat a Transfer badge or suffix')
  assert.equal((source.match(/\{formatTransferDate\(transfer\.created_at\)\}/g) || []).length, 3, 'the card, the row, and the row beside open details keep the transfer date')
  assert.match(source, /tr\('reference', 'Reference'\)/)
  assert.match(source, /tr\('route', 'Route'\)/)
  assert.match(source, /data-tone="violet"/)
  assert.match(source, /data-tone="blue"/)
  assert.match(source, /className="table-bordered w-full text-xs beside-table" style=\{\{ minWidth: 680 \}\}/)
  const tableStart = source.indexOf('<table className="table-bordered w-full text-xs beside-table"')
  const tableEnd = source.indexOf('</table>', tableStart)
  const transferTable = source.slice(tableStart, tableEnd)
  assert.doesNotMatch(transferTable, /tr\('from_branch', 'From'\)|tr\('to_branch', 'To'\)/)
  assert.ok((source.match(/<ArrowRight className="h-3 w-3 shrink-0 text-gray-400"/g) || []).length >= 2)
})

test('transfer pagination keeps the server total and page-size controls', () => {
  assert.match(source, /setTransferTotal\(Math\.max\(0, Number\(pageResult\.total\) \|\| 0\)\)/)
  assert.ok((source.match(/<PaginationControls/g) || []).length >= 1)
  assert.ok((source.match(/onPageSizeChange=\{\(size\) => \{ setTransferPageSize\(size\); setTransferPage\(1\) \}\}/g) || []).length >= 1)
})
