// Stock records (owner, 27 Dec 2026): the product's stock movements (Products history) and its own edits (the audit
// right at its full tier) as one list, newest first. With one right the list holds that part only.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.js'
import Eye from 'lucide-react/dist/esm/icons/eye.js'
import Modal from '../../shared/Modal.tsx'
import Sentences from '../../shared/Sentences.tsx'
import EntityLink from '../../shared/EntityLink.tsx'
import RecordDetailFloat from '../../shared/RecordDetailFloat.tsx'
import { RecordChangeTable } from '../../shared/RecordsFloat.tsx'
import { queueEntitySearch } from '../../shared/entityLinkFocus.ts'
import { hubAnchor } from '../../shared/hubNavigation.ts'
import { saleLinkTarget } from '../../sales/salesFocus.ts'
import { getStockLedger } from '../../../api/productReadTransport.ts'
import { getEntityAuditRecords } from '../../../api/auditLogTransport.ts'
import { movementColorClass, translateMovementRowType, translateMovementType } from '../../inventory/movementGroups.ts'
import { movementImportId, movementReasonWords, revertedReason } from '../../../utils/movementWords.ts'
import { fmtDateTime24 } from '../../../utils/formatters'
import { batchDisplayLabel } from '../../../utils/batchLabel.ts'
// N13: these rows come from the same /stock-ledger kernel the Stock Change page reads, so the record is named the same way.
import { formatHistoryReference, historyReference } from '../../../utils/historyRowModel.ts'
import { isStockSetMovement, revertsMovementId } from '../../../utils/stockMovementDetail.ts'
import {
  auditPayloadToRecords, ENTITY_RECORDS_ADAPTER, recordForViewer, withCreatedRecord,
  type RecordItem, type RecordRenderContext,
} from '../../../utils/entityRecords.ts'
import { describesListedMovement, mergeStockRecords, recordTime } from '../../../utils/stockRecords.ts'
import { useApp } from '../../../AppContext'
import { getBranches } from '../../../api/branchTransport.ts'
import { branchPickIds, useProductBranchChoice } from '../../../utils/productBranchChoice.ts'
import BranchPick, { type BranchOption } from '../../shared/BranchPick.tsx'

type Translate = (key: string) => string | undefined

export type LedgerRow = {
  id: number
  movement_type: string
  signed_quantity: number
  reason: string | null
  created_at: string
  before_qty: number
  after_qty: number
  branch_name?: string | null
  user_name?: string | null
  /** Under a branch choice: what the row did at its OWN branch; null when the server cannot walk it back. */
  branch_before_qty?: number | null
  branch_after_qty?: number | null
  reference_id?: number | string | null
  // REVERT-SET: the ledger's own links (Worker stockLedgerQuery.ts) -- the row a Revert reverts, the Revert that
  // reverted this row, and whether it is reverted now -- so this list shows both ends like Stock Changes does.
  reverts_movement_id?: number | null
  reverted_by_movement_id?: number | null
  reverted_now?: number | null
  // N13: resolved server-side (cloudflare/src/lib/movementReference.ts).
  reference_kind?: 'sale' | 'return' | null
  reference_label?: string | null
  batch_id?: number | null
  batch_lot_code?: string | null
  batch_received_at?: string | null
}

const PAGE = 30
// The audit endpoint answers at most 100 rows a page; this is as far back as one window reads.
const AUDIT_PAGES = 10

const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error)

async function readProductEdits(productId: number): Promise<{ records: RecordItem[]; more: boolean }> {
  const items: unknown[] = []
  let cursor = ''
  for (let page = 0; page < AUDIT_PAGES; page += 1) {
    const answer = await getEntityAuditRecords('product', productId, 100, cursor) as { items?: unknown[]; hasMore?: boolean; nextCursor?: string | null } | unknown[]
    const rows = Array.isArray(answer) ? answer : answer?.items
    if (Array.isArray(rows)) items.push(...rows)
    cursor = !Array.isArray(answer) && answer?.hasMore ? String(answer.nextCursor || '') : ''
    if (!cursor) break
  }
  return { records: auditPayloadToRecords(items).records, more: cursor !== '' }
}

/** The branches a window offers: the switched-on ones. */
export const readBranchOptions = (answer: unknown): BranchOption[] => (Array.isArray(answer) ? answer : [])
  .filter((branch) => branch && branch.is_active !== 0 && branch.is_active !== false && Number(branch.id) > 0)
  .map((branch) => ({ id: Number(branch.id), name: String(branch.name || branch.id) }))

export function useStockRecords({ productId, history, audit, open, branchIds = '', createdAt = null, reloadKey = 0 }: {
  productId: number
  /** Products history: the stock movements. */
  history: boolean
  /** The audit right at its full tier: the edits, read only while the list is open (the read scans the audit trail). */
  audit: boolean
  open: boolean
  branchIds?: string
  createdAt?: string | null
  reloadKey?: number
}) {
  const [movements, setMovements] = useState<LedgerRow[] | null>(null)
  const [total, setTotal] = useState(0)
  const [ledgerError, setLedgerError] = useState('')
  const [loadingMore, setLoadingMore] = useState(false)
  const [edits, setEdits] = useState<{ records: RecordItem[]; more: boolean } | null>(null)
  const [editError, setEditError] = useState('')
  // Pages asked for under an earlier product or branch choice are dropped.
  const generation = useRef(0)
  const nextPage = useRef(2)
  const scope = { productId, pageSize: PAGE, ...(branchIds ? { branchIds } : {}) }

  useEffect(() => {
    generation.current += 1
    nextPage.current = 2
    setMovements(null)
    setTotal(0)
    setLedgerError('')
    setLoadingMore(false)
    if (!history) return undefined
    let cancelled = false
    getStockLedger({ ...scope, page: 1 })
      .then((response) => {
        if (cancelled) return
        const payload = response as { items?: LedgerRow[]; total?: number }
        const rows = Array.isArray(payload?.items) ? payload.items : []
        setMovements(rows)
        setTotal(Number(payload?.total || rows.length))
      })
      .catch((error) => {
        if (cancelled) return
        setMovements([])
        setLedgerError(errorText(error))
      })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [productId, history, branchIds, reloadKey])

  // Edits belong to no branch: they are read only while All branches is chosen.
  const wantsEdits = audit && open && !branchIds
  useEffect(() => {
    setEdits(null)
    setEditError('')
    if (!wantsEdits) return undefined
    let cancelled = false
    readProductEdits(productId)
      .then((answer) => {
        if (!cancelled) setEdits({ records: withCreatedRecord(answer.records, createdAt, `product:${productId}`), more: answer.more })
      })
      .catch((error) => {
        if (cancelled) return
        setEdits({ records: [], more: false })
        setEditError(errorText(error))
      })
    return () => { cancelled = true }
  }, [productId, wantsEdits, createdAt, reloadKey])

  // A change made since the list was read (a quantity set in Manage received dates) shows when it is opened again;
  // the rows already here stay until the answer arrives.
  const wasOpen = useRef(open)
  useEffect(() => {
    const opening = open && !wasOpen.current
    wasOpen.current = open
    if (!opening || !history || movements === null) return
    const asked = generation.current
    getStockLedger({ ...scope, page: 1 })
      .then((response) => {
        const payload = response as { items?: LedgerRow[]; total?: number }
        if (asked !== generation.current || !Array.isArray(payload?.items)) return
        nextPage.current = 2
        setMovements(payload.items)
        setTotal(Number(payload.total || payload.items.length))
        setLedgerError('')
      })
      .catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const loadMore = async () => {
    if (loadingMore || movements === null) return
    const asked = generation.current
    setLoadingMore(true)
    try {
      // Pages are counted, not worked out from the rows held: a sale made meanwhile pushes rows down and a row-count page repeats.
      const wanted = nextPage.current
      const readPage = async (page: number) => await getStockLedger({ ...scope, page }) as { items?: LedgerRow[]; total?: number }
      let response = await readPage(wanted)
      const answers = [response]
      // The list grew since it was read: read the pages above again, or the new rows would never come.
      if (response?.total != null && Number(response.total) !== total) {
        for (let page = wanted - 1; page >= 1; page -= 1) answers.unshift(await readPage(page))
        response = answers[0]
      }
      if (asked !== generation.current) return
      nextPage.current = wanted + 1
      const read = answers.flatMap((answer) => Array.isArray(answer?.items) ? answer.items : [])
      setMovements((current) => {
        const all = answers.length > 1 ? [...read, ...(current || [])] : [...(current || []), ...read]
        const seen = new Set<number>()
        return all.filter((row) => !seen.has(row.id) && !!seen.add(row.id))
      })
      if (response?.total != null) setTotal(Number(response.total) || 0)
    } catch {
      // What already loaded stays; the button stays for another try.
    } finally {
      if (asked === generation.current) setLoadingMore(false)
    }
  }

  const loading = (history && movements === null) || (wantsEdits && edits === null)
  const complete = movements !== null && movements.length >= total
  const entries = loading ? [] : mergeStockRecords({ movements: history ? movements : null, complete, edits: edits?.records || [] })
  const times = history ? (movements || []).map((row) => recordTime(row.created_at)) : []
  const count = (history ? total : 0) + (edits?.records || []).filter((record) => !describesListedMovement(record, times)).length
  // Until every page is here the edits cannot be told apart from the movements: the title says at least this many.
  const countLabel = !loading && ((history && !complete) || edits?.more) ? `${history ? total : count}+` : String(count)
  // The list begins in the middle when its oldest movement did not start from no stock. A branch's own rows cannot say
  // this: the running figures are the product's over every branch.
  const startsMidway = history && !branchIds && complete && Number(movements?.[movements.length - 1]?.before_qty || 0) !== 0
  return {
    branchIds, movements, total, count, countLabel, entries, loading, complete, loadingMore, loadMore, history, startsMidway,
    moreEdits: !!edits?.more,
    error: ledgerError || editError,
  }
}

export type StockRecords = ReturnType<typeof useStockRecords>

export function StockRecordsList({ data, t, fmtUSD, fmtKHR, canViewCosts, onLeave }: {
  data: StockRecords
  /** Called before a link leaves for another page, so the windows above close. */
  onLeave?: () => void
  t: Translate
  fmtUSD: (value: unknown) => string
  fmtKHR?: (value: unknown) => string
  canViewCosts: boolean
}) {
  const { can, canAccessPage, navigateTo: goToPage, notify } = useApp() as {
    can?: (section: string, action: string) => boolean
    canAccessPage?: (page: string) => boolean
    navigateTo?: (page: string, anchor?: string) => void
    notify: (message: unknown, type?: string) => void
  }
  const navigateTo = goToPage ? (page: string, anchor?: string) => { onLeave?.(); goToPage(page, anchor) } : undefined
  const [openKey, setOpenKey] = useState<string | null>(null)
  const [detail, setDetail] = useState<RecordItem | null>(null)
  const tr = (key: string, fallback = ''): string => {
    const value = t(key)
    return value && value !== key ? value : fallback
  }
  const canOpenSales = !!canAccessPage?.('sales')
  // A return is found through its own record, so opening one needs both.
  const canOpenReturns = canOpenSales && !!can?.('returns', 'view')
  const money = (value: number | string) => fmtUSD(Number(value))
  const riel = (value: number | string) => fmtKHR ? fmtKHR(Number(value)) : String(value)
  const ctx: RecordRenderContext = { label: tr, t: (key) => t(key) ?? key, fmtUSD: money, fmtKHR: riel }

  // The Returns page takes no handoff, so a return opens the sale it was made from.
  const openReturn = async (returnId: number) => {
    try {
      const { getReturn } = await import('../../../api/returnsReadTransport.ts')
      const found = await getReturn(returnId) as { sale_id?: number | null; receipt_number?: string | null }
      if (Number(found?.sale_id) > 0) {
        const target = saleLinkTarget(found.sale_id, found.receipt_number)
        queueEntitySearch('sales', target.search, hubAnchor('sales', 'sales'), target.focus)
        navigateTo?.('sales', hubAnchor('sales', 'sales'))
      } else navigateTo?.('sales', hubAnchor('sales', 'returns'))
    } catch (error) {
      notify(errorText(error), 'error')
    }
  }

  const movements = data.movements || []
  const signed = (row: LedgerRow): string => `${row.signed_quantity > 0 ? '+' : row.signed_quantity < 0 ? '−' : ''}${Math.abs(row.signed_quantity)}`
  // A narrow phone or longer Khmer words scroll the row sideways; nothing in it is squeezed or written over.
  // The arrow stands outside the scrolling part, so it is always in view.
  const rowClass = 'flex w-full items-center gap-1 rounded-lg bg-gray-50 pl-2 text-[11px] transition-colors hover:bg-gray-100 dark:bg-gray-800/60 dark:hover:bg-gray-800'
  const scrollClass = 'flex min-w-0 flex-1 items-center gap-2 self-stretch overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden'
  const arrowClass = 'inline-flex w-7 shrink-0 items-center justify-center self-stretch'
  const arrow = (expanded: boolean): ReactNode => <ChevronDown className={`h-3 w-3 shrink-0 text-gray-400 transition-transform ${expanded ? 'rotate-180' : ''}`} aria-hidden="true" />

  const recordLink = (row: LedgerRow, text: string): ReactNode => {
    const id = Number(row.reference_id)
    if (!(id > 0) || !text) return text
    if (row.reference_kind === 'sale' && canOpenSales) {
      return <EntityLink page="sales" anchor="hub:sales:sales" {...saleLinkTarget(id, row.reference_label)} navigate={navigateTo} title={tr('open_sale', 'Open sale')}>{text}</EntityLink>
    }
    if (row.reference_kind === 'return' && canOpenReturns) {
      return <button type="button" data-open-return={id} onClick={() => void openReturn(id)} className="text-blue-700 underline decoration-blue-300 underline-offset-2 hover:text-blue-900 dark:text-blue-300">{text}</button>
    }
    return text
  }

  const movementRow = (row: LedgerRow) => {
    const key = `m${row.id}`
    const expanded = openKey === key
    const toggle = () => setOpenKey(expanded ? null : key)
    // RET-D: the row's own label (a stock-in correction or a Revert), as the Stock Changes ledger words it.
    const word = t as (key: string) => string
    // The record this movement belongs to, worded exactly as the Stock Change ledger words it. Falls back to the raw
    // id only for the rows that name no record (stock-in session tokens, reverts).
    const receipt = formatHistoryReference(historyReference(row), { sale: tr('sale', 'Sale'), return: tr('return', 'Return') })
    const revertsId = revertsMovementId(row)
    // A revert says what it takes back: the undone record's own word, or the opposite direction when that record is not loaded.
    const undoneRow = revertsId != null ? movements.find((other) => other.id === revertsId) : undefined
    const opposite = row.movement_type === 'add' ? 'remove' : row.movement_type === 'remove' ? 'add' : row.movement_type
    const undone = revertsId == null ? '' : undoneRow ? translateMovementRowType(undoneRow, word) : translateMovementType(opposite, word)
    const typeLabel = revertsId != null ? tr('reason_undo_of', 'Undo of: {what}').replace('{what}', undone) : translateMovementRowType(row, word)
    const reasonText = revertsId != null ? movementReasonWords(revertedReason(row.reason), t) : movementReasonWords(row.reason, t)
    const revertedById = Number(row.reverted_by_movement_id) > 0 ? Number(row.reverted_by_movement_id) : null
    // A Revert and a Set name no record a person recognises: their link (or nothing) replaces the raw token.
    const namesNoRecord = revertsId != null || isStockSetMovement(row.reference_id) || row.reference_id == null
    // Only a sale or a return is a record a person can name; other references are internal numbers.
    const source = namesNoRecord || !row.reference_kind ? null : receipt
    const linkTo = (id: number, text: string) => (movements.some((other) => other.id === id)
      ? <button type="button" className="font-semibold text-blue-700 underline-offset-2 hover:underline dark:text-blue-300" onClick={() => setOpenKey(`m${id}`)}>{text}</button>
      : <span className="font-semibold">{text}</span>)
    const batchLabel = row.batch_id
      // batchWord is the fallback prefix for a row with neither a received_at nor a date-shaped lot code; without it
      // a Khmer user would read the English default.
      ? batchDisplayLabel({ id: row.batch_id, lot_code: row.batch_lot_code, received_at: row.batch_received_at }, tr('batch', 'Received date'))
      : null
    // Over all branches the figures are the product's total. Under a branch choice they are the row's own branch, or none.
    const figures: [number, number] | null = !data.branchIds
      ? [row.before_qty, row.after_qty]
      : row.branch_before_qty != null && row.branch_after_qty != null ? [row.branch_before_qty, row.branch_after_qty] : null
    const branchTag = data.branchIds.includes(',') ? row.branch_name : null
    return (
      <div key={key} data-stock-record="movement">
        <div className={rowClass}>
          <div className={scrollClass}>
          <button type="button" aria-expanded={expanded} onClick={toggle} className="flex shrink-0 items-center gap-2 py-1 text-left">
            <span className="min-w-[84px] shrink-0 whitespace-nowrap text-gray-400">{fmtDateTime24(row.created_at)}</span>
            <span className={`shrink-0 rounded px-1 py-0.5 font-semibold ${movementColorClass(row.movement_type, row.signed_quantity)}`}>
              {signed(row)} {typeLabel}
            </span>
            {Number(row.reverted_now) ? <span data-revert-tag="reverted" className="shrink-0 rounded bg-gray-200 px-1 text-[10px] font-semibold text-gray-600 dark:bg-gray-700 dark:text-gray-300">{tr('movement_reverted_chip', 'Reverted')}</span> : null}
            {branchTag ? <span data-record-branch="" className="shrink-0 whitespace-nowrap leading-relaxed text-gray-500">{branchTag}</span> : null}
            {figures ? <span data-record-figures="" className="shrink-0 tabular-nums text-gray-500">{figures[0]}→{figures[1]}</span> : null}
          </button>
          {receipt ? <span className="detail-scroll-text shrink-0 text-gray-400">{recordLink(row, receipt)}</span> : null}
          <button type="button" aria-label={tr('details', 'Details')} onClick={toggle} className="flex min-w-[2rem] shrink-0 grow items-center gap-2 self-stretch text-left">
            <span className="detail-scroll-text grow leading-relaxed text-gray-400">{reasonText}</span>
          </button>
          </div>
          <button type="button" data-record-arrow="" tabIndex={-1} aria-hidden="true" onClick={toggle} className={arrowClass}>{arrow(expanded)}</button>
        </div>
        {expanded ? (
          <div className="mt-0.5 rounded-lg bg-gray-100/70 px-2.5 py-1.5 text-[11px] dark:bg-gray-800/40">
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
              <dt className="text-gray-400">{tr('date', 'Date')}</dt>
              <dd className="text-gray-700 dark:text-gray-200">{fmtDateTime24(row.created_at)}</dd>
              <dt className="text-gray-400">{tr('label_change', 'Change')}</dt>
              <dd className={`font-semibold ${row.signed_quantity > 0 ? 'text-green-600 dark:text-green-300' : row.signed_quantity < 0 ? 'text-red-600 dark:text-red-300' : 'text-gray-600'}`}>{signed(row)} {typeLabel}</dd>
              {figures ? (<><dt className="text-gray-400">{tr('before_after', 'Before → After')}</dt><dd className="tabular-nums text-gray-700 dark:text-gray-200">{figures[0]} → {figures[1]}</dd></>) : null}
              {row.branch_name ? (<><dt className="text-gray-400">{tr('branch', 'Branch')}</dt><dd className="leading-relaxed text-gray-700 dark:text-gray-200">{row.branch_name}</dd></>) : null}
              {row.user_name ? (<><dt className="text-gray-400">{tr('user', 'User')}</dt><dd className="text-gray-700 dark:text-gray-200">{row.user_name}</dd></>) : null}
              {batchLabel ? (<><dt className="text-gray-400">{tr('batch', 'Received date')}</dt><dd className="text-amber-700 dark:text-amber-300">{batchLabel}</dd></>) : null}
              {source ? (<><dt className="text-gray-400">{tr('source', 'Source')}</dt><dd className="text-gray-700 dark:text-gray-200">{recordLink(row, source)}</dd></>) : null}
              {revertsId != null ? (<><dt className="text-gray-400">{tr('revert', 'Revert')}</dt><dd data-revert-links="true">{linkTo(revertsId, tr('record_open_undone', 'Undone record'))}</dd></>) : null}
              {revertedById != null ? (<><dt className="text-gray-400">{tr('movement_reverted_chip', 'Reverted')}</dt><dd data-revert-links="true">{linkTo(revertedById, tr('record_open_undo', 'Its undo'))}</dd></>) : null}
              {reasonText ? (<><dt className="text-gray-400">{tr('reason', 'Reason')}</dt><dd className="leading-relaxed text-gray-700 dark:text-gray-200">{reasonText}{movementImportId(row.reason) ? <span data-import-id="" className="block break-all text-[10px] text-gray-400">{movementImportId(row.reason)}</span> : null}</dd></>) : null}
            </dl>
          </div>
        ) : null}
      </div>
    )
  }

  const editRow = (record: RecordItem) => {
    const key = `e${record.id}`
    const expanded = openKey === key
    const shown = recordForViewer(record, canViewCosts)
    const kind = ENTITY_RECORDS_ADAPTER.normalizeKind(record.kind)
    const fields = kind === 'create' ? [] : ENTITY_RECORDS_ADAPTER.fieldRows(shown, ctx)
    // A price change is what people look for, so it leads the line when there is one.
    const first = fields.find((field) => field.key.startsWith('selling_price')) || fields[0]
    const change = first ? shown.changes?.find((entry) => entry.field === first.key) : undefined
    const what = first
      ? change?.before.state === 'unknown' ? `${first.label}: ${String(first.after)}` : `${first.label} ${String(first.before)} → ${String(first.after)}`
      : ENTITY_RECORDS_ADAPTER.kindLabel(kind, ctx)
    const who = record.provenance_unknown || !record.actor_username ? tr('unknown', 'Unknown') : record.actor_username
    return (
      <div key={key} data-stock-record="edit">
        <div className={rowClass}>
          <div className={scrollClass}>
          <button type="button" aria-expanded={expanded} onClick={() => setOpenKey(expanded ? null : key)} className="flex shrink-0 grow items-center gap-2 py-1 text-left">
          <span className="min-w-[84px] shrink-0 whitespace-nowrap text-gray-400">{fmtDateTime24(record.at)}</span>
          {/* py-0.5 matches the movement chip, so both rows are one height; leading-relaxed for Khmer. */}
          <span className="detail-scroll-text shrink-0 grow py-0.5 leading-relaxed text-gray-700 dark:text-gray-200">{what}</span>
          {fields.length > 1 ? <span className="shrink-0 tabular-nums text-gray-500">+{fields.length - 1}</span> : null}
          <span className="detail-scroll-text shrink-0 text-gray-400">{who}</span>
          </button>
          </div>
          <button type="button" data-record-arrow="" tabIndex={-1} aria-hidden="true" onClick={() => setOpenKey(expanded ? null : key)} className={arrowClass}>{arrow(expanded)}</button>
        </div>
        {expanded ? (
          <div className="mt-0.5 flex items-start gap-1 rounded-lg bg-gray-100/70 px-2.5 py-1.5 dark:bg-gray-800/40">
            <div className="min-w-0 flex-1">
              <RecordChangeTable record={record} adapter={ENTITY_RECORDS_ADAPTER} canViewCosts={canViewCosts} t={ctx.t} fmtUSD={money} fmtKHR={riel} />
            </div>
            <button type="button" data-records-more-details="" aria-label={tr('more_details', 'More Details')} title={tr('more_details', 'More Details')} onClick={() => setDetail(record)} className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-gray-500 hover:bg-gray-100 hover:text-blue-700 dark:text-gray-300 dark:hover:bg-gray-700">
              <Eye className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <div className="space-y-1">
      {data.error ? <div role="alert" className="ui-error"><Sentences text={data.error} /></div> : null}
      {data.loading ? (
        <p className="py-2 text-center text-xs text-gray-400">{tr('loading', 'Loading...')}</p>
      ) : (
        <>
          {/* Owner, 5 Oct 2026: the list says its rows open. */}
          {data.entries.length ? <p data-records-hint="" className="text-xs leading-relaxed text-gray-500 dark:text-gray-400">{tr('tap_to_view_details', 'Tap a record to view details.')}</p> : null}
          {data.entries.map((entry) => entry.kind === 'movement' ? movementRow(entry.row) : editRow(entry.record))}
          {!data.entries.length && !data.error ? <p className="py-2 text-center text-xs text-gray-400">{tr('no_data_found', 'No data found')}</p> : null}
          {data.history && data.movements && data.movements.length < data.total ? (
            <button
              type="button"
              onClick={() => void data.loadMore()}
              disabled={data.loadingMore}
              className="w-full rounded-lg border border-dashed border-gray-200 py-1.5 text-center text-xs text-gray-500 transition hover:bg-gray-50 disabled:opacity-50 dark:border-gray-700 dark:text-gray-400 dark:hover:bg-gray-800"
            >
              {data.loadingMore ? tr('loading', 'Loading...') :`${tr('load_more', 'Load more')} (${data.movements.length}/${data.total})`}
            </button>
          ) : null}
          {data.startsMidway ? <p data-older-movements="" className="py-1 text-center text-[11px] leading-relaxed text-gray-400">{tr('older_movements_not_listed', 'Older movements are not in this list')}</p> : null}
          {data.moreEdits && (data.complete || !data.history) ?<p className="py-1 text-center text-[11px] leading-relaxed text-gray-400">{tr('stock_records_older_edits', 'Older changes are in the Audit Log')}</p> : null}
        </>
      )}
      {detail ? (
        <RecordDetailFloat record={detail} adapter={ENTITY_RECORDS_ADAPTER} canViewCosts={canViewCosts} onClose={() => setDetail(null)} t={ctx.t} fmtUSD={money} fmtKHR={riel} />
      ) : null}
    </div>
  )
}

/** The same list in its own window, for Inventory's product window. */
export default function StockRecordsFloat({ productId, subject, createdAt, onClose, onLeave, t, fmtUSD, fmtKHR, canViewCosts }: {
  onLeave?: () => void
  productId: number
  subject?: string | null
  createdAt?: string | null
  onClose: () => void
  t: Translate
  fmtUSD: (value: unknown) => string
  fmtKHR: (value: unknown) => string
  canViewCosts: boolean
}) {
  const { can, getPermissionTier } = useApp() as { can?: (section: string, action: string) => boolean; getPermissionTier: (key: string) => string }
  const [branches, setBranches] = useState<BranchOption[]>([])
  const [branchChoice, setBranchChoice] = useProductBranchChoice(productId)
  useEffect(() => {
    let cancelled = false
    Promise.resolve()
      .then(() => getBranches())
      .then((answer) => { if (!cancelled) setBranches(readBranchOptions(answer)) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])
  const branchIds = branchPickIds(branchChoice, branches.map((branch) => branch.id)).join(',')
  const data = useStockRecords({ productId, createdAt, open: true, branchIds, history: !!can?.('products', 'history'), audit: getPermissionTier('audit_log') === 'full' })
  const value = t('stock_records')
  const heading = value && value !== 'stock_records' ? value : 'Stock records'
  return (
    // The count stands before the name, so a long name cannot push it out of sight.
    <Modal title={`${heading}${data.loading || !data.count ? '' : ` (${data.countLabel})`}${subject ? ` · ${subject}` : ''}`} onClose={onClose} size="lg" layer="nested" keyboard unsavedChanges="read-only" headerExtra={<BranchPick branches={branches} value={branchChoice} onChange={setBranchChoice} t={t} />}>
      <StockRecordsList data={data} onLeave={onLeave} t={t} fmtUSD={fmtUSD} fmtKHR={fmtKHR} canViewCosts={canViewCosts} />
    </Modal>
  )
}
