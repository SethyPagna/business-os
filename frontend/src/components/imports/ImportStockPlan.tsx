import { useEffect, useState, type ReactNode } from 'react'
import { getImportJobStockPlan } from '../../api/importJobsTransport'
import { fmtDateTime24 } from '../../utils/formatters'
import { importRowMessageText } from './importRowText.ts'
import {
  fillCount, importFieldLabel, importFieldValue, importQuantityText, importUnusedCount, readImportPlan,
  type ImportFieldChange, type ImportLeftOutSince, type ImportPlan, type RefusedRows, type StockChange,
} from './importPlan.ts'

type TranslateFn = (key: string) => string | undefined

/**
 * Reads the plan of a job that waits for a yes. `ready` stays false until the answer is there, so nothing is applied before
 * it was seen; an older server without this page answers 404 and the import goes on as it did.
 */
export function useImportPlan(jobId: string | number, waiting: boolean, revision: number | string): { plan: ImportPlan | null; ready: boolean; error: string } {
  const [state, setState] = useState<{ key: string; plan: ImportPlan | null; error: string }>({ key: '', plan: null, error: '' })
  const key = `${jobId}:${revision}`
  useEffect(() => {
    if (!waiting) return
    let cancelled = false
    getImportJobStockPlan(jobId).then((raw) => { if (!cancelled) setState({ key, plan: readImportPlan(raw), error: '' }) }, (error) => {
      if (cancelled) return
      const missing = (error as { status?: number } | null)?.status === 404
      setState({ key, plan: null, error: missing ? '' : (error instanceof Error ? error.message : 'error') })
    })
    return () => { cancelled = true }
  }, [jobId, key, waiting])
  const current = waiting && state.key === key
  return { plan: current ? state.plan : null, ready: current && !state.error, error: current ? state.error : '' }
}

/** Rows that are left out, or (`unused`) rows that are written without the value they name: which ones, and why. */
export function ImportRefusedRows({ refused, unused = false, t }: { refused?: RefusedRows | null; unused?: boolean; t?: TranslateFn }) {
  if (!refused?.count) return null
  const tr = (key: string, fallback: string): string => {
    const value = t?.(key)
    return value && value !== key ? value : fallback
  }
  const title = unused ? tr('import_plan_unused', '{count} value(s) in the file are not used') : tr('import_plan_refused', '{count} row(s) will be left out')
  const rest = refused.count - refused.rows.length
  return (
    <section className={unused ? 'rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs dark:border-amber-900/60 dark:bg-amber-950/30' : 'ui-error'} role="alert">
      <h4 className="font-semibold">{fillCount(title, { count: importQuantityText(refused.count) })}</h4>
      <ul className="mt-1 max-h-40 space-y-1 overflow-y-auto">
        {refused.rows.map((row) => <li key={row.rowNumber} className="break-words">{tr('row', 'Row')} {row.rowNumber}{row.identifier ? ` · ${row.identifier}` : ''}: {importRowMessageText(row.message, tr, row.code, row.params)}</li>)}
      </ul>
      {rest > 0 ? <p className="mt-1 text-slate-500 dark:text-slate-400">{fillCount(tr('import_plan_more', 'and {count} more'), { count: importQuantityText(rest) })}</p> : null}
    </section>
  )
}

/** In the result of an import: the rows another import wrote after the step was shown, and which import that was. */
export function ImportLeftOut({ leftOut, t }: { leftOut?: ImportLeftOutSince | null; t: TranslateFn }) {
  if (!leftOut?.count) return null
  const rest = leftOut.count - leftOut.rows.length
  return (
    <section className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs dark:border-amber-900/60 dark:bg-amber-950/30">
      <h4 className="font-semibold">{fillCount(t('import_left_out_since') || '{count} row(s) were left out: another import wrote them meanwhile', { count: importQuantityText(leftOut.count) })}</h4>
      <ul className="ml-4 mt-0.5 max-h-40 overflow-y-auto">
        {leftOut.rows.map((row) => (
          <li key={row.row} className="break-words">{t('row') || 'Row'} {row.row} · {row.name} · {fillCount(t('import_plan_known_by') || 'Import of {date} by {person}', { date: fmtDateTime24(row.at), person: row.by })}</li>
        ))}
      </ul>
      {rest > 0 ? <p className="ml-4 mt-1">{fillCount(t('import_plan_more') || 'and {count} more', { count: importQuantityText(rest) })}</p> : null}
    </section>
  )
}

/** The step before an import is applied: rows left out, products that go to 0, stock from and to, fields from and to. */
export default function ImportStockPlan({ plan, t, zeroConfirmed, onZeroConfirmed, onWriteAgain, disabled = false }: {
  plan: ImportPlan
  t: TranslateFn
  zeroConfirmed: boolean
  onZeroConfirmed: (confirmed: boolean) => void
  /** The person has the rows an earlier import wrote written once more. */
  onWriteAgain?: () => void
  disabled?: boolean
}) {
  const tr = (key: string, fallback: string): string => {
    const value = t(key)
    return value && value !== key ? value : fallback
  }
  const more = (shown: number, all: number) => all > shown ? <p className="mt-1 text-slate-500 dark:text-slate-400">{fillCount(tr('import_plan_more', 'and {count} more'), { count: importQuantityText(all - shown) })}</p> : null
  const change = (line: StockChange) => (
    <li key={`${line.productId}:${line.branch}`} className="flex items-baseline justify-between gap-3 py-0.5">
      <span className="min-w-0 break-words">{line.name}{line.branch ? <span className="text-slate-500 dark:text-slate-400"> · {line.branch}</span> : null}</span>
      <span className="shrink-0 tabular-nums">{importQuantityText(line.from)} → <strong>{importQuantityText(line.to)}</strong></span>
    </li>
  )
  /** One field with its examples; a field this person may not see is only named. */
  const detail = (entry: ImportFieldChange, open: boolean, say: (example: { name: string; from: unknown; to: unknown }) => ReactNode) => {
    const examples = entry.examples ?? []
    if (!examples.length) return <div key={entry.field} className="mt-1">{importFieldLabel(entry.field, tr)}{entry.count ? ` · ${importQuantityText(entry.count)}` : ''}</div>
    return (
      <details key={entry.field} className="mt-1" open={open}>
        <summary className="cursor-pointer">{importFieldLabel(entry.field, tr)} · {importQuantityText(entry.count ?? examples.length)}</summary>
        <ul className="ml-4 mt-0.5">{examples.map((example, index) => <li key={index} className="break-words py-0.5">{say(example)}</li>)}</ul>
        <div className="ml-4">{more(examples.length, entry.count ?? examples.length)}</div>
      </details>
    )
  }
  const fields = plan.fields || []
  const unused = plan.unused || []
  return (
    <div className="space-y-3 text-left text-xs text-slate-700 dark:text-slate-200" data-import-plan="">
      {plan.sameFile ? (
        <section className="rounded-xl border border-amber-300 bg-amber-50 p-3 dark:border-amber-900/60 dark:bg-amber-950/30" role="alert">
          <h4 className="font-semibold">{fillCount(tr('import_plan_same_file', 'This file was already imported on {date} by {person}.'), { date: fmtDateTime24(plan.sameFile.at), person: plan.sameFile.by })}</h4>
          <p className="mt-0.5">{plan.sameFile.counted ? tr('import_plan_same_file_counted', 'What it wrote then is not written again.') : plan.sameFile.sales ? tr('import_plan_same_file_sales', 'If you confirm, sales without a receipt number are booked a second time.') : tr('import_plan_same_file_again', 'If you confirm, its stock is written a second time.')}</p>
        </section>
      ) : null}
      {plan.known?.count ? (
        <section className="rounded-xl border border-amber-300 bg-amber-50 p-3 dark:border-amber-900/60 dark:bg-amber-950/30">
          <h4 className="font-semibold">{fillCount(tr('import_plan_known', '{count} row(s) are already written and are left out'), { count: importQuantityText(plan.known.count) })}</h4>
          {plan.known.imports.map((earlier) => (
            <details key={earlier.id} className="mt-1" open={plan.known!.count <= 10}>
              <summary className="cursor-pointer">{fillCount(tr('import_plan_known_by', 'Import of {date} by {person}'), { date: fmtDateTime24(earlier.at), person: earlier.by })} · {importQuantityText(earlier.count)}</summary>
              <ul className="ml-4 mt-0.5 max-h-40 overflow-y-auto">
                {plan.known!.rows.filter((row) => row.id === earlier.id).map((row) => <li key={row.rowNumber} className="break-words">{tr('row', 'Row')} {row.rowNumber} · {row.name}{row.set == null ? '' : ` · ${fillCount(tr('import_plan_known_set', 'set to {set}, now {now}'), { set: importQuantityText(row.set), now: importQuantityText(row.now ?? 0) })}`}</li>)}
              </ul>
              <div className="ml-4">{more(plan.known!.rows.filter((row) => row.id === earlier.id).length, earlier.count)}</div>
            </details>
          ))}
          {onWriteAgain ? (
            <p className="mt-2">
              {plan.known.rows[0]?.set == null ? tr('import_plan_known_why', 'Did the same really happen a second time?') : tr('import_plan_known_set_why', 'The stock has moved since. Is this count still right?')}{' '}
              <button type="button" className="font-semibold underline" disabled={disabled} onClick={onWriteAgain}>{tr('import_plan_known_again', 'Write these rows again')}</button>
            </p>
          ) : null}
        </section>
      ) : null}
      <ImportRefusedRows refused={plan.refused} t={t} />
      {plan.present?.count ? (
        <section className="rounded-xl border border-slate-200 p-3 dark:border-slate-700">
          <h4 className="font-semibold">{fillCount(tr('import_plan_present', '{count} receipt(s) are already in the shop and are left out'), { count: importQuantityText(plan.present.count) })}</h4>
          <ul className="mt-1 max-h-40 overflow-y-auto">
            {plan.present.rows.map((row) => <li key={row.rowNumber} className="break-words">{tr('row', 'Row')} {row.rowNumber} · {row.receipt}</li>)}
          </ul>
          {more(plan.present.rows.length, plan.present.count)}
        </section>
      ) : null}
      {plan.attached?.count ? (
        <section className="rounded-xl border border-slate-200 p-3 dark:border-slate-700">
          <h4 className="font-semibold">{fillCount(tr('import_plan_attached', '{count} line(s) have no receipt number and count to the receipt above them. Is it right?'), { count: importQuantityText(plan.attached.count) })}</h4>
          <ul className="mt-1 max-h-40 overflow-y-auto">
            {plan.attached.rows.map((row) => <li key={row.rowNumber} className="break-words">{tr('row', 'Row')} {row.rowNumber} · {row.name} → {row.receipt}</li>)}
          </ul>
          {more(plan.attached.rows.length, plan.attached.count)}
        </section>
      ) : null}
      {plan.zero.count ? (
        <section className="rounded-xl border border-red-300 bg-red-50 p-3 dark:border-red-900/60 dark:bg-red-950/30">
          <h4 className="font-semibold text-red-700 dark:text-red-300">{fillCount(tr('import_plan_zero', '{count} product(s) go to 0'), { count: importQuantityText(plan.zero.count) })}</h4>
          <ul className="mt-1 max-h-48 overflow-y-auto">{plan.zero.lines.map(change)}</ul>
          {more(plan.zero.lines.length, plan.zero.count)}
          <label className="mt-2 flex items-center gap-2 font-semibold">
            <input type="checkbox" checked={zeroConfirmed} disabled={disabled} onChange={(event) => onZeroConfirmed(event.target.checked)} />
            <span>{tr('import_plan_zero_yes', 'Yes, set these to 0')}</span>
          </label>
        </section>
      ) : null}
      {plan.fraction?.count ? (
        <section className="rounded-xl border border-amber-300 bg-amber-50 p-3 dark:border-amber-900/60 dark:bg-amber-950/30">
          <h4 className="font-semibold">{fillCount(tr('import_plan_fraction', '{count} count(s) are not whole. Is it right?'), { count: importQuantityText(plan.fraction.count) })}</h4>
          <ul className="mt-1 max-h-40 overflow-y-auto">{plan.fraction.lines.map(change)}</ul>
          {more(plan.fraction.lines.length, plan.fraction.count)}
        </section>
      ) : null}
      {plan.receivedToday?.count ? (
        <p className="rounded-xl border border-slate-200 p-3 dark:border-slate-700">{fillCount(tr('import_plan_received_today', '{count} row(s) without a received date: the stock is received today'), { count: importQuantityText(plan.receivedToday.count) })}</p>
      ) : null}
      {plan.lineCount ? (
        <section className="rounded-xl border border-slate-200 p-3 dark:border-slate-700">
          <h4 className="flex items-baseline justify-between gap-3 font-semibold">
            <span>{tr('stock', 'Stock')} · {importQuantityText(plan.lineCount)}</span>
            <span className="tabular-nums">{importQuantityText(plan.totals.from)} → {importQuantityText(plan.totals.to)}</span>
          </h4>
          {plan.sold?.count ? <p className="mt-1 font-medium">{fillCount(tr('import_plan_sold', '{count} product(s) will be booked as a sale, revenue ${usd}.'), { count: importQuantityText(plan.sold.count), usd: plan.sold.usd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) })}</p> : null}
          {plan.lowered?.count ? <p className="mt-1">{fillCount(tr('import_plan_lowered', '{count} product(s) go down. The stock is corrected, nothing is booked as a sale.'), { count: importQuantityText(plan.lowered.count) })}</p> : null}
          <ul className="mt-1 max-h-60 overflow-y-auto">{plan.lines.map(change)}</ul>
          {more(plan.lines.length, plan.lineCount)}
        </section>
      ) : null}
      {fields.length ? (
        <section className="rounded-xl border border-slate-200 p-3 dark:border-slate-700">
          <h4 className="font-semibold">{tr('import_plan_fields', 'Product details that change')}</h4>
          {fields.map((entry) => detail(entry, fields.length <= 3, (example) => (
            <>{example.name}: {importFieldValue(entry.field, example.from, tr)} → <strong>{importFieldValue(entry.field, example.to, tr)}</strong></>
          )))}
        </section>
      ) : null}
      {unused.length ? (
        <section className="rounded-xl border border-amber-300 bg-amber-50 p-3 dark:border-amber-900/60 dark:bg-amber-950/30">
          <h4 className="font-semibold">{fillCount(tr('import_plan_unused', '{count} value(s) in the file are not used'), { count: importQuantityText(importUnusedCount(unused)) })}</h4>
          <p className="mt-0.5">{tr('import_plan_unused_why', 'The product keeps its own. To take the file\'s values, choose "Use imported" for the product details, or "Replace selected columns".')}</p>
          {unused.map((entry) => detail(entry, false, (example) => (
            <>{example.name}: {entry.field === 'stock_quantity' ? '' : <strong>{importFieldValue(entry.field, example.from, tr)}</strong>} ({fillCount(tr('import_plan_unused_file', 'file: {value}'), { value: importFieldValue(entry.field, example.to, tr) })})</>
          )))}
        </section>
      ) : null}
    </div>
  )
}
