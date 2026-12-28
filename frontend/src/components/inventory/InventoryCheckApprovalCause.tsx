import { useEffect, useState } from 'react'
import Pencil from 'lucide-react/dist/esm/icons/pencil.js'
import { readInventoryCheckLots, type InventoryCheckApproval, type InventoryCheckSessionItem } from '../../api/inventoryChecksTransport.ts'
import type { InventoryCheckLotRow } from '../../types/inventoryChecks.ts'
import { fmtDateOnly } from '../../utils/formatters.ts'
import { LOSS_STOCK_KINDS } from '../../utils/stockKindNote.ts'
import { INVALID_INPUT_CLASS, RequiredMark } from '../shared/fieldMarks.tsx'
import StockKindNote from './StockKindNote.tsx'
import { lineGaps, lineMoves, lineSays, type ApprovalChoice } from './inventoryCheckApprovalChoices.ts'

type Translate = (key: string, fallbackEn: string, fallbackKm?: string) => string

export type InventoryCheckApprovalCauseProps = {
  item: InventoryCheckSessionItem
  /** The branch the count was made at: its received dates are the ones to choose from. */
  branchId: number
  approval: InventoryCheckApproval
  choice: ApprovalChoice | undefined
  onChange: (change: ApprovalChoice) => void
  /** How often approving was refused for this window: from the first time on, what is missing is red. */
  refusals: number
  busy: boolean
  tr: Translate
}

/** One open line of the approver's window: the Operation and Note it will be written with (the loss named), and the received date of units counted above stock. */
export default function InventoryCheckApprovalCause({ item, branchId, approval, choice, onChange, refusals, busy, tr }: InventoryCheckApprovalCauseProps) {
  const moves = lineMoves(item, approval), says = lineSays(item, choice), gaps = lineGaps(item, approval, choice)
  const [open, setOpen] = useState(false)
  const id = String(item.product_id)
  if (!moves.lowers && !moves.raisesTotal) return null
  const loss = !!says.kind && LOSS_STOCK_KINDS.includes(says.kind)
  const editing = moves.lowers > 0 && (open || gaps.kind || gaps.note || choice?.kind !== undefined || choice?.note !== undefined)
  return <div data-approval-cause={id} className="flex basis-full min-w-0 flex-col gap-1">
    {moves.lowers > 0 ? <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      {says.kind ? <span data-approval-kind={says.kind} className={`rounded px-1.5 font-semibold tabular-nums ${loss ? 'bg-red-50 text-red-800 dark:bg-red-950/40 dark:text-red-200' : 'bg-sky-50 text-sky-800 dark:bg-sky-950/40 dark:text-sky-200'}`}>{tr(`stock_kind_${says.kind}`, says.kind)} {moves.lowers}</span> : null}
      {!editing && says.note ? <span data-approval-note className="min-w-0 break-words text-gray-600 dark:text-gray-300">{says.note}</span> : null}
      {!editing ? <button type="button" data-approval-cause-change className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border border-gray-200 bg-transparent text-gray-700 lg:h-10 lg:w-10 dark:border-zinc-700 dark:text-gray-200" aria-label={`${tr('stock_kind', 'Operation')} · ${tr('stock_note', 'Note')}`} title={`${tr('stock_kind', 'Operation')} · ${tr('stock_note', 'Note')}`} disabled={busy} onClick={() => setOpen(true)}><Pencil className="h-4 w-4" aria-hidden="true" /></button> : null}
    </p> : null}
    {editing ? <div className="max-w-md">
      <StockKindNote value={{ kind: says.kind, note: says.note }} asks="kind-note" tr={tr} refusals={gaps.kind || gaps.note ? refusals : 0} disabled={busy}
        onChange={next => onChange({ ...(next.kind === says.kind ? {} : { kind: next.kind }), ...(next.note === says.note ? {} : { note: next.note }) })} />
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
    <select data-approval-date={productId} className={`input mt-1 min-h-11 w-full min-w-0 text-sm ${missing ? INVALID_INPUT_CLASS : ''}`} value={value} disabled={busy || !rows} aria-required="true" aria-invalid={missing || undefined}
      onChange={event => onChange(event.target.value === '' ? '' : Number(event.target.value))}>
      <option value="">{rows ? '—' : tr('inventory_check_popover_loading', 'Loading received dates…')}</option>
      {(rows ?? []).map(row => <option key={row.batchId} value={row.batchId}>{[row.receivedAt ? fmtDateOnly(row.receivedAt) : '—', row.batchNumber || row.lotCode || ''].filter(Boolean).join(' · ')}</option>)}
    </select>
    {missing ? <span role="alert" className="mt-1 block font-normal text-red-700 dark:text-red-300">{tr('stock_date_required', 'Choose the received date.')}</span> : null}
  </label>
}
