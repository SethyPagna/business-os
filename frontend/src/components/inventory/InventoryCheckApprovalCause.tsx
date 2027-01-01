import { useEffect, useState } from 'react'
import Pencil from 'lucide-react/dist/esm/icons/pencil.js'
import { getProductBatches, type ProductBatch } from '../../api/batchesTransport.ts'
import { readInventoryCheckLots, type InventoryCheckApproval, type InventoryCheckSessionItem } from '../../api/inventoryChecksTransport.ts'
import { batchDisplayLabel } from '../../utils/batchLabel.ts'
import { sortLotsForDisplay } from '../../utils/lotDisplayOrder.ts'
import AppSelect from '../shared/AppSelect'
import { INVALID_INPUT_CLASS, RequiredMark } from '../shared/fieldMarks.tsx'
import StockKindNote from './StockKindNote.tsx'
import { lineAsks, lineGaps, lineMoves, lineSays, type ApprovalChoice } from './inventoryCheckApprovalChoices.ts'
import { countReasonWords } from './inventoryCheckStatus.ts'

type Translate = (key: string, fallbackEn: string, fallbackKm?: string) => string

export type InventoryCheckApprovalCauseProps = {
  item: InventoryCheckSessionItem
  /** The branch the count was made at: its received dates are the ones to choose from. */
  branchId: number
  approval: InventoryCheckApproval
  choice: ApprovalChoice | undefined
  onChange: (change: ApprovalChoice) => void
  /** Given on the line whose words the lines without any can take over. */
  onUseForOthers?: () => void
  /** How often approving was refused for this line: from the first time on, what is missing is red. */
  refusals: number
  busy: boolean
  tr: Translate
}

/** One open line of the approver's window: what the counter said, which the approver may change where stock goes down, a note where nobody said anything, and the received date of units counted above stock. */
export default function InventoryCheckApprovalCause({ item, branchId, approval, choice, onChange, onUseForOthers, refusals, busy, tr }: InventoryCheckApprovalCauseProps) {
  const moves = lineMoves(item, approval), says = lineSays(item, choice), gaps = lineGaps(item, approval, choice)
  const [open, setOpen] = useState(false)
  const id = String(item.product_id)
  const asks = lineAsks(item, approval)
  // Only a lowered line lets the approver change what the counter said; any other asks a note where there is none.
  const editing = asks === 'reason-note' ? open || gaps.reason || gaps.note || refusals > 0 || choice?.reason !== undefined || choice?.note !== undefined
    : asks === 'note' && (gaps.note || choice?.note !== undefined)
  const said = countReasonWords(moves.lowers > 0 ? [says.reason, says.note].filter(Boolean).join(': ') : item.reason, tr)
  const change = `${tr('reason', 'Reason')} · ${tr('stock_note', 'Note')}`
  if (!asks && !moves.raisesTotal && !said) return null
  return <div data-approval-cause={id} className="flex basis-full min-w-0 flex-col gap-1">
    {!editing && said ? <p className="flex min-w-0 items-center gap-x-2">
      <span data-approval-said className="min-w-0 break-words text-gray-600 dark:text-gray-300">{said}</span>
      {moves.lowers > 0 ? <button type="button" data-approval-cause-change className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border border-gray-200 bg-transparent text-gray-700 lg:h-10 lg:w-10 dark:border-zinc-700 dark:text-gray-200" aria-label={change} title={change} disabled={busy} onClick={() => setOpen(true)}><Pencil className="h-4 w-4" aria-hidden="true" /></button> : null}
    </p> : null}
    {editing ? <div className="max-w-md sm:max-w-xl">
      <StockKindNote value={{ reason: says.reason, note: says.note }} asks={asks!} tr={tr} refusals={refusals} disabled={busy}
        onChange={next => onChange({ ...(next.reason === says.reason ? {} : { reason: next.reason }), ...(next.note === says.note ? {} : { note: next.note }) })} />
      {onUseForOthers ? <button type="button" data-approval-use-for-others className="mt-1 min-h-11 text-left font-medium text-blue-700 disabled:opacity-60 lg:min-h-8 dark:text-blue-300" disabled={busy} onClick={onUseForOthers}>
        {tr('stock_reason_use_for_others', 'Use for all without a reason', 'ប្រើសម្រាប់ទាំងអស់ដែលគ្មានមូលហេតុ')}
      </button> : null}
    </div> : null}
    {moves.raisesTotal ? <ReceivedDate productId={Number(item.product_id)} branchId={branchId} value={says.found} missing={refusals > 0 && gaps.date} busy={busy} onChange={found => onChange({ found })} tr={tr} /> : null}
  </div>
}

type DateChoice = Pick<ProductBatch, 'id' | 'received_at' | 'lot_code' | 'batch_number' | 'quantity'>
/** The product's received dates, also those without stock, as the stock window's Set lists them. An approver who may not view Inventory is refused that read: the count's own list holds the dates with stock. */
async function readDateChoices(productId: number, branchId: number): Promise<DateChoice[]> {
  try { return sortLotsForDisplay((await getProductBatches(productId, branchId)).batches) } catch (cause) {
    if ((cause as { status?: unknown })?.status !== 403) throw cause
    const { lots } = await readInventoryCheckLots({ productId, branchId })
    return sortLotsForDisplay(lots.map(lot => ({ id: lot.batchId, received_at: lot.receivedAt, lot_code: lot.lotCode ?? null, batch_number: lot.batchNumber ?? null, quantity: lot.quantity })))
  }
}

/** The received date of units counted above stock, read when the line is first shown. */
function ReceivedDate({ productId, branchId, value, missing, busy, onChange, tr }: { productId: number; branchId: number; value: number | ''; missing: boolean; busy: boolean; onChange: (found: number | '') => void; tr: Translate }) {
  const [rows, setRows] = useState<readonly DateChoice[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [reads, setReads] = useState(0)
  useEffect(() => {
    let left = false
    readDateChoices(productId, branchId).then(dates => { if (!left) setRows(dates) }, () => { if (!left) setFailed(true) })
    return () => { left = true }
  }, [productId, branchId, reads])
  if (rows && !rows.length) return <p data-approval-date-none className="text-amber-700 dark:text-amber-300">{tr('inventory_check_date_none_hint', 'No received date to choose. Reject this line and use Stock In.')}</p>
  const name = tr('received_date', 'Received date')
  const placeholder = rows || failed ? tr('choose_received_date', 'Choose a received date') : tr('inventory_check_popover_loading', 'Loading received dates…')
  return <div data-approval-date={productId} data-stock-gap={missing || undefined} className="max-w-md sm:max-w-[min(50%_-_0.375rem,17.625rem)]">
    <span className="font-semibold text-gray-600 dark:text-gray-300">{name}<RequiredMark /></span>
    <AppSelect ariaLabel={name} className="mt-1 w-full" buttonClassName={`min-h-11 w-full !rounded-lg ${missing ? INVALID_INPUT_CLASS : value ? '' : '!font-normal !text-gray-500 dark:!text-gray-400'}`} value={value} disabled={busy || !rows}
      options={[{ value: '', label: placeholder, disabled: true }, ...(rows ?? []).map(row => ({ value: row.id, label: `${batchDisplayLabel(row, name)} · ${row.quantity}` }))]}
      onChange={next => onChange(next === '' ? '' : Number(next))} />
    {failed ? <div role="alert" className="ui-error-field mt-1 flex items-center justify-between gap-2">
      <span>{tr('stock_dates_load_failed', 'Received dates not loaded', 'មិនបានផ្ទុកថ្ងៃចូល')}</span>
      <button type="button" className="min-h-8 shrink-0 font-semibold underline" onClick={() => { setFailed(false); setReads(count => count + 1) }}>{tr('try_again', 'Try again')}</button>
    </div> : missing ? <p role="alert" className="mt-1 text-red-700 dark:text-red-300">{tr('stock_date_required', 'Choose the received date.')}</p> : null}
  </div>
}
