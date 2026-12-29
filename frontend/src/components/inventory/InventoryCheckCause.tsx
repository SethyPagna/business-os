import StockKindNote from './StockKindNote.tsx'

type Translate = (key: string, fallbackEn: string, fallbackKm?: string) => string

/** What a counter says about a count that differs: a Note, and below stock one of the saved reasons. */
export type CountCause = { note: string; reason?: string }

export type InventoryCheckCauseProps = {
  value: CountCause
  onChange: (change: CountCause) => void
  /** The typed total against stock; 0 when only the dates differ. */
  difference: number
  /** How often this count was found unexplained. */
  refusals?: number
  locked?: boolean
  onEnter?: () => void
  tr: Translate
}

/** Reason and Note are the shared stock component. A counter names no cost and no received date: the approver does. */
export default function InventoryCheckCause({ value, onChange, difference, refusals = 0, locked = false, onEnter, tr }: InventoryCheckCauseProps) {
  const asks = difference < 0 ? 'reason-note' as const : 'note' as const
  // The Note alone keeps the half it has beside a Reason.
  return <div data-check-cause={asks} className={`min-w-0 max-w-md ${asks === 'note' ? 'sm:max-w-[min(50%_-_0.375rem,17.625rem)]' : 'sm:max-w-xl'}`}>
    <StockKindNote value={{ reason: value.reason ?? '', note: value.note }} asks={asks} tr={tr} refusals={refusals} disabled={locked} onEnter={onEnter} onChange={onChange} />
    {difference > 0 ? <p data-check-new-delivery className="mt-1 text-xs text-gray-500 dark:text-gray-400">{tr('inventory_check_new_delivery_hint', 'New delivery? Do not count it: use Stock In.')}</p> : null}
  </div>
}
