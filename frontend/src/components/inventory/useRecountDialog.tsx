import { useCallback, useEffect, useRef, useState } from 'react'
import ConfirmDialog, { type ConfirmReviewItem } from '../shared/ConfirmDialog'
import { stockChangedText } from './inventoryCheckTaskText.ts'

type Translate = (key: string, fallbackEn?: string) => string
/** What the question shows: the task and what it holds. `moved` answers how many of its products had stock moves since they were counted (0 when unknown); it may answer after the dialog opened. */
export type RecountQuestion = { name: string; items: ConfirmReviewItem[]; moved: Promise<number> }
type OpenQuestion = RecountQuestion & { resolve: (reason: string | null) => void }

const REASON_MAX = 200

function RecountDialog({ question, tr, onAnswer }: { question: RecountQuestion; tr: Translate; onAnswer: (reason: string | null) => void }) {
  const [reason, setReason] = useState('')
  const [moved, setMoved] = useState(0)
  const [written, setWritten] = useState('')
  const [asked, setAsked] = useState(false)
  const field = useRef<HTMLInputElement>(null)
  const touched = useRef(false)
  const missing = asked && !reason.trim()
  // The reason is written in only when stock is known to have moved, and never over what the person typed.
  useEffect(() => {
    let open = true
    void question.moved.then(count => {
      if (!open || !count) return
      setMoved(count)
      if (touched.current) return
      const text = tr('inventory_check_task_recount_default', 'Stock changed since the count')
      setReason(text); setWritten(text)
    })
    return () => { open = false }
  }, [question])
  const confirm = () => {
    if (reason.trim()) onAnswer(reason.trim())
    else { setAsked(true); field.current?.focus() }
  }
  return <ConfirmDialog t={tr} title={tr('inventory_check_task_recount_review_title', 'Hand back for a recount?')} message={question.name} items={question.items}
    note={tr('inventory_check_task_recount_review_message', 'The sent numbers are not used. Stock does not change.')} confirmLabel={tr('inventory_check_task_release', 'Hand back')}
    typed={reason !== written} onConfirm={confirm} onClose={() => onAnswer(null)}>
    {moved > 0 ? <p data-task-stock-changed className="text-xs font-semibold leading-relaxed text-amber-800 dark:text-amber-200">{stockChangedText(tr, moved)}</p> : null}
    <label className="flex min-w-0 flex-col gap-1 text-xs">
      <span className="font-medium">{tr('reason', 'Reason')}</span>
      <input ref={field} type="text" data-recount-reason className="input min-h-11 w-full min-w-0 lg:min-h-10" value={reason} maxLength={REASON_MAX} aria-invalid={missing || undefined}
        onChange={event => { touched.current = true; setReason(event.target.value) }} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); confirm() } }} />
    </label>
  </ConfirmDialog>
}

/** Asks why a sent count is handed back: `askRecount(question)` answers the reason, or null when the person goes back. */
export function useRecountDialog(tr: Translate) {
  const [question, setQuestion] = useState<OpenQuestion | null>(null)
  const open = useRef<OpenQuestion | null>(null)
  const settle = useCallback((reason: string | null) => { const asked = open.current; open.current = null; setQuestion(null); asked?.resolve(reason) }, [])
  // No caller waits for an answer that can no longer come.
  useEffect(() => () => { open.current?.resolve(null); open.current = null }, [])
  const askRecount = useCallback((asked: RecountQuestion) => new Promise<string | null>(resolve => {
    open.current?.resolve(null)
    open.current = { ...asked, resolve }
    setQuestion(open.current)
  }), [])
  return { askRecount, recountDialog: question ? <RecountDialog question={question} tr={tr} onAnswer={settle} /> : null }
}
