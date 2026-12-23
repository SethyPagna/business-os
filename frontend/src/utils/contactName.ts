// Browser copy of normalizeContactName in cloudflare/src/lib/contactDuplicates.ts, for comparing names only.
export function normalizeContactName(value: unknown): string {
  return String(value ?? '')
    .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}
