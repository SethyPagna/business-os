// The page reads the identity the Worker writes into the document
// (src/app/clientIdentity.ts). One build serves every shop, so the two sides
// must agree on the neutral FlexOS identity and on every field, and index.html's
// own block (what a document the Worker never saw shows) must be the neutral one.
// Run: node tests/clientIdentity.test.ts
import assert from 'node:assert/strict'
import * as worker from '../../cloudflare/src/lib/clientIdentity.ts'
import { getClientIdentity, NEUTRAL_CLIENT_IDENTITY, parseClientIdentity, withShopName } from '../src/app/clientIdentity.ts'
import { firstShopIdentity, firstShopWorkerIdentity } from './firstShopIdentity.ts'

let checks = 0
function check(label: string, fn: () => void): void {
  fn()
  checks += 1
  console.log(`  ok  ${label}`)
}

check('the frontend neutral default is the Worker\'s, field by field', () => {
  assert.deepEqual(NEUTRAL_CLIENT_IDENTITY, worker.NEUTRAL_CLIENT_IDENTITY)
  assert.equal(NEUTRAL_CLIENT_IDENTITY.shopName, 'FlexOS')
})

check('whatever the Worker writes, the frontend reads back unchanged', () => {
  for (const identity of [firstShopWorkerIdentity, worker.resolveClientIdentity({ BUSINESS_OS_SHOP_NAME: 'ហាង "<&>"' })]) {
    assert.deepEqual(parseClientIdentity(JSON.parse(worker.clientIdentityJson(identity))), identity)
  }
})

check('a missing, broken or partial block falls back field by field', () => {
  for (const raw of [null, 'text', 7, {}]) assert.deepEqual(parseClientIdentity(raw), NEUTRAL_CLIENT_IDENTITY, String(raw))
  const partial = parseClientIdentity({ shopName: 'Shop', staffHost: ' ADMIN.Shop.Example ', shopCategory: 'other', shopIcons: { favicon: 3 } })
  assert.equal(partial.shopName, 'Shop')
  assert.equal(partial.shopNameKm, 'Shop')
  assert.equal(partial.staffHost, 'admin.shop.example')
  assert.equal(partial.shopCategory, '')
  assert.equal(partial.adminTitle, 'FlexOS Admin')
  assert.equal(partial.shopIcons.favicon, NEUTRAL_CLIENT_IDENTITY.shopIcons.favicon)
})

check('without a document the page is the neutral FlexOS', () => {
  assert.deepEqual(getClientIdentity(), NEUTRAL_CLIENT_IDENTITY)
})

check('copy tokens carry the configured names, once', () => {
  assert.equal(withShopName('{shop} | {shopNames} | {shopAlias}', firstShopIdentity), 'Leang Cosmetics | Leang Cosmetics/Leang Beauty | Leang Beauty')
  assert.equal(withShopName('{shop} | {shopNames} | {shopAlias}', NEUTRAL_CLIENT_IDENTITY), 'FlexOS | FlexOS | FlexOS')
  const odd = { ...NEUTRAL_CLIENT_IDENTITY, shopName: '{shopNames} $& Shop', shopNames: 'x' }
  assert.equal(withShopName('{shop}', odd), '{shopNames} $& Shop')
})

console.log(`\nclient identity (frontend): ${checks} checks passed`)
