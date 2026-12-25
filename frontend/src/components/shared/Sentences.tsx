import type { ReactNode } from 'react'
import { splitSentences } from '../../utils/sentences.ts'

/**
 * A text shown to the person: one sentence is drawn as it is, several as numbered rows (owner, 25 Dec 2026). Spans only, so it can sit inside a paragraph, a list cell or a notice.
 * Anything that is not a plain string (an element, a number) is drawn as it is.
 */
export default function Sentences({ text }: { text: ReactNode }) {
  const parts = typeof text === 'string' ? splitSentences(text) : []
  if (parts.length < 2) return <>{text}</>
  return <span role="list" className="block min-w-0 text-left">
    {parts.map((part, index) => <span key={index} role="listitem" className="flex min-w-0 items-start gap-1">
      {/* The number is for the eye: a screen reader gets the order from the list and would otherwise read it twice. */}
      <span aria-hidden="true" className="shrink-0 tabular-nums">{index + 1}.</span><span className="min-w-0 break-words">{part}</span>
    </span>)}
  </span>
}
