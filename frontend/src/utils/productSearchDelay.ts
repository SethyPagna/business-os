/** How long a product search waits when every word typed so far has only one or two letters. */
export const SHORT_TEXT_DELAY_MS = 800

/**
 * The pause before typed text is searched. One or two letters are most often the start of a longer word, and they fit
 * thousands of products: the dearest search there is. They wait longer; a digit or a third letter waits as usual.
 */
export function productSearchDelay(text: string, usualMs: number): number {
  const words = String(text || '').trim().split(/\s+/)
  const unfinished = words[0] !== '' && words.every((word) => [...word].length < 3 && !/\p{Nd}/u.test(word))
  return unfinished ? Math.max(usualMs, SHORT_TEXT_DELAY_MS) : usualMs
}
