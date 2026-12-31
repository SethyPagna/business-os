/**
 * For reports a page sends by itself: true once for each message in this tab, a reload included, and at most `max` times in
 * all. Without storage (private mode) once per page load.
 */
export function oncePerTab(tab: object, key: string, max: number): (message: string) => boolean {
  const sent = new Set<string>()
  try { for (const message of JSON.parse((tab as Window).sessionStorage.getItem(key) || '[]')) sent.add(String(message)) } catch { /* no storage */ }
  return (message) => {
    if (sent.has(message) || sent.size >= max) return false
    sent.add(message)
    try { (tab as Window).sessionStorage.setItem(key, JSON.stringify([...sent])) } catch { /* no storage */ }
    return true
  }
}
