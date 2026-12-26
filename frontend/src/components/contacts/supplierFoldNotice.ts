// What a supplier save that landed on a same-name supplier says (routes/contacts.ts: `merged` for an edit, `existing` for an
// add). Null for an ordinary save.
type FoldAnswer = { merged?: { name?: string | null }; existing?: { name?: string | null; changed?: boolean } }

export function supplierFoldNotice(result: unknown, tr: (key: string, fallbackEn: string, fallbackKm?: string) => string): string | null {
  const { merged, existing } = (result || {}) as FoldAnswer
  if (!merged && !existing) return null
  const template = merged || existing?.changed
    ? tr('contact_merged_with', 'Merged with {name}.', 'បានបញ្ចូលជាមួយ {name}។')
    : tr('contact_existing_unchanged', '{name} already exists. Nothing was changed.', '{name} មានរួចហើយ។ គ្មានអ្វីត្រូវបានផ្លាស់ប្ដូរទេ។')
  return template.replace('{name}', () => String((merged || existing)?.name || ''))
}
