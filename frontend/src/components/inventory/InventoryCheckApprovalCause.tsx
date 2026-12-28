import { useEffect, useState } from 'react'
import Pencil from 'lucide-react/dist/esm/icons/pencil.js'
import { readInventoryCheckLots, type InventoryCheckApproval, type InventoryCheckSessionItem } from '../../api/inventoryChecksTransport.ts'
import type { InventoryCheckLotRow } from '../../types/inventoryChecks.ts'
import { fmtDateOnly } from '../../utils/formatters.ts'
import { stockReasonWords } from '../../utils/stockKindNote.ts'
import { INVALID_INPUT_CLASS, RequiredMark } from '../shared/fieldMarks.tsx'
import StockKindNote from './StockKindNote.tsx'
import { lineGaps, lineMoves, lineSays, type ApprovalChoice } from './inventoryCheckApprovalChoices.ts'
import { countReasonWords } from './inventoryCheckStatus.ts'

type Translate = (key: string, fallbackEn: string, fallbackKm?: string) => string

export type InventoryCheckApprovalCauseProps = {
  item: InventoryCheckSessionItem
  /** The branch the count was made at: its received dates are the ones to choose from. */
  branchId: number
  approval: InventoryCheckApproval
  choice: ApprovalChoice | undefined
  onChange: (change: ApprovalChoice) => void
  /** Given on the line whose words the lowered lines without a reason can take over. */
  onUseForOthers?: () => void
  /** How often approving was refused for this line: from the first time on, what is missing is red. */
  refusals: number
  busy: boolean
  tr: Translate
}

/** One open line of the approver's window: what the counter said, which the approver may change where stock goes down, and the received date of units counted above stock. */
export default function InventoryCheckApprovalCause({ item, branchId, approval, choice, onChange, onUseForOthers, refusals, busy, tr }: InventoryCheckApprovalCauseProps) {
  const moves = lineMoves(item, approval), says = lineSays(item, choice), gaps = lineGaps(item, approval, choice)
  const [open, setOpen] = useState(false)
  const id = String(item.product_id)
  const editing = moves.lowers > 0 && (open || gaps.reason || gaps.note || refusals > 0 || choice?.reason !== undefined || choice?.note !== undefined)
  const said = countReasonWords(moves.lowers > 0 ? [says.reason, says.note].filter(Boolean).join(': ') : item.reason, tr)
  const change = `${tr('reason', 'Reason')} · ${tr('stock_note', 'Note')}`
  if (!moves.lowers && !moves.raisesTotal && !said) return null
  return <div data-approval-cause={id} className="flex basis-full min-w-0 flex-col gap-1">
    {!editing && said ? <p className="flex min-w-0 items-center gap-x-2">
      <span data-approval-said className="min-w-0 break-words text-gray-600 dark:text-gray-300">{said}</span>
      {moves.lowers > 0 ? <button type="button" data-approval-cause-change className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border border-gray-200 bg-transparent text-gray-700 lg:h-10 lg:w-10 dark:border-zinc-700 dark:text-gray-200" aria-label={change} title={change} disabled={busy} onClick={() => setOpen(true)}><Pencil className="h-4 w-4" aria-hidden="true" /></button> : null}
    </p> : null}
    {editing ? <div className="max-w-md">
      <StockKindNote value={{ reason: says.reason, note: says.note }} asks="reason-note" tr={tr} refusals={refusals} disabled={busy}
        onChange={next => onChange({ ...(next.reason === says.reason ? {} : { reason: next.reason }), ...(next.note === says.note ? {} : { note: next.note }) })} />
      {onUseForOthers ? <button type="button" data-approval-use-for-others className="mt-1 min-h-11 text-left font-medium text-blue-700 disabled:opacity-60 lg:min-h-8 dark:text-blue-300" disabled={busy} onClick={onUseForOthers}>
        {tr('stock_reason_use_for_others', 'Use for all without a reason', 'ប្រើសម្រាប់ទាំងអស់ដែលគ្មានមូលហេតុ')}
      </button> : null}
    </div> : null}
    {moves.raisesTotal ? <ReceivedDate productId={Number(item.product_id)} branchId={branchId} value={says.found} missing={refusals > 0 && gaps.date} busy={busy} onChange={found => onChange({ found })} tr={tr} /> : null}
  </div>
}

/** The received date of units counted above stock: one of the product's dates at the branch, read when the line is first shown. */
function ReceivedDate({ productId, branchId, value, missing, busy, onChange, tr }: { productId: number; branchId: number; value: number | ''; missing: boolean; busy: boolean; onChange: (found: number | '') => void; tr: Translate }) {
  const [rows, setRows] = useState<readonly InventoryCheckLotRow[] | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    readInventoryCheckLots({ productId, branchId }, controller.signal).then(answer => setRows(answer.lots), () => { if (!controller.signal.aborted) setRows([]) })
    return () => controller.abort()
  }, [productId, branchId])
  if (rows && !rows.length) return <p data-approval-date-none className="text-amber-700 dark:text-amber-300">{tr('inventory_check_date_none_hint', 'No received date to choose. Reject this line and use Stock In.')}</p>
  return <label className="block max-w-md font-semibold text-gray-600 dark:text-gray-300">
    {tr('received_date', 'Received date')}<RequiredMark />
    <select data-approval-date={productId} data-stock-gap={missing || undefined} className={`input mt-1 min-h-11 w-full min-w-0 text-sm ${missing ? INVALID_INPUT_CLASS : ''}`} value={value} disabled={busy || !rows} aria-required="true" aria-invalid={missing || undefined}
      onChange={event => onChange(event.target.value === '' ? '' : Number(event.target.value))}>
      <option value="">{rows ? '—' : tr('inventory_check_popover_loading', 'Loading received dates…')}</option>
      {(rows ?? []).map(row => <option key={row.batchId} value={row.batchId}>{[row.receivedAt ? fmtDateOnly(row.receivedAt) : '—', row.batchNumber || row.lotCode || ''].filter(Boolean).join(' · ')}</option>)}
    </select>
    {missing ? <span role="alert" className="mt-1 block font-normal text-red-700 dark:text-red-300">{tr('stock_date_required', 'Choose the received date.')}</span> : null}
  </label>
}
