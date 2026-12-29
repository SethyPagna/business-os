import Sentences from '../shared/Sentences.tsx'
import { useEffect, useMemo, useState } from 'react'
import Merge from 'lucide-react/dist/esm/icons/merge.js'
import { ConflictIcon, CONFLICT_ICON_CLASS } from '../shared/ConflictIcon.ts'
import UserPlus from 'lucide-react/dist/esm/icons/user-plus.js'
import Loader2 from 'lucide-react/dist/esm/icons/loader-2.js'
import CheckCircle2 from 'lucide-react/dist/esm/icons/check-circle-2.js'
import Trash2 from 'lucide-react/dist/esm/icons/trash-2.js'
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.js'
import ChevronUp from 'lucide-react/dist/esm/icons/chevron-up.js'
import Search from 'lucide-react/dist/esm/icons/search.js'
import Modal from '../shared/Modal'
import AppSelect from '../shared/AppSelect'
import FilterMenu from '../shared/FilterMenu'
import { togglePick } from '../../utils/filterPicks.ts'
import PaginationControls, { TopPager } from '../shared/PaginationControls'
import { getImportJobReview, updateImportJobDecisions } from '../../api/importJobsTransport'
import {
  CONTACT_REVIEW_PAGE_SIZE,
  contactConflictWarningKinds,
  restoreContactRowDecision,
  type ContactConflictFilter as ConflictFilter,
  type ContactReviewSort as ReviewSort,
  type ContactRowChoice as RowChoice,
} from './contactImportReviewModel'
import { normalizeContactName } from '../../utils/contactName'
import ImportEmptyCells, { emptyCellsSentence, type EmptyCellsAnswer, type ImportEmptied } from '../imports/ImportEmptyCells'
import { ImportRefusedRows } from '../imports/ImportStockPlan'
import type { RefusedRows } from '../imports/importPlan.ts'

type TranslateFn = (key: string) => string | undefined
type NotifyFn = (message: string, tone?: string) => void

type RowDecision = { action?: string; field_overrides?: Record<string, unknown>; target_existing_id?: number } | null

type ContactMatchCandidate = {
  id: number
  name: string | null
  phone: string | null
  membership_number?: string | null
}

type ReviewRow = {
  rowNumber: number
  action: string
  identifier: string | null
  existingId: number | null
  message: string | null
  warnings?: Array<{ kind: string; message: string }>
  data?: Record<string, unknown>
  decision?: RowDecision
  contactMatchCandidates?: ContactMatchCandidate[]
  contactMatchTargetInvalid?: boolean
}

interface ContactImportConflictsModalProps {
  jobId: string | number
  entityLabel: string
  t?: TranslateFn
  notify: NotifyFn
  onClose: () => void
  onConfirm?: () => void | Promise<void>
  confirming?: boolean
  // Called once every conflict on this job has a resolution recorded, so
  // the caller (BackgroundImportTracker) can drop the "Resolve conflicts"
  // urgency styling without a full re-poll.
  onAllResolved?: () => void
}

// Contacts import (customers/suppliers/delivery_contacts) never creates a
// second contact sharing an existing one's exact name -- classifyContacts
// (importEngine.ts) auto-merges a name-only match into the existing record
// by default. That's the right default, but it was previously silent: the
// only way to learn it happened was reading a "row-number notation" line
// in the read-only Report modal after the fact, and there was no way at
// all to say "no, this really is a different person" short of manually
// editing the CSV and re-uploading. This modal is that missing decision
// point, reusing the same backend machinery products' own review flow
// already relies on (GET /:id/review, PATCH /:id/decisions) -- nothing
// new on the wire, just the first UI to actually drive it for contacts.
//
// Two choices per conflicting row:
//  - Merge (default, matches current behavior): leave it alone, the
//    imported row's fields fold into the existing contact.
//  - Different person: the reviewer supplies a name that isn't already
//    taken, recorded as a decision ({ action: 'force_create',
//    field_overrides: { name } }) -- classifyContacts re-matches by the
//    OVERRIDDEN name at apply time, which by construction can't collide,
//    so this can never silently create a second contact sharing a name
//    the way just flipping "force_create" alone (with the name
//    unchanged) would have.
export default function ContactImportConflictsModal({ jobId, entityLabel, t, notify, onClose, onConfirm, confirming = false, onAllResolved }: ContactImportConflictsModalProps) {
  const tr = (key: string, fallbackEn: string): string => {
    const value = typeof t === 'function' ? t(key) : null
    return value && value !== key ? value : fallbackEn
  }
  const [loading, setLoading] = useState(true)
  const [rows, setRows] = useState<ReviewRow[]>([])
  const [error, setError] = useState<string | null>(null)
  const [choices, setChoices] = useState<Record<number, RowChoice>>({})
  const [renameDrafts, setRenameDrafts] = useState<Record<number, string>>({})
  const [selectedTargets, setSelectedTargets] = useState<Record<number, number>>({})
  const [resolvedRows, setResolvedRows] = useState<Set<number>>(() => new Set())
  const [savingRow, setSavingRow] = useState<number | null>(null)
  // S4-21: every CHOICE here is applied per row by its own button, so
  // the only thing a dismissal can lose is rename text typed and not
  // yet applied. That, and only that, is what raises the prompt.
  const hasTypedRenameDraft = Object.values(renameDrafts).some((value) => String(value || '').trim().length > 0)
  const [savingBulk, setSavingBulk] = useState(false)
  const [selectedRows, setSelectedRows] = useState<Set<number>>(() => new Set())
  const [expandedRows, setExpandedRows] = useState<Set<number>>(() => new Set())
  const [page, setPage] = useState(1)
  const [total, setTotal] = useState(0)
  const [unresolvedTotal, setUnresolvedTotal] = useState(0)
  const [emptied, setEmptied] = useState<ImportEmptied | null>(null)
  // Rows that are left out, and dates in the file that are not used: nothing to decide, but said before anything is written.
  const [told, setTold] = useState<{ refused?: RefusedRows; unusedDates?: RefusedRows }>({})
  // What the person pressed here; until then the answer saved before, or the one that loses nothing.
  const [pressedAnswer, setPressedAnswer] = useState<EmptyCellsAnswer | null>(null)
  const emptyAnswer = pressedAnswer ?? emptied?.answer ?? 'keep'
  const [searchDraft, setSearchDraft] = useState('')
  const [searchQuery, setSearchQuery] = useState('')
  // Several of each; none or both is All.
  const [typePicks, setTypePicks] = useState<string[]>([])
  const conflictFilter: ConflictFilter = typePicks.length === 1 ? typePicks[0] as ConflictFilter : 'all'
  const [sort, setSort] = useState<ReviewSort>('name_asc')

  useEffect(() => {
    const timeout = window.setTimeout(() => {
      setSearchQuery(searchDraft.trim())
      setPage(1)
    }, 250)
    return () => window.clearTimeout(timeout)
  }, [searchDraft])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    // Pulls BOTH conflict kinds in one paginated request -- name_match
    // (needs a real merge/different-person/delete decision, see the full
    // per-row flow below) and membership_phone_conflict (already resolved
    // safely by classifyContacts itself -- the existing customer's phone
    // is never overwritten -- so this just needs to be visible for review,
    // not decided). Previously only name_match was ever fetched, so a
    // phone conflict on an import had nowhere to show up at all short of
    // reading the raw per-row JSON.
    const warningKind = contactConflictWarningKinds(conflictFilter)
    getImportJobReview(jobId, {
      warningKind,
      page,
      pageSize: CONTACT_REVIEW_PAGE_SIZE,
      query: searchQuery || undefined,
      sort,
    })
      .then((result) => {
        if (cancelled) return
        const payload = (result || {}) as { rows?: ReviewRow[]; total?: number; page?: number; unresolvedContactConflicts?: number; emptied?: ImportEmptied | null; refused?: RefusedRows; unusedDates?: RefusedRows }
        const loadedRows = Array.isArray(payload.rows) ? payload.rows : []
        setRows(loadedRows)
        setTotal(Math.max(0, Number(payload.total) || 0))
        setUnresolvedTotal(Math.max(0, Number(payload.unresolvedContactConflicts) || 0))
        setEmptied(payload.emptied?.values ? payload.emptied : null)
        setTold({ refused: payload.refused, unusedDates: payload.unusedDates })
        // A row's decision (saved via PATCH /:id/decisions) used to only
        // ever live in local component state -- reopening this modal, or
        // BackgroundImportTracker remounting it, re-fetched the same rows
        // with no memory of what was already decided, so a "different
        // person"/delete choice that genuinely saved looked like it never
        // had. GET /:id/review now echoes each row's own decision back;
        // restore choices/resolved/rename state from that server truth
        // instead of assuming every row is fresh.
        const nextChoices: Record<number, RowChoice> = {}
        const nextDrafts: Record<number, string> = {}
        const nextTargets: Record<number, number> = {}
        const nextResolved = new Set<number>()
        for (const row of loadedRows) {
          const restored = restoreContactRowDecision(row.decision)
          if (restored.choice) nextChoices[row.rowNumber] = restored.choice
          if (restored.rename) nextDrafts[row.rowNumber] = restored.rename
          const targetId = Number(row.decision?.target_existing_id)
          if (Number.isSafeInteger(targetId) && targetId > 0) nextTargets[row.rowNumber] = targetId
          const targetRequired = row.contactMatchTargetInvalid === true || (row.contactMatchCandidates?.length || 0) > 1
          if (restored.resolved && (!targetRequired || row.decision?.action !== 'apply' || targetId > 0)) nextResolved.add(row.rowNumber)
        }
        setChoices(nextChoices)
        setRenameDrafts(nextDrafts)
        setSelectedTargets(nextTargets)
        setResolvedRows(nextResolved)
        setSelectedRows(new Set())
      })
      .catch((err) => {
        if (cancelled) return
        setError(err instanceof Error ? err.message : tr('contacts_import_conflicts_load_failed', 'Could not load name conflicts for this import'))
      })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conflictFilter, jobId, page, searchQuery, sort])

  const nameMatchWarning = (row: ReviewRow) => (row.warnings || []).find((w) => w.kind === 'name_match') || null
  const phoneConflictWarning = (row: ReviewRow) => (row.warnings || []).find((w) => w.kind === 'membership_phone_conflict') || null
  // Grouped by conflict type per row, matching how classifyContacts
  // itself distinguishes them: a row with a name_match keeps the full
  // merge/different/delete flow below (name conflicts are the only kind
  // that changes what gets written), even if it also happens to carry a
  // phone-conflict warning -- that message still shows alongside it. A
  // row with ONLY a phone conflict gets its own lighter, read-only-style
  // group underneath, since there's nothing to decide (see comment above
  // the fetch call).
  const nameConflictRows = useMemo(() => rows.filter((row) => nameMatchWarning(row)), [rows])
  const phoneOnlyConflictRows = useMemo(() => rows.filter((row) => !nameMatchWarning(row) && phoneConflictWarning(row)), [rows])

  const suggestedRename = (name: string): string => {
    const trimmed = name.trim()
    const match = /^(.*) \((\d+)\)$/.exec(trimmed)
    if (match) return `${match[1]} (${Number(match[2]) + 1})`
    return `${trimmed} (2)`
  }

  const setChoice = (rowNumber: number, choice: RowChoice, importedName: string) => {
    setChoices((current) => ({ ...current, [rowNumber]: choice }))
    if (choice === 'different' && !renameDrafts[rowNumber]) {
      setRenameDrafts((current) => ({ ...current, [rowNumber]: suggestedRename(importedName) }))
    }
  }

  const markResolved = (rowNumber: number) => {
    setResolvedRows((current) => {
      if (current.has(rowNumber)) return current
      const next = new Set(current)
      next.add(rowNumber)
      setUnresolvedTotal((count) => Math.max(0, count - 1))
      return next
    })
  }

  const saveMerge = async (row: ReviewRow) => {
    // `apply` keeps classifyContacts' safe default merge, but records that
    // the reviewer explicitly chose it. Without this durable marker a page
    // change/reopen made a completed row look unresolved again.
    const candidates = row.contactMatchCandidates || []
    const selectedTargetId = selectedTargets[row.rowNumber]
      || (candidates.length === 1 ? Number(candidates[0].id) : Number(row.existingId))
    if (!Number.isSafeInteger(selectedTargetId) || selectedTargetId <= 0) {
      notify(tr('contacts_import_conflict_target_required', 'Choose the exact existing contact before saving this merge'), 'error')
      return
    }
    setSavingRow(row.rowNumber)
    try {
      await updateImportJobDecisions(jobId, {
        [String(row.rowNumber)]: { action: 'apply', target_existing_id: selectedTargetId },
      })
      markResolved(row.rowNumber)
      notify(tr('contacts_import_conflict_merge_saved', 'Saved -- this row will merge into the existing contact'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : tr('contacts_import_conflict_save_failed', 'Could not save this decision'), 'error')
    } finally {
      setSavingRow(null)
    }
  }

  const saveDifferentPerson = async (row: ReviewRow) => {
    const newName = (renameDrafts[row.rowNumber] || '').trim()
    if (!newName) {
      notify(tr('contacts_import_conflict_name_required', 'Enter a name for this contact before saving'), 'error')
      return
    }
    const existingNames = new Set(rows.map((r) => normalizeContactName(r.data?.name)).filter(Boolean))
    if (existingNames.has(normalizeContactName(newName)) && normalizeContactName(newName) !== normalizeContactName(row.data?.name)) {
      // Only a soft heads-up against colliding with another row already
      // queued in this same review list -- the real, authoritative check
      // (against the live database, including this row's own new
      // classification) happens again server-side when the job applies.
      notify(tr('contacts_import_conflict_name_collides', 'Another row in this import is already using that name -- pick a different one'), 'error')
      return
    }
    setSavingRow(row.rowNumber)
    try {
      await updateImportJobDecisions(jobId, {
        [String(row.rowNumber)]: { action: 'force_create', field_overrides: { name: newName } },
      })
      markResolved(row.rowNumber)
      notify(tr('contacts_import_conflict_saved', 'Saved -- will import as a new, separate contact'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : tr('contacts_import_conflict_save_failed', 'Could not save this decision'), 'error')
    } finally {
      setSavingRow(null)
    }
  }

  const saveDelete = async (row: ReviewRow) => {
    setSavingRow(row.rowNumber)
    try {
      await updateImportJobDecisions(jobId, {
        [String(row.rowNumber)]: { action: 'skip' },
      })
      markResolved(row.rowNumber)
      notify(tr('contacts_import_conflict_deleted', 'Saved -- this row will be skipped, nothing will be imported for it'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : tr('contacts_import_conflict_save_failed', 'Could not save this decision'), 'error')
    } finally {
      setSavingRow(null)
    }
  }

  const handleSave = (row: ReviewRow) => {
    const choice = choices[row.rowNumber] || 'merge'
    if (choice === 'different') void saveDifferentPerson(row)
    else if (choice === 'delete') void saveDelete(row)
    else void saveMerge(row)
  }

  const toggleSelected = (rowNumber: number) => {
    setSelectedRows((current) => {
      const next = new Set(current)
      if (next.has(rowNumber)) next.delete(rowNumber)
      else next.add(rowNumber)
      return next
    })
  }

  const toggleExpanded = (rowNumber: number) => {
    setExpandedRows((current) => {
      const next = new Set(current)
      if (next.has(rowNumber)) next.delete(rowNumber)
      else next.add(rowNumber)
      return next
    })
  }

  // Bulk select/merge/delete/different only ever operate on name
  // conflicts -- phone-only rows have a single "Acknowledge" action (see
  // acknowledgePhoneConflict below), not a decision to bulk-apply.
  const unresolvedRows = useMemo(() => nameConflictRows.filter((row) => !resolvedRows.has(row.rowNumber)), [nameConflictRows, resolvedRows])
  const allUnresolvedSelected = unresolvedRows.length > 0 && unresolvedRows.every((row) => selectedRows.has(row.rowNumber))

  const toggleSelectAll = () => {
    if (allUnresolvedSelected) {
      setSelectedRows(new Set())
    } else {
      setSelectedRows(new Set(unresolvedRows.map((row) => row.rowNumber)))
    }
  }

  // Phone conflicts never change what gets written (classifyContacts
  // already pins/flags safely either way), so there's nothing to send --
  // this just marks the row reviewed, same as merge does for name
  // conflicts above.
  const acknowledgePhoneConflict = async (rowNumber: number) => {
    setSavingRow(rowNumber)
    try {
      await updateImportJobDecisions(jobId, {
        [String(rowNumber)]: { action: 'apply' },
      })
      markResolved(rowNumber)
      notify(tr('contacts_import_conflict_acknowledged', 'Saved -- the phone conflict was reviewed'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : tr('contacts_import_conflict_save_failed', 'Could not save this decision'), 'error')
    } finally {
      setSavingRow(null)
    }
  }

  // Every bulk action hits
  // PATCH /:id/decisions exactly once for the whole selection (it already
  // accepts a decisions map keyed by row number and merges it into
  // policy_json in one write) instead of one request per row.
  const bulkSave = async (choice: RowChoice) => {
    const targetRows = nameConflictRows.filter((row) => selectedRows.has(row.rowNumber) && !resolvedRows.has(row.rowNumber))
    if (!targetRows.length) return
    setSavingBulk(true)
    try {
      const decisions: Record<string, { action: string; field_overrides?: Record<string, unknown>; target_existing_id?: number }> = {}
      for (const row of targetRows) {
        if (choice === 'merge') {
          const candidates = row.contactMatchCandidates || []
          const targetId = selectedTargets[row.rowNumber]
            || (candidates.length === 1 ? Number(candidates[0].id) : Number(row.existingId))
          if (!Number.isSafeInteger(targetId) || targetId <= 0) {
            notify(tr('contacts_import_conflict_bulk_target_required', 'Choose an existing contact for every selected ambiguous row before merging'), 'error')
            setSavingBulk(false)
            return
          }
          decisions[String(row.rowNumber)] = { action: 'apply', target_existing_id: targetId }
        } else if (choice === 'delete') {
          decisions[String(row.rowNumber)] = { action: 'skip' }
        } else {
          const importedName = String(row.data?.name || '')
          const newName = (renameDrafts[row.rowNumber] || suggestedRename(importedName)).trim()
          decisions[String(row.rowNumber)] = { action: 'force_create', field_overrides: { name: newName } }
        }
      }
      await updateImportJobDecisions(jobId, decisions)
      setResolvedRows((current) => {
        const next = new Set(current)
        targetRows.forEach((row) => next.add(row.rowNumber))
        return next
      })
      setUnresolvedTotal((count) => Math.max(0, count - targetRows.length))
      setChoices((current) => {
        const next = { ...current }
        targetRows.forEach((row) => { next[row.rowNumber] = choice })
        return next
      })
      setSelectedRows(new Set())
      notify(
        choice === 'merge'
          ? tr('contacts_import_conflict_bulk_merged', 'Saved -- selected rows will merge into their existing contacts')
          : choice === 'delete'
          ? tr('contacts_import_conflict_bulk_deleted', 'Saved -- selected rows will be skipped')
          : tr('contacts_import_conflict_bulk_different', 'Saved -- selected rows will import as new, separate contacts'),
        'success',
      )
    } catch (err) {
      notify(err instanceof Error ? err.message : tr('contacts_import_conflict_save_failed', 'Could not save this decision'), 'error')
    } finally {
      setSavingBulk(false)
    }
  }

  const finish = async () => {
    if (emptied || resolvedRows.size) {
      setSavingBulk(true)
      try {
        // Choices made here, or in another window, change which rows are written: nothing is emptied from a list that was not shown.
        const { emptied: now } = (await getImportJobReview(jobId, { page: 1, pageSize: 1 }) || {}) as { emptied?: ImportEmptied | null }
        setEmptied(now?.values ? now : null)
        if (now && now.list !== emptied?.list && (!emptied || emptyAnswer === 'empty')) {
          notify(emptyCellsSentence(now, tr), 'info')
          return
        }
        if (now) await updateImportJobDecisions(jobId, {}, { answer: emptyAnswer, list: now.list })
      } catch (err) {
        notify(err instanceof Error ? err.message : tr('contacts_import_conflict_save_failed', 'Could not save this decision'), 'error')
        return
      } finally {
        setSavingBulk(false)
      }
    }
    if (onConfirm) void onConfirm()
    else onClose()
  }
  const noConflicts = total === 0 && !searchQuery && conflictFilter === 'all'
  const onlyToLookAt = noConflicts && Boolean(emptied || told.refused || told.unusedDates)

  const unresolvedCount = rows.filter((row) => !resolvedRows.has(row.rowNumber)).length

  useEffect(() => {
    if (!loading && total > 0 && total <= rows.length && unresolvedCount === 0) onAllResolved?.()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, total, unresolvedCount, rows.length])

  const pager = (
    <PaginationControls compact rangeAsPageSize page={page} pageSize={CONTACT_REVIEW_PAGE_SIZE} totalItems={total} label={tr('records', 'records')} t={t} onPageChange={setPage} />
  )
  return (
    <Modal title={<span className="inline-flex min-w-0 items-center gap-2"><ConflictIcon aria-hidden="true" className={`h-4 w-4 shrink-0 ${CONFLICT_ICON_CLASS}`} /><span className="min-w-0">{onlyToLookAt ? tr('import_review_title', 'Review before importing') : tr('contacts_import_conflicts_title', 'Resolve name conflicts').replace('{type}', entityLabel)}</span></span>} onClose={onClose} size="lg" draggable unsavedChanges={{ dirty: hasTypedRenameDraft }}>
      <div className="space-y-4">
        {emptied ? <ImportEmptyCells emptied={emptied} answer={emptyAnswer} onAnswer={setPressedAnswer} t={t} disabled={confirming || savingBulk} /> : null}
        <ImportRefusedRows refused={told.refused} t={t} />
        <ImportRefusedRows refused={told.unusedDates} unused t={t} />
        {onlyToLookAt ? null : (
          <p className="text-sm text-gray-500 dark:text-gray-400">
            <Sentences text={tr(
              'contacts_import_conflicts_intro',
              'Review name and phone conflicts before importing. Every action says exactly what will happen, and saved choices remain when you change pages or reopen this review.',
            )} />
          </p>
        )}

        {loading ? (
          <div className="flex items-center justify-center py-10 text-gray-500 dark:text-gray-400">
            <Loader2 className="mr-2 h-5 w-5 animate-spin" />
            {tr('loading', 'Loading...')}
          </div>
        ) : error ? (
          <div role="alert" className="ui-error my-4 text-center"><Sentences text={error} /></div>
        ) : onlyToLookAt ? null : noConflicts ? (
          <div className="flex items-center gap-2 rounded-xl border border-green-200 bg-green-50 p-4 text-sm text-green-700 dark:border-green-900/40 dark:bg-green-900/10 dark:text-green-400">
            <CheckCircle2 className="h-4 w-4" />
            {tr('contacts_import_no_conflicts', 'No name or phone conflicts on this import.')}
          </div>
        ) : (
          <>
            <div className="grid gap-2 rounded-xl border border-gray-200 bg-gray-50 p-3 sm:grid-cols-[minmax(0,1fr)_auto_auto] dark:border-zinc-700 dark:bg-zinc-800/60">
              <label className="relative block">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
                <input
                  type="search"
                  value={searchDraft}
                  onChange={(event) => setSearchDraft(event.target.value)}
                  placeholder={tr('contacts_import_conflicts_search', 'Search name, phone, email or membership number')}
                  className="w-full rounded-lg border border-gray-200 bg-white py-2 pl-8 pr-3 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                />
              </label>
              <FilterMenu
                label={tr('filters', 'Filters')}
                activeCount={Number(conflictFilter !== 'all')}
                sections={[{
                  id: 'type', label: tr('contacts_import_conflicts_filter', 'Conflict type'), multiple: true,
                  options: [
                    { id: 'all', label: tr('all', 'All'), active: !typePicks.length, onClick: () => { setTypePicks([]); setPage(1) } },
                    ...([['name', tr('contacts_import_conflicts_filter_name', 'Name conflicts')], ['phone', tr('contacts_import_conflicts_filter_phone', 'Phone conflicts')]] as const).map(([value, label]) => (
                      { id: value, label, active: typePicks.includes(value), onClick: () => { setTypePicks((current) => togglePick(current, value)); setPage(1) } }
                    )),
                  ],
                }]}
                compact
              />
              <AppSelect
                value={sort}
                onChange={(value) => { setSort(value as ReviewSort); setPage(1) }}
                ariaLabel={tr('contacts_import_conflicts_sort', 'Sort conflicts')}
                options={[
                  { value: 'name_asc', label: tr('sort_name_az', 'Name A–Z') },
                  { value: 'name_desc', label: tr('sort_name_za', 'Name Z–A') },
                  { value: 'row_asc', label: tr('sort_row_asc', 'Sheet row: first–last') },
                  { value: 'row_desc', label: tr('sort_row_desc', 'Sheet row: last–first') },
                ]}
                buttonClassName="w-full px-2.5 py-2 text-sm"
              />
              <div className="text-xs text-gray-500 sm:col-span-3 dark:text-gray-400">
                {tr('contacts_import_conflicts_results', '{count} matching conflict(s)').replace('{count}', String(total))}
              </div>
            </div>

            <div className="flex justify-center"><TopPager>{pager}</TopPager></div>
            {rows.length === 0 ? (
              <div className="rounded-xl border border-dashed border-gray-300 px-4 py-8 text-center text-sm text-gray-500 dark:border-zinc-700 dark:text-gray-400">
                {tr('contacts_import_conflicts_no_matches', 'No conflicts match this search and filter.')}
              </div>
            ) : null}

            {nameConflictRows.length > 0 ? (
              <>
                <p className="text-xs font-semibold uppercase tracking-wide text-gray-400 dark:text-gray-500">
                  {tr('contacts_import_conflicts_group_name', 'Name conflicts')}
                </p>
                <div className="flex flex-wrap items-center gap-2 rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-800/60">
                  <label className="flex items-center gap-1.5 font-medium text-gray-700 dark:text-gray-200">
                    <input type="checkbox" checked={allUnresolvedSelected} onChange={toggleSelectAll} disabled={unresolvedRows.length === 0} />
                    {tr('select_all', 'Select all')}
                  </label>
                  <span className="text-gray-400 dark:text-gray-500">
                    {selectedRows.size > 0 ? tr('contacts_import_conflicts_selected', '{count} selected').replace('{count}', String(selectedRows.size)) : ''}
                  </span>
                  <div className="ml-auto flex flex-wrap gap-2">
                    <button type="button" disabled={!selectedRows.size || savingBulk} onClick={() => void bulkSave('merge')} className="btn-secondary px-2.5 py-1 text-xs disabled:opacity-50">
                      <Merge className="mr-1 inline h-3.5 w-3.5" />
                      {tr('contacts_import_conflict_bulk_merge_action', 'Merge selected')}
                    </button>
                    <button type="button" disabled={!selectedRows.size || savingBulk} onClick={() => bulkSave('different')} className="btn-secondary px-2.5 py-1 text-xs disabled:opacity-50">
                      <UserPlus className="mr-1 inline h-3.5 w-3.5" />
                      {tr('contacts_import_conflict_bulk_different_action', 'Keep separate selected')}
                    </button>
                    <button type="button" disabled={!selectedRows.size || savingBulk} onClick={() => bulkSave('delete')} className="btn-secondary px-2.5 py-1 text-xs text-red-600 disabled:opacity-50 dark:text-red-400">
                      <Trash2 className="mr-1 inline h-3.5 w-3.5" />
                      {savingBulk ? tr('saving', 'Saving...') : tr('contacts_import_conflict_bulk_delete_action', 'Delete selected')}
                    </button>
                  </div>
                </div>

                <div className="max-h-[28rem] space-y-3 overflow-y-auto pr-1">
              {nameConflictRows.map((row) => {
                const warning = nameMatchWarning(row)
                const phoneWarning = phoneConflictWarning(row)
                const importedName = String(row.data?.name || '')
                const importedPhone = String(row.data?.phone || '')
                const isResolved = resolvedRows.has(row.rowNumber)
                const choice = choices[row.rowNumber] || 'merge'
                const isSelected = selectedRows.has(row.rowNumber)
                const isExpanded = expandedRows.has(row.rowNumber)
                const matchCandidates = row.contactMatchCandidates || []
                const detailEntries = Object.entries(row.data || {}).filter(([key]) => !key.startsWith('_'))
                return (
                  <div
                    key={row.rowNumber}
                    className={`rounded-xl border p-3 text-sm ${isResolved ? 'border-green-200 bg-green-50/60 dark:border-green-900/40 dark:bg-green-900/10' : 'border-gray-200 dark:border-zinc-700'}`}
                  >
                    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 font-medium text-gray-900 dark:text-white">
                        {!isResolved ? (
                          <input type="checkbox" checked={isSelected} onChange={() => toggleSelected(row.rowNumber)} />
                        ) : null}
                        {tr('row', 'Row')} {row.rowNumber} -- {importedName}
                        {importedPhone ? <span className="ml-1 text-xs font-normal text-gray-500 dark:text-gray-400">({importedPhone})</span> : null}
                      </div>
                      <div className="flex items-center gap-2">
                        <button type="button" onClick={() => toggleExpanded(row.rowNumber)} className="inline-flex items-center gap-1 text-xs text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200">
                          {isExpanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                          {tr('contacts_import_conflict_view_details', 'Details')}
                        </button>
                        {isResolved ? (
                          <span className="inline-flex items-center gap-1 text-xs font-semibold text-green-700 dark:text-green-400">
                            <CheckCircle2 className="h-3.5 w-3.5" /> {choice === 'delete' ? tr('deleted', 'Deleted') : tr('resolved', 'Resolved')}
                          </span>
                        ) : null}
                      </div>
                    </div>
                    <p className="mb-3 text-xs text-gray-500 dark:text-gray-400">{warning?.message || row.message}</p>
                    {phoneWarning ? (
                      <p className="-mt-2 mb-3 text-xs text-amber-600 dark:text-amber-400">{phoneWarning.message}</p>
                    ) : null}

                    {choice === 'merge' && (row.contactMatchTargetInvalid || matchCandidates.length > 1) ? (
                      <label className="mb-3 block text-xs font-medium text-gray-700 dark:text-gray-200">
                        {tr('contacts_import_conflict_choose_target', 'Choose the existing contact to merge into')}
                        <AppSelect
                          value={selectedTargets[row.rowNumber] ? String(selectedTargets[row.rowNumber]) : ''}
                          onChange={(nextValue) => {
                            const value = Number(nextValue)
                            setSelectedTargets((current) => Number.isSafeInteger(value) && value > 0
                              ? { ...current, [row.rowNumber]: value }
                              : Object.fromEntries(Object.entries(current).filter(([key]) => Number(key) !== row.rowNumber)))
                          }}
                          ariaLabel={tr('contacts_import_conflict_choose_target', 'Choose the existing contact to merge into')}
                          options={[
                            { value: '', label: tr('contacts_import_conflict_choose_target_placeholder', 'Select an existing contact...') },
                            ...matchCandidates.map((candidate) => ({
                              value: String(candidate.id),
                              label: `${candidate.name || tr('unknown', 'Unknown')} (ID ${candidate.id})${candidate.phone ? ` — ${candidate.phone}` : ''}${candidate.membership_number ? ` — ${candidate.membership_number}` : ''}`,
                            })),
                          ]}
                          buttonClassName="mt-1 w-full px-2.5 py-2 text-xs"
                        />
                      </label>
                    ) : null}

                    {isExpanded ? (
                      <div className="mb-3 grid grid-cols-2 gap-x-4 gap-y-1 rounded-lg bg-gray-50 p-2 text-xs dark:bg-zinc-800/60">
                        {detailEntries.map(([key, value]) => (
                          <div key={key} className="detail-scroll-text">
                            <span className="text-gray-400 dark:text-gray-500">{key}: </span>
                            <span className="text-gray-700 dark:text-gray-200">{String(value ?? '')}</span>
                          </div>
                        ))}
                      </div>
                    ) : null}

                    <div className="mb-2 flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => setChoice(row.rowNumber, 'merge', importedName)}
                        className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                          choice === 'merge'
                            ? 'border-blue-400 bg-blue-50 text-blue-700 dark:border-blue-700 dark:bg-blue-900/30 dark:text-blue-300'
                            : 'border-gray-200 text-gray-600 hover:bg-gray-50 dark:border-zinc-700 dark:text-gray-300 dark:hover:bg-zinc-800'
                        }`}
                      >
                        <Merge className="h-3.5 w-3.5" />
                        {tr('contacts_import_conflict_merge_action', 'Same person -- merge')}
                      </button>
                      <button
                        type="button"
                        onClick={() => setChoice(row.rowNumber, 'different', importedName)}
                        className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                          choice === 'different'
                            ? 'border-blue-400 bg-blue-50 text-blue-700 dark:border-blue-700 dark:bg-blue-900/30 dark:text-blue-300'
                            : 'border-gray-200 text-gray-600 hover:bg-gray-50 dark:border-zinc-700 dark:text-gray-300 dark:hover:bg-zinc-800'
                        }`}
                      >
                        <UserPlus className="h-3.5 w-3.5" />
                        {tr('contacts_import_conflict_different_action', 'Different person -- keep separate')}
                      </button>
                      <button
                        type="button"
                        onClick={() => setChoice(row.rowNumber, 'delete', importedName)}
                        className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                          choice === 'delete'
                            ? 'border-red-400 bg-red-50 text-red-700 dark:border-red-700 dark:bg-red-900/30 dark:text-red-300'
                            : 'border-gray-200 text-gray-600 hover:bg-gray-50 dark:border-zinc-700 dark:text-gray-300 dark:hover:bg-zinc-800'
                        }`}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        {tr('contacts_import_conflict_delete_action', "Don't import this row")}
                      </button>
                    </div>

                    {choice === 'different' ? (
                      <div className="mb-2 flex items-center gap-2">
                        <input
                          type="text"
                          value={renameDrafts[row.rowNumber] ?? suggestedRename(importedName)}
                          onChange={(e) => setRenameDrafts((current) => ({ ...current, [row.rowNumber]: e.target.value }))}
                          placeholder={tr('contacts_import_conflict_new_name_placeholder', 'New, distinct name')}
                          className="flex-1 rounded-lg border border-gray-200 px-2.5 py-1.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                        />
                      </div>
                    ) : null}

                    <button
                      type="button"
                      disabled={isResolved || savingRow === row.rowNumber}
                      onClick={() => handleSave(row)}
                      className="btn-secondary px-2.5 py-1 text-xs disabled:opacity-50"
                    >
                      {savingRow === row.rowNumber ? tr('saving', 'Saving...') : isResolved ? tr('saved', 'Saved') : tr('save', 'Save')}
                    </button>
                  </div>
                )
              })}
                </div>
              </>
            ) : null}

            {phoneOnlyConflictRows.length > 0 ? (
              <>
                <p className="text-xs font-semibold uppercase tracking-wide text-gray-400 dark:text-gray-500">
                  {tr('contacts_import_conflicts_group_phone', 'Phone conflicts')}
                </p>
                <div className="max-h-[16rem] space-y-2 overflow-y-auto pr-1">
                  {phoneOnlyConflictRows.map((row) => {
                    const warning = phoneConflictWarning(row)
                    const importedName = String(row.data?.name || '')
                    const importedPhone = String(row.data?.phone || '')
                    const isResolved = resolvedRows.has(row.rowNumber)
                    return (
                      <div
                        key={row.rowNumber}
                        className={`rounded-xl border p-3 text-sm ${isResolved ? 'border-green-200 bg-green-50/60 dark:border-green-900/40 dark:bg-green-900/10' : 'border-gray-200 dark:border-zinc-700'}`}
                      >
                        <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                          <div className="font-medium text-gray-900 dark:text-white">
                            {tr('row', 'Row')} {row.rowNumber} -- {importedName}
                            {importedPhone ? <span className="ml-1 text-xs font-normal text-gray-500 dark:text-gray-400">({importedPhone})</span> : null}
                          </div>
                          {isResolved ? (
                            <span className="inline-flex items-center gap-1 text-xs font-semibold text-green-700 dark:text-green-400">
                              <CheckCircle2 className="h-3.5 w-3.5" /> {tr('acknowledged', 'Acknowledged')}
                            </span>
                          ) : (
                            <button
                              type="button"
                              onClick={() => void acknowledgePhoneConflict(row.rowNumber)}
                              disabled={savingRow === row.rowNumber}
                              className="btn-secondary px-2.5 py-1 text-xs"
                            >
                              {savingRow === row.rowNumber ? tr('saving', 'Saving...') : tr('contacts_import_conflict_acknowledge_action', 'Acknowledge')}
                            </button>
                          )}
                        </div>
                        <p className="text-xs text-gray-500 dark:text-gray-400">{warning?.message || row.message}</p>
                      </div>
                    )
                  })}
                </div>
              </>
            ) : null}

            <div className="flex justify-center">{pager}</div>
          </>
        )}

        <div className="flex items-center justify-between gap-2 border-t border-gray-100 pt-3 dark:border-zinc-800">
          <span className="text-xs text-gray-500 dark:text-gray-400">
            {noConflicts ? '' : onConfirm
              ? tr('contacts_import_conflicts_remaining_all', '{count} unresolved in this import').replace('{count}', String(unresolvedTotal))
              : rows.length > 0
                ? tr('contacts_import_conflicts_remaining_page', '{count} unresolved on this page').replace('{count}', String(unresolvedCount))
                : ''}
          </span>
          <div className="flex gap-2">
            <button
              type="button"
              className="btn-primary px-3 py-1.5 text-sm"
              disabled={confirming || savingBulk || savingRow !== null || Boolean(onConfirm && (loading || unresolvedTotal > 0))}
              onClick={() => void finish()}
            >
              {onConfirm
                ? confirming ? tr('approving', 'Approving...') : tr('contacts_import_confirm_apply', 'Confirm & import')
                : tr('done', 'Done')}
            </button>
          </div>
        </div>
      </div>
    </Modal>
  )
}
