import type { ReactNode } from 'react'

export type InvoiceLedgerSummaryItem = {
  key: string
  label: ReactNode
  value: ReactNode
}

type InvoiceLedgerSummaryProps = {
  ariaLabel: string
  items: InvoiceLedgerSummaryItem[]
  total?: InvoiceLedgerSummaryItem
}

// Contacts ledgers pass display-ready values here. This component owns only the one-line layout: the facts, then the total behind a
// rule. Currency and quantity calculations stay with the ledger that received them from the API.
export default function InvoiceLedgerSummary({ ariaLabel, items, total }: InvoiceLedgerSummaryProps) {
  return (
    <section aria-label={ariaLabel} data-invoice-ledger-summary>
      <dl className="flex flex-wrap items-baseline gap-x-4 gap-y-0.5 px-1 text-xs">
        {items.map((item) => (
          <div key={item.key} className="flex items-baseline gap-1">
            <dt className="text-gray-500 dark:text-gray-400">{item.label}</dt>
            <dd className="whitespace-nowrap text-sm font-semibold tabular-nums text-gray-900 dark:text-white">{item.value}</dd>
          </div>
        ))}
        {total ? (
          <div key={total.key} className="flex items-baseline gap-1 border-l border-gray-300 pl-3 dark:border-gray-600">
            <dt className="font-medium text-gray-600 dark:text-gray-300">{total.label}</dt>
            <dd className="whitespace-nowrap text-sm font-bold tabular-nums text-gray-950 dark:text-white">{total.value}</dd>
          </div>
        ) : null}
      </dl>
    </section>
  )
}
