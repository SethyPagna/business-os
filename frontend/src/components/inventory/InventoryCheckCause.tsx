import type { InventoryCheckLotRow } from '../../types/inventoryChecks.ts'
import { fmtDateOnly } from '../../utils/formatters.ts'
import type { StockKind } from '../../utils/stockKindNote.ts'
import StockKindNote from './StockKindNote.tsx'

type Translate = (key: string, fallbackEn: string, fallbackKm?: string) => string

/** What a counter says about a count that differs: the Operation (asked only of a count below stock), the Note, and where extra units came from (empty: not sure). */
export type CountCause = { note: string; kind?: StockKind | ''; found?: number | '' }

export type InventoryCheckCauseProps = {
  value: CountCause
  onChange: (change: Partial<CountCause>) => void
  /** The typed total is below stock: the units that are missing need an Operation. */
  lower: boolean
  /** The received dates the extra units may belong to; absent when the count names its dates itself or is not above stock. */
  dates?: readonly InventoryCheckLotRow[] | null
  /** How often Submit found this count unexplained. */
  refusals?: number
  locked?: boolean
  onEnter?: () => void
  tr: Translate
}

/** Operation and Note are the shared stock component; only the counter's "which received date" is the count's own. A counter names no cost and adds no date. */
export default function InventoryCheckCause({ value, onChange, lower, dates, refusals = 0, locked = false, onEnter, tr }: InventoryCheckCauseProps) {
  const asks = lower ? 'kind-note' as const : 'note' as const
  return <div data-check-cause={asks} className="min-w-0 max-w-md">
    <StockKindNote value={{ kind: value.kind ?? '', note: value.note }} asks={asks} tr={tr} refusals={refusals} disabled={locked} onEnter={onEnter}
      onChange={next => onChange(next.kind === (value.kind ?? '') ? { note: next.note } : { note: next.note, kind: next.kind })} />
    {dates?.length ? <label className="mt-2 block text-xs font-semibold text-gray-600 dark:text-gray-300">
      {tr('received_date', 'Received date')}
      <select data-check-found className="input mt-1 min-h-11 w-full min-w-0 text-sm" value={value.found ?? ''} disabled={locked} onChange={event => onChange({ found: event.target.value === '' ? '' : Number(event.target.value) })}>
        <option value="">{tr('inventory_check_date_not_sure', 'Not sure')}</option>
        {dates.map(row => <option key={row.batchId} value={row.batchId}>{[row.receivedAt ? fmtDateOnly(row.receivedAt) : '—', row.batchNumber || row.lotCode || ''].filter(Boolean).join(' · ')}</option>)}
      </select>
      <span className="mt-1 block font-normal text-gray-500 dark:text-gray-400">{tr('inventory_check_new_delivery_hint', 'New delivery? Do not count it: use Stock In.')}</span>
    </label> : null}
  </div>
}
