// The one place the per-received-date entries chunk is imported from (ic_lot_counts). Its own module so a test can make the import fail (the mounted harness replaces this module's functions) and
// so the preload (InventoryCheckListRows) and the product's window share one loader.
export const loadLotEntries = (): Promise<typeof import('./InventoryCheckLotEntries.tsx')> => import('./InventoryCheckLotEntries.tsx')
// A warm-up only: its failure is swallowed (the window's own load retries and reports).
export const preloadLotEntries = (): void => { loadLotEntries().catch(() => {}) }
