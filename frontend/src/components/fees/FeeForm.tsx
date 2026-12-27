import Sentences from '../shared/Sentences.tsx'
import { useEffect, useRef, useState } from 'react'
import { useApp as useAppHook } from '../../AppContext.tsx'
import { registerDirtyWork } from '../../utils/dirtyWork.ts'
import { useFormDirty } from '../../utils/formDirty.ts'
import {
  clearWorkDraft,
  flushPendingWorkDraft,
  readWorkDraft,
  scheduleWorkDraftWrite,
} from '../../utils/workDrafts.ts'
import { isDraftAuthorityCurrent, type DraftAuthority } from '../../utils/draftAuthority.ts'
import { useFrozenDraftAuthority } from '../../utils/useFrozenDraftAuthority.ts'
import DraftAuthorityNotice from '../shared/DraftAuthorityNotice.ts'
import { parseServerTimestampMs } from '../../utils/formatters.ts'
import { useModalClose } from '../shared/modalCloseContext.ts'
import AppSelect from '../shared/AppSelect.tsx'
import { useConfirmDialog } from '../shared/useConfirmDialog.tsx'
import SearchInput from '../shared/SearchInput.tsx'
import DateEntryInput from '../shared/DateEntryInput.tsx'
import { INVALID_INPUT_CLASS, RequiredMark } from '../shared/fieldMarks.tsx'
import { nativeChangeAmounts, roundMoney2 } from '../../utils/moneyPrecision.ts'
import { FEE_TYPE_NAME_MAX_CHARS } from '../../utils/feeTypeName.ts'
import {
  discardPendingFeeCreate,
  feeTypeChoices,
  feeTypeIsChoosable,
  getFeeLabels,
  getFeeTypes,
  getPendingFeeCreate,
  type FeeCreateBody,
  type FeeLabelSuggestion,
  type FeeRecord,
  type FeeType,
  type FeeTypeEntry,
  type PendingFeeCreate,
} from '../../api/feesTransport.ts'
import { todayStr } from '../../utils/dateHelpers.ts'
import { branchCanSell, branchCanSellNow, branchIsActive, resolveSellingSuccessor } from '../../utils/branchRoles.ts'
import { rielCashAmountValid } from '../../utils/saleStatusResolution.ts'
import { catalogRefusalText, feeRefusalField } from './expenseCatalogErrors.ts'

// Add/edit form for a single fee record.
//
// Layout (per the "Fees UI merge" request): fee-type + label share a row,
// USD/KHR share a row (unchanged), branch + date share a row, and the
// matched-sale field is a real search-and-attach picker pinned above
// everything else (not a raw numeric id typed into a date-row cell) --
// reuses sales.ts's existing multi-field `search` query (receipt number,
// customer name/phone, product name/sku/barcode) via getSales, the same
// endpoint the Sales page's own search already calls, plus a small new
// `id` exact-match filter (routes/sales.ts) so an already-attached sale
// can be re-displayed by id when editing an existing fee.

type SaleModule = typeof import('../../api/salesTransport.ts')
let saleModulePromise: Promise<SaleModule> | null = null
function loadSaleModule(): Promise<SaleModule> {
  if (!saleModulePromise) saleModulePromise = import('../../api/salesTransport.ts')
  return saleModulePromise
}

type SaleSearchRow = {
  id: number | string
  receipt_number?: string | null
  customer_name?: string | null
  total_usd?: number | null
  created_at?: string | null
  branch_id?: number | string | null
  branch_name?: string | null
}

function formatSaleOptionLabel(sale: SaleSearchRow): string {
  const receipt = sale.receipt_number || `#${sale.id}`
  const parts = [receipt]
  if (sale.customer_name) parts.push(sale.customer_name)
  if (sale.total_usd != null) parts.push(`$${Number(sale.total_usd).toFixed(2)}`)
  return parts.join(' \u2022 ')
}

type TranslateFn = (key: string) => string | undefined
const useApp = useAppHook as unknown as () => { t: TranslateFn }

export const FEE_TYPE_OPTIONS: { value: FeeType; labelKey: string; fallback: string }[] = [
  { value: 'tax', labelKey: 'fee_type_tax', fallback: 'Tax' },
  { value: 'delivery', labelKey: 'fee_type_delivery', fallback: 'Delivery' },
  { value: 'change', labelKey: 'fee_type_change', fallback: 'Change' },
  { value: 'expense', labelKey: 'fee_type_expense', fallback: 'Expense' },
  { value: 'other', labelKey: 'fee_type_other', fallback: 'Other' },
]

/** A built-in type reads in the operator's language; a custom type is shown exactly as it was named. */
export function feeTypeDisplayName(value: string, t: (key: string) => string | undefined): string {
  const option = FEE_TYPE_OPTIONS.find((candidate) => candidate.value === value)
  return option ? (t(option.labelKey) || option.fallback) : value
}

export type FeeBranchOption = {
  id: number | string
  name: string | null
  is_active?: boolean
  role?: string | null
  successor_branch_id?: number | string | null
}

// A sale may carry an expense when the branch it was recorded at sells (by
// ROLE -- the display name is only a label) and is active, or is retired with
// an active selling successor (Old Shop -> LC Store). When the branch list could
// not be read nothing is filtered: the Worker is the authority and refuses.
export function feeSaleBranchCanCarryExpense(rows: FeeBranchOption[], saleBranchId: number | string | null | undefined): boolean {
  if (saleBranchId == null) return false
  if (!rows.length) return true
  const row = rows.find((candidate) => Number(candidate.id) === Number(saleBranchId))
  return !!row && branchCanSell(row) && resolveSellingSuccessor(rows, row.id) !== null
}

// Labels are reusable tags, not prose -- the same 6-word/60-char cap the
// server enforces (routes/fees.ts's normalizeFeeLabel), clamped live here
// so a whole sentence can't even be typed. Khmer has no spaces, so the
// char cap is what bounds an unspaced Khmer label.
export const FEE_LABEL_MAX_WORDS = 6
export const FEE_LABEL_MAX_CHARS = 60

export function clampFeeLabel(value: string): string {
  // Only the leading edge is trimmed while typing -- a trailing space is a
  // word in progress, and collapsing it would make the space key look dead.
  const str = value.replace(/^\s+/, '')
  const words = str.split(/(\s+)/) // keep separators so spacing is preserved
  let count = 0
  let out = ''
  for (const part of words) {
    if (/^\s+$/.test(part)) { out += count >= FEE_LABEL_MAX_WORDS ? '' : part; continue }
    if (!part) continue
    if (count >= FEE_LABEL_MAX_WORDS) break
    out += part
    count += 1
  }
  return out.slice(0, FEE_LABEL_MAX_CHARS)
}

export function feeLabelWordCount(value: string): number {
  const str = value.trim()
  return str ? str.split(/\s+/).length : 0
}

// Lazy-loaded the same way Products.tsx/NewSupplierReturnModal.tsx pull
// branchTransport -- this form only needs the list once per mount, not
// bundled into the main chunk.
type BranchModule = typeof import('../../api/branchTransport.ts')
let branchModulePromise: Promise<BranchModule> | null = null
function loadBranchModule(): Promise<BranchModule> {
  if (!branchModulePromise) branchModulePromise = import('../../api/branchTransport.ts')
  return branchModulePromise
}

export type FeeFormState = {
  fee_type: FeeType
  label: string
  amount_usd: string
  amount_khr: string
  fee_date: string
  sale_id: string
  branch_id: string
  notes: string
}


export function feeToFormState(fee?: FeeRecord | null): FeeFormState {
  return {
    fee_type: fee?.fee_type || 'other',
    label: fee?.label || '',
    amount_usd: fee ? String(fee.amount_usd ?? 0) : '',
    amount_khr: fee ? String(fee.amount_khr ?? 0) : '',
    fee_date: fee?.fee_date || todayStr(),
    sale_id: fee?.sale_id != null ? String(fee.sale_id) : '',
    branch_id: fee?.branch_id != null ? String(fee.branch_id) : '',
    notes: fee?.notes || '',
  }
}

/** Physical expense denominations, not selling-price or internal cost policy.
 * Unchanged historical fields are omitted from PUT, whose absence semantics
 * preserve their stored precision. Frozen create retries never enter here. */
export function feeFormMoney(form: Pick<FeeFormState, 'amount_usd' | 'amount_khr'>, fee?: Pick<FeeRecord, 'amount_usd' | 'amount_khr'> | null) {
  try {
    const usd = form.amount_usd.trim() || '0', khr = form.amount_khr.trim() || '0'
    if (usd.startsWith('-') || khr.startsWith('-')) throw new Error('negative_amount')
    const roundedUsd = roundMoney2(usd)
    const roundedKhr = nativeChangeAmounts({ paidUsd: 0, paidKhr: khr, payableUsd: 0, exchangeRate: 1, changeExchangeRate: 1 }).changeKhr
    const unchangedUsd = !!fee && Number(usd) === fee.amount_usd
    const unchangedKhr = !!fee && Number(khr) === fee.amount_khr
    return { valid: true, amountUsd: unchangedUsd ? fee!.amount_usd : roundedUsd,
      amountKhr: unchangedKhr ? fee!.amount_khr : roundedKhr, unchangedUsd, unchangedKhr }
  } catch {
    return { valid: false, amountUsd: 0, amountKhr: 0, unchangedUsd: false, unchangedKhr: false }
  }
}

type FeeFormProps = {
  fee?: FeeRecord | null
  actorId?: number | string | null
  /** Distinct labels already used on saved fees — offered as suggestions so
   *  a recurring reason ("Boost", "ទឹកភ្លើង") is picked, not retyped. */
  labelSuggestions?: string[]
  onSave: (payload: {
    fee_money_version?: 1
    fee_type: FeeType
    label: string | null
    amount_usd?: number
    amount_khr?: number
    fee_date: string
    sale_id: number | null
    branch_id: number | null
    notes: string | null
  }) => Promise<void> | void
  onClose: () => void
  onInteractionLockChange?: (locked: boolean) => void
  conflicted?: boolean
  onReloadLatest?: () => void
  /** The account and server this form was opened under, when the hosting page
   *  froze them (so its minimize uses the same draft). Opened here otherwise. */
  draftAuthority?: DraftAuthority
}

// S4-21: the registry key for this form's unsaved work, exported so the
// modal hosting the form asks about the SAME entry the form registers.
export function feeFormWorkKey(feeId?: string | number | null): string {
  return `fee-form-${feeId ?? 'new'}`
}

export function feeFormDraftBaseKey(feeId?: string | number | null): string {
  return `fee_${feeId ?? 'new'}`
}

function restoreFeeForm(base: FeeFormState, draft?: Partial<FeeFormState> | null): FeeFormState {
  if (!draft || typeof draft !== 'object') return base
  // A custom type is any short name an administrator added; the Worker decides on save whether it is still a choice.
  const draftType = typeof draft.fee_type === 'string' ? draft.fee_type.trim() : ''
  const feeType = draftType && draftType.length <= FEE_TYPE_NAME_MAX_CHARS ? draftType as FeeType : base.fee_type
  const text = <K extends keyof FeeFormState>(key: K): FeeFormState[K] => (
    typeof draft[key] === 'string' ? draft[key] : base[key]
  ) as FeeFormState[K]
  return {
    fee_type: feeType,
    label: text('label'),
    amount_usd: text('amount_usd'),
    amount_khr: text('amount_khr'),
    fee_date: text('fee_date'),
    sale_id: text('sale_id'),
    branch_id: text('branch_id'),
    notes: text('notes'),
  }
}

export function feeCreateBodyToFormState(body: FeeCreateBody): FeeFormState {
  return {
    fee_type: body.fee_type,
    label: body.label || '',
    amount_usd: body.amount_usd ? String(body.amount_usd) : '',
    amount_khr: body.amount_khr ? String(body.amount_khr) : '',
    fee_date: body.fee_date,
    sale_id: body.sale_id == null ? '' : String(body.sale_id),
    branch_id: body.branch_id == null ? '' : String(body.branch_id),
    notes: body.notes || '',
  }
}

export function feeFormInteractionLocked(saving: boolean, pending: PendingFeeCreate | null): boolean {
  return saving || pending != null
}

export default function FeeForm({ fee, actorId, labelSuggestions = [], onSave, onClose, onInteractionLockChange, conflicted = false, onReloadLatest, draftAuthority }: FeeFormProps) {
  const { t } = useApp()
  const { askToConfirm, confirmDialog } = useConfirmDialog(t)
  // Frozen when the form opens: the draft key is never recomputed from the
  // live account and server, so a sync-server switch under an open form cannot
  // move this form's typed work (or its Save) onto the other server.
  const { authority, current: authorityCurrent, locked: authorityLocked, setRefused: setAuthorityRefused } = useFrozenDraftAuthority(feeFormDraftBaseKey(fee?.id), { adopt: draftAuthority })
  const draftKey = authority.draftKey
  const initialPendingRef = useRef<PendingFeeCreate | null>(fee ? null : getPendingFeeCreate(actorId))
  const restoredDraftRef = useRef<ReturnType<typeof readWorkDraft<Partial<FeeFormState>>> | undefined>(undefined)
  if (restoredDraftRef.current === undefined) {
    restoredDraftRef.current = readWorkDraft<Partial<FeeFormState>>(draftKey, {
      // updated_at is D1's UTC stamp with no offset: parseServerTimestampMs, never a bare Date.parse (device zone).
      notOlderThanMs: fee?.updated_at ? parseServerTimestampMs(fee.updated_at) || 0 : 0,
    })
  }
  const [form, setForm] = useState<FeeFormState>(() => initialPendingRef.current
    ? feeCreateBodyToFormState(initialPendingRef.current.body)
    : restoreFeeForm(feeToFormState(fee), restoredDraftRef.current?.data))
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  const [pendingCreate, setPendingCreate] = useState<PendingFeeCreate | null>(initialPendingRef.current)
  const interactionLocked = feeFormInteractionLocked(saving, pendingCreate)
  useEffect(() => {
    onInteractionLockChange?.(interactionLocked)
    return () => onInteractionLockChange?.(false)
  }, [interactionLocked, onInteractionLockChange])
  // One declaration; the ✕ above, the navigation guard, beforeunload, the
  // sidebar dot and the update gate all read it. Latched off on a real
  // save so closing after saving never prompts.
  const { dirty } = useFormDirty(form, String(fee?.id ?? 'new'))
  const savedRef = useRef(false)
  const dirtyRef = useRef(false)
  dirtyRef.current = (dirty || !!restoredDraftRef.current || !!pendingCreate) && !savedRef.current
  const requestClose = useModalClose(onClose)
  useEffect(() => registerDirtyWork({
    key: feeFormWorkKey(fee?.id),
    pageId: 'sales',
    label: `${t('expense') || 'Expense'}${form.label ? ` — ${form.label}` : ''}`,
    isDirty: () => dirtyRef.current,
    discard: () => clearWorkDraft(draftKey),
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [draftKey, fee?.id])
  useEffect(() => () => { flushPendingWorkDraft(draftKey) }, [draftKey])
  useEffect(() => {
    if (!dirtyRef.current || !isDraftAuthorityCurrent(authority)) return
    // No cancel on cleanup: an edit still pending when the server switches
    // must land under the original key, not be dropped by the next render.
    scheduleWorkDraftWrite(draftKey, form)
  }, [authority, draftKey, form])
  const [touched, setTouched] = useState(false)
  const [branches, setBranches] = useState<FeeBranchOption[]>([])
  // Every branch the directory returned, retired ones included (a sale at Old Shop still links).
  const allBranchesRef = useRef<FeeBranchOption[]>([])
  const [directory, setDirectory] = useState<FeeBranchOption[]>([])
  // Saved labels from the server (every distinct label ever used, with its
  // dominant fee type) -- the page-derived `labelSuggestions` prop stays as
  // the instant seed / offline fallback until this arrives.
  const [savedLabels, setSavedLabels] = useState<FeeLabelSuggestion[] | null>(null)
  // The type choices: the five built-in ones plus the custom types an administrator added (archived ones are left out).
  const [feeTypes, setFeeTypes] = useState<FeeTypeEntry[] | null>(null)

  useEffect(() => {
    let cancelled = false
    getFeeLabels()
      .then((result) => { if (!cancelled && Array.isArray(result?.labels)) setSavedLabels(result.labels) })
      .catch(() => { /* datalist just keeps the page-derived seed */ })
    getFeeTypes()
      .then((result) => { if (!cancelled && Array.isArray(result?.types)) setFeeTypes(result.types) })
      .catch(() => { /* the picker keeps the built-in types */ })
    return () => { cancelled = true }
  }, [])

  // Matched-sale search-and-attach state. `selectedSale` is the row shown
  // once a sale is picked (or, on edit, once the already-set sale_id has
  // been resolved back to a display row); `saleQuery`/`saleResults` drive
  // the dropdown while actively searching.
  const [selectedSale, setSelectedSale] = useState<SaleSearchRow | null>(null)
  const [saleQuery, setSaleQuery] = useState('')
  const [saleResults, setSaleResults] = useState<SaleSearchRow[]>([])
  const [saleSearching, setSaleSearching] = useState(false)
  const [saleDropdownOpen, setSaleDropdownOpen] = useState(false)
  const [saleResolving, setSaleResolving] = useState(false)
  const saleSearchSeq = useRef(0)

  // Resolve the current sale_id to a real display row. This uses form state,
  // rather than only the server prop, so a restored add/edit draft displays
  // the linked sale it will submit.
  // (receipt number / customer / total) instead of just showing a bare
  // number -- uses the new `id` exact-match filter on GET /api/sales.
  useEffect(() => {
    let cancelled = false
    const saleId = form.sale_id.trim()
    if (!saleId || String(selectedSale?.id || '') === saleId) return
    setSelectedSale(null)
    setSaleResolving(true)
    loadSaleModule()
      .then((mod) => mod.getSales({ id: String(saleId), limit: 1 }))
      .then((result) => {
        if (cancelled) return
        const rows = (Array.isArray(result) ? result : (result as { sales?: unknown[] })?.sales || []) as SaleSearchRow[]
        if (rows[0]) setSelectedSale(rows[0])
      })
      .catch(() => {
        // Resolution is cosmetic (nicer label) -- if it fails, the raw
        // sale_id is still saved and submitted correctly on save; just
        // nothing pretty to show while editing.
      })
      .finally(() => { if (!cancelled) setSaleResolving(false) })
    return () => { cancelled = true }
  }, [form.sale_id, selectedSale?.id])

  // Debounced as-you-type sale search, same 300ms pattern other
  // search-as-you-type pickers in this app use.
  useEffect(() => {
    const query = saleQuery.trim()
    if (!query) { setSaleResults([]); setSaleSearching(false); return }
    const seq = ++saleSearchSeq.current
    setSaleSearching(true)
    const timer = setTimeout(() => {
      loadSaleModule()
        .then((mod) => mod.getSales({ search: query, limit: 8 }))
        .then((result) => {
          if (saleSearchSeq.current !== seq) return
          const rows = (Array.isArray(result) ? result : (result as { sales?: unknown[] })?.sales || []) as SaleSearchRow[]
          setSaleResults(rows.filter((sale) => feeSaleBranchCanCarryExpense(allBranchesRef.current, sale.branch_id)))
        })
        .catch(() => { if (saleSearchSeq.current === seq) setSaleResults([]) })
        .finally(() => { if (saleSearchSeq.current === seq) setSaleSearching(false) })
    }, 300)
    return () => clearTimeout(timer)
  }, [saleQuery])

  const pickSale = (sale: SaleSearchRow) => {
    setSelectedSale(sale)
    set('sale_id', String(sale.id))
    if (sale.branch_id != null) set('branch_id', String(sale.branch_id))
    setSaleQuery('')
    setSaleResults([])
    setSaleDropdownOpen(false)
  }

  const clearSale = () => {
    setSelectedSale(null)
    set('sale_id', '')
    setSaleQuery('')
    setSaleResults([])
  }

  useEffect(() => {
    let cancelled = false
    loadBranchModule()
      .then((mod) => mod.getBranches())
      .then((rows) => {
        if (cancelled) return
        const directory = (rows || []) as FeeBranchOption[]
        const shops = directory.filter((row) => branchCanSellNow(row))
        allBranchesRef.current = directory
        setDirectory(directory)
        setBranches(shops)
        if (!fee && shops.length === 1) {
          setForm((current) => current.branch_id ? current : { ...current, branch_id: String(shops[0].id) })
        }
      })
      .catch(() => {
        // The Worker remains the authority and refuses a save without the
        // active Shop. Keep the form open if the lookup fails.
        if (!cancelled) { setBranches([]); allBranchesRef.current = [] }
      })
    return () => { cancelled = true }
  }, [])

  const set = <K extends keyof FeeFormState>(key: K, value: FeeFormState[K]) => {
    if (interactionLocked) return
    setForm((prev) => ({ ...prev, [key]: value }))
  }

  const money = feeFormMoney(form, fee)
  const { amountUsd, amountKhr } = money
  // At least one currency amount must be a real, positive number -- a
  // fee with both amounts at 0 isn't a meaningful record.
  const amountsInvalid = !money.valid || (amountUsd <= 0 && amountKhr <= 0)
  // An expense is paid out of the drawer: riel in whole 100៛ notes (owner, 27 Oct 2026), asked of the whole-riel amount the
  // Worker stores (fees.ts feeMoney, then the same rule). A stored amount left unchanged is kept.
  const rielCashInvalid = money.valid && !money.unchangedKhr && !rielCashAmountValid(amountKhr)
  const dateInvalid = !form.fee_date.trim()
  // Unreadable text in the date box leaves the last good date in the form, so it has its own flag; the ref is read by a Save
  // that the same key press or tap started.
  const [dateUnreadable, setDateUnreadable] = useState(false)
  const dateUnreadableRef = useRef(false)
  const dateWrong = touched && (dateInvalid || dateUnreadable)
  const showWrongField = (id: string) => {
    const field = document.getElementById(id)
    field?.focus()
    field?.scrollIntoView({ block: 'center' })
  }
  // A refusal of the server about one field stays at that field until its value changes.
  const [refused, setRefused] = useState<{ field: 'fee_type' | 'label'; value: string; text: string } | null>(null)
  const refusalAt = (field: 'fee_type' | 'label') => (refused?.field === field && refused.value === form[field] ? refused.text : '')

  const branchOptions = (() => {
    const options: Array<{ value: string; label: string; disabled?: boolean }> = branches.map((b) => ({ value: String(b.id), label: b.name || String(b.id) }))
    // CUTOVER-LR: an expense of an old Shop sale (or an expense recorded there) shows its disabled branch greyed, never
    // as a choice; saving asks where it goes instead (the redirect float, api/branchRedirect.ts).
    const current = form.branch_id && !branches.some((b) => String(b.id) === form.branch_id)
      ? directory.find((b) => String(b.id) === form.branch_id) : undefined
    if (current && !branchIsActive(current)) {
      const name = current.name || String(current.id)
      options.push({ value: String(current.id), label: (t('branch_redirect_disabled_option') || '{branch} (disabled)').split('{branch}').join(name), disabled: true })
    }
    return [{ value: '', label: t('select_branch') || 'Select Shop' }, ...options]
  })()

  const handleSave = async () => {
    if (savingRef.current) return
    if (!isDraftAuthorityCurrent(authority)) { setAuthorityRefused(true); return }
    setTouched(true)
    // The first wrong field in the form's own order.
    if (!pendingCreate && amountsInvalid) return showWrongField('fee-amount-usd')
    if (!pendingCreate && rielCashInvalid) return showWrongField('fee-amount-khr')
    if (!pendingCreate && (dateInvalid || dateUnreadableRef.current || !form.branch_id.trim())) {
      return showWrongField(dateInvalid || dateUnreadableRef.current ? 'fee-date' : 'fee-branch')
    }
    const saleId = form.sale_id.trim() ? Number(form.sale_id.trim()) : null
    const branchId = form.branch_id.trim() ? Number(form.branch_id.trim()) : null
    try {
      savingRef.current = true
      setSaving(true)
      await onSave(pendingCreate ? pendingCreate.body : {
        fee_money_version: 1,
        fee_type: form.fee_type,
        label: form.label.trim() || null,
        ...(!money.unchangedUsd ? { amount_usd: amountUsd } : {}),
        ...(!money.unchangedKhr ? { amount_khr: amountKhr } : {}),
        fee_date: form.fee_date,
        sale_id: Number.isFinite(saleId as number) ? saleId : null,
        branch_id: Number.isFinite(branchId as number) ? branchId : null,
        notes: form.notes.trim() || null,
      })
      // Saved for real -- latch before closing so the close below cannot
      // raise the discard prompt.
      savedRef.current = true
      dirtyRef.current = false
      restoredDraftRef.current = null
      clearWorkDraft(draftKey)
      // A save that finishes after the account or server changed belongs to
      // the original one: its draft is cleared above, but the surface now
      // belongs to whoever is signed in, so it is not closed from here.
      if (isDraftAuthorityCurrent(authority)) onClose()
      else setAuthorityRefused(true)
    } catch (error) {
      const at = feeRefusalField(error)
      if (at) setRefused({ field: at, value: form[at], text: catalogRefusalText(error, (key, fallback) => t(key) || fallback) || '' })
      if (!fee && isDraftAuthorityCurrent(authority)) {
        const pending = getPendingFeeCreate(actorId)
        setPendingCreate(pending)
        if (pending) setForm(feeCreateBodyToFormState(pending.body))
      }
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  const discardPending = () => {
    if (!pendingCreate || savingRef.current || !actorId) return
    const pending = pendingCreate
    // The shared dialog (FX-ui), never window.confirm. The discard removes
    // only this exact request id, so a late answer cannot drop a newer one.
    void askToConfirm({
      title: t('discard_retry') || 'Discard retry',
      message: t('expense_discard_retry_warning') || 'It may already be saved. Check the record first.',
      confirmLabel: t('discard_retry') || 'Discard retry',
      danger: true,
    }).then((confirmed) => {
      if (!confirmed || savingRef.current) return
      discardPendingFeeCreate(actorId, pending.client_request_id)
      setPendingCreate((current) => (current?.client_request_id === pending.client_request_id ? null : current))
    })
  }

  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault()
        void handleSave()
      }}
    >
      {conflicted ? (
        <div role="alert" data-fee-edit-conflict="" className="ui-error flex items-start justify-between gap-2">
          <span><Sentences text={(t('write_conflict_older_version') || 'Changed on another device.').replace('{entityLower}', (t('expense') || 'expense').toLowerCase())} /></span>
          {onReloadLatest ? <button type="button" disabled={saving} onClick={onReloadLatest} className="shrink-0 rounded border border-red-300 px-2 py-1 font-semibold dark:border-red-700">{t('write_conflict_reload_latest') || 'Reload latest'}</button> : null}
        </div>
      ) : null}
      {authorityLocked ? <DraftAuthorityNotice t={t} /> : null}
      {pendingCreate ? (
        <div role="alert" className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-100">
          <p className="font-semibold">{t('write_outcome_unknown_title') || 'Save outcome unknown'}</p>
          <p className="mt-1 text-xs">{t('write_outcome_unknown') || 'The previous save may already have succeeded. Retry the exact original request or discard it before making changes.'}</p>
        </div>
      ) : null}
      <fieldset disabled={interactionLocked} className="space-y-4 disabled:opacity-70">
      {/* Type + label genuinely share one row (the old comment claimed this
          while the JSX still stacked them). The label input suggests every
          label already saved on a fee, so recurring reasons are reusable
          without retyping — and a brand-new label just gets typed in. */}
      <div className="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)] gap-3">
        <div>
          <label htmlFor="fee-type" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">
            {t('fee_type') || 'Type'}<RequiredMark />
          </label>
          <AppSelect
            id="fee-type"
            value={form.fee_type}
            buttonClassName={`w-full ${refusalAt('fee_type') ? INVALID_INPUT_CLASS : ''}`}
            ariaLabel={t('fee_type') || 'Type'}
            options={feeTypeChoices(feeTypes, form.fee_type).map((opt) => ({ value: opt.value, label: feeTypeDisplayName(opt.value, t) }))}
            onChange={(value) => set('fee_type', value as FeeType)}
          />
          {refusalAt('fee_type') ? <p className="ui-error-field mt-1" role="alert" data-fee-type-error><Sentences text={refusalAt('fee_type')} /></p> : null}
          {/* A type renamed or archived since the form opened (or since a draft was saved): it stays visible, and the Worker refuses to book it. */}
          {feeTypes && form.fee_type && form.fee_type !== fee?.fee_type && !feeTypeIsChoosable(feeTypes, form.fee_type) ? (
            <p data-fee-type-gone="" role="alert" className="mt-0.5 text-[11px] leading-snug text-amber-700 dark:text-amber-400">
              <Sentences text={t('expense_type_gone_hint') || 'This type is archived or was renamed. Choose a type from the list.'} />
            </p>
          ) : null}
        </div>
        <div>
          <label htmlFor="fee-label" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">
            {t('fee_label') || 'Label'}
          </label>
          <input
            id="fee-label"
            className={`input ${refusalAt('label') ? INVALID_INPUT_CLASS : ''}`}
            aria-invalid={refusalAt('label') ? true : undefined}
            list="fee-label-suggestions"
            value={form.label}
            onChange={(event) => {
              // Clamp live to the shared label cap, and when the text lands
              // exactly on a saved label, adopt that label's dominant fee
              // type -- picking "Grab" from the list should not leave the
              // type sitting on whatever the previous entry used (real rows
              // were saved as 'expense' with delivery-company labels).
              const next = clampFeeLabel(event.target.value)
              const match = savedLabels?.find((s) => s.label.toLowerCase() === next.trim().toLowerCase())
              const adopted = match && feeTypeIsChoosable(feeTypes, match.fee_type) ? match.fee_type : null
              setForm((prev) => ({ ...prev, label: next, fee_type: adopted ?? prev.fee_type }))
            }}
            placeholder={t('fee_label_placeholder') || 'e.g. Delivery charge, Staff salary'}
            maxLength={FEE_LABEL_MAX_CHARS}
            title={t('fee_label_limit_hint') || `Short reusable tag — up to ${FEE_LABEL_MAX_WORDS} words. Details go in Notes.`}
          />
          {feeLabelWordCount(form.label) >= FEE_LABEL_MAX_WORDS - 1 ? (
            <p className="mt-0.5 text-right text-[11px] text-gray-400">
              {feeLabelWordCount(form.label)}/{FEE_LABEL_MAX_WORDS}
            </p>
          ) : null}
          {refusalAt('label') ? <p className="ui-error-field mt-1" role="alert" data-fee-label-error><Sentences text={refusalAt('label')} /></p> : null}
          <datalist id="fee-label-suggestions">
            {(savedLabels?.length
              ? savedLabels.map((s) => s.label)
              : labelSuggestions
            ).map((label) => <option key={label} value={label} />)}
          </datalist>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div>
          <label htmlFor="fee-amount-usd" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">
            {t('amount_usd') || 'Amount (USD)'}<RequiredMark show={!form.amount_khr.trim()} />
          </label>
          <input
            id="fee-amount-usd"
            className={`input ${touched && amountsInvalid ? INVALID_INPUT_CLASS : ''}`}
            aria-required={!form.amount_khr.trim() || undefined}
            aria-invalid={(touched && amountsInvalid) || undefined}
            type="number"
            min="0"
            step="any"
            inputMode="decimal"
            value={form.amount_usd}
            onChange={(event) => set('amount_usd', event.target.value)}
            onBlur={() => setTouched(true)}
            placeholder="0.00"
          />
        </div>
        <div>
          <label htmlFor="fee-amount-khr" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">
            {t('amount_khr') || 'Amount (KHR)'}<RequiredMark show={!form.amount_usd.trim()} />
          </label>
          <input
            id="fee-amount-khr"
            className={`input ${rielCashInvalid || (touched && amountsInvalid) ? INVALID_INPUT_CLASS : ''}`}
            aria-required={!form.amount_usd.trim() || undefined}
            type="number"
            min="0"
            step="any"
            inputMode="decimal"
            value={form.amount_khr}
            onChange={(event) => set('amount_khr', event.target.value)}
            onBlur={() => setTouched(true)}
            placeholder="0"
            aria-invalid={rielCashInvalid || (touched && amountsInvalid) || undefined}
          />
          {rielCashInvalid ? <p className="ui-error-field mt-1" role="alert" data-riel-cash-error>{t('riel_cash_not_hundreds') || 'Cash riel must be whole 100៛ notes.'}</p> : null}
        </div>
      </div>
      {touched && amountsInvalid ? (
        <p className="-mt-2 text-xs text-red-500">
          {t('fee_amount_required') || 'Enter an amount in USD or KHR.'}
        </p>
      ) : null}

      <div>
        <label htmlFor="fee-sale-search" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">
          {t('fee_matched_sale_id') || 'Linked sale'}
        </label>
        {selectedSale ? (
          <div className="flex min-h-11 items-center justify-between gap-3 rounded-lg border border-emerald-300 bg-emerald-50 px-3 py-2 text-sm dark:border-emerald-700 dark:bg-emerald-950/30">
            <div className="min-w-0">
              <div className="detail-scroll-text font-semibold text-emerald-900 dark:text-emerald-100">{formatSaleOptionLabel(selectedSale)}</div>
              <div className="text-xs text-emerald-700 dark:text-emerald-300">Sale ID #{selectedSale.id}{selectedSale.branch_name ? ` · ${selectedSale.branch_name}` : ''}</div>
            </div>
            <button
              type="button"
              className="min-h-11 shrink-0 rounded-lg px-3 text-sm font-medium text-emerald-800 hover:bg-emerald-100 dark:text-emerald-200 dark:hover:bg-emerald-900/40"
              onClick={clearSale}
            >
              {t('remove') || 'Remove'}
            </button>
          </div>
        ) : (
          <div className="relative">
            <SearchInput
              id="fee-sale-search"
              value={saleQuery}
              onChange={(value) => { setSaleQuery(value); setSaleDropdownOpen(true) }}
              onFocus={() => setSaleDropdownOpen(true)}
              onBlur={() => window.setTimeout(() => setSaleDropdownOpen(false), 120)}
              placeholder={t('fee_sale_search_placeholder') || 'Search receipt, customer, phone, product, SKU or barcode'}
              ariaLabel={t('fee_sale_search_placeholder') || 'Search for a sale to link'}
              className="w-full"
            />
            {saleDropdownOpen && saleQuery.trim() ? (
              <div className="absolute z-30 mt-1 max-h-56 w-full overflow-y-auto rounded-lg border border-gray-200 bg-white p-1 shadow-xl dark:border-gray-700 dark:bg-gray-900" role="listbox">
                {saleSearching || saleResolving ? (
                  <div className="px-3 py-2 text-sm text-gray-500">{t('loading') || 'Loading...'}</div>
                ) : saleResults.length ? saleResults.map((sale) => (
                  <button
                    key={sale.id}
                    type="button"
                    role="option"
                    aria-selected="false"
                    className="min-h-11 w-full rounded-md px-3 py-2 text-left text-sm hover:bg-gray-100 dark:hover:bg-gray-800"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => pickSale(sale)}
                  >
                    <span className="block font-medium">{formatSaleOptionLabel(sale)}</span>
                    <span className="block text-xs text-gray-500">Sale ID #{sale.id}{sale.branch_name ? ` · ${sale.branch_name}` : ''}</span>
                  </button>
                )) : (
                  <div className="px-3 py-2 text-sm text-gray-500">{t('no_results') || 'No Shop sales found'}</div>
                )}
              </div>
            ) : null}
          </div>
        )}
      </div>

      <div>
        <label htmlFor="fee-date" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">
          {t('fee_date') || 'Date'}<RequiredMark />
        </label>
        <DateEntryInput
          id="fee-date"
          className={dateWrong ? INVALID_INPUT_CLASS : ''}
          t={t}
          ariaLabel={t('fee_date') || 'Date'}
          value={form.fee_date}
          onChange={(iso) => { set('fee_date', iso); setTouched(true) }}
          onInvalidChange={(invalid) => {
            dateUnreadableRef.current = invalid
            setDateUnreadable(invalid)
            if (invalid) setTouched(true)
          }}
        />
        {dateWrong ? <p className="ui-error-field mt-1" role="alert" data-fee-date-error>{t('date_entry_invalid') || 'Enter the date as dd/mm/yyyy (day first).'}</p> : null}
      </div>

      <div>
        <label htmlFor="fee-branch" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">
          {t('branch') || 'Shop'}<RequiredMark />
        </label>
        <AppSelect
          id="fee-branch"
          value={form.branch_id}
          buttonClassName={`w-full ${touched && !form.branch_id.trim() ? INVALID_INPUT_CLASS : ''}`}
          ariaLabel={t('branch') || 'Branch'}
          options={branchOptions}
          onChange={(value) => set('branch_id', value as string)}
        />
        {touched && !form.branch_id.trim() ? (
          <p className="mt-1 text-xs text-red-500">{t('select_branch') || 'Select the Shop branch.'}</p>
        ) : null}
      </div>

      <div>
        <label htmlFor="fee-notes" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">
          {t('notes') || 'Notes'}
        </label>
        <textarea
          id="fee-notes"
          className="input resize-none"
          rows={2}
          value={form.notes}
          onChange={(event) => set('notes', event.target.value)}
          placeholder={t('notes_placeholder') || 'Any notes...'}
          maxLength={2000}
        />
      </div>
      </fieldset>

      {/* Sticky footer: pinned to the bottom of Modal.tsx's scrollable area
          (.modal-scroll) so Save/Cancel stay reachable without scrolling to
          the end of the form on small screens. -mx-5 -mb-5 cancels the
          modal's own p-5 padding so the bar spans full width and sits flush
          against the bottom edge; px-5 pb-5 pt-4 puts it back inside the bar. */}
      <div className="sticky bottom-0 -mx-5 -mb-5 flex gap-3 border-t border-gray-200 bg-white px-5 pb-5 pt-4 dark:border-gray-700 dark:bg-gray-800">
        <button className="btn-primary flex-1" type="submit" disabled={saving || !authorityCurrent}>
          {saving
            ? (t('saving') || 'Saving...')
            : pendingCreate
              ? (t('retry_original_request') || 'Retry original request')
              : (t('save_fee') || 'Save Expense')}
        </button>
        {pendingCreate ? (
          <button className="btn-secondary" type="button" disabled={saving} onClick={discardPending}>
            {t('discard_retry') || 'Discard retry'}
          </button>
        ) : (
          /* Cancel is a dismissal: through the modal's guard, not straight
             to onClose (S4-21). */
          <button className="btn-secondary" type="button" disabled={saving} onClick={requestClose}>
            {t('cancel') || 'Cancel'}
          </button>
        )}
      </div>
      {confirmDialog}
    </form>
  )
}
