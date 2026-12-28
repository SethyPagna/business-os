import Sentences from '../shared/Sentences.tsx'
import { INVALID_INPUT_CLASS, RequiredMark } from '../shared/fieldMarks.tsx'
import { Suspense, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ButtonHTMLAttributes, ComponentType, ReactNode } from 'react'
import { lazyRetry } from '../../utils/lazyImport.ts'
import { startVisibleInterval, visibleTimeout } from '../../utils/visibilityPolling.ts'
import { fmtDateTime24, fmtDayFirst } from '../../utils/formatters.ts'
import ArchiveRestore from 'lucide-react/dist/esm/icons/archive-restore.js'
import CheckCircle2 from 'lucide-react/dist/esm/icons/check-circle-2.js'
import Cloud from 'lucide-react/dist/esm/icons/cloud.js'
import Download from 'lucide-react/dist/esm/icons/download.js'
import FolderInput from 'lucide-react/dist/esm/icons/folder-input.js'
import FolderOutput from 'lucide-react/dist/esm/icons/folder-output.js'
import HardDriveDownload from 'lucide-react/dist/esm/icons/hard-drive-download.js'
import Link2 from 'lucide-react/dist/esm/icons/link-2.js'
import Link2Off from 'lucide-react/dist/esm/icons/link-2-off.js'
import RefreshCw from 'lucide-react/dist/esm/icons/refresh-cw.js'
import RotateCcw from 'lucide-react/dist/esm/icons/rotate-ccw.js'
import Trash2 from 'lucide-react/dist/esm/icons/trash-2.js'
import ShieldAlert from 'lucide-react/dist/esm/icons/shield-alert.js'
import Unlock from 'lucide-react/dist/esm/icons/unlock.js'
import Layers from 'lucide-react/dist/esm/icons/layers.js'
import { isBrokenLocalizedString as isBrokenLocalizedStringHook, useApp as useAppHook } from '../../AppContext.tsx'
import { useActionHistory } from '../../utils/actionHistory.ts'
import { isStandaloneDisplayMode } from '../../utils/standaloneDisplay.ts'
import { isAdminControlUser } from '../../utils/permissions.ts'
import { useIsPageActive } from '../shared/pageActivity'
import {
  beginTrackedRequest,
  invalidateTrackedRequest,
  isTrackedRequestCurrent,
  withLoaderTimeout,
} from '../../utils/loaders.ts'
import PageHeader from '../shared/PageHeader'
import { useConfirmDialog } from '../shared/useConfirmDialog.tsx'
import ActionHistoryBar from '../shared/ActionHistoryBar'
import SectionSwitcher from '../shared/SectionSwitcher'
import { resolveBackupSection } from '../../utils/productPlan.ts'
import LoadingWatchdog from '../shared/LoadingWatchdog'
import DriveCopyChoice, { driveCopiesToChoose, driveCopyReadyText, type DriveCopy } from './DriveCopyChoice.tsx'
import { BACKUP_RESTORE_UI_TIMEOUT_MS, clearBackupMaintenance, getBackupMaintenance, isRestoreAuditNotRecordedError, isRestoreAuditNotRecordedState, type RestoreMaintenanceState } from '../../api/systemJobs.ts'

type TranslateFn = (key: string) => string
type NotifyFn = (message: string, type?: string) => void
type BackupSectionId = 'all' | 'doctor' | 'export' | 'restore' | 'drive' | 'maintenance'
type BackupAction = '' | 'folder-export' | 'folder-import' | 'cancel' | 'save' | 'connect' | 'sync' | 'stage-restore' | 'disconnect' | 'forget' | 'quick' | 'deep'
type BackupTone = 'slate' | 'blue' | 'amber'
type StopFn = () => void

interface BackupButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  children: ReactNode
}

interface AppContextValue {
  t: TranslateFn
  notify: NotifyFn
  hasPermission(permission: string): boolean
  hasFeature(key: string): boolean
  user?: {
    id?: unknown
    name?: unknown
    username?: unknown
    role_code?: unknown
    permissions?: unknown
  } | null
}

interface ActionHistoryItem {
  id?: string | number
  label?: string
  status?: string
}

interface ActionHistoryUserOption {
  id: string | number
  name?: string
  username?: string
}

interface ActionHistoryValue {
  pushAction: (payload: Record<string, unknown>) => void
  undoItems?: ActionHistoryItem[]
  redoItems?: ActionHistoryItem[]
  serverItems?: ActionHistoryItem[]
  isAdmin?: boolean
  userFilter?: string
  setUserFilter?: (userId: string) => void
  userOptions?: ActionHistoryUserOption[]
  canUndo?: boolean
  canRedo?: boolean
  busy?: boolean | string
  lastUndoLabel?: string
  lastRedoLabel?: string
  undo: (id?: string | number) => void
  redo: (id?: string | number) => void
}

interface BackupJobMetrics {
  currentFile?: string
  currentTable?: string
  filesTotal?: number | string
  filesProcessed?: number | string
  currentTableTotal?: number | string
  currentTableRows?: number | string
  retryCount?: number | string
  totalBytes?: number | string
  uploadedBytes?: number | string
}

interface BackupJobResult {
  packageId?: string
  shop?: string
  localPath?: string
  objectPrefix?: string
  manifest?: unknown
  message?: string
  summary?: Record<string, number | string | undefined>
  backupKey?: string
  validation?: unknown
  manifestOnly?: boolean
  restore?: { presentBackup?: string | null }
}

interface BackupJob {
  id?: string | number
  type?: string
  status?: string
  phase?: string
  progress?: number | string
  message?: string
  error?: string
  created_at?: string
  started_at?: string
  updated_at?: string
  metrics?: BackupJobMetrics
  result?: BackupJobResult
  cancellable?: boolean
  code?: string
  files?: DriveCopy[]
}

interface QueuedJobResponse {
  job_id?: string | number
  item?: BackupJob
}

interface DoctorCheck {
  ok?: boolean
  status?: string
  message?: string
  // checks.secretEncryption only (admin-only): is APP_ENCRYPTION_KEY usable.
  configured?: boolean
  writeReadDelete?: {
    ok?: boolean
    error?: string
  }
}

interface IntegrationDoctorResult {
  checks?: Record<string, DoctorCheck | undefined>
  runtime?: Record<string, unknown>
  expectedOauth?: {
    googleLoginClient?: OauthClient
    googleDriveClient?: OauthClient
  }
}

interface OauthClient {
  name?: string
  authorizedRedirectUris?: string[]
  authorizedJavaScriptOrigins?: string[]
}

interface DriveSyncStatus {
  // false: this shop has no Google client, so Drive cannot be connected.
  configured?: boolean
  clientId?: string
  folderName?: string
  deleteMissing?: boolean
  enabled?: boolean
  syncIntervalSeconds?: number | string
  unavailable?: boolean
  cooldownUntil?: number | string
  connected?: boolean
  connectedEmail?: string
  connectedName?: string
  hasClientSecret?: boolean
  redirectUri?: string
  lastSyncedAt?: string
  lastError?: string
}

interface DriveSyncForm {
  clientId: string
  folderName: string
  deleteMissing: boolean
  enabled: boolean
  syncIntervalMinutes: number | string
}

interface BackupApi {
  getIntegrationDoctor?(options: { deep: boolean }): Promise<{ item?: IntegrationDoctorResult }>
  getSystemJob?(jobId: string | number): Promise<{ item?: BackupJob } | BackupJob>
  cancelSystemJob?(jobId: string | number, reason: string): Promise<{ item?: BackupJob } | BackupJob>
  getGoogleDriveSyncStatus?(): Promise<{ item?: DriveSyncStatus; unavailable?: boolean; cooldownUntil?: number | string }>
  saveGoogleDriveSyncPreferences?(payload: Record<string, unknown>): Promise<{ item?: DriveSyncStatus }>
  startGoogleDriveSyncOauth?(payload: Record<string, unknown>): Promise<{ url?: string }>
  queueGoogleDriveSyncNow?(): Promise<QueuedJobResponse>
  queueGoogleDriveRestoreStage?(fileId?: string): Promise<QueuedJobResponse>
  disconnectGoogleDriveSync?(): Promise<unknown>
  forgetGoogleDriveSyncCredentials?(payload: { confirm: boolean }): Promise<unknown>
  queueBackupFolderExport?(destinationDir: string): Promise<QueuedJobResponse>
  queueBackupFolderRestore?(sourceDir: string, confirmation: { currentPassword: string; withoutBackup?: boolean }): Promise<QueuedJobResponse>
}

interface JobProgressCardProps {
  job: BackupJob | null
  copy: CopyFn
  onClear: () => void
  onCancel: (job: BackupJob) => void
}

interface DoctorStatusPillProps {
  label: string
  check?: DoctorCheck
}

interface IntegrationDoctorCardProps {
  copy: CopyFn
  notify: NotifyFn
  active: boolean
  driveInPlan?: boolean
  autoBackupInPlan?: boolean
}

interface SectionChipProps {
  label: string
  value: ReactNode
  tone?: BackupTone
}

interface GoogleDriveSyncSectionProps {
  t: TranslateFn
  notify: NotifyFn
  active?: boolean
  actionHistory?: ActionHistoryValue | null
  canRestore?: boolean
  /** The Drive credentials grant: connect, disconnect, forget and the sync preferences need it (routes/compat.ts). */
  canControl?: boolean
  onRestoreStaged?: (backupKey: string) => void
  /** The staged copy cannot be restored here: say so instead of offering it. */
  onRestoreRefused?: (code: RefusedSetCode) => void
}

interface BackupOverviewProps {
  copy: CopyFn
  onSelect: (section: BackupSectionId) => void
  driveInPlan?: boolean
}

interface MaintenanceResetPanelProps {
  actionHistory?: ActionHistoryValue | null
}

interface JobWatcherHandlers {
  onUpdate?: (job: BackupJob) => void
  onComplete?: (job: BackupJob | null) => void
  onError?: (error: Error, job?: BackupJob) => void
}

interface JobWatcherOptions extends JobWatcherHandlers {
  reason?: string
  pollMs?: number
}

type CopyFn = (key: string, fallback: string, fallbackKm?: string) => string
type BackupLocalCopy = {
  km: Record<string, string>
  en?: Record<string, string>
}

const useApp = useAppHook as () => AppContextValue
const isBrokenLocalizedString = isBrokenLocalizedStringHook as (value: unknown) => boolean

function getBackupApi(): BackupApi {
  return (window as unknown as { api: BackupApi }).api
}

// Slice C (Part-77): while a restore runs -- or after one CRASHED -- the
// server holds a write-blocking maintenance flag with the restore's last
// recorded position. This banner makes that state visible (it is otherwise
// only "every save fails with a 503"), and offers the two honest exits:
// restart the restore (safe: full delete+reinsert) or force-clear, which
// accepts the half-restored state. Renders nothing while maintenance is off.
//
// One failed state is not a crash: the restore finished but its audit row could
// not be written (503 restore_audit_not_recorded). The data is restored,
// so the banner says that, and the way out is to clear maintenance and run the
// same restore again right away. It is recognised from the state itself, so it
// reads the same after a reload or a lost response. `refreshSignal` makes the
// banner re-read the state at once after a restore request.
//
// Maintenance is off nearly always, so the state is read on arrival, after a
// restore request and after a write refused with 503 (how a restore started on
// another device shows up here); the 15 s poll runs only while it is on, to
// follow its phase and notice it being cleared elsewhere.
//
/** The second confirmation: asked only after the server could not back up the present data. */
function restoreWithoutBackupQuestion(copy: CopyFn, backupKey: string) {
  return {
    title: copy('restore_without_backup', 'Restore without backup'),
    message: `${copy('restore_backup_failed', 'A backup of the present data could not be made. No data was changed.')} ${copy('restore_without_backup_confirm', 'If you go on, the present data cannot be brought back. Go on only if it is damaged or no longer needed.')}`,
    items: [{ label: copy('backup_folder', 'Folder'), value: backupKey }],
    note: copy('restore_keep_page_open', 'Keep this page open until the restore is finished.'),
    confirmLabel: copy('restore_without_backup', 'Restore without backup'),
    cancelLabel: copy('cancel', 'Cancel'),
    danger: true,
  }
}

// A restore the platform cut off never says 'failed'; the server calls it `stopped` after ten silent minutes. Both offer Run again and Clear, in
// any phase; a running one offers nothing (and the server refuses it).
function RestoreMaintenanceBanner({ copy, notify, refreshSignal, onRunAgain }: { copy: CopyFn; notify: NotifyFn; refreshSignal: number; onRunAgain?: (backupKey: string, password: string, withoutBackup?: boolean) => Promise<void> }) {
  const [state, setState] = useState<RestoreMaintenanceState>(null)
  const [clearing, setClearing] = useState(false)
  const [clearPassword, setClearPassword] = useState('')
  const [clearRefused, setClearRefused] = useState(false)
  const { askToConfirm, confirmDialog } = useConfirmDialog()
  // Same page id the GoogleDriveSyncSection below uses -- Backup renders
  // under the Settings hub.
  const pageActive = useIsPageActive('settings')
  const maintenanceOn = state != null
  const aliveRef = useRef(true)
  useEffect(() => {
    aliveRef.current = true
    return () => { aliveRef.current = false }
  }, [])
  const readMaintenance = useCallback(async () => {
    try {
      const result = await getBackupMaintenance()
      if (aliveRef.current) setState(result?.maintenance || null)
    } catch { /* transient -- keep the last known state */ }
  }, [])
  useEffect(() => {
    if (pageActive) void readMaintenance()
  }, [pageActive, readMaintenance, refreshSignal])
  useEffect(() => {
    if (!pageActive || !maintenanceOn) return undefined
    return startVisibleInterval(() => { void readMaintenance() }, 15000)
  }, [maintenanceOn, pageActive, readMaintenance])
  useEffect(() => {
    if (!pageActive || maintenanceOn) return undefined
    const onWriteRefused = (event: Event) => {
      if (Number((event as CustomEvent<{ status?: unknown }>).detail?.status) === 503) void readMaintenance()
    }
    window.addEventListener('sync:error', onWriteRefused)
    return () => window.removeEventListener('sync:error', onWriteRefused)
  }, [maintenanceOn, pageActive, readMaintenance])
  if (!state) return null
  const failed = state.phase === 'failed'
  const stopped = failed || state.stopped === true
  // It stopped while the present data was being backed up: no row was touched.
  const untouched = state.phase === 'saving'
  const clearLabel = untouched ? copy('restore_audit_pending_clear', 'Clear maintenance') : copy('restore_maintenance_clear', 'Force clear (accept half-state)')
  const auditPending = isRestoreAuditNotRecordedState(state)
  // The state's own English sentence is replaced by the translated hint below.
  const detail = auditPending ? '' : [
    state.phase ? `${copy('restore_phase', 'Phase')}: ${state.phase}` : '',
    state.table ? `${copy('restore_table', 'Table')}: ${state.table}${state.rowsDone ? ` (${state.rowsDone} rows)` : ''}` : '',
    state.startedAt ? `${copy('restore_started', 'Started')}: ${fmtDateTime24(state.startedAt)} (${state.startedBy || '?'})` : '',
    state.error ? `${copy('restore_error', 'Error')}: ${state.error}` : '',
  ].filter(Boolean).join(' · ')
  const handleClear = async () => {
    if (clearing) return
    setClearRefused(!clearPassword)
    if (!clearPassword) return notify(copy('current_password_required', 'Enter your current password to confirm. No data was changed.'), 'error')
    // Both ask before clearing; the audit-pending one shows what changes (before -> after), and is not a danger:
    // the data is already restored.
    if (!(await askToConfirm(auditPending ? {
      title: copy('restore_audit_pending_clear', 'Clear maintenance'),
      message: copy(
        'restore_audit_pending_clear_confirm',
        'Clear maintenance now? Writes open again straight away. The data is already restored; the restore is recorded when you run it again, and anything saved before you run it is replaced.',
      ),
      items: [
        { label: copy('restore_audit_pending_writes', 'Writes'), value: copy('restore_audit_pending_writes_change', 'Paused \u2192 Open') },
        { label: copy('audit_log', 'Audit Log'), value: copy('restore_audit_pending_audit_change', 'Not recorded \u2192 Recorded by the next restore') },
      ],
      confirmLabel: copy('restore_audit_pending_clear', 'Clear maintenance'),
      cancelLabel: copy('cancel', 'Cancel'),
    } : {
      title: clearLabel,
      message: untouched ? copy('restore_untouched_clear_confirm', 'Clear it now? The restore had not begun. No data was changed.') : copy(
        'restore_maintenance_clear_confirm',
        'Clear it now? The restore did not finish: part of the data is missing. Run the restore again instead if you can.',
      ),
      confirmLabel: clearLabel,
      cancelLabel: copy('cancel', 'Cancel'),
      danger: !untouched,
    }))) return
    setClearing(true)
    try {
      await clearBackupMaintenance(clearPassword).catch((error: unknown) => { throw translateStepUpRefusal(error, copy) })
      setState(null)
      notify(auditPending
        ? copy('restore_audit_pending_cleared', 'Maintenance cleared. Run the same restore again now to record it.')
        : copy('restore_maintenance_cleared', 'Maintenance cleared -- writes are open again'), 'warning')
    } catch (error) {
      notify(getErrorMessage(error, copy('unknown_error', 'Unknown error')), 'error')
    } finally {
      setClearPassword('')
      setClearing(false)
    }
  }
  const handleRunAgain = async () => {
    if (clearing || !onRunAgain || !state.backupKey) return
    if (!clearPassword) return notify(copy('current_password_required', 'Enter your current password to confirm. No data was changed.'), 'error')
    // The backup of the present data ended the last run, so running it again means going on without that backup.
    if (!(await askToConfirm(untouched ? restoreWithoutBackupQuestion(copy, state.backupKey) : {
      title: copy('restore_run_again', 'Run again'),
      message: copy('restore_run_again_confirm', 'Restore this backup again? It replaces all data with the backup.'),
      items: [{ label: copy('backup_folder', 'Folder'), value: state.backupKey }],
      note: copy('restore_keep_page_open', 'Keep this page open until the restore is finished.'),
      confirmLabel: copy('restore_run_again', 'Run again'),
      cancelLabel: copy('cancel', 'Cancel'),
    }))) return
    setClearing(true)
    try {
      await onRunAgain(state.backupKey, clearPassword, untouched)
    } finally {
      if (aliveRef.current) {
        setClearPassword('')
        setClearing(false)
        void readMaintenance()
      }
    }
  }
  return (
    <div className={`flex flex-wrap items-center gap-2 rounded-xl border px-3 py-2 text-sm ${stopped && !auditPending
      ? 'border-red-300 bg-red-50 text-red-800 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-200'
      : 'border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-900/60 dark:bg-amber-900/20 dark:text-amber-200'}`}
    >
      <ShieldAlert className="h-4 w-4 shrink-0" />
      <span className={`font-semibold leading-relaxed${auditPending ? ' min-w-0 flex-1' : ''}`}>
        <Sentences text={auditPending
          ? copy('restore_audit_pending_title', 'Restored, but not recorded in the audit log. Writes are paused.')
          : failed
            ? copy('restore_maintenance_failed', 'A restore CRASHED mid-way -- the database is read-only and half-restored')
            : stopped
              ? copy('restore_maintenance_stopped', 'The restore stopped before it finished. Nothing can be saved until you run it again or clear it.')
              : copy('restore_maintenance_running', 'Restore in progress -- the system is read-only')} />
      </span>
      {detail ? <span className="min-w-0 flex-1 truncate text-xs opacity-90" title={detail}>{detail}</span> : null}
      {stopped && !untouched && state.presentBackup ? (
        <span className="w-full text-xs">
          {copy('restore_saved_before', 'The data from before this restore is saved as:')} <span className="select-all break-all font-mono">{state.presentBackup.split('/').pop()}</span>
        </span>
      ) : null}
      {stopped ? (
        <>
          <input
            id="backup-maintenance-clear-password"
            type="password"
            name="current_password"
            autoComplete="current-password"
            aria-required="true"
            aria-invalid={clearRefused && !clearPassword ? true : undefined}
            className={`input w-44 text-xs ${clearRefused && !clearPassword ? INVALID_INPUT_CLASS : ''}`}
            aria-label={copy('current_password', 'Current password')}
            placeholder={copy('current_password', 'Current password')}
            value={clearPassword}
            disabled={clearing}
            onChange={(event) => setClearPassword(event.target.value)}
          />
        </>
      ) : null}
      {auditPending ? (
        // The banner's one action: icon plus one word, its full name in the tooltip.
        <button
          type="button"
          className="btn-secondary inline-flex items-center gap-1.5 whitespace-nowrap text-xs"
          onClick={handleClear}
          disabled={clearing}
          aria-label={copy('restore_audit_pending_clear', 'Clear maintenance')}
          title={copy('restore_audit_pending_clear', 'Clear maintenance')}
        >
          <Unlock className="h-3.5 w-3.5" aria-hidden="true" />
          {clearing ? copy('working', 'Working...') : copy('clear', 'Clear')}
        </button>
      ) : stopped ? (
        <>
          {onRunAgain && state.backupKey ? (
            <button type="button" className="btn-secondary inline-flex items-center gap-1.5 whitespace-nowrap text-xs" onClick={handleRunAgain} disabled={clearing}>
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              {clearing ? copy('working', 'Working...') : copy('restore_run_again', 'Run again')}
            </button>
          ) : null}
          <button type="button" className="btn-secondary whitespace-nowrap text-xs" onClick={handleClear} disabled={clearing}>
            {clearing ? copy('working', 'Working...') : clearLabel}
          </button>
        </>
      ) : null}
      {auditPending ? (
        <p className="basis-full text-xs leading-relaxed opacity-90">
          <Sentences text={copy('restore_audit_pending_hint', 'Clear maintenance, then run the same restore again straight away. The second run replaces all data with the backup again and records the restore.')} />
        </p>
      ) : null}
      {confirmDialog}
    </div>
  )
}

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

// A refusal the Worker has coded has a key of the same name in both language packs (the pattern ResetData and
// AuditRetentionSetting use). The thrown error keeps its code and gets the translated sentence instead of the
// Worker's English.
const STEP_UP_REFUSAL_CODES = ['current_password_required', 'incorrect_password', 'current_password_rate_limited']
// The backup cannot be restored here, or not now: said until the next try (refusedSet).
const REFUSED_SET_CODES = ['restore_too_large', 'restore_newer_version', 'restore_unreadable', 'restore_not_found', 'restore_parts_missing', 'restore_rows_refused', 'restore_data_changed', 'restore_import_open'] as const
type RefusedSetCode = typeof REFUSED_SET_CODES[number]
const isRefusedSetCode = (code: unknown): code is RefusedSetCode => (REFUSED_SET_CODES as readonly unknown[]).includes(code)
const RESTORE_REFUSAL_CODES = ['restore_still_running', 'restore_not_complete']

function translateStepUpRefusal(error: unknown, copy: CopyFn): unknown {
  const code = (error as { code?: unknown } | null)?.code
  if (error instanceof Error && typeof code === 'string' && [...STEP_UP_REFUSAL_CODES, ...RESTORE_REFUSAL_CODES].includes(code)) {
    error.message = copy(code, error.message)
  }
  return error
}

function unwrapJob(result: { item?: BackupJob } | BackupJob | null | undefined): BackupJob | null {
  if (!result) return null
  if (typeof result === 'object' && 'item' in result) {
    const wrapped = result as { item?: BackupJob }
    return wrapped.item || null
  }
  return result as BackupJob
}

const QUICK_BACKUP_SECTIONS = [
  'Products + inventory',
  'Sales + returns',
  'Contacts + users',
  'Portal + files',
]

const LazyResetData = lazyRetry(async () => {
  const module = await import('./ResetData')
  return { default: module.ResetData as ComponentType<MaintenanceResetPanelProps> }
}, 'backup-reset-data')

const LazySectionReset = lazyRetry(async () => {
  const module = await import('./ResetData')
  return { default: module.SectionReset as ComponentType<MaintenanceResetPanelProps> }
}, 'backup-section-reset')

const LazyFactoryReset = lazyRetry(async () => {
  const module = await import('./ResetData')
  return { default: module.FactoryReset as ComponentType<MaintenanceResetPanelProps> }
}, 'backup-factory-reset')

const LazyMigrationFinalize = lazyRetry(async () => {
  const module = await import('./ResetData')
  return { default: module.MigrationFinalize as ComponentType<MaintenanceResetPanelProps> }
}, 'backup-migration-finalize')

// Ordered least-to-most destructive -- 'section' (single entity: customers/
// suppliers/delivery contacts/audit log) is the safest and deliberately
// the default first-shown tab, 'data' (sales/products/all) is the next
// step up, 'factory' (everything, unrecoverable) is last. See this
// section's own render comment for why this tier layer exists.
const MAINTENANCE_TIERS: Array<{ id: 'section' | 'data' | 'migration' | 'factory'; icon: ComponentType<{ className?: string }>; labelKey: string; label: string; hintKey: string; hint: string }> = [
  // Products moved from the Data Reset tier into this one: it clears one
  // page's data, which is what this tier is for, and sitting next to two
  // whole-database operations is what made it hard to find.
  { id: 'section', icon: RotateCcw, labelKey: 'maintenance_tier_section', label: 'Page Reset', hintKey: 'maintenance_tier_section_hint', hint: 'Clears one page: products, customers, suppliers or delivery contacts. Everything else is kept.' },
  { id: 'data', icon: Trash2, labelKey: 'maintenance_tier_data', label: 'Data Reset', hintKey: 'maintenance_tier_data_hint', hint: 'Clears the sales, or all data. Users, roles, branches and settings are kept.' },
  // The old-system import finalize steps (IMPORT-MANIFEST.md 4d/4e) that used
  // to be hand-typed wrangler SQL. Sits between Data Reset and Factory Reset
  // because it mutates live stock wholesale but never deletes rows, so it is
  // less destructive than either full reset.
  { id: 'migration', icon: Layers, labelKey: 'maintenance_tier_migration', label: 'Finalize Migration', hintKey: 'maintenance_tier_migration_hint', hint: 'The last steps of the import from the old system. Only right after a fresh history import.' },
  { id: 'factory', icon: ShieldAlert, labelKey: 'maintenance_tier_factory', label: 'Factory Reset', hintKey: 'maintenance_tier_factory_hint', hint: 'Deletes everything. Only a backup can bring it back.' },
]

const BACKUP_SECTION_OPTIONS: Array<{ value: BackupSectionId; labelKey: string; label: string; hintKey: string; hint: string }> = [
  { value: 'all', labelKey: 'overview', label: 'Overview', hintKey: 'backup_section_overview_hint', hint: 'Open one backup tool at a time so the page stays responsive.' },
  { value: 'doctor', labelKey: 'doctor', label: 'Doctor', hintKey: 'backup_section_doctor_hint', hint: 'Check Cloudflare data, storage, Google Drive, Google login, and backup package readiness.' },
  { value: 'export', labelKey: 'export', label: 'Export', hintKey: 'backup_section_export_hint', hint: 'Create a full Cloudflare-safe backup package.' },
  { value: 'restore', labelKey: 'restore', label: 'Restore', hintKey: 'backup_section_restore_hint', hint: 'Restore a verified backup folder.' },
  { value: 'drive', labelKey: 'google_drive', label: 'Google Drive', hintKey: 'backup_section_drive_hint', hint: 'Connect and manage Drive sync for backup mirrors.' },
  { value: 'maintenance', labelKey: 'maintenance', label: 'Maintenance', hintKey: 'backup_section_maintenance_hint', hint: 'Advanced maintenance and reset tools.' },
]

const BACKUP_SECTION_IDS = new Set<BackupSectionId>(BACKUP_SECTION_OPTIONS.map((option) => option.value))

function isBackupSectionId(value: string): value is BackupSectionId {
  return BACKUP_SECTION_IDS.has(value as BackupSectionId)
}

const BACKUP_LOCAL_COPY: BackupLocalCopy = {
  km: {
    backup: 'បម្រុងទុក',
    export_backup_desc: 'បង្កើត backup Cloudflare ពេញលេញទៅ R2 ដែលមានទិន្នន័យ D1 ការកំណត់ អ្នកប្រើ portal និង metadata សម្រាប់ស្ដារ។',
    export_backup_cloudflare_desc: 'បង្កើតការបម្រុងទុកពេញលេញនៃទិន្នន័យហាង៖ ការកំណត់ អ្នកប្រើ ស្តុក ការលក់ និងការប្រគល់មកវិញ រួមជាមួយអ្វីដែលត្រូវការសម្រាប់ស្ដារឡើងវិញ។ ការបម្រុងទុកស្វ័យប្រវត្តិដំណើរការម្ដងក្នុងមួយថ្ងៃ បន្ទាប់ពីបិទហាង ហើយរក្សាទុក ៧ ថ្ងៃចុងក្រោយ។',
    export_backup_title: 'នាំចេញបម្រុងទុក',
    folder_backup_placeholder: 'ទុកទទេ ដើម្បីប្រើ R2 backups/cloudflare/',
    browse_folder: 'ជ្រើសថត',
    browse: 'រុករក',
    hide_advanced_browser: 'លាក់',
    export_backup_btn: 'នាំចេញ',
    exporting: 'កំពុងនាំចេញ...',
    import_backup_title: 'ស្ដារបម្រុងទុក',
    import_backup_desc: 'ស្ដារ backup ពី R2 ហើយសរសេរជំនួសទិន្នន័យ D1 បច្ចុប្បន្ន។',
    folder_restore_placeholder: 'ឈ្មោះ backup ឬ key R2',
    restore_backup_btn: 'ស្ដារ',
    importing_backup: 'កំពុងស្ដារ...',
    folder_restore_note: 'ការស្ដារទទួលយកតែកញ្ចប់ backup ចុងក្រោយ ឬ Google Drive datasync version។',
    rows: 'ជួរ',
    uploads: 'ឯកសារផ្ទុកឡើង',
    custom_tables: 'តារាងផ្ទាល់ខ្លួន',
    exported: 'បាននាំចេញ',
    clear: 'សម្អាត',
    choose_folder_first: 'សូមជ្រើសថតជាមុន',
    server_folder_note: 'បម្រុងទុកនៅក្នុងកន្លែងផ្ទុក Cloudflare R2 មិនមែននៅក្នុងថតលើកុំព្យូទ័រទេ។ បម្រុងទុកដែលធ្វើដោយស្វ័យប្រវត្តិមុនការស្ដារ ឬកំណត់ឡើងវិញ ត្រូវរក្សាទុក 30 ថ្ងៃ។',
    server_restore_note: 'សូមវាយឈ្មោះ backup R2 ដូចជា business-os-cloudflare-YYYYMMDD-HHmmssZ.json ឬ key ពេញ backups/cloudflare/...។ ការស្ដារនឹងសរសេរជំនួសទិន្នន័យ D1។',
    host_ui_local_only: 'សកម្មភាពនេះដំណើរការបានតែលើម៉ាស៊ីនមេប៉ុណ្ណោះ។ ពេលភ្ជាប់ពីចម្ងាយ សូមវាយ ឬបិទភ្ជាប់ path ម៉ាស៊ីនមេដោយដៃ។',
    restore: 'ស្ដារ',
    export: 'នាំចេញ',
    refresh: 'ផ្ទុកឡើងវិញ',
    save: 'រក្សាទុក',
    integration_doctor_title: 'ពិនិត្យការភ្ជាប់ប្រព័ន្ធ',
    integration_doctor_desc: 'ពិនិត្យ Cloudflare D1, R2, Queues, Google Drive ជាជម្រើស និង backup packages ដោយមិនបង្ហាញ secret។',
    integration_doctor_complete: 'ពិនិត្យប្រព័ន្ធរួចរាល់',
    integration_doctor_failed: 'ពិនិត្យប្រព័ន្ធបរាជ័យ',
    run_deep_doctor: 'ពិនិត្យ storage',
    secrets_redacted: 'បង្ហាញតែមាន/ខ្វះប៉ុណ្ណោះ; តម្លៃត្រូវបានលាក់។',
    oauth_setup_checklist: 'បញ្ជីពិនិត្យ OAuth',
    authorized_redirect_uris: 'Authorized redirect URIs',
    authorized_js_origins: 'Authorized JavaScript origins',
    object_storage_write_test: 'តេស្តសរសេរ/អាន/លុប object storage',
    passed: 'បានជោគជ័យ',
    failed: 'បរាជ័យ',
    checking: 'កំពុងពិនិត្យ...',
  },
}
function PathActionButton({ children, ...props }: BackupButtonProps) {
  return (
    <button
      type="button"
      className="btn-secondary inline-flex items-center gap-1.5 px-3 py-2 text-[11px] font-medium sm:text-sm"
      {...props}
    >
      {children}
    </button>
  )
}

function PrimaryActionButton({ children, ...props }: BackupButtonProps) {
  return (
    <button
      type="button"
      className="btn-primary inline-flex items-center gap-1.5 px-3 py-2 text-[11px] font-medium sm:text-sm"
      {...props}
    >
      {children}
    </button>
  )
}

function formatElapsed(createdAt: unknown): string {
  const started = Date.parse(String(createdAt || ''))
  if (!Number.isFinite(started)) return ''
  const seconds = Math.max(0, Math.round((Date.now() - started) / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  return `${minutes}m ${seconds % 60}s`
}

function JobProgressCard({ job, copy, onClear, onCancel }: JobProgressCardProps) {
  if (!job) return null
  const progress = Math.max(0, Math.min(100, Number(job.progress || 0)))
  const status = String(job.status || '').toLowerCase()
  const failed = status === 'failed' || status === 'cancelled'
  const completed = status === 'completed'
  const result = job.result || {}
  const metrics = job.metrics || {}
  const elapsed = formatElapsed(job.started_at || job.created_at)
  return (
    <div data-testid="backup-job-progress" className={`mt-4 rounded-2xl border p-4 text-sm ${failed ? 'ui-error' : completed ? 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-200' : 'border-blue-200 bg-blue-50 text-blue-800 dark:border-blue-900/40 dark:bg-blue-900/20 dark:text-blue-100'}`}>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <div className="font-semibold"><Sentences text={job.message || copy('job_running', 'Working...')} /></div>
          <div className="mt-1 text-xs opacity-80" data-testid="backup-job-meta">
            {job.type || 'system job'} | {job.phase || job.status || 'queued'}
          </div>
          {elapsed || job.updated_at ? (
            <div className="mt-1 text-xs opacity-80">
              {elapsed ? `${copy('job_elapsed', 'Elapsed')}: ${elapsed}` : ''}
              {job.updated_at ? ` / ${copy('job_updated', 'Updated')}: ${fmtDateTime24(job.updated_at)}` : ''}
            </div>
          ) : null}
          {metrics.currentFile || metrics.currentTable || metrics.filesTotal || metrics.retryCount || metrics.totalBytes ? (
            <div className="mt-2 grid gap-1 rounded-xl border border-current/20 bg-white/50 p-3 text-xs dark:bg-slate-950/30 sm:grid-cols-2">
              {metrics.currentFile ? <div className="min-w-0 break-all"><span className="font-semibold">{copy('job_current_file', 'File')}:</span> {metrics.currentFile}</div> : null}
              {metrics.currentTable ? <div><span className="font-semibold">{copy('job_current_table', 'Table')}:</span> {metrics.currentTable}</div> : null}
              {metrics.filesTotal ? <div><span className="font-semibold">{copy('job_files', 'Files')}:</span> {Number(metrics.filesProcessed || 0)} / {metrics.filesTotal}</div> : null}
              {metrics.currentTableTotal ? <div><span className="font-semibold">{copy('job_rows', 'Rows')}:</span> {Number(metrics.currentTableRows || 0)} / {metrics.currentTableTotal}</div> : null}
              {metrics.totalBytes ? <div><span className="font-semibold">{copy('job_uploaded', 'Uploaded')}:</span> {Math.round(Number(metrics.uploadedBytes || 0) / 1024 / 1024)} / {Math.round(Number(metrics.totalBytes || 0) / 1024 / 1024)} MB</div> : null}
              {metrics.retryCount ? <div><span className="font-semibold">{copy('job_retries', 'Retries')}:</span> {metrics.retryCount}</div> : null}
            </div>
          ) : null}
          {job.error ? <div className="mt-2 break-words text-xs font-medium">{job.error}</div> : null}
          {result.packageId || result.localPath || result.objectPrefix ? (
            <div className="mt-2 rounded-xl border border-current/20 bg-white/50 p-3 text-xs dark:bg-slate-950/30">
              {result.packageId ? <div><span className="font-semibold">{copy('backup_version', 'Version')}:</span> {result.packageId}</div> : null}
              {result.objectPrefix ? <div className="break-all"><span className="font-semibold">{copy('object_prefix', 'Object prefix')}:</span> {result.objectPrefix}</div> : null}
              {result.localPath ? <div className="break-all"><span className="font-semibold">{copy('local_copy', 'Local copy')}:</span> {result.localPath}</div> : null}
              {result.message ? <div className="mt-1">{result.message}</div> : null}
            </div>
          ) : null}
        </div>
        {job.cancellable && !completed && !failed ? (
          <button type="button" data-testid="backup-job-cancel" className="btn-secondary px-3 py-1.5 text-xs" onClick={() => onCancel?.(job)}>
            {copy('cancel_job', 'Cancel job')}
          </button>
        ) : completed || failed ? (
          <button type="button" data-testid="backup-job-clear" className="btn-secondary px-3 py-1.5 text-xs" onClick={onClear}>
            {copy('clear', 'Clear')}
          </button>
        ) : null}
      </div>
      <div className="mt-3 h-2 overflow-hidden rounded-full bg-white/70 dark:bg-slate-950/50">
        <div className={`h-full rounded-full ${failed ? 'bg-red-500' : completed ? 'bg-emerald-500' : 'bg-blue-500'}`} style={{ width: `${progress}%` }} />
      </div>
    </div>
  )
}

function DoctorStatusPill({ label, check }: DoctorStatusPillProps) {
  const ok = check?.ok === true
  const attention = check?.status === 'needs_attention' || check?.ok === false
  return (
    <div className={`rounded-xl border px-3 py-2 text-xs ${ok ? 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900/50 dark:bg-emerald-950/30 dark:text-emerald-200' : attention ? 'border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200' : 'border-gray-200 bg-gray-50 text-gray-600 dark:border-zinc-700 dark:bg-zinc-800 dark:text-gray-300'}`}>
      <div className="flex items-center gap-2 font-semibold">
        <CheckCircle2 className={`h-3.5 w-3.5 ${ok ? 'text-emerald-600 dark:text-emerald-300' : 'text-amber-600 dark:text-amber-300'}`} />
        <span>{label}</span>
      </div>
      {check?.message ? <div className="mt-1 break-words opacity-80"><Sentences text={check.message} /></div> : null}
    </div>
  )
}

const INTEGRATION_DOCTOR_TIMEOUT_MS = 12000
const INTEGRATION_DOCTOR_DEEP_TIMEOUT_MS = 30000
const SYSTEM_JOB_STATUS_TIMEOUT_MS = 10000
const SYSTEM_JOB_CANCEL_TIMEOUT_MS = 12000
const SYSTEM_JOB_STATUS_MAX_FAILURES = 4
const DRIVE_SYNC_ACTION_TIMEOUT_MS = 12000
const DRIVE_SYNC_OAUTH_TIMEOUT_MS = 15000
const DRIVE_SYNC_QUEUE_TIMEOUT_MS = 12000
const BACKUP_JOB_QUEUE_TIMEOUT_MS = 15000

function IntegrationDoctorCard({ copy, notify, active, driveInPlan = true, autoBackupInPlan = true }: IntegrationDoctorCardProps) {
  const [doctor, setDoctor] = useState<IntegrationDoctorResult | null>(null)
  const [busy, setBusy] = useState<BackupAction>('')
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const runDoctor = useCallback(async (deep = false): Promise<void> => {
    if (busy) return
    setBusy(deep ? 'deep' : 'quick')
    try {
      await yieldToBrowser()
      const result = await withLoaderTimeout(
        () => getBackupApi().getIntegrationDoctor?.({ deep }),
        deep ? 'Deep integration doctor' : 'Integration doctor',
        deep ? INTEGRATION_DOCTOR_DEEP_TIMEOUT_MS : INTEGRATION_DOCTOR_TIMEOUT_MS,
      )
      if (!mountedRef.current) return
      setDoctor(result?.item || null)
      if (deep) notify(copy('integration_doctor_complete', 'Integration doctor complete'), 'success')
    } catch (error) {
      if (mountedRef.current) notify(`${copy('integration_doctor_failed', 'Integration doctor failed')}: ${getErrorMessage(error, copy('unknown_error', 'Unknown error'))}`, 'error')
    } finally {
      if (mountedRef.current) setBusy('')
    }
  }, [busy, copy, notify])

  useEffect(() => {
    if (!active || doctor) return
    const timer = window.setTimeout(() => runDoctor(false), 250)
    return () => window.clearTimeout(timer)
  }, [active, doctor, runDoctor])

  const checks = doctor?.checks || {}
  const runtime = doctor?.runtime || {}
  const drive = checks.googleDrive?.status === 'not_set_up'
    ? { ...checks.googleDrive, message: copy('drive_sync_not_set_up', 'Google Drive is not set up for this shop.') }
    : checks.googleDrive || {}
  const google_login = checks.googleLogin || {}
  const storage = checks.objectStorage || {}
  const oauth = doctor?.expectedOauth || {}

  return (
    <div className="card p-5 sm:p-6">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
        <div>
          <h2 className="mb-1 flex items-center gap-2 text-base font-semibold text-gray-900 dark:text-white">
            <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
            {copy('integration_doctor_title', 'Integration doctor')}
          </h2>
          <p className="text-sm text-gray-500 dark:text-gray-400">
            {copy('integration_doctor_desc', 'Checks Cloudflare D1, R2, Queues, optional Google Drive and backup packages, without showing secrets.')}
          </p>
        </div>
        <div className="flex flex-col gap-2 sm:flex-row">
          <PathActionButton data-testid="backup-doctor-refresh" onClick={() => runDoctor(false)} disabled={!!busy}>
            <RefreshCw className={`h-4 w-4 ${busy === 'quick' ? 'animate-spin' : ''}`} />
            {busy === 'quick' ? copy('checking', 'Checking...') : copy('refresh', 'Refresh')}
          </PathActionButton>
          <PrimaryActionButton data-testid="backup-doctor-deep" onClick={() => runDoctor(true)} disabled={!!busy}>
            <RefreshCw className={`h-4 w-4 ${busy === 'deep' ? 'animate-spin' : ''}`} />
            {busy === 'deep' ? copy('checking', 'Checking...') : copy('run_deep_doctor', 'Run storage test')}
          </PrimaryActionButton>
        </div>
      </div>

      <div className="mt-4 grid gap-2 md:grid-cols-2 xl:grid-cols-4">
        <DoctorStatusPill label="Cloudflare D1" check={checks.database} />
        <DoctorStatusPill label={`${String(runtime.objectStorageDriver || 'R2').toUpperCase()} storage`} check={storage} />
        <DoctorStatusPill label="Cloudflare Queues" check={checks.queue} />
        {/* Which plan this deployment was built for (lib/planTier.ts): the
            doctor is where someone looks when production behaves like a
            smaller machine than expected. Env-only; never inferred here. */}
        <DoctorStatusPill
          label={copy('plan_tier_label', 'Plan')}
          check={{
            ok: true,
            message: runtime.tier === 'free'
              ? `${copy('plan_tier_free', 'Free')} -- ${copy('plan_tier_hint_free', 'Running on the Cloudflare free plan: smaller import batches and no automatic backups.')}`
              : autoBackupInPlan
                ? `${copy('plan_tier_paid', 'Paid')} -- ${copy('plan_tier_hint_paid', 'Running on the Cloudflare paid plan: full import batches and automatic backups.')}`
                : `${copy('plan_tier_paid', 'Paid')} -- ${copy('plan_tier_hint_paid_manual', 'Running on the Cloudflare paid plan: full import batches. Backups run when you start them.')}`,
          }}
        />
        <DoctorStatusPill label="Analytics" check={checks.analytics} />
        {driveInPlan ? <DoctorStatusPill label="Google Drive" check={drive} /> : null}
        <DoctorStatusPill label="Google login" check={google_login} />
        <DoctorStatusPill label="Backup packages" check={checks.backup} />
        <DoctorStatusPill label="Secrets" check={{ ok: true, message: copy('secrets_redacted', 'Present/missing only; values are redacted.') }} />
        {/* Admin-only readout (the Worker omits it for everyone else): is
            APP_ENCRYPTION_KEY usable? A boolean, never the value. Without it
            every secret write is refused (cloudflare lib/secretCrypto.ts). */}
        {checks.secretEncryption ? (
          <DoctorStatusPill
            label={copy('secret_encryption_label', 'Encryption key')}
            check={{
              ok: checks.secretEncryption.configured === true,
              status: checks.secretEncryption.configured === true ? 'ok' : 'needs_attention',
              message: checks.secretEncryption.configured === true
                ? copy('secret_encryption_configured', 'APP_ENCRYPTION_KEY is set. Stored API keys and tokens are encrypted.')
                : copy('secret_encryption_missing', 'APP_ENCRYPTION_KEY is missing or invalid. Saving AI provider keys, connecting Google Drive and turning on two-factor sign-in are blocked until it is set.'),
            }}
          />
        ) : null}
      </div>

      {doctor ? (
        <details className="mt-4 rounded-xl border border-gray-200 bg-gray-50 p-3 text-xs text-gray-600 dark:border-zinc-700 dark:bg-zinc-800 dark:text-gray-300">
          <summary className="cursor-pointer font-semibold text-gray-800 dark:text-gray-100">
            {copy('oauth_setup_checklist', 'OAuth setup checklist')}
          </summary>
          <div className="mt-3 grid gap-3 lg:grid-cols-2">
            <div>
              <div className="font-semibold text-gray-900 dark:text-white">{oauth.googleLoginClient?.name || 'business-os'}</div>
              <div className="mt-1">{copy('authorized_redirect_uris', 'Authorized redirect URIs')}: {(oauth.googleLoginClient?.authorizedRedirectUris || []).join(', ') || '--'}</div>
              <div className="mt-1">{copy('authorized_js_origins', 'Authorized JavaScript origins')}: {(oauth.googleLoginClient?.authorizedJavaScriptOrigins || []).join(', ') || '--'}</div>
            </div>
            <div>
              <div className="font-semibold text-gray-900 dark:text-white">{oauth.googleDriveClient?.name || 'Business-os Drive'}</div>
              <div className="mt-1">{copy('authorized_redirect_uris', 'Authorized redirect URIs')}: {(oauth.googleDriveClient?.authorizedRedirectUris || []).join(', ') || '--'}</div>
              <div className="mt-1">{copy('authorized_js_origins', 'Authorized JavaScript origins')}: {(oauth.googleDriveClient?.authorizedJavaScriptOrigins || []).join(', ') || '--'}</div>
            </div>
          </div>
          {storage.writeReadDelete ? (
            <div className="mt-3 rounded-lg border border-current/10 bg-white/60 p-2 dark:bg-zinc-900/50">
              {copy('object_storage_write_test', 'Object storage write/read/delete test')}: {storage.writeReadDelete.ok ? copy('passed', 'Passed') : storage.writeReadDelete.error || copy('failed', 'Failed')}
            </div>
          ) : null}
        </details>
      ) : null}
    </div>
  )
}

function useCopy(t: TranslateFn): CopyFn {
  // Memoized on `t` alone -- this used to return a brand-new closure on
  // *every* render. Several callbacks in this file (most importantly
  // GoogleDriveSyncSection's `load`) list `copy` in their dependency
  // array, so a fresh identity every render made those callbacks -- and
  // any effect depending on them -- re-run every render too. Combined
  // with the Drive section's own state churn (activeJob updates every
  // ~2s while a job is polling), that turned into an unthrottled
  // render -> refetch -> setState -> render loop that hammered the
  // network and the main thread for as long as the Drive section stayed
  // mounted -- read as "the Backup page freezes/becomes unresponsive"
  // once the user then tried to click to another section. Memoizing
  // this hook's return value breaks the loop at its root, independent of
  // the effect-dependency fix applied below.
  return useMemo(() => {
    const isKhmer = /[\u1780-\u17FF]/.test(t?.('cancel') || '')
    return (key: string, fallback: string, fallbackKm = fallback): string => {
      const value = t?.(key)
      if (value && value !== key && !isBrokenLocalizedString(value)) return value
      if (isKhmer) {
        const localKm = BACKUP_LOCAL_COPY.km?.[key]
        if (localKm && !isBrokenLocalizedString(localKm)) return localKm
        if (fallbackKm && !isBrokenLocalizedString(fallbackKm)) return fallbackKm
      }
      const localEn = BACKUP_LOCAL_COPY.en?.[key]
      if (localEn && !isBrokenLocalizedString(localEn)) return localEn
      return isBrokenLocalizedString(fallback) ? key : fallback
    }
  }, [t])
}

function formatDateTime(raw: unknown): string {
  if (!raw) return '--'
  const rawValue = String(raw)
  const value = rawValue.includes('T') || rawValue.endsWith('Z') ? rawValue : `${rawValue.replace(' ', 'T')}Z`
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return rawValue
  return fmtDayFirst(date, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

function yieldToBrowser(): Promise<void> {
  if (typeof window === 'undefined') return Promise.resolve()
  if (typeof window.requestAnimationFrame === 'function') {
    return new Promise((resolve) => window.requestAnimationFrame(() => window.setTimeout(resolve, 0)))
  }
  return new Promise((resolve) => window.setTimeout(resolve, 0))
}

function getJobSignature(job: BackupJob | null | undefined): string {
  if (!job || typeof job !== 'object') return ''
  const metrics = job.metrics || {}
  return JSON.stringify({
    id: job.id || '',
    status: job.status || '',
    phase: job.phase || '',
    progress: Number(job.progress || 0) || 0,
    message: job.message || '',
    error: job.error || '',
    updated_at: job.updated_at || '',
    filesProcessed: Number(metrics.filesProcessed || 0) || 0,
    filesTotal: Number(metrics.filesTotal || 0) || 0,
    currentTableRows: Number(metrics.currentTableRows || 0) || 0,
    retryCount: Number(metrics.retryCount || 0) || 0,
    uploadedBytes: Number(metrics.uploadedBytes || 0) || 0,
  })
}

function startJobWatcher(jobId: string | number | undefined, {
  reason = 'System job',
  pollMs = 1200,
  onUpdate,
  onComplete,
  onError,
}: JobWatcherOptions = {}): StopFn {
  if (typeof window === 'undefined' || !jobId) return () => {}
  let stopped = false
  let inFlight = false
  // Cancels the next status read; that read waits for the tab to be
  // visible (F2), so a hidden tab never polls the job.
  let cancelNextTick: (() => void) | null = null
  let lastSignature = ''
  let changedOnLastTick = true
  let consecutiveFailures = 0
  const basePollMs = Math.max(1000, Number(pollMs || 1200))

  const stop = () => {
    stopped = true
    cancelNextTick?.()
    cancelNextTick = null
  }

  const scheduleTick = (delayMs = basePollMs) => {
    if (stopped) return
    cancelNextTick?.()
    cancelNextTick = visibleTimeout(() => { void tick() }, Math.max(250, Number(delayMs || basePollMs)))
  }

  const tick = async () => {
    if (stopped) return
    if (inFlight) {
      scheduleTick(basePollMs)
      return
    }
    inFlight = true
    try {
      const result = await withLoaderTimeout(
        () => getBackupApi().getSystemJob?.(jobId),
        `${reason} status`,
        SYSTEM_JOB_STATUS_TIMEOUT_MS,
      )
      const job = unwrapJob(result)
      if (stopped) return
      consecutiveFailures = 0
      const signature = getJobSignature(job)
      const changed = signature !== lastSignature
      changedOnLastTick = changed
      if (changed) lastSignature = signature
      if (changed && job && typeof onUpdate === 'function') onUpdate(job)
      const status = String(job?.status || '').toLowerCase()
      if (status === 'completed') {
        stop()
        if (typeof onComplete === 'function') onComplete(job || null)
      } else if (status === 'failed' || status === 'cancelled') {
        stop()
        const message = job?.error || job?.message || `${reason} failed`
        if (typeof onError === 'function') onError(new Error(message), job || undefined)
      }
    } catch (error) {
      consecutiveFailures += 1
      changedOnLastTick = false
      if (consecutiveFailures >= SYSTEM_JOB_STATUS_MAX_FAILURES) {
        stop()
        if (typeof onError === 'function') onError(error instanceof Error ? error : new Error(String(error)))
      }
    } finally {
      inFlight = false
      if (!stopped) {
        const hiddenDelay = typeof document !== 'undefined' && document.visibilityState === 'hidden'
          ? basePollMs * 4
          : basePollMs
        const failureDelay = consecutiveFailures > 0
          ? Math.min(15000, basePollMs * (2 ** Math.min(consecutiveFailures, 3)))
          : basePollMs
        const sameStateDelay = !changedOnLastTick && lastSignature ? Math.round(basePollMs * 1.35) : basePollMs
        const nextDelay = Math.max(failureDelay, hiddenDelay > basePollMs ? hiddenDelay : sameStateDelay)
        scheduleTick(nextDelay)
      }
    }
  }

  scheduleTick(0)
  return stop
}

function SectionChip({ label, value, tone = 'slate' }: SectionChipProps) {
  const toneClass = {
    slate: 'border-slate-200 bg-slate-50 text-slate-700 dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-200',
    blue: 'border-blue-200 bg-blue-50 text-blue-700 dark:border-blue-700/50 dark:bg-blue-900/20 dark:text-blue-200',
    amber: 'border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-700/50 dark:bg-amber-900/20 dark:text-amber-200',
  }[tone] || 'border-slate-200 bg-slate-50 text-slate-700'

  return (
    <div className={`rounded-xl border px-3 py-2 text-sm ${toneClass}`}>
      <div className="text-[11px] uppercase tracking-wide opacity-70">{label}</div>
      <div className="mt-1 font-semibold">{value}</div>
    </div>
  )
}

const DRIVE_SYNC_DEFAULT_INTERVAL_MINUTES = 6 * 60
const DRIVE_SYNC_MIN_INTERVAL_MINUTES = 60
const DRIVE_SYNC_MAX_INTERVAL_MINUTES = 24 * 60
const DRIVE_SYNC_PRESET_HOURS = [3, 6, 9, 12, 24]
const DRIVE_SYNC_STATUS_TIMEOUT_MS = 5000
const DRIVE_SYNC_JOB_POLL_MS = 2000

function secondsToSyncMinutes(seconds: unknown): number {
  const raw = Number(seconds)
  if (!Number.isFinite(raw) || raw <= 0) return DRIVE_SYNC_DEFAULT_INTERVAL_MINUTES
  return Math.min(
    DRIVE_SYNC_MAX_INTERVAL_MINUTES,
    Math.max(DRIVE_SYNC_MIN_INTERVAL_MINUTES, Math.round(raw / 60)),
  )
}

function minutesToSyncSeconds(minutes: unknown): number {
  const raw = Number(minutes)
  const safeMinutes = Number.isFinite(raw)
    ? Math.min(DRIVE_SYNC_MAX_INTERVAL_MINUTES, Math.max(DRIVE_SYNC_MIN_INTERVAL_MINUTES, Math.round(raw)))
    : DRIVE_SYNC_DEFAULT_INTERVAL_MINUTES
  return safeMinutes * 60
}

function GoogleDriveSyncSection({ t, notify, active = true, actionHistory = null, canRestore = false, canControl = true, onRestoreStaged, onRestoreRefused }: GoogleDriveSyncSectionProps) {
  const copy = useCopy(t)
  const { askToConfirm: askDriveConfirm, confirmDialog: driveConfirmDialog } = useConfirmDialog()
  const [busy, setBusy] = useState<BackupAction>('')
  const [status, setStatus] = useState<DriveSyncStatus | null>(null)
  const [clientIdRefused, setClientIdRefused] = useState(false)
  const [form, setForm] = useState<DriveSyncForm>({
    clientId: '',
    folderName: 'Business OS Sync',
    deleteMissing: true,
    enabled: true,
    syncIntervalMinutes: DRIVE_SYNC_DEFAULT_INTERVAL_MINUTES,
  })
  const [activeJob, setActiveJob] = useState<BackupJob | null>(null)
  const [pendingAuthUrl, setPendingAuthUrl] = useState('')
  const loadRequestRef = useRef(0)
  const retryTimerRef = useRef<number | null>(null)
  const failureCountRef = useRef(0)
  const failureNotifiedRef = useRef(false)
  const inFlightRef = useRef(false)
  const unavailableUntilRef = useRef(0)
  const loadRef = useRef<((options?: { force?: boolean }) => Promise<void>) | null>(null)
  const isMountedRef = useRef(true)
  // Kept so the callback can prove its message came from the consent popup
  // that this tab opened, rather than any same-origin tab/window.
  const driveOauthPopupRef = useRef<Window | null>(null)
  const jobStopRef = useRef<StopFn | null>(null)
  const activeJobSignatureRef = useRef('')
  const dirtyFieldsRef = useRef<Set<keyof DriveSyncForm>>(new Set())
  const actionLockRef = useRef<BackupAction>('')

  const updateDraftField = useCallback((field: keyof DriveSyncForm, value: DriveSyncForm[keyof DriveSyncForm]) => {
    dirtyFieldsRef.current.add(field)
    setForm((current) => ({ ...current, [field]: value }))
  }, [])

  const applyDriveIntervalPreset = useCallback((hours: number) => {
    updateDraftField('syncIntervalMinutes', hours * 60)
  }, [updateDraftField])

  const scheduleRetry = useCallback((delayMs: unknown) => {
    if (retryTimerRef.current !== null) window.clearTimeout(retryTimerRef.current)
    if (!active) return
    retryTimerRef.current = window.setTimeout(() => {
      if (!isMountedRef.current || !active) return
      loadRef.current?.({ force: true })
    }, Math.max(5000, Number(delayMs || 0) || 30000))
  }, [active])

  const load = useCallback(async ({ force = false }: { force?: boolean } = {}) => {
    if (!active) return
    if (inFlightRef.current) return
    if (!force && unavailableUntilRef.current > Date.now()) return
    const requestId = beginTrackedRequest(loadRequestRef)
    inFlightRef.current = true
    try {
      const result = await withLoaderTimeout(() => getBackupApi().getGoogleDriveSyncStatus?.(), 'Drive sync status', DRIVE_SYNC_STATUS_TIMEOUT_MS)
      const item = result?.item || null
      if (!isTrackedRequestCurrent(loadRequestRef, requestId)) return
      if (result?.unavailable) {
        unavailableUntilRef.current = Math.max(Date.now() + 60000, Number(result?.cooldownUntil || 0) || 0)
        failureCountRef.current = Math.max(1, failureCountRef.current)
        scheduleRetry(unavailableUntilRef.current - Date.now())
      } else {
        unavailableUntilRef.current = 0
        failureCountRef.current = 0
        failureNotifiedRef.current = false
        if (retryTimerRef.current !== null) window.clearTimeout(retryTimerRef.current)
      }
      setStatus((current) => item || current || null)
      setForm((current) => {
        const dirty = dirtyFieldsRef.current
        return {
          clientId: dirty.has('clientId') ? current.clientId : current.clientId || item?.clientId || '',
          folderName: dirty.has('folderName') ? current.folderName : item?.folderName || current.folderName || 'Business OS Sync',
          deleteMissing: dirty.has('deleteMissing') ? current.deleteMissing : !!item?.deleteMissing,
          enabled: dirty.has('enabled') ? current.enabled : item?.enabled !== false,
          syncIntervalMinutes: dirty.has('syncIntervalMinutes')
            ? current.syncIntervalMinutes
            : secondsToSyncMinutes(item?.syncIntervalSeconds || minutesToSyncSeconds(current.syncIntervalMinutes)),
        }
      })
    } catch (error) {
      if (!isTrackedRequestCurrent(loadRequestRef, requestId)) return
      failureCountRef.current += 1
      const nextDelayMs = Math.min(30000, 2000 * (2 ** Math.min(failureCountRef.current - 1, 4)))
      unavailableUntilRef.current = Date.now() + nextDelayMs
      scheduleRetry(nextDelayMs)
      if (!failureNotifiedRef.current) {
        failureNotifiedRef.current = true
        notify(`${copy('failed', 'Failed')}: ${getErrorMessage(error, copy('unknown_error', 'Unknown error'))}`, 'error')
      }
    } finally {
      if (isTrackedRequestCurrent(loadRequestRef, requestId)) {
        inFlightRef.current = false
      }
    }
  }, [active, copy, notify, scheduleRetry])

  useEffect(() => {
    loadRef.current = load
  }, [load])

  useEffect(() => {
    isMountedRef.current = true
    if (!active) {
      unavailableUntilRef.current = 0
      inFlightRef.current = false
      if (retryTimerRef.current !== null) window.clearTimeout(retryTimerRef.current)
      invalidateTrackedRequest(loadRequestRef)
      return
    }
    // Deliberately depends on `active` only, not `load` -- `load`'s own
    // identity churns with every state update inside this section
    // (activeJob polling, status/form changes), and this effect used to
    // list it as a dependency, so it re-ran (and re-fetched) on every
    // single one of those re-renders instead of once per real mount.
    // `loadRef` (kept current by the effect right above this one) is the
    // mechanism this file already uses elsewhere to call the latest
    // `load` without depending on its identity -- this effect just
    // wasn't using it. See useCopy's own memoization fix above for the
    // other half of what caused that loop.
    loadRef.current?.({ force: true })
    return () => {
      isMountedRef.current = false
    }
  }, [active])
  useEffect(() => () => {
    isMountedRef.current = false
    actionLockRef.current = ''
    if (retryTimerRef.current !== null) window.clearTimeout(retryTimerRef.current)
    jobStopRef.current?.()
    invalidateTrackedRequest(loadRequestRef)
  }, [])

  useEffect(() => {
    if (!active) return undefined
    const handler = (event: MessageEvent<{ type?: string; status?: string; message?: string }>) => {
      if (event?.data?.type !== 'business-os-drive-sync') return
      if (event.origin !== window.location.origin) return
      if (!driveOauthPopupRef.current || event.source !== driveOauthPopupRef.current) return
      driveOauthPopupRef.current = null
      if (event.data.status === 'connected') {
        notify(copy('drive_sync_connected', 'Google Drive connected'), 'success')
        load({ force: true })
        return
      }
      if (event.data.status === 'error') {
        notify(event.data.message || copy('drive_sync_connect_failed', 'Google Drive connection failed'), 'error')
      }
    }
    window.addEventListener('message', handler)
    return () => window.removeEventListener('message', handler)
  }, [active, copy, load, notify])

  // The SAME-TAB return leg. When the consent page has no opener (an
  // installed PWA, or any browser that blocked the popup) the Worker's
  // callback cannot postMessage, so it redirects back here with
  // ?drive_sync=connected|error (cloudflare/src/routes/compat.ts:989-1000).
  // Nothing in the frontend read that parameter: the connection really was
  // stored server-side, but the screen said nothing at all and the stale
  // parameter stayed in the URL. Consume it once, strip it, and report.
  useEffect(() => {
    if (!active || typeof window === 'undefined') return
    const url = new URL(window.location.href)
    const outcome = String(url.searchParams.get('drive_sync') || '').trim().toLowerCase()
    if (outcome !== 'connected' && outcome !== 'error') return
    url.searchParams.delete('drive_sync')
    window.history.replaceState({}, document.title, `${url.pathname}${url.search}${url.hash}`)
    if (outcome === 'connected') {
      notify(copy('drive_sync_connected', 'Google Drive connected'), 'success')
      loadRef.current?.({ force: true })
      return
    }
    notify(copy('drive_sync_connect_failed', 'Google Drive connection failed'), 'error')
  }, [active, copy, notify])

  const trackQueuedJob = useCallback((queued: QueuedJobResponse | undefined, reason: string, handlers: JobWatcherHandlers = {}) => {
    const jobId = queued?.job_id || queued?.item?.id
    if (!jobId) return queued
    jobStopRef.current?.()
    const queuedJob = queued.item || { id: jobId, status: 'queued', progress: 0, message: reason }
    activeJobSignatureRef.current = getJobSignature(queuedJob)
    setActiveJob(queuedJob)
    jobStopRef.current = startJobWatcher(jobId, {
      reason,
      pollMs: DRIVE_SYNC_JOB_POLL_MS,
      onUpdate: (job) => {
        if (!isMountedRef.current || !job) return
        const signature = getJobSignature(job)
        if (signature === activeJobSignatureRef.current) return
        activeJobSignatureRef.current = signature
        setActiveJob(job)
      },
      onComplete: (job) => {
        if (!isMountedRef.current) return
        activeJobSignatureRef.current = getJobSignature(job)
        setActiveJob(job || null)
        load({ force: true })
        handlers.onComplete?.(job)
      },
      onError: (error, job) => {
        if (!isMountedRef.current) return
        if (job) {
          activeJobSignatureRef.current = getJobSignature(job)
          setActiveJob(job)
        }
        handlers.onError?.(error, job)
      },
    })
    return queued
  }, [load])

  const beginAction = useCallback((action: BackupAction) => {
    if (actionLockRef.current) return false
    actionLockRef.current = action
    setBusy(action)
    return true
  }, [])

  const finishAction = useCallback((action: BackupAction) => {
    if (actionLockRef.current === action) actionLockRef.current = ''
    setBusy('')
  }, [])

  const cancelActiveJob = useCallback(async (job: BackupJob) => {
    if (!job?.id || actionLockRef.current) return
    if (!beginAction('cancel')) return
    try {
      const result = await withLoaderTimeout(
        () => getBackupApi().cancelSystemJob?.(job.id!, 'Cancelled from Backup page'),
        'Cancel backup job',
        SYSTEM_JOB_CANCEL_TIMEOUT_MS,
      )
      const nextJob = unwrapJob(result)
      if (nextJob && isMountedRef.current) {
        activeJobSignatureRef.current = getJobSignature(nextJob)
        setActiveJob(nextJob)
      }
      notify(copy('job_cancel_requested', 'Cancel requested'), 'info')
    } catch (error) {
      notify(`${copy('job_cancel_failed', 'Cancel failed')}: ${getErrorMessage(error, copy('unknown_error', 'Unknown error'))}`, 'error')
    } finally {
      finishAction('cancel')
    }
  }, [beginAction, copy, finishAction, notify])

  const savePreferences = async () => {
    if (!beginAction('save')) return
    try {
      await yieldToBrowser()
      const result = await withLoaderTimeout(
        () => getBackupApi().saveGoogleDriveSyncPreferences?.({
          folderName: form.folderName,
          deleteMissing: form.deleteMissing,
          enabled: form.enabled,
          syncIntervalSeconds: minutesToSyncSeconds(form.syncIntervalMinutes),
        }),
        'Save Google Drive sync preferences',
        DRIVE_SYNC_ACTION_TIMEOUT_MS,
      )
      setStatus(result?.item || status)
      dirtyFieldsRef.current.clear()
      actionHistory?.pushAction?.({
        scope: 'backup',
        entity: 'google_drive_sync',
        label: copy('drive_sync_preferences_saved', 'Google Drive sync preferences saved'),
      })
      notify(copy('saved', 'Saved'), 'success')
      window.setTimeout(() => load({ force: true }), 0)
    } catch (error) {
      notify(`${copy('save_failed', 'Save failed')}: ${getErrorMessage(error, copy('unknown_error', 'Unknown error'))}`, 'error')
    } finally {
      finishAction('save')
    }
  }

  const connectGoogleDrive = async () => {
    if (actionLockRef.current) return
    setClientIdRefused(!String(form.clientId || '').trim() && !status?.clientId)
    if (!String(form.clientId || '').trim() && !status?.clientId) {
      notify(copy('drive_sync_client_required', 'Google OAuth client ID is required'), 'error')
      return
    }
    if (status && !status.hasClientSecret) {
      notify(copy('drive_sync_secret_env_required', 'Google Drive client secret is missing from Cloudflare Worker secrets. Add it with Wrangler, then redeploy the app.'), 'error')
      return
    }

    setPendingAuthUrl('')
    if (!beginAction('connect')) return
    try {
      await yieldToBrowser()
      const result = await withLoaderTimeout(
        () => getBackupApi().startGoogleDriveSyncOauth?.({
          clientId: form.clientId,
          folderName: form.folderName,
          deleteMissing: form.deleteMissing,
          enabled: form.enabled,
          syncIntervalSeconds: minutesToSyncSeconds(form.syncIntervalMinutes),
          returnOrigin: window.location.origin,
          returnPath: window.location.pathname + window.location.search,
        }),
        'Start Google Drive connection',
        DRIVE_SYNC_OAUTH_TIMEOUT_MS,
      )
      // The backend returns the consent URL as `url` (same shape as the SSO
      // /api/auth/oauth/start endpoint). Reading `authUrl` here always yielded
      // undefined, so a *successful* start still threw -- surfacing as the
      // doubled "Google Drive connection failed: Google Drive connection failed".
      const authUrl = result?.url
      if (!authUrl) throw new Error(copy('drive_sync_connect_failed', 'Google Drive connection failed'))
      actionHistory?.pushAction?.({
        scope: 'backup',
        entity: 'google_drive_sync',
        label: copy('drive_sync_connect_started', 'Google Drive connection started'),
      })
      setPendingAuthUrl(authUrl)
      dirtyFieldsRef.current.clear()
      notify(copy('drive_sync_setup_ready', 'Google Drive setup is ready.'), 'info')
    } catch (error) {
      notify(`${copy('drive_sync_connect_failed', 'Google Drive connection failed')}: ${getErrorMessage(error, copy('unknown_error', 'Unknown error'))}`, 'error')
    } finally {
      finishAction('connect')
    }
  }

  const openGoogleDriveSetup = (): void => {
    if (!pendingAuthUrl) return
    // An installed iOS PWA has no real popup: window.open() returns a truthy
    // proxy while Safari opens the consent page as a separate app, so the
    // `if (popup)` branch below looked like success, the same-tab fallback
    // never ran, and the postMessage handshake could never arrive from
    // another app -- Drive setup sat on "setup ready" forever. Go straight to
    // the same-tab redirect there; the Worker's callback already handles an
    // openerless flow by redirecting back to this page with
    // ?drive_sync=connected|error, which the effect above consumes.
    if (isStandaloneDisplayMode()) {
      window.location.assign(pendingAuthUrl)
      return
    }
    // This explicit popup keeps an opener for the completion handshake. If a
    // browser blocks it, use the same-tab path instead; the Worker then uses
    // its safe redirect fallback and no postMessage is trusted by this tab.
    const popup = window.open(pendingAuthUrl, 'business-os-drive-oauth', 'popup,width=560,height=720')
    if (popup) {
      driveOauthPopupRef.current = popup
      popup.focus()
      setPendingAuthUrl('')
      return
    }
    window.location.assign(pendingAuthUrl)
  }

  const syncNow = async () => {
    if (!beginAction('sync')) return
    try {
      await yieldToBrowser()
      const queued = await withLoaderTimeout(
        () => getBackupApi().queueGoogleDriveSyncNow?.(),
        'Queue Google Drive sync',
        DRIVE_SYNC_QUEUE_TIMEOUT_MS,
      )
      if (queued?.item?.status === 'completed') {
        const completedJob = queued.item
        activeJobSignatureRef.current = getJobSignature(completedJob)
        setActiveJob(completedJob)
        actionHistory?.pushAction?.({
          scope: 'backup',
          entity: 'google_drive_sync',
          label: copy('drive_sync_complete', 'Drive sync complete'),
        })
        notify(completedJob.message || copy('drive_sync_complete', 'Drive sync complete'), 'success')
        load({ force: true })
        return
      }
      notify(copy('drive_sync_queued', 'Google Drive sync queued'), 'info')
      window.setTimeout(() => {
        trackQueuedJob(queued, 'Google Drive sync', {
          onComplete: (job) => {
            const summary = job?.result?.summary || {}
            actionHistory?.pushAction?.({
              scope: 'backup',
              entity: 'google_drive_sync',
              label: copy('drive_sync_complete', 'Drive sync complete'),
              undo_payload: summary,
            })
            notify(
              `${copy('drive_sync_complete', 'Drive sync complete')}: ${summary.uploaded || 0} ${copy('uploaded', 'uploaded')}, ${summary.updated || 0} ${copy('updated', 'updated')}, ${summary.skipped || 0} ${copy('skipped', 'skipped')}`,
              'success',
            )
          },
          onError: (error) => {
            notify(`${copy('drive_sync_failed', 'Drive sync failed')}: ${getErrorMessage(error, copy('unknown_error', 'Unknown error'))}`, 'error')
          },
        })
      }, 0)
    } catch (error) {
      notify(`${copy('drive_sync_failed', 'Drive sync failed')}: ${getErrorMessage(error, copy('unknown_error', 'Unknown error'))}`, 'error')
    } finally {
      finishAction('sync')
    }
  }

  const stageForRestore = async (fileId = '') => {
    if (!canRestore) return notify(copy('no_permission', 'No permission'), 'error')
    if (!beginAction('stage-restore')) return
    try {
      await yieldToBrowser()
      const queued = await withLoaderTimeout(
        () => getBackupApi().queueGoogleDriveRestoreStage?.(fileId),
        'Queue Google Drive restore staging',
        DRIVE_SYNC_QUEUE_TIMEOUT_MS,
      )
      notify(copy('drive_restore_stage_queued', 'Drive restore staging queued'), 'info')
      window.setTimeout(() => {
        trackQueuedJob(queued, 'Google Drive restore staging', {
          onComplete: (job) => {
            const backupKey = String(job?.result?.backupKey || '').trim()
            if (!backupKey) {
              notify(copy('drive_restore_stage_missing_key', 'Drive backup was staged but no restore key was returned.'), 'error')
              return
            }
            const refusal = (job?.result as { validation?: { restoreErrorCode?: string } } | undefined)?.validation?.restoreErrorCode
            if (isRefusedSetCode(refusal)) {
              onRestoreRefused?.(refusal)
              return
            }
            actionHistory?.pushAction?.({
              scope: 'backup',
              entity: 'google_drive_restore_stage',
              label: copy('drive_restore_stage_complete', 'Drive backup staged and validated'),
              undo_payload: { backupKey },
            })
            notify(driveCopyReadyText(job?.result?.shop, copy), 'success')
            onRestoreStaged?.(backupKey)
          },
          onError: (error, job) => {
            if (driveCopiesToChoose(job || null)) return notify(copy('drive_copy_choose', 'Choose a copy to prepare'), 'info')
            notify(`${copy('drive_restore_stage_failed', 'Drive restore staging failed')}: ${getErrorMessage(error, copy('unknown_error', 'Unknown error'))}`, 'error')
          },
        })
      }, 0)
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === 'drive_copy_busy') return notify(copy('drive_copy_busy', 'Another copy is being prepared. Try again when it is done.'), 'warning')
      notify(`${copy('drive_restore_stage_failed', 'Drive restore staging failed')}: ${getErrorMessage(error, copy('unknown_error', 'Unknown error'))}`, 'error')
    } finally {
      finishAction('stage-restore')
    }
  }

  const disconnect = async () => {
    if (actionLockRef.current) return
    if (!(await askDriveConfirm({
      title: copy('disconnect', 'Disconnect'),
      message: copy('drive_sync_disconnect_confirm', 'Disconnect Google Drive sync from this app?'),
      confirmLabel: copy('disconnect', 'Disconnect'),
      cancelLabel: copy('cancel', 'Cancel'),
      danger: true,
    }))) return
    if (!beginAction('disconnect')) return
    try {
      await yieldToBrowser()
      await withLoaderTimeout(
        () => getBackupApi().disconnectGoogleDriveSync?.(),
        'Disconnect Google Drive sync',
        DRIVE_SYNC_ACTION_TIMEOUT_MS,
      )
      window.setTimeout(() => load({ force: true }), 0)
      actionHistory?.pushAction?.({
        scope: 'backup',
        entity: 'google_drive_sync',
        label: copy('drive_sync_disconnected', 'Google Drive disconnected'),
      })
      notify(copy('drive_sync_disconnected', 'Google Drive disconnected'), 'success')
    } catch (error) {
      notify(`${copy('failed', 'Failed')}: ${getErrorMessage(error, copy('unknown_error', 'Unknown error'))}`, 'error')
    } finally {
      finishAction('disconnect')
    }
  }

  const forgetCredentials = async () => {
    if (actionLockRef.current) return
    if (!(await askDriveConfirm({
      title: copy('drive_sync_forget_credentials', 'Forget app credentials'),
      message: copy('drive_sync_forget_credentials_confirm', 'Forget the saved Google Drive app credentials? This clears the client ID, client secret, and redirect URI defaults until you enter them again.'),
      confirmLabel: copy('drive_sync_forget_credentials', 'Forget app credentials'),
      cancelLabel: copy('cancel', 'Cancel'),
      danger: true,
    }))) return
    if (!beginAction('forget')) return
    try {
      await yieldToBrowser()
      await withLoaderTimeout(
        () => getBackupApi().forgetGoogleDriveSyncCredentials?.({ confirm: true }),
        'Forget Google Drive credentials',
        DRIVE_SYNC_ACTION_TIMEOUT_MS,
      )
      setForm((current) => ({
        ...current,
        clientId: '',
      }))
      window.setTimeout(() => load({ force: true }), 0)
      actionHistory?.pushAction?.({
        scope: 'backup',
        entity: 'google_drive_sync',
        label: copy('drive_sync_credentials_forgotten', 'Saved Google Drive app credentials were removed'),
      })
      notify(copy('drive_sync_credentials_forgotten', 'Saved Google Drive app credentials were removed'), 'success')
    } catch (error) {
      notify(`${copy('failed', 'Failed')}: ${getErrorMessage(error, copy('unknown_error', 'Unknown error'))}`, 'error')
    } finally {
      finishAction('forget')
    }
  }

  const copiesToChoose = driveCopiesToChoose(activeJob)
  const activeDriveJobRunning = ['queued', 'running', 'cancelling'].includes(String(activeJob?.status || '').toLowerCase())

  if (status?.configured === false) {
    return (
      <div className="card flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between" data-testid="backup-drive-not-set-up">
        <div className="text-sm text-gray-600 dark:text-gray-300">
          <p className="flex items-center gap-2">
            <Cloud className="h-4 w-4 shrink-0" />
            {copy('drive_sync_not_set_up', 'Google Drive is not set up for this shop.')}
          </p>
          {status.connected && status.lastSyncedAt ? (
            <p className="mt-1 text-amber-700 dark:text-amber-300">
              {copy('drive_sync_no_copies_since', 'No Drive copies since {date}.').replace('{date}', formatDateTime(status.lastSyncedAt))}
            </p>
          ) : null}
        </div>
        {canControl && status.connected ? (
          <PathActionButton data-testid="backup-drive-disconnect-stored" onClick={disconnect} disabled={!!busy}>
            <Link2Off className="h-4 w-4" />
            {busy === 'disconnect' ? copy('disconnecting', 'Disconnecting...') : copy('disconnect', 'Disconnect')}
          </PathActionButton>
        ) : null}
        {driveConfirmDialog}
      </div>
    )
  }

  return (
    <div className="card p-5 sm:p-6">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
        <div>
          <h2 className="mb-1 flex items-center gap-2 text-base font-semibold text-gray-900 dark:text-white">
            <Cloud className="h-4 w-4 text-blue-600 dark:text-blue-400" />
            {copy('drive_sync_title', 'Google Drive Sync')}
          </h2>
          <p className="text-sm text-gray-500 dark:text-gray-400">
            {copy('drive_sync_desc', 'Mirror Cloudflare backups to Google Drive on a background schedule.')}
          </p>
          <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
            <Sentences text={copy('drive_sync_images_note', 'A Google Drive copy restores images only while they are still kept in the app’s own backups. Any image no longer kept is listed as missing when you restore.')} />
          </p>
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          <SectionChip label={copy('status', 'Status')} value={status?.connected ? copy('connected', 'Connected') : copy('not_connected', 'Not connected')} tone={status?.connected ? 'blue' : 'amber'} />
          <SectionChip label={copy('last_sync', 'Last sync')} value={status?.lastSyncedAt ? formatDateTime(status.lastSyncedAt) : '--'} />
        </div>
      </div>

      <div className="mt-4 grid gap-3 lg:grid-cols-2">
        <label className="grid gap-1.5 text-sm text-gray-600 dark:text-gray-300">
          <span>{copy('drive_sync_client_id', 'OAuth client ID')}<RequiredMark /></span>
          <input
            id="drive-sync-client-id"
            name="drive_sync_client_id"
            aria-required="true"
            aria-invalid={clientIdRefused && !String(form.clientId || '').trim() ? true : undefined}
            className={`input ${clientIdRefused && !String(form.clientId || '').trim() ? INVALID_INPUT_CLASS : ''}`}
            autoComplete="off"
            value={form.clientId}
            onChange={(event) => updateDraftField('clientId', event.target.value)}
            placeholder="xxxxxxxx.apps.googleusercontent.com"
          />
        </label>
        <div className="rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 text-sm text-gray-600 dark:border-zinc-700 dark:bg-zinc-800/70 dark:text-gray-300">
          <div className="font-medium text-gray-800 dark:text-gray-100">{copy('drive_sync_client_secret', 'OAuth client secret')}</div>
          <div className={`mt-1 text-xs font-semibold ${status?.hasClientSecret ? 'text-emerald-700 dark:text-emerald-300' : 'text-amber-700 dark:text-amber-300'}`}>
            {status?.hasClientSecret
              ? copy('drive_sync_secret_env_configured', 'Stored as a Worker secret')
              : copy('drive_sync_secret_env_missing', 'Not set as a Worker secret')}
          </div>
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            <Sentences text={copy('drive_sync_secret_env_note', 'The secret is never typed or shown in the browser. Store it as a Cloudflare Worker secret when Google Drive sync is enabled.')} />
          </p>
        </div>
        <label className="grid gap-1.5 text-sm text-gray-600 dark:text-gray-300">
          <span>{copy('drive_sync_folder_name', 'Drive folder name')}</span>
          <input
            id="drive-sync-folder-name"
            name="drive_sync_folder_name"
            className="input"
            autoComplete="off"
            value={form.folderName}
            onChange={(event) => updateDraftField('folderName', event.target.value)}
            placeholder="Business OS Sync"
          />
        </label>
        <label className="grid gap-1.5 text-sm text-gray-600 dark:text-gray-300">
          <span id="drive-sync-interval-label">{copy('drive_sync_interval', 'Sync interval (mins)')}</span>
          <input
            id="drive-sync-interval"
            name="drive_sync_interval_minutes"
            type="number"
            min={DRIVE_SYNC_MIN_INTERVAL_MINUTES}
            max={DRIVE_SYNC_MAX_INTERVAL_MINUTES}
            step="30"
            className="input"
            autoComplete="off"
            aria-labelledby="drive-sync-interval-label"
            value={form.syncIntervalMinutes}
            onChange={(event) => updateDraftField('syncIntervalMinutes', event.target.value)}
          />
          <div className="flex flex-wrap gap-1.5">
            {DRIVE_SYNC_PRESET_HOURS.map((hours) => (
              <button
                key={hours}
                type="button"
                data-testid={`backup-drive-preset-${hours}h`}
                className={`rounded-full border px-2.5 py-1 text-xs font-medium transition ${
                  Number(form.syncIntervalMinutes) === hours * 60
                    ? 'border-blue-500 bg-blue-600 text-white'
                    : 'border-gray-200 bg-white text-gray-600 hover:border-blue-300 hover:text-blue-700 dark:border-zinc-700 dark:bg-zinc-900 dark:text-gray-300'
                }`}
                onClick={() => applyDriveIntervalPreset(hours)}
              >
                {hours}h
              </button>
            ))}
          </div>
          <p className="text-xs text-gray-500 dark:text-gray-400">
            <Sentences text={copy('drive_sync_interval_note', 'The app checks every 6 hours by default (quick choices 1, 3, 6, 12, or 24 hours), but a backup is made only once a day after the shop closes, so Google Drive usually receives one new copy a day. Google Drive keeps up to 10 backup versions.')} />
          </p>
        </label>
      </div>

      <div className="mt-3 grid gap-2 sm:grid-cols-2">
        <label className="flex items-center gap-2 rounded-xl border border-gray-200 px-3 py-2 text-sm text-gray-600 dark:border-zinc-700 dark:text-gray-300">
          <input
            type="checkbox"
            checked={!!form.enabled}
            onChange={(event) => updateDraftField('enabled', event.target.checked)}
          />
          <span>{copy('drive_sync_enabled', 'Enable background sync')}</span>
        </label>
        <label className="flex items-center gap-2 rounded-xl border border-gray-200 px-3 py-2 text-sm text-gray-600 dark:border-zinc-700 dark:text-gray-300">
          <input
            type="checkbox"
            checked={!!form.deleteMissing}
            onChange={(event) => updateDraftField('deleteMissing', event.target.checked)}
          />
          <span>{copy('drive_sync_delete_missing', 'Delete Drive files removed locally')}</span>
        </label>
      </div>

      <div className="mt-3 rounded-2xl border border-blue-100 bg-blue-50/70 p-4 text-sm text-blue-800 dark:border-blue-900/40 dark:bg-blue-900/10 dark:text-blue-100">
        <div className="font-medium">{copy('drive_sync_redirect_uri', 'Redirect URI')}</div>
        <div className="mt-1 break-all font-mono text-xs">{status?.redirectUri || '--'}</div>
        <div className="mt-2 text-xs text-blue-700 dark:text-blue-200">
          {copy('drive_sync_setup_note', 'Add this exact redirect URI to your Google OAuth client, then connect the Drive account that should store the mirrored app data folder.')}
        </div>
        <div className="mt-2 text-xs text-blue-700 dark:text-blue-200">
          <Sentences text={copy('drive_sync_credential_retention_note', 'Disconnect keeps these app credentials in place so reconnecting stays easy. Use Forget app credentials only when you intentionally want to remove them.')} />
        </div>
      </div>

      {status?.connected && (status?.connectedEmail || status?.connectedName) ? (
        <div className="mt-3 text-sm text-gray-500 dark:text-gray-400">
          {copy('drive_sync_connected_as', 'Connected as')} {status.connectedName || status.connectedEmail}
          {status.connectedName && status.connectedEmail ? ` (${status.connectedEmail})` : ''}
        </div>
      ) : null}

      {!status?.connected && (status?.connectedEmail || status?.connectedName) ? (
        <div className="mt-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800 dark:border-amber-700/40 dark:bg-amber-900/20 dark:text-amber-100">
          {copy('drive_sync_previous_account', 'Previous Google account')}: {status.connectedName || status.connectedEmail}
          {status.connectedName && status.connectedEmail ? ` (${status.connectedEmail})` : ''}. {copy('drive_sync_reconnect_required', 'Reconnect to resume Drive sync.')}
        </div>
      ) : null}

      {pendingAuthUrl ? (
        <div className="mt-3 rounded-xl border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-800 dark:border-blue-900/40 dark:bg-blue-900/20 dark:text-blue-100">
          <div className="font-medium">{copy('drive_sync_setup_ready', 'Google Drive setup is ready.')}</div>
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              className="btn-primary inline-flex items-center gap-1.5 px-3 py-2 text-xs"
              onClick={openGoogleDriveSetup}
            >
              <Link2 className="h-4 w-4" />
              {copy('drive_sync_open_setup', 'Open Google Drive setup')}
            </button>
            <button type="button" className="btn-secondary px-3 py-2 text-xs" onClick={() => setPendingAuthUrl('')}>
              {copy('dismiss', 'Dismiss')}
            </button>
          </div>
        </div>
      ) : null}

      {status?.lastError ? (
        <div className="ui-error mt-3">
          <Sentences text={status.lastError} />
        </div>
      ) : null}

      <LoadingWatchdog
        loading={!!busy}
        timeoutMs={6000}
        label={copy('checking', 'Checking...')}
        details={busy ? `Google Drive action: ${busy}` : ''}
      />

      {canRestore && copiesToChoose ? (
        <DriveCopyChoice copies={copiesToChoose} copy={copy} disabled={!!busy} onChoose={(fileId) => { void stageForRestore(fileId) }} onClose={() => setActiveJob(null)} />
      ) : (
        <JobProgressCard job={activeJob} copy={copy} onClear={() => setActiveJob(null)} onCancel={cancelActiveJob} />
      )}

      <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:flex-wrap">
        {canControl ? (
          <PrimaryActionButton data-testid="backup-drive-save" onClick={savePreferences} disabled={!!busy}>
            {busy === 'save' ? copy('saving', 'Saving...') : copy('save', 'Save')}
          </PrimaryActionButton>
        ) : null}
        {canControl ? (
          <PathActionButton data-testid="backup-drive-connect" onClick={connectGoogleDrive} disabled={!!busy}>
            <Link2 className="h-4 w-4" />
            {busy === 'connect' ? copy('connecting', 'Connecting...') : copy('drive_sync_connect', status?.connected ? 'Reconnect' : 'Connect Google Drive')}
          </PathActionButton>
        ) : null}
        <PathActionButton data-testid="backup-drive-sync-now" onClick={syncNow} disabled={!!busy || activeDriveJobRunning || !status?.connected}>
          <RefreshCw className="h-4 w-4" />
          {busy === 'sync' ? copy('syncing', 'Syncing...') : copy('drive_sync_sync_now', 'Sync now')}
        </PathActionButton>
        {canRestore ? (
          <PathActionButton data-testid="backup-drive-stage-restore" onClick={() => { void stageForRestore() }} disabled={!!busy || activeDriveJobRunning || !status?.connected}>
            <ArchiveRestore className="h-4 w-4" />
            {busy === 'stage-restore' ? copy('working', 'Working...') : copy('drive_restore_stage', 'Stage latest for restore')}
          </PathActionButton>
        ) : null}
        {canControl && status?.connected ? (
          <PathActionButton data-testid="backup-drive-disconnect" onClick={disconnect} disabled={!!busy}>
            <Link2Off className="h-4 w-4" />
            {busy === 'disconnect' ? copy('disconnecting', 'Disconnecting...') : copy('disconnect', 'Disconnect')}
          </PathActionButton>
        ) : null}
        {canControl ? (
          <PathActionButton data-testid="backup-drive-forget" onClick={forgetCredentials} disabled={!!busy}>
            <Link2Off className="h-4 w-4" />
            {busy === 'forget' ? copy('forgetting', 'Forgetting...') : copy('drive_sync_forget_credentials', 'Forget app credentials')}
          </PathActionButton>
        ) : null}
      </div>
      {driveConfirmDialog}
    </div>
  )
}

function BackupOverview({ copy, onSelect, driveInPlan = true }: BackupOverviewProps) {
  const entries: Array<{
    id: BackupSectionId
    icon: typeof CheckCircle2
    title: string
    body: string
  }> = [
    {
      id: 'doctor',
      icon: CheckCircle2,
      title: copy('integration_doctor_title', 'Integration doctor'),
      body: copy('backup_overview_doctor_desc', 'Run checks only when you need storage, Drive, auth, or package diagnostics.'),
    },
    {
      id: 'export',
      icon: FolderOutput,
      title: copy('export_backup_title', 'Export backup'),
      body: copy('backup_overview_export_desc', 'Create a Cloudflare R2 backup without blocking the page.'),
    },
    {
      id: 'restore',
      icon: FolderInput,
      title: copy('import_backup_title', 'Restore backup'),
      body: copy('backup_overview_restore_desc', 'Validate a backup folder before any restore action.'),
    },
    {
      id: 'drive',
      icon: Cloud,
      title: copy('drive_sync_title', 'Google Drive Sync'),
      body: copy('backup_overview_drive_desc', 'Connect, sync, and troubleshoot Drive separately from backup jobs.'),
    },
    {
      id: 'maintenance',
      icon: HardDriveDownload,
      title: copy('advanced_maintenance', 'Advanced maintenance'),
      body: copy('backup_overview_maintenance_desc', 'Open reset tools only when you intentionally need them.'),
    },
  ]

  return (
    <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
      {entries.filter((entry) => driveInPlan || entry.id !== 'drive').map((entry) => {
        const Icon = entry.icon
        return (
          <button
            key={entry.id}
            type="button"
            data-testid={`backup-overview-${entry.id}`}
            className="min-h-[112px] rounded-2xl border border-gray-200 bg-white p-4 text-left shadow-sm transition hover:border-blue-200 hover:bg-blue-50/60 focus:outline-none focus:ring-2 focus:ring-blue-500 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:border-blue-800 dark:hover:bg-blue-950/20"
            onClick={() => onSelect(entry.id)}
          >
            <div className="flex items-start gap-3">
              <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl bg-blue-50 text-blue-700 dark:bg-blue-950/40 dark:text-blue-200">
                <Icon className="h-4 w-4" />
              </span>
              <div className="min-w-0">
                <div className="text-sm font-semibold text-gray-900 dark:text-white">{entry.title}</div>
                <div className="mt-1 text-xs leading-5 text-gray-500 dark:text-gray-400">{entry.body}</div>
              </div>
            </div>
          </button>
        )
      })}
    </div>
  )
}

const MemoIntegrationDoctorCard = memo(IntegrationDoctorCard)
const MemoGoogleDriveSyncSection = memo(GoogleDriveSyncSection)
const MemoBackupOverview = memo(BackupOverview)

// A plan without Google Drive hides the whole section, but a connection stored earlier must stay removable.
// Shows nothing when nothing is stored.
function DriveRemovalOnly({ copy, notify, askToConfirm, active }: {
  copy: CopyFn
  notify: NotifyFn
  askToConfirm: (options: Record<string, unknown>) => Promise<boolean>
  active: boolean
}) {
  const [stored, setStored] = useState(false)
  const [working, setWorking] = useState(false)
  useEffect(() => {
    if (!active) return undefined
    let alive = true
    withLoaderTimeout(() => getBackupApi().getGoogleDriveSyncStatus?.(), 'Drive sync status', DRIVE_SYNC_STATUS_TIMEOUT_MS)
      .then((result) => { if (alive) setStored(!!(result?.item?.connected || result?.item?.hasClientSecret)) })
      .catch(() => { if (alive) setStored(false) })
    return () => { alive = false }
  }, [active])
  if (!stored) return null
  const remove = async () => {
    if (working) return
    if (!(await askToConfirm({
      title: copy('disconnect', 'Disconnect'),
      message: copy('drive_sync_disconnect_confirm', 'Disconnect Google Drive sync from this app?'),
      confirmLabel: copy('disconnect', 'Disconnect'),
      cancelLabel: copy('cancel', 'Cancel'),
      danger: true,
    }))) return
    setWorking(true)
    try {
      await withLoaderTimeout(() => getBackupApi().disconnectGoogleDriveSync?.(), 'Disconnect Google Drive sync', DRIVE_SYNC_ACTION_TIMEOUT_MS)
      await withLoaderTimeout(() => getBackupApi().forgetGoogleDriveSyncCredentials?.({ confirm: true }), 'Forget Google Drive credentials', DRIVE_SYNC_ACTION_TIMEOUT_MS)
      setStored(false)
      notify(copy('drive_sync_disconnected', 'Google Drive disconnected'), 'success')
    } catch (error) {
      notify(`${copy('failed', 'Failed')}: ${getErrorMessage(error, copy('unknown_error', 'Unknown error'))}`, 'error')
    } finally {
      setWorking(false)
    }
  }
  return (
    <div className="card flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between" data-testid="backup-drive-removal-only">
      <p className="text-sm text-gray-600 dark:text-gray-300"><Sentences text={copy('plan_drive_remove_stored', 'Google Drive is not in your plan. A saved connection is still stored.')} /></p>
      <PathActionButton data-testid="backup-drive-removal" onClick={remove} disabled={working}>
        <Link2Off className="h-4 w-4" />
        {working ? copy('disconnecting', 'Disconnecting...') : copy('disconnect', 'Disconnect')}
      </PathActionButton>
    </div>
  )
}


export default function Backup() {
  const { t, notify, hasPermission, hasFeature, user } = useApp()
  const driveInPlan = hasFeature('gdrive')
  const autoBackupInPlan = hasFeature('backup_auto')
  const copy = useCopy(t)
  const { askToConfirm, confirmDialog } = useConfirmDialog()
  // E4: renders inside the Settings hub now.
  const isActive = useIsPageActive('settings')
  const [historyReady, setHistoryReady] = useState(false)
  const actionHistory = useActionHistory({ limit: 3, notify, scope: 'backup', enabled: historyReady, user }) as ActionHistoryValue
  const [loading, setLoading] = useState<BackupAction>('')
  const [folderExportPath, setFolderExportPath] = useState('')
  const [folderImportPath, setFolderImportPath] = useState('')
  const [restorePassword, setRestorePassword] = useState('')
  const [restoreRefused, setRestoreRefused] = useState(false)
  const [activeJob, setActiveJob] = useState<BackupJob | null>(null)
  const [advancedMaintenanceOpen, setAdvancedMaintenanceOpen] = useState(false)
  const [maintenanceTier, setMaintenanceTier] = useState<'section' | 'data' | 'migration' | 'factory'>('section')
  const [requestedBackupSection, setBackupSection] = useState<BackupSectionId>('all')
  const backupSection = resolveBackupSection(requestedBackupSection, driveInPlan)
  // Bumped after every restore request that fails, so the maintenance banner re-reads its state at once.
  const [maintenanceSignal, setMaintenanceSignal] = useState(0)
  const aliveRef = useRef(true)
  const jobStopRef = useRef<StopFn | null>(null)
  const activeJobSignatureRef = useRef('')
  const actionLockRef = useRef<BackupAction>('')
  const showBackupSection = (sectionId: BackupSectionId) => backupSection === sectionId
  const backupSectionOptions = BACKUP_SECTION_OPTIONS.filter((option) => driveInPlan || option.value !== 'drive').map((option) => ({
    value: option.value,
    label: copy(option.labelKey, option.label),
    hint: copy(option.hintKey, option.hint),
  }))
  const handleBackupSectionChange = useCallback((value: string) => {
    if (isBackupSectionId(value)) setBackupSection(value)
  }, [])
  const handleDriveRestoreStaged = useCallback((backupKey: string) => {
    setFolderImportPath(backupKey)
    setBackupSection('restore')
  }, [])
  // The name under which the data from before the last restore was saved: what to type here to go back to it.
  const [savedBefore, setSavedBefore] = useState('')
  // Stays on the page until the next try: a notice alone goes away before its last sentence is read.
  const [refusedSet, setRefusedSet] = useState<RefusedSetCode | null>(null)
  const refusedSetText = useMemo<Record<RefusedSetCode, string>>(() => ({
    restore_too_large: copy('restore_too_large', 'There is too much data to restore in one go. Nothing was changed. To go back in time, ask your provider: the database keeps its own history (Cloudflare: 30 days, Free plan 7 days).'),
    restore_newer_version: copy('restore_newer_version', 'This backup comes from a newer version of the system. Nothing was changed. Update the system first, then restore it.'),
    restore_unreadable: copy('restore_unreadable', 'This backup file is incomplete or cannot be read. Nothing was changed. Choose another backup.'),
    restore_not_found: copy('restore_not_found', 'There is no backup with this name. Nothing was changed. Check the name.'),
    restore_parts_missing: copy('restore_parts_missing', 'This backup lacks tables that belong with the others. Nothing was changed. Choose a complete backup.'),
    restore_rows_refused: copy('restore_rows_refused', 'This backup holds rows that the system no longer accepts. Nothing was changed. Choose another backup.'),
    restore_data_changed: copy('restore_data_changed', 'Something was saved during the backup. No data was changed. Try again.'),
    restore_import_open: copy('restore_import_open', 'An import or a bulk delete is not finished. Nothing was changed. Finish or cancel it, then try again.'),
  }), [copy])
  const refuseSet = useCallback((code: RefusedSetCode) => {
    setRefusedSet(code)
    notify(refusedSetText[code], 'error')
  }, [notify, refusedSetText])

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      actionLockRef.current = ''
      jobStopRef.current?.()
    }
  }, [])

  useEffect(() => {
    if (!isActive) {
      setHistoryReady(false)
      return undefined
    }
    setHistoryReady(true)
    return undefined
  }, [isActive])

  const beginBackupAction = useCallback((action: BackupAction) => {
    if (actionLockRef.current) return false
    actionLockRef.current = action
    setLoading(action)
    return true
  }, [])

  const finishBackupAction = useCallback((action: BackupAction) => {
    if (actionLockRef.current === action) actionLockRef.current = ''
    if (aliveRef.current) setLoading((current) => (current === action ? '' : current))
  }, [])

  const handleFolderExport = async () => {
    if (actionLockRef.current) return
    if (!hasPermission('backup')) return notify(copy('no_permission', 'No permission'), 'error')
    const exportDestination = String(folderExportPath || '').trim()
    if (!beginBackupAction('folder-export')) return
    try {
      await yieldToBrowser()
      const queued = await withLoaderTimeout(
        () => getBackupApi().queueBackupFolderExport?.(exportDestination),
        'Queue backup export',
        BACKUP_JOB_QUEUE_TIMEOUT_MS,
      )
      const jobId = queued?.job_id || queued?.item?.id
      if (jobId) {
        const queuedJob = queued.item || { id: jobId, status: 'queued', progress: 0, message: copy('backup_export_queued', 'Backup export queued') }
        activeJobSignatureRef.current = getJobSignature(queuedJob)
        setActiveJob(queuedJob)
      }
      if (jobId) {
        notify(copy('backup_export_queued', 'Backup export queued'), 'info')
        jobStopRef.current?.()
        window.setTimeout(() => {
          jobStopRef.current = startJobWatcher(jobId, {
            reason: 'backup export',
            pollMs: 2000,
            onUpdate: (job) => {
              if (!aliveRef.current || !job) return
              const signature = getJobSignature(job)
              if (signature === activeJobSignatureRef.current) return
              activeJobSignatureRef.current = signature
              setActiveJob(job)
            },
            onComplete: (job) => {
              if (!aliveRef.current) return
              if (job) {
                activeJobSignatureRef.current = getJobSignature(job)
                setActiveJob(job)
              }
              const result = job?.result || {}
              actionHistory.pushAction({
                scope: 'backup',
                entity: 'backup',
                label: copy('export_backup_success', 'Backup exported successfully'),
                redo_payload: { packageId: result.packageId || '', objectPrefix: result.objectPrefix || '', destinationDir: exportDestination || 'default' },
              })
              notify(copy('export_backup_success', 'Backup exported successfully'), 'success')
              if (job?.result?.localPath) setFolderImportPath(job.result.localPath)
              setLoading('')
            },
            onError: (error, job) => {
              if (job && aliveRef.current) {
                activeJobSignatureRef.current = getJobSignature(job)
                setActiveJob(job)
              }
              if (aliveRef.current) notify(`${copy('export_failed', 'Export failed')}: ${getErrorMessage(error, copy('unknown_error', 'Unknown error'))}`, 'error')
              if (aliveRef.current) setLoading('')
            },
          })
        }, 0)
        return
      }
      throw new Error(copy('backup_job_not_queued', 'Backup job could not be queued. Run Doctor or restart the app.'))
    } catch (error) {
      notify(`${copy('export_failed', 'Export failed')}: ${getErrorMessage(error, copy('unknown_error', 'Unknown error'))}`, 'error')
    } finally {
      finishBackupAction('folder-export')
    }
  }

  const handleFolderImport = async () => {
    if (actionLockRef.current) return
    // Restore requires 'backup_restore' specifically, not just 'backup' --
    // matches the backend gate in routes/backups.ts. These used to be the
    // same check (backup_restore silently fell back to backup) which meant
    // granting someone "Backup export" also silently gave them full
    // database restore power; fixed both sides together this session.
    if (!hasPermission('backup_restore')) return notify(copy('no_permission', 'No permission'), 'error')
    if (!isAdminControlUser(user)) return notify(copy('restore_builtin_admin_only', 'Only an administrator can restore a backup. No data was changed.'), 'error')
    if (!folderImportPath) return notify(copy('choose_folder_first', 'Choose a folder first'), 'error')
    setRestoreRefused(!restorePassword)
    if (!restorePassword) return notify(copy('current_password_required', 'Enter your current password to confirm. No data was changed.'), 'error')
    if (!(await askToConfirm({
      title: copy('import_backup', 'Import Backup'),
      message: copy('import_backup_warning', 'This replaces all data with the backup. The present data is backed up first.'),
      items: [{ label: copy('backup_folder', 'Folder'), value: folderImportPath }],
      note: copy('restore_keep_page_open', 'Keep this page open until the restore is finished.'),
      confirmLabel: copy('continue', 'Continue'),
      cancelLabel: copy('cancel', 'Cancel'),
    }))) {
      setRestorePassword('')
      return
    }
    await restoreFrom(folderImportPath, restorePassword)
  }

  // The Restore button and the banner's Run again: the caller has checked the account, asked for the password and confirmed.
  const restoreFrom = async (sourceDir: string, currentPassword: string, withoutBackup = false): Promise<void> => {
    if (!beginBackupAction('folder-import')) return
    setRefusedSet(null)
    setSavedBefore('')
    let presentNotSaved = false
    try {
      await yieldToBrowser()
      const queued = await withLoaderTimeout(
        () => Promise.resolve(getBackupApi().queueBackupFolderRestore?.(sourceDir, { currentPassword, ...(withoutBackup ? { withoutBackup } : {}) }))
          .catch((error: unknown) => { throw translateStepUpRefusal(error, copy) }),
        'Queue backup restore',
        BACKUP_RESTORE_UI_TIMEOUT_MS,
      )
      const jobId = queued?.job_id || queued?.item?.id
      if (jobId) {
        const queuedJob = queued.item || { id: jobId, status: 'queued', progress: 0, message: copy('backup_restore_queued', 'Backup restore queued') }
        activeJobSignatureRef.current = getJobSignature(queuedJob)
        setActiveJob(queuedJob)
        setSavedBefore(String(queuedJob.result?.restore?.presentBackup || '').split('/').pop() || '')
      }
      if (jobId) {
        notify(copy('backup_restore_queued', 'Backup restore queued'), 'info')
        jobStopRef.current?.()
        window.setTimeout(() => {
          jobStopRef.current = startJobWatcher(jobId, {
            reason: 'backup restore',
            pollMs: 2000,
            onUpdate: (job) => {
              if (!aliveRef.current || !job) return
              const signature = getJobSignature(job)
              if (signature === activeJobSignatureRef.current) return
              activeJobSignatureRef.current = signature
              setActiveJob(job)
            },
            onComplete: (job) => {
              if (!aliveRef.current) return
              if (job) {
                activeJobSignatureRef.current = getJobSignature(job)
                setActiveJob(job)
              }
              const result = job?.result || {}
              actionHistory.pushAction({
                scope: 'backup',
                entity: 'backup',
                label: copy('backup_restore_validated', 'Backup restore validated'),
                undo_payload: { sourceDir, manifest: result.manifest || null },
              })
              notify(copy('backup_restore_validated', 'Backup restore validated'), 'success')
              setLoading('')
            },
            onError: (error, job) => {
              if (job && aliveRef.current) {
                activeJobSignatureRef.current = getJobSignature(job)
                setActiveJob(job)
              }
              if (aliveRef.current) notify(`${copy('import_failed', 'Import failed')}: ${getErrorMessage(error, copy('unknown_error', 'Unknown error'))}`, 'error')
              if (aliveRef.current) setLoading('')
            },
          })
        }, 0)
        return
      }
      throw new Error(copy('backup_restore_job_not_queued', 'Restore job could not be queued. Run Doctor or restart the app.'))
    } catch (error) {
      // A failed restore may have left maintenance on: let the banner say so now rather than at its next poll.
      if (aliveRef.current) setMaintenanceSignal((count) => count + 1)
      if (isRestoreAuditNotRecordedError(error)) {
        // The data IS restored; only its audit record is missing, and the Worker keeps writes paused until
        // maintenance is cleared. Not an "Import failed": say what to do (the banner offers the way out).
        notify(copy('restore_audit_not_recorded', 'The backup data was restored, but the restore could not be recorded in the audit log, so writes stay paused. Clear maintenance, then run the same restore again.'), 'error')
      } else if (isRefusedSetCode((error as { code?: unknown } | null)?.code)) {
        refuseSet((error as { code: RefusedSetCode }).code)
      } else if (!withoutBackup && (error as { code?: unknown } | null)?.code === 'restore_backup_failed') {
        presentNotSaved = true
      } else {
        notify(`${copy('import_failed', 'Import failed')}: ${getErrorMessage(error, copy('unknown_error', 'Unknown error'))}`, 'error')
      }
    } finally {
      setRestorePassword('')
      finishBackupAction('folder-import')
    }
    if (presentNotSaved && aliveRef.current && await askToConfirm(restoreWithoutBackupQuestion(copy, sourceDir))) await restoreFrom(sourceDir, currentPassword, true)
  }

  const activeBackupJobRunning = ['queued', 'running', 'cancelling'].includes(String(activeJob?.status || '').toLowerCase())

  const cancelActiveBackupJob = useCallback(async (job: BackupJob) => {
    if (!job?.id || actionLockRef.current) return
    if (!beginBackupAction('cancel')) return
    try {
      const result = await withLoaderTimeout(
        () => getBackupApi().cancelSystemJob?.(job.id!, 'Cancelled from Backup page'),
        'Cancel backup job',
        SYSTEM_JOB_CANCEL_TIMEOUT_MS,
      )
      const nextJob = unwrapJob(result)
      if (nextJob && aliveRef.current) {
        activeJobSignatureRef.current = getJobSignature(nextJob)
        setActiveJob(nextJob)
      }
      notify(copy('job_cancel_requested', 'Cancel requested'), 'info')
    } catch (error) {
      notify(`${copy('job_cancel_failed', 'Cancel failed')}: ${getErrorMessage(error, copy('unknown_error', 'Unknown error'))}`, 'error')
    } finally {
      finishBackupAction('cancel')
    }
  }, [beginBackupAction, copy, finishBackupAction, notify])

  return (
    <div className="page-scroll p-4 sm:p-6">
      <div className="mx-auto max-w-6xl space-y-4">
        <PageHeader
          icon={HardDriveDownload}
          tone="blue"
          title={copy('backup', 'Backup')}
          subtitle={copy('backup_page_subtitle', 'Create, restore, and verify full backups.', 'បង្កើត ស្ដារ និងពិនិត្យ backup ពេញលេញ។')}
          historySlot={<ActionHistoryBar history={actionHistory} className="flex-shrink-0" t={t} showLabel />}
        />
        <RestoreMaintenanceBanner copy={copy} notify={notify} refreshSignal={maintenanceSignal} onRunAgain={hasPermission('backup_restore') && isAdminControlUser(user) ? restoreFrom : undefined} />
        {refusedSet ? (
          <div role="alert" data-testid="backup-restore-refused" className="flex items-start gap-2 rounded-xl border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-200">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 leading-relaxed"><Sentences text={refusedSetText[refusedSet]} /></span>
          </div>
        ) : null}
        {savedBefore ? (
          <div role="status" data-testid="backup-restore-saved-before" className="rounded-xl border border-blue-200 bg-blue-50 px-3 py-2 text-sm text-blue-800 dark:border-blue-900/60 dark:bg-blue-950/30 dark:text-blue-200">
            {copy('restore_saved_before', 'The data from before this restore is saved as:')} <span className="select-all break-all font-mono text-xs">{savedBefore}</span>
          </div>
        ) : null}
        {/* Sections get their own full-width row now that History sits next
            to the page-guide icon in PageHeader's row above (per explicit
            user direction: the icon explaining what this page does, then
            History, both on the left) instead of sharing this row with the
            section pills. */}
        <div className="flex min-w-0 items-center gap-2">
          <SectionSwitcher
            label=""
            name={copy('backup', 'Backup')}
            className="min-w-0 flex-1"
            options={backupSectionOptions}
            value={backupSection}
            onChange={handleBackupSectionChange}
          />
        </div>
        <LoadingWatchdog
          loading={!!loading}
          timeoutMs={9000}
          label={copy('checking', 'Checking...')}
          details={loading ? `Backup operation: ${loading}` : ''}
          onRetry={() => setLoading('')}
        />
        <JobProgressCard job={activeJob} copy={copy} onClear={() => setActiveJob(null)} onCancel={cancelActiveBackupJob} />
          {backupSection === 'all' ? <MemoBackupOverview copy={copy} onSelect={setBackupSection} driveInPlan={driveInPlan} /> : null}
          {backupSection === 'all' && !driveInPlan && hasPermission('drive_credentials') ? (
            <DriveRemovalOnly copy={copy} notify={notify} askToConfirm={askToConfirm as never} active={isActive} />
          ) : null}
          {showBackupSection('doctor') ? (
          <MemoIntegrationDoctorCard copy={copy} notify={notify} active={isActive} driveInPlan={driveInPlan} autoBackupInPlan={autoBackupInPlan} />
          ) : null}
        {showBackupSection('export') ? (
        <div className="card p-5 sm:p-6" data-testid="backup-export-section">
          <h2 className="mb-1 flex items-center gap-2 text-base font-semibold text-gray-900 dark:text-white">
            <FolderOutput className="h-4 w-4 text-blue-600 dark:text-blue-400" />
            {copy('export_backup_title', 'Export backup')}
          </h2>
          <p className="mb-4 text-sm text-gray-500 dark:text-gray-400">
            <Sentences text={!autoBackupInPlan
              ? copy('export_backup_cloudflare_desc_manual', 'Creates a full backup of your shop data: settings, users, stock, sales and returns, with what is needed to restore it.')
              : copy('export_backup_cloudflare_desc', 'Creates a full backup of your shop data: settings, users, stock, sales and returns, with what is needed to restore it. Automatic backups run once a day after the shop closes and keep the newest 7 days.')} />
          </p>
          <div className="mb-3 flex flex-wrap gap-2">
            {QUICK_BACKUP_SECTIONS.map((section) => (
              <span key={section} className="rounded-full border border-gray-200 bg-gray-50 px-3 py-1 text-xs text-gray-600 dark:border-zinc-700 dark:bg-zinc-800 dark:text-gray-300">
                {section}
              </span>
            ))}
          </div>

          <div className="grid gap-3 rounded-2xl border border-blue-100 bg-blue-50/70 p-4 dark:border-blue-900/40 dark:bg-blue-900/10">
            <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
              <PrimaryActionButton data-testid="backup-export-create" onClick={handleFolderExport} disabled={!!loading || activeBackupJobRunning}>
                <ArchiveRestore className="h-4 w-4" />
                {loading === 'folder-export' ? copy('exporting', 'Exporting...') : copy('export_backup_btn', 'Export')}
              </PrimaryActionButton>
            </div>
            <p className="text-xs text-blue-700 dark:text-blue-300">
              <Sentences text={folderExportPath
                ? copy('backup_custom_path_note', 'Export will still use R2; the value below is only a label.')
                : copy('backup_default_path_note', 'Export uses R2 backups/cloudflare/ automatically. No folder choice is needed.')} />
            </p>

            <details className="rounded-xl border border-blue-100 bg-white/60 p-3 text-sm dark:border-blue-900/50 dark:bg-zinc-900/40">
              <summary className="cursor-pointer text-xs font-semibold uppercase tracking-wide text-blue-700 dark:text-blue-300">
                {copy('advanced', 'Advanced')}
              </summary>
              <div className="mt-3 grid gap-3">
                <div className="flex flex-col gap-2 lg:flex-row">
                  <input
                    id="backup-folder-export-path"
                    name="backup_folder_export_path"
                    className="input flex-1 font-mono text-sm"
                    autoComplete="off"
                    value={folderExportPath}
                    onChange={(event) => setFolderExportPath(event.target.value)}
                    placeholder={copy('folder_backup_placeholder', 'Leave blank to use R2 backups/cloudflare/')}
                  />
                </div>
                <p className="text-xs text-blue-700 dark:text-blue-300">
                  <Sentences text={copy('server_folder_note', 'Backups are kept in Cloudflare R2 storage, not in a folder on a computer. The one made by itself before a restore or a reset is kept for 30 days.')} />
                </p>
              </div>
            </details>
          </div>
        </div>
        ) : null}

        {showBackupSection('restore') ? (
        <div className="card p-5 sm:p-6" data-testid="backup-restore-section">
          <h2 className="mb-1 flex items-center gap-2 text-base font-semibold text-gray-900 dark:text-white">
            <FolderInput className="h-4 w-4 text-blue-600 dark:text-blue-400" />
            {copy('import_backup_title', 'Restore backup')}
          </h2>
          <p className="mb-4 text-sm text-gray-500 dark:text-gray-400">
            <Sentences text={copy('import_backup_desc', 'Restores a full backup from Cloudflare R2 storage. Current products, sales, returns, contacts, stock, settings, users, website files, uploads, and custom tables will be replaced.')} />
          </p>

          {!isAdminControlUser(user) ? (
            <p className="rounded-2xl border border-amber-100 bg-amber-50/70 p-4 text-sm text-amber-800 dark:border-amber-900/40 dark:bg-amber-900/10 dark:text-amber-200" data-testid="backup-restore-builtin-admin-only">
              <Sentences text={copy('restore_builtin_admin_only', 'Only an administrator can restore a backup. No data was changed.')} />
            </p>
          ) : (
          <div className="grid gap-3 rounded-2xl border border-amber-100 bg-amber-50/70 p-4 dark:border-amber-900/40 dark:bg-amber-900/10">
            <input type="text" name="username" autoComplete="username" value={String(user?.username || '')} readOnly className="sr-only" tabIndex={-1} aria-hidden="true" />
            <label className="block text-sm text-gray-700 dark:text-gray-300" htmlFor="backup-restore-password">
              {copy('current_password', 'Current password')}<RequiredMark />
              <input
                id="backup-restore-password"
                name="current_password"
                type="password"
                autoComplete="current-password"
                aria-required="true"
                aria-invalid={restoreRefused && !restorePassword ? true : undefined}
                className={`input mt-1 text-sm ${restoreRefused && !restorePassword ? INVALID_INPUT_CLASS : ''}`}
                value={restorePassword}
                onChange={(event) => setRestorePassword(event.target.value)}
              />
            </label>
            <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
              <PrimaryActionButton data-testid="backup-restore-start" onClick={handleFolderImport} disabled={!!loading || activeBackupJobRunning}>
                <Download className="h-4 w-4" />
                {loading === 'folder-import' ? copy('importing_backup', 'Importing...') : copy('restore_backup_btn', 'Restore')}
              </PrimaryActionButton>
            </div>

            <p className="text-xs text-amber-700 dark:text-amber-300">
              {copy('folder_restore_note', 'Folder restore replaces current data with the selected backup contents.')}
            </p>

            <details className="rounded-xl border border-amber-100 bg-white/60 p-3 text-sm dark:border-amber-900/50 dark:bg-zinc-900/40">
              <summary className="cursor-pointer text-xs font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-300">
                {copy('advanced', 'Advanced')}
              </summary>
              <div className="mt-3 grid gap-3">
                <div className="flex flex-col gap-2 lg:flex-row">
                  <input
                    id="backup-folder-import-path"
                    name="backup_folder_import_path"
                    className="input flex-1 font-mono text-sm"
                    autoComplete="off"
                    value={folderImportPath}
                    onChange={(event) => setFolderImportPath(event.target.value)}
                    placeholder={copy('folder_restore_placeholder', 'business-os-cloudflare-YYYYMMDD-HHmmssZ.json')}
                  />
                </div>
                <p className="text-xs text-amber-700 dark:text-amber-300">
                  <Sentences text={copy('server_restore_note', 'Restore uses a backup file name from Cloudflare R2 storage (backups/cloudflare/). The file is checked before any data is replaced.')} />
                </p>
              </div>
            </details>
          </div>
          )}

        </div>
        ) : null}

        {isActive && driveInPlan && showBackupSection('drive') ? (
          <MemoGoogleDriveSyncSection
            t={t}
            notify={notify}
            active={isActive}
            actionHistory={actionHistory}
            canRestore={hasPermission('backup_restore')}
            canControl={hasPermission('drive_credentials')}
            onRestoreStaged={handleDriveRestoreStaged}
            onRestoreRefused={refuseSet}
          />
        ) : null}
        {showBackupSection('maintenance') ? (
        <details
          className="rounded-2xl border border-gray-200 bg-white p-4 shadow-sm dark:border-zinc-700 dark:bg-zinc-900"
          onToggle={(event) => setAdvancedMaintenanceOpen(event.currentTarget.open)}
        >
          <summary className="cursor-pointer text-sm font-semibold text-gray-800 dark:text-gray-100">
            {copy('advanced_maintenance', 'Advanced maintenance and reset tools')}
          </summary>
          <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
            {copy('advanced_maintenance_desc', 'These tools are loaded only when opened so backup, restore, and Drive actions stay responsive.')}
          </p>
          {advancedMaintenanceOpen ? (
            <Suspense
              fallback={(
                <div className="mt-4 rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-500 dark:border-zinc-700 dark:bg-zinc-800 dark:text-gray-300">
                  {copy('loading', 'Loading...')}
                </div>
              )}
            >
              {/* Was: all three tools (Section Reset, Data Reset, Factory
                  Reset) stacked and fully rendered at once under this one
                  toggle -- three separate mode-grids-with-full-descriptions
                  laid out flat, which is the "too text heavy" complaint on
                  the open backlog. Now a tier picker gates which single
                  tool renders below, ordered least-to-most destructive so
                  the safest tool is the default first thing shown, same
                  "pick one to reveal its options" pattern just applied to
                  each tool's own mode grid above (see ResetData.tsx). */}
              <div className="mt-4 space-y-4">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  {MAINTENANCE_TIERS.map((tier) => (
                    <button
                      key={tier.id}
                      type="button"
                      onClick={() => setMaintenanceTier(tier.id)}
                      className={`rounded-xl border-2 p-3 text-left text-sm transition-colors ${
                        maintenanceTier === tier.id
                          ? 'border-red-500 bg-red-50 dark:bg-red-900/20'
                          : 'border-gray-200 hover:border-red-300 dark:border-gray-700'
                      }`}
                    >
                      <div className="flex items-center gap-2 font-semibold text-gray-800 dark:text-gray-200">
                        <tier.icon className="h-4 w-4 shrink-0" />
                        {copy(tier.labelKey, tier.label)}
                      </div>
                      {maintenanceTier === tier.id ? (
                        <div className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">{copy(tier.hintKey, tier.hint)}</div>
                      ) : null}
                    </button>
                  ))}
                </div>
                {maintenanceTier === 'section' ? <LazySectionReset actionHistory={actionHistory} /> : null}
                {maintenanceTier === 'data' ? <LazyResetData actionHistory={actionHistory} /> : null}
                {maintenanceTier === 'migration' ? <LazyMigrationFinalize actionHistory={actionHistory} /> : null}
                {maintenanceTier === 'factory' ? <LazyFactoryReset actionHistory={actionHistory} /> : null}
              </div>
            </Suspense>
          ) : null}
        </details>
        ) : null}
      </div>
      {confirmDialog}
    </div>
  )
}
