import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const frontendRoot = path.resolve(here, '..')
const repoRoot = path.resolve(frontendRoot, '..')

function read(relativePath: string): string {
  return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8').replace(/\r\n/g, '\n')
}

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const absolute = path.join(dir, entry.name)
    return entry.isDirectory() ? walk(absolute) : [absolute]
  })
}

let passed = 0
function check(name: string, fn: () => void): void {
  fn()
  passed += 1
  console.log(`PASS ${name}`)
}

const componentRoot = path.join(frontendRoot, 'src', 'components')
const componentFiles = walk(componentRoot).filter((file) => file.endsWith('.tsx'))
const relative = (file: string): string => path.relative(frontendRoot, file).replace(/\\/g, '/')
const pagerConsumers = componentFiles
  .filter((file) => /<PaginationControls\b/.test(fs.readFileSync(file, 'utf8')))
  .map(relative)
  .sort()

// Deliberately explicit: adding a paginated page requires adding it here and
// proves the UI-05 audit considered its total, cache and last-page behavior.
const expectedConsumers = [
  'src/components/branches/Branches.tsx',
  'src/components/catalog/catalogPagination.tsx',
  'src/components/contacts/ApInvoicesSection.tsx',
  'src/components/contacts/ArInvoicesSection.tsx',
  'src/components/contacts/ContactImportConflictsModal.tsx',
  'src/components/contacts/CustomerPurchasesReportModal.tsx',
  'src/components/contacts/DuplicatesTab.tsx',
  'src/components/contacts/SaleLinkConflictsSection.tsx',
  'src/components/contacts/shared.tsx',
  'src/components/contacts/StockInInvoicesSection.tsx',
  'src/components/contacts/SupplierPurchasesModal.tsx',
  'src/components/fees/FeesPage.tsx',
  'src/components/files/FilePickerModal.tsx',
  'src/components/files/FilesPage.tsx',
  'src/components/imports/ServerImportReviewScreen.tsx',
  'src/components/inventory/InventoryCheckHistoryFloat.tsx',
  'src/components/inventory/InventoryChecksPage.tsx',
  'src/components/inventory/InventoryMovementsSurface.tsx',
  'src/components/inventory/InventoryProductsSurface.tsx',
  'src/components/pos/POS.tsx',
  'src/components/products/MergeDuplicatesReviewModal.tsx',
  // Conflicts -> unknown cost / no barcode / barcode 0: Previous/Next over a keyset cursor stack (utils/productDataGapsPager.ts).
  'src/components/products/ProductCategoryNames.tsx',
  'src/components/products/ProductDataGapsSection.tsx',
  // Conflicts -> no brand / no category: the whole list arrives in one read and is paged on screen.
  'src/components/products/ProductFillDetailsList.tsx',
  'src/components/products/Products.tsx',
  'src/components/products/ProductsImageOnlyView.tsx',
  'src/components/products/SelectedConflictMergeReviewModal.tsx',
  'src/components/products/StockChangeSection.tsx',
  'src/components/products/StockInSessionsSection.tsx',
  'src/components/products/import/ProductImportConflictsModal.tsx',
  'src/components/products/import/ProductServerImportReviewScreen.tsx',
  'src/components/returns/Returns.tsx',
  'src/components/review/LegacyDeletedSalesSection.tsx',
  // Notes > Messages: no total is counted, the server says whether more follow; a page left empty by an answer steps back.
  'src/components/review/ReviewQueue.tsx',
  'src/components/sales/Sales.tsx',
  // Only the shift-selection list is paged, not the report document.
  'src/components/sales/reports/ShiftReport.tsx',
  'src/components/shared/NotificationCenter.tsx',
  'src/components/shifts/ShiftHistoryModal.tsx',
  // The Audit Log pages by keyset cursor (Load more), not by page number: see tests/auditLogView.test.ts.
].sort()

check('every audited paginated consumer is inventoried', () => {
  assert.deepStrictEqual(pagerConsumers, expectedConsumers)
  for (const file of pagerConsumers) {
    const source = read(`frontend/${file}`)
    assert.match(source, /<PaginationControls\b[\s\S]*?(?:totalItems=\{|totalItemsKnown=\{false\}[\s\S]*?hasNext=\{)/, `${file} must use an authoritative total, or the server's own word that more follow`)
    assert.match(source, /<PaginationControls\b[\s\S]*?onPageChange=\{/, `${file} must wire page changes`)
  }
})

// Owner 14 Nov: every pager is mounted at the top AND the bottom of its list, from ONE element
// (<TopPager>{pager}</TopPager> above, {pager} below) so there is one set of props and one request.
// Deliberately NOT yet done, each with its reason:
const topPagerPending: Record<string, string> = {
  'src/components/sales/Sales.tsx': 'owned by the sales-stats lane; add the shared top mount after it lands',
  'src/components/inventory/InventoryCheckHistoryFloat.tsx': 'owned by the Inventory Check lane',
  'src/components/inventory/InventoryChecksPage.tsx': 'owned by the Inventory Check lane',
  'src/components/sales/reports/ShiftReport.tsx': 'a shift picker, not a list of rows: one pager row under the search box is already at the top',
  'src/components/shared/NotificationCenter.tsx': 'stacked sections in a compact popover; owner to confirm (it has a Per-page selector of 10/20/50/100, so a section can hold many rows)',
  'src/components/catalog/catalogPagination.tsx': 'the storefront wrapper; CatalogProductsSection mounts it above and below',
}
// An exclusion reason is a claim; a false one hides a gap. NotificationCenter was excused as holding "a handful of rows" while its
// popover has a Per-page selector of 10/20/50/100, so the reason must not make that claim while the selector exists.
check('the NotificationCenter exclusion reason is true to its Per-page selector', () => {
  const popover = read('frontend/src/components/shared/NotificationCenter.tsx')
  assert.match(popover, /10, 20, 50, 100|[10, ?20, ?50, ?100]/, 'the popover still has a 10/20/50/100 selector (if this fails, revisit the reason)')
  assert.ok(!/handful/i.test(topPagerPending['src/components/shared/NotificationCenter.tsx']), 'the reason must not say the sections hold a handful of rows')
  assert.match(topPagerPending['src/components/shared/NotificationCenter.tsx'], /owner to confirm/)
})
check('every pager consumer mounts the same pager element above and below its list (or is listed as pending)', () => {
  for (const file of pagerConsumers) {
    if (topPagerPending[file]) continue
    const source = read(`frontend/${file}`)
    assert.match(source, /<TopPager>/, `${file} must render its pager through <TopPager> above the list`)
    assert.ok(!/<TopPager>\s*<PaginationControls/.test(source), `${file} must build the pager once and mount that same element twice`)
  }
  const catalogSection = read('frontend/src/components/catalog/CatalogProductsSection.tsx')
  assert.match(catalogSection, /<TopPager>\{catalogPager\}<\/TopPager>/, 'the storefront grid mounts its pager above')
  assert.match(catalogSection, /\{catalogPager\}<\/div>/, 'and below')
  // Negative control: a page that mounts its pager once is not considered done.
  assert.ok(!/<TopPager>/.test('<PaginationControls compact />'), 'negative control: a lone pager has no top mount')
})

// An inventory is not evidence if it can certify a file nothing renders.
// ArInvoicesSection.tsx sat in the list above -- paging correctly, clamping
// correctly, counting correctly -- while the only references to its name in
// the whole frontend were its own `export default` and this file's two path
// strings. docs/DATA-VISIBILITY-AND-CREDIT-AUDIT.md had asked for it to be
// mounted into the Customers tab; nothing was, so the audited behavior was
// unreachable and this test's green was about a file no user could open.
//
// So the inventory now also proves each entry is REACHED: some other module
// under src/ names it in a static or dynamic import. That is the weakest true
// statement available from source alone -- it does not prove a route renders
// it -- but it is exactly the gap that let an orphan through, and it is
// mechanical rather than a hand-kept list of "these ones are really mounted".
function importedBasenames(): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>()
  for (const file of walk(path.join(frontendRoot, 'src')).filter((f) => /\.(ts|tsx)$/.test(f))) {
    const source = fs.readFileSync(file, 'utf8')
    // `from './X'`, `from './X.tsx'` and `import('./X')` alike.
    for (const match of source.matchAll(/(?:from\s*|import\s*\(\s*)['"]([^'"]+)['"]/g)) {
      const spec = match[1]
      if (!spec.startsWith('.')) continue
      const base = path.basename(spec).replace(/\.(tsx|ts|js)$/, '')
      if (!map.has(base)) map.set(base, new Set())
      map.get(base)!.add(relative(file))
    }
  }
  return map
}

check('every inventoried paginated surface is reachable from the app', () => {
  const imports = importedBasenames()
  const importersOf = (file: string): string[] => {
    const base = path.basename(file).replace(/\.tsx$/, '')
    return [...(imports.get(base) || [])].filter((importer) => importer !== file).sort()
  }

  const orphans = expectedConsumers.filter((file) => importersOf(file).length === 0)
  assert.deepStrictEqual(
    orphans,
    [],
    'a paginated surface no module imports cannot be opened, so auditing its paging proves nothing -- mount it or drop it',
  )

  // Positive control. A resolver that silently matched everything (a bad
  // regex, an empty walk) would report zero orphans forever and the assertion
  // above would be a green that means nothing. So the same resolver is asked
  // about a name that is deliberately absent, and must say "nothing".
  assert.deepStrictEqual(
    importersOf('src/components/contacts/NoSuchPaginatedSurface.tsx'),
    [],
    'the reachability resolver must report a name nothing imports as unimported',
  )
  assert.ok(
    importersOf('src/components/contacts/ArInvoicesSection.tsx').includes('src/components/contacts/CustomersTab.tsx'),
    'the AR ledger is mounted by the Customers tab, mirroring how SuppliersTab mounts the supplier ledgers',
  )
})

check('the storefront pager offers the same 20/50/100 sizes as the admin pager', () => {
  const catalogPagination = read('frontend/src/components/catalog/catalogPagination.tsx')
  const controls = read('frontend/src/components/shared/PaginationControls.tsx')
  const sharedOptions = controls.match(/export const PAGE_SIZE_OPTIONS: number\[\] = \[([^\]]+)\]/)
  const catalogOptions = catalogPagination.match(/export const CATALOG_PAGE_SIZE_OPTIONS: number\[\] = \[([^\]]+)\]/)
  assert.ok(sharedOptions && catalogOptions, 'both pagers must declare their option list as a named constant')
  assert.strictEqual(catalogOptions[1].replace(/\s/g, ''), '20,50,100', 'the owner picked 20/50/100 for the storefront (2026-09-14)')
  assert.strictEqual(
    catalogOptions[1].replace(/\s/g, ''),
    sharedOptions[1].replace(/\s/g, ''),
    'storefront and admin page sizes stay the same three -- one server cap (100) serves both',
  )
  assert.match(catalogPagination, /export const CATALOG_DEFAULT_PAGE_SIZE = 50/, 'the storefront default stays 50')
  assert.match(catalogPagination, /onPageSizeChange=\{onPageSizeChange\}/, 'the storefront pager must forward the size handler')
})

// Hand-rolled pagers hid behind spelling: the old detector knew `t('next'` and `>Next<` only, so a modal that wrote
// `T('back', 'Back')` and a sheet that wrote `posCopy('Next', ...)` both passed as "no page-local paginator". A button whose
// label is Next/Previous (a pager always has one; a wizard-only "Back" is not a pager) in ANY translator spelling (t, tr, T, posCopy, copy...) or as plain text counts, and so does
// a hand-built "Page x of y" line.
//
// Spellings covered: any translator call (t, tr, T, translate, posCopy, copy...) with a previous/prev/next/next_page key, a `labels.next`
// property, plain Next/Previous text, a page data attribute, and an aria-label of "Next page"/"Previous page" in either quote style.
// The clickable element may be <button>, <Button> (a component, capital B) or a <div role="button">.
const manualPagerLabel = new RegExp(
  [
    String.raw`\b[A-Za-z]*(?:[tT]r?|[cC]opy|[tT]ranslate)\(\s*['"](?:previous|prev|next)(?:_page)?['"]`,
    String.raw`\blabels?\.(?:previous|prev|next)(?:Page)?\b`,
    String.raw`>\s*(?:Previous|Next)\s*<`,
    String.raw`data-[a-z-]*page=["']?(?:back|next|prev)`,
    String.raw`aria-label=(?:\{\s*)?['"](?:Previous|Next) page['"]`,
  ].join('|'),
  'i',
)
const manualPagerButtons = (source: string): string[] =>
  (source.match(/<(?:button|Button)\b[\s\S]*?<\/(?:button|Button)>|<div\b[^>]*\brole=["']button["'][\s\S]*?<\/div>/g) || []).filter((button) => manualPagerLabel.test(button))
const manualPageNumberLine = (source: string): boolean =>
  /\{\s*[A-Za-z]*\(\s*['"]page['"][^}]*\}\s*\{[^}]*\}\s*\{\s*[A-Za-z]*\(\s*['"]of['"]/.test(source) ||
  // "Page 2 / 5": the word, a value, a slash, a second value -- as JSX text or through a translator.
  /\bPage\s*\{[^}]*\}\s*\/\s*\{/.test(source) ||
  /\{\s*[A-Za-z]*\(\s*['"]page['"][^}]*\}\s*\{[^}]*\}\s*\/\s*\{/.test(source)
check('no page-local Previous/Next or Page x of y paginator remains', () => {
  const allowed = new Map<string, string>([
    ['src/components/products/Products.tsx', 'image-lightbox navigation, not row pagination'],
    ['src/components/shared/PaginationControls.tsx', 'the shared pager itself'],
    ['src/components/shared/ExportStepsDialog.tsx', 'Back and Next between the steps of the export window, not row pagination'],
    ['src/components/stock-session/StockSessionLineEntry.tsx', 'Next from the window of one product to the review of its stock session, not row pagination'],
    ['src/components/pos/ProductDetailSheet.tsx', 'PillPager: Back, dots, Next over the branch pills of one product (a picker of a handful of branches, not a list of rows)'],
  ])
  const offenders = componentFiles
    .filter((file) => {
      const source = fs.readFileSync(file, 'utf8')
      return manualPagerButtons(source).length > 0 || manualPageNumberLine(source)
    })
    .map(relative)
    .filter((file) => !allowed.has(file))
  assert.deepStrictEqual(offenders, [])

  assert.equal(
    manualPagerButtons("<section>{tr('previous', 'Previous')} review values</section>").length,
    0,
    'negative control: historical Previous text is not a page-local paginator',
  )
  assert.equal(
    manualPagerButtons("<button type=\"button\">{tr('previous', 'Previous')}</button>").length,
    1,
    'positive control: a manual Previous button is still detected',
  )
  // The two spellings that slipped through, plus the data-attribute and page-number forms.
  assert.equal(manualPagerButtons("<button type=\"button\">{T('next', 'Next')}</button>").length, 1, "positive control: a capital-T translator spelling is detected")
  assert.equal(manualPagerButtons("<button type=\"button\">{posCopy('Next', 'Next')}</button>").length, 1, 'positive control: posCopy spelling is detected')
  assert.equal(manualPagerButtons('<button type="button" data-merge-preview-page="next">go</button>').length, 1, 'positive control: a page data attribute is detected')
  assert.equal(manualPageNumberLine("{T('page', 'Page')} {page} {T('of', 'of')} {pages}"), true, 'positive control: a hand-built Page x of y line is detected')
  assert.equal(manualPageNumberLine("<p>{t('page_size')} {t('of_total')}</p>"), false, 'negative control: unrelated keys are not a page line')
  // The spellings the Opus re-review found surviving the earlier detector.
  assert.equal(manualPagerButtons("<Button onClick={go}>{t('next_page')}</Button>").length, 1, "positive control: a capital-B <Button> with t('next_page')")
  assert.equal(manualPagerButtons("<button>{t('prev')}</button>").length, 1, "positive control: t('prev')")
  assert.equal(manualPagerButtons("<button>{translate('next')}</button>").length, 1, "positive control: translate('next')")
  assert.equal(manualPagerButtons('<button>{labels.next}</button>').length, 1, 'positive control: labels.next')
  assert.equal(manualPagerButtons("<button aria-label='Next page'><Icon /></button>").length, 1, "positive control: aria-label='Next page'")
  assert.equal(manualPagerButtons('<button aria-label="Previous page"><Icon /></button>').length, 1, 'positive control: aria-label="Previous page"')
  assert.equal(manualPagerButtons("<div role=\"button\" tabIndex={0}>{t('next')}</div>").length, 1, 'positive control: a div role=button')
  assert.equal(manualPageNumberLine('Page {page} / {pages}'), true, 'positive control: "Page x / y"')
  assert.equal(manualPageNumberLine("{t('page')} {page} / {pages}"), true, 'positive control: translated "Page x / y"')
  assert.equal(manualPagerButtons("<div role=\"button\">{t('open')}</div>").length, 0, 'negative control: a non-pager div role=button')
  assert.equal(manualPagerButtons("<Button>{t('save')}</Button>").length, 0, 'negative control: a non-pager <Button>')
})

// Every pager ELEMENT is mounted above too. A file-level "contains <TopPager>" check let a second pager (the lines of an
// opened invoice) stay bottom-only beside a list that had both; so count elements against top mounts per file.
check('every <PaginationControls> element has a top mount, or is a documented exception', () => {
  const unmounted = new Map<string, { elements: number; reason: string }>([
    ['src/components/contacts/SaleLinkConflictsSection.tsx', { elements: 1, reason: 'two pagers built inside ONE linkPager element, mounted once above and once below' }],
    ['src/components/inventory/InventoryMovementsSurface.tsx', { elements: 1, reason: 'the 10-row page inside one expanded movement group (shown only past 10 rows, directly under that group); the movements list itself has both' }],
  ])
  const offenders: string[] = []
  for (const file of pagerConsumers) {
    if (topPagerPending[file]) continue
    const source = fs.readFileSync(path.join(frontendRoot, file), 'utf8')
    const elements = (source.match(/<PaginationControls\b/g) || []).length
    const tops = (source.match(/<TopPager>/g) || []).length
    const allowance = unmounted.get(file)?.elements || 0
    if (tops + allowance < elements) offenders.push(`${file}: ${elements} pager element(s), ${tops} top mount(s)`)
  }
  assert.deepStrictEqual(offenders, [])
})

// The top mounts above are counted per file; this is the other half. Each `<TopPager>{name}</TopPager>` is the top mount of ONE pager
// element, and the same element must ALSO appear below the list: `{name}`, or a guarded spelling (`cond ? name : null`, `cond && name`).
// Counted with every top mount removed, because the top mount's own `{name}` would otherwise satisfy the search.
const pagerTopMounts = (source: string): string[] => [...source.matchAll(/<TopPager>\{(\w+)\}<\/TopPager>/g)].map((match) => match[1])
const bottomMountCount = (source: string, name: string): number => {
  const withoutTops = source
    .split(`<TopPager>{${name}}</TopPager>`).join('')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
  const spellings = new RegExp(`\\{${name}\\}|[?&]\\s*${name}\\s*:\\s*null|&&\\s*${name}\\b(?!\\s*[=(])`, 'g')
  return (withoutTops.match(spellings) || []).length
}
check('every top <TopPager> mount has the same element mounted below the list too', () => {
  const missing: string[] = []
  let surfaces = 0
  for (const file of componentFiles.map(relative)) {
    if (file === 'src/components/shared/PaginationControls.tsx') continue
    const source = fs.readFileSync(path.join(frontendRoot, file), 'utf8').replace(/\r\n/g, '\n')
    for (const name of pagerTopMounts(source)) {
      surfaces += 1
      if (bottomMountCount(source, name) < 1) missing.push(`${file}: "${name}" has a top mount and no bottom mount`)
    }
  }
  assert.deepStrictEqual(missing, [])
  assert.ok(surfaces >= 30, `the sweep must actually see the top+bottom surfaces (saw ${surfaces})`)

  // Positive and negative controls over each spelling.
  assert.equal(bottomMountCount('<TopPager>{pager}</TopPager><ul />{pager}', 'pager'), 1, 'positive control: a bare {pager} below')
  assert.equal(bottomMountCount('<TopPager>{pager}</TopPager>{ok ? pager : null}', 'pager'), 1, 'positive control: the `? pager : null` spelling (ShiftHistoryModal)')
  assert.equal(bottomMountCount('<TopPager>{pager}</TopPager>{ok && pager}', 'pager'), 1, 'positive control: the `ok && pager` spelling')
  assert.equal(bottomMountCount('<TopPager>{pager}</TopPager><ul />', 'pager'), 0, 'negative control: a top mount alone is not a bottom mount')
  assert.equal(bottomMountCount('<TopPager>{pager}</TopPager>{/* {pager} */}', 'pager'), 0, 'negative control: a commented-out mount does not count')
  assert.equal(bottomMountCount('<TopPager>{pager}</TopPager>{linesPager}', 'pager'), 0, 'negative control: another pager element is not this one')
})

check('server-paged mutable/filterable lists correct an empty former last page', () => {
  for (const file of [
    'frontend/src/components/contacts/ApInvoicesSection.tsx',
    'frontend/src/components/contacts/ArInvoicesSection.tsx',
    'frontend/src/components/contacts/useStockInInvoiceReport.ts',
    'frontend/src/components/fees/FeesPage.tsx',
    'frontend/src/components/files/FilePickerModal.tsx',
    'frontend/src/components/products/StockInSessionsSection.tsx',
    'frontend/src/components/review/LegacyDeletedSalesSection.tsx',
  ]) {
    const source = read(file)
    assert.match(source, /clampPage\(/, `${file} must clamp from the response total`)
    assert.match(source, /nextPage !== page|nextPage !== linePage/, `${file} must re-request the valid page`)
  }
})

check('cached paged reads isolate every query (and record id where applicable)', () => {
  const contracts: Array<[string, RegExp]> = [
    ['frontend/src/api/auditLogTransport.ts', /`audit_log:get:\$\{query\}`/],
    ['frontend/src/api/contactReadTransport.ts', /const cacheKey = `\$\{config\.routeKey\}:\$\{query\}`/],
    ['frontend/src/api/feesTransport.ts', /`fees:get:\$\{query \|\| 'all'\}`/],
    ['frontend/src/api/fileTransport.ts', /`files:get:\$\{query\}`/],
    ['frontend/src/api/importJobsTransport.ts', /`importJobs:review:\$\{id\}:\$\{query\}`/],
    ['frontend/src/api/inventoryTransport.ts', /`inventory:products:search:v2:\$\{query\}`/],
    ['frontend/src/api/productReadTransport.ts', /`products:search:\$\{query\}`/],
    ['frontend/src/api/returnsReadTransport.ts', /`returns:get:\$\{query\}`/],
    ['frontend/src/api/salesTransport.ts', /`sales:get:\$\{query\}`/],
  ]
  for (const [file, pattern] of contracts) assert.match(read(file), pattern, `${file} cache key must include the stable query`)
})

check('Worker list endpoints count the same filtered/grouped scope they page', () => {
  const contacts = read('cloudflare/src/routes/contacts.ts')
  for (const route of ['stock-in-invoices', 'stock-in-invoice-lines', 'ap-invoices', 'ar-invoices']) {
    assert.match(contacts, new RegExp(`app\\.get\\('/(?:suppliers|customers)/reports/${route}'[\\s\\S]*?LIMIT @limit OFFSET @offset`), `${route} must be bounded`)
  }
  assert.match(contacts, /stock-in-invoices'[\s\S]*?SELECT 'c', NULL[\s\S]*?COUNT\(\*\)[\s\S]*?FROM \(SELECT 1 FROM k \$\{where\} GROUP BY k\.supplier_key, k\.received_day\)/, 'stock-in invoice totals count groups, not raw lines')
  assert.match(contacts, /pageSize = clampInt\(query\.page_size, 20, 1, 100\)/, 'stock-in group page size must honor the shared 20\/50\/100 choices')
  assert.match(contacts, /ap-invoices'[\s\S]*?FROM supplier_invoices si \$\{where\}/, 'AP total must use the filtered where clause')
  assert.match(contacts, /ar-invoices'[\s\S]*?FROM customer_receivables cr \$\{where\}/, 'AR total must use the filtered where clause')

  const products = read('cloudflare/src/routes/products.ts')
  assert.match(products, /stock-in-sessions'[\s\S]*?COUNT\(\*\) OVER \(\) AS total[\s\S]*?LIMIT @limit OFFSET @offset/, 'stock-in sessions must return the total and page from one grouped query')

  const compat = read('cloudflare/src/routes/compat.ts')
  assert.match(compat, /legacy-deleted-sales'[\s\S]*?COUNT\(\*\) AS lines[\s\S]*?legacy_deleted_sale_items d \$\{where\}/, 'deleted-sale totals must follow the active filters')

  const files = read('cloudflare/src/routes/files.ts')
  assert.match(files, /SELECT COUNT\(\*\) AS count FROM logical_assets \$\{whereSql\}[\s\S]*?FROM logical_assets \$\{whereSql\}[\s\S]*?LIMIT @limit OFFSET @offset/, 'file library must count and page the same filtered logical listing')
  assert.match(files, /const MAX_FILE_PAGE_SIZE = 100/, 'file library must honor the shared 20\/50\/100 choices')
})

console.log(`\npaginationSurfaceContract: ${passed} check(s) passed.`)
