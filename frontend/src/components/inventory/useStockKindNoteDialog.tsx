import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import ConfirmDialog, { type ConfirmReviewItem } from '../shared/ConfirmDialog'
import StockKindNote from './StockKindNote.tsx'
import { EMPTY_STOCK_KIND_NOTE, stockKindNoteRefusal, type StockKindNoteValue } from '../../utils/stockKindNote.ts'

type Translate = (key: string, fallbackEn?: string, fallbackKm?: string) => string
type Question = {
  title: ReactNode
  items: ConfirmReviewItem[]
  confirmLabel: ReactNode
  /** What was given to the same request before, when its answer never came: the same words send the same request again. */
  initial?: StockKindNoteValue
  /** The server refused what was given before: the gap is red at once. */
  refusals?: number
}
type OpenQuestion = Question & { resolve: (answer: StockKindNoteValue | null) => void }

function StockKindNoteDialog({ question, tr, onAnswer }: { question: Question; tr: Translate; onAnswer: (answer: StockKindNoteValue | null) => void }) {
  const [value, setValue] = useState(question.initial ?? EMPTY_STOCK_KIND_NOTE)
  const [refusals, setRefusals] = useState(question.refusals ?? 0)
  const confirm = () => {
    if (stockKindNoteRefusal(value, 'reason-note')) setRefusals((count) => count + 1)
    else onAnswer(value)
  }
  return (
    <ConfirmDialog
      t={tr}
      title={question.title}
      items={question.items}
      confirmLabel={question.confirmLabel}
      danger
      typed={value.note.trim() !== (question.initial?.note ?? '').trim()}
      onConfirm={confirm}
      onClose={() => onAnswer(null)}
    >
      <StockKindNote value={value} onChange={setValue} asks="reason-note" tr={tr} refusals={refusals} onEnter={confirm} />
    </ConfirmDialog>
  )
}

/**
 * The short confirm of an action that takes stock away: what leaves, Reason and Note.
 *   const { askStockKindNote, stockKindNoteDialog } = useStockKindNoteDialog(tr)
 * askStockKindNote answers the two values, or null when the person goes back.
 */
export function useStockKindNoteDialog(tr: Translate) {
  const [question, setQuestion] = useState<OpenQuestion | null>(null)
  const open = useRef<OpenQuestion | null>(null)
  const settle = useCallback((answer: StockKindNoteValue | null) => {
    const asked = open.current
    open.current = null
    setQuestion(null)
    asked?.resolve(answer)
  }, [])
  // No caller waits for an answer that can no longer come.
  useEffect(() => () => { open.current?.resolve(null); open.current = null }, [])
  const askStockKindNote = useCallback((next: Question) => new Promise<StockKindNoteValue | null>((resolve) => {
    open.current?.resolve(null)
    open.current = { ...next, resolve }
    setQuestion(open.current)
  }), [])
  return { askStockKindNote, stockKindNoteDialog: question ? <StockKindNoteDialog question={question} tr={tr} onAnswer={settle} /> : null }
}
