import ColumnChooser, { type ChooserColumn } from '../shared/ColumnChooser.tsx'
import { SALES_DAYS, type SalesDays } from './config/inventoryCheckSalesColumns.ts'

type Props = {
  columns: ChooserColumn[]
  isVisible: (key: string) => boolean
  toggle: (key: string) => void
  reset: () => void
  /** A sales column is on: only then the period and a failure are shown. */
  showing: boolean
  days: SalesDays
  onDays: (days: SalesDays) => void
  failed: boolean
  onRetry: () => void
  t: (key: string, fallback: string) => string
}

/** The Columns control, and beside it (only while a sales column is on) the period of the figures and one small Retry. */
export default function InventoryCheckSalesControls({ columns, isVisible, toggle, reset, showing, days, onDays, failed, onRetry, t }: Props) {
  return <div className="flex min-w-0 items-center gap-1" data-inventory-check-sales-controls>
    <ColumnChooser columns={columns} isVisible={isVisible} toggle={toggle} reset={reset} label={t('columns', 'Columns')} resetLabel={t('reset', 'Reset')} />
    {showing ? <select data-inventory-check-sales-days aria-label={t('period', 'Period')} value={days} onChange={event => onDays(Number(event.target.value) as SalesDays)}
      className="h-8 min-w-0 rounded-md border border-gray-300 bg-white px-1.5 text-xs text-gray-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-200 [@media(pointer:coarse)]:h-11">
      {SALES_DAYS.map(value => <option key={value} value={value}>{t(`inventory_check_sales_period_${value}`, `Last ${value} days`)}</option>)}
    </select> : null}
    {showing && failed ? <button type="button" data-inventory-check-sales-retry onClick={onRetry} title={t('inventory_check_sales_failed', 'Sales figures not loaded.')}
      className="inline-flex h-8 items-center rounded-md border border-red-200 px-2 text-xs font-medium text-red-700 hover:bg-red-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:border-red-900 dark:text-red-300 dark:hover:bg-red-950/40 [@media(pointer:coarse)]:h-11">
      {t('retry', 'Retry')}</button> : null}
  </div>
}
