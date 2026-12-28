import { useCallback, useEffect, useState } from 'react'
import Loader2 from 'lucide-react/dist/esm/icons/loader-2.js'
import Undo2 from 'lucide-react/dist/esm/icons/undo-2.js'
import Modal from '../shared/Modal'
import { STOCK_KIND_ROW, stockKindBox } from './StockKindNote.tsx'
import { getOldLosses, sortOldLoss, undoOldLoss, type OldLoss, type OldLossSorted } from '../../api/oldLossesTransport.ts'
import { fmtDate } from '../../utils/formatters'
import { STOCK_KINDS, type StockKind } from '../../utils/stockKindNote.ts'

type Translate = (key: string, fallbackEn: string, fallbackKm?: string) => string
type Row = OldLoss & { busy?: StockKind | 'undo'; sorted?: OldLossSorted; error?: string }

/**
 * Old removals nobody sorted, one row for each text a person once wrote: one tap on Count, Broken or Lost sorts every record with that text (owner, A263).
 * Only the group is written. A sorted row stays in its place until the window closes, so the next one does not slide under the finger.
 */
export default function OldLossesModal({ tr, usdSymbol, onClose }: { tr: Translate; usdSymbol: string; onClose: () => void }) {
  const [rows, setRows] = useState<Row[] | null>(null)
  const [failed, setFailed] = useState(false)
  const load = useCallback(() => {
    setFailed(false)
    setRows(null)
    getOldLosses().then(setRows).catch((error: unknown) => {
      console.error('[OldLossesModal] load failed:', error)
      setFailed(true)
    })
  }, [])
  useEffect(load, [load])

  const change = (text: string, next: Partial<Row>) => setRows((current) => current?.map((row) => (row.text === text ? { ...row, ...next } : row)) ?? null)
  // The request layer has put the server's reason into the person's language (api/branchRefusalLanguage.ts).
  const failure = (error: unknown): string => (error instanceof Error && error.message) || tr('failed', 'Failed')
  const sort = async (row: Row, kind: StockKind) => {
    change(row.text, { busy: kind, error: undefined })
    try { change(row.text, { sorted: await sortOldLoss(row.text, kind), busy: undefined }) } catch (error) { change(row.text, { busy: undefined, error: failure(error) }) }
  }
  const undo = async (row: Row, historyId: number) => {
    change(row.text, { busy: 'undo', error: undefined })
    try { await undoOldLoss(historyId); change(row.text, { sorted: undefined, busy: undefined }) } catch (error) { change(row.text, { busy: undefined, error: failure(error) }) }
  }
  const days = (row: OldLoss): string => [...new Set([row.first_at, row.last_at].filter(Boolean).map((day) => fmtDate(day as string)))].join(' – ')
  const facts = (row: OldLoss): string => [
    tr('old_losses_records', '{records} records').replace('{records}', String(row.rows)),
    tr('old_losses_units', '{units} units').replace('{units}', String(row.quantity)),
    `${usdSymbol}${row.usd.toFixed(2)}`,
    row.unvalued_rows ? tr('old_losses_no_cost', '{records} without cost').replace('{records}', String(row.unvalued_rows)) : '',
    days(row),
  ].filter(Boolean).join(' · ')

  return (
    <Modal title={tr('old_losses', 'Old losses')} onClose={onClose} size="lg" keyboard unsavedChanges="read-only">
      <div className="space-y-2" data-old-losses="">
        <ol className="list-decimal space-y-0.5 pl-4 text-xs text-gray-500 dark:text-gray-400">
          <li>{tr('stock_kind_hint', 'Count: no loss. Broken: damaged, expired. Lost: missing, mistake.')}</li>
          <li>{tr('old_losses_hint', 'One tap sorts every record with the same text; quantity, cost, date and text stay as they are.')}</li>
        </ol>
        {failed ? (
          <div role="alert" className="ui-error flex items-center justify-between gap-2">
            <span>{tr('old_losses_failed', 'The old losses did not load.')}</span>
            <button type="button" className="btn-secondary shrink-0" onClick={load}>{tr('try_again', 'Try again')}</button>
          </div>
        ) : rows === null ? <p role="status" className="py-6 text-center text-sm text-gray-500">{tr('loading', 'Loading...')}</p>
          : !rows.length ? <p role="status" className="py-6 text-center text-sm text-gray-500">{tr('old_losses_none', 'Every old loss is sorted.')}</p> : (
            <ul className="divide-y divide-gray-200 border-y border-gray-200 dark:divide-gray-700 dark:border-gray-700">
              {rows.map((row) => {
                const name = row.text || tr('old_losses_no_text', 'Nothing written'), undoId = row.sorted && !row.sorted.done_already ? row.sorted.action_history_id : null
                return (
                  <li key={row.text} className="grid gap-x-3 gap-y-1.5 py-2 sm:grid-cols-[minmax(0,1fr)_18rem] sm:items-center" data-old-loss={row.sorted?.removal_kind ?? ''}>
                    <div className="min-w-0">
                      <div className={`break-words text-sm font-semibold ${row.text ? 'text-gray-900 dark:text-gray-100' : 'text-gray-500 dark:text-gray-400'}`}>{name}</div>
                      <div className="break-words text-xs tabular-nums text-gray-500 dark:text-gray-400">{facts(row)}</div>
                      {row.sorted ? (
                        <div role="status" className="flex min-h-8 flex-wrap items-center gap-x-3 text-xs text-gray-700 dark:text-gray-200">
                          <span>{tr(row.sorted.done_already ? 'old_losses_already' : 'old_losses_sorted', row.sorted.done_already ? 'Already sorted: {kind}' : 'Sorted: {kind}').replace('{kind}', tr(`stock_kind_${row.sorted.removal_kind}`, row.sorted.removal_kind))}</span>
                          {undoId != null ? (
                            <button type="button" disabled={Boolean(row.busy)} onClick={() => { void undo(row, undoId) }} className="inline-flex min-h-8 items-center gap-1 font-medium text-blue-700 disabled:opacity-60 dark:text-blue-300">
                              {row.busy === 'undo' ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />}{tr('undo', 'Undo')}
                            </button>
                          ) : null}
                        </div>
                      ) : null}
                      {row.error ? <p role="alert" className="ui-error-field mt-1">{row.error}</p> : null}
                    </div>
                    <div role="group" aria-label={`${tr('stock_kind', 'Operation')}: ${name}`} className={STOCK_KIND_ROW}>
                      {STOCK_KINDS.map((kind) => {
                        const chosen = (row.sorted?.removal_kind ?? row.busy) === kind, disabled = Boolean(row.busy || row.sorted)
                        return (
                          <button key={kind} type="button" aria-pressed={chosen} disabled={disabled} onClick={() => { void sort(row, kind) }} className={stockKindBox(kind, { chosen, disabled: disabled && !chosen })}>
                            {row.busy === kind ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : null}<span className="min-w-0 break-words">{tr(`stock_kind_${kind}`, kind)}</span>
                          </button>
                        )
                      })}
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
      </div>
    </Modal>
  )
}
