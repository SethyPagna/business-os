// The public shop showed the riel price saved on a product: an old rate, an old price, or 0. The till charges the dollar price
// at today's rate and takes cash in whole 100-riel notes. Both now call one rule, and every place on the site goes through it.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { posExactRielTender } from '../src/components/pos/posRielCash.ts'
import { buildPortalPricePresentation, formatPortalPrice, portalListPriceText } from '../src/components/catalog/portalCatalogDisplay.ts'

const tillCash = (usd: number, rate: number) => posExactRielTender(Math.round(usd * 100) * rate / 100, true)
const riel = (text: string) => Number(text.split('/').pop()!.replace(/[^\d]/g, ''))

// Saved riel is stale (4100), absent, zero and mistyped: none of them is read.
for (const saved of [51250, undefined, 0, 4100]) {
  for (const rate of [4000, 4100, 4115]) {
    for (const usd of [12.5, 1.27, 0.01, 3.85]) {
      const shown = buildPortalPricePresentation({ selling_price_usd: usd, selling_price_khr: saved }, { priceDisplay: 'KHR', exchangeRate: rate }, formatPortalPrice)
      assert.equal(riel(shown.primaryText), tillCash(usd, rate), `$${usd} at ${rate}, saved ${saved}`)
    }
  }
}
// A discounted product: the riel follows the discounted dollar price, and the struck-through one the normal price.
const cut = buildPortalPricePresentation({ selling_price_usd: 10, selling_price_khr: 999, discount_enabled: true, discount_type: 'percent', discount_percent: 10 }, { priceDisplay: 'BOTH', exchangeRate: 4000 }, formatPortalPrice)
assert.equal(cut.primaryText, '$9.00 / 36,000៛')
assert.equal(cut.originalText, '$10.00 / 40,000៛')
assert.equal(cut.priceUsd, 9)

// My List and the share text: rows saved earlier are re-priced, never read out as they were stored.
const config = { priceDisplay: 'BOTH', exchangeRate: 4000, showPrices: true }
assert.equal(portalListPriceText({ priceText: '$12.50 / 51,250៛', priceUsd: 12.5 }, undefined, config), '$12.50 / 50,000៛')
assert.equal(portalListPriceText({ priceText: '$1,250.00 / 5៛' }, undefined, config), '$1,250.00 / 5,000,000៛', 'an older entry: its dollar text')
assert.equal(portalListPriceText({ priceText: '51,250៛' }, undefined, { ...config, priceDisplay: 'KHR' }), '', 'an old riel-only entry says nothing')
assert.equal(portalListPriceText({ priceText: '$12.50', priceUsd: 12.5 }, '$9.00 / 36,000៛', config), '$9.00 / 36,000៛', 'the loaded product wins')
assert.equal(portalListPriceText({ priceText: '$12.50', priceUsd: 12.5 }, undefined, { ...config, showPrices: false }), '')

// A product priced in riel only: its riel in every mode, never zero.
for (const priceDisplay of ['USD', 'KHR', 'BOTH']) {
  const only = buildPortalPricePresentation({ selling_price_usd: 0, selling_price_khr: 2000 }, { priceDisplay, exchangeRate: 4000 }, formatPortalPrice)
  assert.equal(only.primaryText, '2,000៛', priceDisplay)
  assert.equal(portalListPriceText({ priceText: only.primaryText, priceUsd: only.priceUsd }, undefined, { priceDisplay, exchangeRate: 4000, showPrices: true }), '2,000៛', `${priceDisplay}, a saved row`)
}

const source = (file: string) => readFileSync(new URL(`../src/components/catalog/${file}`, import.meta.url), 'utf8')
for (const page of ['PublicCatalogPage.tsx', 'CatalogPage.tsx']) assert.doesNotMatch(source(page), /function formatPortalPrice/, `${page} uses the shared formatter`)
assert.match(source('CatalogSecondaryTabs.tsx'), /formatPortalPrice\(servedPrice, item\.selling_price_khr, previewConfig\)/, 'assistant cards price as the list does')
const publicPage = source('PublicCatalogPage.tsx')
assert.match(publicPage, /listItems=\{listRows\}[\s\S]*savedItems=\{savedRows\}/)
assert.equal((publicPage.match(/formatPortalBucketText\(listRows,/g) || []).length, 2, 'copy and download')

console.log('PASS the public shop quotes the riel the till takes')
