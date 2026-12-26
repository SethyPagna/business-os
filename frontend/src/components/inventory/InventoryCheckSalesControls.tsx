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
  /** Inside a task's bar: Columns gets a finger-sized button (44 px, 40 from the desktop width). */
  touch?: boolean
  /** 'columns' for the header row, 'period' for the search row beside it; both by default. */
  part?: 'all' | 'columns' | 'period'
  t: (key: string, fallback: string) => string
}

/** The Columns control, and beside it (only while a sales column is on) the period of the figures and one small Retry. */
export default function InventoryCheckSalesControls({ columns, isVisible, toggle, reset, showing, days, onDays, failed, onRetry, touch = false, part = 'all', t }: Props) {
  const withColumns = part !== 'period', withPeriod = part !== 'columns'
  if (!withColumns && !showing) return null
  return <div className="flex min-w-0 items-center gap-1" {...(withColumns ? { 'data-inventory-check-sales-controls': true } : { 'data-inventory-check-sales-period-row': true })}>
    {withColumns ? <ColumnChooser columns={columns} isVisible={isVisible} toggle={toggle} reset={reset} label={t('columns', 'Columns')} resetLabel={t('reset', 'Reset')}
      className={touch ? '[&>button]:min-h-11 [&>button]:min-w-11 lg:[&>button]:min-h-10 lg:[&>button]:min-w-10' : ''} /> : null}
    {withPeriod && showing ? <div role="group" data-inventory-check-sales-days={days} aria-label={t('period', 'Period')} className={`inline-flex min-w-0 overflow-hidden rounded-md border border-gray-300 dark:border-gray-600 ${touch ? 'h-11 lg:h-10 [&>button]:min-w-11' : 'h-8 [@media(pointer:coarse)]:h-11'}`}>
      {SALES_DAYS.map(value => <button key={value} type="button" data-days={value} aria-pressed={value === days} aria-label={t(`inventory_check_sales_period_${value}`, `Last ${value} days`)} onClick={() => onDays(value)}
        className={`px-2 text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 ${value === days ? 'bg-blue-600 text-white' : 'bg-white text-gray-700 hover:bg-gray-50 dark:bg-gray-900 dark:text-gray-200 dark:hover:bg-gray-800'}`}>
        {t('inventory_check_sales_days_short', '{days}d').replace('{days}', String(value))}</button>)}
    </div> : null}
    {withPeriod && showing && failed ? <button type="button" data-inventory-check-sales-retry onClick={onRetry} title={t('inventory_check_sales_failed', 'Sales figures not loaded.')}
      className={`inline-flex items-center rounded-md border border-red-200 px-2 text-xs font-medium text-red-700 hover:bg-red-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:border-red-900 dark:text-red-300 dark:hover:bg-red-950/40 ${touch ? 'h-11 lg:h-10' : 'h-8 [@media(pointer:coarse)]:h-11'}`}>
      {t('retry', 'Retry')}</button> : null}
  </div>
}
