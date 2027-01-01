import Sentences from '../shared/Sentences.tsx'
import type { ChangeEvent, ComponentProps, ComponentType, ReactNode } from 'react'
import { lazyRetry } from '../../utils/lazyImport.ts'
import { loadErrorClass, pausedUntilOf, readBudgetSentence } from '../../api/readBudgetShed.ts'
import { fmtDateTime24, parseServerTimestampMs } from '../../utils/formatters.ts'
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import CheckSquare from 'lucide-react/dist/esm/icons/check-square.js'
import Copy from 'lucide-react/dist/esm/icons/copy.js'
import Download from 'lucide-react/dist/esm/icons/download.js'
import FolderOpen from 'lucide-react/dist/esm/icons/folder-open.js'
import History from 'lucide-react/dist/esm/icons/history.js'
import ImagePlus from 'lucide-react/dist/esm/icons/image-plus.js'
import MoreHorizontal from 'lucide-react/dist/esm/icons/more-horizontal.js'
import KeyRound from 'lucide-react/dist/esm/icons/key-round.js'
import Lock from 'lucide-react/dist/esm/icons/lock.js'
import LockOpen from 'lucide-react/dist/esm/icons/unlock.js'
import PencilLine from 'lucide-react/dist/esm/icons/pencil-line.js'
import Square from 'lucide-react/dist/esm/icons/square.js'
import Trash2 from 'lucide-react/dist/esm/icons/trash-2.js'
import Upload from 'lucide-react/dist/esm/icons/upload.js'
import { useApp as useAppHook, useSync as useSyncHook } from '../../AppContext.tsx'
import PageHeader from '../shared/PageHeader'
import Modal from '../shared/Modal'
import { useConfirmDialog } from '../shared/useConfirmDialog.tsx'
import ActionHistoryBar from '../shared/ActionHistoryBar'
import ChipRail, { RailChip } from '../shared/kit/ChipRail.tsx'
import FilterMenu from '../shared/FilterMenu'
import ButtonGuidePopover from '../shared/ButtonGuidePopover'
import EntityLink from '../shared/EntityLink.tsx'
import LazyPortalMenu from '../shared/LazyPortalMenu'
import SearchInput from '../shared/SearchInput'
import FileTile, { FILE_GRID_CLASS, FileTileSkeleton, TILE_CONTROL_CLASS, TILE_CORNER_CLASS, fileUrl, formatFileSize } from './FileTile.tsx'
import { picksParam, togglePick } from '../../utils/filterPicks.ts'
import PaginationControls, { TopPager } from '../shared/PaginationControls'
import { useIsPageActive } from '../shared/pageActivity'
import { useActionHistory } from '../../utils/actionHistory.ts'
import { cloneHistorySnapshot, extractHistoryResultId } from '../../utils/historyHelpers.ts'
import { resolvePublicAssetUrl } from '../../utils/publicAssetUrls.ts'
import { useDebouncedValue } from '../../utils/useDebouncedValue.ts'
import { getSyncServerUrl } from '../../api/http.ts'
import { logicalAssetDisplayName, logicalAssetDownloadPath, logicalAssetKey } from './libraryLogicalRows.ts'
import { beginSingleAction, finishSingleAction } from '../../utils/actionGuards.ts'
import {
  beginTrackedRequest,
  invalidateTrackedRequest,
  isTrackedRequestCurrent,
  withLoaderTimeout,
} from '../../utils/loaders.ts'
import {
  deleteFileAsset as deleteFileAssetRequest,
  getFiles as getFilesRequest,
  LIBRARY_IMAGE_COMPRESS_OPTIONS,
  MAX_UPLOAD_MEGABYTES,
  renameFileAsset as renameFileAssetRequest,
  getFileUsage as getFileUsageRequest,
  rewireFileAsset as rewireFileAssetRequest,
  type FileUsageDetail,
  uploadFileAsset as uploadFileAssetRequest,
} from '../../api/fileTransport.ts'
import {
  createAiProvider as createAiProviderRequest,
  deleteAiProvider as deleteAiProviderRequest,
  getAiProviders as getAiProvidersRequest,
  getAiResponses as getAiResponsesRequest,
  testAiProvider as testAiProviderRequest,
  updateAiProvider as updateAiProviderRequest,
} from '../../api/aiTransport.ts'

const loadFilesProvidersTab = () => import('./FilesProvidersTab.tsx')
const loadFilesResponsesTab = () => import('./FilesResponsesTab')
const FilesProvidersTab = lazyRetry(loadFilesProvidersTab, 'files-providers-tab')
const FilesResponsesTab = lazyRetry(loadFilesResponsesTab as () => Promise<{ default: ComponentType<FilesResponsesTabProps> }>, 'files-responses-tab')

const FILES_LIBRARY_LOAD_TIMEOUT_MS = 10000
const AI_PROVIDERS_LOAD_TIMEOUT_MS = 8000
const AI_RESPONSES_LOAD_TIMEOUT_MS = 8000
const AI_RESPONSES_LIMIT = 80
const AI_PROVIDER_MUTATION_TIMEOUT_MS = 12000
const AI_PROVIDER_TEST_TIMEOUT_MS = 30000
const FILES_ASSET_DELETE_TIMEOUT_MS = 12000

type TranslateFunction = (key: string) => string | undefined
type TranslateWithFallback = (key: string, fallback?: string, fallbackKm?: string) => string
type NotifyFunction = (message: string, type?: string) => void
type FilesTab = 'assets' | 'providers' | 'responses'
type MediaTypeFilter = 'all' | 'image' | 'video' | 'document' | string

interface AppUser {
  id?: string | number
  name?: string
}

interface AppContextValue {
  notify: NotifyFunction
  user?: AppUser | null
  t: TranslateFunction
  hasPermission: (key: string) => boolean
  hasFeature: (key: string) => boolean
  getPermissionTier: (key: string) => 'full' | 'review' | 'none'
  navigateTo?: (page: string, anchor?: string) => void
  /** Per-action gate -- see AppContext's own can() comment. */
  can: (permissionKey: string, actionKey: string) => boolean
}

interface SyncContextValue {
  syncChannel?: {
    channel?: string
    ts?: unknown
  } | null
}

interface FileAsset {
  id: string | number
  logical_id?: string | null
  logical_name?: string | null
  physical_original_name?: string | null
  referenceProduct?: { id: string | number; name?: string | null } | null
  original_name?: string | null
  public_path?: string | null
  browser_public_path?: string | null
  media_type?: string | null
  mime_type?: string | null
  byte_size?: number | string | null
  created_at?: string | number | Date | null
  updated_at?: string | null
  usageCount?: number
  canDelete?: boolean
  // Breakdown behind usageCount, so the UI can say exactly what's using a
  // locked file ("Used by 2 products") instead of a generic "in use".
  usage?: {
    products?: number; gallery?: number; avatars?: number; promotions?: number; settings?: number
    // Only a delete refusal carries these (lib/uploadReferences.ts): text
    // that embeds the file, share screenshots, unfinished imports, open
    // review-queue writes.
    descriptions?: number; submissions?: number; imports?: number; pending?: number
  }
}

interface FilesResponse {
  items?: FileAsset[]
  total?: number | string
  physicalStorage?: {
    totalBytes: number
    fileCount: number
    countsByType: { image: number; video: number; document: number; file: number }
  } | null
}

interface ProviderMeta {
  label?: string
  supportedTypes?: string[]
  defaultModel?: string
  defaultPriority?: number
  safeRequestsPerMinute?: number
  safeMaxInputChars?: number
  safeMaxCompletionTokens?: number
  safeTimeoutMs?: number
  safeCooldownSeconds?: number
}

type ProviderMetaMap = Record<string, ProviderMeta>

interface AiProvider {
  id: string | number
  name: string
  provider: string
  provider_type?: string
  account_email?: string
  project_name?: string
  default_model?: string
  supported_models?: string[]
  endpoint_override?: string
  notes?: string
  enabled?: boolean
  priority?: number | string
  requests_per_minute?: number | string
  max_input_chars?: number | string
  max_completion_tokens?: number | string
  timeout_ms?: number | string
  cooldown_seconds?: number | string
  updated_at?: string
}

interface ProviderFormState {
  id: string | number | null
  name: string
  provider: string
  provider_type: string
  account_email: string
  project_name: string
  api_key: string
  default_model: string
  supported_models_text: string
  endpoint_override: string
  notes: string
  enabled: boolean
  priority: number | string
  requests_per_minute: number | string
  max_input_chars: number | string
  max_completion_tokens: number | string
  timeout_ms: number | string
  cooldown_seconds: number | string
  updated_at?: string
}

interface ProviderPayload {
  [key: string]: unknown
  name: string
  provider: string
  provider_type: string
  account_email: string
  project_name: string
  api_key: string
  default_model: string
  supported_models: string[]
  endpoint_override: string
  notes: string
  enabled: boolean
  priority: number
  requests_per_minute: number
  max_input_chars: number
  max_completion_tokens: number
  timeout_ms: number
  cooldown_seconds: number
  userId?: string | number
  userName?: string
  expectedUpdatedAt?: string
}

interface ProviderMutationResult {
  success?: boolean
  error?: string
  id?: unknown
  data?: { id?: unknown } | null
  item?: AiProvider | null
}

interface ProviderTestResult {
  passed?: boolean
  message?: string
}

interface ProvidersResponse {
  items?: AiProvider[]
  providerMeta?: ProviderMetaMap
}

interface AiResponseEntry {
  id: string | number
  created_at?: string | number | Date | null
}

interface AiResponsesResponse {
  items?: AiResponseEntry[]
}

type FilesResponsesTabProps = {
  tr: TranslateWithFallback
  loadResponses: () => void
  loadingResponses: boolean
  limit: number
  responses: AiResponseEntry[]
  expandedResponseId: AiResponseEntry['id'] | null
  setExpandedResponseId: (updater: (current: AiResponseEntry['id'] | null) => AiResponseEntry['id'] | null) => void
  formatDateTime: (value: AiResponseEntry['created_at']) => string
}

interface FilesApi {
  getFiles: (
    options: { search: string; mediaType: MediaTypeFilter; page: number; pageSize: number; includeMeta: boolean; includeStorageMeta?: boolean },
    requestOptions?: { searchGroup?: string },
  ) => Promise<FilesResponse>
  uploadFileAsset: (payload: { file: File; userId?: string | number; userName?: string; compressOptions?: typeof LIBRARY_IMAGE_COMPRESS_OPTIONS; signal?: AbortSignal }) => Promise<unknown>
  deleteFileAsset: (id: string | number, options: { expectedUpdatedAt?: string; force?: boolean; confirmText?: string }) => Promise<unknown>
  renameFileAsset: (id: string | number, originalName: string) => Promise<unknown>
  getFileUsage: (id: string | number) => Promise<FileUsageDetail>
  rewireFileAsset: (id: string | number, toFileId: string | number) => Promise<{ success?: boolean; rewired?: { products?: number; gallery?: number; avatars?: number }; settingsSkipped?: number } | null>
  getAiProviders: () => Promise<ProvidersResponse>
  getAiResponses: (limit: number) => Promise<AiResponsesResponse>
  createAiProvider: (payload: ProviderPayload) => Promise<ProviderMutationResult>
  updateAiProvider: (id: string | number, payload: ProviderPayload) => Promise<ProviderMutationResult>
  deleteAiProvider: (id: string | number, options: { userId?: string | number; userName?: string; expectedUpdatedAt?: string }) => Promise<ProviderMutationResult>
  testAiProvider: (id: string | number, options: { userId?: string | number; userName?: string }) => Promise<ProviderTestResult>
}

type ActionHistoryProp = ComponentProps<typeof ActionHistoryBar>['history']

const useApp = useAppHook as () => AppContextValue
const useSync = useSyncHook as () => SyncContextValue

const focusedFilesApi: FilesApi = {
  // Preserve the request ownership boundary from fileTransport. Dropping this
  // second argument silently made every library search share the default group.
  getFiles: (options, requestOptions) => getFilesRequest(options, requestOptions) as Promise<FilesResponse>,
  uploadFileAsset: (payload) => uploadFileAssetRequest(payload),
  deleteFileAsset: (id, options) => deleteFileAssetRequest(id, options),
  renameFileAsset: (id, originalName) => renameFileAssetRequest(id, originalName),
  getFileUsage: (id) => getFileUsageRequest(id),
  rewireFileAsset: (id, toFileId) => rewireFileAssetRequest(id, toFileId),
  getAiProviders: () => getAiProvidersRequest() as Promise<ProvidersResponse>,
  getAiResponses: (limit) => getAiResponsesRequest(limit) as Promise<AiResponsesResponse>,
  createAiProvider: (payload) => createAiProviderRequest(payload) as Promise<ProviderMutationResult>,
  updateAiProvider: (id, payload) => updateAiProviderRequest(id, payload) as Promise<ProviderMutationResult>,
  deleteAiProvider: (id, options) => deleteAiProviderRequest(id, options) as Promise<ProviderMutationResult>,
  testAiProvider: (id, options) => testAiProviderRequest(id, options) as Promise<ProviderTestResult>,
}

function getFilesApi(): FilesApi {
  return focusedFilesApi
}

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

function hasMojibake(value: string): boolean {
  return /áž|áŸ|Â|â/.test(value)
}

function sanitizeFallback(value: string): string {
  return hasMojibake(value) ? '' : value
}

// Pressing a tile opens DETAILS: the full picture or the player, the file's facts, what is using it (each use a link where
// one exists) and, for Full Access, a rewire that repoints every product/avatar reference to another library image.
function AssetPreviewModal({ asset, renaming, onClose, canManage, notify, filesApi, onRewired, tr, nameField, onCopy, navigate }: {
  asset: FileAsset
  renaming: boolean
  onClose: () => void
  canManage: boolean
  notify: NotifyFunction
  filesApi: FilesApi
  onRewired: () => void
  tr: TranslateWithFallback
  nameField: ReactNode
  onCopy: (url: string) => void
  navigate?: (page: string, anchor?: string) => void
}) {
  const assetUrl = fileUrl(asset)
  // A link leaves this page, so the window goes with it.
  const goTo = navigate ? (page: string, anchor?: string) => { onClose(); navigate(page, anchor) } : undefined
  const productLink = (name: string) => (
    <EntityLink page="products" anchor="hub:products:products" search={name} navigate={goTo}>{name}</EntityLink>
  )
  const [usage, setUsage] = useState<FileUsageDetail | null>(null)
  const [usageError, setUsageError] = useState('')
  const [usageRefused, setUsageRefused] = useState(false)
  const [rewireOpen, setRewireOpen] = useState(false)
  const [rewireSearch, setRewireSearch] = useState('')
  const [rewireCandidates, setRewireCandidates] = useState<FileAsset[]>([])
  const [rewireHasMore, setRewireHasMore] = useState(false)
  const [rewireTargetId, setRewireTargetId] = useState<string | number | null>(null)
  const [rewiring, setRewiring] = useState(false)

  useEffect(() => {
    let cancelled = false
    setUsage(null)
    setUsageError('')
    setUsageRefused(false)
    filesApi.getFileUsage(asset.id).then((detail) => {
      if (!cancelled) setUsage(detail)
    }).catch((error) => {
      if (cancelled) return
      // Not for this person: the details then have no "Used by" at all.
      const refusal = error as { status?: number; code?: string }
      if (refusal?.status === 403 && refusal.code !== 'edge_interference') setUsageRefused(true)
      else setUsageError(getErrorMessage(error, tr('files_usage_failed', 'Could not load where it is used', 'មិនអាចផ្ទុកកន្លែងប្រើបានទេ')))
    })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asset.id])

  useEffect(() => {
    if (!rewireOpen) return
    let cancelled = false
    const timer = window.setTimeout(async () => {
      try {
        const response = await filesApi.getFiles({ search: rewireSearch.trim(), mediaType: 'image', page: 1, pageSize: 12, includeMeta: true })
        if (cancelled) return
        const items = (Array.isArray(response) ? response : (response as { items?: FileAsset[] })?.items) || []
        // physical rows only, minus this asset itself -- a rewire targets a
        // FILE, and offering the same file is a no-op the server refuses
        const seen = new Set<string>()
        const others = (items as FileAsset[]).filter((row) => {
          if (String(row.id) === String(asset.id)) return false
          if (seen.has(String(row.id))) return false
          seen.add(String(row.id))
          return true
        })
        setRewireCandidates(others)
        setRewireHasMore((Number((response as { total?: unknown })?.total) || 0) > items.length)
      } catch { if (!cancelled) { setRewireCandidates([]); setRewireHasMore(false) } }
    }, 250)
    return () => { cancelled = true; window.clearTimeout(timer) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rewireOpen, rewireSearch])

  // Promotion references protect a file but are intentionally not rewired:
  // the promotion editor owns their replacement flow and its permissions.
  const promotionReferences = usage?.promotions || []
  const referenceCount = usage ? usage.covers.length + usage.gallery.length + usage.avatars.length : 0

  const handleRewire = async () => {
    if (rewireTargetId == null || rewiring) return
    setRewiring(true)
    try {
      const result = await filesApi.rewireFileAsset(asset.id, rewireTargetId)
      const rewired = result?.rewired || {}
      const moved = Number(rewired.products || 0) + Number(rewired.gallery || 0) + Number(rewired.avatars || 0)
      const kept = result?.settingsSkipped ? ` ${tr('files_settings_kept', 'Change settings on the Settings page.', 'ប្តូរការកំណត់នៅទំព័រការកំណត់។')}` : ''
      notify(`${tr('files_repointed', 'Changed: {count}.', 'បានប្តូរ៖ {count}។').replace('{count}', String(moved))}${kept}`, 'success')
      setRewireOpen(false)
      setRewireTargetId(null)
      onRewired()
      onClose()
    } catch (error) {
      notify(getErrorMessage(error, tr('files_repoint_failed', 'Could not change the image', 'មិនអាចប្តូររូបភាពបានទេ')), 'error')
    } finally {
      setRewiring(false)
    }
  }

  return (
    <Modal title={sanitizeFallback(logicalAssetDisplayName(asset)) || tr('files_details', 'Details', 'ព័ត៌មានលម្អិត')} onClose={onClose} size="xl" beside={renaming || rewireOpen ? 'held' : true} unsavedChanges="read-only">
      <div className="space-y-3">
        <div className="flex max-h-[calc(55*var(--app-vh))] w-full items-center justify-center overflow-hidden rounded-xl bg-slate-100 dark:bg-slate-800">
          {asset.media_type === 'video' ? (
            <video src={assetUrl} className="max-h-[calc(55*var(--app-vh))] w-full" controls preload="metadata" />
          ) : asset.media_type === 'image' ? (
            <img src={assetUrl} alt={logicalAssetDisplayName(asset)} className="max-h-[calc(55*var(--app-vh))] w-full object-contain" />
          ) : (
            <span className="px-3 py-8 text-sm text-slate-500">{asset.mime_type || 'File'}</span>
          )}
        </div>

        {nameField}
        <div className="flex min-w-0 items-center gap-2">
          <div className="detail-scroll-text flex-1 text-xs text-slate-500" title={assetUrl}>{assetUrl}</div>
          <button type="button" className="btn-secondary inline-flex h-10 w-10 shrink-0 items-center justify-center !p-0" onClick={() => onCopy(assetUrl)} aria-label={tr('files_copy_link', 'Copy link', 'ចម្លងតំណ')} title={tr('files_copy_link', 'Copy link', 'ចម្លងតំណ')}>
            <Copy className="h-4 w-4" />
          </button>
        </div>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
          <dt className="text-slate-500">{tr('type', 'Type', 'ប្រភេទ')}</dt><dd className="detail-scroll-text">{asset.mime_type || asset.media_type || '-'}</dd>
          <dt className="text-slate-500">{tr('size', 'Size', 'ទំហំ')}</dt><dd>{formatFileSize(asset.byte_size)}</dd>
          <dt className="text-slate-500">{tr('files_added', 'Added', 'បានបន្ថែម')}</dt><dd>{formatDateTime(asset.created_at)}</dd>
          {asset.referenceProduct ? (
            <>
              <dt className="text-slate-500">{tr('files_stored_file', 'Stored file', 'ឯកសាររក្សាទុក')}</dt><dd className="detail-scroll-text">{asset.physical_original_name || asset.original_name || '-'}</dd>
            </>
          ) : null}
        </dl>

        {usageRefused ? null : <div className="rounded-xl border border-slate-200 p-3 text-sm dark:border-slate-700">
          <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">{tr('used_by', 'Used by', 'ប្រើដោយ')}</div>
          {usageError ? (
            <div className="ui-error-field"><Sentences text={usageError} /></div>
          ) : !usage ? (
            <div className="text-xs text-slate-400">{tr('loading', 'Loading...', 'កំពុងផ្ទុក...')}</div>
          ) : referenceCount === 0 && promotionReferences.length === 0 && usage.settings.length === 0 ? (
            <div className="text-xs text-slate-400">{tr('files_not_used', 'Not used', 'មិនទាន់ប្រើ')}</div>
          ) : (
            <div className="space-y-2">
              {usage.covers.length > 0 ? (
                <div>
                  <div className="text-xs font-medium text-slate-600 dark:text-slate-300">{tr('files_use_cover', 'Product cover', 'រូបមុខផលិតផល')} ({usage.covers.length})</div>
                  <ul className="mt-0.5 space-y-0.5 text-xs text-slate-500 dark:text-slate-400">
                    {usage.covers.map((row) => (
                      <li key={`cover-${row.id}`} className="detail-scroll-text py-1">{row.name ? productLink(row.name) : `#${row.id}`}{row.barcode ? ` · ${row.barcode}` : ''}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {usage.gallery.length > 0 ? (
                <div>
                  <div className="text-xs font-medium text-slate-600 dark:text-slate-300">{tr('files_use_gallery', 'Product gallery', 'រូបផលិតផល')} ({usage.gallery.length})</div>
                  <ul className="mt-0.5 space-y-0.5 text-xs text-slate-500 dark:text-slate-400">
                    {usage.gallery.map((row, index) => (
                      <li key={`gallery-${row.product_id}-${index}`} className="detail-scroll-text py-1">{row.name ? productLink(row.name) : `#${row.product_id}`}{row.sort_order != null ? ` · ${tr('files_image_n', 'image {count}', 'រូបទី {count}').replace('{count}', String(Number(row.sort_order) + 1))}` : ''}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {usage.avatars.length > 0 ? (
                <div>
                  <div className="text-xs font-medium text-slate-600 dark:text-slate-300">{tr('files_use_avatar', 'User photo', 'រូបអ្នកប្រើ')} ({usage.avatars.length})</div>
                  <ul className="mt-0.5 space-y-0.5 text-xs text-slate-500 dark:text-slate-400">
                    {usage.avatars.map((row) => (
                      <li key={`avatar-${row.id}`} className="detail-scroll-text">{row.name || row.username || `#${row.id}`}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {promotionReferences.length > 0 ? (
                <div>
                  <div className="text-xs font-medium text-slate-600 dark:text-slate-300">{tr('promotions', 'Promotions', 'ប្រូម៉ូសិន')} ({promotionReferences.length})</div>
                  <ul className="mt-0.5 space-y-0.5 text-xs text-slate-500 dark:text-slate-400">
                    {promotionReferences.map((row) => (
                      <li key={`promotion-${row.id}`} className="detail-scroll-text py-1">
                        <EntityLink page="promotions" search={row.title || ''} navigate={goTo}>{row.title || `${tr('promotion', 'promotion', 'ប្រូម៉ូសិន')} #${row.id}`}</EntityLink>
                        {' · '}{Number(row.is_active) === 0 ? tr('inactive', 'Inactive', 'អសកម្ម') : tr('active', 'Active', 'សកម្ម')}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {usage.settings.length > 0 ? (
                <div className="text-xs text-slate-500 dark:text-slate-400">
                  <EntityLink page="settings" anchor="hub:settings:settings" navigate={goTo}>{tr('settings', 'Settings', 'ការកំណត់')}</EntityLink>: {usage.settings.join(', ')}
                </div>
              ) : null}
            </div>
          )}
        </div>}

        {canManage && asset.media_type === 'image' ? (
          <div className="rounded-xl border border-slate-200 p-3 dark:border-slate-700">
            {!rewireOpen ? (
              <button
                type="button"
                className="btn-secondary text-xs"
                disabled={!usage || referenceCount === 0}
                onClick={() => setRewireOpen(true)}
              >
                {tr('files_repoint_open', 'Use another image ({count})', 'ប្រើរូបភាពផ្សេង ({count})').replace('{count}', String(referenceCount))}
              </button>
            ) : (
              <div className="space-y-2">
                <div className="text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">{tr('files_pick_image', 'Pick the new image', 'ជ្រើសរូបភាពថ្មី')}</div>
                <input
                  className="input w-full text-sm"
                  placeholder={tr('files_search_images', 'Search images', 'ស្វែងរករូបភាព')}
                  value={rewireSearch}
                  onChange={(event) => setRewireSearch(event.target.value)}
                />
                <div className="grid max-h-48 grid-cols-4 gap-2 overflow-y-auto sm:grid-cols-6">
                  {rewireCandidates.map((candidate) => {
                    const url = resolvePublicAssetUrl(candidate.public_path) || candidate.browser_public_path || candidate.public_path
                    const selected = String(candidate.id) === String(rewireTargetId)
                    return (
                      <button
                        key={candidate.id}
                        type="button"
                        onClick={() => setRewireTargetId(selected ? null : candidate.id)}
                        className={`aspect-square overflow-hidden rounded-lg border-2 transition ${selected ? 'border-blue-500 ring-2 ring-blue-300' : 'border-transparent hover:border-slate-300'}`}
                        title={sanitizeFallback(String(candidate.original_name || ''))}
                      >
                        <img src={url || ''} alt="" className="h-full w-full object-cover" loading="lazy" />
                      </button>
                    )
                  })}
                  {rewireCandidates.length === 0 ? (
                    <div className="col-span-full py-4 text-center text-xs text-slate-400">{tr('files_no_other_images', 'No other images.', 'គ្មានរូបភាពផ្សេងទេ។')}</div>
                  ) : null}
                </div>
                {rewireHasMore ? (
                  <div className="text-xs text-slate-500 dark:text-slate-400">{tr('files_first_n', 'First {count}', '{count} ដំបូង').replace('{count}', String(rewireCandidates.length))}</div>
                ) : null}
                <div className="flex gap-2">
                  <button type="button" className="btn-secondary flex-1 text-xs" onClick={() => { setRewireOpen(false); setRewireTargetId(null) }}>{tr('cancel', 'Cancel', 'បោះបង់')}</button>
                  <button
                    type="button"
                    className="btn-primary flex-1 text-xs disabled:opacity-50"
                    disabled={rewireTargetId == null || rewiring}
                    onClick={() => void handleRewire()}
                  >
                    {rewiring ? tr('saving', 'Saving...', 'កំពុងរក្សាទុក...') : tr('files_repoint_go', 'Change ({count})', 'ប្តូរ ({count})').replace('{count}', String(referenceCount))}
                  </button>
                </div>
              </div>
            )}
          </div>
        ) : null}
      </div>
    </Modal>
  )
}

function formatDateTime(value: string | number | Date | null | undefined): string {
  if (!value) return '-'
  // A stamp with no offset is UTC (parseServerTimestampMs); shown as dd/mm/yyyy 24-hour Phnom Penh.
  const ms = parseServerTimestampMs(value)
  return Number.isNaN(ms) ? String(value) : fmtDateTime24(ms)
}

function emptyProviderForm(): ProviderFormState {
  return {
    id: null,
    name: '',
    provider: 'groq',
    provider_type: 'chat',
    account_email: '',
    project_name: '',
    api_key: '',
    default_model: '',
    supported_models_text: '',
    endpoint_override: '',
    notes: '',
    enabled: true,
    priority: 50,
    requests_per_minute: 10,
    max_input_chars: 1000,
    max_completion_tokens: 1200,
    timeout_ms: 15000,
    cooldown_seconds: 20,
  }
}

const FILES_PAGE_SIZE = 50

function downloadAssetFile(asset: FileAsset) {
  if (!asset?.id || typeof document === 'undefined') return
  const downloadUrl = `${getSyncServerUrl().replace(/\/$/, '')}${logicalAssetDownloadPath(asset)}`
  const link = document.createElement('a')
  link.href = downloadUrl
  link.download = logicalAssetDisplayName(asset)
  link.rel = 'noreferrer'
  document.body.appendChild(link)
  link.click()
  link.remove()
}

// The Library is where a photo actually lives, so it is the other obvious
// place to reach "attach these to products" from -- the Products page has
// the same entry in its Manage menu. Same component, same review step;
// lazily loaded because most visits to this page never open it.
const LazyWireImagesReviewModal = lazyRetry(async () => {
  const module = await import('../products/WireImagesReviewModal')
  return { default: module.default }
}, 'WireImagesReviewModal')

export default function FilesPage() {
  const { notify, user, t, can, hasPermission, hasFeature, getPermissionTier, navigateTo } = useApp()
  const { askToConfirm, confirmDialog } = useConfirmDialog(t)
  // Library view/manage split (see cloudflare/src/routes/files.ts's own
  // top-of-file comment for the full backend-side rule this mirrors):
  // browsing/searching/previewing an asset is available to every
  // authenticated user who can reach this page at all, no `library` grant
  // needed. Upload ("import"), bulk download ("export"), rename, and
  // delete are all management actions and need real Full Access to
  // `library` -- the backend no longer
  // honors the legacy `settings` fallback (migration 0270 wrote `library` for those roles).
  const canManageLibrary = getPermissionTier('library') === 'full'
  // The AI provider keys and saved AI answers are behind their own grant (routes/ai.ts gates every route on it).
  const canUseAiProviders = hasPermission('ai_providers') && hasFeature('ai')
  // Wiring library photos onto products is a PRODUCTS write, not a library
  // one -- it changes product rows and touches nothing in the library. So
  // it is gated on the same action the per-product image uploader uses,
  // exactly as the backend gates it (getActionTier(user, 'products',
  // 'image')), rather than on whatever `library` tier the person holds.
  const canWireImages = can('products', 'image')
  const { syncChannel } = useSync()
  const isActive = useIsPageActive('files')
  const filesApi = useMemo(() => getFilesApi(), [])
  const [activeTabState, setActiveTab] = useState<FilesTab>('assets')
  const activeTab: FilesTab = canUseAiProviders ? activeTabState : 'assets'
  const [wireImagesOpen, setWireImagesOpen] = useState(false)
  const [wireImagesBusy, setWireImagesBusy] = useState(false)

  const [files, setFiles] = useState<FileAsset[]>([])
  const [search, setSearch] = useState('')
  // Several types at once; none ticked is All.
  const [typePicks, setTypePicks] = useState<string[]>([])
  const mediaType: MediaTypeFilter = picksParam(typePicks) ?? 'all'
  // Keep typing immediate while waiting for a real trailing pause before
  // issuing the expensive logical-library search. The transport's scoped
  // group then aborts an already-started assets-page request only.
  const deferredSearch = useDebouncedValue(search, 180)
  const [page, setPage] = useState(1)
  const pageSize = FILES_PAGE_SIZE
  const [totalFiles, setTotalFiles] = useState(0)
  const [physicalStorage, setPhysicalStorage] = useState<NonNullable<FilesResponse['physicalStorage']> | null>(null)
  const [loadingFiles, setLoadingFiles] = useState(true)
  const [filesError, setFilesError] = useState('')
  // A write changes physical usage even when the next accepted list request
  // is a search. Keep this latch until an accepted metadata response arrives;
  // a stale/search response must never acknowledge the refresh for us.
  const storageMetaRefreshNeededRef = useRef(true)
  // The sync event has its own identity. Keeping the latest loader in a ref
  // lets a new search replace a pending refresh without replaying that same
  // sync event merely because the loader closure changed.
  const loadFilesLatestRef = useRef<((options?: { refreshMeta?: boolean }) => Promise<void>) | null>(null)
  const consumedFileSyncEventRef = useRef('')
  const [uploading, setUploading] = useState(false)
  const [deletingAssetId, setDeletingAssetId] = useState<string | number | null>(null)
  // Rename (inline, see renderAssetCard below): `renamingAssetId` is which
  // asset's name field is in edit mode, `renameDraft` its in-progress text,
  // `renameSavingId` which one currently has a save request in flight (so
  // the input can disable/show a spinner without a global page-level lock,
  // same shape as `deletingAssetId` above but per-field rather than
  // per-row -- rename doesn't need the destructive-action confirm dialog
  // delete does, so no shared in-flight ref is needed here).
  const [renamingAssetId, setRenamingAssetId] = useState<string | number | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  // The details window reads its row from the list, so a new name shows at once.
  const [previewKey, setPreviewKey] = useState('')
  const [renameSavingId, setRenameSavingId] = useState<string | number | null>(null)
  const [selectedAssetIds, setSelectedAssetIds] = useState<Set<string>>(() => new Set())
  // User-reported gap: single-file delete used a plain window.confirm() and
  // a generic "in use" notify with no reason and no way to proceed even
  // when the person genuinely wants to delete an in-use file. Replaced
  // with a real modal: always requires typing the literal phrase "CONFIRM
  // DELETE" (deleteConfirmText), and for a locked (in-use) file also shows
  // the usage breakdown and requires the explicit "unlock" checkbox before
  // the Delete button in the modal enables at all -- the actual override
  // still goes through the server's own force+confirmText check (routes/
  // files.ts), this is just the UI gate in front of it.
  const [deleteConfirmAsset, setDeleteConfirmAsset] = useState<FileAsset | null>(null)
  const [deleteConfirmText, setDeleteConfirmText] = useState('')
  const [deleteUnlockChecked, setDeleteUnlockChecked] = useState(false)
  // Same "type CONFIRM DELETE" gate as the single-file modal above, applied
  // to the bulk action -- previously this used a plain window.confirm().
  // Bulk delete never force-deletes a locked file (no per-item unlock
  // makes sense for a mixed batch); it only ever removes the
  // already-unlocked subset and states the skipped count up front, same
  // as before, just through a real modal with the typed-confirmation gate
  // instead of window.confirm.
  const [bulkDeleteConfirmOpen, setBulkDeleteConfirmOpen] = useState(false)
  const [bulkDeleteConfirmText, setBulkDeleteConfirmText] = useState('')

  const [providers, setProviders] = useState<AiProvider[]>([])
  const [providerMeta, setProviderMeta] = useState<ProviderMetaMap>({})
  const [providerForm, setProviderForm] = useState(() => emptyProviderForm())
  const [providerTried, setProviderTried] = useState(false)
  const [loadingProviders, setLoadingProviders] = useState(false)
  const [savingProvider, setSavingProvider] = useState(false)
  const [testingProviderId, setTestingProviderId] = useState<string | number | null>(null)
  const [deletingProviderId, setDeletingProviderId] = useState<string | number | null>(null)

  const [responses, setResponses] = useState<AiResponseEntry[]>([])
  const [loadingResponses, setLoadingResponses] = useState(false)
  const [expandedResponseId, setExpandedResponseId] = useState<AiResponseEntry['id'] | null>(null)
  const fileLoadRequestRef = useRef(0)
  const providerLoadRequestRef = useRef(0)
  const responseLoadRequestRef = useRef(0)
  const filesLoadedOnceRef = useRef(false)
  const uploadInFlightRef = useRef(false)
  const uploadAbortRef = useRef<AbortController | null>(null)
  const deleteInFlightRef = useRef(false)
  const saveProviderInFlightRef = useRef(false)
  const testProviderInFlightRef = useRef(false)
  const deleteProviderInFlightRef = useRef(false)
  const [historyReady, setHistoryReady] = useState(false)
  const actionHistory = useActionHistory({ limit: 3, notify, enabled: historyReady, user })

  const isKhmer = /[\u1780-\u17FF]/.test(t('cancel') || '')
  const tr: TranslateWithFallback = (key, fallback = key, fallbackKm = fallback) => {
    const value = typeof t === 'function' ? t(key) : null
    if (value && value !== key) return value
    if (!isKhmer) return fallback
    return sanitizeFallback(fallbackKm) || fallback
  }
  const providerText = {
    entryName: tr('entry_name', 'Entry name', 'ឈ្មោះធាតុ'),
    type: tr('type', 'Type', 'ប្រភេទ'),
    accountEmail: tr('account_email', 'Account email', 'អ៊ីមែលគណនី'),
    projectWorkspace: tr('project_workspace', 'Project / workspace', 'គម្រោង / កន្លែងការងារ'),
    apiKey: tr('api_key', 'API key', 'កូនសោ API'),
    apiKeyHint: tr('api_key_hint', 'Keys are encrypted before they are stored and only shown later in masked form.', 'កូនសោត្រូវបានអ៊ិនគ្រីបមុនពេលរក្សាទុក ហើយពេលក្រោយនឹងបង្ហាញតែជាទម្រង់លាក់ប៉ុណ្ណោះ។'),
    defaultModel: tr('default_model', 'Default model', 'ម៉ូឌែលលំនាំដើម'),
    endpointOverride: tr('files_endpoint', 'Other API address', 'អាសយដ្ឋាន API ផ្សេង'),
    priority: tr('priority', 'Priority', 'អាទិភាព'),
    priorityHint: tr('priority_hint', 'Lower numbers are tried first.', 'លេខតូចជាង នឹងត្រូវសាកមុន។'),
    rpm: tr('requests_per_minute', 'Requests / minute', 'សំណើ / នាទី'),
    maxInput: tr('max_input_chars', 'Max input chars', 'អក្សរបញ្ចូលអតិបរមា'),
    maxOutput: tr('max_completion_tokens', 'Max completion tokens', 'តូខិនចម្លើយអតិបរមា'),
    timeout: tr('timeout_ms', 'Timeout (ms)', 'អស់ពេល (មិល្លីវិនាទី)'),
    cooldown: tr('cooldown_seconds', 'Cooldown (seconds)', 'ពេលរង់ចាំ (វិនាទី)'),
    supportedModels: tr('supported_models', 'Supported models', 'ម៉ូឌែលដែលគាំទ្រ'),
    notes: tr('notes', 'Notes', 'កំណត់ចំណាំ'),
    enabled: tr('enabled', 'Enabled', 'បើក'),
    saveProvider: tr('files_save_key', 'Save key', 'រក្សាទុកកូនសោ'),
    addProvider: tr('files_add_key', 'Add key', 'បន្ថែមកូនសោ'),
    saving: tr('saving', 'Saving...', 'កំពុងរក្សាទុក...'),
  }

  const providerOptions = useMemo(() => Object.entries(providerMeta || {}), [providerMeta])
  const selectedProviderMeta = providerMeta?.[providerForm.provider] || null
  const totalPages = useMemo(
    () => Math.max(1, Math.ceil(Math.max(0, totalFiles) / Math.max(1, pageSize))),
    [pageSize, totalFiles],
  )
  const selectableFileIds = useMemo(
    () => files.map(logicalAssetKey),
    [files],
  )
  const allFilesSelected = selectableFileIds.length > 0 && selectableFileIds.every((id) => selectedAssetIds.has(id))
  const selectedAssets = useMemo(
    () => files.filter((asset) => selectedAssetIds.has(logicalAssetKey(asset))),
    [files, selectedAssetIds],
  )
  const bulkDeletableAssets = useMemo(
    () => selectedAssets.filter((asset) => asset?.canDelete),
    [selectedAssets],
  )
  // The file whose details are open, or whose name is being typed, stays when a new list no longer holds it.
  const openRowRef = useRef<FileAsset | null>(null)
  const isOpenRow = (asset: FileAsset) => (previewKey ? logicalAssetKey(asset) === previewKey : asset.id === renamingAssetId)
  const listedOpenRow = previewKey || renamingAssetId != null ? files.find(isOpenRow) : undefined
  if (listedOpenRow) openRowRef.current = listedOpenRow
  const openRow = listedOpenRow || (openRowRef.current && isOpenRow(openRowRef.current) ? openRowRef.current : null)
  const previewAsset = previewKey ? openRow : null
  const shownFiles = !previewKey && openRow && !listedOpenRow ? [openRow, ...files] : files

  const buildProviderPayload = useCallback((provider: Partial<AiProvider> = {}, overrides: Partial<ProviderFormState> & { supported_models?: string[] } = {}): ProviderPayload => ({
    name: String(overrides.name ?? provider.name ?? '').trim(),
    provider: overrides.provider ?? provider.provider ?? 'groq',
    provider_type: overrides.provider_type ?? provider.provider_type ?? 'chat',
    account_email: String(overrides.account_email ?? provider.account_email ?? '').trim(),
    project_name: String(overrides.project_name ?? provider.project_name ?? '').trim(),
    api_key: String(overrides.api_key ?? '').trim(),
    default_model: String(overrides.default_model ?? provider.default_model ?? '').trim(),
    supported_models: Array.isArray(overrides.supported_models)
      ? overrides.supported_models
      : Array.isArray(provider.supported_models)
        ? provider.supported_models
        : String(overrides.supported_models_text ?? '')
          .split('\n')
          .map((entry) => entry.trim())
          .filter(Boolean),
    endpoint_override: String(overrides.endpoint_override ?? provider.endpoint_override ?? '').trim(),
    notes: String(overrides.notes ?? provider.notes ?? '').trim(),
    enabled: overrides.enabled ?? provider.enabled ?? true,
    priority: Math.max(1, Number(overrides.priority ?? provider.priority ?? 50) || 50),
    requests_per_minute: Math.max(1, Number(overrides.requests_per_minute ?? provider.requests_per_minute ?? 10) || 10),
    max_input_chars: Math.max(200, Number(overrides.max_input_chars ?? provider.max_input_chars ?? 1000) || 1000),
    max_completion_tokens: Math.max(128, Number(overrides.max_completion_tokens ?? provider.max_completion_tokens ?? 1200) || 1200),
    timeout_ms: Math.max(3000, Number(overrides.timeout_ms ?? provider.timeout_ms ?? 15000) || 15000),
    cooldown_seconds: Math.max(5, Number(overrides.cooldown_seconds ?? provider.cooldown_seconds ?? 20) || 20),
    userId: user?.id,
    userName: user?.name,
    expectedUpdatedAt: overrides.updated_at ?? provider.updated_at ?? undefined,
  }), [user?.id, user?.name])
  const runProviderMutation = useCallback((loader: () => Promise<ProviderMutationResult>, label: string) => (
    withLoaderTimeout(loader, label, AI_PROVIDER_MUTATION_TIMEOUT_MS)
  ), [])
  const runProviderTest = useCallback((loader: () => Promise<ProviderTestResult>, label: string) => (
    withLoaderTimeout(loader, label, AI_PROVIDER_TEST_TIMEOUT_MS)
  ), [])

  // Wiring library photos to products. The transport module is imported
  // on demand rather than at the top: this page's usual job is uploading
  // and browsing files, and most visits never open this at all.
  const loadWireImagesPreview = useCallback(async () => {
    const module = await import('../../api/productWriteTransport.ts')
    const result = await module.previewWireProductImages() as Record<string, any> | undefined
    if (result?.success === false) throw new Error(result.error || 'Failed to match library images')
    return {
      changes: Array.isArray(result?.changes) ? result.changes : [],
      counts: {
        libraryImages: Number(result?.counts?.libraryImages || 0),
        matched: Number(result?.counts?.matched || 0),
        unmatched: Number(result?.counts?.unmatched || 0),
        ambiguous: Number(result?.counts?.ambiguous || 0),
        wouldChange: Number(result?.counts?.wouldChange || 0),
        wouldReplace: Number(result?.counts?.wouldReplace || 0),
      },
      unmatched: Array.isArray(result?.unmatched) ? result.unmatched : [],
      ambiguous: Array.isArray(result?.ambiguous) ? result.ambiguous : [],
    }
  }, [])

  const handleWireImages = useCallback(async (changes: unknown[]) => {
    if (!changes.length) return undefined
    setWireImagesBusy(true)
    try {
      const module = await import('../../api/productWriteTransport.ts')
      const result = await module.wireProductImages(changes) as { success?: boolean; error?: string; updated?: number; imagesAttached?: number } | undefined
      if (result?.success === false) throw new Error(result.error || 'Failed to attach images')
      return result
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Failed to attach images', 'error')
      return undefined
    } finally {
      setWireImagesBusy(false)
    }
  }, [notify])

  const handleUnwireImages = useCallback(async (productIds: number[]) => {
    if (!productIds.length) return undefined
    setWireImagesBusy(true)
    try {
      const module = await import('../../api/productWriteTransport.ts')
      const result = await module.unwireProductImages(productIds) as { success?: boolean; error?: string; cleared?: number } | undefined
      if (result?.success === false) throw new Error(result.error || 'Failed to detach images')
      return result
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Failed to detach images', 'error')
      return undefined
    } finally {
      setWireImagesBusy(false)
    }
  }, [notify])

  const loadFiles = useCallback(async ({ refreshMeta = false }: { refreshMeta?: boolean } = {}) => {
    if (refreshMeta) storageMetaRefreshNeededRef.current = true
    const requestId = beginTrackedRequest(fileLoadRequestRef)
    setLoadingFiles(true)
    const includeMeta = storageMetaRefreshNeededRef.current || !filesLoadedOnceRef.current
    try {
      const result = await withLoaderTimeout(() => filesApi.getFiles({
        search: deferredSearch,
        mediaType,
        page,
        pageSize,
        includeMeta: true,
        includeStorageMeta: includeMeta,
      }, {
        searchGroup: 'files:library-assets',
      }), 'Files library', FILES_LIBRARY_LOAD_TIMEOUT_MS)
      if (!isTrackedRequestCurrent(fileLoadRequestRef, requestId)) return
      // A malformed/transient response must not erase a library that is
      // already on screen. The transport normally rejects failures; this
      // guard also protects the UI against a proxy or stale runtime that
      // resolves without the expected payload shape.
      if (!result || !Array.isArray(result.items)) {
        throw new Error(tr('files_load_failed', 'Failed to load files', 'មិនអាចផ្ទុកឯកសារបានទេ'))
      }
      const nextFiles = result.items
      setFiles(nextFiles)
      setTotalFiles(Number(result?.total || nextFiles.length || 0))
      if (includeMeta && Object.prototype.hasOwnProperty.call(result, 'physicalStorage')) {
        setPhysicalStorage(result.physicalStorage || null)
        storageMetaRefreshNeededRef.current = false
      }
      filesLoadedOnceRef.current = true
      setFilesError('')
      setSelectedAssetIds((current) => {
        const validIds = new Set(nextFiles.map(logicalAssetKey))
        return new Set([...current].filter((id) => validIds.has(id)))
      })
    } catch (error) {
      if (!isTrackedRequestCurrent(fileLoadRequestRef, requestId)) return
      const pausedUntil = pausedUntilOf(error)
      const said = pausedUntil ? readBudgetSentence(tr('read_budget_paused', 'Paused until {time}'), pausedUntil)
        : getErrorMessage(error, tr('files_load_failed', 'Failed to load files', 'មិនអាចផ្ទុកឯកសារបានទេ'))
      // Files that were never read are not "no files": the page says so in their place.
      if (filesLoadedOnceRef.current) notify(said, 'error')
      else setFilesError(said)
    } finally {
      if (isTrackedRequestCurrent(fileLoadRequestRef, requestId)) setLoadingFiles(false)
    }
  }, [deferredSearch, filesApi, mediaType, notify, page, pageSize])
  loadFilesLatestRef.current = loadFiles

  useEffect(() => {
    setPage(1)
  }, [deferredSearch, mediaType, pageSize])

  useEffect(() => {
    if (page > totalPages) setPage(totalPages)
  }, [page, totalPages])

  useEffect(() => {
    if (!selectedProviderMeta) return
    setProviderForm((current) => {
      const nextType = selectedProviderMeta.supportedTypes?.includes(current.provider_type)
        ? current.provider_type
        : (selectedProviderMeta.supportedTypes?.[0] || 'chat')
      return {
        ...current,
        provider_type: nextType,
        name: current.name || selectedProviderMeta.label || '',
        default_model: current.default_model || selectedProviderMeta.defaultModel || '',
        priority: current.priority || selectedProviderMeta.defaultPriority || 50,
        requests_per_minute: current.requests_per_minute || selectedProviderMeta.safeRequestsPerMinute || 10,
        max_input_chars: current.max_input_chars || selectedProviderMeta.safeMaxInputChars || 1000,
        max_completion_tokens: current.max_completion_tokens || selectedProviderMeta.safeMaxCompletionTokens || 1200,
        timeout_ms: current.timeout_ms || selectedProviderMeta.safeTimeoutMs || 15000,
        cooldown_seconds: current.cooldown_seconds || selectedProviderMeta.safeCooldownSeconds || 20,
      }
    })
  }, [selectedProviderMeta])

  const loadProviders = useCallback(async (label = 'AI providers') => {
    const requestId = beginTrackedRequest(providerLoadRequestRef)
    setLoadingProviders(true)
    try {
      const result = await withLoaderTimeout(() => filesApi.getAiProviders(), label, AI_PROVIDERS_LOAD_TIMEOUT_MS)
      if (!isTrackedRequestCurrent(providerLoadRequestRef, requestId)) return null
      setProviders(Array.isArray(result?.items) ? result.items : [])
      setProviderMeta(result?.providerMeta || {})
      return result
    } catch (error) {
      if (!isTrackedRequestCurrent(providerLoadRequestRef, requestId)) return null
      notify(getErrorMessage(error, tr('files_keys_load_failed', 'Failed to load AI keys', 'មិនអាចផ្ទុកកូនសោ AI បានទេ')), 'error')
      return null
    } finally {
      if (isTrackedRequestCurrent(providerLoadRequestRef, requestId)) {
        setLoadingProviders(false)
      }
    }
  }, [filesApi, notify])

  const loadResponses = useCallback(async (label = 'AI responses') => {
    const requestId = beginTrackedRequest(responseLoadRequestRef)
    setLoadingResponses(true)
    try {
      const result = await withLoaderTimeout(() => filesApi.getAiResponses(AI_RESPONSES_LIMIT), label, AI_RESPONSES_LOAD_TIMEOUT_MS)
      if (!isTrackedRequestCurrent(responseLoadRequestRef, requestId)) return null
      setResponses(Array.isArray(result?.items) ? result.items : [])
      return result
    } catch (error) {
      if (!isTrackedRequestCurrent(responseLoadRequestRef, requestId)) return null
      notify(getErrorMessage(error, tr('files_answers_load_failed', 'Failed to load AI answers', 'មិនអាចផ្ទុកចម្លើយ AI បានទេ')), 'error')
      return null
    } finally {
      if (isTrackedRequestCurrent(responseLoadRequestRef, requestId)) {
        setLoadingResponses(false)
      }
    }
  }, [filesApi, notify])

  useEffect(() => {
    if (!isActive) {
      invalidateTrackedRequest(fileLoadRequestRef)
      invalidateTrackedRequest(providerLoadRequestRef)
      invalidateTrackedRequest(responseLoadRequestRef)
      setHistoryReady(false)
      setLoadingFiles(false)
      setLoadingProviders(false)
      setLoadingResponses(false)
      return undefined
    }
    return undefined
  }, [isActive])

  useEffect(() => {
    if (!isActive) return undefined
    void loadFiles()
    return undefined
  }, [isActive, loadFiles])

  useEffect(() => {
    if (!isActive) {
      setHistoryReady(false)
      return undefined
    }
    if (!filesLoadedOnceRef.current || loadingFiles) return undefined
    setHistoryReady(true)
    return undefined
  }, [isActive, loadingFiles])

  // A plan without the assistant hides the AI tabs, but providers stored earlier hold API keys and stay removable.
  const canRemoveStoredProviders = hasPermission('ai_providers') && !hasFeature('ai')
  useEffect(() => {
    if (!isActive || !canRemoveStoredProviders) return undefined
    void loadProviders('AI providers')
    return undefined
  }, [canRemoveStoredProviders, isActive, loadProviders])

  useEffect(() => {
    if (!isActive || activeTab !== 'providers') return undefined
    void loadProviders()
    void loadResponses('AI responses prefetch')
    void loadFilesProvidersTab()
    return undefined
  }, [activeTab, isActive, loadProviders, loadResponses])

  useEffect(() => {
    if (!isActive || activeTab !== 'responses') return undefined
    void loadResponses()
    void loadProviders('AI providers prefetch')
    void loadFilesResponsesTab()
    return undefined
  }, [activeTab, isActive, loadProviders, loadResponses])

  useEffect(() => {
    if (!isActive || !syncChannel) return undefined
    const channel = String(syncChannel.channel || '')
    const eventId = `${channel}:${String(syncChannel.ts ?? '')}`
    if (consumedFileSyncEventRef.current === eventId) return undefined
    consumedFileSyncEventRef.current = eventId
    if (channel === 'files' || channel === 'users') {
      void loadFilesLatestRef.current?.({ refreshMeta: true })
      if (activeTab === 'responses') void loadResponses('AI responses refresh')
    }
    if ((channel === 'files' || channel === 'settings') && activeTab === 'providers') {
      void loadProviders('AI providers refresh')
    }
    return undefined
  }, [activeTab, isActive, loadProviders, loadResponses, syncChannel?.channel, syncChannel?.ts])

  useEffect(() => () => {
    invalidateTrackedRequest(fileLoadRequestRef)
    invalidateTrackedRequest(providerLoadRequestRef)
    invalidateTrackedRequest(responseLoadRequestRef)
    uploadAbortRef.current?.abort()
  }, [])

  async function handleUpload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    if (uploadInFlightRef.current) return
    uploadInFlightRef.current = true
    setUploading(true)
    const controller = new AbortController()
    uploadAbortRef.current = controller
    try {
      // Library uploads get a tighter compression budget than the
      // shared default (see LIBRARY_IMAGE_COMPRESS_OPTIONS) -- these
      // are content/reference thumbnails, not full-bleed product
      // photography, so they can afford to compress harder.
      await filesApi.uploadFileAsset({
        file,
        userId: user?.id,
        userName: user?.name,
        compressOptions: LIBRARY_IMAGE_COMPRESS_OPTIONS,
        signal: controller.signal,
      })
      notify(tr('upload_complete', 'Upload complete'), 'success')
      await loadFiles({ refreshMeta: true })
    } catch (error) {
      if (!controller.signal.aborted) notify(getErrorMessage(error, tr('files_upload_failed', 'Upload failed', 'បង្ហោះមិនបានសម្រេច')), 'error')
    } finally {
      if (uploadAbortRef.current === controller) uploadAbortRef.current = null
      uploadInFlightRef.current = false
      setUploading(false)
    }
  }

  function handleDeleteAsset(asset: FileAsset) {
    if (!asset?.id || deletingAssetId || deleteInFlightRef.current) return
    setDeleteConfirmText('')
    setDeleteUnlockChecked(false)
    setDeleteConfirmAsset(asset)
  }

  function closeDeleteConfirm() {
    if (deleteInFlightRef.current) return
    setDeleteConfirmAsset(null)
    setDeleteConfirmText('')
    setDeleteUnlockChecked(false)
  }

  async function performDeleteAsset() {
    const asset = deleteConfirmAsset
    if (!asset?.id || deleteInFlightRef.current) return
    if (deleteConfirmText.trim().toUpperCase() !== 'CONFIRM DELETE') return
    const locked = !asset.canDelete
    if (locked && !deleteUnlockChecked) return
    deleteInFlightRef.current = true
    setDeletingAssetId(asset.id)
    try {
      await withLoaderTimeout(
        () => filesApi.deleteFileAsset(asset.id, {
          expectedUpdatedAt: asset.updated_at || undefined,
          force: locked && deleteUnlockChecked,
          confirmText: deleteConfirmText.trim(),
        }),
        'Delete file asset',
        FILES_ASSET_DELETE_TIMEOUT_MS,
      )
      notify(tr('file_deleted', 'File deleted'), 'success')
      setDeleteConfirmAsset(null)
      setDeleteConfirmText('')
      setDeleteUnlockChecked(false)
      openRowRef.current = null
      await loadFiles({ refreshMeta: true })
    } catch (error) {
      const refusal = error as { status?: number; forceable?: boolean; usage?: FileAsset['usage'] | null }
      if (refusal?.status === 409 && refusal.forceable && refusal.usage && !locked) {
        // The server's reference check (every stored form of the path, every
        // table) found a use the list did not show. Keep the dialog open in
        // its locked form so the reason is visible and the deliberate
        // unlock-anyway path is still there.
        setDeleteConfirmAsset({ ...asset, canDelete: false, usage: refusal.usage })
        setDeleteUnlockChecked(false)
        notify(tr('file_in_use', 'This file is still in use.'), 'error')
      } else {
        notify(getErrorMessage(error, tr('files_delete_failed', 'Delete failed', 'លុបមិនបានសម្រេច')), 'error')
      }
    } finally {
      deleteInFlightRef.current = false
      setDeletingAssetId(null)
    }
  }

  // "Used by 2 products, 1 avatar" style summary from the usage breakdown
  // the server now sends -- replaces the old generic "in use" message with
  // the actual reason a file is locked.
  function describeAssetUsage(asset: FileAsset): string {
    const usage = asset.usage || {}
    const parts: string[] = []
    const counted = (text: string, count: number) => text.replace('{count}', String(count))
    if (usage.products) parts.push(counted(tr('files_n_products', 'Products: {count}', 'ផលិតផល៖ {count}'), usage.products))
    if (usage.gallery) parts.push(counted(tr('files_n_gallery', 'Product images: {count}', 'រូបផលិតផល៖ {count}'), usage.gallery))
    if (usage.avatars) parts.push(counted(tr('files_n_avatars', 'User photos: {count}', 'រូបអ្នកប្រើ៖ {count}'), usage.avatars))
    if (usage.promotions) parts.push(counted(tr('files_n_promotions', 'Promotions: {count}', 'ប្រូម៉ូសិន៖ {count}'), usage.promotions))
    if (usage.settings) parts.push(tr('files_in_settings', 'Settings', 'ការកំណត់'))
    if (!parts.length) return tr('file_in_use', 'This file is still in use and cannot be deleted.', 'ឯកសារនេះកំពុងត្រូវបានប្រើ ហើយមិនអាចលុបបានទេ។')
    return `${tr('used_by', 'Used by')} ${parts.join(', ')}`
  }

  function startRenameAsset(asset: FileAsset) {
    if (!asset?.id || renameSavingId) return
    setRenamingAssetId(asset.id)
    setRenameDraft(asset.original_name || '')
  }

  function cancelRenameAsset() {
    if (renameSavingId) return
    setRenamingAssetId(null)
    setRenameDraft('')
  }

  async function commitRenameAsset(asset: FileAsset) {
    if (!asset?.id || renameSavingId) return
    const nextName = renameDraft.trim()
    // No-op or empty submit both just close the field -- nothing worth a
    // round trip, and an empty name would be rejected server-side anyway.
    if (!nextName || nextName === (asset.original_name || '')) {
      setRenamingAssetId(null)
      setRenameDraft('')
      return
    }
    setRenameSavingId(asset.id)
    try {
      await withLoaderTimeout(
        () => filesApi.renameFileAsset(asset.id, nextName),
        'Rename file asset',
        FILES_ASSET_DELETE_TIMEOUT_MS,
      )
      notify(tr('file_renamed', 'File renamed'), 'success')
      setRenamingAssetId(null)
      setRenameDraft('')
      if (openRowRef.current?.id === asset.id) openRowRef.current = { ...openRowRef.current, original_name: nextName, logical_name: nextName }
      await loadFiles({ refreshMeta: true })
    } catch (error) {
      notify(getErrorMessage(error, tr('files_rename_failed', 'Rename failed', 'ប្តូរឈ្មោះមិនបានសម្រេច')), 'error')
    } finally {
      setRenameSavingId(null)
    }
  }

  async function copyLink(url: string) {
    try {
      await navigator.clipboard?.writeText(url)
      notify(tr('copied', 'Copied'), 'success')
    } catch {
      notify(tr('copy_failed', 'Copy failed'), 'error')
    }
  }

  function renameInput(asset: FileAsset) {
    return (
      <input
        type="text"
        className="input min-h-10 min-w-0 flex-1 py-1 text-sm"
        value={renameDraft}
        autoFocus
        disabled={renameSavingId === asset.id}
        onChange={(event) => setRenameDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') { event.preventDefault(); void commitRenameAsset(asset) }
          if (event.key === 'Escape') { event.preventDefault(); cancelRenameAsset() }
        }}
        onBlur={() => void commitRenameAsset(asset)}
        aria-label={tr('rename_file', 'Rename file')}
      />
    )
  }

  function renderTile(asset: FileAsset) {
    const rowKey = logicalAssetKey(asset)
    const selected = selectedAssetIds.has(rowKey)
    const name = logicalAssetDisplayName(asset)
    const assetUrl = fileUrl(asset)
    const renamable = canManageLibrary && !asset.referenceProduct
    const locked = !asset.canDelete
    const menuItems = [
      { label: tr('files_copy_link', 'Copy link', 'ចម្លងតំណ'), icon: <Copy className="h-4 w-4" />, onClick: () => void copyLink(assetUrl) },
      ...(renamable ? [{ label: tr('rename', 'Rename'), icon: <PencilLine className="h-4 w-4" />, disabled: renameSavingId != null, onClick: () => startRenameAsset(asset) }] : []),
      ...(canManageLibrary ? [{
        label: locked ? `${tr('delete', 'Delete')} (${describeAssetUsage(asset)})` : tr('delete', 'Delete'),
        icon: locked ? <Lock className="h-4 w-4" /> : <Trash2 className="h-4 w-4" />,
        color: 'red' as const,
        disabled: deletingAssetId != null,
        onClick: () => handleDeleteAsset(asset),
      }] : []),
    ]
    return (
      <FileTile
        key={rowKey}
        asset={asset}
        name={name}
        size={asset.byte_size}
        selected={selected}
        openLabel={name}
        open={previewKey === rowKey}
        onOpen={() => setPreviewKey(rowKey)}
        tick={(
          <button type="button" data-file-tick="" className={TILE_CORNER_CLASS} onClick={() => toggleAssetSelection(asset)} aria-pressed={selected} aria-label={`${tr('select', 'Select')} ${name}`}>
            <span className={TILE_CONTROL_CLASS}>{selected ? <CheckSquare className="h-4 w-4 text-blue-600" /> : <Square className="h-4 w-4" />}</span>
          </button>
        )}
        menu={(
          <LazyPortalMenu
            align="auto"
            items={menuItems}
            trigger={(
              <button type="button" data-file-menu="" className={TILE_CORNER_CLASS} aria-label={`${tr('more', 'More')} ${name}`}>
                <span className={TILE_CONTROL_CLASS}><MoreHorizontal className="h-4 w-4" /></span>
              </button>
            )}
          />
        )}
        badge={asset.usageCount ? null : tr('files_not_used', 'Not used', 'មិនទាន់ប្រើ')}
        nameField={renamable && !previewKey && renamingAssetId === asset.id ? renameInput(asset) : null}
      />
    )
  }

  function toggleAssetSelection(asset: FileAsset) {
    const rowKey = logicalAssetKey(asset)
    setSelectedAssetIds((current) => {
      const next = new Set<string>(current)
      if (next.has(rowKey)) next.delete(rowKey)
      else next.add(rowKey)
      return next
    })
  }

  function toggleSelectAllAssets() {
    setSelectedAssetIds(() => {
      if (allFilesSelected) return new Set()
      return new Set(selectableFileIds)
    })
  }

  async function handleCopySelectedPaths() {
    if (!selectedAssets.length) return
    try {
      await navigator.clipboard?.writeText(
        selectedAssets
          .map((asset) => resolvePublicAssetUrl(asset.public_path) || asset.browser_public_path || asset.public_path)
          .filter(Boolean)
          .join('\n'),
      )
      notify(tr('copied', 'Copied'), 'success')
    } catch {
      notify(tr('copy_failed', 'Copy failed'), 'error')
    }
  }

  function handleDownloadSelected() {
    if (!selectedAssets.length) return
    selectedAssets.forEach((asset, index) => {
      window.setTimeout(() => downloadAssetFile(asset), index * 140)
    })
    notify(tr('download_started', 'Download started'), 'success')
  }

  function handleDeleteSelectedAssets() {
    if (!bulkDeletableAssets.length || deletingAssetId != null || deleteInFlightRef.current) return
    setBulkDeleteConfirmText('')
    setBulkDeleteConfirmOpen(true)
  }

  function closeBulkDeleteConfirm() {
    if (deleteInFlightRef.current) return
    setBulkDeleteConfirmOpen(false)
    setBulkDeleteConfirmText('')
  }

  async function performDeleteSelectedAssets() {
    if (!bulkDeletableAssets.length || deleteInFlightRef.current) return
    if (bulkDeleteConfirmText.trim().toUpperCase() !== 'CONFIRM DELETE') return
    deleteInFlightRef.current = true
    setDeletingAssetId('bulk')
    try {
      for (const asset of bulkDeletableAssets) {
        await withLoaderTimeout(
          () => filesApi.deleteFileAsset(asset.id, { expectedUpdatedAt: asset.updated_at || undefined }),
          'Delete selected file asset',
          FILES_ASSET_DELETE_TIMEOUT_MS,
        )
      }
      notify(tr('selected_files_deleted', '{count} file(s) deleted', 'បានលុបឯកសារ {count}').replace('{count}', String(bulkDeletableAssets.length)), 'success')
      setSelectedAssetIds(new Set())
      setBulkDeleteConfirmOpen(false)
      setBulkDeleteConfirmText('')
      openRowRef.current = null
      await loadFiles({ refreshMeta: true })
    } catch (error) {
      notify(getErrorMessage(error, tr('files_delete_failed', 'Delete failed', 'លុបមិនបានសម្រេច')), 'error')
    } finally {
      deleteInFlightRef.current = false
      setDeletingAssetId(null)
    }
  }

  function startCreateProvider() {
    setProviderTried(false)
    setProviderForm({
      ...emptyProviderForm(),
      provider: providerOptions[0]?.[0] || 'groq',
      name: providerOptions[0]?.[1]?.label || 'Groq',
      default_model: providerOptions[0]?.[1]?.defaultModel || '',
      provider_type: providerOptions[0]?.[1]?.supportedTypes?.[0] || 'chat',
      priority: providerOptions[0]?.[1]?.defaultPriority || 50,
      requests_per_minute: providerOptions[0]?.[1]?.safeRequestsPerMinute || 10,
      max_input_chars: providerOptions[0]?.[1]?.safeMaxInputChars || 1000,
      max_completion_tokens: providerOptions[0]?.[1]?.safeMaxCompletionTokens || 1200,
      timeout_ms: providerOptions[0]?.[1]?.safeTimeoutMs || 15000,
      cooldown_seconds: providerOptions[0]?.[1]?.safeCooldownSeconds || 20,
    })
  }

  function startEditProvider(provider: AiProvider) {
    setProviderTried(false)
    setProviderForm({
      id: provider.id,
      updated_at: provider.updated_at || '',
      name: provider.name || '',
      provider: provider.provider || 'groq',
      provider_type: provider.provider_type || 'chat',
      account_email: provider.account_email || '',
      project_name: provider.project_name || '',
      api_key: '',
      default_model: provider.default_model || '',
      supported_models_text: Array.isArray(provider.supported_models) ? provider.supported_models.join('\n') : '',
      endpoint_override: provider.endpoint_override || '',
      notes: provider.notes || '',
      enabled: !!provider.enabled,
      priority: provider.priority || 50,
      requests_per_minute: provider.requests_per_minute || 10,
      max_input_chars: provider.max_input_chars || 1000,
      max_completion_tokens: provider.max_completion_tokens || 1200,
      timeout_ms: provider.timeout_ms || 15000,
      cooldown_seconds: provider.cooldown_seconds || 20,
    })
    setActiveTab('providers')
  }

  async function saveProvider() {
    const previousSnapshot = providerForm.id
      ? cloneHistorySnapshot(providers.find((provider) => Number(provider?.id || 0) === Number(providerForm.id)))
      : null
    const payload = {
      ...providerForm,
      supported_models: String(providerForm.supported_models_text || '')
        .split('\n')
        .map((entry) => entry.trim())
        .filter(Boolean),
      priority: Math.max(1, Number(providerForm.priority || 50) || 50),
      requests_per_minute: Math.max(1, Number(providerForm.requests_per_minute || 10) || 10),
      max_input_chars: Math.max(200, Number(providerForm.max_input_chars || 1000) || 1000),
      max_completion_tokens: Math.max(128, Number(providerForm.max_completion_tokens || 1200) || 1200),
      timeout_ms: Math.max(3000, Number(providerForm.timeout_ms || 15000) || 15000),
      cooldown_seconds: Math.max(5, Number(providerForm.cooldown_seconds || 20) || 20),
      userId: user?.id,
      userName: user?.name,
      expectedUpdatedAt: providerForm.updated_at || undefined,
    }
    // An empty needed field is marked on the form itself, and the screen moves to the first one.
    const emptyField = !payload.name.trim() ? 'provider-form-name' : (!providerForm.id && !payload.api_key.trim() ? 'provider-form-api-key' : '')
    if (emptyField) {
      setProviderTried(true)
      const input = document.getElementById(emptyField)
      input?.scrollIntoView({ block: 'center' })
      input?.focus()
      return
    }
    if (!payload.provider) {
      notify(tr('files_choose_service', 'Choose an AI service', 'សូមជ្រើសសេវា AI'), 'error')
      return
    }

    if (!beginSingleAction(saveProviderInFlightRef, { blocked: savingProvider })) return

    setSavingProvider(true)
    try {
      const result = providerForm.id
        ? await runProviderMutation(() => filesApi.updateAiProvider(providerForm.id as string | number, payload), 'Update AI provider')
        : await runProviderMutation(() => filesApi.createAiProvider(payload), 'Create AI provider')
      const savedProvider = cloneHistorySnapshot(result?.item || { ...payload, id: providerForm.id || extractHistoryResultId(result) })
      notify(providerForm.id ? tr('files_key_saved', 'Key saved', 'បានរក្សាទុកកូនសោ') : tr('files_key_added', 'Key added', 'បានបន្ថែមកូនសោ'), 'success')
      startCreateProvider()
      await loadProviders()
      if (previousSnapshot?.id && !String(payload.api_key || '').trim()) {
        actionHistory.pushAction({
          label: `${tr('files_edit_key', 'Edit key', 'កែកូនសោ')} ${previousSnapshot.name || savedProvider.name || ''}`.trim(),
          undo: async () => {
            const undoResult = await runProviderMutation(() => filesApi.updateAiProvider(previousSnapshot.id, buildProviderPayload(previousSnapshot)), 'Undo provider update')
            if (undoResult?.success === false) throw new Error(undoResult.error || tr('files_undo_failed', 'Could not undo', 'មិនអាចត្រឡប់វិញបានទេ'))
            await loadProviders()
          },
          redo: async () => {
            const redoResult = await runProviderMutation(() => filesApi.updateAiProvider(savedProvider.id, buildProviderPayload(savedProvider)), 'Redo provider update')
            if (redoResult?.success === false) throw new Error(redoResult.error || tr('files_redo_failed', 'Could not redo', 'មិនអាចធ្វើឡើងវិញបានទេ'))
            await loadProviders()
          },
        })
      } else if (!previousSnapshot?.id && savedProvider?.id) {
        let createdProviderId = Number(savedProvider.id || 0)
        const createdProviderPayload = buildProviderPayload(savedProvider, { api_key: payload.api_key })
        actionHistory.pushAction({
          label: `${tr('files_add_key', 'Add key', 'បន្ថែមកូនសោ')} ${savedProvider.name || ''}`.trim(),
          undo: async () => {
            const undoResult = await runProviderMutation(() => filesApi.deleteAiProvider(createdProviderId, { userId: user?.id, userName: user?.name, expectedUpdatedAt: savedProvider.updated_at || undefined }), 'Undo provider creation')
            if (undoResult?.success === false) throw new Error(undoResult.error || tr('files_undo_failed', 'Could not undo', 'មិនអាចត្រឡប់វិញបានទេ'))
            await loadProviders()
          },
          redo: async () => {
            const redoResult = await runProviderMutation(() => filesApi.createAiProvider(createdProviderPayload), 'Redo provider creation')
            if (redoResult?.success === false) throw new Error(redoResult.error || tr('files_redo_failed', 'Could not redo', 'មិនអាចធ្វើឡើងវិញបានទេ'))
            createdProviderId = extractHistoryResultId(redoResult)
            await loadProviders()
          },
        })
      }
    } catch (error) {
      notify(getErrorMessage(error, tr('files_key_save_failed', 'Could not save the key', 'មិនអាចរក្សាទុកកូនសោបានទេ')), 'error')
    } finally {
      finishSingleAction(saveProviderInFlightRef)
      setSavingProvider(false)
    }
  }

  async function testProvider(providerId: string | number) {
    if (!providerId) return
    if (!beginSingleAction(testProviderInFlightRef, { blocked: testingProviderId != null })) return
    setTestingProviderId(providerId)
    try {
      const result = await runProviderTest(() => filesApi.testAiProvider(providerId, { userId: user?.id, userName: user?.name }), 'Test AI provider')
      if (result?.passed === false) {
        notify(result?.message || tr('files_test_failed', 'Test failed', 'ការសាកមិនបានសម្រេច'), 'error')
      } else {
        notify(result?.message || tr('files_test_passed', 'Test passed', 'ការសាកបានសម្រេច'), 'success')
      }
      await loadProviders()
    } catch (error) {
      notify(getErrorMessage(error, tr('files_test_failed', 'Test failed', 'ការសាកមិនបានសម្រេច')), 'error')
      await loadProviders()
    } finally {
      finishSingleAction(testProviderInFlightRef)
      setTestingProviderId(null)
    }
  }

  async function removeProvider(provider: AiProvider) {
    if (!provider?.id) return
    if (!beginSingleAction(deleteProviderInFlightRef, { blocked: deletingProviderId != null })) return
    if (!(await askToConfirm({
      title: tr('confirm_delete_ai_provider', 'Delete AI provider?'),
      message: provider.name,
      confirmLabel: tr('delete', 'Delete'),
      danger: true,
    }))) {
      finishSingleAction(deleteProviderInFlightRef)
      return
    }
    setDeletingProviderId(provider.id)
    try {
      await runProviderMutation(() => filesApi.deleteAiProvider(provider.id, { userId: user?.id, userName: user?.name, expectedUpdatedAt: provider.updated_at || undefined }), 'Delete AI provider')
      notify(tr('files_key_deleted', 'Key deleted', 'បានលុបកូនសោ'), 'success')
      if (providerForm.id === provider.id) startCreateProvider()
      await loadProviders()
    } catch (error) {
      notify(getErrorMessage(error, tr('files_delete_failed', 'Delete failed', 'លុបមិនបានសម្រេច')), 'error')
    } finally {
      finishSingleAction(deleteProviderInFlightRef)
      setDeletingProviderId(null)
    }
  }

  const tabButton = (id: FilesTab, label: string, Icon: ComponentType<{ className?: string }>): ReactNode => (
    <RailChip selected={activeTab === id} onClick={() => setActiveTab(id)} icon={<Icon className="h-4 w-4" />}>{label}</RailChip>
  )

  const pager = (
    <PaginationControls compact rangeAsPageSize page={page} pageSize={pageSize} totalItems={totalFiles} label={tr('files', 'Files', 'ឯកសារ')} t={(key) => tr(key, key)} onPageChange={setPage} />
  )

  const uploadHint = tr('library_upload_media_hint', 'Images (JPEG, PNG, WebP, GIF, AVIF) and videos (MP4, MOV, WebM) only. Up to {mb} MB each.').replace('{mb}', String(MAX_UPLOAD_MEGABYTES))
  const storageLine = physicalStorage
    ? [
        [tr('images', 'Images'), physicalStorage.countsByType.image],
        [tr('videos', 'Videos'), physicalStorage.countsByType.video],
        [tr('documents', 'Documents'), physicalStorage.countsByType.document],
        [tr('other', 'Other'), physicalStorage.countsByType.file],
      ].filter(([, count]) => count).map(([label, count]) => `${label} ${count}`).join(' · ')
    : ''
  const guideEntries = [
    { label: tr('files', 'Files', 'ឯកសារ'), description: canManageLibrary ? uploadHint : tr('library_view_only_hint', 'You can browse and preview the library. Uploading, downloading, renaming, and deleting need Full Access to Library.') },
    ...(physicalStorage ? [{ label: tr('files_storage', 'Storage', 'ទំហំផ្ទុក'), description: [formatFileSize(physicalStorage.totalBytes), storageLine].filter(Boolean).join(' · ') }] : []),
  ]
  const attachLabel = tr('files_attach', 'Attach', 'ភ្ជាប់រូប')
  return (
    <div className="page-scroll flex flex-col gap-3 p-3 sm:p-6">
      <PageHeader
        icon={FolderOpen}
        tone="blue"
        title={tr('files', 'Files', 'ឯកសារ')}
        actions={(
          <div className="flex w-full min-w-0 flex-wrap items-center gap-1.5">
            {canUseAiProviders ? (
              // Room for the open tab and "...": on the narrowest phones the buttons go under the tabs instead of over them.
              <ChipRail label={tr('files', 'Files', 'ឯកសារ')} className="min-w-[8rem] flex-1">
                {tabButton('assets', tr('files', 'Files', 'ឯកសារ'), FolderOpen)}
                {tabButton('providers', tr('files_ai_keys', 'AI keys', 'កូនសោ AI'), KeyRound)}
                {tabButton('responses', tr('files_ai_answers', 'AI answers', 'ចម្លើយ AI'), History)}
              </ChipRail>
            ) : null}
            <div className="ml-auto flex shrink-0 items-center gap-1.5">
              <ButtonGuidePopover title={tr('more_info', 'More Info', 'ព័ត៌មានបន្ថែម')} entries={guideEntries} />
              {activeTab === 'assets' ? <ActionHistoryBar history={actionHistory as unknown as ActionHistoryProp} t={t} /> : null}
              {/* Attaching named photos to products starts here, where the photos are. */}
              {activeTab === 'assets' && canManageLibrary && canWireImages ? (
                <button type="button" onClick={() => setWireImagesOpen(true)} className="btn-secondary inline-flex h-10 min-w-10 items-center justify-center gap-1.5 whitespace-nowrap px-2 text-sm sm:px-3" aria-label={attachLabel} title={tr('wire_images_title', 'Wire images to products')}>
                  <ImagePlus className="h-4 w-4" />
                  <span className="hidden sm:inline">{attachLabel}</span>
                </button>
              ) : null}
              {activeTab === 'assets' && canManageLibrary ? (
                <label htmlFor="library-upload-file" className="btn-primary inline-flex h-10 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap px-2 text-sm sm:px-3">
                  <Upload className="h-4 w-4" />
                  {uploading ? tr('files_uploading', 'Uploading', 'កំពុងបង្ហោះ') : tr('files_upload', 'Upload', 'បង្ហោះ')}
                  {/* The Library stores only images and videos; the Worker refuses documents (lib/uploadSecurity.ts). */}
                  <input id="library-upload-file" name="library_upload_file" type="file" accept="image/*,video/mp4,video/quicktime,video/webm" className="hidden" onChange={handleUpload} disabled={uploading || deletingAssetId != null} />
                </label>
              ) : null}
            </div>
          </div>
        )}
      />

      {activeTab === 'assets' ? (
        <>
          {canRemoveStoredProviders && providers.length > 0 ? (
            <div className="mb-2 rounded-2xl border border-slate-200 bg-white p-3 text-sm dark:border-slate-700 dark:bg-slate-900" data-testid="library-ai-removal-only">
              <p className="text-slate-600 dark:text-slate-300"><Sentences text={tr('plan_ai_remove_stored', 'The AI assistant is not in your plan. Saved AI keys are still stored.')} /></p>
              <ul className="mt-2 space-y-1">
                {providers.map((provider) => (
                  <li key={String(provider.id)} className="flex flex-wrap items-center justify-between gap-2">
                    <span className="min-w-0 break-words font-medium text-slate-800 dark:text-slate-100">{provider.name}</span>
                    <button
                      type="button"
                      onClick={() => void removeProvider(provider)}
                      disabled={deletingProviderId != null}
                      className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-slate-200 px-3 text-sm font-semibold text-red-600 transition hover:bg-red-50 disabled:opacity-50 dark:border-slate-700"
                    >
                      <Trash2 className="h-4 w-4" />
                      {tr('delete', 'Delete')}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {/* One tool row, pinned while the tiles scroll. The bulk buttons take the place of the count and the pager, so picking
              a file never moves the tile under the finger. */}
          <div className="sticky top-0 z-30 -mx-1 bg-gray-50 pb-1 pt-1 dark:bg-gray-900 sm:mx-0">
            <div data-beside-wrap="" className="flex min-w-0 flex-wrap items-center gap-1.5 px-0.5 md:flex-nowrap">
              <button type="button" className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800" onClick={toggleSelectAllAssets} disabled={!files.length} aria-pressed={allFilesSelected} aria-label={tr('select_all', 'Select all')} title={tr('select_all', 'Select all')}>
                {allFilesSelected ? <CheckSquare className="h-4 w-4 text-blue-600" /> : <Square className="h-4 w-4 text-slate-500" />}
              </button>
              <SearchInput
                id="library-search"
                name="library_search"
                value={search}
                onChange={setSearch}
                placeholder={tr('search_files', 'Search files')}
                className="min-w-0 flex-1"
              />
              <FilterMenu
                label={tr('filters', 'Filters')}
                activeCount={typePicks.length ? 1 : 0}
                compact
                onClear={() => setTypePicks([])}
                sections={[
                  {
                    id: 'type',
                    label: tr('type', 'Type', 'ប្រភេទ'),
                    multiple: true,
                    options: [
                      { id: 'all', label: tr('all', 'All'), active: !typePicks.length, onClick: () => setTypePicks([]) },
                      ...([['image', tr('images', 'Images')], ['video', tr('videos', 'Videos')], ['document', tr('documents', 'Documents')]] as Array<[string, string]>)
                        .map(([id, label]) => ({ id, label, active: typePicks.includes(id), onClick: () => setTypePicks((current) => togglePick(current, id)) })),
                    ],
                  },
                ]}
              />
              <div data-beside-line="" className="flex min-h-10 w-full min-w-0 items-center justify-center gap-1.5 md:w-auto md:justify-end">
                {selectedAssets.length ? (
                  <div data-files-bulk="" className="flex min-w-0 flex-wrap items-center justify-center gap-1.5 text-xs">
                    <span className="whitespace-nowrap font-semibold">{selectedAssets.length} {tr('selected', 'selected')}</span>
                    {canManageLibrary && bulkDeletableAssets.length !== selectedAssets.length ? (
                      <span className="whitespace-nowrap text-amber-700 dark:text-amber-300">
                        {tr('some_files_in_use', '{count} in use', '{count} កំពុងប្រើ').replace('{count}', String(selectedAssets.length - bulkDeletableAssets.length))}
                      </span>
                    ) : null}
                    <button type="button" className="btn-secondary inline-flex h-10 w-10 items-center justify-center !p-0" onClick={handleCopySelectedPaths} aria-label={tr('copy_links', 'Copy links', 'ចម្លងតំណ')} title={tr('copy_links', 'Copy links', 'ចម្លងតំណ')}>
                      <Copy className="h-4 w-4" />
                    </button>
                    {canManageLibrary ? (
                      <button type="button" className="btn-secondary h-10 min-w-10 px-2 text-xs" onClick={handleDownloadSelected} aria-label={tr('download', 'Download', 'ទាញយក')} title={tr('download', 'Download', 'ទាញយក')}>
                        <Download className="mr-1.5 inline h-3.5 w-3.5" />
                        <span className="hidden xl:inline">{tr('download', 'Download', 'ទាញយក')}</span>
                      </button>
                    ) : null}
                    {canManageLibrary ? (
                      <button
                        type="button"
                        className="btn-danger h-10 px-3 text-xs"
                        onClick={handleDeleteSelectedAssets}
                        disabled={!bulkDeletableAssets.length || deletingAssetId != null}
                      >
                        <Trash2 className="mr-1.5 inline h-3.5 w-3.5" />
                        {deletingAssetId === 'bulk' ? tr('deleting', 'Deleting...') : tr('delete', 'Delete')}
                      </button>
                    ) : null}
                  </div>
                ) : (
                  <>
                    {totalFiles ? (
                      <span data-files-count="" className={`whitespace-nowrap text-xs text-slate-500 xl:inline ${totalPages > 1 ? 'hidden' : 'inline md:hidden'}`}>
                        {tr('files_count', 'Files: {count}', 'ឯកសារ៖ {count}').replace('{count}', totalFiles.toLocaleString())}
                        {physicalStorage ? ` · ${formatFileSize(physicalStorage.totalBytes)}` : ''}
                      </span>
                    ) : null}
                    <TopPager>{pager}</TopPager>
                  </>
                )}
              </div>
            </div>
          </div>

          {loadingFiles && !shownFiles.length ? (
            <div className={FILE_GRID_CLASS} aria-hidden="true">
              {Array.from({ length: 14 }).map((_, index) => (
                <FileTileSkeleton key={`files-skeleton-${index}`} />
              ))}
            </div>
          ) : null}
          {!loadingFiles && filesError ? <p role="alert" className={loadErrorClass(filesError)}>{filesError}</p>
            : !loadingFiles && !shownFiles.length ? <div className="card px-4 py-10 text-center text-sm text-slate-500">{tr('no_files_yet', 'No files yet.')}</div> : null}

          {shownFiles.length ? (
            <div className={FILE_GRID_CLASS}>
              {shownFiles.map(renderTile)}
            </div>
          ) : null}
          {!loadingFiles ? <div className="flex justify-center">{pager}</div> : null}
        </>
      ) : null}

      {activeTab === 'providers' ? (
        <Suspense fallback={<section className="card p-4 text-sm text-slate-500 sm:p-5">{tr('loading', 'Loading...', 'កំពុងផ្ទុក...')}</section>}>
          <FilesProvidersTab
            tr={tr}
            loadingProviders={loadingProviders}
            providers={providers}
            loadProviders={loadProviders}
            testingProviderId={testingProviderId}
            deletingProviderId={deletingProviderId}
            startEditProvider={startEditProvider}
            testProvider={testProvider}
            removeProvider={removeProvider}
            providerForm={providerForm}
            providerMeta={providerMeta}
            providerOptions={providerOptions}
            selectedProviderMeta={selectedProviderMeta}
            setProviderForm={setProviderForm}
            providerText={providerText}
            missing={{ name: providerTried && !providerForm.name.trim(), apiKey: providerTried && !providerForm.id && !providerForm.api_key.trim() }}
            startCreateProvider={startCreateProvider}
            saveProvider={saveProvider}
            savingProvider={savingProvider}
          />
        </Suspense>
      ) : null}

      {activeTab === 'responses' ? (
        <Suspense fallback={<section className="card p-4 text-sm text-slate-500 sm:p-5">{tr('loading', 'Loading...', 'កំពុងផ្ទុក...')}</section>}>
          <FilesResponsesTab
            limit={AI_RESPONSES_LIMIT}
            tr={tr}
            loadResponses={loadResponses}
            loadingResponses={loadingResponses}
            responses={responses}
            expandedResponseId={expandedResponseId}
            setExpandedResponseId={setExpandedResponseId}
            formatDateTime={formatDateTime}
          />
        </Suspense>
      ) : null}

      {wireImagesOpen ? (
        <Suspense fallback={null}>
          <LazyWireImagesReviewModal
            t={t}
            onClose={() => { if (!wireImagesBusy) setWireImagesOpen(false) }}
            onLoadPreview={loadWireImagesPreview}
            onConfirmWire={handleWireImages}
            onUnwire={handleUnwireImages}
            working={wireImagesBusy}
          />
        </Suspense>
      ) : null}

      {previewAsset ? (
        <AssetPreviewModal
          key={previewKey}
          asset={previewAsset}
          renaming={renamingAssetId === previewAsset.id}
          onClose={() => setPreviewKey('')}
          canManage={canManageLibrary}
          notify={notify}
          filesApi={filesApi}
          onRewired={() => { void loadFiles({ refreshMeta: true }) }}
          tr={tr}
          onCopy={(url) => void copyLink(url)}
          navigate={navigateTo}
          nameField={(
            <div className="flex min-w-0 items-center gap-2">
              {canManageLibrary && !previewAsset.referenceProduct && renamingAssetId === previewAsset.id ? renameInput(previewAsset) : (
                <>
                  <div className="detail-scroll-text flex-1 text-sm font-semibold text-slate-900 dark:text-white">{logicalAssetDisplayName(previewAsset)}</div>
                  {canManageLibrary && !previewAsset.referenceProduct ? (
                    <button type="button" className="btn-secondary inline-flex h-10 shrink-0 items-center gap-1.5 text-xs" onClick={() => startRenameAsset(previewAsset)} disabled={renameSavingId != null}>
                      <PencilLine className="h-4 w-4" />
                      {tr('rename', 'Rename')}
                    </button>
                  ) : null}
                </>
              )}
            </div>
          )}
        />
      ) : null}

      {deleteConfirmAsset ? (
        <Modal title={tr('delete_file', 'Delete file')} onClose={closeDeleteConfirm} size="sm" unsavedChanges="read-only">
          <div className="flex flex-col gap-4">
            <p className="detail-scroll-text text-sm font-medium text-slate-900 dark:text-white" title={deleteConfirmAsset.original_name || ''}>
              {deleteConfirmAsset.original_name || '-'}
            </p>
            {!deleteConfirmAsset.canDelete ? (
              <div className="flex items-start gap-2 rounded-xl bg-amber-50 px-3 py-2.5 text-sm text-amber-800 dark:bg-amber-900/20 dark:text-amber-200">
                <Lock className="mt-0.5 h-4 w-4 shrink-0" />
                <div>
                  <p className="font-medium">{tr('file_locked', 'This file is locked')}</p>
                  <p className="mt-0.5">{describeAssetUsage(deleteConfirmAsset)}</p>
                </div>
              </div>
            ) : null}
            {!deleteConfirmAsset.canDelete ? (
              <label className="flex cursor-pointer items-start gap-2 text-sm text-slate-700 dark:text-slate-200">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={deleteUnlockChecked}
                  onChange={(event) => setDeleteUnlockChecked(event.target.checked)}
                />
                <span className="flex items-center gap-1.5">
                  {deleteUnlockChecked ? <LockOpen className="h-3.5 w-3.5" /> : <Lock className="h-3.5 w-3.5" />}
                  {tr('unlock_and_delete_anyway', 'Unlock and delete this file anyway')}
                </span>
              </label>
            ) : null}
            <div>
              <label className="mb-1 block text-sm text-slate-600 dark:text-slate-300">
                {tr('type_confirm_delete', 'Type CONFIRM DELETE to continue')}
              </label>
              <input
                type="text"
                className="input w-full"
                value={deleteConfirmText}
                autoFocus
                onChange={(event) => setDeleteConfirmText(event.target.value)}
                placeholder="CONFIRM DELETE"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                className="btn-danger text-sm"
                onClick={() => void performDeleteAsset()}
                disabled={
                  deletingAssetId != null
                  || deleteConfirmText.trim().toUpperCase() !== 'CONFIRM DELETE'
                  || (!deleteConfirmAsset.canDelete && !deleteUnlockChecked)
                }
              >
                {deletingAssetId === deleteConfirmAsset.id ? tr('deleting', 'Deleting...') : tr('delete', 'Delete')}
              </button>
            </div>
          </div>
        </Modal>
      ) : null}

      {bulkDeleteConfirmOpen ? (
        <Modal title={tr('delete_files', 'Delete files')} onClose={closeBulkDeleteConfirm} size="sm" unsavedChanges="read-only">
          <div className="flex flex-col gap-4">
            <p className="text-sm text-slate-700 dark:text-slate-200">
              <Sentences text={(selectedAssets.length - bulkDeletableAssets.length > 0
                ? tr('delete_selected_partial_confirm', 'Delete {count} selected files? {blocked} file(s) are still in use and will be skipped.', 'លុបឯកសារដែលបានជ្រើស {count} មែនទេ? មាន {blocked} ឯកសារកំពុងត្រូវបានប្រើ ហើយនឹងត្រូវរំលង។')
                : tr('delete_selected_confirm', 'Delete {count} selected file(s)?', 'លុបឯកសារដែលបានជ្រើស {count} មែនទេ?'))
                .replace('{count}', String(bulkDeletableAssets.length))
                .replace('{blocked}', String(selectedAssets.length - bulkDeletableAssets.length))} />
            </p>
            <div>
              <label className="mb-1 block text-sm text-slate-600 dark:text-slate-300">
                {tr('type_confirm_delete', 'Type CONFIRM DELETE to continue')}
              </label>
              <input
                type="text"
                className="input w-full"
                value={bulkDeleteConfirmText}
                autoFocus
                onChange={(event) => setBulkDeleteConfirmText(event.target.value)}
                placeholder="CONFIRM DELETE"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                className="btn-danger text-sm"
                onClick={() => void performDeleteSelectedAssets()}
                disabled={deletingAssetId != null || bulkDeleteConfirmText.trim().toUpperCase() !== 'CONFIRM DELETE'}
              >
                {deletingAssetId === 'bulk' ? tr('deleting', 'Deleting...') : tr('delete', 'Delete')}
              </button>
            </div>
          </div>
        </Modal>
      ) : null}
      {confirmDialog}
    </div>
  )
}
