import { splitSentences } from '../../src/utils/sentences.ts'

/** A language string as the screen reads it: two or more sentences are drawn as numbered rows. */
export function shown(text: string): string {
  const parts = splitSentences(text)
  return parts.length < 2 ? text : parts.map((part, index) => `${index + 1}. ${part}`).join('')
}
