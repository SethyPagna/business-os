import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import config from '../vite.config.ts'
import { neutralPrimitiveChunk } from '../build/chunkBoundaries.ts'

const frontend = fileURLToPath(new URL('..', import.meta.url))
const output = config.build?.rollupOptions?.output
assert.ok(output && !Array.isArray(output))
assert.equal(typeof output.manualChunks, 'function')
const chunkFor = output.manualChunks as (id: string) => string | undefined

// Exercise the real config's rule ordering, including Windows ids, rather than
// accepting a correct helper that a later directory rule silently overrides.
const boundaries: Array<[string, string]> = [
  ['constants.ts', 'app-constants'],
  ['api/actorReadScope.ts', 'actor-read-scope'],
  // Storefront request budget (perf-budget.spec.ts): the sign-out fence rides
  // with actor scope instead of costing its own boot-path request, and the
  // business-time bound rides with the always-loaded formatters.
  ['api/unresolvedSignout.ts', 'actor-read-scope'],
  ['api/offlineQueueOwnership.ts', 'actor-read-scope'],
  ['utils/businessTimeBounds.ts', 'shared-formatters'],
  // The Expenses transport has its own chunk (E1-F: in app-api-methods it cost the storefront ~11 KB); the 4xx predicate it shares with the Returns and
  // sale-modal mutation paths stays in app-api-methods, or every one of those pages fetches fees-api for ten lines.
  ['api/feesTransport.ts', 'fees-api'],
  // The count-session transport is the Inventory page's alone: in app-api-methods its per-line decisions cost the storefront catalog closure 168 bytes (C2 review).
  ['api/inventoryChecksTransport.ts', 'inventory-checks-api'],
  ['utils/directMutationRefusal.ts', 'app-api-methods'],
  // Displayed-money rounding for the signed-in app's fmtUSD/fmtKHR and the export chunks: kept out of 'pricing-utils', which the storefront loads.
  ['utils/displayMoney.ts', 'app-auth'],
  ['utils/permissions.ts', 'permissions-core'],
  ['utils/acquisitionCostAccess.ts', 'permissions-core'],
  ['utils/workDrafts.ts', 'work-drafts'],
  ['utils/dirtyWork.ts', 'work-drafts'],
  ['components/shared/hubNavigation.ts', 'hub-navigation'],
  ['utils/publicAssetUrls.ts', 'api-http-core'],
  ['api/serverSignals.ts', 'api-http-core'],
  ['api/dataEpoch.ts', 'api-http-core'],
  ['api/readBudgetShed.ts', 'api-http-core'],
  ['api/productNotes.ts', 'api-http-core'],
  ['utils/uploadUrlKernel.ts', 'api-http-state'],
  ['components/catalog/catalogPagination.tsx', 'catalog-public-utils'],
  ['components/catalog/PortalFilterCombobox.tsx', 'catalog-public-controls'],
  ['components/catalog/PortalPromoStrip.tsx', 'catalog-public-controls'],
  ['components/catalog/portalTillPrice.ts', 'catalog-public-core'],
  ['components/catalog/portalContrast.ts', 'catalog-public-utils'],
  ['components/catalog/portalAccount.ts', 'catalog-account-core'],
  ['components/catalog/portalSignedInMarker.ts', 'catalog-account-core'],
  ['components/catalog/portalBucket.ts', 'catalog-account-core'],
  ['components/catalog/legal/LegalPages.tsx', 'catalog-legal'],
  ['components/shared/modalCloseContext.ts', 'shared-modal'],
  ['components/shared/besideWindow.ts', 'shared-modal'],
  ['components/shared/BesideDivider.tsx', 'shared-modal'],
  ['components/shared/besideSplit.ts', 'shared-modal'],
  ['components/shared/HiddenColumns.tsx', 'staff-rows'],
  ['components/shared/UnsavedChangesPrompt.tsx', 'shared-modal'],
  ['components/shared/useDialogKeyboard.ts', 'shared-ui'],
  ['utils/useViewport.ts', 'shared-ui'],
  // The G37 client search index is admin-only; in app-api-methods it rode the storefront's boot closure.
  ['api/productSearchIndex.ts', 'product-search-index'],
  ['utils/searchCore.ts', 'product-search-index'],
  ['utils/rowSearch.ts', 'product-search-index'],
  ['utils/filterPicks.ts', 'admin-shared-utils'],
  // The phone Draft chip body stays off app-shared so the public catalog budget holds (DRAFT-CHIP).
  ['components/shared/DraftChipFloat.tsx', 'draft-chip-float'],
  // The Resolve grid and modal open only from the two Duplicates tabs (lazy
  // chunks); in app-shared they added ~9 KB to the public catalog closure.
  ['components/shared/ResolveGrid.tsx', 'resolve-grid'],
  ['components/shared/ResolveModal.tsx', 'resolve-grid'],
  ['components/shared/InfoHint.tsx', 'shared-ui'],
  // The hint pop-up draws numbered sentences; left to the shared catch-all the component closes an app-shared / shared-ui cycle.
  ['components/shared/Sentences.tsx', 'shared-ui'],
  ['utils/sentences.ts', 'shared-ui'],
  ['components/shared/TruncatedText.tsx', 'shared-ui'],
  ['components/shared/AlphaIndexRail.tsx', 'shared-ui'],
  ['utils/alphaRail.ts', 'shared-ui'],
  ['components/catalog/logoImageStyle.ts', 'catalog-public-utils'],
  // The data-repair transports are imported only by the repair panels inside
  // ResetData's lazy chunk. The '/src/api/' fallback filed them in
  // app-api-methods, which the storefront and every admin page load at boot.
  ['api/legacySubtotalRepairTransport.ts', 'backup-reset-tools'],
  ['api/generalCustomerRepairTransport.ts', 'backup-reset-tools'],
  ['api/generalCustomerMembershipRepairTransport.ts', 'backup-reset-tools'],
  ['components/shared/lightboxSwipe.ts', 'image-lightbox'],
  ['components/shared/documentScrollLock.ts', 'app-shell'],
  // The "Restart now" bar and its restart are staff only; in app-shared they rode the storefront's first download.
  ['utils/appUpdate.ts', 'app-update'],
  ['components/shared/AppUpdateBanner.tsx', 'app-update'],
  ['utils/translationFallback.ts', 'app-update'],
  // The bell's announcer travels with the bell; the pop-up channel stays in app-shared because AppContext (and the storefront) import it.
  ['components/shared/notificationAlerts.ts', 'notification-center'],
  ['components/shared/notificationCopy.ts', 'notification-center'],
  ['components/shared/toastChannel.ts', 'app-shared'],
  // The reason and note of a stock change, and the window that manages the reasons, use app-shared: whatever app-shared needs as well must not join them.
  ['components/inventory/StockKindNote.tsx', 'stock-kind-note'],
  ['components/shared/StockReasonsManagerModal.tsx', 'stock-reasons-manager'],
  ['utils/imeComposition.ts', 'shared-ui'],
  ['utils/scannerWedge.ts', 'shared-ui'],
  ['utils/pendingReviewTargets.ts', 'app-shared'],
  ['components/navigation/Sidebar.tsx', 'Sidebar'],
  ['utils/useDebouncedValue.ts', 'shared-ui'],
  ['utils/visibilityPolling.ts', 'admin-shared-utils'],
  ['components/pos/businessDayWatch.ts', 'admin-shared-utils'],
  ['components/shared/useTodayRange.ts', 'staff-rows'],
  ['components/shared/ExportStepsDialog.tsx', 'export-steps'],
  ['utils/exportSteps.ts', 'staff-rows'],
  ['utils/dateHelpers.ts', 'catalog-account-core'],
  ['utils/filePicker.ts', 'admin-shared-utils'],
  ['components/catalog/productDetailSections.ts', 'catalog-public-utils'],
  ['components/shared/MinimizedWorkTray.tsx', 'Sidebar'],
  // 6.0.880 L1: unpinned, financialPrecision.ts rode 'dashboard-export', so
  // POS, Receipt and every sales page statically loaded export code + SheetJS.
  ['utils/financialPrecision.ts', 'money-core'],
  ['utils/reportMoney.ts', 'money-core'],
  ['utils/saleStatusResolution.ts', 'money-core'],
]
for (const [relative, expected] of boundaries) {
  const id = path.join(frontend, 'src', relative)
  assert.equal(fs.existsSync(id), true, `policy target exists: ${relative}`)
  assert.equal(chunkFor(id), expected, relative)
  assert.equal(chunkFor(id.replace(/\//g, '\\')), expected, `Windows: ${relative}`)
}
for (const icon of ['loader-2', 'arrow-left', 'shield-check', 'download', 'copy', 'minus', 'grip-vertical', 'heart', 'user', 'lock', 'square', 'check-square', 'arrow-right-left', 'play', 'repeat', 'sliders-horizontal', 'rotate-cw', 'tags', 'layers', 'list', 'arrow-down-wide-narrow']) {
  assert.equal(chunkFor(`/fixture/node_modules/lucide-react/dist/esm/icons/${icon}.js`), 'shared-ui', icon)
}
// The pop-up stack hook is drawn by App.tsx alone: natural placement (App.tsx's chunk), never the storefront-preloaded app-shell catch-all.
assert.equal(chunkFor(path.join(frontend, 'src', 'app/useToastStack.ts')), undefined)
assert.equal(chunkFor(path.join(frontend, 'src', 'app/useToastStack.ts').replace(/\//g, '\\')), undefined, 'Windows: app/useToastStack.ts')
assert.equal(chunkFor(path.join(frontend, 'src', 'app/appShellUtils.ts')), 'app-shell')
assert.equal(neutralPrimitiveChunk('/fixture/src/components/catalog/CatalogPage.tsx'), undefined)
assert.equal(neutralPrimitiveChunk('/fixture/node_modules/example/src/utils/workDrafts.ts'), undefined)
assert.equal(chunkFor('/fixture/src/components/catalog/CatalogProductsSection.tsx'), 'catalog-products')
assert.equal(chunkFor('/fixture/src/components/auth/Login.tsx'), 'auth-login')
assert.equal(chunkFor('/fixture/src/utils/lazyImport.ts'), 'lazy-import-utils')
assert.equal(chunkFor('/fixture/src/utils/useVisualViewportInset.ts'), 'lazy-import-utils', 'the public account sheet asks for the keyboard height: a chunk the storefront already loads')
assert.equal(chunkFor('\0vite/preload-helper.js'), 'app-routing')
assert.equal(chunkFor('/fixture/node_modules/@fontsource/noto-sans-khmer/400.css'), undefined)
assert.equal(chunkFor('/fixture/node_modules/qrcode/lib/browser.js'), 'vendor')
// P9-perf (Sep 16 2026): xlsx (SheetJS, ~420 kB) must NOT share a physical
// chunk with qrcode/html2canvas. All three are dynamic-import()-only, but
// manualChunks groups by file, not call site -- printing a receipt
// (utils/printReceipt.ts's html2canvas fallback) or rendering its QR code
// (components/receipt/ReceiptQrCodes.tsx) happens on nearly every sale, while
// "Export to Excel" (the only xlsx caller) is rare. Sharing one bucket meant
// every receipt print/QR paid for xlsx it never used. Positive control: this
// asserts the split landed, not merely that xlsx resolves to SOME chunk.
assert.equal(chunkFor('/fixture/node_modules/xlsx/xlsx.mjs'), 'vendor-xlsx')
assert.notEqual(chunkFor('/fixture/node_modules/xlsx/xlsx.mjs'), chunkFor('/fixture/node_modules/qrcode/lib/browser.js'))
assert.notEqual(chunkFor('/fixture/node_modules/xlsx/xlsx.mjs'), chunkFor('/fixture/node_modules/html2canvas/dist/html2canvas.js'))

function staticImports(file: string): string[] {
  const ast = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
  return ast.statements.flatMap(statement => {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) return []
    if (!statement.moduleSpecifier || !ts.isStringLiteral(statement.moduleSpecifier)) return []
    if (ts.isExportDeclaration(statement) && statement.isTypeOnly) return []
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause
      if (clause?.isTypeOnly) return []
      if (clause && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)
        && clause.namedBindings.elements.every(element => element.isTypeOnly)) return []
    }
    return [statement.moduleSpecifier.text]
  })
}

// Follow actual source imports: changing the provider facade import back in
// either modal must fail even if the neutral chunk naming still looks right.
function sourceClosure(relative: string): Set<string> {
  const seen = new Set<string>()
  function visit(file: string) {
    if (seen.has(file)) return
    seen.add(file)
    if (file.endsWith('.json')) return
    for (const specifier of staticImports(file).filter(value => value.startsWith('.'))) {
      const base = path.resolve(path.dirname(file), specifier)
      const target = [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), path.join(base, 'index.tsx')]
        .find(candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile())
      assert.ok(target, `unresolved static source import: ${file} -> ${specifier}`)
      visit(target)
    }
  }
  visit(path.join(frontend, 'src', relative))
  return seen
}
for (const relative of [
  'utils/acquisitionCostAccess.ts',
  'utils/workDrafts.ts', 'utils/dirtyWork.ts', 'utils/lazyImport.ts',
  'components/shared/Modal.tsx', 'components/shared/UnsavedChangesPrompt.tsx',
  'components/shared/AlphaIndexRail.tsx', 'utils/alphaRail.ts',
  'components/catalog/logoImageStyle.ts',
]) {
  const closure = sourceClosure(relative)
  assert.equal(closure.has(path.join(frontend, 'src/AppContext.tsx')), false, `${relative} must not import admin startup`)
  assert.equal([...closure].some(file => /(?:PublicCatalogPage|CatalogPage|BackgroundImportTracker)\.tsx$/.test(file)), false)
}
// The website reaches nothing filed in the admin 'catalog' chunk. A new file under components/catalog/ falls there by itself, and only the check of a
// finished build noticed it: this reads the source, so it is red without a build.
for (const relative of ['components/catalog/PublicCatalogPage.tsx', 'components/catalog/CatalogProductsSection.tsx']) {
  assert.deepEqual([...sourceClosure(relative)].filter(file => chunkFor(file) === 'catalog').map(file => path.basename(file)), [],
    `${relative} reaches a file of the admin 'catalog' chunk: give that file a chunk in vite.config.ts`)
}
// The chunk of rows and date ranges imports the shared chunk. A shared file that imports one of its files closes the circle (useTodayRange.ts did, 28 Dec 2026),
// and only a finished build noticed it: this reads the source, so it is red without a build.
{
  const files = fs.readdirSync(path.join(frontend, 'src'), { recursive: true }).map(name => path.join(frontend, 'src', String(name))).filter(file => /\.tsx?$/.test(file) && !file.endsWith('.d.ts'))
  const shared = files.filter(file => chunkFor(file) === 'app-shared')
  assert.ok(shared.length > 20 && files.filter(file => chunkFor(file) === 'staff-rows').length > 8, `control: both chunks have their files (${shared.length})`)
  const directly = (file: string) => staticImports(file).filter(value => value.startsWith('.')).map(value => path.resolve(path.dirname(file), value)).flatMap(base => [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')])
  assert.deepEqual(shared.filter(file => directly(file).some(target => chunkFor(target) === 'staff-rows' && fs.existsSync(target))).map(file => path.basename(file)), [],
    "these shared files import the chunk 'staff-rows', which imports them back: name them in build/chunkBoundaries.ts")
}
// API transports ride the boot path (returnsReadTransport and the other transports without a chunk of their own are bundled into app-api-methods;
// feesTransport has its own 'fees-api' chunk and reaches the storefront through neither). Importing the Reports model from one of them hoists the
// whole model into a manual API chunk that the storefront then fetches before
// first paint -- the regression that took the landing count from 50 to 52.
for (const relative of ['api/feesTransport.ts', 'api/returnsReadTransport.ts', 'utils/returnsExportWindow.ts']) {
  const closure = sourceClosure(relative)
  assert.equal(closure.has(path.join(frontend, 'src/components/sales/reports/reportModel.ts')), false, `${relative} must not import the Reports model`)
  assert.equal(closure.has(path.join(frontend, 'src/utils/businessTimeBounds.ts')), true, `${relative} uses the shared business-time bound`)
  // The pending-request store (~10 KB) stays off the boot path; the refusal predicate lives in its own leaf.
  assert.equal(closure.has(path.join(frontend, 'src/utils/directMutationRequest.ts')), false, `${relative} must not import the direct-mutation request store`)
}
// Sales reaches the Expenses transport through a dynamic import only: SaleDetailModal and CancelSaleModal import shared code from the Sales chunk, so a static
// import there makes every page that opens either modal fetch 'fees-api' (checked on the emitted graph in the --bundle section below).
assert.doesNotMatch(fs.readFileSync(path.join(frontend, 'src/components/sales/Sales.tsx'), 'utf8'), /^import\s[^;]*from\s+'[^']*api\/feesTransport\.ts'/m, 'Sales must not import feesTransport statically')
// The riel-cash rule and the sale/report money rules (utils/saleStatusResolution.ts, financialPrecision.ts, reportMoney.ts) are the
// 'money-core' chunk: till, shift, sale and report code only. A boot-path module that imports one of them -- api/shiftTransport.ts did, for the
// shift count's riel check, and posCore.ts did, for the POS riel helpers (posCore rides app-shared through ProductOptionSheet) -- puts
// money-core into the storefront and index closures (MONEY-1, 4 Nov 2026: +5.4 KB on every page load). The riel helpers live in
// components/shifts/shiftCountRules.ts and components/pos/posRielCash.ts, which only the till and shift screens import.
const MONEY_CORE_SOURCES = ['utils/saleStatusResolution.ts', 'utils/financialPrecision.ts', 'utils/reportMoney.ts']
for (const relative of ['api/shiftTransport.ts', 'api/saleSubmitErrors.ts', 'components/pos/posCore.ts', 'utils/pricing.ts', 'app/AppContextCore.tsx']) {
  const closure = sourceClosure(relative)
  for (const money of MONEY_CORE_SOURCES) {
    assert.equal(closure.has(path.join(frontend, 'src', money)), false, `${relative} must not import ${money}: it would put money-core on the storefront and index boot paths`)
  }
}
// One icon taken from the package itself brings all of them along, into the chunk of the file that asks (50 KB in app-shared, which the storefront loads). A type costs nothing.
for (const file of fs.readdirSync(path.join(frontend, 'src'), { recursive: true, encoding: 'utf8' }).filter(name => /\.tsx?$/.test(name))) {
  assert.doesNotMatch(fs.readFileSync(path.join(frontend, 'src', file), 'utf8'), /^import (?!type )[^\n]*from 'lucide-react'/m, `${file}: import the icon from lucide-react/dist/esm/icons/<name>.js`)
}
console.log('PASS neutral chunk policy, real config ordering, and source dependency boundaries')

// Run explicitly after a build; ordinary unit runs must not silently inspect
// an old dist directory. Dynamic imports remain excluded from this static graph.
if (process.argv.includes('--bundle')) {
  const assets = path.join(frontend, 'dist/assets')
  const files = fs.readdirSync(assets).filter(file => file.endsWith('.js'))
  const graph = new Map(files.map(file => [file, staticImports(path.join(assets, file))
    .map(specifier => path.posix.basename(specifier)).filter(target => files.includes(target))]))
  const complete = new Set<string>()
  const active = new Set<string>()
  function visit(file: string, chain: string[] = []) {
    assert.equal(active.has(file), false, `static chunk cycle: ${[...chain, file].join(' -> ')}`)
    if (complete.has(file)) return
    active.add(file)
    for (const dependency of graph.get(file) || []) visit(dependency, [...chain, file])
    active.delete(file); complete.add(file)
  }
  files.forEach(file => visit(file))
  function closureOf(entries: string[]): Set<string> {
    const closure = new Set<string>()
    const collect = (file: string): void => {
      assert.ok(graph.has(file), `missing emitted chunk: ${file}`)
      if (closure.has(file)) return
      closure.add(file)
      graph.get(file)?.forEach(collect)
    }
    entries.forEach(collect)
    return closure
  }
  for (const [entryName, forbidden] of [
    // 'money-core' (the riel-cash and sale/report money rules) belongs to the till, shift, sale and report pages only: the index entry and the
    // whole storefront (catalog-public, catalog-products) never load it. Red when a boot-path module imports saleStatusResolution.ts again.
    ['index', ['vendor', 'app-auth', 'auth-login', 'catalog', 'backup-reset-tools', 'money-core']],
    ['auth-login', ['catalog', 'catalog-public', 'background-import-tracker', 'money-core']],
    ['catalog-public', ['app-auth', 'auth-login', 'catalog', 'background-import-tracker', 'backup-reset-tools', 'money-core']],
    ['catalog-products', ['app-auth', 'catalog', 'file-api', 'import-jobs-api', 'backup-reset-tools', 'image-lightbox', 'money-core']],
    ['catalog-secondary-tabs', ['app-auth', 'catalog', 'file-api', 'import-jobs-api', 'backup-reset-tools']],
  ] as const) {
    const match = (name: string) => new RegExp(`^${name}-[\\w-]{8}\\.js$`)
    const entry = files.find(file => match(entryName).test(file))
    assert.ok(entry, `missing exact ${entryName} chunk`)
    const closure = closureOf([entry])
    for (const name of forbidden) assert.equal([...closure].some(file => match(name).test(file)), false, `${entryName} statically pulls ${name}`)
    const bytes = [...closure].reduce((sum, file) => sum + fs.statSync(path.join(assets, file)).size, 0)
    assert.ok(bytes < 1_854_755, `${entryName} must improve the measured baseline closure: ${bytes}`)
    console.log(`PASS emitted ${entryName} closure: ${closure.size} chunks, ${bytes} bytes`)
  }
  // 6.0.880 L1/L3: SheetJS and the export code load only through a dynamic
  // import from an Export action, and the scanner never pulls receipt libraries.
  for (const [entryName, forbidden] of [
    ...['POS', 'Dashboard', 'SaleDetailModal', 'Receipt', 'InventoryChecksPage', 'ReportsHub', 'CancelSaleModal', 'ExportModal', 'FeesPage', 'AddressPresetPicker', 'Sales']
      .map((name) => [name, ['vendor-xlsx', 'dashboard-export']] as const),
  ]) {
    const match = (name: string) => new RegExp(`^${name}-[\\w-]{8}\\.js$`)
    const entry = files.find(file => match(entryName).test(file))
    assert.ok(entry, `missing exact ${entryName} chunk`)
    const closure = closureOf([entry])
    for (const name of forbidden) assert.equal([...closure].some(file => match(name).test(file)), false, `${entryName} statically pulls ${name}`)
  }
  console.log('PASS till, sales and report pages load no SheetJS/export code statically')
  // A lazy chunk stays lazy only while nothing imports it statically. The Website Editor (catalog-editor) is reached through one dynamic
  // import from the catalog route. A lucide icon the build had no named set for (Palette) was folded into that chunk, so ReceiptSettings
  // imported it from there and /receipt-settings loaded the editor and the whole catalog page up front (+15 chunks, +494 KB raw).
  const lazyEditor = files.find(file => /^catalog-editor-[\w-]{8}\.js$/.test(file))
  assert.ok(lazyEditor, 'missing exact catalog-editor chunk')
  const editorImporters = files.filter(file => graph.get(file)?.includes(lazyEditor))
  assert.deepEqual(editorImporters.filter(file => !/^catalog-[\w-]{8}\.js$/.test(file)), [], 'only the catalog route may statically import catalog-editor')
  {
    const receiptEntry = files.find(file => /^ReceiptSettings-[\w-]{8}\.js$/.test(file))
    assert.ok(receiptEntry, 'missing exact ReceiptSettings chunk')
    const receiptClosure = closureOf([receiptEntry])
    // The pattern is built with a template literal and doubled backslashes, like every other chunk matcher in this file. A plain
    // '...[\w-]...' string loses its backslashes (\w becomes w, \. becomes any character), the pattern stops matching real chunk
    // names, and this half of the check could never fail.
    const match = (name: string) => new RegExp(`^${name}-[\\w-]{8}\\.js$`)
    // Positive control: the matcher must accept a real emitted name and refuse look-alikes, or the loop below proves nothing.
    assert.equal(match('catalog-editor').test('catalog-editor-DUazrTS2.js'), true, 'the chunk matcher must match a real chunk name')
    assert.equal(match('catalog').test('catalog-editor-DUazrTS2.js'), false, 'catalog must not match catalog-editor')
    assert.equal(match('catalog').test('catalog-DUazrTS2xjs'), false, 'the dot before js must be literal')
    for (const name of ['catalog-editor', 'catalog']) {
      assert.equal([...receiptClosure].some(file => match(name).test(file)), false, `ReceiptSettings statically pulls ${name}`)
    }
    console.log('PASS the Website Editor is lazy: only the catalog route imports it, and /receipt-settings pulls neither it nor the catalog page (' + receiptClosure.size + ' chunks)')
  }
  // 6.0.935: ZXing is inside the barcode decode worker's own script (it was the vendor-zxing chunk). A worker
  // cannot import another chunk, so the scanner cannot pull the receipt libraries either: it imports nothing.
  const decodeWorker = files.find(file => /^barcodeDecode\.worker-[\w-]{8}\.js$/.test(file))
  assert.ok(decodeWorker, 'missing the barcode decode worker asset')
  assert.doesNotMatch(fs.readFileSync(path.join(assets, decodeWorker), 'utf8'), /(?:^|[;}])\s*import\s*[\w{*"']|\bimport\s*\(/, 'the barcode decode worker must be self-contained')
  console.log('PASS the scanner decodes in a self-contained worker script, so it loads no receipt libraries')
  const html = fs.readFileSync(path.join(frontend, 'dist/index.html'), 'utf8')
  const preloadJson = html.match(/var preloads = (\{[^\n]+\});/)
  assert.ok(preloadJson, 'built HTML must contain the actual route preload lists')
  const preloads = JSON.parse(preloadJson[1]) as { public: string[] }
  assert.ok(preloads.public.length > 0)
  const publicPreloadClosure = closureOf(preloads.public.map(file => path.posix.basename(file)))
  for (const name of ['app-auth', 'auth-login', 'catalog', 'file-api', 'import-jobs-api', 'backup-reset-tools']) {
    assert.equal([...publicPreloadClosure].some(file => new RegExp(`^${name}-[\\w-]{8}\\.js$`).test(file)), false, `public preload graph pulls ${name}`)
  }
  console.log(`PASS actual public preload closure: ${publicPreloadClosure.size} chunks, no admin/file/import code`)
  // E1-F: 'fees-api' is the Expenses transport and nothing else. A chunk may import it statically only if it is a page or modal that uses fees code
  // (Expenses, its label manager and form, and the Reports hub's Expenses report). Two things put it on pages that run no fees code: Rollup moved the 4xx
  // predicate that Returns and the sale modals share into it, and Sales imported getFeesReport statically while SaleDetailModal and CancelSaleModal import
  // shared code from the Sales chunk; Returns, SaleDetailModal, CancelSaleModal, EditReturnModal and ReturnsBulkActionModal then each fetched the whole 11 KB
  // transport (one more request on first paint). Sales now loads it with a dynamic import when its period strip needs the expense figures.
  const feesApi = files.filter(file => /^fees-api-[\w-]{8}\.js$/.test(file))
  assert.equal(feesApi.length, 1, 'exactly one fees-api chunk')
  const FEES_CODE_CHUNKS = /^(FeesPage|FeeForm|ExpenseLabelManagerModal|ExpenseTypesSection|ReportsHub)-[\w-]{8}\.js$/
  const feesImporters = files.filter(file => graph.get(file)?.includes(feesApi[0]))
  assert.ok(feesImporters.length > 0, 'the Expenses page imports fees-api')
  assert.deepEqual(feesImporters.filter(file => !FEES_CODE_CHUNKS.test(file)), [], 'only chunks that use fees code may statically import fees-api')
  for (const name of ['index', 'app-api-methods', 'catalog-products', 'POS', 'Dashboard', 'Sales', 'Returns', 'EditReturnModal', 'ReturnsBulkActionModal', 'SaleDetailModal', 'CancelSaleModal']) {
    const entry = files.find(file => new RegExp(`^${name}-[\\w-]{8}\\.js$`).test(file))
    assert.ok(entry, `missing exact ${name} chunk`)
    assert.equal([...closureOf([entry])].some(file => feesApi.includes(file)), false, `${name} must not statically load fees-api`)
  }
  console.log(`PASS fees-api is imported only by fees code (${feesImporters.length} chunks), and by no Returns, till, dashboard, Sales or sale-modal closure`)
  // C2 review: 'inventory-checks-api' is the count-session transport and nothing else; the storefront closure (and the shared API chunk) never loads it.
  const checksApi = files.filter(file => /^inventory-checks-api-[\w-]{8}\.js$/.test(file))
  assert.equal(checksApi.length, 1, 'exactly one inventory-checks-api chunk')
  for (const name of ['index', 'app-api-methods', 'catalog-products', 'POS', 'Dashboard', 'Sales', 'Returns']) {
    const entry = files.find(file => new RegExp(`^${name}-[\\w-]{8}\\.js$`).test(file))
    assert.ok(entry, `missing exact ${name} chunk`)
    assert.equal([...closureOf([entry])].some(file => checksApi.includes(file)), false, `${name} must not statically load inventory-checks-api`)
  }
  console.log('PASS inventory-checks-api is loaded by no storefront, till, dashboard, Sales or Returns closure')
  // The file picker is a window: a page loads it when somebody opens it, so a picker that cannot be loaded never keeps a page closed
  // (e2e/product-image-upload.spec.ts). Only the two import windows draw it themselves.
  const picker = files.filter(file => /^file-picker-modal-[\w-]{8}\.js$/.test(file))
  assert.equal(picker.length, 1, 'exactly one file-picker-modal chunk')
  assert.deepEqual(files.filter(file => graph.get(file)?.includes(picker[0]) && !/^(ContactImportModal|BulkImportModal)-[\w-]{8}\.js$/.test(file)), [], 'only the import windows may load the file picker up front')
  console.log('PASS the file picker window is loaded by no page up front')
  // The profile window brings the shift screens with it (some 150 KB); one unpinned icon was enough to load it with these pages.
  const profile = files.filter(file => /^user-profile-modal-[\w-]{8}\.js$/.test(file))
  assert.equal(profile.length, 1, 'exactly one user-profile-modal chunk')
  for (const name of ['Products', 'Inventory', 'Branches', 'Contacts']) {
    const entry = files.find(file => new RegExp(`^${name}-[\\w-]{8}\\.js$`).test(file))
    assert.ok(entry, `missing exact ${name} chunk`)
    assert.equal([...closureOf([entry])].some(file => profile.includes(file)), false, `${name} must not load the profile window up front`)
  }
  console.log('PASS Products, Inventory, Branches and Contacts load no profile window up front')
  const css = fs.readdirSync(assets).filter(file => file.endsWith('.css'))
    .map(file => fs.readFileSync(path.join(assets, file), 'utf8')).join('\n')
  const khmerFaces = (css.match(/@font-face\s*\{[^}]*\}/g) || [])
    .filter(face => /font-family:[^;}]*Noto Sans Khmer/.test(face))
  for (const weight of [400, 500, 600]) {
    assert.ok(khmerFaces.some(face => new RegExp(`font-weight:\\s*${weight}(?:;|})`).test(face)), `Khmer font weight ${weight} must remain emitted`)
  }
  for (const face of khmerFaces) {
    for (const match of face.matchAll(/url\(["']?([^"')]+)["']?\)/g)) {
      assert.equal(fs.existsSync(path.join(frontend, 'dist', match[1].replace(/^\//, ''))), true, `missing font asset: ${match[1]}`)
    }
  }
  // I6-1: a language pack is its JSON text behind one default export. The
  // named-export form repeated every key name twice (+151 KB raw per pack),
  // and the early head preload must name the real Khmer chunk.
  for (const language of ['en', 'km']) {
    const file = files.find(name => new RegExp(`^lang-${language}-[\\w-]{8}\\.js$`).test(name))
    assert.ok(file, `missing lang-${language} chunk`)
    const source = fs.readFileSync(path.join(assets, file), 'utf8')
    assert.match(source, /JSON\.parse\(/, `lang-${language} must parse its pack as JSON text`)
    assert.match(source, /export\s*\{\s*\w+ as default\s*\}\s*;?\s*$/, `lang-${language} must export only its default`)
  }
  const languagePacks = JSON.parse(html.match(/var languagePacks = (\{[^\n]*\});/)?.[1] ?? 'null') as Record<string, string> | null
  assert.deepEqual(Object.keys(languagePacks ?? {}), ['km'], 'only the non-core pack is preloaded early')
  assert.ok(files.includes(path.posix.basename(languagePacks!.km)), 'the early Khmer preload names an emitted chunk')
  console.log('PASS language packs: JSON text, default export only, Khmer preload wired')
  console.log(`PASS emitted static chunk graph: ${files.length} chunks, zero cycles`)
}
