// Shared primitives must not inherit whichever feature Rollup encounters first.
// Keep these boundaries ahead of the feature/directory rules in vite.config.ts.
// This is deliberately an exact module list, not another shared-directory bucket.
const neutralChunks: ReadonlyArray<readonly [string, string]> = [
  // Startup dependencies must never inherit a feature chunk: HTTP imports
  // actor scope, while authentication reads storage constants at module load.
  ['/src/constants.ts', 'app-constants'],
  ['/src/api/actorReadScope.ts', 'actor-read-scope'],
  // The sign-out fence and its owner helper are static imports of both
  // actorReadScope.ts and http.ts, so they load on every boot anyway (the
  // storefront included). Their own 'auth-intent' chunk only added one
  // request before first paint; they import nothing that imports them back.
  ['/src/api/unresolvedSignout.ts', 'actor-read-scope'],
  ['/src/api/offlineQueueOwnership.ts', 'actor-read-scope'],
  // Dependency-free business-time bound shared by fees/returns transports and
  // Reports. Unpinned, Rollup hoisted it (with all of reportModel.ts) into the
  // 'returns-read-api' manual chunk, which the storefront then had to fetch.
  ['/src/utils/businessTimeBounds.ts', 'shared-formatters'],
  // Exact sale/report money helpers used by POS, Sales, Receipt and Reports.
  // Unpinned, Rollup filed financialPrecision.ts inside 'dashboard-export',
  // so every one of those pages statically loaded the export code and SheetJS.
  ['/src/utils/financialPrecision.ts', 'money-core'],
  ['/src/utils/reportMoney.ts', 'money-core'],
  ['/src/utils/saleStatusResolution.ts', 'money-core'],
  ['/src/utils/permissions.ts', 'permissions-core'],
  ['/src/utils/acquisitionCostAccess.ts', 'permissions-core'],
  ['/src/utils/workDrafts.ts', 'work-drafts'],
  ['/src/utils/dirtyWork.ts', 'work-drafts'],
  ['/src/components/shared/hubNavigation.ts', 'hub-navigation'],
  ['/src/utils/publicAssetUrls.ts', 'api-http-core'],
  // http.ts reads the server's build, epoch and read-budget headers through these three leaves. Left to the '/src/api/' fallback they
  // land in app-api-methods, which imports http.ts back: a static chunk cycle that verify-built-startup refuses.
  ['/src/api/serverSignals.ts', 'api-http-core'],
  ['/src/api/dataEpoch.ts', 'api-http-core'],
  ['/src/api/readBudgetShed.ts', 'api-http-core'],
  ['/src/api/productNotes.ts', 'api-http-core'],
  // A leaf that AppContext.tsx and the transports read alike. In app-auth, next to AppContext.tsx, app-api-methods would import app-auth back: a static chunk cycle.
  ['/src/utils/permissionRefreshAccumulator.ts', 'permissions-core'],
  ['/src/components/catalog/catalogPagination.tsx', 'catalog-public-utils'],
  ['/src/components/catalog/portalContrast.ts', 'catalog-public-utils'],
  // The one primary-button recipe and the category/brand name parser are read by the storefront surfaces, the page and the Products chunk alike.
  ['/src/components/catalog/portalButtons.ts', 'catalog-public-utils'],
  ['/src/components/catalog/portalMultiValue.ts', 'catalog-public-utils'],
  ['/src/components/catalog/PortalFilterCombobox.tsx', 'catalog-public-controls'],
  ['/src/components/catalog/PortalPromoStrip.tsx', 'catalog-public-controls'],
  // Rows of choices and their "..." fold are staff screens only. Left in the shared catch-all the storefront would download
  // them; every shared module that imports them is listed too, or the catch-all would import this chunk back.
  ['/src/components/shared/kit/ChipRail.tsx', 'staff-rows'],
  ['/src/components/shared/kit/index.ts', 'staff-rows'],
  ['/src/components/shared/kit/chipRailMath.ts', 'staff-rows'],
  ['/src/components/shared/kit/railFold.ts', 'staff-rows'],
  ['/src/components/shared/kit/RailMore.tsx', 'staff-rows'],
  ['/src/components/shared/DateTimeRangePicker.tsx', 'staff-rows'],
  ['/src/components/shared/useTodayRange.ts', 'staff-rows'],
  ['/src/components/shared/StatsRangeRow.tsx', 'staff-rows'],
  ['/src/components/shared/StatsStrip.tsx', 'staff-rows'],
  ['/src/components/shared/ExportRangeDialog.tsx', 'staff-rows'],
  ['/src/components/shared/HiddenColumns.tsx', 'staff-rows'],
  // The export window draws the date rows too. It loads when somebody exports; only the text of a range is read by the pages themselves.
  ['/src/components/shared/ExportStepsDialog.tsx', 'export-steps'],
  ['/src/utils/exportSteps.ts', 'staff-rows'],
  // Both export windows use it; unpinned it went into 'export-steps', and 'app-shared', which holds the older window, loaded that back.
  ['/src/utils/exportOptions.ts', 'app-shared'],
  // The storefront reads the shop's day too. Unpinned it could follow exportSteps.ts, and the public site would load the staff chunk.
  ['/src/utils/dateHelpers.ts', 'catalog-account-core'],
  ['/src/components/shared/HubSectionNav.tsx', 'staff-rows'],
  ['/src/components/shared/SectionSwitcher.tsx', 'staff-rows'],
  ['/src/components/receipt/ActionListMenu.tsx', 'staff-rows'],
  // The app shell reads it too; unpinned it follows HubSectionNav into 'staff-rows' and closes a cycle.
  ['/src/utils/sectionNavPreference.ts', 'app-shared'],
  ['/src/components/shared/UnsavedChangesPrompt.tsx', 'shared-modal'],
  ['/src/components/shared/MinimizeButton.tsx', 'shared-modal'],
  ['/src/components/shared/modalCloseContext.ts', 'shared-modal'],
  ['/src/components/shared/besideWindow.ts', 'shared-modal'],
  ['/src/components/shared/BesideDivider.tsx', 'shared-modal'],
  ['/src/components/shared/besideSplit.ts', 'shared-modal'],
  // Modal and lazy recovery share this React-only hook. Keep recovery from
  // importing the modal implementation back through its keyboard contract.
  ['/src/components/shared/useDialogKeyboard.ts', 'shared-ui'],
  // Used by AppSelect and by the text fields with suggestions, which are a chunk of their own.
  ['/src/components/shared/listPlacement.ts', 'shared-ui'],
  // Unpinned, Rollup filed this 5-line hook inside the storefront page chunk (catalog-public), so POS, Sales,
  // Products, Inventory, Customers, Returns and Reports statically loaded the storefront and its legal pages.
  ['/src/utils/useDebouncedValue.ts', 'shared-ui'],
  ['/src/utils/productSearchDelay.ts', 'shared-ui'],
  // Modal reads the width through it; in 'app-shared', which imports Modal, that closes a cycle.
  ['/src/utils/useViewport.ts', 'shared-ui'],
  // Dependency-free helpers shared by POS, Sales, Settings, Backup, the bell and the page host: unpinned, Rollup filed them in
  // the website editor chunk (catalog), which then loaded with the till and the sales page.
  ['/src/utils/visibilityPolling.ts', 'admin-shared-utils'],
  // Read by the till's shift gate and by every page with a date range.
  ['/src/components/pos/businessDayWatch.ts', 'admin-shared-utils'],
  ['/src/utils/filePicker.ts', 'admin-shared-utils'],
  // The choices of a filter that allows several. Unpinned, Rollup filed them (and the icons lock, square and check-square) in the file picker's
  // window, and some 45 screens then loaded that window with the page.
  ['/src/utils/filterPicks.ts', 'admin-shared-utils'],
  // The product card and the promo strip read the one name rule at render, so it travels with the storefront utilities the Products page already loads;
  // in 'admin-shared-utils' it cost that page one more chunk (performanceBudgets).
  ['/src/components/catalog/productDetailSections.ts', 'catalog-public-utils'],
  // Small dependency-free leaves read by the storefront page, the List page, the sheet and the website editor's preview twin: unpinned they fall
  // on whichever side of the catalog / catalog-public boundary Rollup picks, which makes a static chunk cycle.
  ['/src/components/catalog/portalProductNames.ts', 'catalog-public-utils'],
  ['/src/components/catalog/portalFocusTrap.ts', 'catalog-public-utils'],
  ['/src/components/catalog/portalClearConfirm.ts', 'catalog-public-utils'],
  // G37 client search index (admin pickers only: POS, Products, Inventory,
  // Branches, Transfer, Stock-in, Promotions, Bulk import, Duplicates). Left
  // to the '/src/api/' fallback, the index transport and the shared search
  // core (~680 lines) rode app-api-methods, which the storefront loads at
  // boot, and pushed the catalog-products closure past its budget
  // (tests/performanceBudgets.test.ts). No storefront module imports them.
  ['/src/api/productSearchIndex.ts', 'product-search-index'],
  ['/src/utils/searchCore.ts', 'product-search-index'],
  ['/src/utils/rowSearch.ts', 'product-search-index'],
  ['/src/components/shared/InfoHint.tsx', 'shared-ui'],
  // Numbered sentences are drawn by the hint pop-up and by the shared catch-all alike: with the pop-up, or the two import each other.
  ['/src/components/shared/Sentences.tsx', 'shared-ui'],
  ['/src/utils/sentences.ts', 'shared-ui'],
  ['/src/components/shared/TruncatedText.tsx', 'shared-ui'],
  ['/src/components/shared/textAffordances.ts', 'shared-ui'],
  ['/src/components/shared/usePullToRefresh.ts', 'shared-ui'],
  ['/src/components/shared/PullToRefreshIndicator.tsx', 'shared-ui'],
  ['/src/utils/pullToRefresh.ts', 'shared-ui'],
  ['/src/components/shared/AlphaIndexRail.tsx', 'shared-ui'],
  ['/src/utils/alphaRail.ts', 'shared-ui'],
  ['/src/utils/socialLinks.ts', 'catalog-public-utils'],
  ['/src/components/catalog/logoImageStyle.ts', 'catalog-public-utils'],
  ['/src/components/catalog/portalBucket.ts', 'catalog-account-core'],
  ['/src/components/catalog/portalAccount.ts', 'catalog-account-core'],
  ['/src/components/catalog/portalSignedInMarker.ts', 'catalog-account-core'],
  ['/src/components/catalog/PortalNoPaymentNotice.tsx', 'catalog-legal'],
  ['/src/components/catalog/legal/LegalPages.tsx', 'catalog-legal'],
  ['/src/components/catalog/legal/legalContent.ts', 'catalog-legal'],
]

// These icons have consumers on both sides of a route boundary. Pinning them
// to Login, the storefront or the import tracker creates reverse route imports.
const crossRouteIcons = new Set([
  'arrow-left', 'arrow-right-left', 'check-square', 'copy', 'download', 'grip-vertical', 'heart',
  'loader-2', 'lock', 'minus', 'play', 'repeat', 'shield-check', 'square', 'user',
])

export function neutralPrimitiveChunk(id: string): string | undefined {
  const normalized = id.replace(/\\/g, '/')
  // This import is injected into the entry for dynamic-route CSS loading even
  // with modulePreload:false. Putting it in generic vendor eagerly loads media
  // and export libraries. The existing routing runtime has no feature imports.
  if (normalized === '\0vite/preload-helper.js') return 'app-routing'
  const icon = normalized.match(/\/node_modules\/lucide-react\/dist\/esm\/icons\/([^/]+)\.js$/)?.[1]
  if (icon && crossRouteIcons.has(icon)) return 'shared-ui'
  if (normalized.includes('/node_modules/')) return undefined
  return neutralChunks.find(([suffix]) => normalized.endsWith(suffix))?.[1]
}
