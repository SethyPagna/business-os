import type { WireImageChange } from './WireImagesReviewModal'

const MAX_PHOTOS = 3

/**
 * What takes a run back: the products that had photos get those again, cover first, and the others get none.
 * It works on the rows of the run itself. The list on the screen is read again after a run and no longer holds them.
 */
export function photosBeforeRun(run: readonly WireImageChange[]): { restore: WireImageChange[]; detach: number[] } {
  const before = run.map((change) => ({
    change,
    photos: [...new Set([change.currentImagePath, ...change.currentGallery].filter((path): path is string => Boolean(path)))].slice(0, MAX_PHOTOS),
  }))
  return {
    restore: before.filter(({ photos }) => photos.length).map(({ change, photos }) => ({ ...change, imagePaths: photos })),
    detach: before.filter(({ photos }) => !photos.length).map(({ change }) => change.productId),
  }
}
