import { Suspense, type ReactNode } from 'react'
import { lazyRetry } from '../../utils/lazyImport.ts'

type TranslateFn = (key: string) => string | undefined

// The two supplier ledgers that Business OS keeps as separate records, on purpose:
//
//   - Stock-In Invoices — reconstructed from the current batch data: what
//     physically arrived, grouped supplier → received day → product lines,
//     with per-lot cost, received branch, remaining qty and credit status.
//   - Supplier bills (AP) — the old system's account-payable documents
//     (migration 0088): invoice number, invoice/due dates, taxable/VAT split,
//     billed/paid/outstanding balances and status.
//
// They cannot be row-merged: `supplier_invoices` carries NO batch/line
// linkage (the migration comment is explicit -- "AP rows must not manufacture
// stock receipts"), and the two are different granularities (one AP row is a
// single money document; one stock-in "invoice" is a whole supplier-day of
// receipts). Each is a section of the Suppliers tab, so the
// contacts_suppliers gate covers both front and back.

const StockInInvoicesSection = lazyRetry(() => import('./StockInInvoicesSection'), 'suppliers-stock-in-report')
const ApInvoicesSection = lazyRetry(() => import('./ApInvoicesSection'), 'suppliers-ap-invoices')

type SupplierInvoicesSectionProps = {
  t: TranslateFn
  view: 'stock_in' | 'ap'
  /** The Suppliers tab's section chips, drawn in the ledger's own controls row. */
  leading?: ReactNode
  onSupplier?: (name: string) => void
}

export default function SupplierInvoicesSection({ t, view, leading, onSupplier }: SupplierInvoicesSectionProps) {
  const tr = (key: string, fallback: string): string => t(key) || fallback
  const note = tr('supplier_invoices_hint', 'Both supplier ledgers in one place. Stock-In lists what was received (product lines, received date, cost, remaining). Supplier bills lists the old billing documents (invoice number, due date, VAT, paid, outstanding). They are separate records with no shared invoice number, so each keeps its own full detail rather than being forced into one table.')

  return (
    <Suspense fallback={<>{leading}<div className="py-6 text-center text-sm text-gray-400">{tr('loading', 'Loading...')}</div></>}>
      {view === 'ap'
        ? <ApInvoicesSection t={t} leading={leading} note={note} onSupplier={onSupplier} />
        : <StockInInvoicesSection t={t} leading={leading} note={note} />}
    </Suspense>
  )
}
