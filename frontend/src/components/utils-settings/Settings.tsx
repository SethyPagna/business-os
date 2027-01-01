import Sentences from '../shared/Sentences.tsx'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { isAdminControlUser } from '../../utils/permissions.ts'
import { planDisplayName, type ProductPlanSummary } from '../../utils/productPlan.ts'
import { useApp as useAppHook } from '../../AppContext.tsx'
import { BUSINESS_TIME_ZONE } from '../../constants.ts'
import { fmtDayFirst, fmtTimezoneLabel } from '../../utils/formatters.ts'
import { resolveTaxEnabled } from '../../utils/taxSettings.ts'
import ArrowDown from 'lucide-react/dist/esm/icons/arrow-down.js'
import ArrowUp from 'lucide-react/dist/esm/icons/arrow-up.js'
import BadgeDollarSign from 'lucide-react/dist/esm/icons/badge-dollar-sign.js'
import BookUser from 'lucide-react/dist/esm/icons/book-user.js'
import Boxes from 'lucide-react/dist/esm/icons/boxes.js'
import Building2 from 'lucide-react/dist/esm/icons/building-2.js'
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.js'
import ClipboardList from 'lucide-react/dist/esm/icons/clipboard-list.js'
import DatabaseBackup from 'lucide-react/dist/esm/icons/database-backup.js'
import FolderOpen from 'lucide-react/dist/esm/icons/folder-open.js'
import GripVertical from 'lucide-react/dist/esm/icons/grip-vertical.js'
import LayoutDashboard from 'lucide-react/dist/esm/icons/layout-dashboard.js'
import Package from 'lucide-react/dist/esm/icons/package.js'
import Pin from 'lucide-react/dist/esm/icons/pin.js'
import PinOff from 'lucide-react/dist/esm/icons/pin-off.js'
import Receipt from 'lucide-react/dist/esm/icons/receipt.js'
import RotateCcw from 'lucide-react/dist/esm/icons/rotate-ccw.js'
import Save from 'lucide-react/dist/esm/icons/save.js'
import Server from 'lucide-react/dist/esm/icons/server.js'
import SettingsIcon from 'lucide-react/dist/esm/icons/settings.js'
import ShoppingBag from 'lucide-react/dist/esm/icons/shopping-bag.js'
import ShoppingCart from 'lucide-react/dist/esm/icons/shopping-cart.js'
import Ticket from 'lucide-react/dist/esm/icons/ticket.js'
import Trash2 from 'lucide-react/dist/esm/icons/trash-2.js'
import Users from 'lucide-react/dist/esm/icons/users.js'
import FontFamilyPicker from './FontFamilyPicker'
import AuditRetentionSetting from './AuditRetentionSetting.tsx'
import TelegramSummarySections from './TelegramSummarySections.tsx'
import { ACCOUNT_NAV_IDS, DEFAULT_MOBILE_PINNED, NAV_ITEMS, orderNavItems, parseNavSetting } from '../shared/navigationConfig'
import SectionSwitcher from '../shared/SectionSwitcher'
import ConfirmDialog from '../shared/ConfirmDialog.tsx'
import { useConfirmDialog } from '../shared/useConfirmDialog.tsx'
import { INVALID_INPUT_CLASS } from '../shared/fieldMarks.tsx'
import { RATE_KEYS, rateJumps, rateValid } from '../../utils/exchangeRate.ts'
import LoadingWatchdog from '../shared/LoadingWatchdog'
import AppSelect from '../shared/AppSelect.tsx'
import InfoHint from '../shared/InfoHint.tsx'
// The one low-stock rule -- the switch/amount/scope this page writes are read
// back by every badge, count, filter and alert through this module (and its
// byte-identical Worker twin), including the validator both sides run.
import {
  DEFAULT_LOW_STOCK_THRESHOLD,
  MAX_LOW_STOCK_THRESHOLD,
  resolveLowStockConfig,
  validateLowStockSettingsWrite,
} from '../../utils/lowStockSettings.ts'
import { useMobileSectionNavMode, writeMobileSectionNavMode, MOBILE_SECTION_NAV_SETTINGS_KEY, type MobileSectionNavMode } from '../../utils/sectionNavPreference.ts'
import { startVisibleInterval } from '../../utils/visibilityPolling.ts'
import { useIsPageActive } from '../shared/pageActivity'
import { registerDirtyWork } from '../../utils/dirtyWork.ts'
import { beginKeyedAction, beginSingleAction, finishKeyedAction, finishSingleAction } from '../../utils/actionGuards.ts'
import { pickFiles } from '../../utils/filePicker.ts'
import { buildSettingsConflictState, diffSettingsConflictFields } from './settingsConflict.ts'
import SettingsRenderBoundary from './SettingsRenderBoundary.tsx'
import { diffSettings, settingsSaveOutcome, settingsSaveSucceeded } from '../../utils/settingsSave.ts'
import type { SettingsConflictState } from './settingsConflict.ts'
import {
  createInitialUploadState,
  reduceUploadState,
  sanitizePersistedMediaPath,
} from '../../utils/mediaUploadState.ts'
import type { UploadAction } from '../../utils/mediaUploadState.ts'
import { backfillPaymentMethods, getPaymentMethodImpact, getUnregisteredPaymentMethods, replacePaymentMethod, type PaymentMethodRenameScope } from '../../api/settingsTransport.ts'
import { getTelegramStatus, sendTelegramTest, sendTelegramTodaySummary, type TelegramStatus } from '../../api/telegramTransport.ts'

type TranslateFn = (key: string) => string
type NotifyFn = (message: string, type?: string) => void
type SettingValue = string | number | null | undefined
type SettingsRecord = Record<string, SettingValue>
type SettingsSectionId = 'all' | 'business' | 'appearance' | 'security'
type ColorChoice = [string, string, string]
type UploadState = ReturnType<typeof createInitialUploadState>
type UploadStateMap = Record<string, UploadState>

interface AppUser {
  id?: string | number
  name?: string
  username?: string | null
  role_code?: string | null
  permissions?: string | Record<string, unknown> | null
  role_permissions?: string | Record<string, unknown> | null
}

interface SaveSettingsResult {
  conflict?: boolean
  attempted?: SettingsRecord
  currentSettings?: SettingsRecord
  actualUpdatedAt?: string | null
  expectedUpdatedAt?: string | null
}

interface AppContextValue {
  t: TranslateFn
  settings: SettingsRecord
  saveSettings: (newSettings: SettingsRecord, options?: Record<string, unknown>) => Promise<SaveSettingsResult>
  loadSettings: (options?: { force?: boolean }) => Promise<SettingsRecord | null>
  user?: AppUser | null
  notify: NotifyFn
  deviceTimezone?: string
  getPermissionTier: (key: string) => string
  productPlan: ProductPlanSummary | null
}

interface SettingsApi {
  uploadFileAsset?: (payload: {
    file: File
    userId?: string | number
    userName?: string
    signal?: AbortSignal
    onProgress?: (progress: { percent?: number }) => void
  }) => Promise<{
    public_path?: string
    cache_version?: string | number
    processing_status?: string
    media_job_id?: string | number
    error?: string
  }>
}

interface NavItem {
  id: string
  key: string
}

interface SwatchPickerProps {
  colors: ColorChoice[]
  value: string
  onChange: (value: string) => void
  fallbackValue: string
  title: string
  hint: string
  resetLabel: string
  removeLabel: string
  autoLabel: string
  customColorTitle: string
  fieldId: string
  customColors?: string[]
  onAddCustomColor?: (color: string) => void
  onRemoveCustomColor?: (color: string) => void
}

interface SettingsSectionProps {
  title: ReactNode
  description?: ReactNode
  defaultOpen?: boolean
  children: ReactNode
}

type CopyFn = (key: string, fallback: string) => string

const useApp = useAppHook as () => AppContextValue

function getSettingsApi(): SettingsApi {
  return (window as unknown as { api: SettingsApi }).api || {}
}

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

function toStringValue(value: unknown, fallback = ''): string {
  if (value === null || value === undefined) return fallback
  return String(value)
}

function toNumberValue(value: unknown, fallback = 0): number {
  const parsed = Number.parseFloat(toStringValue(value))
  return Number.isFinite(parsed) ? parsed : fallback
}

// The form mirrors the whole settings map, but Google Drive rows are owned by
// the Worker and the Drive panel's dedicated endpoints (connection, recorded
// authoriser, last sync, last error). Resending them from this form would
// overwrite live status with whatever was loaded, and for a non-administrator
// the Worker refuses any change to them (P1-3), so a sync that ran after the
// page loaded would block an unrelated save. Never send them from here.
const SERVER_OWNED_SETTING_PREFIXES = ['drive_sync_']
const SERVER_OWNED_SETTING_KEYS = new Set(['audit_log_retention_days'])
function withoutServerOwnedSettings<T extends Record<string, unknown>>(record: T): T {
  return Object.fromEntries(
    Object.entries(record).filter(([key]) => {
      const normalized = key.trim().toLowerCase()
      return !SERVER_OWNED_SETTING_KEYS.has(normalized) && !SERVER_OWNED_SETTING_PREFIXES.some((prefix) => normalized.startsWith(prefix))
    }),
  ) as T
}

const FALLBACK_COPY: Record<'en' | 'km', Record<string, string>> = {
  en: {
    appearanceHintAccent: 'Buttons, active links, and highlights',
    sidebarColorTitle: 'Sidebar Color',
    sidebarColorHint: 'Navigation background',
    pageBgTitle: 'Page Background',
    pageBgHint: 'Main content area',
    sidebarTextColorTitle: 'Sidebar Text & Icon Color',
    sidebarTextColorHint: 'Overrides page names, section text, and icons on the sidebar/mobile nav',
    resetToDefault: 'Reset to default',
    themeLight: 'Light',
    themeDark: 'Dark',
    englishLabel: 'English',
    khmerLabel: 'Khmer',
    customColor: 'Custom color',
    autoLabel: 'auto',
    navigationTitle: 'Navigation Layout',
    navigationHint: 'Sidebar order, landing page and mobile navigation mode. The 4 pinned items show only in the Sections mode bottom bar.',
    desktopOrder: 'Sidebar order',
    mobilePinned: 'Pinned on mobile',
    moveUp: 'Up',
    moveDown: 'Down',
    pinned: 'Pinned',
    inMoreMenu: 'In menu',
    navReset: 'Reset navigation',
    defaultLandingPage: 'Default landing page',
    defaultLandingPageHint: 'Which page opens first after signing in. Applies to every user unless they navigate elsewhere.',
  },
  km: {
    appearanceHintAccent: 'Buttons, active links, and highlights',
    sidebarColorTitle: 'Sidebar Color',
    sidebarColorHint: 'Navigation background',
    pageBgTitle: 'Page Background',
    pageBgHint: 'Main content area',
    sidebarTextColorTitle: 'Sidebar Text & Icon Color',
    sidebarTextColorHint: 'Overrides page names, section text, and icons on the sidebar/mobile nav',
    resetToDefault: 'Reset to default',
    themeLight: 'Light',
    themeDark: 'Dark',
    englishLabel: 'English',
    khmerLabel: 'Khmer',
    customColor: 'Custom color',
    autoLabel: 'auto',
  },
}

const SIDEBAR_COLORS: ColorChoice[] = [
  ['', 'Auto', '#e5e7eb'],
  ['#f8fafc', 'Light', '#dbe4ef'],
  ['#dbeafe', 'Mid light', '#93c5fd'],
  ['#1e293b', 'Mid dark', '#334155'],
  ['#0f172a', 'Dark', '#1e293b'],
]

const PAGE_BG_COLORS: ColorChoice[] = [
  ['', 'Auto', '#e5e7eb'],
  ['#ffffff', 'Light', '#e5e7eb'],
  ['#f1f5f9', 'Mid light', '#cbd5e1'],
  ['#1f2937', 'Mid dark', '#374151'],
  ['#0f172a', 'Dark', '#1e293b'],
]

const SIDEBAR_TEXT_COLORS: ColorChoice[] = [
  ['', 'Auto', '#d1d5db'],
  ['#ffffff', 'Light', '#e5e7eb'],
  ['#cbd5e1', 'Mid light', '#94a3b8'],
  ['#334155', 'Mid dark', '#475569'],
  ['#111827', 'Dark', '#374151'],
]

const RETIRED_PAYMENT_METHODS = new Set(['pi pay', 'transfer'])
const DEFAULT_PAYMENT_METHODS = ['Cash', 'Card', 'ABA Bank', 'Wing', 'KHQR']

function normalizePaymentMethods(value: unknown): string[] {
  const methods = Array.isArray(value) ? value : []
  const seen = new Set<string>()
  return methods
    .map((method) => String(method || '').trim())
    .filter((method) => {
      const normalized = method.toLocaleLowerCase()
      if (!method || RETIRED_PAYMENT_METHODS.has(normalized) || seen.has(normalized)) return false
      seen.add(normalized)
      return true
    })
}

const SETTINGS_SECTION_OPTIONS: Array<{ value: SettingsSectionId; labelKey: string; label: string; hintKey: string; hint: string }> = [
  { value: 'all', labelKey: 'all', label: 'All', hintKey: 'settings_section_all_hint', hint: 'Show every settings section.' },
  { value: 'business', labelKey: 'business', label: 'Business', hintKey: 'settings_section_business_hint', hint: 'Business profile, browser icon, currency, receipt, and payment settings.' },
  { value: 'appearance', labelKey: 'appearance', label: 'Appearance', hintKey: 'settings_section_appearance_hint', hint: 'Theme, colors, fonts, typography, and navigation layout.' },
  { value: 'security', labelKey: 'security', label: 'Security', hintKey: 'settings_section_security_hint', hint: 'Session duration, notifications, and two-factor authentication.' },
]

const SETTINGS_SECTION_IDS = new Set<SettingsSectionId>(SETTINGS_SECTION_OPTIONS.map((option) => option.value))

// The device-time preview under Appearance > Timezone. Its 1 s tick used to
// live on the whole Settings component and re-render it every second, also
// while another page or section was on screen (G39 5.1). Now it is mounted
// with that section only and ticks only while Settings is the page and the
// tab is visible.
function DevicePreviewClock({ format }: { format: (value: Date) => string }) {
  const pageActive = useIsPageActive('settings')
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    if (!pageActive) return undefined
    setNow(new Date())
    return startVisibleInterval(() => setNow(new Date()), 1000)
  }, [pageActive])
  return <>{format(now)}</>
}

function isSettingsSectionId(value: string): value is SettingsSectionId {
  return SETTINGS_SECTION_IDS.has(value as SettingsSectionId)
}

const THEME_OPTION_KEYS = [['light', 'themeLight', 'Light'], ['dark', 'themeDark', 'Dark']]
// Mobile hub navigation (Settings -> Appearance): 'pages' (default) is the
// three-layer nav HubSectionNav renders on phones -- hub -> a list of
// section cards -> the chosen section full-screen with a back header, one
// OS/back-gesture step collapsing a layer at a time. 'sections' keeps the
// same chip row phones already used before this changed.
const MOBILE_SECTION_NAV_MODE_KEYS: Array<[MobileSectionNavMode, string, string]> = [
  ['pages', 'mobile_section_nav_mode_pages', 'Pages'],
  ['sections', 'sections', 'Sections'],
]
const LANGUAGE_OPTION_KEYS = [['en', 'englishLabel', 'English'], ['km', 'khmerLabel', 'Khmer']]
const CARD_STYLE_OPTION_KEYS = [['sharp', 'sharp'], ['rounded', 'rounded'], ['pill', 'pill']]
const DENSITY_OPTION_KEYS = [['comfortable', 'comfortable'], ['compact', 'compact'], ['spacious', 'spacious']]

// Default swatch changed from blue (#2563eb) to the app's new brass accent,
// #9c7a3c (Aug 24 2026 -- "clean, professional, expensive", no blue). Other
// presets left as alternate options for orgs that want a different accent;
// only the default/first swatch and the '#2563eb' fallbacks below (and the
// matching one in AppContext.tsx) needed to change.
const ACCENT_COLORS: Array<[string, string]> = [
  ['#9c7a3c', 'Brass'],
  ['#7c3aed', 'Mid light'],
  ['#0f766e', 'Mid dark'],
  ['#1f2937', 'Dark'],
]

function parseStoredColors(value: unknown): string[] {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value || '[]') : value
    return Array.isArray(parsed)
      ? parsed.map((entry) => String(entry || '').trim()).filter(Boolean)
      : []
  } catch {
    return []
  }
}

function buildColorChoices(baseColors: ColorChoice[], customColors: string[] = []): ColorChoice[] {
  const seen = new Set()
  const presets = Array.isArray(baseColors) ? baseColors : []
  const extras = Array.isArray(customColors) ? customColors : []
  const next: ColorChoice[] = []
  for (const [color, label, border] of presets) {
    const key = `${color || ''}|${label || ''}|${border || ''}`
    if (seen.has(key)) continue
    seen.add(key)
    next.push([color, label, border])
  }
  for (const color of extras) {
    const normalized = String(color || '').trim()
    if (!normalized) continue
    const key = `${normalized}|custom`
    if (seen.has(key)) continue
    seen.add(key)
    next.push([normalized, 'Custom', normalized])
  }
  return next
}

const FONT_PREVIEW_CSS = {
  system: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
  inter: '"Inter", system-ui, sans-serif',
  roboto: '"Roboto", sans-serif',
  poppins: '"Poppins", sans-serif',
  open_sans: '"Open Sans", sans-serif',
  outfit: '"Outfit", sans-serif',
  mono: '"Courier New", Courier, monospace',
  serif: 'Georgia, "Times New Roman", serif',
  khmer: '"Noto Sans Khmer", "Khmer OS", sans-serif',
  hanuman: '"Hanuman", "Noto Sans Khmer", serif',
  battambang: '"Battambang", "Noto Sans Khmer", sans-serif',
}

const SETTINGS_NAV_ICONS: Record<string, typeof SettingsIcon> = {
  dashboard: LayoutDashboard,
  catalog: ShoppingBag,
  loyalty_points: Ticket,
  pos: ShoppingCart,
  products: Package,
  inventory: Boxes,
  branches: Building2,
  sales: BadgeDollarSign,
  returns: RotateCcw,
  contacts: BookUser,
  users: Users,
  audit_log: ClipboardList,
  receipt_settings: Receipt,
  backup: DatabaseBackup,
  settings: SettingsIcon,
  files: FolderOpen,
  server: Server,
}

function useCopy(_language: string, t: TranslateFn): CopyFn {
  return (key, fallback) => {
    const translated = t?.(key)
    if (translated && translated !== key) return translated
    return FALLBACK_COPY.en?.[key] || fallback || key
  }
}

function getSettingsNavLabel(item: NavItem, t: TranslateFn): string {
  if (item.id === 'catalog') {
    const label = t('customer_portal')
    return label && label !== 'customer_portal' ? label : 'Website Editor'
  }
  if (item.id === 'loyalty_points') {
    const label = t('loyalty_points')
    return label && label !== 'loyalty_points' ? label : 'Loyalty Points'
  }
  if (item.id === 'server') {
    const label = t('sync_server_title')
    return label && label !== 'sync_server_title' ? label : 'Sync Server'
  }
  const label = t(item.key)
  return label && label !== item.key ? label : item.id
}

function SwatchPicker({
  colors,
  value,
  onChange,
  fallbackValue,
  title,
  hint,
  resetLabel,
  removeLabel,
  autoLabel,
  customColorTitle,
  fieldId,
  customColors = [],
  onAddCustomColor,
  onRemoveCustomColor,
}: SwatchPickerProps) {
  const colorBefore = useRef('')
  return (
    <div className="sm:col-span-2">
      <label htmlFor={fieldId} className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
        {title} <span className="text-xs font-normal text-gray-400">{hint}</span>
      </label>
      <div className="flex flex-wrap gap-2">
        {colors.map(([color, name, border]) => (
          <button
            key={`${title}-${name}-${color || 'default'}`}
            type="button"
            onClick={() => onChange(color)}
            title={name}
            style={{
              background: color || fallbackValue,
              border: `2px solid ${border}`,
            }}
            className={`w-8 h-8 rounded-lg transition-transform text-xs flex items-center justify-center ${(value || '') === color ? 'ring-2 ring-offset-1 ring-primary-500 scale-110' : 'hover:scale-105'}`}
          >
            {color === '' ? <span style={{ fontSize: '9px', color: '#666' }}>{autoLabel}</span> : null}
          </button>
        ))}
        <input
          id={fieldId}
          name={fieldId}
          type="color"
          value={value || fallbackValue}
          onChange={(event) => onChange(event.target.value)}
          title={customColorTitle}
          className="w-8 h-8 rounded-lg border border-gray-300 cursor-pointer"
          style={{ padding: '1px' }}
          // Only a colour that was picked joins the own list: stepping through the box changes nothing.
          onFocus={(event) => { colorBefore.current = event.target.value }}
          onBlur={(event) => { if (event.target.value !== colorBefore.current) onAddCustomColor?.(event.target.value) }}
        />
      </div>
      {customColors.length ? (
        <div className="mt-2 flex flex-wrap gap-2">
          {customColors.map((color) => (
            <div key={`${fieldId}-${color}`} className="flex items-center gap-1 rounded-full border border-gray-200 bg-white px-2 py-1 text-[11px] dark:border-gray-700 dark:bg-gray-800">
              <button
                type="button"
                onClick={() => onChange(color)}
                className="flex items-center gap-1"
                title={color}
              >
                <span className="h-3 w-3 rounded-full border border-gray-200" style={{ background: color }} />
                <span className="font-medium text-gray-600 dark:text-gray-300">{color}</span>
              </button>
              <button
                type="button"
                className="text-gray-400 hover:text-red-500"
                onClick={() => onRemoveCustomColor?.(color)}
                aria-label={removeLabel.replace('{color}', color)}
                title={resetLabel}
              >
                <Trash2 className="h-3 w-3" />
              </button>
            </div>
          ))}
        </div>
      ) : null}
      {value ? (
        <button type="button" className="mt-1.5 text-xs text-gray-400 hover:text-gray-600 underline" onClick={() => onChange('')}>
          {resetLabel}
        </button>
      ) : null}
    </div>
  )
}

function SettingsSection({
  title,
  description = '',
  defaultOpen = false,
  children,
}: SettingsSectionProps) {
  const [open, setOpen] = useState(defaultOpen)

  return (
    <section className="overflow-hidden rounded-2xl border border-gray-200 bg-white shadow-sm dark:border-gray-800 dark:bg-zinc-900">
      <button
        type="button"
        onClick={() => setOpen((current) => !current)}
        className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left sm:px-5"
      >
        <div className="min-w-0">
          <div className="truncate text-base font-semibold text-gray-900 dark:text-white">{title}</div>
          {description ? <div className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">{description}</div> : null}
        </div>
        <ChevronDown className={`h-4 w-4 flex-shrink-0 text-gray-400 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open ? (
        <div className="border-t border-gray-100 px-4 py-4 sm:px-5 dark:border-gray-800">
          {children}
        </div>
      ) : null}
    </section>
  )
}

// A coded step-up refusal has a same-named key in both language packs; null when the error is something else.
const STEP_UP_REFUSAL_CODES = ['current_password_required', 'incorrect_password', 'current_password_rate_limited']
function stepUpRefusalText(error: unknown, t: (key: string) => string | undefined): string | null {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code !== 'string' || !STEP_UP_REFUSAL_CODES.includes(code)) return null
  const translated = t(code)
  return translated && translated !== code ? translated : (error instanceof Error && error.message) || code
}

export default function Settings() {
  const { t, settings, saveSettings, loadSettings, user, notify, deviceTimezone, getPermissionTier, productPlan } = useApp()
  const { askToConfirm, askForPassword, confirmDialog } = useConfirmDialog(t)
  // Part 557: 'settings' is a view-tier section. A View-only grant can open
  // this page (reading settings is open to any signed-in user) but cannot
  // save -- the Save button is disabled and the backend refuses the POST
  // (strict `settings === true`). Full Access (tier 'full') can save.
  const canEditSettings = getPermissionTier('settings') === 'full'
  const [pmList, setPmList] = useState<string[]>([])
  const [newPm, setNewPm] = useState('')
  const [renameDraft, setRenameDraft] = useState<{ from: string; to: string } | null>(null)
  // Methods the shop has taken money through that are not in the list above.
  // Held as state rather than derived, because only the server can know it --
  // it is a DISTINCT over the sales table, not anything the browser has.
  const [unregisteredPm, setUnregisteredPm] = useState<string[]>([])
  const [pmBackfilling, setPmBackfilling] = useState(false)
  const [form, setForm] = useState<SettingsRecord>({})
  const mobileSectionNavMode = useMobileSectionNavMode(form.ui_mobile_section_nav)
  const [dragPinnedId, setDragPinnedId] = useState<string | null>(null)
  const [dragNavId, setDragNavId] = useState<string | null>(null)
  const [settingsSection, setSettingsSection] = useState<SettingsSectionId>('all')
  const [settingsConflict, setSettingsConflict] = useState<SettingsConflictState | null>(null)
  const [showConflictReview, setShowConflictReview] = useState(false)
  const [savingSettings, setSavingSettings] = useState(false)
  const [uploadStates, setUploadStates] = useState<UploadStateMap>(() => ({}))
  const [telegramStatus, setTelegramStatus] = useState<TelegramStatus | null>(null)
  const [telegramAction, setTelegramAction] = useState<'test' | 'summary' | null>(null)
  const accentBefore = useRef('')
  const settingsSaveInFlightRef = useRef(false)
  const uploadInFlightKeysRef = useRef<Set<string>>(new Set())
  const lateUploadFilesRef = useRef<Map<string, File>>(new Map())
  const uploadControllersRef = useRef<Map<string, AbortController>>(new Map())
  const uploadOriginalValuesRef = useRef<Map<string, string>>(new Map())
  const uploadPreviewUrlsRef = useRef<Map<string, string>>(new Map())
  const formHydratedRef = useRef(false)
  // The settings the form was last filled from. A save sends only the keys that
  // differ from THIS, i.e. what the person actually changed -- not every field
  // the form happens to hold, and not whatever another device has since written
  // to a field this person never touched.
  const loadedSnapshotRef = useRef<SettingsRecord>({})
  const [saveError, setSaveError] = useState('')
  const formDirtyRef = useRef(false)
  const aliveRef = useRef(true)
  const sectionStorageKey = 'business-os:settings:section'
  const showSettingsSection = (sectionId: SettingsSectionId) => settingsSection === 'all' || settingsSection === sectionId
  const handleSettingsSectionChange = useCallback((value: string) => {
    if (isSettingsSectionId(value)) setSettingsSection(value)
  }, [])
  const uploadingImage = useMemo(
    () => Object.values(uploadStates).some((state) => state?.status === 'uploading'),
    [uploadStates],
  )

  const uiLanguage = toStringValue(form.language || settings.language, 'en')
  const copy = useCopy(uiLanguage, t)
  const previewFontFamily = FONT_PREVIEW_CSS[toStringValue(form.ui_font_family, 'system') as keyof typeof FONT_PREVIEW_CSS] || FONT_PREVIEW_CSS.system
  const previewBaseSize = Math.max(14, Math.round((toNumberValue(form.ui_font_size, 14) / 14) * 16))
  const previewTitleSize = form.ui_title_font_size || Math.max(20, Math.round((toNumberValue(form.ui_font_size, 14) || 14) * 1.75))
  const previewSidebarSize = form.ui_sidebar_font_size || Math.max(13, Math.round(previewBaseSize * 0.95))
  const previewSectionSize = form.ui_section_font_size || Math.max(15, Math.round(previewBaseSize * 1.08))
  const previewChipSize = form.ui_chip_font_size || Math.max(11, Math.round(previewBaseSize * 0.78))
  const previewTableSize = form.ui_table_font_size || (form.ui_font_size || 14)
  const selectedDisplayTimezone = BUSINESS_TIME_ZONE
  const previewLanguage = uiLanguage === 'km' ? 'km' : 'en'
  const customAccentColors = useMemo(() => parseStoredColors(form.ui_custom_accent_colors), [form.ui_custom_accent_colors])
  const customSidebarColors = useMemo(() => parseStoredColors(form.ui_custom_sidebar_colors), [form.ui_custom_sidebar_colors])
  const customPageBgColors = useMemo(() => parseStoredColors(form.ui_custom_page_bg_colors), [form.ui_custom_page_bg_colors])
  const customSidebarTextColors = useMemo(() => parseStoredColors(form.ui_custom_sidebar_text_colors), [form.ui_custom_sidebar_text_colors])
  const accentChoices = useMemo(() => buildColorChoices(ACCENT_COLORS.map(([color, label]) => [color, label, color] as ColorChoice), customAccentColors), [customAccentColors])
  const sidebarColorChoices = useMemo(() => buildColorChoices(SIDEBAR_COLORS, customSidebarColors), [customSidebarColors])
  const pageBgChoices = useMemo(() => buildColorChoices(PAGE_BG_COLORS, customPageBgColors), [customPageBgColors])
  const sidebarTextChoices = useMemo(() => buildColorChoices(SIDEBAR_TEXT_COLORS, customSidebarTextColors), [customSidebarTextColors])
  const typographyPreview = previewLanguage === 'km'
    ? {
        eyebrow: 'Khmer',
        title: 'ឈ្មោះហាងរបស់អ្នក',
        sidebar: 'ម៉ឺនុយចំហៀង',
        section: 'ចំណងជើងផ្នែក',
        body: 'ទំព័រផលិតផល បង្កាន់ដៃ និងការកំណត់ នឹងប្រើពុម្ពអក្សរ និងទំហំអក្សរនេះ។',
        chip: 'ប្រភេទ',
      }
    : {
        eyebrow: 'English',
        title: String(settings.business_name || '').trim() || 'Shop name',
        sidebar: 'Sidebar item',
        section: 'Section heading',
        body: 'Products, receipts, settings, and forms will use this font family and size scale.',
        chip: 'Category',
      }

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      uploadControllersRef.current.forEach((controller) => controller?.abort?.())
      uploadControllersRef.current.clear()
      uploadPreviewUrlsRef.current.forEach((previewUrl) => {
        if (previewUrl && String(previewUrl).startsWith('blob:')) URL.revokeObjectURL(previewUrl)
      })
      uploadPreviewUrlsRef.current.clear()
    }
  }, [])

  // (Settings favicon-preview effect removed with the favicon section --
  // the admin tab icon is DEFAULT branding now.)

  useEffect(() => {
    try {
      const raw = toStringValue(settings.pos_payment_methods)
      const parsed = raw ? JSON.parse(raw) : DEFAULT_PAYMENT_METHODS
      setPmList(normalizePaymentMethods(parsed))
    } catch {
      setPmList(DEFAULT_PAYMENT_METHODS)
    }
  }, [settings.pos_payment_methods])

  useEffect(() => {
    const nextSettings = settings && typeof settings === 'object' ? settings : {}
    // Settings refreshes can briefly deliver an empty mirror while the
    // authoritative response is still loading. Do not blank a rendered
    // form, and do not overwrite edits the person is actively making.
    if (!Object.keys(nextSettings).length && formHydratedRef.current) return
    if (formDirtyRef.current) return
    setForm({ ...nextSettings })
    loadedSnapshotRef.current = { ...nextSettings }
    formHydratedRef.current = true
  }, [settings])

  const isAdmin = isAdminControlUser(user)

  // The low-stock alert switch/amount/scope, resolved through the one rule the
  // rest of the app reads them by, so this form can never render a state the
  // badges would disagree with (an absent switch is ON, an unparsable amount
  // falls back to the constant default).
  const lowStockConfig = useMemo(() => resolveLowStockConfig(form), [form])
  const lowStockAlertEnabled = lowStockConfig.enabled

  useEffect(() => {
    if (!isAdmin) return
    void getTelegramStatus().then(setTelegramStatus).catch(() => setTelegramStatus(null))
  }, [isAdmin])

  const navItems = useMemo<NavItem[]>(
    // Account-expander pages (Settings / Receipt Settings) aren't reorderable
    // or pinnable nav rows anymore -- they live under the account, so keep
    // them out of this editor to match what the sidebar actually renders.
    () => orderNavItems(NAV_ITEMS.filter((item) => !ACCOUNT_NAV_IDS.has(item.id)), parseNavSetting(toStringValue(form.ui_nav_order), [])) as NavItem[],
    [form.ui_nav_order],
  )
  const mobilePinned = useMemo(() => parseNavSetting(toStringValue(form.ui_mobile_pinned), DEFAULT_MOBILE_PINNED).slice(0, 4), [form.ui_mobile_pinned])
  const mobilePinnedItems = useMemo(() => {
    const byId = new Map(navItems.map((item) => [item.id, item]))
    return mobilePinned.map((id) => byId.get(id)).filter((item): item is NavItem => Boolean(item))
  }, [mobilePinned, navItems])

  const setValue = (key: string, value: SettingValue) => {
    formDirtyRef.current = true
    setSaveError('')
    setForm((current) => ({ ...current, [key]: value }))
  }
  // The tax switch, read through the SAME helper the till and the Worker use,
  // so the checkbox can never disagree with what is actually charged.
  const taxEnabled = resolveTaxEnabled(form.tax_enabled, form.tax_rate)
  const updateUploadState = useCallback((key: string, action: UploadAction) => {
    setUploadStates((current) => reduceUploadState(current, { ...(action || {}), key }))
  }, [])
  const updateStoredColorList = useCallback((key: string, updater: (currentList: string[]) => string[]) => {
    formDirtyRef.current = true
    setForm((current) => {
      const currentList = parseStoredColors(current[key])
      const nextList = updater(currentList)
      return { ...current, [key]: JSON.stringify(nextList) }
    })
  }, [])
  const addStoredColor = useCallback((key: string, color: string) => {
    const normalized = String(color || '').trim().toLowerCase()
    if (!/^#[0-9a-f]{6}$/i.test(normalized)) return
    updateStoredColorList(key, (currentList) => (
      currentList.includes(normalized) ? currentList : [...currentList, normalized]
    ))
  }, [updateStoredColorList])
  const removeStoredColor = useCallback((key: string, color: string) => {
    const normalized = String(color || '').trim().toLowerCase()
    updateStoredColorList(key, (currentList) => currentList.filter((entry) => entry !== normalized))
  }, [updateStoredColorList])
  const formatPreviewDateTime = (value: Date | string | number) => {
    const date = value instanceof Date ? value : new Date(value)
    if (Number.isNaN(date.getTime())) return '--'
    return fmtDayFirst(date, {
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      timeZone: selectedDisplayTimezone,
      timeZoneName: 'short',
    })
  }

  const moveNavItem = (id: string, direction: 'up' | 'down') => {
    const items = [...navItems]
    const index = items.findIndex((item) => item.id === id)
    if (index < 0) return
    const nextIndex = direction === 'up' ? index - 1 : index + 1
    if (nextIndex < 0 || nextIndex >= items.length) return
    ;[items[index], items[nextIndex]] = [items[nextIndex], items[index]]
    setValue('ui_nav_order', JSON.stringify(items.map((item) => item.id)))
  }

  const moveNavBefore = (dragId: string | null, targetId: string) => {
    if (!dragId || !targetId || dragId === targetId) return
    const items = [...navItems]
    const dragIndex = items.findIndex((item) => item.id === dragId)
    const targetIndex = items.findIndex((item) => item.id === targetId)
    if (dragIndex < 0 || targetIndex < 0) return
    const [dragged] = items.splice(dragIndex, 1)
    items.splice(dragIndex < targetIndex ? targetIndex - 1 : targetIndex, 0, dragged)
    setValue('ui_nav_order', JSON.stringify(items.map((item) => item.id)))
  }

  const toggleMobilePinned = (id: string) => {
    const next = [...mobilePinned]
    const existingIndex = next.indexOf(id)
    if (existingIndex >= 0) {
      next.splice(existingIndex, 1)
    } else {
      if (next.length >= 4) next.pop()
      next.push(id)
    }
    setValue('ui_mobile_pinned', JSON.stringify(next))
  }

  const movePinnedItem = (id: string, direction: 'up' | 'down') => {
    const next = [...mobilePinned]
    const index = next.indexOf(id)
    if (index < 0) return
    const target = direction === 'up' ? index - 1 : index + 1
    if (target < 0 || target >= next.length) return
    ;[next[index], next[target]] = [next[target], next[index]]
    setValue('ui_mobile_pinned', JSON.stringify(next))
  }

  const movePinnedBefore = (dragId: string | null, targetId: string) => {
    if (!dragId || !targetId || dragId === targetId) return
    const next = [...mobilePinned]
    const dragIndex = next.indexOf(dragId)
    const targetIndex = next.indexOf(targetId)
    if (dragIndex < 0 || targetIndex < 0) return
    next.splice(dragIndex, 1)
    const insertIndex = dragIndex < targetIndex ? targetIndex - 1 : targetIndex
    next.splice(insertIndex, 0, dragId)
    setValue('ui_mobile_pinned', JSON.stringify(next))
  }

  const resetNavigationLayout = () => {
    setValue('ui_nav_order', '')
    setValue('ui_mobile_pinned', JSON.stringify(DEFAULT_MOBILE_PINNED))
    setValue('default_landing_page', '')
  }

  const [refusedRates, setRefusedRates] = useState<string[]>([])
  const field = (key: string, label: string, type = 'text', placeholder = '') => (
    <div>
      <label htmlFor={`settings-${key}`} className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{label}</label>
      <input
        id={`settings-${key}`}
        name={key}
        className={`input ${refusedRates.includes(key) ? INVALID_INPUT_CLASS : ''}`}
        aria-invalid={refusedRates.includes(key) || undefined}
        type={type}
        autoComplete={
          key === 'business_name' ? 'organization' :
          key === 'business_phone' ? 'tel' :
          key === 'business_email' ? 'email' :
          key === 'business_address' ? 'street-address' :
          key === 'business_website' ? 'url' :
          'off'
        }
        placeholder={placeholder}
        value={form[key] || ''}
        onChange={(event) => { setValue(key, event.target.value); setRefusedRates((current) => current.filter((entry) => entry !== key)) }}
      />
      {refusedRates.includes(key) ? <p role="alert" className="mt-1 text-xs font-medium text-red-600 dark:text-red-400">{t('rate_invalid')}</p> : null}
    </div>
  )

  const savePaymentMethods = async (updated: string[]): Promise<boolean> => {
    const normalized = normalizePaymentMethods(updated)
    try {
      const result = await saveSettings(
        { pos_payment_methods: JSON.stringify(normalized) },
        {
          silentToast: true,
          refreshChannels: ['settings', 'sales', 'pos', 'dashboard'],
          reason: 'pos-payment-methods-saved',
          source: 'settings:payment-methods',
        },
      )
      // saveSettings answers a failed write instead of throwing; never call it saved.
      if (!settingsSaveSucceeded(result)) {
        notify(t('settings_save_failed_kept'), 'error')
        return false
      }
      setPmList(normalized)
      notify(copy('payment_methods_saved', 'Payment methods saved.'), 'success')
      return true
    } catch (error) {
      notify(error instanceof Error ? error.message : copy('payment_methods_save_failed', 'Payment methods were not saved.'), 'error')
      return false
    }
  }

  // A failure here is deliberately silent: this is an advisory strip, and an
  // install whose Worker predates the endpoint must show the payment list
  // exactly as it always did rather than an error the owner cannot act on.
  const refreshUnregisteredPaymentMethods = useCallback(async () => {
    try {
      const result = await getUnregisteredPaymentMethods() as { missing?: unknown }
      setUnregisteredPm(Array.isArray(result?.missing) ? result.missing.map((value) => String(value)) : [])
    } catch {
      setUnregisteredPm([])
    }
  }, [])

  // Declared down here, not beside the other payment-methods effect near the
  // top of the component: both `isAdmin` and the callback above are `const`s
  // defined further down the body, and a dependency array is evaluated during
  // render, so an effect placed above them would read them in the temporal
  // dead zone and throw on first paint.
  useEffect(() => {
    if (!isAdmin) return
    void refreshUnregisteredPaymentMethods()
  }, [isAdmin, refreshUnregisteredPaymentMethods, settings.pos_payment_methods])

  const addUsedPaymentMethods = async () => {
    setPmBackfilling(true)
    try {
      const result = await backfillPaymentMethods() as { methods?: unknown; added?: unknown }
      const added = Array.isArray(result?.added) ? result.added.map((value) => String(value)) : []
      if (Array.isArray(result?.methods)) setPmList(normalizePaymentMethods(result.methods.map((value) => String(value))))
      setUnregisteredPm([])
      await loadSettings({ force: true })
      notify(
        added.length
          ? copy('payment_methods_added', 'Added from sales: {count}').replace('{count}', String(added.length))
          : copy('payment_methods_none_missing', 'Every method used on a sale is already in the list.'),
        'success',
      )
    } catch (error) {
      notify(error instanceof Error ? error.message : copy('payment_methods_add_failed', 'The methods used on sales were not added.'), 'error')
    } finally {
      setPmBackfilling(false)
    }
  }

  // The new name is typed in the shared dialog (before/after shown), not a native prompt.
  const renamedTo = renameDraft?.to.trim() || ''
  const submitPaymentMethodRename = async () => {
    if (!renameDraft || !renamedTo || renamedTo === renameDraft.from) return
    const from = renameDraft.from
    const to = renamedTo
    setRenameDraft(null)
    try {
      const impact = await getPaymentMethodImpact(from, to)
      const linked = Number(impact.linked_records || 0)
      const isCaseOnlyRename = to.toLocaleLowerCase() === from.toLocaleLowerCase()
      const scope: PaymentMethodRenameScope = isCaseOnlyRename || linked > 0 ? 'linked' : 'settings_only'
      const request = {
        title: t('rename_payment_method') || 'Rename payment method',
        message: impact.target_exists && !isCaseOnlyRename
          ? (t('payment_method_merge_note') || '"{to}" already exists, so the configured choices will merge.').replace('{to}', to)
          : undefined,
        items: [
          { label: t('before') || 'Before', value: from },
          { label: t('after') || 'After', value: to },
          { label: t('payment_method_linked_records') || 'Current sale/payment records updated', value: linked },
        ],
        note: t('payment_method_audit_unchanged') || 'Historical audit records stay unchanged.',
        confirmLabel: t('rename') || 'Rename',
      }
      const expectedUpdatedAt = typeof impact.settings_updated_at === 'string' && impact.settings_updated_at.trim()
        ? impact.settings_updated_at
        : undefined
      let result: Awaited<ReturnType<typeof replacePaymentMethod>> | undefined
      if (scope === 'linked') {
        // Linked scope rewrites past sales, so the review dialog also asks for the current password (the Worker enforces
        // it). The dialog stays open on a refused password (inline text, field cleared and refocused) and on the rate
        // limit; any other failure closes it and is reported below.
        let otherFailure: unknown = null
        const done = await askForPassword(request, async (currentPassword) => {
          try {
            result = await replacePaymentMethod({ from, to, scope, expected_updated_at: expectedUpdatedAt, currentPassword })
            return null
          } catch (attemptError) {
            const refusal = stepUpRefusalText(attemptError, t)
            if (refusal) return refusal
            otherFailure = attemptError
            return null
          }
        })
        if (!done) return
        if (otherFailure) throw otherFailure
      } else {
        result = await replacePaymentMethod({ from, to, scope, expected_updated_at: expectedUpdatedAt })
      }
      if (!result) return
      setPmList(normalizePaymentMethods(result.methods))
      await loadSettings({ force: true })
      notify(scope === 'linked' ? copy('payment_method_renamed_linked', 'Payment method and linked records updated.') : copy('payment_method_renamed_option', 'Payment method updated. Past sales are unchanged.'), 'success')
    } catch (error) {
      const kindRefused = (error as { code?: string } | null)?.code === 'payment_method_kind_differs'
      notify(stepUpRefusalText(error, t) || (kindRefused ? copy('payment_method_kind_differs', 'Cash cannot be merged with a method that is not cash: use the right one for new sales, past sales keep theirs.') : error instanceof Error ? error.message : copy('payment_method_rename_failed', 'The payment method was not renamed.')), 'error')
    }
  }

  const cancelImageUpload = useCallback((key: string) => {
    const controller = uploadControllersRef.current.get(key)
    controller?.abort?.()
    uploadControllersRef.current.delete(key)
    updateUploadState(key, { type: 'cancel' })
  }, [updateUploadState])

  // A photo that reaches the picker after its fallback released the key (Android camera) is uploaded here as `lateFile`.
  const uploadImageSetting = async (key: string, lateFile?: File) => {
    if (lateFile && !aliveRef.current) return
    if (!beginKeyedAction(uploadInFlightKeysRef, key)) {
      if (lateFile) lateUploadFilesRef.current.set(key, lateFile)
      return
    }
    try {
      const file = lateFile ?? (await pickFiles({ accept: 'image/*', onLateChange: ([late]) => { void uploadImageSetting(key, late) } }))[0]
      if (!file) return
      const previousValue = String(form[key] || settings[key] || '').trim()
      uploadOriginalValuesRef.current.set(key, previousValue)
      const previousPreview = uploadPreviewUrlsRef.current.get(key)
      if (previousPreview && String(previousPreview).startsWith('blob:')) {
        URL.revokeObjectURL(previousPreview)
      }
      const localPreview = URL.createObjectURL(file)
      uploadPreviewUrlsRef.current.set(key, localPreview)
      setValue(key, localPreview)

      const controller = new AbortController()
      uploadControllersRef.current.set(key, controller)
      updateUploadState(key, {
        type: 'start',
        fileName: file.name,
        previewUrl: localPreview,
      })
      const uploaded = await getSettingsApi().uploadFileAsset?.({
        file,
        userId: user?.id,
        userName: user?.name,
        signal: controller.signal,
        onProgress: ({ percent }) => updateUploadState(key, { type: 'progress', progress: percent }),
      })
      if (!uploaded?.public_path) throw new Error(uploaded?.error || copy('image_upload_failed', 'Image upload failed'))
      if (!aliveRef.current) return
      const { buildCacheBustedMediaPath } = await import('../../utils/mediaUpload.ts')
      const nextPath = buildCacheBustedMediaPath(uploaded.public_path, uploaded.cache_version)
      setValue(key, nextPath)
      updateUploadState(key, {
        type: 'success',
        publicPath: nextPath,
        processingStatus: uploaded.processing_status || 'ready',
        mediaJobId: uploaded.media_job_id || '',
        cacheVersion: uploaded.cache_version || '',
      })
    } catch (error) {
      if (aliveRef.current) {
        const errorMessage = getErrorMessage(error, copy('image_upload_failed', 'Image upload failed'))
        const cancelled = /cancelled|canceled|aborted/i.test(errorMessage)
        const previousValue = uploadOriginalValuesRef.current.get(key)
        setValue(key, previousValue || '')
        updateUploadState(key, cancelled ? { type: 'cancel' } : { type: 'error', error: errorMessage })
        if (!cancelled) notify(errorMessage, 'error')
      }
    } finally {
      finishKeyedAction(uploadInFlightKeysRef, key)
      uploadControllersRef.current.delete(key)
      uploadOriginalValuesRef.current.delete(key)
      const queued = lateUploadFilesRef.current.get(key)
      if (queued) {
        lateUploadFilesRef.current.delete(key)
        void uploadImageSetting(key, queued)
      }
    }
  }

  const handleSaveSettings = async () => {
    if (!canEditSettings) {
      notify(t('settings_view_only_notice') || 'You have view-only access to Settings. Full Access is required to save changes.', 'error')
      return
    }
    if (!beginSingleAction(settingsSaveInFlightRef, { blocked: savingSettings })) return
    if (uploadingImage) {
      finishSingleAction(settingsSaveInFlightRef)
      notify(uiLanguage === 'km' ? 'សូមរង់ចាំឱ្យការផ្ទុករូបភាពបញ្ចប់សិន។' : 'Wait for the image upload to finish before saving settings.', 'error')
      return
    }
    setSavingSettings(true)
    const sanitizedForm = withoutServerOwnedSettings({
      ...form,
      ui_app_favicon_image: sanitizePersistedMediaPath(form.ui_app_favicon_image, toStringValue(settings.ui_app_favicon_image)),
    })
    // Frontend half of the low-stock write guard: the SAME function the Worker
    // runs on POST /api/settings (lowStockSettings.ts twins), so a bad amount
    // is named here against the field the owner just typed in instead of
    // bouncing back as a 400 with the whole form unsaved. Not a clamp -- the
    // wrong number is refused, never quietly turned into a plausible one.
    const lowStockError = validateLowStockSettingsWrite(sanitizedForm)
    if (lowStockError) {
      finishSingleAction(settingsSaveInFlightRef)
      setSavingSettings(false)
      notify(
        lowStockError === 'invalid_low_stock_threshold'
          ? t('low_stock_threshold_invalid')
          : t('low_stock_alert_invalid'),
        'error',
      )
      return
    }
    setSaveError('')
    // Only the fields the person changed leave the page.
    const { changed } = diffSettings(sanitizedForm, loadedSnapshotRef.current)
    try {
      const refused = RATE_KEYS.filter((key) => key in changed && !rateValid(key, (changed as Record<string, unknown>)[key]))
      setRefusedRates(refused)
      if (refused.length) {
        notify(t('rate_invalid'), 'error')
        return
      }
      for (const jump of rateJumps(changed as Record<string, unknown>, loadedSnapshotRef.current as Record<string, unknown>)) {
        const question = t('rate_jump_question').replace('{from}', jump.from.toLocaleString('en-US')).replace('{to}', jump.to.toLocaleString('en-US'))
        if (!await askToConfirm({ title: question, confirmLabel: t('save') })) return
      }
      const result = await saveSettings(changed, {
        reason: 'settings-saved',
        source: 'settings:form-save',
      })
      const outcome = settingsSaveOutcome(result)
      if (outcome === 'conflict') {
        setSettingsConflict(buildSettingsConflictState({
          attempted: result?.attempted || changed,
          currentSettings: result?.currentSettings || {},
          actualUpdatedAt: result?.actualUpdatedAt || null,
          expectedUpdatedAt: result?.expectedUpdatedAt || null,
        }))
        setShowConflictReview(false)
        return
      }
      if (outcome === 'failed') {
        // saveSettings has already shown the reason. The form and its dirty flag
        // stay exactly as they are: marking a failed write saved would let the
        // next refresh refill the form from the old server values and the
        // person's edits would vanish.
        setSaveError(t('settings_save_failed_kept'))
        return
      }
      loadedSnapshotRef.current = { ...loadedSnapshotRef.current, ...changed }
      setForm((current) => ({
        ...current,
        ui_app_favicon_image: sanitizedForm.ui_app_favicon_image,
      }))
      formDirtyRef.current = false
      setSettingsConflict(null)
      setShowConflictReview(false)
    } finally {
      finishSingleAction(settingsSaveInFlightRef)
      setSavingSettings(false)
    }
  }

  // Typed and not saved: listed with the other pages' unsaved work, so leaving, closing and "Restart now" ask first.
  const typedUnsaved = canEditSettings && formHydratedRef.current && (
    // A box that never had a value, typed into and emptied again, holds nothing.
    Object.entries(diffSettings(withoutServerOwnedSettings(form), loadedSnapshotRef.current).changed)
      .some(([key, value]) => !(value === '' && loadedSnapshotRef.current[key] === undefined))
    || newPm.trim() !== ''
    || (renameDraft !== null && renameDraft.to !== renameDraft.from)
  )
  const discardTypedRef = useRef(() => {})
  discardTypedRef.current = () => {
    // What is saved now: another person may have changed a box while the typed text held the form back.
    if (settings && Object.keys(settings).length) loadedSnapshotRef.current = { ...settings }
    setForm({ ...loadedSnapshotRef.current })
    formDirtyRef.current = false
    setNewPm('')
    setRenameDraft(null)
  }
  useEffect(() => {
    if (!typedUnsaved) return undefined
    return registerDirtyWork({
      key: 'settings:form',
      pageId: 'settings',
      label: t('settings') || 'Settings',
      isDirty: () => true,
      discard: () => discardTypedRef.current(),
    })
  }, [typedUnsaved, t])

  const runTelegramAction = async (action: 'test' | 'summary') => {
    if (!canEditSettings || telegramAction) return
    setTelegramAction(action)
    try {
      if (action === 'test') await sendTelegramTest()
      else await sendTelegramTodaySummary()
      setTelegramStatus(await getTelegramStatus().catch(() => telegramStatus))
      notify(action === 'test' ? (t('telegram_test_sent') || 'Telegram test message sent and commands connected.') : (t('telegram_summary_sent') || "Today's Telegram summary was sent."), 'success')
    } catch (error) {
      notify(error instanceof Error ? error.message : (t('telegram_action_failed') || 'Telegram action failed'), 'error')
    } finally {
      setTelegramAction(null)
    }
  }

  const conflictFieldRows = useMemo(() => (
    settingsConflict
      ? diffSettingsConflictFields({
          localDraft: settingsConflict.localDraft || form,
          serverSettings: settingsConflict.serverSettings || {},
        })
      : []
  ), [form, settingsConflict])

  const reloadLatestSettings = useCallback(async () => {
    const latest = await loadSettings({ force: true }).catch(() => null)
    // The conflict answer carries only the keys this save attempted, so the
    // fallback lays them over the whole snapshot instead of replacing it.
    const nextSettings = latest && typeof latest === 'object'
      ? latest
      : { ...loadedSnapshotRef.current, ...(settingsConflict?.serverSettings || {}) }
    setForm({ ...nextSettings } as SettingsRecord)
    loadedSnapshotRef.current = { ...nextSettings } as SettingsRecord
    formDirtyRef.current = false
    setSettingsConflict(null)
    setShowConflictReview(false)
  }, [loadSettings, settingsConflict])

  const keepServerSettings = useCallback(() => {
    // Keep server = drop the draft: the whole form returns to the loaded
    // snapshot with the server's newer values for the conflicting keys laid over.
    const serverSettings = (settingsConflict?.serverSettings || {}) as SettingsRecord
    loadedSnapshotRef.current = { ...loadedSnapshotRef.current, ...serverSettings }
    setForm({ ...loadedSnapshotRef.current })
    formDirtyRef.current = false
    setSettingsConflict(null)
    setShowConflictReview(false)
  }, [settingsConflict])

  const retrySaveWithLatest = useCallback(async () => {
    // Retry with the newest version: the person's own changes go out again, and
    // nothing else. The fields another device changed that this person did not
    // touch are not re-sent, so they are not overwritten with stale values.
    const { changed } = diffSettings(withoutServerOwnedSettings(form), loadedSnapshotRef.current)
    const result = await saveSettings(changed, {
      reason: 'settings-merged',
      source: 'settings:conflict-merge',
    })
    const outcome = settingsSaveOutcome(result)
    if (outcome === 'conflict') {
      setSettingsConflict(buildSettingsConflictState({
        attempted: result?.attempted || changed,
        currentSettings: result?.currentSettings || {},
        actualUpdatedAt: result?.actualUpdatedAt || null,
        expectedUpdatedAt: result?.expectedUpdatedAt || null,
      }))
      setShowConflictReview(true)
      return
    }
    if (outcome === 'failed') {
      setSaveError(t('settings_save_failed_kept'))
      return
    }
    loadedSnapshotRef.current = { ...loadedSnapshotRef.current, ...changed }
    formDirtyRef.current = false
    setSettingsConflict(null)
    setShowConflictReview(false)
  }, [form, saveSettings, t])

  const notificationRealertValue = String(form.notifications_realert_minutes || '10')
  const notificationRealertPreset = ['5', '10', '30', '60'].includes(notificationRealertValue)
    ? notificationRealertValue
    : 'custom'
  const settingsSectionOptions = useMemo(() => (
    SETTINGS_SECTION_OPTIONS.map((option) => ({
      value: option.value,
      label: t(option.labelKey) || option.label,
      hint: t(option.hintKey) || option.hint,
    }))
  ), [t])

  return (
    <div className="page-scroll p-4 sm:p-6">
      {/* Section tabs share a row with Save so the primary action doesn't
          need its own separate title bar above them. */}
      <div className="mx-auto mb-4 flex max-w-[96rem] flex-wrap items-center justify-between gap-2">
        <SectionSwitcher
          className="mb-0 flex-1"
          label=""
          name={t('settings') || 'Settings'}
          options={settingsSectionOptions}
          value={settingsSection}
          onChange={handleSettingsSectionChange}
          storageKey={sectionStorageKey}
        />
        {canEditSettings ? (
          <button type="button" className="btn-primary inline-flex shrink-0 items-center gap-2 whitespace-nowrap px-4 py-2 text-sm font-medium sm:px-5 sm:py-2.5 sm:text-base" onClick={handleSaveSettings} disabled={savingSettings || uploadingImage}>
            <Save className="h-4 w-4 sm:h-5 sm:w-5" />
            <span>{savingSettings ? (t('saving') || 'Saving...') : t('save')}</span>
          </button>
        ) : (
          // View-only grant: no Save button, a plain read-only badge instead
          // (Part 557). The backend refuses the POST regardless.
          <span className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-teal-50 px-3 py-2 text-sm font-medium text-teal-700 dark:bg-teal-950/30 dark:text-teal-200">
            {t('view_only') || 'View'}
          </span>
        )}
      </div>

      {saveError ? (
        <div role="alert" className="ui-error mx-auto mb-4 max-w-[96rem]">
          <Sentences text={saveError} />
        </div>
      ) : null}

      <LoadingWatchdog
        loading={uploadingImage}
        timeoutMs={7000}
        label={t('uploading') || 'Uploading...'}
        details="Uploading and previewing the selected settings image."
        className="mx-auto mb-4 max-w-[96rem]"
      />

      {settingsConflict ? (
        <div className="mx-auto mb-4 max-w-[96rem] rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-100">
          <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
            <div className="min-w-0">
              <div className="font-semibold">
                {uiLanguage === 'km' ? 'ការកំណត់ត្រូវបានផ្លាស់ប្តូរនៅឧបករណ៍ផ្សេង។' : 'Settings changed on another device.'}
              </div>
              <div className="mt-1 text-xs text-amber-800/90 dark:text-amber-100/80">
                {uiLanguage === 'km'
                  ? 'សូមទាញយកតម្លៃថ្មី ប្រៀបធៀបការផ្លាស់ប្តូរ ឬព្យាយាមរក្សាទុកម្តងទៀតជាមួយកំណែចុងក្រោយ។'
                  : 'Reload the latest values, compare changed fields, or retry your save with the newest version.'}
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="button" className="btn-secondary text-xs" onClick={reloadLatestSettings}>
                {uiLanguage === 'km' ? 'ទាញយកថ្មី' : 'Reload latest'}
              </button>
              <button type="button" className="btn-secondary text-xs" onClick={() => setShowConflictReview((current) => !current)}>
                {uiLanguage === 'km' ? 'ពិនិត្យការផ្លាស់ប្តូរ' : 'Review changes'}
              </button>
              <button type="button" className="btn-secondary text-xs" onClick={() => { setSettingsConflict(null); setShowConflictReview(false) }}>
                {uiLanguage === 'km' ? 'បិទ' : 'Dismiss'}
              </button>
            </div>
          </div>

          {showConflictReview ? (
            <div className="mt-3 rounded-lg border border-amber-200/80 bg-white/80 dark:border-amber-900/60 dark:bg-slate-900/40">
              <div className="border-b border-amber-200/80 px-3 py-2 text-xs font-semibold uppercase tracking-wide text-amber-900 dark:border-amber-900/60 dark:text-amber-100">
                {uiLanguage === 'km' ? 'ការផ្លាស់ប្តូរដែលខុសគ្នា' : 'Changed fields'}
              </div>
              <div className="divide-y divide-amber-100 dark:divide-amber-900/40">
                {conflictFieldRows.length ? conflictFieldRows.map((row) => (
                  <div key={row.key} className="grid gap-3 px-3 py-3 md:grid-cols-[11rem_minmax(0,1fr)_minmax(0,1fr)]">
                    <div className="text-xs font-semibold uppercase tracking-wide text-amber-800 dark:text-amber-200">{t(row.key) && t(row.key) !== row.key ? t(row.key) : row.key.replace(/_/g, ' ')}</div>
                    <div>
                      <div className="text-[11px] uppercase tracking-wide text-gray-500 dark:text-gray-400">{uiLanguage === 'km' ? 'របស់អ្នក' : 'Your draft'}</div>
                      <div className="mt-1 break-words text-sm text-gray-900 dark:text-white">{String(row.localValue ?? '') || '—'}</div>
                    </div>
                    <div>
                      <div className="text-[11px] uppercase tracking-wide text-gray-500 dark:text-gray-400">{uiLanguage === 'km' ? 'ម៉ាស៊ីនមេ' : 'Server'}</div>
                      <div className="mt-1 break-words text-sm text-gray-900 dark:text-white">{String(row.serverValue ?? '') || '—'}</div>
                    </div>
                  </div>
                )) : (
                  <div className="px-3 py-3 text-xs text-gray-600 dark:text-gray-300">
                    {uiLanguage === 'km' ? 'មិនមានវាលខុសគ្នាដែលត្រូវបង្ហាញទេ។' : 'No changed fields to compare.'}
                  </div>
                )}
              </div>
              <div className="flex flex-col gap-2 border-t border-amber-200/80 px-3 py-3 sm:flex-row sm:justify-end dark:border-amber-900/60">
                <button type="button" className="btn-secondary text-xs" onClick={keepServerSettings}>
                  {uiLanguage === 'km' ? 'រក្សាតម្លៃម៉ាស៊ីនមេ' : 'Keep server'}
                </button>
                <button type="button" className="btn-primary text-xs" onClick={retrySaveWithLatest}>
                  {uiLanguage === 'km' ? 'រក្សាទុកម្តងទៀតជាមួយកំណែចុងក្រោយ' : 'Retry save with latest'}
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="mx-auto max-w-[96rem] space-y-4">
        <SettingsRenderBoundary
          message={t('settings_section_display_failed')}
          actionLabel={t('settings_section_show_again')}
          resetKey={settingsSection}
        >
        {productPlan?.explicit && showSettingsSection('business') ? (
          <div className="card px-4 py-3 text-sm" data-testid="settings-plan-line">
            <div className="font-semibold text-gray-900 dark:text-white">{t('settings_plan_line').split('{name}').join(planDisplayName(productPlan.name))}</div>
            <div className="mt-1 text-gray-500 dark:text-gray-400">{t('settings_plan_contact')}</div>
          </div>
        ) : null}
        {isAdmin && showSettingsSection('business') ? (
        <SettingsSection title={t('business_info')} defaultOpen>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {field('business_name', t('business_name'), 'text', 'My Business')}
            {field('business_phone', t('phone'), 'text', '+1 234 567')}
            {field('business_address', t('address'), 'text', '123 Main St')}
            {field('business_email', t('email'), 'email', 'info@biz.com')}
            {field('tax_id', t('tax_id'), 'text', 'TAX-000')}
            {field('license_number', t('license_number'), 'text')}
            {field('business_website', t('business_website') || 'Public website', 'url', 'https://yourshop.example.com')}
          </div>

          {/* The admin "tab icon" (favicon / PWA icon) section was removed:
              that icon is DEFAULT app branding now, not settings-
              customizable (see App.tsx's removed favicon/manifest effects
              and the PWA install fix). Settings customizes only the in-app
              TOPBAR organization logo, above. */}
        </SettingsSection>
        ) : null}

        {isAdmin && showSettingsSection('business') ? (
        <SettingsSection title={t('currency_tax_settings')}>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {field('currency_usd_symbol', t('currency_usd_symbol'), 'text', '$')}
            {field('currency_khr_symbol', t('currency_khr_symbol'), 'text', '៛')}
            {field('exchange_rate', t('exchange_rate'), 'number', '4100')}
            {field('change_exchange_rate', t('change_exchange_rate') || 'Change exchange rate', 'number', t('change_exchange_rate_placeholder') || 'Same as exchange rate')}
            {field('tax_rate', t('tax_rate'), 'number', '0')}
            <div>
              <label htmlFor="settings-display-currency" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('display_currency')}</label>
              <AppSelect
                id="settings-display-currency"
                name="display_currency"
                value={form.display_currency || 'USD'}
                onChange={(nextValue) => setValue('display_currency', nextValue)}
                ariaLabel={t('display_currency')}
                className="w-full"
                buttonClassName="h-10 w-full"
                menuClassName="min-w-[12rem]"
                options={[
                  { value: 'USD', label: t('usd_only') },
                  { value: 'KHR', label: t('khr_only') },
                  { value: 'BOTH', label: t('both_currencies') },
                ]}
              />
            </div>
          </div>
          {/* FX-forward-only#264 / Currency-forward-only#388: a neutral note only; a changed rate is stamped on the sales recorded after it and never restates past ones. */}
          <p data-testid="exchange-rate-forward-only-note" className="mt-2 text-xs leading-relaxed text-gray-500 dark:text-gray-400"><Sentences text={t('exchange_rate_forward_only_note')} /></p>
          {/* The owner's tax switch (S4-30, 2026-09-04): "tax can turn on off
              in settings which will show based on that, if off, doesn't show."
              With the key absent it reads as ON only when a rate is set, which
              is exactly today's behaviour, so an install that has never touched
              this switch does not change. Turning it OFF stops tax being
              charged and stops the tax line appearing; it does NOT erase the
              tax already recorded on past sales, because that would leave those
              receipts' own arithmetic wrong. */}
          <label className="mt-4 flex items-center justify-between rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 dark:border-gray-700 dark:bg-gray-800/70">
            <div className="pr-3">
              <div className="text-sm font-medium text-gray-800 dark:text-gray-100">{t('tax_enabled') || 'Charge tax'}</div>
              <div className="text-xs text-gray-500 dark:text-gray-400"><Sentences text={t('tax_enabled_desc') || 'When off, no tax is added to a sale and no tax line appears on the receipt or the sale details. Tax already recorded on past sales is kept.'} /></div>
            </div>
            <input
              type="checkbox"
              checked={taxEnabled}
              onChange={(event) => setValue('tax_enabled', event.target.checked ? 'true' : 'false')}
            />
          </label>
          {/* Same setting as the Loyalty points page switch; the Worker accepts a change from an administrator only. */}
          {isAdmin ? (
            <label className="mt-2 flex items-center justify-between rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 dark:border-gray-700 dark:bg-gray-800/70">
              <div className="pr-3">
                <div className="text-sm font-medium text-gray-800 dark:text-gray-100">{t('loyalty_points_enabled')}</div>
                <div className="text-xs text-gray-500 dark:text-gray-400"><Sentences text={t('loyalty_points_enabled_desc')} /></div>
              </div>
              <input
                type="checkbox"
                name="loyalty_points_enabled"
                checked={['1', 'true', 'yes', 'on'].includes(String(form.loyalty_points_enabled ?? 'false').trim().toLowerCase())}
                onChange={(event) => setValue('loyalty_points_enabled', event.target.checked ? 'true' : 'false')}
              />
            </label>
          ) : null}
        </SettingsSection>
        ) : null}

        {canEditSettings && showSettingsSection('business') ? (
          <SettingsSection title={t('settings_shift_registration_title') || 'Shift registration'} description={t('settings_shift_registration_desc') || 'Configure who must register the cash drawer each business day.'}>
          <div className="rounded-xl border border-gray-200 bg-gray-50 p-3 dark:border-gray-700 dark:bg-gray-800/70">
            <div className="text-sm font-semibold text-gray-800 dark:text-gray-100">{t('settings_shift_registration_title') || 'Shift registration'}</div>
            <p className="mt-1 text-xs leading-relaxed text-gray-500 dark:text-gray-400">{t('settings_shift_scope_desc') || 'Choose whether each account opens its own shift or one shared branch shift covers the whole shop.'}</p>
            <fieldset className="mt-3 grid gap-2 sm:grid-cols-2">
              <legend className="sr-only">{t('settings_shift_scope_legend') || 'Shift scope'}</legend>
              {([
                ['per_account', t('shift_scope_per_account') || 'Per account', t('shift_scope_per_account_hint') || 'Each staff account opens and closes its own daily shift.'],
                ['shop_wide', t('shift_scope_shop_wide') || 'Shop-wide', t('shift_scope_shop_wide_hint') || 'One staff member opens the branch shift and everyone sells in it. Only that person or an administrator can close it. A shift left open from an earlier day can also be closed by someone allowed to.'],
              ] as const).map(([value, label, hint]) => (
                <label key={value} className={`flex cursor-pointer gap-2 rounded-lg border p-3 ${String(form.shift_scope_mode || 'per_account') === value ? 'border-blue-500 bg-blue-50 dark:bg-blue-950/30' : 'border-gray-200 bg-white dark:border-zinc-700 dark:bg-zinc-900'}`}>
                  <input type="radio" name="shift_scope_mode" value={value} checked={String(form.shift_scope_mode || 'per_account') === value} onChange={() => setValue('shift_scope_mode', value)} />
                  <span><span className="block text-sm font-medium text-gray-800 dark:text-gray-100">{label}</span><span className="mt-0.5 block text-xs text-gray-500 dark:text-gray-400"><Sentences text={hint} /></span></span>
                </label>
              ))}
            </fieldset>
            <label className="mt-3 flex items-start justify-between gap-3 rounded-lg border border-gray-200 bg-white p-3 dark:border-zinc-700 dark:bg-zinc-900">
              <span><span className="block text-sm font-medium text-gray-800 dark:text-gray-100">{t('settings_shift_exempt_admins') || 'Exempt administrators'}</span><span className="mt-0.5 block text-xs text-gray-500 dark:text-gray-400"><Sentences text={t('settings_shift_exempt_admins_desc') || 'Administrators can enter POS without opening a shift. Turn this off when administrators also operate a cash drawer.'} /></span></span>
              <input type="checkbox" checked={String(form.shift_admin_exempt ?? 'true') !== 'false'} onChange={(event) => setValue('shift_admin_exempt', event.target.checked ? 'true' : 'false')} />
            </label>
          </div>
          </SettingsSection>
        ) : null}

        {isAdmin && showSettingsSection('business') ? (
        <SettingsSection title={t('pos_settings') || 'POS Settings'}>
          <label className="flex items-center justify-between rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 dark:border-gray-700 dark:bg-gray-800/70">
            <div className="pr-3">
              <div className="text-sm font-medium text-gray-800 dark:text-gray-100">{t('pos_show_item_discount') || 'Show Discount in Cart'}</div>
              <div className="text-xs text-gray-500 dark:text-gray-400"><Sentences text={t('pos_show_item_discount_desc') || 'Show the original price and savings for each item in the cart when a wholesale price or discount applies. The price can still be changed in the cart either way.'} /></div>
            </div>
            <input
              type="checkbox"
              checked={String(form.pos_show_item_discount ?? 'true') !== 'false'}
              onChange={(event) => setValue('pos_show_item_discount', event.target.checked ? 'true' : 'false')}
            />
          </label>
          <div className="mt-3 max-w-md">
            <label className="mb-2 flex items-center justify-between gap-3 text-sm">
              <span>{t('sale_amendment_window_minutes') || 'Sale edit window (minutes)'}</span>
              <input type="checkbox" checked={Number(form.sale_amendment_window_minutes || 0) > 0} onChange={(event) => setValue('sale_amendment_window_minutes', event.target.checked ? '120' : '0')} />
            </label>
            {field('sale_amendment_window_minutes', t('sale_amendment_window_minutes') || 'Sale edit window (minutes)', 'number', '0')}
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
              <Sentences text={t('sale_amendment_window_minutes_desc') || '0 keeps employee sale edits open at all times. A positive value limits edits to that many minutes after the sale.'} />
            </p>
          </div>
          <div className="mt-3 max-w-md">
            <label htmlFor="settings-pos-discount-admin-percent" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">{t('pos_discount_admin_percent')}</label>
            <input
              id="settings-pos-discount-admin-percent"
              name="pos_discount_admin_percent"
              className="input max-w-xs"
              type="number"
              min="0"
              max="100"
              step="any"
              disabled={!isAdmin}
              value={form.pos_discount_admin_percent ?? ''}
              onChange={(event) => setValue('pos_discount_admin_percent', event.target.value)}
            />
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400"><Sentences text={t('pos_discount_admin_percent_desc')} /></p>
          </div>
          {/* The "wholesale only > N" automation deferred by migration 0093.
              Note the ?? 'false' default -- every other toggle on this page
              defaults ON when unset, but an automation that changes what a
              customer is charged has to be opted into deliberately, so an
              existing shop that upgrades into this build keeps ringing up
              exactly what it rang up yesterday until someone ticks this. */}
          <label className="flex items-center justify-between rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 dark:border-gray-700 dark:bg-gray-800/70">
            <div className="pr-3">
              <div className="text-sm font-medium text-gray-800 dark:text-gray-100">{t('pos_wholesale_auto')}</div>
              <div className="text-xs text-gray-500 dark:text-gray-400"><Sentences text={t('pos_wholesale_auto_desc')} /></div>
            </div>
            <input
              type="checkbox"
              checked={String(form.pos_wholesale_auto_enabled ?? 'false') === 'true'}
              onChange={(event) => setValue('pos_wholesale_auto_enabled', event.target.checked ? 'true' : 'false')}
            />
          </label>
          {/* Threshold is only meaningful while the automation is on, so it
              is revealed rather than shown permanently greyed. */}
          {String(form.pos_wholesale_auto_enabled ?? 'false') === 'true' ? (
            <div>
              <label htmlFor="settings-pos-wholesale-auto-min-qty" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">
                {t('pos_wholesale_auto_min_qty')}
              </label>
              <input
                id="settings-pos-wholesale-auto-min-qty"
                name="pos_wholesale_auto_min_qty"
                className="input max-w-xs"
                type="number"
                min="1"
                step="1"
                value={form.pos_wholesale_auto_min_qty || '10'}
                onChange={(event) => setValue('pos_wholesale_auto_min_qty', event.target.value)}
              />
              <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{t('pos_wholesale_auto_min_qty_desc')}</p>
            </div>
          ) : null}
        </SettingsSection>
        ) : null}

        {/* The owner's low-quantity alert (Sep 6 2026). One row: the switch,
            the amount it alerts at, and which products that amount applies to.
            Every explanation is an InfoHint rather than a paragraph, and the
            amount/scope grey out while the alert is off instead of vanishing,
            so the row never changes height as it is toggled. The same three
            values are read by the Dashboard card, the Products/Inventory/
            Branches badges and filters, the POS grid, the bell and Telegram
            (utils/lowStockSettings.ts and its Worker twin).

            Gated on canEditSettings, not isAdmin: these three keys carry no
            settings bucket of their own, so the Worker admits them on the
            plain "settings" grant (routes/settings.ts's POST falls back to
            hasPermission(user, 'settings')). Gating the row on isAdmin would
            hide from a manager holding full Settings a control the API would
            accept from them -- the same rule the Shift registration row
            above already follows. isAdmin implies tier 'full', so an admin
            keeps it. */}
        {canEditSettings && showSettingsSection('business') ? (
        <SettingsSection title={t('stock_alerts')}>
          <div className="flex flex-wrap items-end gap-x-4 gap-y-3">
            <label className="flex h-10 items-center gap-2 rounded-xl border border-gray-200 bg-gray-50 px-3 dark:border-gray-700 dark:bg-gray-800/70">
              <input
                type="checkbox"
                checked={lowStockAlertEnabled}
                onChange={(event) => setValue('low_stock_alert_enabled', event.target.checked ? 'true' : 'false')}
              />
              <span className="text-sm font-medium text-gray-800 dark:text-gray-100">{t('low_stock_alert_enabled')}</span>
              <InfoHint label={t('low_stock_alert_enabled')} text={t('low_stock_alert_enabled_hint')} />
            </label>
            <div className="min-w-0">
              <label htmlFor="settings-low-stock-threshold" className="mb-1 flex items-center gap-1 text-xs font-medium text-gray-700 dark:text-gray-300">
                {t('low_stock_threshold_default')}
                <InfoHint label={t('low_stock_threshold_default')} text={t('low_stock_threshold_default_hint')} />
              </label>
              <input
                id="settings-low-stock-threshold"
                name="low_stock_threshold_default"
                className="input h-10 w-24"
                type="number"
                min="0"
                max={MAX_LOW_STOCK_THRESHOLD}
                step="1"
                disabled={!lowStockAlertEnabled}
                value={form.low_stock_threshold_default ?? String(DEFAULT_LOW_STOCK_THRESHOLD)}
                onChange={(event) => setValue('low_stock_threshold_default', event.target.value)}
              />
            </div>
            <div className="min-w-0">
              <label htmlFor="settings-low-stock-mode" className="mb-1 flex items-center gap-1 text-xs font-medium text-gray-700 dark:text-gray-300">
                {t('low_stock_threshold_mode')}
                <InfoHint label={t('low_stock_threshold_mode')} text={t('low_stock_threshold_mode_hint')} />
              </label>
              <AppSelect
                id="settings-low-stock-mode"
                name="low_stock_threshold_mode"
                value={lowStockConfig.mode}
                onChange={(nextValue) => setValue('low_stock_threshold_mode', nextValue)}
                ariaLabel={t('low_stock_threshold_mode')}
                disabled={!lowStockAlertEnabled}
                buttonClassName="h-10"
                menuClassName="min-w-[14rem]"
                options={[
                  { value: 'product', label: t('low_stock_threshold_mode_product') },
                  { value: 'global', label: t('low_stock_threshold_mode_global') },
                ]}
              />
            </div>
          </div>
        </SettingsSection>
        ) : null}

        {showSettingsSection('appearance') ? (
        <SettingsSection title={t('appearance')}>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <div className="mb-2 block text-sm font-medium text-gray-700 dark:text-gray-300">{t('theme')}</div>
              <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
                {THEME_OPTION_KEYS.map(([themeValue, copyKey, defaultLabel]) => (
                  <button
                    key={themeValue}
                    type="button"
                    onClick={() => setValue('theme', themeValue)}
                    className={`rounded-full border px-3 py-1.5 text-sm font-medium transition-colors ${form.theme === themeValue ? 'border-primary-600 bg-primary-50 dark:bg-primary-900/30 text-primary-700 dark:text-primary-400' : 'border-gray-200 dark:border-gray-600 text-gray-600 dark:text-gray-400'}`}
                  >
                    {copy(copyKey, defaultLabel)}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <div className="mb-2 block text-sm font-medium text-gray-700 dark:text-gray-300">{t('language')}</div>
              <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
                {LANGUAGE_OPTION_KEYS.map(([langCode, copyKey, defaultLabel]) => (
                  <button
                    key={langCode}
                    type="button"
                    onClick={() => setValue('language', langCode)}
                    className={`rounded-full border px-3 py-1.5 text-sm font-medium transition-colors ${form.language === langCode ? 'border-primary-600 bg-primary-50 dark:bg-primary-900/30 text-primary-700 dark:text-primary-400' : 'border-gray-200 dark:border-gray-600 text-gray-600 dark:text-gray-400'}`}
                  >
                    {copy(copyKey, defaultLabel)}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </SettingsSection>
        ) : null}

        {showSettingsSection('appearance') ? (
        <SettingsSection title={t('design_typography')} description={t('customize_fonts')}>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
            <div>
              <label htmlFor="settings-ui-font-size" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                {t('font_size_label')} <span className="text-gray-400 font-normal">({form.ui_font_size || 14}px)</span>
              </label>
              <input
                id="settings-ui-font-size"
                name="ui_font_size"
                type="range"
                min="12"
                max="20"
                step="1"
                value={form.ui_font_size || 14}
                onChange={(event) => setValue('ui_font_size', event.target.value)}
                className="w-full accent-primary-600"
              />
            </div>

            <div>
              <label htmlFor="settings-ui-title-font-size" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                {t('page_title_size_label')} <span className="text-gray-400 font-normal">({previewTitleSize}px)</span>
              </label>
              <input
                id="settings-ui-title-font-size"
                name="ui_title_font_size"
                type="range"
                min="20"
                max="40"
                step="1"
                value={form.ui_title_font_size || previewTitleSize}
                onChange={(event) => setValue('ui_title_font_size', event.target.value)}
                className="w-full accent-primary-600"
              />
            </div>

            <div>
              <label htmlFor="settings-ui-sidebar-font-size" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                {t('sidebar_text_size_label')} <span className="text-gray-400 font-normal">({previewSidebarSize}px)</span>
              </label>
              <input
                id="settings-ui-sidebar-font-size"
                name="ui_sidebar_font_size"
                type="range"
                min="12"
                max="22"
                step="1"
                value={form.ui_sidebar_font_size || previewSidebarSize}
                onChange={(event) => setValue('ui_sidebar_font_size', event.target.value)}
                className="w-full accent-primary-600"
              />
            </div>

            <div>
              <label htmlFor="settings-ui-section-font-size" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                {t('section_heading_size_label')} <span className="text-gray-400 font-normal">({previewSectionSize}px)</span>
              </label>
              <input
                id="settings-ui-section-font-size"
                name="ui_section_font_size"
                type="range"
                min="13"
                max="26"
                step="1"
                value={form.ui_section_font_size || previewSectionSize}
                onChange={(event) => setValue('ui_section_font_size', event.target.value)}
                className="w-full accent-primary-600"
              />
            </div>

            <div>
              <label htmlFor="settings-ui-table-font-size" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                {t('table_row_text_size_label')} <span className="text-gray-400 font-normal">({previewTableSize}px)</span>
              </label>
              <input
                id="settings-ui-table-font-size"
                name="ui_table_font_size"
                type="range"
                min="11"
                max="20"
                step="1"
                value={form.ui_table_font_size || previewTableSize}
                onChange={(event) => setValue('ui_table_font_size', event.target.value)}
                className="w-full accent-primary-600"
              />
            </div>

            <div>
              <label htmlFor="settings-ui-chip-font-size" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                {t('badge_chip_text_size_label')} <span className="text-gray-400 font-normal">({previewChipSize}px)</span>
              </label>
              <input
                id="settings-ui-chip-font-size"
                name="ui_chip_font_size"
                type="range"
                min="10"
                max="18"
                step="1"
                value={form.ui_chip_font_size || previewChipSize}
                onChange={(event) => setValue('ui_chip_font_size', event.target.value)}
                className="w-full accent-primary-600"
              />
            </div>

            <FontFamilyPicker value={toStringValue(form.ui_font_family, 'system')} onChange={(value) => setValue('ui_font_family', value)} />

            <div>
              <div className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">{t('card_style')}</div>
              <div className="grid grid-cols-3 gap-1.5">
                {CARD_STYLE_OPTION_KEYS.map(([radius, labelKey]) => (
                  <button
                    key={radius}
                    type="button"
                    onClick={() => setValue('ui_border_radius', radius)}
                    className={`py-2 text-xs border-2 transition-colors ${radius === 'sharp' ? 'rounded-sm' : radius === 'pill' ? 'rounded-full' : 'rounded-lg'} ${(form.ui_border_radius || 'rounded') === radius ? 'border-primary-600 bg-primary-50 dark:bg-primary-900/30 text-primary-700 dark:text-primary-300' : 'border-gray-200 dark:border-gray-600 text-gray-600 dark:text-gray-400'}`}
                  >
                    {t(labelKey)}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <div className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">{t('density')}</div>
              <div className="grid grid-cols-3 gap-1.5">
                {DENSITY_OPTION_KEYS.map(([density, labelKey]) => (
                  <button
                    key={density}
                    type="button"
                    onClick={() => setValue('ui_density', density)}
                    className={`py-2 text-xs rounded-lg border-2 transition-colors ${(form.ui_density || 'comfortable') === density ? 'border-primary-600 bg-primary-50 dark:bg-primary-900/30 text-primary-800 dark:text-primary-300' : 'border-gray-200 dark:border-gray-600 text-gray-600 dark:text-gray-400'}`}
                  >
                    {t(labelKey)}
                  </button>
                ))}
              </div>
            </div>

            <div className="sm:col-span-2 rounded-2xl border border-gray-200 bg-gray-50 p-3 dark:border-gray-700 dark:bg-zinc-900/40">
              <div className="mb-2 text-sm font-semibold text-gray-900 dark:text-white">{t('preview') || 'Preview'}</div>
              <div className="rounded-2xl bg-white p-3 shadow-sm dark:bg-zinc-800" style={{ fontFamily: previewFontFamily }}>
                <div className="mt-1 truncate font-semibold text-gray-900 dark:text-white" style={{ fontSize: `${previewTitleSize}px`, lineHeight: 1.05 }}>
                  {typographyPreview.title}
                </div>
                <p className="mt-1 text-sm text-gray-600 dark:text-gray-300" style={{ fontSize: `${previewBaseSize}px` }}>
                  {typographyPreview.body}
                </p>
              </div>
            </div>

            <div className="sm:col-span-2">
              <label htmlFor="settings-ui-accent-color" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                {t('accent_color')} <span className="text-xs font-normal text-gray-400">{copy('appearanceHintAccent', 'Buttons, active links, and highlights')}</span>
              </label>
              <div className="flex flex-wrap gap-2">
                {accentChoices.map(([color, name]) => (
                  <button
                    key={`${color}-${name}`}
                    type="button"
                    onClick={() => setValue('ui_accent_color', color)}
                    title={name}
                    style={{ background: color }}
                    className={`w-7 h-7 rounded-full border-4 transition-transform ${(form.ui_accent_color || '#9c7a3c') === color ? 'border-white scale-125 shadow-lg' : 'border-transparent hover:scale-110'}`}
                  />
                ))}
                <input
                  id="settings-ui-accent-color"
                  name="ui_accent_color"
                  type="color"
                  value={form.ui_accent_color || '#9c7a3c'}
                  onChange={(event) => setValue('ui_accent_color', event.target.value)}
                  onFocus={(event) => { accentBefore.current = event.target.value }}
                  onBlur={(event) => { if (event.target.value !== accentBefore.current) addStoredColor('ui_custom_accent_colors', event.target.value) }}
                  title={copy('customColor', 'Custom color')}
                  className="w-7 h-7 rounded-full border border-gray-300 cursor-pointer p-0"
                  style={{ padding: 0 }}
                />
              </div>
              {customAccentColors.length ? (
                <div className="mt-2 flex flex-wrap gap-2">
                  {customAccentColors.map((color) => (
                    <button
                      key={`accent-${color}`}
                      type="button"
                      className="inline-flex items-center gap-1 rounded-full border border-gray-200 bg-white px-2 py-1 text-[11px] text-gray-600 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300"
                      onClick={() => removeStoredColor('ui_custom_accent_colors', color)}
                      title={copy('remove_color', 'Remove {color}').replace('{color}', color)}
                    >
                      <span className="h-3 w-3 rounded-full border border-gray-200" style={{ background: color }} />
                      <span>{color}</span>
                      <Trash2 className="h-3 w-3" />
                    </button>
                  ))}
                </div>
              ) : null}
            </div>

            <SwatchPicker
              fieldId="settings-ui-sidebar-color"
              colors={sidebarColorChoices}
              value={toStringValue(form.ui_sidebar_color)}
              onChange={(value) => setValue('ui_sidebar_color', value)}
              fallbackValue={form.theme === 'dark' ? '#0f172a' : '#ffffff'}
              title={copy('sidebarColorTitle', 'Sidebar Color')}
              hint={copy('sidebarColorHint', 'Navigation background')}
              resetLabel={copy('resetToDefault', 'Reset to default')}
              removeLabel={copy('remove_color', 'Remove {color}')}
              autoLabel={copy('autoLabel', 'auto')}
              customColorTitle={copy('customColor', 'Custom color')}
              customColors={customSidebarColors}
              onAddCustomColor={(value) => addStoredColor('ui_custom_sidebar_colors', value)}
              onRemoveCustomColor={(value) => removeStoredColor('ui_custom_sidebar_colors', value)}
            />

            <SwatchPicker
              fieldId="settings-ui-page-bg"
              colors={pageBgChoices}
              value={toStringValue(form.ui_page_bg)}
              onChange={(value) => setValue('ui_page_bg', value)}
              fallbackValue={form.theme === 'dark' ? '#0f172a' : '#f9fafb'}
              title={copy('pageBgTitle', 'Page Background')}
              hint={copy('pageBgHint', 'Main content area')}
              resetLabel={copy('resetToDefault', 'Reset to default')}
              removeLabel={copy('remove_color', 'Remove {color}')}
              autoLabel={copy('autoLabel', 'auto')}
              customColorTitle={copy('customColor', 'Custom color')}
              customColors={customPageBgColors}
              onAddCustomColor={(value) => addStoredColor('ui_custom_page_bg_colors', value)}
              onRemoveCustomColor={(value) => removeStoredColor('ui_custom_page_bg_colors', value)}
            />

            <SwatchPicker
              fieldId="settings-ui-sidebar-text-color"
              colors={sidebarTextChoices}
              value={toStringValue(form.ui_sidebar_text_color)}
              onChange={(value) => setValue('ui_sidebar_text_color', value)}
              fallbackValue={form.theme === 'dark' ? '#f8fafc' : '#111827'}
              title={copy('sidebarTextColorTitle', 'Sidebar Text & Icon Color')}
              hint={copy('sidebarTextColorHint', 'Overrides page names, section text, and icons on the sidebar/mobile nav')}
              resetLabel={copy('resetToDefault', 'Reset to default')}
              removeLabel={copy('remove_color', 'Remove {color}')}
              autoLabel={copy('autoLabel', 'auto')}
              customColorTitle={copy('customColor', 'Custom color')}
              customColors={customSidebarTextColors}
              onAddCustomColor={(value) => addStoredColor('ui_custom_sidebar_text_colors', value)}
              onRemoveCustomColor={(value) => removeStoredColor('ui_custom_sidebar_text_colors', value)}
            />
          </div>
        </SettingsSection>
        ) : null}

        {isAdmin && showSettingsSection('appearance') ? (
        <SettingsSection title={t('timezone')} description={t('timezone_desc')}>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <div className="text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">{t('display_timezone')}</div>
              <div className="flex h-10 items-center rounded-lg border border-gray-200 bg-gray-50 px-3 text-sm font-medium text-gray-800 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100">{BUSINESS_TIME_ZONE.replace(/_/g, ' ')}</div>
              <p className="mt-1 text-xs text-gray-500">{copy('timezone_note', 'All times are Phnom Penh time, on every device.')}</p>
            </div>

            <div className="bg-primary-50 dark:bg-primary-900/20 rounded-xl p-3 text-xs">
              <p className="font-semibold text-primary-700 dark:text-primary-300 mb-1">{t('current_device_time')}</p>
              <p className="font-mono text-primary-600 dark:text-primary-400"><DevicePreviewClock format={formatPreviewDateTime} /></p>
              <p className="text-gray-500 mt-1">{t('display_timezone')}: <strong>{selectedDisplayTimezone}</strong></p>
              <p className="text-gray-500 mt-1">{t('device_timezone')}: <strong>{fmtTimezoneLabel(deviceTimezone)}</strong></p>
              <p className="text-gray-400 mt-1">{t('timezone_display_note')}</p>
            </div>
          </div>
        </SettingsSection>
        ) : null}

        {isAdmin && showSettingsSection('appearance') ? (
        <SettingsSection title={copy('navigationTitle', 'Navigation Layout')} description={copy('navigationHint', 'Sidebar order, landing page and mobile navigation mode. The 4 pinned items show only in the Sections mode bottom bar.')}>

          <div className="mb-4">
            <label htmlFor="settings-default-landing-page" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">
              {copy('defaultLandingPage', 'Default landing page')}
            </label>
            <p className="mb-2 text-xs text-gray-500 dark:text-gray-400">
              {copy('defaultLandingPageHint', 'Which page opens first after signing in. Applies to every user unless they navigate elsewhere.')}
            </p>
            <AppSelect
              id="settings-default-landing-page"
              name="default_landing_page"
              value={form.default_landing_page ? String(form.default_landing_page) : 'dashboard'}
              onChange={(nextValue) => setValue('default_landing_page', nextValue)}
              ariaLabel={copy('defaultLandingPage', 'Default landing page')}
              className="w-full sm:w-72"
              buttonClassName="h-9 w-full text-sm"
              options={navItems.map((item) => ({
                value: item.id,
                label: getSettingsNavLabel(item, t),
              }))}
            />
          </div>

          <div className="mb-4 rounded-xl border border-primary-100 bg-primary-50 p-3 dark:border-primary-900/40 dark:bg-primary-900/20">
            <div className="flex items-center justify-between gap-3">
              <div className="text-xs font-semibold text-primary-700 dark:text-primary-300">{copy('mobilePinned', 'Pinned on mobile')}</div>
              <button type="button" className="btn-secondary px-3 py-1 text-xs" onClick={resetNavigationLayout}>
                {copy('navReset', 'Reset navigation')}
              </button>
            </div>
            <div className="mt-2 grid gap-2">
              {mobilePinnedItems.length ? mobilePinnedItems.map((item, index) => (
                <div
                  key={`pin-${item.id}`}
                  draggable
                  onDragStart={() => setDragPinnedId(item.id)}
                  onDragOver={(event) => event.preventDefault()}
                  onDrop={() => {
                    movePinnedBefore(dragPinnedId, item.id)
                    setDragPinnedId(null)
                  }}
                  onDragEnd={() => setDragPinnedId(null)}
                  className={`flex items-center gap-2 rounded-lg border border-primary-200 bg-white px-2.5 py-1.5 text-xs dark:border-primary-900/50 dark:bg-primary-950/40 ${dragPinnedId === item.id ? 'opacity-60' : ''}`}
                >
                  <span className="cursor-grab text-gray-400" title={copy('dragToReorder', 'Drag to reorder')}>
                    <GripVertical className="h-4 w-4" />
                  </span>
                  <span className="min-w-0 flex flex-1 items-center gap-2 truncate text-gray-700 dark:text-gray-200">
                    {(() => {
                      const Icon = SETTINGS_NAV_ICONS[item.id] || SettingsIcon
                      return <Icon className="h-4 w-4 flex-shrink-0 text-primary-600 dark:text-primary-400" />
                    })()}
                    <span className="truncate">{index + 1}. {getSettingsNavLabel(item, t)}</span>
                  </span>
                  <button
                    type="button"
                    className="btn-secondary flex h-7 w-7 items-center justify-center px-0 py-0"
                    onClick={() => movePinnedItem(item.id, 'up')}
                    disabled={index === 0}
                    aria-label={copy('moveUp', 'Up')}
                    title={copy('moveUp', 'Up')}
                  >
                    <ArrowUp className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    className="btn-secondary flex h-7 w-7 items-center justify-center px-0 py-0"
                    onClick={() => movePinnedItem(item.id, 'down')}
                    disabled={index === mobilePinnedItems.length - 1}
                    aria-label={copy('moveDown', 'Down')}
                    title={copy('moveDown', 'Down')}
                  >
                    <ArrowDown className="h-3.5 w-3.5" />
                  </button>
                </div>
              )) : (
                <div className="rounded-lg border border-dashed border-primary-200 px-3 py-2 text-xs text-primary-700 dark:border-primary-900/50 dark:text-primary-300">
                  {copy('noPinnedItems', 'No pinned items yet.')}
                </div>
              )}
            </div>
          </div>

          <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-gray-200 bg-gray-50 p-3 dark:border-gray-700 dark:bg-gray-800/70">
            <div className="flex items-center gap-1.5">
              <div className="text-xs font-semibold text-gray-700 dark:text-gray-200">{copy('mobile_section_nav_title', 'Mobile navigation')}</div>
              <InfoHint label={copy('mobile_section_nav_title', 'Mobile navigation')} text={copy('mobile_section_nav_hint', 'Expand groups in the main menu and open a section directly, or keep the section tabs.')} />
            </div>
            <div className="flex gap-2">
              {MOBILE_SECTION_NAV_MODE_KEYS.map(([modeValue, copyKey, defaultLabel]) => {
                const currentMode = mobileSectionNavMode
                const isActive = currentMode === modeValue
                return (
                  <button
                    key={modeValue}
                    type="button"
                    onClick={() => {
                      writeMobileSectionNavMode(modeValue)
                      setValue(MOBILE_SECTION_NAV_SETTINGS_KEY, modeValue)
                    }}
                    aria-pressed={isActive}
                    className={`min-h-11 rounded-full border px-3 py-1.5 text-sm font-medium transition-colors ${isActive ? 'border-primary-600 bg-primary-50 dark:bg-primary-900/30 text-primary-700 dark:text-primary-400' : 'border-gray-200 dark:border-gray-600 text-gray-600 dark:text-gray-400'}`}
                  >
                    {copy(copyKey, defaultLabel)}
                  </button>
                )
              })}
            </div>
          </div>

          <div className="grid gap-2">
            {navItems.map((item, index) => {
              const isPinned = mobilePinned.includes(item.id)
              const Icon = SETTINGS_NAV_ICONS[item.id] || SettingsIcon
              return (
                <div
                  key={item.id}
                  draggable
                  onDragStart={() => setDragNavId(item.id)}
                  onDragOver={(event) => event.preventDefault()}
                  onDrop={() => {
                    moveNavBefore(dragNavId, item.id)
                    setDragNavId(null)
                  }}
                  onDragEnd={() => setDragNavId(null)}
                  className={`rounded-xl border border-gray-200 bg-gray-50 px-2 py-1.5 dark:border-gray-700 dark:bg-gray-800/70 ${dragNavId === item.id ? 'opacity-60' : ''}`}
                >
                  <div className="flex items-center gap-2">
                    <span className="cursor-grab text-gray-400" title={copy('dragToReorder', 'Drag to reorder')}>
                      <GripVertical className="h-4 w-4" />
                    </span>
                    <div className="rounded-lg bg-white p-1.5 text-primary-600 shadow-sm dark:bg-gray-900 dark:text-primary-400">
                      <Icon className="h-3.5 w-3.5" />
                    </div>
                    <div className="min-w-0 flex flex-1 items-center gap-2">
                      <div className="min-w-0 flex-1 truncate text-sm font-medium text-gray-800 dark:text-gray-100">{getSettingsNavLabel(item, t)}</div>
                      <span className="rounded-full bg-white px-2 py-0.5 text-[11px] font-semibold text-gray-500 shadow-sm dark:bg-gray-900 dark:text-gray-300">
                        {index + 1}
                      </span>
                    </div>
                    <div className="ml-auto flex items-center gap-1">
                      <button
                        type="button"
                        className="btn-secondary flex h-7 w-7 items-center justify-center px-0 py-0"
                        onClick={() => moveNavItem(item.id, 'up')}
                        disabled={index === 0}
                        aria-label={copy('moveUp', 'Up')}
                        title={copy('moveUp', 'Up')}
                      >
                        <ArrowUp className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        className="btn-secondary flex h-7 w-7 items-center justify-center px-0 py-0"
                        onClick={() => moveNavItem(item.id, 'down')}
                        disabled={index === navItems.length - 1}
                        aria-label={copy('moveDown', 'Down')}
                        title={copy('moveDown', 'Down')}
                      >
                        <ArrowDown className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        className={`flex h-7 w-7 items-center justify-center rounded-md border px-0 py-0 transition-colors ${isPinned ? 'border-primary-500 bg-primary-50 text-primary-700 dark:bg-primary-900/30 dark:text-primary-300' : 'border-gray-200 text-gray-600 dark:border-gray-600 dark:text-gray-300'}`}
                        onClick={() => toggleMobilePinned(item.id)}
                        aria-label={isPinned ? copy('pinned', 'Pinned') : copy('inMoreMenu', 'Menu')}
                        title={isPinned ? copy('pinned', 'Pinned') : copy('inMoreMenu', 'Menu')}
                      >
                        {isPinned ? <Pin className="h-3.5 w-3.5" /> : <PinOff className="h-3.5 w-3.5" />}
                      </button>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>

        </SettingsSection>
        ) : null}

        {isAdmin && showSettingsSection('business') ? (
        <SettingsSection title={t('manage_payment_methods')} description={t('configure_payment_desc')}>

          {/* User, Sep 4 2026: "the payment methods made and entered in sales
              and so on did not get updated in the available payment methods".
              New sales now register their own method server-side; this strip is
              for the history taken before that. It names the methods and asks,
              rather than quietly rewriting the shop's checkout list -- and it
              renders nothing at all when there is nothing missing, so the
              ordinary case is unchanged. */}
          {unregisteredPm.length > 0 ? (
            <div className="mb-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 dark:border-amber-800/50 dark:bg-amber-900/20">
              <div className="text-sm font-medium text-amber-800 dark:text-amber-200">
                {t('payment_methods_used_not_listed') || 'Used on sales but not in this list'}
              </div>
              <div className="mt-1 flex flex-wrap gap-1.5">
                {unregisteredPm.map((method) => (
                  <span key={method} className="rounded-full border border-amber-300 bg-white px-2 py-0.5 text-xs text-amber-800 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200">
                    {method}
                  </span>
                ))}
              </div>
              <button
                type="button"
                className="btn-primary mt-2 text-xs"
                disabled={pmBackfilling}
                onClick={() => void addUsedPaymentMethods()}
              >
                {pmBackfilling
                  ? (t('loading') || 'Saving')
                  : (t('add_payment_methods_used') || 'Add them to checkout choices')}
              </button>
            </div>
          ) : null}

          <div className="space-y-2 mb-3 max-h-48 overflow-auto">
            {pmList.map((paymentMethod, index) => (
              <div key={`${paymentMethod}-${index}`} className="flex items-center gap-2 px-3 py-2 bg-gray-50 dark:bg-gray-700/50 rounded-lg">
                <span className="flex-1 text-sm text-gray-700 dark:text-gray-300">{paymentMethod}</span>
                <button
                  type="button"
                  onClick={() => setRenameDraft({ from: paymentMethod, to: paymentMethod })}
                  className="rounded px-2 py-1 text-xs text-blue-600 hover:bg-blue-50 dark:text-blue-300 dark:hover:bg-blue-900/20"
                  title={t('rename_payment_method') || 'Rename payment method'}
                  aria-label={t('rename_payment_method') || 'Rename payment method'}
                >
                  {t('rename') || 'Rename'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    void askToConfirm({
                      title: t('payment_method_remove_title') || 'Remove payment method?',
                      message: (t('payment_method_remove_confirm') || 'Remove "{name}" from checkout choices? Existing sales keep their recorded payment method.').replace('{name}', paymentMethod),
                      confirmLabel: t('remove') || 'Remove',
                      danger: true,
                    }).then((confirmed) => {
                      if (confirmed) void savePaymentMethods(pmList.filter((_, methodIndex) => methodIndex !== index))
                    })
                  }}
                  className="text-red-400 hover:text-red-600 text-xs px-2 py-1 rounded hover:bg-red-50 dark:hover:bg-red-900/20"
                >
                  {t('remove')}
                </button>
              </div>
            ))}
          </div>

          <div className="flex flex-col gap-2 sm:flex-row">
            <input
              id="settings-new-payment-method"
              name="new_payment_method"
              autoComplete="off"
              aria-label={t('add_payment_placeholder')}
              className="input flex-1 text-sm"
              placeholder={t('add_payment_placeholder')}
              value={newPm}
              onChange={(event) => setNewPm(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && newPm.trim()) {
                  void savePaymentMethods([...pmList, newPm.trim()]).then((saved) => { if (saved) setNewPm('') })
                }
              }}
            />
            <button
              type="button"
              className="btn-primary text-sm"
              onClick={() => {
                if (!newPm.trim()) return
                void savePaymentMethods([...pmList, newPm.trim()]).then((saved) => { if (saved) setNewPm('') })
              }}
            >
              + {t('add')}
            </button>
          </div>
        </SettingsSection>
        ) : null}

        {isAdmin && showSettingsSection('security') ? (
          <SettingsSection
            title={t('notifications') || 'Notifications'}
            description={t('notification_settings_desc') || 'Choose which business alerts appear in the top-bar notification center.'}
          >
            <div className="grid gap-3 sm:grid-cols-2">
              {[
                ['notifications_inventory_enabled', 'notification_inventory_alerts', 'Inventory alerts', 'notification_inventory_alerts_desc', 'Low stock and no stock warnings'],
                ['notifications_expiry_enabled', 'notification_expiry_alerts', 'Expiry alerts', 'notification_expiry_alerts_desc', 'Products expiring soon or already expired'],
                ['notifications_supplier_credit_enabled', 'notification_supplier_credit_alerts', 'Not Yet Paid supplier purchase alerts', 'notification_supplier_credit_alerts_desc', 'Not Yet Paid supplier purchases coming due or overdue'],
                ['notifications_sales_enabled', 'notification_sales_alerts', 'Sales alerts', 'notification_sales_alerts_desc', 'Not Paid and delivery follow-up'],
                ['notifications_loyalty_enabled', 'notification_loyalty_alerts', 'Loyalty alerts', 'notification_loyalty_alerts_desc', 'Customers who reached your points target'],
                ['notifications_portal_enabled', 'notification_portal_alerts', 'Website alerts', 'notification_portal_alerts_desc', 'Other website notices (pending Share & Reward submissions always appear, regardless of this setting)'],
                ['notifications_system_enabled', 'notification_system_alerts', 'System alerts', 'notification_system_alerts_desc', 'Only actionable system reminders'],
              ].map(([key, labelKey, fallbackLabel, descKey, fallbackDesc]) => (
                <label key={key} className="flex items-center justify-between rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 dark:border-gray-700 dark:bg-gray-800/70">
                  <div className="pr-3">
                    <div className="text-sm font-medium text-gray-800 dark:text-gray-100">{t(labelKey) || fallbackLabel}</div>
                    <div className="text-xs text-gray-500 dark:text-gray-400">{t(descKey) || fallbackDesc}</div>
                  </div>
                  <input
                    type="checkbox"
                    checked={String(form[key] ?? 'true') !== 'false'}
                    onChange={(event) => setValue(key, event.target.checked ? 'true' : 'false')}
                  />
                </label>
              ))}
              <div className="sm:col-span-2">
                <label htmlFor="settings-notifications-expiry-days" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  {t('notification_expiry_days') || 'Expiry alert window'}
                </label>
                <input
                  id="settings-notifications-expiry-days"
                  name="notifications_expiry_days"
                  className="input max-w-xs"
                  type="number"
                  min="0"
                  max="3650"
                  step="1"
                  value={form.notifications_expiry_days || '30'}
                  onChange={(event) => setValue('notifications_expiry_days', event.target.value)}
                />
                <p className="mt-1.5 text-xs text-gray-500 dark:text-gray-400">
                  {t('notification_expiry_days_desc') || 'Notify when a product expiry date is inside this many days.'}
                </p>
              </div>
              <div className="sm:col-span-2">
                <label htmlFor="settings-notifications-supplier-credit-days" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  {t('notification_supplier_credit_days') || 'Not Yet Paid supplier reminder window'}
                </label>
                <input
                  id="settings-notifications-supplier-credit-days"
                  name="notifications_supplier_credit_days"
                  className="input max-w-xs"
                  type="number"
                  min="0"
                  max="365"
                  step="1"
                  value={form.notifications_supplier_credit_days || '7'}
                  onChange={(event) => setValue('notifications_supplier_credit_days', event.target.value)}
                />
                <p className="mt-1.5 text-xs text-gray-500 dark:text-gray-400">
                  {t('notification_supplier_credit_days_desc') || 'Remind when a Not Yet Paid supplier purchase is due within this many days; overdue purchases always show.'}
                </p>
              </div>
              <div className="sm:col-span-2">
                <label htmlFor="settings-notifications-loyalty-threshold" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  {t('notification_loyalty_threshold') || 'Loyalty points threshold'}
                </label>
                <input
                  id="settings-notifications-loyalty-threshold"
                  name="notifications_loyalty_threshold"
                  className="input max-w-xs"
                  type="number"
                  min="1"
                  step="1"
                  value={form.notifications_loyalty_threshold || '100'}
                  onChange={(event) => setValue('notifications_loyalty_threshold', event.target.value)}
                />
              </div>
              <div className="sm:col-span-2">
                <label htmlFor="settings-notifications-realert" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  {t('notification_realert_interval') || 'Unresolved alert repeat interval'}
                </label>
                <div className="grid gap-2 sm:grid-cols-[minmax(0,16rem)_minmax(0,12rem)]">
                  <AppSelect
                    id="settings-notifications-realert"
                    name="notifications_realert_preset"
                    value={notificationRealertPreset}
                    onChange={(nextValue) => {
                      if (nextValue !== 'custom') {
                        setValue('notifications_realert_minutes', nextValue)
                      }
                    }}
                    ariaLabel={t('notification_realert_interval') || 'Unresolved alert repeat interval'}
                    className="w-full"
                    buttonClassName="h-10 w-full"
                    menuClassName="min-w-[13rem]"
                    options={[
                      { value: '5', label: t('every_5_minutes') || 'Every 5 minutes' },
                      { value: '10', label: t('every_10_minutes') || 'Every 10 minutes' },
                      { value: '30', label: t('every_30_minutes') || 'Every 30 minutes' },
                      { value: '60', label: t('every_hour') || 'Every hour' },
                      { value: 'custom', label: t('custom') || 'Custom' },
                    ]}
                  />
                  <input
                    id="settings-notifications-realert-custom"
                    name="notifications_realert_minutes"
                    className="input"
                    type="number"
                    min="5"
                    max="1440"
                    step="1"
                    value={notificationRealertValue}
                    onChange={(event) => setValue('notifications_realert_minutes', event.target.value)}
                    aria-label={t('notification_realert_minutes') || 'Notification repeat minutes'}
                  />
                </div>
                <p className="mt-1.5 text-xs text-gray-500 dark:text-gray-400">
                  <Sentences text={t('notification_realert_interval_desc') || 'Opening notifications clears the badge. Unresolved alerts can appear again after this interval.'} />
                </p>
              </div>
            </div>
          </SettingsSection>
        ) : null}

        {isAdmin && showSettingsSection('security') ? (
          <SettingsSection
            title={t('telegram_automation_title') || 'Telegram automation'}
            description={t('telegram_automation_desc') || 'Send business activity to one owner/manager Telegram chat. Every category is on by default; turn off any category you do not want.'}
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="flex items-center justify-between rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 sm:col-span-2 dark:border-gray-700 dark:bg-gray-800/70">
                <div className="pr-3">
                  <div className="text-sm font-medium text-gray-800 dark:text-gray-100">{t('telegram_automation_enable') || 'Enable Telegram automation'}</div>
                  <div className="text-xs text-gray-500 dark:text-gray-400">{t('telegram_automation_enable_desc') || 'Turns every selected Telegram message on or off.'}</div>
                </div>
                <input
                  type="checkbox"
                  checked={String(form.telegram_automation_enabled ?? 'true') === 'true'}
                  onChange={(event) => setValue('telegram_automation_enabled', event.target.checked ? 'true' : 'false')}
                  disabled={!canEditSettings}
                />
              </label>
              <div>
                <label htmlFor="settings-telegram-chat-id" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">{t('telegram_chat_id_label') || 'Telegram chat ID'}</label>
                <input
                  id="settings-telegram-chat-id"
                  name="telegram_chat_id"
                  className="input w-full"
                  autoComplete="off"
                  placeholder={t('telegram_chat_id_placeholder') || 'Example: -1001234567890'}
                  value={form.telegram_chat_id || ''}
                  onChange={(event) => setValue('telegram_chat_id', event.target.value)}
                  disabled={!canEditSettings}
                />
              </div>
              <div className="rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 dark:border-gray-700 dark:bg-gray-800/70">
                <div className="text-sm font-medium text-gray-800 dark:text-gray-100">{t('telegram_bot_token_label') || 'Bot token'}</div>
                <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                  {telegramStatus?.configured ? (t('telegram_bot_token_configured') || 'Configured securely on the server.') : (t('telegram_bot_token_not_configured') || 'Not configured on the server yet.')}
                </div>
              </div>
              {[
                ['telegram_sales_enabled', t('telegram_cat_sales') || 'Sales & new receipts', t('telegram_cat_sales_desc') || 'Receipt number, status, totals, items, customer, and branch'],
                ['telegram_status_enabled', t('telegram_cat_status') || 'Receipt status changes', t('telegram_cat_status_desc') || 'Payment, delivery, completion, and cancellation changes'],
                ['telegram_returns_enabled', t('telegram_cat_returns') || 'Customer returns', t('telegram_cat_returns_desc') || 'Return recorded, cancelled or restored: receipt, customer, items and refund'],
                ['telegram_fees_enabled', t('fees') || 'Expenses', t('telegram_cat_fees_desc') || 'New expense: type, amount, date, label, and note'],
                ['telegram_stock_in_enabled', t('stock_in') || 'Stock in', t('telegram_cat_stock_in_desc') || 'Product, quantity, branch, reason, and received date'],
                ['telegram_stock_out_enabled', t('stock_out') || 'Stock out', t('telegram_cat_stock_out_desc') || 'Product, quantity, branch, and reason'],
                // Owner, 5 Oct 2026 (evening): an edit or a merge of a product by anyone who is not an administrator is
                // announced unless this is off. Same unset-means-on default; the form only carries the key once it is toggled.
                ['telegram_products_enabled', t('telegram_cat_products') || 'Product edits and merges', t('telegram_cat_products_desc') || 'Product, what changed, and who did it, for edits and merges by staff who are not administrators'],
                ['telegram_reviews_enabled', t('telegram_cat_reviews') || 'Review requests and decisions', t('telegram_cat_reviews_desc') || "Request sent, approved, rejected or resubmitted: what was asked, the record’s name, who asked, who decided, and any rejection reason (never amounts or costs)"],
                // Owner, 6 Oct 2026: a low or out-of-stock alert when a sale crosses the threshold; unset means on (lib/telegram.ts).
                ['telegram_stock_alert_enabled', t('telegram_cat_stock_alert') || 'Low stock and no stock alerts', t('telegram_cat_stock_alert_desc') || 'When a sale takes a product to its low-stock or no-stock level: product, branch and quantity left. Sent once per crossing'],
                // T10: the Worker reads this key (lib/telegram.ts getTelegramConfig)
                // with the same unset-means-on default as the switches above.
                ['telegram_shift_overview_enabled', t('telegram_reports_overview') || 'Reports overview', t('telegram_reports_overview_desc') || "One minute after a shift closes: that day's overview for the shift's branch, with the shift's cash count (opening, added cash, closing)"],
              ].map(([key, label, description]) => (
                <label key={key} className="flex items-center justify-between rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 dark:border-gray-700 dark:bg-gray-800/70">
                  <div className="pr-3">
                    <div className="text-sm font-medium text-gray-800 dark:text-gray-100">{label}</div>
                    <div className="text-xs text-gray-500 dark:text-gray-400"><Sentences text={description} /></div>
                  </div>
                  <input
                    type="checkbox"
                    // Unset returns follows Sales -- the Worker's own default
                    // (lib/telegram.ts getTelegramConfig): returns were sent as
                    // sales alerts before they had a switch of their own.
                    checked={String(form[key] ?? (key === 'telegram_returns_enabled' ? (form.telegram_sales_enabled ?? 'true') : 'true')) === 'true'}
                    onChange={(event) => setValue(key, event.target.checked ? 'true' : 'false')}
                    disabled={!canEditSettings}
                  />
                </label>
              ))}
              <TelegramSummarySections form={form} setValue={setValue} disabled={!canEditSettings} t={t} />
              <div className="sm:col-span-2 flex items-center justify-between gap-3 rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 dark:border-gray-700 dark:bg-gray-800/70">
                <div className="min-w-0 pr-3">
                  <label htmlFor="settings-telegram-language" className="block text-sm font-medium leading-relaxed text-gray-800 dark:text-gray-100">
                    {t('telegram_language_label') || 'Report language'}
                  </label>
                  <div className="text-xs leading-relaxed text-gray-500 dark:text-gray-400">
                    {t('telegram_language_desc') || 'Language of every Telegram report and alert.'}
                  </div>
                </div>
                <AppSelect
                  id="settings-telegram-language"
                  name="telegram_language"
                  // Display-only default: an empty or unrecognised stored value shows
                  // "both" and writes nothing, the same convention the category
                  // switches use with String(form[key] ?? 'true'). The owner's first
                  // explicit pick is the first value ever saved for this key.
                  value={form.telegram_language === 'en' || form.telegram_language === 'km' ? String(form.telegram_language) : 'both'}
                  onChange={(nextValue) => setValue('telegram_language', nextValue)}
                  ariaLabel={t('telegram_language_label') || 'Report language'}
                  disabled={!canEditSettings}
                  buttonClassName="h-10 min-w-[11rem] text-sm"
                  menuClassName="min-w-[12rem]"
                  options={[
                    { value: 'both', label: t('telegram_language_both') || 'Khmer + English' },
                    { value: 'en', label: t('english') || 'English' },
                    { value: 'km', label: t('khmer') || 'Khmer' },
                  ]}
                />
              </div>
              <div className="sm:col-span-2 rounded-xl border border-gray-200 bg-gray-50 px-3 py-3 dark:border-gray-700 dark:bg-gray-800/70">
                <div className="text-sm font-medium text-gray-800 dark:text-gray-100">{t('telegram_topics_title') || 'Forum topics'}</div>
                <div className="mt-1 text-xs text-gray-500 dark:text-gray-400"><Sentences text={t('telegram_topics_desc') || 'Send each message type to its own topic in a Telegram forum group. Leave a field empty to send it to the group itself (General).'} /></div>
                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  {[
                    ['telegram_topic_shift', t('telegram_topic_shift_label') || 'Shift reports'],
                    ['telegram_topic_sales', t('telegram_topic_sales_label') || 'Sale invoices'],
                    ['telegram_topic_status', t('telegram_topic_status_label') || 'Status updates'],
                    ['telegram_topic_returns', t('telegram_topic_returns_label') || 'Returns'],
                    ['telegram_topic_expenses', t('telegram_topic_expenses_label') || 'Expenses & fees'],
                    ['telegram_topic_stock', t('telegram_topic_stock_label') || 'Stock in/out'],
                    ['telegram_topic_reports', t('telegram_topic_reports_label') || "Day's summary"],
                    ['telegram_topic_alerts', t('telegram_topic_alerts_label') || 'Test & alerts'],
                    ['telegram_topic_system', t('telegram_topic_system_label') || 'System alarms'],
                  ].map(([key, label]) => (
                    <div key={key}>
                      <label htmlFor={`settings-${key.replace(/_/g, '-')}`} className="mb-1 block text-xs font-medium text-gray-700 dark:text-gray-300">{label}</label>
                      <input
                        id={`settings-${key.replace(/_/g, '-')}`}
                        name={key}
                        className="input w-full"
                        inputMode="numeric"
                        autoComplete="off"
                        placeholder={key === 'telegram_topic_system' ? t('telegram_topic_system_placeholder') || "Empty = Day's summary topic" : t('telegram_topic_placeholder') || 'Empty = Group (General)'}
                        value={form[key] || ''}
                        onChange={(event) => setValue(key, event.target.value)}
                        disabled={!canEditSettings}
                      />
                    </div>
                  ))}
                </div>
                <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
                  {t('telegram_topics_help') || 'To find a topic ID: open the topic in Telegram, tap Share, copy the link, and use the number after the last slash.'}
                </p>
                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                  <Sentences text={t('telegram_topics_command_help') || 'Or type /settopic <type> inside the topic, e.g. /settopic sales (group admins only). /settopic sales general sends it back to the group. Type /topics to see where each type goes.'} />
                </p>
              </div>
              <div className="sm:col-span-2 flex flex-wrap gap-2 pt-1">
                <button type="button" className="btn-secondary text-sm" onClick={() => void runTelegramAction('test')} disabled={!canEditSettings || telegramAction !== null}>
                  {telegramAction === 'test' ? (t('telegram_sending_test') || 'Sending test...') : (t('telegram_send_test') || 'Send test message')}
                </button>
                <button type="button" className="btn-secondary text-sm" onClick={() => void runTelegramAction('summary')} disabled={!canEditSettings || telegramAction !== null}>
                  {telegramAction === 'summary' ? (t('telegram_sending_summary') || 'Sending summary...') : (t('telegram_send_today_summary') || "Send today's summary")}
                </button>
              </div>
              <p className="sm:col-span-2 text-xs text-gray-500 dark:text-gray-400">
                <Sentences text={t('telegram_help_paragraph')} />
              </p>
              <div className="sm:col-span-2 rounded-xl bg-gray-50 px-3 py-2 text-xs text-gray-600 dark:bg-gray-800/70 dark:text-gray-300">
                <span className="font-medium">{t('telegram_help_commands_label')}</span> {t('telegram_help_commands_desc')} <code>/report</code>, <code>/sales</code>, <code>/shift</code>, <code>/fees</code>, <code>/stock</code>, <code>/inventory</code>, <code>/settopic</code>, <code>/topics</code>, {t('telegram_help_commands_and')} <code>/help</code>. {t('telegram_help_commands_note')}
              </div>
            </div>
          </SettingsSection>
        ) : null}

        {isAdmin && showSettingsSection('security') ? (
          <SettingsSection
            title={t('audit_log_retention') || 'Audit log retention'}
            description={t('audit_log_retention_desc') || 'Older audit log entries are cleared automatically, except the records that are kept forever. There is no manual "Clear" action anymore.'}
          >
            <AuditRetentionSetting
              t={t}
              notify={notify}
              username={String(user?.username || '')}
              value={toStringValue(settings.audit_log_retention_days) || '21'}
              onSaved={() => loadSettings({ force: true })}
            />
          </SettingsSection>
        ) : null}
        </SettingsRenderBoundary>

        {/* Same gate as the header Save above: a View-tier grant gets the read-only badge there and no second Save here
            (handleSaveSettings only raised the view-only notice, and the Worker refuses the POST). */}
        {canEditSettings ? (
          <button type="button" className="btn-primary px-8 py-3 text-base w-full sm:w-auto" onClick={handleSaveSettings} disabled={savingSettings || uploadingImage}>
            {savingSettings ? (t('saving') || 'Saving...') : t('save')}
          </button>
        ) : null}

        <p className="text-xs leading-relaxed text-gray-500 dark:text-gray-400">
          <a
            href="/THIRD_PARTY_NOTICES.txt"
            target="_blank"
            rel="noreferrer"
            data-settings-notices="true"
            className="underline underline-offset-2 hover:text-gray-700 dark:hover:text-gray-200"
          >
            {t('open_source_notices') || 'Open-source notices'}
          </a>
        </p>
      </div>
      {confirmDialog}
      {renameDraft ? (
        <ConfirmDialog
          t={t}
          title={t('rename_payment_method') || 'Rename payment method'}
          items={[
            { label: t('before') || 'Before', value: renameDraft.from },
            { label: t('after') || 'After', value: renamedTo || '—' },
          ]}
          confirmLabel={t('rename') || 'Rename'}
          confirmDisabled={!renamedTo || renamedTo === renameDraft.from}
          onConfirm={() => { void submitPaymentMethodRename() }}
          onClose={() => setRenameDraft(null)}
        >
          <div>
            <label htmlFor="settings-rename-payment-method" className="mb-1 block text-xs font-medium text-gray-600 dark:text-gray-300">{t('payment_method_new_name') || 'New name'}</label>
            <input
              id="settings-rename-payment-method"
              name="rename_payment_method"
              autoComplete="off"
              autoFocus
              className="input text-sm"
              value={renameDraft.to}
              onChange={(event) => setRenameDraft((current) => (current ? { ...current, to: event.target.value } : current))}
              onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); void submitPaymentMethodRename() } }}
            />
          </div>
        </ConfirmDialog>
      ) : null}
    </div>
  )
}
