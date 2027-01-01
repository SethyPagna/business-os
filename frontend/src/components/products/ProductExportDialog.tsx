import ExportStepsDialog from '../shared/ExportStepsDialog.tsx'
import { getProductExportList } from '../../api/productReadTransport.ts'
import type { ExportRequest } from '../../utils/exportSteps.ts'
import { buildProductExportRows, EXPORT_FIELD_GROUPS, type ExportFieldGroup } from './helpers/productExport.ts'
import type { ProductExportScope } from './helpers/productMenuHelpers.ts'

export type ProductListFilters = Record<string, string | number | undefined>

interface ProductExportDialogProps {
  scopes: ProductExportScope[]
  /** What the list on screen was asked with, without its page. */
  filters: ProductListFilters
  branchId?: string
  canViewCosts: boolean
  canViewSupplier: boolean
  canExport: () => boolean
  onClose: () => void
  notify: (message: string, tone?: string) => void
  t: (key: string) => string | undefined
}

export default function ProductExportDialog({ scopes, filters, branchId, canViewCosts, canViewSupplier, canExport, onClose, notify, t }: ProductExportDialogProps) {
  const groups = EXPORT_FIELD_GROUPS.filter((group) => canViewSupplier || group.key !== 'supplier')
  const toRows = (products: unknown[], scoped?: string) => buildProductExportRows(products as Parameters<typeof buildProductExportRows>[0], {
    canViewCosts, canViewSupplier, ...(scoped ? { branchId: scoped } : {}),
  })
  const load = (scope: ProductExportScope) => async ({ signal, onProgress }: ExportRequest) => {
    // "Full product list" drops every filter, the branch too: its stock stays the total of all branches.
    const scoped = scope.id === 'full' ? undefined : branchId
    if (!scope.whole) {
      const rows = toRows(scope.rows, scoped)
      return { rows, total: rows.length, stopped: false }
    }
    const changed = t('export_products_changed') || 'Products changed while they were being read.'
    const answer = await getProductExportList(scope.id === 'full' ? { sort: filters.sort } : filters, changed, { signal, onProgress }, scope.ids)
    const stillCurrent = () => {
      if (answer.stillCurrent()) return true
      notify(t('export_stopped') || 'Export stopped. No file was saved.', 'error')
      return false
    }
    return { ...answer, rows: toRows(answer.rows, scoped), stillCurrent }
  }
  const project = (rows: Array<Record<string, unknown>>, picked: ReadonlySet<string>) => {
    const kept = new Set(['Name', ...groups.filter((group) => picked.has(group.key)).flatMap((group) => group.columns)])
    return rows.map((row) => Object.fromEntries(Object.entries(row).filter(([column]) => kept.has(column))))
  }
  return (
    <ExportStepsDialog
      title={t('export_products_title') || 'Export products'}
      fileBaseName="products"
      sources={scopes.map((scope) => ({ id: scope.id, label: scope.label, count: scope.whole ? scope.ids?.length ?? null : scope.rows.length, fileName: scope.filePrefix, load: load(scope) }))}
      columns={groups.map((group: { key: ExportFieldGroup }) => ({ key: group.key, label: t(`export_field_group_${group.key}`) || group.key }))}
      project={project}
      rememberKey="products"
      t={t}
      notify={notify}
      canExport={canExport}
      onClose={onClose}
    />
  )
}
