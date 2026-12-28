import { useCallback, useEffect, useState } from 'react'
import Modal from '../shared/Modal'
import { STOCK_KIND_ROW, stockKindBox } from './StockKindNote.tsx'
import { getOldLosses, sortOldLoss, type OldLoss, type OldLossSorted } from '../../api/oldLossesTransport.ts'
import { STOCK_KINDS, type StockKind } from '../../utils/stockKindNote.ts'

type Translate = (key: string, fallbackEn: string, fallbackKm?: string) => string
type Row = OldLoss & { busy?: StockKind; sorted?: OldLossSorted; error?: string }

/**
 * Old removals nobody sorted, one row for each text a person once wrote: one tap on Count, Broken or Lost sorts every record with that text (owner, A263).
 * Only the group is written, and History can undo it. A sorted row stays in its place until the window closes, so the next one does not slide under the finger.
 */
export default function OldLossesModal({ tr, onClose }: { tr: Translate; onClose: () => void }) {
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
  const sort = async (row: Row, kind: StockKind) => {
    change(row.text, { busy: kind, error: undefined })
    try {
      change(row.text, { sorted: await sortOldLoss(row.text, kind), busy: undefined })
    } catch (error) {
      // The request layer has put the server's reason into the person's language (api/branchRefusalLanguage.ts).
      change(row.text, { busy: undefined, error: (error instanceof Error && error.message) || tr('failed', 'Failed') })
    }
  }

  return (
    <Modal title={tr('old_losses', 'Old losses')} onClose={onClose} size="lg" keyboard unsavedChanges="read-only">
      <div className="space-y-2" data-old-losses="">
        <p className="text-xs text-gray-500 dark:text-gray-400">{tr('stock_kind_hint', 'Count: no loss. Broken: damaged, expired. Lost: missing, mistake.')}</p>
        {failed ? (
          <div role="alert" className="ui-error flex items-center justify-between gap-2">
            <span>{tr('old_losses_failed', 'The old losses did not load.')}</span>
            <button type="button" className="btn-secondary shrink-0" onClick={load}>{tr('try_again', 'Try again')}</button>
          </div>
        ) : rows === null ? <p role="status" className="py-6 text-center text-sm text-gray-500">{tr('loading', 'Loading...')}</p>
          : !rows.length ? <p role="status" className="py-6 text-center text-sm text-gray-500">{tr('old_losses_none', 'Every old loss is sorted.')}</p> : (
            <ul className="divide-y divide-gray-200 border-y border-gray-200 dark:divide-gray-700 dark:border-gray-700">
              {rows.map((row) => {
                const name = row.text || tr('old_losses_no_text', 'Nothing written')
                return (
                  <li key={row.text} className="grid gap-x-3 gap-y-1.5 py-2 sm:grid-cols-[minmax(0,1fr)_18rem] sm:items-center" data-old-loss={row.sorted?.removal_kind ?? ''}>
                    <div className="min-w-0">
                      <div className={`break-words text-sm font-semibold ${row.text ? 'text-gray-900 dark:text-gray-100' : 'text-gray-500 dark:text-gray-400'}`}>{name}</div>
                      <div className="text-xs tabular-nums text-gray-500 dark:text-gray-400">
                        {tr('old_losses_facts', '{records} records · {units} units').replace('{records}', String(row.rows)).replace('{units}', String(row.quantity))}
                      </div>
                      {row.sorted?.done_already ? <p role="status" className="text-xs text-gray-700 dark:text-gray-200">{tr('old_losses_already', 'Already sorted: {kind}').replace('{kind}', tr(`stock_kind_${row.sorted.removal_kind}`, row.sorted.removal_kind))}</p> : null}
                      {row.error ? <p role="alert" className="ui-error-field mt-1">{row.error}</p> : null}
                    </div>
                    <div role="group" aria-label={`${tr('stock_kind', 'Operation')}: ${name}`} className={STOCK_KIND_ROW}>
                      {STOCK_KINDS.map((kind) => {
                        const chosen = (row.sorted?.removal_kind ?? row.busy) === kind, disabled = Boolean(row.busy || row.sorted)
                        return (
                          <button key={kind} type="button" aria-pressed={chosen} disabled={disabled} onClick={() => { void sort(row, kind) }} className={stockKindBox(kind, { chosen, disabled: disabled && !(chosen && row.sorted) })}>
                            <span className="min-w-0 break-words">{tr(`stock_kind_${kind}`, kind)}</span>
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
