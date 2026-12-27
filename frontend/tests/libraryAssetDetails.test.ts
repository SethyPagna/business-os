import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// 8.1 (Part 418): "click an image to open details -- what is using it,
// edit, and rewire." Source pins across the four layers so no half can
// silently drop out: the backend endpoints, the transport, the FilesPage
// details modal, and the permission/guard rules the locked notes require.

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

const routeSource = readFileSync(new URL('../../cloudflare/src/routes/files.ts', import.meta.url), 'utf8')
const transportSource = readFileSync(new URL('../src/api/fileTransport.ts', import.meta.url), 'utf8')
const pageSource = readFileSync(new URL('../src/components/files/FilesPage.tsx', import.meta.url), 'utf8')

runTest('8.1/F57: the usage drill-in names every protected reference kind and stays read-open', () => {
  assert.match(routeSource, /app\.get\('\/:id\/usage'/)
  // named rows for each reference kind the counts already summarize
  assert.match(routeSource, /SELECT id, name, barcode FROM products WHERE image_path = @path/)
  assert.match(routeSource, /FROM product_images pi LEFT JOIN products p ON p\.id = pi\.product_id/)
  assert.match(routeSource, /SELECT id, name, username FROM users WHERE avatar_path = @path/)
  assert.match(routeSource, /loadPromotionImageReferences\(db, \[publicPath\]\)/)
  assert.match(routeSource, /WITH requested_promotion_paths\(path,query_start,query_end,hash_start,hash_end\) AS/)
  // settings keys are reported (and later skipped by rewire), never guessed
  assert.match(routeSource, /settings: settingKeys/)
})

runTest('8.1: rewire is full-access, image-to-image, duplicate-safe, and skips settings', () => {
  assert.match(routeSource, /app\.post\('\/:id\/rewire'/)
  assert.match(routeSource, /Rewiring file references requires Full Access to Library\./)
  assert.match(routeSource, /can only be rewired to another IMAGE/)
  // a product already holding the target image must not gain a duplicate row
  assert.match(routeSource, /DELETE FROM product_images WHERE image_path = @from AND product_id IN \(\s*SELECT product_id FROM product_images WHERE image_path = @to\)/)
  // covers, gallery and avatars repoint; settings deliberately do not
  assert.match(routeSource, /UPDATE products SET image_path = @to/)
  assert.match(routeSource, /UPDATE product_images SET image_path = @to/)
  assert.match(routeSource, /UPDATE users SET avatar_path = @to/)
  assert.match(routeSource, /settingsSkipped/)
  // stock caches see the change
  assert.match(routeSource, /bumpVersion\(c\.env, 'products'\)/)
})

runTest('8.1: the transport surfaces both endpoints without an offline mirage', () => {
  assert.match(transportSource, /export async function getFileUsage/)
  assert.match(transportSource, /File usage is unavailable/)
  assert.match(transportSource, /promotions\?: Array<\{ id: number; title: string \| null; is_active: number \| null \}>/)
  assert.match(transportSource, /export function rewireFileAsset/)
  assert.match(transportSource, /to_file_id: Number\(toFileId\)/)
})

runTest('8.1/F57: the details modal shows promotions as protected, not rewritable, usage', () => {
  // the click-through modal fetches usage on open and renders each kind
  assert.match(pageSource, /filesApi\.getFileUsage\(asset\.id\)/)
  assert.match(pageSource, /tr\('files_use_cover', 'Product cover'/)
  assert.match(pageSource, /tr\('files_use_gallery', 'Product gallery'/)
  assert.match(pageSource, /tr\('files_use_avatar', 'User photo'/)
  assert.match(pageSource, /const promotionReferences = usage\?\.promotions \|\| \[\]/)
  assert.match(pageSource, /promotionReferences\.length > 0/)
  assert.match(pageSource, /promotionReferences\.map/)
  assert.match(pageSource, /Number\(row\.is_active\) === 0/)
  assert.match(pageSource, /if \(usage\.promotions\) parts\.push/)
  assert.match(pageSource, /<EntityLink page="settings"/, 'settings uses are linked to the page that changes them; rewire skips them')
  // rewire only for managers, only for images, never against itself
  assert.match(pageSource, /canManage && asset\.media_type === 'image'/)
  assert.match(pageSource, /String\(row\.id\) === String\(asset\.id\)\) return false/)
  assert.match(pageSource, /const referenceCount = usage \? usage\.covers\.length \+ usage\.gallery\.length \+ usage\.avatars\.length : 0/)
  // the page passes the real gate + refresh through
  assert.match(pageSource, /canManage=\{canManageLibrary\}/)
  assert.match(pageSource, /onRewired=\{\(\) => \{ void loadFiles\(\{ refreshMeta: true \}\) \}\}/)
})

runTest('F71: the focused adapter preserves the library search ownership and storage refresh cannot be acknowledged by a search', () => {
  assert.match(pageSource, /getFiles: \(options, requestOptions\) => getFilesRequest\(options, requestOptions\)/)
  assert.match(pageSource, /searchGroup: 'files:library-assets'/)
  assert.match(pageSource, /const storageMetaRefreshNeededRef = useRef\(true\)/)
  assert.match(pageSource, /if \(refreshMeta\) storageMetaRefreshNeededRef\.current = true/)
  assert.match(pageSource, /const includeMeta = storageMetaRefreshNeededRef\.current \|\| !filesLoadedOnceRef\.current/)
  assert.match(pageSource, /if \(includeMeta && Object\.prototype\.hasOwnProperty\.call\(result, 'physicalStorage'\)\) \{[\s\S]*storageMetaRefreshNeededRef\.current = false/)
  assert.match(pageSource, /const eventId = `\$\{channel\}:\$\{String\(syncChannel\.ts \?\? ''\)\}`[\s\S]*consumedFileSyncEventRef\.current === eventId[\s\S]*loadFilesLatestRef\.current\?\.\(\{ refreshMeta: true \}\)/)
})

if (failed > 0) {
  process.exitCode = 1
}
