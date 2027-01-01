// Small texts that said something untrue (source pins, one per text).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')
const pack = (lang: string) => JSON.parse(read(`lang/${lang}.json`)) as Record<string, string>

// The image import's second screen applies the import; it does not only review.
assert.doesNotMatch(pack('en').images_screen_one_hint, /only review/i)
assert.match(pack('en').images_screen_one_hint, /applies the import/)
assert.match(pack('km').images_screen_one_hint, /អនុវត្ត/)
assert.doesNotMatch(read('components/products/import/BulkImportModal.tsx'), /Screen 2 only reviews/)

// An administrator has no device limit and no approved devices: no "0 / 5".
assert.match(read('components/users/DeviceApprovals.tsx'), /deviceLimit && group\.devices\.length \?/)

// A sale without a customer is a walk-in, not "No data found".
const returns = read('components/returns/NewReturnModal.tsx')
assert.match(returns, /foundSale\.customer_name \|\| T\('walk_in', 'General'\)/)
assert.doesNotMatch(returns, /customer_name \|\| T\('no_data'/)

// The offers heading needs something under it: the banner alone counts only when the shop has posted an offer.
const section = read('components/catalog/CatalogProductsSection.tsx')
assert.doesNotMatch(section, /\|\| !!promotionsBanner\)/)
assert.match(section, /\|\| \(!!promotionsBanner && hasPostedOffers\)\)/)
assert.match(section, /getPortalPromotions\(\)/)
console.log('smallWrongTexts: ok')
