// t() answers with the key itself when no pack has the text, and a key is a
// non-empty string, so `t(key) || 'English'` never reaches its fallback.
export function translateOr(t: ((key: string) => string | undefined) | null | undefined, key: string, fallback: string): string {
  const value = typeof t === 'function' ? t(key) : ''
  return value && value !== key ? value : fallback
}
