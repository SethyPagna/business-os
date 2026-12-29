import { useCallback, useEffect, useRef, useState } from 'react'
import ConfirmDialog, { type ConfirmReviewItem } from '../shared/ConfirmDialog'

type Translate = (key: string, fallbackEn?: string) => string
/** What the question shows: the task, what it holds, and the reason written in beforehand ('' when nothing is known). */
export type RecountQuestion = { name: string; items: ConfirmReviewItem[]; reason: string }
type OpenQuestion = RecountQuestion & { resolve: (reason: string | null) => void }

const REASON_MAX = 200

function RecountDialog({ question, tr, onAnswer }: { question: RecountQuestion; tr: Translate; onAnswer: (reason: string | null) => void }) {
  const [reason, setReason] = useState(question.reason)
  const [asked, setAsked] = useState(false)
  const field = useRef<HTMLInputElement>(null)
  const missing = asked && !reason.trim()
  const confirm = () => {
    if (reason.trim()) onAnswer(reason.trim())
    else { setAsked(true); field.current?.focus() }
  }
  return <ConfirmDialog t={tr} title={tr('inventory_check_task_recount_review_title', 'Hand back for a recount?')} message={question.name} items={question.items}
    note={tr('inventory_check_task_recount_review_message', 'The sent numbers are not used. Stock does not change.')} confirmLabel={tr('inventory_check_task_release', 'Hand back')}
    typed={reason !== question.reason} onConfirm={confirm} onClose={() => onAnswer(null)}>
    <label className="flex min-w-0 flex-col gap-1 text-xs">
      <span className="font-medium">{tr('reason', 'Reason')}</span>
      <input ref={field} type="text" data-recount-reason className="input min-h-11 w-full min-w-0 lg:min-h-10" value={reason} maxLength={REASON_MAX} aria-invalid={missing || undefined}
        onChange={event => setReason(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); confirm() } }} />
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
