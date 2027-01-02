import assert from 'node:assert/strict'
import fs from 'node:fs'
import { transformSync } from 'esbuild'
import {
  buildPortalHighlightBadges,
  buildPortalPricePresentation,
  getPortalGridClass,
  getPortalMobileGridClass,
  getPortalPromotionDetails,
  normalizeRecommendedProductIds,
  productMatchesPortalBranches,
  shouldShowStockStatus,
  resolvePortalStockStatus,
  combinePortalStockStatus,
} from '../src/components/catalog/portalCatalogDisplay.ts'
import * as portalDisplay from '../src/components/catalog/portalCatalogDisplay.ts'
import { accountsSave } from '../src/components/catalog/portalSocialAccountsDraft.ts'

const tailwindConfig = fs.readFileSync(new URL('../tailwind.config.ts', import.meta.url), 'utf8')
const catalogPageSource = fs.readFileSync(new URL('../src/components/catalog/CatalogPage.tsx', import.meta.url), 'utf8')
const catalogEditorSource = fs.readFileSync(new URL('../src/components/catalog/CatalogEditorSurface.tsx', import.meta.url), 'utf8')
const catalogSecondaryTabsSource = fs.readFileSync(new URL('../src/components/catalog/CatalogSecondaryTabs.tsx', import.meta.url), 'utf8')
const publicCatalogPageSource = fs.readFileSync(new URL('../src/components/catalog/PublicCatalogPage.tsx', import.meta.url), 'utf8')
const portalSocialRowSource = fs.readFileSync(new URL('../src/components/catalog/PortalSocialRow.tsx', import.meta.url), 'utf8')
const catalogPreviewSurfaceSource = fs.readFileSync(new URL('../src/components/catalog/CatalogPreviewSurface.tsx', import.meta.url), 'utf8')
const catalogProductsSectionSource = fs.readFileSync(new URL('../src/components/catalog/CatalogProductsSection.tsx', import.meta.url), 'utf8')
const catalogPaginationSource = fs.readFileSync(new URL('../src/components/catalog/catalogPagination.tsx', import.meta.url), 'utf8')
const paginationControlsSource = fs.readFileSync(new URL('../src/components/shared/PaginationControls.tsx', import.meta.url), 'utf8')
const portalFilterSource = fs.readFileSync(new URL('../src/components/catalog/PortalFilterCombobox.tsx', import.meta.url), 'utf8')
const productDetailFlyoutSource = fs.readFileSync(new URL('../src/components/catalog/ProductDetailFlyout.tsx', import.meta.url), 'utf8')
const catalogImagesSource = fs.readFileSync(new URL('../src/components/catalog/catalogImages.tsx', import.meta.url), 'utf8')
const publicPortalCssSource = fs.readFileSync(new URL('../src/styles/public-portal.css', import.meta.url), 'utf8')

let failed = 0

type TestCallback = () => void

function runTest(name: string, fn: TestCallback): void {
  try {
    fn()
    console.log(`PASS ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}`)
    console.error(error)
  }
}

const copy = (key: string, fallback?: string): string => fallback || key
const formatPortalPrice = (usd: unknown, khr: unknown, config: { priceDisplay?: string }): string => {
  if (config.priceDisplay === 'KHR') return `${Number(khr || 0).toFixed(0)} KHR`
  if (config.priceDisplay === 'BOTH') return `$${Number(usd || 0).toFixed(2)} / ${Number(khr || 0).toFixed(0)} KHR`
  return `$${Number(usd || 0).toFixed(2)}`
}

runTest('normalizeRecommendedProductIds keeps unique positive numeric ids', () => {
  assert.deepEqual(normalizeRecommendedProductIds('[1,"2",2,-4,"bad",3]'), [1, 2, 3])
})

runTest('portal grid helpers honor configured mobile and desktop columns', () => {
  assert.equal(getPortalMobileGridClass(3), 'grid-cols-2 sm:grid-cols-3')
  assert.equal(getPortalGridClass(7), 'lg:grid-cols-4 xl:grid-cols-7')
  assert.equal(getPortalGridClass(8), 'lg:grid-cols-4 xl:grid-cols-8')
  assert.match(tailwindConfig, /\{js,jsx,ts,tsx\}/, 'Tailwind must scan TypeScript helpers that contain portal grid classes')
  assert.match(catalogEditorSource, /customer_portal_show_product_brand/, 'portal display editor should persist brand chip toggles')
  // The description toggle is deliberately gone (owner, 2026-09-18: the card
  // description is replaced by a click-to-view-details link, so a control for
  // showing it governs nothing). The brand toggle above still stands, which is
  // what keeps this assertion honest: the editor still persists its display
  // toggles -- there is simply no description one left to persist.
  assert.doesNotMatch(catalogEditorSource, /customer_portal_show_product_description/, 'the retired description toggle must not come back')
})

runTest('branch matching uses branch presence instead of positive stock only', () => {
  const product = {
    branch_stock: [
      { branch_id: 2, quantity: 0 },
      { branch_id: 3, quantity: 4 },
    ],
  }
  assert.equal(productMatchesPortalBranches(product, ['2']), true)
  assert.equal(productMatchesPortalBranches(product, ['9']), false)
})

runTest('promotion helpers use explicit product discount, not internal special price', () => {
  const product = {
    selling_price_usd: 12,
    selling_price_khr: 49200,
    special_price_usd: 7,
    special_price_khr: 28700,
    discount_enabled: 1,
    discount_type: 'percent',
    discount_percent: 25,
    discount_label: 'Promo',
  }
  const promotion = getPortalPromotionDetails(product)
  assert.equal(promotion.active, true)
  assert.equal(promotion.percentOff, 25)

  const presentation = buildPortalPricePresentation(product, { priceDisplay: 'USD' }, formatPortalPrice)
  assert.equal(presentation.primaryText, '$9.00')
  assert.equal(presentation.originalText, '$12.00')
})

runTest('a product served without a price (prices hidden by the store) shows no price, not $0.00', () => {
  const { selling_price_usd: _usd, selling_price_khr: _khr, discount_amount_usd: _amountUsd, discount_amount_khr: _amountKhr, ...served } = {
    selling_price_usd: 12, selling_price_khr: 49200, discount_amount_usd: 0, discount_amount_khr: 0,
    discount_enabled: 1, discount_type: 'percent', discount_percent: 25, discount_label: 'Promo',
  }
  const presentation = buildPortalPricePresentation(served, { priceDisplay: 'USD' }, formatPortalPrice)
  assert.equal(presentation.primaryText, '')
  assert.equal(presentation.originalText, '')
  assert.equal(buildPortalPricePresentation({ selling_price_usd: 0, selling_price_khr: 0 }, { priceDisplay: 'USD' }, formatPortalPrice).primaryText, '$0.00', 'a real zero price still shows')
})

runTest('highlight badges stay compact and follow ranking priority', () => {
  const product = {
    portal_recommended: true,
    top_seller_rank: 1,
    top_product_rank: 2,
    new_arrival_rank: 1,
    selling_price_usd: 20,
    selling_price_khr: 82000,
    discount_enabled: 1,
    discount_type: 'fixed',
    discount_amount_usd: 5,
    discount_label: 'Deal',
  }
  const badges = buildPortalHighlightBadges(product, {
    showRecommendedBadge: true,
    showPromotionBadge: true,
    showTopSellerBadge: true,
    showTopProductBadge: true,
    showNewArrivalBadge: true,
    highlightRankLimit: 3,
  }, copy)

  assert.equal(badges.length, 2)
  assert.equal(badges[0].key, 'recommended')
  assert.equal(badges[1].key, 'promotion')
})

runTest('ranking badges do not render numeric prefixes in compact mobile cards', () => {
  const badges = buildPortalHighlightBadges({
    top_seller_rank: 1,
  }, {
    showTopSellerBadge: true,
    highlightRankLimit: 3,
  }, (key, fallback) => (key === 'topSellerBadge' ? 'Top {value} Seller' : fallback))

  assert.equal(badges[0].label, 'Top Seller')
})

runTest('public portal mobile contact actions stay compact', () => {
  assert.match(catalogSecondaryTabsSource, /className="relative h-(?:20|28) sm:h-(?:28|44)"/, 'public about hero banner should stay compact and fixed-height, not a tall forced viewport')
  assert.match(catalogSecondaryTabsSource, /data-portal-about-hero="true"/, 'public about hero should expose a mobile measurement hook')
  assert.match(catalogSecondaryTabsSource, /data-portal-contact-tray="true"/, 'public contact tray should expose a mobile measurement hook')
  assert.match(catalogSecondaryTabsSource, /flex items-start gap-3 pt-4 sm:gap-4/, 'the name sits below the photo or banner (never over it); only the round logo overlaps the gradient banner')
  assert.match(catalogSecondaryTabsSource, /const hasFacts = Boolean\(addressText\) \|\| Boolean\(aboutEmailHref\(aboutEmail\)\) \|\| detailRows\.length > 0/, 'address, e-mail, chat and account rows share one compact tray')
  assert.doesNotMatch(catalogSecondaryTabsSource, /PortalSocialText|PORTAL_SOCIAL_ICONS/, 'About shows no social chips; the one Contact button opens the contact menu')
  assert.match(catalogPageSource, /data-portal-secondary-loading="true"/, 'public secondary tab fallback should be compact and measurable')
  assert.doesNotMatch(catalogPageSource, /<SectionShell title=\{copy\('loadingPortal', 'Loading customer portal\.\.\.'\)\}>\s*<div className="text-sm text-slate-500">Loading\.\.\.<\/div>\s*<\/SectionShell>\s*}\)/, 'public secondary tab fallback should not show the large generic loading card')
})

runTest('public portal About tab: story full width, contacts beside the map, and both logos clickable', () => {
  // These three items were previously listed as "still open" in progress.md,
  // but they were already fixed in this exact codebase in an earlier
  // session -- that entry was stale (copy-pasted forward without
  // re-checking). Locking each one in with a source assertion here so a
  // future session can't make the same stale-carry-forward mistake again.
  assert.match(portalSocialRowSource, /messenger: MessengerIcon,/, 'public contact icon map should use the stylized MessengerIcon, not a generic MessageSquare stand-in')
  assert.match(catalogSecondaryTabsSource, /data-portal-about-details="true"[^>]*lg:grid-cols-\[minmax\(0,2fr\)_minmax\(0,3fr\)\]/, 'About tab contacts and map share one row on a large screen (2 Nov owner ask)')
  assert.match(catalogSecondaryTabsSource, /<iframe\s+src=\{mapEmbedUrl \|\| ''\}\s+title=\{copy\('portal_a11y_map_title'/, 'About tab map is a live iframe with its translated title')
  assert.match(catalogSecondaryTabsSource, /onClick=\{\(\) => openPortalImage\(previewConfig\.businessName \|\| copy\('logoImage', 'Logo image'\), \[versionedBusinessLogo\]\)\}/, 'About tab logo should open the image lightbox on click')
  // 6.2 (Part 399, user): the LOGO left the top bar entirely. The clickable
  // logo lives on the About hero (pinned above); the header must carry
  // NO logo frame at all.
  assert.doesNotMatch(catalogPreviewSurfaceSource, /portal-logo-frame/, 'the top bar must not render a logo frame (6.2: logo removed from the header)')
  assert.match(catalogPreviewSurfaceSource, /<div className="flex min-h-\[3\.25rem\] min-w-0 flex-1 flex-col justify-center sm:block sm:min-h-0">[\s\S]*?<h1/, 'the shop name takes the left of the one header row; the actions moved to the dock')
})

runTest('portal cover paths are rendered as image sources instead of fragile CSS urls', () => {
  assert.match(catalogSecondaryTabsSource, /<AboutCover\s+src=\{versionedBusinessCover \|\| ''\}/, 'the cover path reaches the image as a plain prop')
  assert.match(catalogSecondaryTabsSource, /<img\s+ref=\{[^\n]*\}\s+src=\{src\}/, 'public cover paths with spaces or parentheses must remain valid image URLs')
  assert.doesNotMatch(catalogSecondaryTabsSource, /`url\(\$\{versionedBusinessCover\}\)`/, 'public cover paths must not be interpolated into an unquoted CSS url')
  assert.match(catalogEditorSource, /src=\{editorDraft\.customer_portal_cover_image\}/, 'editor cover previews should use the same robust image-source rendering')
  assert.doesNotMatch(catalogEditorSource, /url\(\$\{editorDraft\.customer_portal_cover_image\}\)/, 'editor cover paths must not be interpolated into an unquoted CSS url')
})

runTest('a changed accounts list sends every older contact field with it; an unchanged one sends none', () => {
  const payloadStart = catalogPageSource.indexOf('const fullSavePayload: Record<string, unknown> = {')
  const payloadEnd = catalogPageSource.indexOf('const savePayload = withoutAssistantSettings(Object.fromEntries(', payloadStart)
  assert.notEqual(payloadStart, -1)
  assert.notEqual(payloadEnd, -1)
  const savePayloadSource = catalogPageSource.slice(payloadStart, payloadEnd)
  assert.match(savePayloadSource, /\.\.\.accountsChange\?\.values,/)
  assert.match(catalogPageSource, /const accountsChange = editedKeysRef\.current\.has\(SOCIAL_ACCOUNTS_KEY\) \? accountsSave\(editorDraft, accountsOpenedRef\.current\) : null/)
  const saved = accountsSave({ customer_portal_facebook: 'https://facebook.com/shop', customer_portal_show_facebook: true }, { from: '' })
  assert.ok(saved.ok)
  for (const key of [
    'customer_portal_contact_messenger',
    'customer_portal_contact_telegram',
    'customer_portal_contact_whatsapp',
    'customer_portal_contact_phone',
    'customer_portal_contact_instagram',
    'customer_portal_contact_messenger_label',
    'customer_portal_contact_telegram_label',
    'customer_portal_contact_whatsapp_label',
    'customer_portal_contact_phone_label',
    'customer_portal_contact_instagram_label',
    'customer_portal_show_contact_messenger',
    'customer_portal_show_contact_telegram',
    'customer_portal_show_contact_whatsapp',
    'customer_portal_show_contact_phone',
    'customer_portal_show_contact_instagram',
  ]) {
    assert.equal(typeof saved.values[key], 'string', `${key} must survive Save portal settings`)
    assert.doesNotMatch(savePayloadSource, new RegExp(`\\b${key}\\s*:`), `${key} is never sent on its own`)
  }
})

runTest('shouldShowStockStatus defaults to shown and only hides on explicit false', () => {
  assert.equal(shouldShowStockStatus({}), true, 'no config at all should default to shown')
  assert.equal(shouldShowStockStatus(), true, 'missing config arg should default to shown')
  assert.equal(shouldShowStockStatus({ showStockStatus: undefined }), true, 'explicit undefined should still default to shown')
  assert.equal(shouldShowStockStatus({ showStockStatus: true }), true)
  assert.equal(shouldShowStockStatus({ showStockStatus: false }), false, 'only literal false should hide it')
})

runTest('both stock-status render sites (filter pills + card badge) delegate to the shared shouldShowStockStatus helper', () => {
  assert.match(catalogProductsSectionSource, /shouldShowStockStatus\(previewConfig\)\s*\?\s*\(\s*<PortalFilterRow label=\{copy\('stockStatus'/, 'stock-status filter-pill row should use the shared helper')
  assert.match(catalogProductsSectionSource, /shouldShowStockStatus\(previewConfig\)\s*\?\s*\(\s*<div className="absolute right-2 top-2 sm:right-3 sm:top-3">\s*<span \{\.\.\.microLabelProps\(stockLabels\[status\]/, 'card stock badge should use the shared helper')
  assert.doesNotMatch(catalogProductsSectionSource, /previewConfig\.showStockStatus !== false/, 'no inline !== false check should remain now that the toggle is centralized')
})

// --- Server-computed stock status (public leak fix) ---------------------
// The portal payload ships stock_status/branch_availability instead of raw
// quantities+thresholds (routes/portal.ts attachPortalStockStatus). The
// resolver reads only those; it has no quantity math, so legacy
// rows (pre-deploy caches) show no label.

runTest('resolvePortalStockStatus prefers the server-computed whole-store status', () => {
  assert.equal(resolvePortalStockStatus({ stock_status: 'low_stock', stock_quantity: 999 }, 'all'), 'low_stock')
  assert.equal(resolvePortalStockStatus({ stock_status: 'in_stock' }), 'in_stock')
})

runTest('resolvePortalStockStatus reads per-branch availability, missing branch = out of stock', () => {
  const product = {
    stock_status: 'in_stock',
    branch_availability: [
      { branch_id: 1, status: 'in_stock' },
      { branch_id: 2, status: 'out_of_stock' },
    ],
  }
  assert.equal(resolvePortalStockStatus(product, 1), 'in_stock')
  assert.equal(resolvePortalStockStatus(product, '2'), 'out_of_stock')
  // Server-shaped row with no entry for the asked branch: no stock row there.
  assert.equal(resolvePortalStockStatus(product, 99), 'out_of_stock')
})

// Owner decision of 16 Nov 2026 ("Website's own levels"): the website's levels are applied by the SERVER (the Worker parity test,
// cloudflare/scripts/test-portal-low-stock-parity-pure.cjs, is the full matrix). The browser holds no threshold math, so it can never
// fall back to a fixed 10: a row with no served status shows no stock label, whatever raw numbers it carries.
runTest('resolvePortalStockStatus reads only what the server served; raw quantities and thresholds are never judged in the browser', () => {
  const raw = { stock_quantity: 0, low_stock_threshold: 10, out_of_stock_threshold: 0, branch_stock: [{ branch_id: 3, quantity: 0 }] }
  assert.equal(resolvePortalStockStatus(raw, 'all'), 'in_stock')
  assert.equal(resolvePortalStockStatus(raw, 3), 'in_stock')
  assert.equal(resolvePortalStockStatus({ stock_quantity: 5, low_stock_threshold: 10 }, 'all'), 'in_stock', 'no fixed 10')
  assert.equal(resolvePortalStockStatus({ stock_status: 'low_stock', stock_quantity: 500 }, 'all'), 'low_stock', 'the served status wins over any raw number')
  assert.equal(resolvePortalStockStatus({ stock_status: 'in_stock', branch_availability: [{ branch_id: 3, status: 'low_stock' }] }, 3), 'low_stock')
  assert.equal(resolvePortalStockStatus({ branch_availability: [{ branch_id: 3 }], stock_quantity: 4 }, 3), 'in_stock', 'an entry without a status is not a status')
})

runTest('combinePortalStockStatus takes the most-available status and defaults unknowns to out', () => {
  assert.equal(combinePortalStockStatus('out_of_stock', 'low_stock'), 'low_stock')
  assert.equal(combinePortalStockStatus('in_stock', 'low_stock'), 'in_stock')
  assert.equal(combinePortalStockStatus(undefined, undefined), 'out_of_stock')
  assert.equal(combinePortalStockStatus('nonsense', 'low_stock'), 'low_stock')
})

runTest('the storefront no longer ships raw stock math -- components resolve via the shared helper', () => {
  assert.match(catalogProductsSectionSource, /resolvePortalStockStatus\(product, selectedStockBranch\)/)
  assert.match(publicCatalogPageSource, /resolvePortalStockStatus\(product, selectedStockBranch\)/)
  assert.match(catalogPageSource, /resolvePortalStockStatus\(product, statusBranch\)/)
  assert.doesNotMatch(publicCatalogPageSource, /function getStockStatus/, 'PublicCatalogPage must not keep its own quantity-based copy')
  assert.doesNotMatch(catalogPageSource, /function getStockStatus/, 'CatalogPage must not keep its own quantity-based copy')
})

runTest('productMatchesPortalBranches understands redacted branch_availability rows', () => {
  const served = { branch_availability: [{ branch_id: 1, status: 'in_stock' }, { branch_id: 2, status: 'out_of_stock' }] }
  assert.equal(productMatchesPortalBranches(served, ['1']), true)
  assert.equal(productMatchesPortalBranches(served, ['2']), false, 'out at that branch = not available there')
  const legacy = { branch_stock: [{ branch_id: 4, quantity: 2 }] }
  assert.equal(productMatchesPortalBranches(legacy, ['4']), true)
})

runTest('stock withheld by the Worker (stock status off) is never read as out of stock', () => {
  // 6.0.896: with the switch off the Worker publishes no stock field at all and has already
  // applied every stock rule to the list, so nothing may hide or badge the product here.
  const withheld = { id: 7, name: 'Glow Serum' }
  assert.equal(resolvePortalStockStatus(withheld, 'all'), 'in_stock')
  assert.equal(resolvePortalStockStatus(withheld, 3), 'in_stock')
  assert.equal(productMatchesPortalBranches(withheld, ['3']), true, 'the Worker already applied the branch filter')
  assert.equal(resolvePortalStockStatus({ stock_quantity: 0 }, 'all'), 'in_stock', 'a legacy row with a raw quantity is no longer judged here')
  assert.equal(productMatchesPortalBranches({ branch_stock: [] }, ['3']), false, 'a legacy row with a ledger still counts')
})

runTest('portal editor compacts compatible controls into responsive rows with mobile clearance', () => {
  assert.match(catalogEditorSource, /id="portal-editor-top"[^>]*overflow-x-clip[^>]*pb-\[calc\(4\.5rem\+env\(safe-area-inset-bottom\)\)\][^>]*md:pb-0/)
  assert.match(catalogEditorSource, /data-testid="portal-visibility-grid"[^>]*sm:grid-cols-2[^>]*xl:grid-cols-3/)
  assert.match(catalogEditorSource, /data-testid="portal-layout-grid"[^>]*sm:grid-cols-2[^>]*xl:grid-cols-4/)
  assert.match(catalogEditorSource, /data-testid="portal-highlight-grid"[^>]*sm:grid-cols-2[^>]*xl:grid-cols-3/)
  assert.match(catalogEditorSource, /data-testid="portal-business-identity-grid"[^>]*sm:grid-cols-2/)
  assert.match(catalogEditorSource, /data-testid="portal-logo-controls-grid"[^>]*sm:grid-cols-2[^>]*xl:grid-cols-3/)
  assert.match(catalogEditorSource, /min-h-11[^>]*rounded-xl/, 'compact switch rows must retain a 44px mobile touch target')
})

runTest('the website Low and Out inputs exist only in website-wide mode; the shop-thresholds mode shows a one-line note instead, in both packs', () => {
  const normalized = catalogEditorSource.replace(/\r\n/g, '\n')
  const globalBranch = normalized.indexOf("customer_portal_stock_threshold_mode === 'global' ? (")
  const noteBranch = normalized.indexOf('data-testid="portal-stock-threshold-product-note"')
  const lowInput = normalized.indexOf('id="portal-low-stock-threshold"')
  const outInput = normalized.indexOf('id="portal-out-stock-threshold"')
  assert.ok(globalBranch > 0 && lowInput > globalBranch && outInput > lowInput && noteBranch > outInput, 'both inputs sit inside the website-wide branch, the note in the other')
  assert.equal(normalized.split('id="portal-low-stock-threshold"').length, 2, 'one low input, not a second always-visible copy')
  const read = (pack: string) => fs.readFileSync(new URL(`../src/lang/${pack}.json`, import.meta.url), 'utf8')
  for (const pack of ['en', 'km']) {
    const text = read(pack)
    assert.equal(text.split('"stockThresholdProductNote"').length, 3, `${pack}: the note exists at both pack locations`)
  }
  assert.doesNotMatch(read('en'), /Use each product threshold/, 'the option no longer claims each product threshold: in a global-mode shop the website uses the Settings number')
})

runTest('portal editor compaction keeps guidance, validation, preview, and linked account actions', () => {
  assert.match(catalogEditorSource, /<HintLabel[\s\S]*portalAssistantHint/)
  assert.match(catalogEditorSource, /<HintLabel[\s\S]*translationOverridesHint/)
  assert.match(catalogEditorSource, /<HintLabel[\s\S]*stockThresholdHint/)
  assert.doesNotMatch(catalogEditorSource, /<p[^>]*>\{copy\('stockThresholdHint'/)
  assert.match(catalogEditorSource, /onSave=\{requestSave\}/, 'Save goes through the review (ED-1a); the button itself is editor/EditorBar.tsx')
  assert.doesNotMatch(catalogEditorSource, /previewSectionRef|jumpToPreview/, 'the "Jump to preview" text button is gone (ED-1a); the eye button arrives with the split view (ED-1b)')
  assert.match(catalogEditorSource, /href=\{publicPortalUrl\}[^>]*target="_blank"/)
  assert.match(catalogEditorSource, /navigateTo\('promotions', LOYALTY_ANCHOR\)/)
})

runTest('portal editor compaction preserves cover, FAQ, contact, and social draft wiring', () => {
  assert.match(catalogEditorSource, /value=\{editorDraft\.customer_portal_cover_image\}/)
  assert.match(catalogEditorSource, /uploadDraftImage\('customer_portal_cover_image'\)/)
  assert.match(catalogEditorSource, /faqItems\.map[\s\S]*updateFaqItem\(item\.id, 'question'/)
  assert.match(catalogEditorSource, /faqItems\.map[\s\S]*updateFaqItem\(item\.id, 'answer'/)
  const contact = catalogEditorSource.slice(catalogEditorSource.indexOf('id="portal-section-contact"'), catalogEditorSource.indexOf('id="portal-section-products"'))
  assert.match(contact, /<SocialAccountsPanel ed=\{ed\} language=\{language\} draft=\{editorDraft\} setDraft=\{setDraft\} failedField=\{failedField\} \/>/, 'the accounts are edited in Contact')
  assert.doesNotMatch(catalogEditorSource, /setDraft\('customer_portal_(?:show_)?(?:contact_|website|facebook|instagram|telegram)/, 'no second place writes an older account field')
})

runTest('portal editor work leaves product filter popovers viewport-portalled', () => {
  assert.match(portalFilterSource, /import LazyPortalMenu from '\.\.\/shared\/LazyPortalMenu'/)
  assert.match(portalFilterSource, /<LazyPortalMenu[\s\S]*max-w-\[calc\(100vw-1rem\)\]/)
  assert.match(portalFilterSource, /role="dialog"[\s\S]*role="listbox"/)
})

runTest('public product discovery uses a sticky unified search, responsive brand index, and explicit paging controls', () => {
  assert.match(catalogProductsSectionSource, /focus-within:border-\[#7a5c22\][\s\S]*sticky top-16|sticky top-16[\s\S]*focus-within:border-\[#7a5c22\]/,
    'search should stay sticky and use the same brass discovery accent as filters')
  assert.match(catalogProductsSectionSource, /copy\('jumpToBrand', 'Jump to brand'\)/,
    'the brand index still needs its labelled, translated name')
  // The brand index used to be TWO controls: a scrolling 4-column letter grid
  // in the desktop aside and a horizontally scrolling chip row below `lg`.
  // Both were inner scroll containers over the product list. They are now one
  // screen-edge rail that serves every breakpoint (see alphaIndexRail.test.ts
  // and storefrontScrollRoot.test.ts) -- and BOTH mounts of this section keep
  // an index: the storefront pins it to the screen edge, the admin portal
  // editor's preview takes the in-flow variant so it cannot float out of the
  // preview panel.
  assert.match(catalogProductsSectionSource, /<AlphaIndexRail\b[\s\S]*edge=\{publicView \? 'screen' : 'inline'\}/,
    'every breakpoint gets the same vertical brand rail, and the editor preview gets one too')
  assert.doesNotMatch(catalogProductsSectionSource, /max-h-\[min\(18rem,calc\(100vh-32rem\)\)\]/,
    'the desktop letter grid and its inner scroller are retired')
  assert.match(catalogPaginationSource, /import PaginationControls from '\.\.\/shared\/PaginationControls'/,
    'storefront paging should use the same current Back/Next control as the rest of the app')
  assert.match(catalogPaginationSource, /export const CATALOG_DEFAULT_PAGE_SIZE = 50/,
    'the default storefront page size remains aligned with the server response contract')
  // The option list and its handler/prop plumbing here in the wrapper survive
  // P10-20 (owner, 2026-09-17: "no need to show rows per page options") even
  // though the shared PaginationControls' centered branch no longer renders a
  // selector for them (see storefrontPagerLayout.test.ts) -- this wrapper still
  // forwards them unconditionally, so a future restore has a correct value to
  // plug back in rather than a removed constant to reconstruct blind.
  assert.match(catalogPaginationSource, /export const CATALOG_PAGE_SIZE_OPTIONS: number\[\] = \[20, 50, 100\]/,
    'the three sizes a shopper could pick between remain a named constant even while unrendered')
  assert.match(catalogPaginationSource, /onPageSizeChange=\{onPageSizeChange\}[\s\S]*pageSizeOptions=\{pageSizeOptions\}/,
    'the centred public pager wrapper must still forward the size handler and the option list')
  assert.match(catalogPaginationSource, /layout="centered"/,
    'public paging remains one centred Back/page/Next control')
})

runTest('public catalog scrolls through the document and keeps its pager controls in the storefront order', () => {
  // BOTH public entries, not just the one CatalogPage owns. index.tsx mounts
  // PublicCatalogRoot -> PublicCatalogPage for every path on the customer
  // host; App.tsx mounts <CatalogPage publicView /> for the in-app route. The
  // marker is what main.css keys the document-scroll unlock off, so a route
  // that forgets it ships a storefront the browser will not scroll. Each one
  // also RESTORES the previous value instead of blindly removing it, so a
  // StrictMode double-mount -- or a public route nested under a shell that
  // already set the marker -- cannot leave the document stripped of it.
  for (const [route, source] of [['PublicCatalogPage', publicCatalogPageSource], ['CatalogPage', catalogPageSource]]) {
    // Named for BOTH elements on purpose. main.css keys the scroll unlock off
    // html[data-public-portal] and the body growth off body[data-public-portal],
    // so a route that stamps only one of them still ships a page that will not
    // scroll -- and one loose wildcard match across the whole file would not
    // notice the missing half.
    assert.ok(source.includes("html.setAttribute('data-public-portal', 'true')"),
      route + ' must stamp the document element with the public scroll marker')
    assert.ok(source.includes("body.setAttribute('data-public-portal', 'true')"),
      route + ' must stamp the body with the public scroll marker')
    assert.ok(source.includes("const previousHtmlMarker = html.getAttribute('data-public-portal')")
      && source.includes("const previousBodyMarker = body.getAttribute('data-public-portal')"),
      route + ' must capture the previous marker values before overwriting them')
    assert.ok(source.includes("if (previousHtmlMarker === null) html.removeAttribute('data-public-portal')")
      && source.includes("if (previousBodyMarker === null) body.removeAttribute('data-public-portal')"),
      route + ' must RESTORE the previous markers on unmount, not blindly remove them')
  }
  // Neither public root may declare a vertical scroller of its own: the
  // document owns the one page scroll. storefrontScrollRoot.test.ts carries
  // the full shell contract, including why 'overflow-x: clip' is the only
  // overflow left on the preview surface.
  assert.match(catalogPreviewSurfaceSource, /publicView \? 'min-h-screen w-full overflow-x-clip'/,
    'the public surface must not create a nested vertical scroller')
  assert.doesNotMatch(catalogPreviewSurfaceSource, /publicView \? \{[^}]*overflowY:\s*'auto'/,
    'the content-height public root must not trap wheel/touch events in a second scroll owner')
  assert.doesNotMatch(catalogPageSource, /publicView \? \{[^}]*overflowY:\s*'auto'/,
    'legacy public-view wrappers must not trap wheel/touch events in a second scroll owner')
  // Pager ORDER, on the one control both public paths mount: CatalogPage and
  // PublicCatalogPage -> CatalogPreviewSurface both render
  // CatalogProductsSection, which mounts CatalogPaginationControls above and
  // below the grid. Asserting layout="centered" alone only proves which
  // variant is asked for; this reads the variant's own branch so a reordering
  // edit inside PaginationControls cannot silently move Back behind the page
  // number on the storefront.
  assert.match(catalogPaginationSource, /layout="centered"/)
  const pagerBranchStart = paginationControlsSource.indexOf("if (layout === 'centered')")
  const pagerBranchEnd = paginationControlsSource.indexOf('if (compact && rangeAsPageSize)')
  assert.ok(pagerBranchStart >= 0 && pagerBranchEnd > pagerBranchStart, 'the dedicated storefront pager branch must exist')
  const pagerBranch = paginationControlsSource.slice(pagerBranchStart, pagerBranchEnd)
  // Anchored on the page FIELD, not on `aria-label={pageLabel}`: the branch's
  // <nav> landmark is named from the same label and sits before Back, so that
  // string finds the wrapper first and the order check passes on any layout.
  // P10-20 (owner, 2026-09-17: "no need to show rows per page options")
  // retired the per-page selector this branch carried after its 2026-09-14
  // restore and 2026-09-15 reorder (see storefrontPagerLayout.test.ts for the
  // full retirement contract) -- so there is no selector position left to
  // pin here, only that it is gone and the remaining three controls keep
  // their order.
  assert.doesNotMatch(pagerBranch, /<PageSizeSelect/, 'P10-20 retired the per-page selector from the storefront pill')
  const backAt = pagerBranch.indexOf('aria-label={backLabel}')
  const pageFieldAt = pagerBranch.indexOf('inputMode="numeric"')
  const totalPagesAt = pagerBranch.indexOf('/ {totalPages}')
  const nextAt = pagerBranch.indexOf('aria-label={nextLabel}')
  assert.ok(backAt > 0 && pageFieldAt > 0 && totalPagesAt > 0 && nextAt > 0,
    'the storefront pager must keep a Back control, an editable page field, a total-page count and a Next control')
  assert.ok(backAt < pageFieldAt, 'Back must precede the page indicator')
  assert.ok(pageFieldAt < totalPagesAt, 'the page number must precede its total')
  assert.ok(totalPagesAt < nextAt, 'the page indicator must precede Next')
  const navAt = pagerBranch.indexOf('<nav ')
  assert.ok(navAt >= 0 && navAt < backAt, 'the whole storefront pager must sit inside a landmark, not a bare div')
  assert.ok(pagerBranch.slice(navAt, backAt).includes('aria-label={pageLabel}'),
    'the pager landmark must carry an accessible name a screen-reader user can jump to')
  // Both captions come from the shared pack keys with an English fallback --
  // never the raw lowercase key, which is what a map's '|| key' fallback
  // prints when the map has no entry for it.
  assert.match(paginationControlsSource, /const backLabel = typeof t === 'function' \? \(t\('back'\) \|\| 'Back'\)/)
  assert.match(paginationControlsSource, /const nextLabel = typeof t === 'function' \? \(t\('next'\) \|\| 'Next'\)/)
})

// P10-20 (owner, 2026-09-17: "no need to show rows per page options") retired
// the storefront's rendered per-page selector for good -- see
// storefrontPagerLayout.test.ts for the render-side retirement contract. This
// test used to pin that selector's existence; it is inverted below to pin its
// absence instead. What survives, and is still worth proving end-to-end, is
// that the SURROUNDING plumbing (the products section's page-size state, its
// persistence, and its precedence over a bootstrap payload) was left intact
// rather than half-removed -- so a future restore of the selector has
// something correct to plug back into.
runTest('the public pager renders no size selector (P10-20), but the surrounding page-size plumbing survives intact', () => {
  const pagerBranch = paginationControlsSource.slice(
    paginationControlsSource.indexOf("if (layout === 'centered')"),
    paginationControlsSource.indexOf('if (compact && rangeAsPageSize)'),
  )
  assert.doesNotMatch(pagerBranch, /<PageSizeSelect/, 'P10-20 retired the per-page selector from the storefront pill; it must not silently come back')
  assert.doesNotMatch(pagerBranch, /if \(totalPages <= 1 && !showPageSizeSelect\) return null/,
    'the retired selector\'s one-page keep-alive exception must not come back either')

  // Wired at BOTH pager mounts of the products section...
  // ...by ONE shared pager element, rendered above (TopPager) and below the grid.
  assert.equal((catalogProductsSectionSource.match(/onPageSizeChange=\{updatePageSize\}/g) || []).length, 1,
    'the one pager element above and below the grid changes the page size')
  assert.match(catalogProductsSectionSource, /<TopPager>\{catalogPager\}<\/TopPager>[\s\S]*\{catalogPager\}/, 'the pager is mounted above and below from the same element')
  // Counted, not matched: with only one mount required, dropping the key from
  // the other left every test AND verify:i18n green while that selector
  // announced the raw key "per_page" to a screen reader.
  assert.equal((catalogProductsSectionSource.match(/per_page: copy\('perPage', 'Per page'\)/g) || []).length, 1,
    'the shared pager element (above and below the grid) must resolve the accessible name through the portal packs, which already translate perPage')
  assert.doesNotMatch(catalogProductsSectionSource, /it is a Filters field now/,
    'the size control is on the pager row again, so the Filters-field note must not survive')

  // ...and fed identically by BOTH public paths: the viewer's choice outranks
  // the server's page size, resets to page 1, and is remembered per browser.
  for (const [route, source, handler] of [
    ['PublicCatalogPage', publicCatalogPageSource, 'changeProductPageSize'],
    ['CatalogPage', catalogPageSource, 'changePortalProductPageSize'],
  ]) {
    assert.match(source, new RegExp('setProductPageSize[=:] ?\\{?' + handler),
      route + ' must hand the products section a page-size handler')
    const body = source.slice(source.indexOf('const ' + handler + ' = (nextSize: number) => {'))
    assert.ok(body.startsWith('const ' + handler), route + ' must define that handler')
    const handlerBody = body.slice(0, body.indexOf('\n  }'))
    assert.match(handlerBody, /writeStoredCatalogPageSize\(size\)/, route + ' must persist the choice for the next visit')
    assert.match(handlerBody, /viewerPageSizeRef\.current = size/, route + ' must make the choice outrank later server payloads')
    assert.match(handlerBody, /Page\(1\)/, route + ' must return to page 1 when the page size changes')
    assert.match(source, /viewerPageSizeRef = useRef\(readStoredCatalogPageSize\(\)\)/,
      route + ' must read the stored viewer size before the server tells it one')
    assert.match(source, /if \(!viewerPageSizeRef\.current\) set(Portal)?ProductPageSize\(Number\(/,
      route + ' must not let a bootstrap payload overwrite the viewer choice')
    assert.match(source, /bootstrapPageSizeMatchesViewer\(/,
      route + ' must re-run the product search when the bootstrap page was cut at another size')
  }
})

// The Website Editor's portal cache reader is a module-local function inside a
// component file far too heavy to bundle whole, so it is lifted out by source
// slice and compiled with esbuild: the REAL source runs, and `window` arrives as
// a parameter, which is the only way to hand it one whose storage getters throw.
// The storefront keeps no saved copy at all (tests/publicFirstPaint.test.ts).
function loadPortalCacheReader(source: string, keyConst: string, otherConsts: string[]) {
  const lf = source.replace(/\r\n/g, '\n')
  const start = lf.indexOf('function readPortalCache(')
  assert.ok(start > 0, 'readPortalCache must still exist')
  const end = lf.indexOf('\n}\n', start)
  assert.ok(end > start, 'readPortalCache must still end at a top-level brace')
  const declarations = [keyConst, ...otherConsts].map((name) => {
    const declared = lf.match(new RegExp('^const ' + name + ' = .*$', 'm'))
    assert.ok(declared, name + ' must still be a module constant')
    return declared[0]
  })
  const compiled = transformSync(declarations.join('\n') + '\n' + lf.slice(start, end + 2), {
    loader: 'ts',
    format: 'esm',
  }).code
  const factory = new Function('window', compiled + '\nreturn readPortalCache')
  const key = String(declarations[0].split(' = ')[1] || '').replace(/^'|'$/g, '')
  return { key, read: (hostWindow: unknown) => (factory(hostWindow) as () => unknown)() }
}

runTest('the Website Editor portal cache reader survives a browser that blocks site data', () => {
  // Safari private mode and Chrome's "block all cookies" make the PROPERTY
  // throw, not getItem -- so a reader that lists the stores outside its try
  // throws out of a useRef initializer on the very first render. The
  // storefront root has a Suspense boundary but no error boundary, so that
  // rendered the whole page blank.
  const blockedWindow = {}
  for (const property of ['sessionStorage', 'localStorage']) {
    Object.defineProperty(blockedWindow, property, {
      configurable: true,
      get() { throw new Error('SecurityError: The operation is insecure.') },
    })
  }

  for (const [route, source, keyConst, otherConsts] of [
    ['CatalogPage', catalogPageSource, 'PORTAL_CACHE_KEY', ['PORTAL_CACHE_MAX_AGE_MS', 'PORTAL_CACHE_PRODUCT_LIMIT']],
  ] as Array<[string, string, string, string[]]>) {
    const { key, read } = loadPortalCacheReader(source, keyConst, otherConsts)
    assert.equal(read(blockedWindow), null, route + ' must read blocked storage as "no cache", never throw')

    // Positive control: same reader, same call, a storage that works. Without
    // it this test would pass just as happily against a reader that returns
    // null unconditionally.
    const entries = new Map<string, string>([[key, JSON.stringify({
      cachedAt: Date.now(),
      products: [{ id: 7, name: 'Serum' }],
    })]])
    const store = {
      getItem: (name: string) => entries.get(name) ?? null,
      setItem: (name: string, value: string) => { entries.set(name, value) },
      removeItem: (name: string) => { entries.delete(name) },
    }
    const cached = read({ sessionStorage: store, localStorage: store }) as { products?: unknown[] } | null
    assert.equal(cached?.products?.length, 1, route + ' must still read a real cached payload')
  }
})

runTest('neither public path seeds its grid from a payload cut at another page size', () => {
  // The bootstrap payload is page 1 at the Worker's fixed 50, ordered
  // promoted/brand/name (routes/portal.ts buildPortalCatalog), while a browse
  // payload renders A-Z by name -- so for a shopper on 20 it is neither page 1
  // nor a prefix of it. Seeding it anyway put 50 cards under a pager that read
  // "1 / total-over-20" for one round trip.
  const waitsForViewerSizedPage = (source: string) => /if \(bootstrapMatchesViewer\) setProducts\(/.test(source)
    && /setAwaitingViewerSizedProducts\(false\)/.test(source)
    && /loadingProducts[:=] ?\{?\(?[^\r\n]*awaitingViewerSizedProducts/.test(source)
  assert.ok(
    /const seedMatchesViewerPageSize = !cachedPortal/.test(catalogPageSource)
      && /seedMatchesViewerPageSize (\?|&&)/.test(catalogPageSource)
      && /useState\(\(\) => !seedMatchesViewerPageSize\)/.test(catalogPageSource)
      && waitsForViewerSizedPage(catalogPageSource),
    'CatalogPage must gate its cached grid seed on the viewer page size and keep the skeletons up meanwhile')
  assert.ok(
    /const \[products, setProducts\] = useState<CatalogProduct\[\]>\(\[\]\)/.test(publicCatalogPageSource)
      && /const \[awaitingViewerSizedProducts, setAwaitingViewerSizedProducts\] = useState\(true\)/.test(publicCatalogPageSource)
      && waitsForViewerSizedPage(publicCatalogPageSource),
    'the storefront starts with no products and keeps the skeletons up until a page cut at the viewer size lands')

  for (const [route, source] of [
    ['PublicCatalogPage', publicCatalogPageSource],
    ['CatalogPage', catalogPageSource],
  ]) {
    assert.doesNotMatch(source, /slice\(0, ?viewerPageSize/,
      route + ' must not seed a PREFIX either: the payload is ordered by brand, the grid by name')
    // EVERY seed from a bootstrap payload, not just the first one found: both
    // of CatalogPage's bootstrap paths (public route and editor preview) mount
    // the same viewer-sized pager, so one gated site proves nothing about the
    // other.
    const bootstrapSeeds = source.match(/[^\r\n]*setProducts\((?:mergedProducts|nextProducts)\)[^\r\n]*/g) || []
    assert.ok(bootstrapSeeds.length > 0, route + ' must still seed its grid from the bootstrap payload')
    for (const seed of bootstrapSeeds) {
      assert.match(seed, /if \(bootstrapMatchesViewer\) setProducts\(/,
        route + ' seeds the grid from a bootstrap payload without checking its page size: ' + seed.trim())
    }
  }
})

// Reversed by the owner on 2026-09-25 (P-public-3): an empty row is left out
// instead of reading "Not provided yet." Every section stays WIRED -- a
// product that has the text still shows it -- and the gating itself is
// pinned in tests/productDetailOfficialName.test.ts.
runTest('public product details wire every prepared section and show none as "Not provided yet"', () => {
  for (const section of ['features_benefits', 'who_for', 'ingredients', 'caution']) {
    assert.match(productDetailFlyoutSource, new RegExp(`sectionKey="${section}"`), `${section} should stay wired`)
  }
  assert.match(productDetailFlyoutSource, /sectionKey="need_more_details"/)
  for (const label of ['productInStore', 'productIntroduction', 'productCategory', 'productBrand']) {
    assert.match(productDetailFlyoutSource, new RegExp(`copy\\('${label}'`), `${label} should stay wired for products that have it`)
  }
  assert.doesNotMatch(productDetailFlyoutSource, /Not provided yet\./)
  // Owner, 2026-09-25: Need More Details / Caution fall back to the owner's
  // own wording (productDetailDefaultsText.ts), not a generic line.
  assert.match(productDetailFlyoutSource, /resolveProductDetailDefault\('need_more_details'/)
})

runTest('public media blocks ordinary save, drag, and long-press interactions', () => {
  assert.match(publicCatalogPageSource, /data-public-media-protection="true"/)
  assert.match(publicCatalogPageSource, /onContextMenuCapture=/)
  assert.match(publicCatalogPageSource, /onDragStartCapture=/)
  assert.match(publicCatalogPageSource, /onAuxClickCapture=/)
  assert.match(catalogImagesSource, /data-protected-media="true"/)
  assert.match(catalogImagesSource, /draggable=\{false\}/)
  assert.match(publicPortalCssSource, /-webkit-touch-callout:\s*none/)
  assert.match(publicPortalCssSource, /-webkit-user-drag:\s*none/)
  assert.match(publicPortalCssSource, /user-select:\s*none/)
})

type ColumnRange = readonly [number, number]
const gridLimits = (): { desktop: ColumnRange; phone: ColumnRange } => {
  const limits = (portalDisplay as Record<string, unknown>).PORTAL_GRID_LIMITS as { desktop: ColumnRange; phone: ColumnRange } | undefined
  assert.ok(limits, 'portalCatalogDisplay.ts exports the one PORTAL_GRID_LIMITS object')
  return limits
}
const workerClamp = (key: string): ColumnRange => {
  const portalRoute = fs.readFileSync(new URL('../../cloudflare/src/routes/portal.ts', import.meta.url), 'utf8')
  const clamp = portalRoute.split('\n').find((line) => line.includes(`toNumber(settings.${key},`))
  const bounds = clamp?.match(/Math\.min\((\d+), Math\.max\((\d+),/)
  assert.ok(bounds, `the Worker still clamps ${key}`)
  return [Number(bounds[2]), Number(bounds[1])]
}
const inputTag = (source: string, id: string): string => {
  const at = source.indexOf(`id="${id}"`)
  assert.ok(at > 0, `the editor renders #${id}`)
  return source.slice(source.lastIndexOf('<input', at), source.indexOf('/>', at))
}
const unixLines = (source: string): string => source.replace(/\r\n/g, '\n')
const editorColumnsSource = unixLines(catalogEditorSource)
const catalogPageColumnsSource = unixLines(catalogPageSource)

runTest('T-G1: the storefront grid never offers more computer columns than the shop shows (B5)', () => {
  assert.equal(getPortalGridClass(10), getPortalGridClass(8), 'ten columns render as the eight the Worker publishes')
  assert.equal(getPortalGridClass(9), getPortalGridClass(8))
  assert.notEqual(getPortalGridClass(7), getPortalGridClass(8), 'eight is still a column count of its own')
  assert.deepEqual(gridLimits().desktop, workerClamp('customer_portal_grid_columns_desktop'), 'the computer range is the one the Worker publishes')
})

runTest('T-G2: the computer-columns input, the preview and the Save read the same limits object (B5)', () => {
  const desktopInput = inputTag(editorColumnsSource, 'portal-grid-desktop')
  assert.match(desktopInput, /\smin=\{editorLimits\.desktop\[0\]\}/, 'the computer-columns minimum comes from editorLimits')
  assert.match(desktopInput, /\smax=\{editorLimits\.desktop\[1\]\}/, 'the computer-columns maximum comes from editorLimits (a literal 10 let the preview show 9 and 10)')
  const contextStart = catalogPageColumnsSource.indexOf('const editorContextValue = {')
  const context = catalogPageColumnsSource.slice(contextStart, catalogPageColumnsSource.indexOf('\n    }\n', contextStart))
  assert.match(context, /\n\s+editorLimits: PORTAL_GRID_LIMITS,\n/, 'the editor gets the limits through the context value')
  const applyDraftStart = catalogPageColumnsSource.indexOf('function applyDraft(')
  const applyDraft = catalogPageColumnsSource.slice(applyDraftStart, catalogPageColumnsSource.indexOf('\n}\n', applyDraftStart))
  assert.match(applyDraft, /gridColumnsDesktop: clampToRange\([^\n]*PORTAL_GRID_LIMITS\.desktop\)/, 'the preview config clamps with the same object')
  assert.match(catalogPageColumnsSource, /const desktopGridColumns = clampToRange\([^\n]*PORTAL_GRID_LIMITS\.desktop\)/, 'the preview grid clamps with the same object')
  assert.match(catalogPageColumnsSource, /const sanitizedGridDesktop = clampToRange\([^\n]*PORTAL_GRID_LIMITS\.desktop\)/, 'the Save clamps with the same object')
  assert.doesNotMatch(catalogPageColumnsSource, /Math\.min\(\d+, Math\.max\(\d+, [^\n]*(?:grid_columns|sanitizedGrid|gridColumns)/, 'no grid column clamp keeps its own literal bounds')
})

runTest('T-G3: the phone-columns input starts at the smallest count the shop renders; a stored 1 still round-trips (B7)', () => {
  const rendersOwnCount = (columns: number) => getPortalMobileGridClass(columns).split(' ').some((className) => className.endsWith(`grid-cols-${columns}`))
  const storefrontFloor = [1, 2, 3].find(rendersOwnCount)
  assert.equal(storefrontFloor, 2, 'the storefront shows at least two columns on a phone')
  const phoneInput = inputTag(editorColumnsSource, 'portal-grid-mobile')
  const literalMin = phoneInput.match(/\smin="(\d+)"/)?.[1]
  assert.equal(literalMin, undefined, `the phone-columns input offers ${literalMin}, which the shop shows as ${storefrontFloor}`)
  assert.match(phoneInput, /\smin=\{editorLimits\.phone\[0\]\}/)
  assert.match(phoneInput, /\smax=\{editorLimits\.phone\[1\]\}/)
  assert.equal(gridLimits().phone[0], storefrontFloor, 'the phone minimum is the storefront floor')
  assert.equal(gridLimits().phone[1], workerClamp('customer_portal_grid_columns_mobile')[1])
  const storedDeclaration = catalogPageColumnsSource.match(/^const STORED_PHONE_COLUMNS: ColumnRange = \[(\d+), PORTAL_GRID_LIMITS\.phone\[1\]\]$/m)
  assert.ok(storedDeclaration, 'CatalogPage keeps the stored phone range beside its Save, capped by the one limits object')
  const stored: ColumnRange = [Number(storedDeclaration[1]), gridLimits().phone[1]]
  assert.deepEqual(stored, workerClamp('customer_portal_grid_columns_mobile'), 'the Save keeps the range the Worker stores, so an untouched 1 is sent back as 1')
  assert.match(catalogPageColumnsSource, /const sanitizedGridMobile = clampToRange\([^\n]*STORED_PHONE_COLUMNS\)/)
  const clamp = (portalDisplay as Record<string, unknown>).clampToRange as ((value: number, range: ColumnRange) => number) | undefined
  assert.equal(typeof clamp, 'function', 'one clamp helper for every column range')
  assert.equal(clamp!(1, gridLimits().phone), 2, 'a stored 1 is shown as 2')
  assert.equal(clamp!(1, stored), 1, 'and saved back as 1 when not edited')
  assert.equal(clamp!(10, gridLimits().desktop), 8)
})

runTest('public mobile controls and overlays keep accessible touch/dialog contracts', () => {
  assert.match(publicPortalCssSource, /@media \(pointer: coarse\)[\s\S]*min-height:\s*44px/)
  assert.match(publicPortalCssSource, /button\[aria-label\][\s\S]*min-width:\s*44px/)
  // The page's one overlay is the account sheet; Saved and List are a full page, not a dialog.
  const portalSheetSource = fs.readFileSync(new URL('../src/components/catalog/PortalSheet.tsx', import.meta.url), 'utf8')
  assert.match(portalSheetSource, /role="dialog"[\s\S]*aria-modal="true"/)
  assert.match(publicCatalogPageSource, /<PortalSheet\b/, 'the page opens its account sheet through PortalSheet')
  assert.match(productDetailFlyoutSource, /role="dialog"[\s\S]*aria-modal="true"/)
})

if (failed > 0) {
  process.exitCode = 1
}
