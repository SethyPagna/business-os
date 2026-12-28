// By period -- canonical totals per day / week / month (GET
// /api/reports/periods). The granularity chips ride the title row; a row
// opens a Fold with that period's own statement and a "View sales" drill
// that narrows the per-receipt list to the period.
import { useMemo, useRef, useState } from 'react'
import Download from 'lucide-react/dist/esm/icons/download.js'
import ExternalLink from 'lucide-react/dist/esm/icons/external-link.js'
import Printer from 'lucide-react/dist/esm/icons/printer.js'
import { getReportPeriods } from '../../../api/reportsTransport.ts'
import { downloadCSV } from '../../../utils/csv.ts'
import { openPrintExport } from '../../../utils/exportOptions.ts'
import { fmtDateOnly } from '../../../utils/formatters.ts'
import { Fold, IconButton } from '../../shared/kit'
import ReportExportMenu from './ReportExportMenu.tsx'
import { RailChip } from '../../shared/kit/ChipRail.tsx'
import ReceiptSheet from './ReceiptSheet.tsx'
import ReportFrame, { useReportData } from './ReportFrame.tsx'
import ReportTable, { csvColumnsFor, type ReportColumn } from './ReportTable.tsx'
import {
  BASIS_LABELS,
  basisValue,
  buildIncomeStatement,
  countLabel,
  fmtInt,
  fmtPct,
  hasProfit,
  hasRemovalLosses,
  joinSummary,
  normalizeTotals,
  num,
  pct,
  periodLabel,
  profitLabel,
  receiptLineKind,
  REPORT_NOUNS,
  reportFileName,
  reportQueryParams,
  rowsToCsvObjects,
  STATEMENT_GROUPS,
  isTheoreticalGroup,
  statementGroupLabel,
  statementNoteText,
  sumTotals,
  type ReportGranularity,
  type ReportTotals,
  type SortState,
} from './reportModel.ts'
import { exportMenuItems, rangeSubtitle, tableLabels, type ReportViewProps } from './reportTypes.ts'
import { lossLabels, useIncludeLosses } from '../../../utils/lossView.ts'
import IncludeLossesSwitch from '../../shared/IncludeLossesSwitch.tsx'

export interface PeriodRow extends ReportTotals {
  period: string
  date_from: string
  date_to: string
  days: number
}

const GRANULARITIES: Array<{ id: ReportGranularity; key: string; fallback: string }> = [
  { id: 'day', key: 'day', fallback: 'Day' },
  { id: 'week', key: 'rpt_week', fallback: 'Week' },
  { id: 'month', key: 'month', fallback: 'Month' },
]

export default function PeriodReport(p: ReportViewProps) {
  const { tr, fmtMoney, options, style, filters, view } = p
  // Day/week/month rows are splits of the range: 4 places in the table, its
  // totals row and the export, so they add up exactly to the Overview (owner,
  // 13 Oct 2026). The summary line and a period's statement keep cents.
  const fmtRow = p.fmtBucketMoney ?? fmtMoney
  const g = options.granularity
  const params = useMemo(() => ({ ...reportQueryParams(filters, view), granularity: g }), [filters, view, g])
  const depsKey = JSON.stringify(params)
  const state = useReportData<{ rows?: unknown[] }>(() => getReportPeriods(params) as Promise<{ rows?: unknown[] }>, depsKey)

  const rows = useMemo<PeriodRow[]>(
    () =>
      (state.data?.rows || [])
        .map((raw) => {
          const totals = normalizeTotals(raw)
          if (!totals) return null
          const r = raw as Record<string, unknown>
          return { ...totals, period: String(r.period || ''), date_from: String(r.date_from || ''), date_to: String(r.date_to || ''), days: num(r.days) }
        })
        .filter((r): r is PeriodRow => !!r),
    [state.data],
  )
  const totals = useMemo(() => sumTotals(rows), [rows])
  const showProfit = rows.length > 0 && rows.every((r) => hasProfit(r))
  // Same all-or-nothing rule as profit: one period without the removal block
  // would make the column silently short, so the columns appear only when
  // EVERY row carries it.
  const showLosses = rows.length > 0 && rows.every((r) => hasRemovalLosses(r))
  // The switch changes what the Revenue and Profit columns say, under the names of the figures with the losses taken off: the same two columns, so that a
  // person's own choice of columns stays. The losses themselves are columns of a range that has any.
  const includeLosses = useIncludeLosses() && showLosses
  const anyLoss = showLosses && rows.some((r) => r.removal_loss_usd)
  const incl = lossLabels(tr)
  const profitOf = (r: ReportTotals) => num(includeLosses ? r.profit_after_losses_usd : r.profit_usd)
  const basisOf = (r: ReportTotals) => (includeLosses && options.basis === 'revenue' ? num(r.revenue_after_losses_usd) : basisValue(r, options.basis))
  const basisLabel = tr(BASIS_LABELS[options.basis].key, BASIS_LABELS[options.basis].fallback)
  const fmtDate = (iso: string) => fmtDateOnly(iso)

  const columns = useMemo<Array<ReportColumn<PeriodRow>>>(() => {
    const list: Array<ReportColumn<PeriodRow> | null> = [
      { key: 'period', label: tr('period', 'Period'), primary: true, value: (r) => r.period, render: (r) => periodLabel(r, g, fmtDate), sortDir: 'asc' },
      g !== 'day' ? { key: 'days', label: tr('rpt_days', 'Days'), kind: 'int', value: (r) => r.days, defaultVisible: false } : null,
      { key: 'tx_count', label: tr('sales', 'Sales'), kind: 'int', value: (r) => r.tx_count },
      { key: 'gross_sales_usd', label: tr('rpt_total_sales', 'Total sales'), kind: 'money', value: (r) => r.gross_sales_usd + r.item_discount_usd, defaultVisible: options.basis === 'gross', emphasis: options.basis === 'gross' },
      { key: 'discounts', label: tr('discounts', 'Discounts'), kind: 'money', value: (r) => r.total_discount_usd, defaultVisible: false },
      { key: 'refund_usd', label: tr('refunds', 'Refunds'), kind: 'money', value: (r) => r.refund_usd },
      { key: 'revenue_usd', label: includeLosses ? incl.revenue : tr('revenue', 'Revenue'), kind: 'money', value: (r) => (includeLosses ? r.revenue_after_losses_usd ?? null : r.revenue_usd), emphasis: options.basis === 'revenue' },
      { key: 'pending_revenue_usd', label: tr('rpt_pending_credit', 'Not Paid'), kind: 'money', value: (r) => r.pending_revenue_usd, defaultVisible: false },
      { key: 'revenue_without_not_paid_usd', label: tr('revenue_paid_only', 'Revenue (paid only)'), kind: 'money', value: (r) => r.revenue_without_not_paid_usd, defaultVisible: false },
      { key: 'not_paid_owed_usd', label: tr('not_paid_owed', 'Still owed'), kind: 'money', value: (r) => r.not_paid_owed_usd, defaultVisible: false },
      { key: 'collected_total_usd', label: tr('collected_total', 'Collected total'), kind: 'money', value: (r) => r.collected_total_usd, defaultVisible: options.basis === 'collected', emphasis: options.basis === 'collected' },
      { key: 'avg_order_usd', label: tr('avg_order', 'Avg order'), kind: 'money', value: (r) => r.avg_order_usd, defaultVisible: false },
      showProfit ? { key: 'cost_usd', label: tr('cost', 'Cost'), kind: 'money', value: (r) => r.cost_usd ?? null, defaultVisible: false } : null,
      showProfit ? { key: 'profit_usd', label: includeLosses ? incl.profit : profitLabel(totals, tr), kind: 'money', value: (r) => (includeLosses ? r.profit_after_losses_usd : r.profit_usd) ?? null } : null,
      showProfit ? { key: 'margin_pct', label: tr('rpt_margin', 'Margin'), kind: 'pct', value: (r) => pct(profitOf(r), basisOf(r)) } : null,
      // Stock removed entirely, at cost, per period -- the same three figures
      // the row's own fold and the Overview statement show, as columns so the
      // periods can be compared side by side. Shown when the range has a loss
      // (owner, 27 Dec 2026: broken, lost and their sum always on their own).
      ...(showLosses && rows.every((r) => typeof r.removal_loss_broken_usd === 'number') ? [
        { key: 'removal_loss_broken_usd', label: tr('loss_broken', 'Broken'), kind: 'money' as const, value: (r: PeriodRow) => r.removal_loss_broken_usd ?? null, defaultVisible: anyLoss },
        { key: 'removal_loss_lost_usd', label: tr('loss_lost', 'Lost'), kind: 'money' as const, value: (r: PeriodRow) => r.removal_loss_lost_usd ?? null, defaultVisible: anyLoss },
        rows.some((r) => r.removal_loss_unsorted_usd) ? { key: 'removal_loss_unsorted_usd', label: tr('loss_unsorted', 'Loss, not sorted'), kind: 'money' as const, value: (r: PeriodRow) => r.removal_loss_unsorted_usd ?? null } : null,
        // Without this column a period that only has such goods is a row of zeros nobody can explain.
        rows.some((r) => r.removal_loss_returned_usd || r.removal_loss_returned_unvalued_rows) ? { key: 'removal_loss_returned_usd', label: tr('loss_returned', 'Broken goods from returns, already counted in profit'), kind: 'money' as const, value: (r: PeriodRow) => r.removal_loss_returned_usd ?? null } : null,
      ] : []),
      showLosses ? { key: 'removal_loss_usd', label: tr('rpt_removal_loss', 'Losses (stock removed)'), kind: 'money', value: (r) => r.removal_loss_usd ?? null, defaultVisible: anyLoss } : null,
      // With the switch on, the two columns above carry the figures incl. losses and these two the figures as sold, so a file always has all four, each name once.
      showLosses ? { key: 'revenue_after_losses_usd', label: includeLosses ? tr('revenue', 'Revenue') : incl.revenue, kind: 'money', value: (r) => (includeLosses ? r.revenue_usd : r.revenue_after_losses_usd ?? null), defaultVisible: false } : null,
      // Only when profit itself survived: a profit-including-losses built on an
      // absent profit would be the loss printed as a business result.
      showLosses && showProfit ? { key: 'profit_after_losses_usd', label: includeLosses ? profitLabel(totals, tr) : incl.profit, kind: 'money', value: (r) => (includeLosses ? r.profit_usd : r.profit_after_losses_usd) ?? null, defaultVisible: false } : null,
    ]
    return list.filter((c): c is ReportColumn<PeriodRow> => !!c)
  }, [tr, g, options.basis, showProfit, showLosses, includeLosses, anyLoss, rows, totals])

  const [sort, setSort] = useState<SortState | null>({ key: 'period', dir: 'asc' })
  const [openRow, setOpenRow] = useState<PeriodRow | null>(null)
  const anchorRef = useRef<HTMLElement | null>(null)
  const labels = tableLabels(tr)

  const summary = rows.length
    ? joinSummary([
        countLabel(rows.length, REPORT_NOUNS[g], tr),
        countLabel(totals.tx_count, REPORT_NOUNS.sale, tr),
        `${includeLosses && options.basis === 'revenue' ? incl.revenue : basisLabel} ${fmtMoney(basisOf(totals))}`,
        totals.refund_usd ? `${tr('refunds', 'Refunds')} ${fmtMoney(totals.refund_usd)}` : null,
        hasProfit(totals) ? `${includeLosses ? incl.profit : profitLabel(totals, tr)} ${fmtMoney(profitOf(totals))} (${fmtPct(pct(profitOf(totals), basisOf(totals)))})` : null,
        // Only when there was a loss: a "$0.00 removed" term on every quiet
        // range is the kind of noise the summary row exists to avoid.
        hasRemovalLosses(totals) && totals.removal_loss_usd
          ? `${tr('rpt_removal_loss', 'Losses (stock removed)')} ${fmtMoney(totals.removal_loss_usd)}`
          : null,
      ])
    : ''

  const csv = () => rowsToCsvObjects(csvColumnsFor(columns, fmtRow).map((c, i) => (i === 0 ? { ...c, value: (r: PeriodRow) => periodLabel(r, g, fmtDate) } : c)), rows)
  const exportCsv = () => downloadCSV(reportFileName(`periods-${g}`, filters, 'csv'), csv())
  const exportPrint = () => openPrintExport({ title: `${tr('reports', 'Reports')} · ${tr(view.labelKey, view.fallback)}`, subtitle: rangeSubtitle(filters, tr), headers: columns.map((c) => c.label), rows: csv() })

  const openStatement = openRow
    ? buildIncomeStatement({ sales: openRow, profitMode: 'gross', includeLosses, khrToUsd: p.khrToUsd })
    : []

  return (
    <ReportFrame
      title={tr(view.labelKey, view.fallback)}
      titleControl={p.titleControl}
      hint={{ label: tr(view.labelKey, view.fallback), text: tr('rpt_hint_periods', 'One row per business day, week (Monday–Sunday) or month in the range. Same revenue definition as everywhere else; rows add up to the Overview.') }}
      secondaryLabel={tr(view.labelKey, view.fallback)}
      secondaryActions={
        <>
          {GRANULARITIES.map((x) => (
            <RailChip key={x.id} selected={g === x.id} onClick={() => p.onOptionsChange({ granularity: x.id })}>
              {tr(x.key, x.fallback)}
            </RailChip>
          ))}
          {showLosses ? <IncludeLossesSwitch tr={tr} /> : null}
        </>
      }
      menuAction={p.canExport() ? <ReportExportMenu label={tr('export', 'Export')} items={exportMenuItems(tr, p.canExport, exportCsv, exportPrint, { csv: <Download className="h-3.5 w-3.5" />, print: <Printer className="h-3.5 w-3.5" /> })} /> : null}
      summary={summary}
      error={state.error}
      onRetry={state.reload}
      retryLabel={tr('retry', 'Retry')}
    >
      <ReportTable
        surfaceKey={`reports-periods-${g}-${options.basis}`}
        columns={columns}
        rows={rows}
        rowKey={(r) => r.period}
        style={style}
        fmtMoney={fmtRow}
        labels={labels}
        loading={state.loading}
        totalsRow={rows.length > 1 ? ({ ...totals, period: labels.total, date_from: '', date_to: '', days: rows.reduce((n, r) => n + r.days, 0) } as PeriodRow) : null}
        sort={sort}
        onSortChange={setSort}
        selectedKey={openRow?.period ?? null}
        onRowClick={(row, el) => {
          anchorRef.current = el
          setOpenRow((cur) => (cur?.period === row.period ? null : row))
        }}
        maxHeight="calc(70 * var(--app-vh))"
      />
      <Fold
        className="reports-fold-panel"
        open={!!openRow}
        onClose={() => setOpenRow(null)}
        anchorRef={anchorRef}
        anchorKey={openRow?.period ?? undefined}
        // Same statement body as the grouped views -- same wide panel.
        size="lg"
        title={openRow ? periodLabel(openRow, g, fmtDate) : ''}
        actions={
          openRow ? (
            <IconButton label={tr('rpt_view_sales', 'View sales')} variant="secondary" className="!h-8 !w-8" icon={<ExternalLink className="h-3.5 w-3.5" />} onClick={() => p.onDrill({ startDate: openRow.date_from, endDate: openRow.date_to, view: 'sales' })} />
          ) : null
        }
      >
        <div className="p-2">
          {openRow ? (
            <ReceiptSheet
              blocks={[
                {
                  key: 'meta',
                  // No `summary: true` on this one although it is part of the
                  // same statement: ReceiptSheet reads that flag in exactly two
                  // places (ReceiptSheet.tsx:150-152), the block TITLE and a
                  // `kind: 'total'` line, and this block has neither. The
                  // statement groups below carry it, where it is read.
                  lines: [
                    { label: tr('sales', 'Sales'), value: fmtInt(openRow.tx_count), kind: 'info' },
                    { label: tr('avg_order', 'Avg order'), value: fmtMoney(openRow.avg_order_usd), kind: 'info' },
                  ],
                },
                ...STATEMENT_GROUPS
                  .filter((grp) => openStatement.some((l) => l.group === grp))
                  .map((grp) => ({
                    key: grp,
                    title: grp === 'pending' ? undefined : statementGroupLabel(grp, tr),
                    highlight: isTheoreticalGroup(grp),
                    // Same statement, same weights as the Overview's (Sep 23
                    // ruling: one statement renders one way everywhere).
                    summary: true,
                    lines: openStatement.filter((l) => l.group === grp).map((l) => ({
                      key: l.key,
                      label: tr(l.labelKey, l.fallback),
                      value: fmtMoney(l.usd),
                      kind: receiptLineKind(l.kind),
                      note: l.note ? statementNoteText(l.note, tr) : undefined,
                    })),
                  })),
              ]}
            />
          ) : null}
        </div>
      </Fold>
    </ReportFrame>
  )
}
