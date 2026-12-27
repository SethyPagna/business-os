// A return, a cancel, an Undo or a Redo can bring a removed product back, or remove it again (cloudflare/src/lib/removedProducts.ts). The answer names the products;
// api/http.ts reads it here for every write, so no window has to know about it, and AppContext shows the sentences.
export const PRODUCT_NOTES_EVENT = 'products:moved-with-goods'

const NOTE_KEYS = [
  ['products_back', 'products_back_with_goods'],
  ['products_removed_again', 'products_removed_with_goods'],
  ['products_kept', 'products_kept_with_goods'],
] as const

type ProductNotes = Partial<Record<(typeof NOTE_KEYS)[number][0], string[]>>

export function productNotesOf(result: unknown): ProductNotes | null {
  if (!result || typeof result !== 'object') return null
  const notes: ProductNotes = {}
  for (const [field] of NOTE_KEYS) {
    const names = (result as Record<string, unknown>)[field]
    if (Array.isArray(names) && names.length) notes[field] = names.map(String)
  }
  return Object.keys(notes).length ? notes : null
}

export function announceProductNotes(result: unknown): void {
  const notes = productNotesOf(result)
  if (notes && typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(PRODUCT_NOTES_EVENT, { detail: notes }))
}

export const productNoteSentences = (notes: ProductNotes, t: (key: string) => string | undefined): string[] => NOTE_KEYS.flatMap(([field, key]) => {
  const names = notes[field]
  return names?.length ? [String(t(key) || '').replace('{names}', () => names.join(', '))] : []
})
