// Browser copy of normalizeContactName in cloudflare/src/lib/contactDuplicates.ts, for comparing names only.
export function normalizeContactName(value: unknown): string {
  return String(value ?? '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF\u00AD]/g, '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}
