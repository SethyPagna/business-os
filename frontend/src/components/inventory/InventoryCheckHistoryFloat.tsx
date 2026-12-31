import Sentences from '../shared/Sentences.tsx'
import { Fragment, type ReactNode } from 'react'
import RefreshCw from 'lucide-react/dist/esm/icons/refresh-cw.js'
import Modal from '../shared/Modal.tsx'
import PaginationControls, { TopPager } from '../shared/PaginationControls.tsx'
import type { InventoryCheckHistoryEvent } from '../../api/inventoryChecksTransport.ts'
import { fmtDateTime24 } from '../../utils/formatters.ts'
import { countReasonWords } from './inventoryCheckStatus.ts'
import { toolbarIconButtonClassName } from '../shared/toolbarButtonStyles.ts'

type Translator = (key: string) => string | undefined
export type InventoryCheckHistoryResult = { items: InventoryCheckHistoryEvent[]; total: number; page: number; pageSize: number }

const label = (t: Translator, key: string, fallback: string) => { const value = t(key); return value && value !== key ? value : fallback }
// Literal keys (not built from the action code) so the key scanner sees every one of them.
const ACTIONS = {
  create: { key: 'inventory_check_history_action_create', fallback: 'Session created' },
  observe: { key: 'inventory_check_history_action_observe', fallback: 'Checked' },
  close: { key: 'inventory_check_history_action_close', fallback: 'Session closed' },
  resume: { key: 'inventory_check_history_action_resume', fallback: 'Session resumed' },
  other: { key: 'inventory_check_history_action_other', fallback: 'Updated' },
} as const
const STATE_FALLBACKS = { unstarted: 'Not started', done: 'Done', issue: 'Differs' } as const

/** Every server action code and item state reads as a translated phrase; an unknown code degrades to a generic word, never to the raw key. */
export const historyActionLabel = (t: Translator, action: string) => {
  const { key, fallback } = ACTIONS[Object.hasOwn(ACTIONS, action) ? action as keyof typeof ACTIONS : 'other']
  return label(t, key, fallback)
}
export const historyStateLabel = (t: Translator, state: unknown): string | null => {
  if (typeof state !== 'string' || !Object.hasOwn(STATE_FALLBACKS, state)) return null
  return label(t, `inventory_check_${state}`, STATE_FALLBACKS[state as keyof typeof STATE_FALLBACKS])
}

function HistoryRow({ event, t }: { event: InventoryCheckHistoryEvent; t: Translator }) {
  const before = historyStateLabel(t, event.before?.state), after = historyStateLabel(t, event.after?.state)
  // A line a hand back returned to "not counted": the figure and reason it held are what the reader wants, so they stand in place of the state change.
  const handedBack = event.product_id !== null && event.after?.cause === 'recount'
  const told = handedBack ? event.before?.reason : event.after?.reason
  const reason = typeof told === 'string' ? countReasonWords(told, (key, fallback) => label(t, key, fallback)) : ''
  const figure = handedBack && typeof event.before?.counted_quantity === 'number' ? label(t, 'inventory_check_task_counted_line', 'counted {count}').replace('{count}', String(event.before.counted_quantity)) : ''
  // dd/mm/yyyy HH:mm · @user · product · Not started → Issue · reason. A session-level event (create/close/resume) names the action instead of a state change.
  const change = handedBack ? <span><strong>{label(t, 'inventory_check_event_handed_back', 'Handed back')}</strong>{figure ? ` · ${figure}` : ''}</span>
    : event.product_id === null || !after
      ? historyActionLabel(t, event.action)
      : <span>{before ? <>{before}{' '}<span aria-hidden="true">→</span>{' '}</> : null}<strong>{after}</strong></span>
  const parts: ReactNode[] = [fmtDateTime24(event.created_at)]
  if (event.actor_name) parts.push(`@${event.actor_name}`)
  if (event.product_name) parts.push(<strong key="product">{event.product_name}</strong>)
  parts.push(change)
  if (reason) parts.push(<span key="reason" className="text-amber-800 dark:text-amber-200">{reason}</span>)
  return <li data-inventory-check-history={event.id} className="min-w-0 break-words py-2 text-xs">
    {parts.map((part, index) => <Fragment key={index}>{index > 0 ? ' · ' : null}{part}</Fragment>)}
  </li>
}

/** A float that opens with its rows' shape on screen: skeleton lines until the first page arrives, the load error with Retry beside it. */
export default function InventoryCheckHistoryFloat({ page, history, error, onPage, onRetry, onClose, t }: {
  page: number
  history: InventoryCheckHistoryResult | null
  error: string
  onPage: (page: number) => void
  onRetry: () => void
  onClose: () => void
  t: Translator
}) {
  // Page controls above the events and below them, from the same page state (one request per step, the true total).
  const pager = history?.page === page ? <PaginationControls page={page} pageSize={20} totalItems={history.total} onPageChange={onPage} t={t} compact /> : null
  return <Modal title={label(t, 'history', 'History')} onClose={onClose} keyboard size="sm" unsavedChanges="read-only">
    {pager ? <div data-inventory-check-history-pager="top"><TopPager>{pager}</TopPager></div> : null}
    {error ? <div role="alert" className="ui-error flex items-center justify-between gap-2">
      <span className="min-w-0 break-words"><Sentences text={error} /></span>
      <button type="button" className={toolbarIconButtonClassName} aria-label={label(t, 'retry', 'Retry')} title={label(t, 'retry', 'Retry')} onClick={onRetry}><RefreshCw className="h-4 w-4" aria-hidden="true" /></button>
    </div> : !history
      ? <ul className="divide-y" aria-busy="true" data-inventory-check-history-skeleton>
        <li className="sr-only" role="status">{label(t, 'loading', 'Loading...')}</li>
        {[0, 1, 2, 3].map(row => <li key={row} className="py-3" aria-hidden="true"><div className="h-3 w-3/4 animate-pulse rounded bg-gray-200 dark:bg-zinc-700" /></li>)}
      </ul>
      : history.items.length
        ? <ul className="divide-y">{history.items.map(event => <HistoryRow key={event.id} event={event} t={t} />)}</ul>
        : <p className="py-3 text-xs text-gray-500">{label(t, 'inventory_check_history_empty', 'No history yet.')}</p>}
    {pager ? <div data-inventory-check-history-pager="bottom">{pager}</div> : null}
  </Modal>
}
