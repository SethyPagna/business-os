import assert from 'node:assert/strict'
import fs from 'node:fs'
import { photosBeforeRun } from '../src/components/products/wireImagesUndo.ts'

// Undo of a photo matching run works on the products of that run: the list on the screen is read again after a run and
// shows only products that still wait, so acting on that list took away the photos of other products.
const change = (productId: number, currentImagePath: string | null, currentGallery: string[]) => ({
  productId, productName: `P${productId}`, imageIds: [productId], imageNames: [`P${productId}.jpg`], imagePaths: [`/new-${productId}.jpg`],
  currentImagePath, currentGallery, replaces: Boolean(currentImagePath) || currentGallery.length > 0,
})
const run = [change(1, '/old-1.jpg', ['/old-1.jpg', '/old-1b.jpg']), change(2, null, []), change(3, '/cover-3.jpg', []), change(4, '/b.jpg', ['/a.jpg', '/b.jpg', '/c.jpg'])]
const { restore, detach } = photosBeforeRun(run)
assert.deepEqual(restore.map((entry) => [entry.productId, entry.imagePaths]), [
  [1, ['/old-1.jpg', '/old-1b.jpg']], [3, ['/cover-3.jpg']], [4, ['/b.jpg', '/a.jpg', '/c.jpg']],
], 'the photos of before, cover first')
assert.deepEqual(detach, [2], 'a product that had no photo has none again')
assert.deepEqual(photosBeforeRun([]), { restore: [], detach: [] })
const five = ['/a.jpg', '/b.jpg', '/c.jpg', '/d.jpg', '/e.jpg']
assert.deepEqual(photosBeforeRun([change(5, '/a.jpg', five)]).restore[0].imagePaths, five, 'all five photos an administrator gave it')

const modal = fs.readFileSync(new URL('../src/components/products/WireImagesReviewModal.tsx', import.meta.url), 'utf8')
assert.equal((modal.match(/onUnwire\(/g) ?? []).length, 1, 'photos are detached in one place')
assert.match(modal, /photosBeforeRun\(lastRun\)/)
assert.match(modal, /onUnwire\(detach\)/, 'only products of the run that had no photo')
assert.match(modal, /setLastRun\(selectedChanges\)\s+runPreview\(\)/, 'the run is kept before the list is read again')
console.log('PASS photo matching: Undo gives the products of the run the photos they had before')
