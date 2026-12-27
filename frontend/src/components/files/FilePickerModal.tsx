import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ChangeEvent, ReactNode } from 'react'
import Modal from '../shared/Modal'
import { useConfirmDialog } from '../shared/useConfirmDialog.tsx'
import { useApp as useAppHook } from '../../AppContext.tsx'
import {
  beginTrackedRequest,
  invalidateTrackedRequest,
  isTrackedRequestCurrent,
  withLoaderTimeout,
} from '../../utils/loaders.ts'
import { canonicalizePersistedMediaPath } from '../../utils/mediaUpload.ts'
import {
  deleteFileAsset as deletePickerFileAsset,
  getFiles as fetchPickerFiles,
  isUploadTooLarge,
  uploadFileAsset as uploadPickerFileAsset,
} from '../../api/fileTransport.ts'
import PaginationControls, { clampPage, DEFAULT_PAGE_SIZE, TopPager } from '../shared/PaginationControls'
import Copy from 'lucide-react/dist/esm/icons/copy.js'
import Lock from 'lucide-react/dist/esm/icons/lock.js'
import MoreHorizontal from 'lucide-react/dist/esm/icons/more-horizontal.js'
import Trash2 from 'lucide-react/dist/esm/icons/trash-2.js'
import Upload from 'lucide-react/dist/esm/icons/upload.js'
import CheckSquare from 'lucide-react/dist/esm/icons/check-square.js'
import Square from 'lucide-react/dist/esm/icons/square.js'
import FilterMenu from '../shared/FilterMenu'
import LazyPortalMenu from '../shared/LazyPortalMenu'
import FileTile, { FileTileSkeleton, TILE_CONTROL_CLASS, TILE_CORNER_CLASS, fileUrl } from './FileTile.tsx'
import { picksParam, togglePick } from '../../utils/filterPicks.ts'
import { useDebouncedValue } from '../../utils/useDebouncedValue.ts'

const FILE_PICKER_LOAD_TIMEOUT_MS = 8000
const FILE_PICKER_DELETE_TIMEOUT_MS = 12000
const EMPTY_INITIAL_SELECTED: string[] = []

type MediaTypeFilter = 'all' | 'image' | 'video' | 'document'
type TranslateFunction = (key: string) => string
type NotifyFunction = (message: string, type?: string) => void

type FileAsset = {
  id?: string | number
  public_path?: string
  browser_public_path?: string
  original_name?: string
  media_type?: string
  mime_type?: string
  byte_size?: number
  usageCount?: number
  canDelete?: boolean
  updated_at?: string
}

type FilePickerModalProps = {
  open: boolean
  onClose: () => void
  onSelect?: (publicPath: string, asset: FileAsset) => void
  onSelectMany?: (assets: FileAsset[]) => void
  mediaType?: MediaTypeFilter
  title?: ReactNode
  multiple?: boolean
  initialSelected?: string[]
  layer?: 'default' | 'nested'
}

type AppContextValue = {
  notify: NotifyFunction
  user?: { id?: string | number; name?: string }
  t?: TranslateFunction
}

const useApp = useAppHook as () => AppContextValue

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

function normalizeFileAssets(value: unknown): FileAsset[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((asset): asset is FileAsset => !!asset && typeof asset === 'object')
    .map((asset) => ({ ...asset, public_path: canonicalizePersistedMediaPath(asset.public_path) }))
}

async function uploadFileAssetRequest(payload: { file: File; userId?: string | number; userName?: string; signal?: AbortSignal }): Promise<FileAsset> {
  return await uploadPickerFileAsset(payload) as FileAsset
}

function deleteFileAssetRequest(id: string | number, options: { expectedUpdatedAt?: string }): Promise<unknown> {
  return deletePickerFileAsset(id, options)
}

const PICKER_GRID_CLASS = 'grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5'

export default function FilePickerModal({
  open,
  onClose,
  onSelect,
  onSelectMany,
  mediaType: fixedType = 'all',
  title: titleProp,
  multiple = false,
  initialSelected = EMPTY_INITIAL_SELECTED,
  layer = 'default',
}: FilePickerModalProps) {
  const { notify, user, t } = useApp()
  const normalizedInitialSelectedKey = Array.isArray(initialSelected) ? initialSelected.filter(Boolean).join('\u0000') : ''
  const [files, setFiles] = useState<FileAsset[]>([])
  const [loading, setLoading] = useState(false)
  // The picker used to fetch with NO page params, so the server's default
  // page (24 items) was ALL a user could ever see or select from — a
  // library past 24 files was silently unreachable here (Aug 28 report:
  // "no page to press next or back"). Real pagination now.
  const [page, setPage] = useState(1)
  const [totalFiles, setTotalFiles] = useState(0)
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE)
  const [searchText, setSearchText] = useState('')
  const search = useDebouncedValue(searchText, 250)
  const [uploading, setUploading] = useState(false)
  const [deletingAssetId, setDeletingAssetId] = useState<string | number | null>(null)
  const [selectedPaths, setSelectedPaths] = useState<string[]>([])
  const inputRef = useRef<HTMLInputElement | null>(null)
  const loadRequestRef = useRef(0)
  const uploadInFlightRef = useRef(false)
  const uploadAbortRef = useRef<AbortController | null>(null)
  const deleteInFlightRef = useRef(false)
  const { askToConfirm, confirmDialog } = useConfirmDialog(t)
  const notifyRef = useRef(notify)

  useEffect(() => {
    notifyRef.current = notify
  }, [notify])

  const tr = (key: string, fallback: string): string => {
    const value = typeof t === 'function' ? t(key) : null
    return value && value !== key ? value : fallback
  }
  const title = titleProp ?? tr('choose_file', 'Choose File')
  // Several types at once; none ticked is All. A caller that wants one kind of file fixes it and shows no filter.
  const [typePicks, setTypePicks] = useState<string[]>([])
  const mediaType = fixedType !== 'all' ? fixedType : (picksParam(typePicks) ?? 'all')
  const loadFailedText = useRef('')
  loadFailedText.current = tr('files_load_failed', 'Failed to load files')
  // Every file seen, so that one ticked on an earlier page is still handed over.
  const knownAssets = useRef(new Map<string, FileAsset>())
  files.forEach((asset) => { if (asset.public_path) knownAssets.current.set(asset.public_path, asset) })

  const loadFiles = useCallback(async () => {
    const requestId = beginTrackedRequest(loadRequestRef)
    setLoading(true)
    try {
      const result = await withLoaderTimeout(
        () => fetchPickerFiles({ search, mediaType, page, pageSize, includeMeta: true }),
        'Files library picker',
        FILE_PICKER_LOAD_TIMEOUT_MS,
      )
      if (!isTrackedRequestCurrent(loadRequestRef, requestId)) return
      const meta = result as { items?: unknown; total?: unknown } | null
      const rawItems = meta && Array.isArray(meta.items) ? meta.items : result
      const nextTotal = Number(meta?.total) || (Array.isArray(rawItems) ? rawItems.length : 0)
      const nextPage = clampPage(page, nextTotal, pageSize)
      if (nextPage !== page) {
        setPage(nextPage)
        return
      }
      setFiles(normalizeFileAssets(rawItems))
      setTotalFiles(nextTotal)
    } catch (error) {
      if (!isTrackedRequestCurrent(loadRequestRef, requestId)) return
      notifyRef.current(getErrorMessage(error, loadFailedText.current), 'error')
    } finally {
      if (isTrackedRequestCurrent(loadRequestRef, requestId)) setLoading(false)
    }
  }, [mediaType, page, pageSize, search])

  useEffect(() => {
    setPage(1)
  }, [search, mediaType])

  useEffect(() => {
    if (!open) return undefined
    setSelectedPaths((current) => {
      const next = normalizedInitialSelectedKey ? normalizedInitialSelectedKey.split('\u0000') : EMPTY_INITIAL_SELECTED
      if (current.length === next.length && current.every((entry, index) => entry === next[index])) return current
      return next
    })
  }, [normalizedInitialSelectedKey, open])

  // Apart from the ticks: a new page or search must not clear what was ticked before it.
  useEffect(() => {
    if (open) loadFiles()
  }, [loadFiles, open])

  useEffect(() => {
    if (!open) uploadAbortRef.current?.abort()
  }, [open])

  useEffect(() => () => {
    invalidateTrackedRequest(loadRequestRef)
    uploadAbortRef.current?.abort()
  }, [])

  const accept = useMemo(() => {
    // Owner ruling 2026-09-26: Library uploads are images and videos only
    // (the Worker refuses documents). 'document' still browses the CSV/PDF
    // assets uploaded before the ruling, so it keeps its filter but offers
    // no new upload type the server would refuse.
    if (fixedType === 'image') return 'image/*'
    if (fixedType === 'video') return 'video/mp4,video/quicktime,video/webm'
    return 'image/*,video/mp4,video/quicktime,video/webm'
  }, [fixedType])

  function toggleSelectedPath(asset: FileAsset): void {
    const publicPath = canonicalizePersistedMediaPath(asset?.public_path)
    if (!publicPath) return
    setSelectedPaths((current) => (
      current.includes(publicPath)
        ? current.filter((entry) => entry !== publicPath)
        : [...current, publicPath]
    ))
  }

  async function handleUpload(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const selectedFiles = Array.from(event.target.files || [])
    event.target.value = ''
    if (!selectedFiles.length) return
    if (uploadInFlightRef.current) return
    uploadInFlightRef.current = true
    setUploading(true)
    const controller = new AbortController()
    uploadAbortRef.current = controller
    try {
      const uploadedAssets: FileAsset[] = []
      for (const file of selectedFiles) {
        let asset: FileAsset
        try {
          asset = await uploadFileAssetRequest({ file, userId: user?.id, userName: user?.name, signal: controller.signal })
        } catch (error) {
          if (!isUploadTooLarge(error)) throw error
          notify(`${file.name}: ${getErrorMessage(error, tr('files_upload_failed', 'Upload failed'))}`, 'error')
          continue
        }
        const publicPath = canonicalizePersistedMediaPath(asset?.public_path)
        if (!publicPath) throw new Error(tr('files_upload_failed', 'Upload failed'))
        uploadedAssets.push({ ...asset, public_path: publicPath })
      }
      if (!uploadedAssets.length) return
      notify(tr('upload_complete', 'Upload complete'), 'success')
      await loadFiles()
      if (!multiple) {
        const asset = uploadedAssets[0]
        if (asset?.public_path) onSelect?.(asset.public_path, asset)
        onClose()
        return
      }
      if (uploadedAssets.length) {
        setSelectedPaths((current) => {
          const next = new Set(current)
          uploadedAssets.forEach((asset) => {
            if (asset?.public_path) next.add(asset.public_path)
          })
          return Array.from(next)
        })
      }
    } catch (error) {
      if (!controller.signal.aborted) notify(getErrorMessage(error, tr('files_upload_failed', 'Upload failed')), 'error')
    } finally {
      if (uploadAbortRef.current === controller) uploadAbortRef.current = null
      uploadInFlightRef.current = false
      setUploading(false)
    }
  }

  async function handleDelete(asset: FileAsset): Promise<void> {
    if (!asset?.id || deletingAssetId || deleteInFlightRef.current) return
    const assetId = asset.id
    if (!asset.canDelete) {
      notify(tr('file_in_use', 'This file is still in use and cannot be deleted.'), 'error')
      return
    }
    deleteInFlightRef.current = true
    if (!(await askToConfirm({
      title: tr('delete_file', 'Delete file'),
      message: asset.original_name,
      confirmLabel: tr('delete', 'Delete'),
      danger: true,
    }))) {
      deleteInFlightRef.current = false
      return
    }
    setDeletingAssetId(assetId)
    try {
      await withLoaderTimeout(
        () => deleteFileAssetRequest(assetId, { expectedUpdatedAt: asset.updated_at || undefined }),
        'Delete picker file asset',
        FILE_PICKER_DELETE_TIMEOUT_MS,
      )
      notify(tr('file_deleted', 'File deleted'), 'success')
      await loadFiles()
      setSelectedPaths((current) => current.filter((entry) => entry !== asset.public_path))
    } catch (error) {
      notify(getErrorMessage(error, tr('files_delete_failed', 'Delete failed')), 'error')
    } finally {
      deleteInFlightRef.current = false
      setDeletingAssetId(null)
    }
  }

  if (!open) return null

  // A Set: a long multi-page selection is looked up once per tile on every render.
  const selectedPathSet = new Set(selectedPaths)
  const selectedAssets = selectedPaths.map((path) => knownAssets.current.get(path)).filter((asset): asset is FileAsset => !!asset)

  const pager = (
    <PaginationControls compact rangeAsPageSize page={page} pageSize={pageSize} totalItems={totalFiles} label={tr('files', 'Files')} t={(key) => tr(key, key)} onPageChange={setPage} onPageSizeChange={(size) => { setPageSize(size); setPage(1) }} />
  )

  function renderTile(asset: FileAsset) {
    const publicPath = asset.public_path || ''
    const isSelected = selectedPathSet.has(publicPath)
    const name = asset.original_name || ''
    const choose = () => {
      if (multiple) { toggleSelectedPath(asset); return }
      if (publicPath) onSelect?.(publicPath, asset)
      onClose()
    }
    return (
      <FileTile
        key={asset.id}
        asset={asset}
        name={name}
        size={asset.byte_size}
        selected={isSelected}
        openLabel={`${tr('select', 'Select')} ${name}`}
        onOpen={choose}
        tick={multiple ? (
          <button type="button" data-file-tick="" className={TILE_CORNER_CLASS} onClick={choose} aria-pressed={isSelected} aria-label={`${tr('select', 'Select')} ${name}`}>
            <span className={TILE_CONTROL_CLASS}>{isSelected ? <CheckSquare className="h-4 w-4 text-blue-600" /> : <Square className="h-4 w-4" />}</span>
          </button>
        ) : null}
        menu={(
          <LazyPortalMenu
            align="auto"
            items={[
              { label: tr('files_copy_link', 'Copy link'), icon: <Copy className="h-4 w-4" />, onClick: () => void navigator.clipboard?.writeText(fileUrl(asset) || publicPath).then(() => notify(tr('copied', 'Copied'), 'success'), () => notify(tr('copy_failed', 'Copy failed'), 'error')) },
              {
                label: tr('delete', 'Delete'),
                icon: asset.canDelete ? <Trash2 className="h-4 w-4" /> : <Lock className="h-4 w-4" />,
                color: 'red' as const,
                disabled: deletingAssetId != null,
                onClick: () => void handleDelete(asset),
              },
            ]}
            trigger={(
              <button type="button" data-file-menu="" className={TILE_CORNER_CLASS} aria-label={`${tr('more', 'More')} ${name}`}>
                <span className={TILE_CONTROL_CLASS}><MoreHorizontal className="h-4 w-4" /></span>
              </button>
            )}
          />
        )}
        badge={asset.usageCount ? null : tr('files_not_used', 'Not used')}
      />
    )
  }
  return (
    // Uploads and deletes save at once; the ticks are only a choice, so closing loses no write.
    <Modal title={title} onClose={onClose} wide layer={layer} unsavedChanges="read-only">
      <div className="space-y-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <input className="input h-10 min-w-0 flex-1 text-sm" value={searchText} onChange={(event) => setSearchText(event.target.value)} placeholder={tr('search_files', 'Search files')} aria-label={tr('search_files', 'Search files')} />
          {fixedType === 'all' ? (
            <FilterMenu
              label={tr('filters', 'Filters')}
              activeCount={typePicks.length ? 1 : 0}
              compact
              onClear={() => setTypePicks([])}
              sections={[{
                id: 'type',
                label: tr('type', 'Type'),
                multiple: true,
                options: [
                  { id: 'all', label: tr('all', 'All'), active: !typePicks.length, onClick: () => setTypePicks([]) },
                  ...([['image', tr('images', 'Images')], ['video', tr('videos', 'Videos')], ['document', tr('documents', 'Documents')]] as Array<[string, string]>)
                    .map(([id, label]) => ({ id, label, active: typePicks.includes(id), onClick: () => setTypePicks((current) => togglePick(current, id)) })),
                ],
              }]}
            />
          ) : null}
          <button type="button" className="btn-primary inline-flex h-10 shrink-0 items-center gap-1.5 whitespace-nowrap px-3 text-sm" onClick={() => inputRef.current?.click()} disabled={uploading || deletingAssetId != null}>
            <Upload className="h-4 w-4" />
            {uploading ? tr('files_uploading', 'Uploading') : tr('files_upload', 'Upload')}
          </button>
          <input ref={inputRef} type="file" accept={accept} multiple={multiple} className="hidden" onChange={handleUpload} disabled={uploading || deletingAssetId != null} />
        </div>

        <div className="flex min-h-10 flex-wrap items-center justify-between gap-2">
          <span className="whitespace-nowrap text-xs text-slate-500">{loading && !files.length ? '' : tr('files_count', 'Files: {count}').replace('{count}', totalFiles.toLocaleString())}</span>
          {!loading || files.length ? <TopPager>{pager}</TopPager> : null}
        </div>
        {loading && !files.length ? (
          <div className={PICKER_GRID_CLASS} aria-hidden="true">
            {Array.from({ length: 10 }).map((_, index) => <FileTileSkeleton key={`picker-skeleton-${index}`} />)}
          </div>
        ) : null}
        {!loading && !files.length ? <div className="rounded-2xl border border-dashed border-slate-200 px-4 py-10 text-center text-sm text-slate-500">{tr('no_files_yet', 'No files yet.')}</div> : null}
        {files.length ? <div className={PICKER_GRID_CLASS}>{files.map(renderTile)}</div> : null}
        {!loading || files.length ? <div className="mt-3 flex justify-center">{pager}</div> : null}

        {multiple ? (
          <div className="flex flex-col gap-3 border-t border-slate-200 pt-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-h-10 items-center gap-2 text-sm text-slate-500">
              {selectedAssets.length ? tr('files_selected_count', 'Selected: {count}').replace('{count}', String(selectedAssets.length)) : tr('no_files_selected', 'No files selected')}
              {selectedPaths.length ? <button type="button" className="btn-secondary h-10 text-sm" onClick={() => setSelectedPaths([])}>{tr('clear', 'Clear')}</button> : null}
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              <button
                type="button"
                className="btn-primary text-sm"
                disabled={!selectedAssets.length}
                onClick={() => {
                  onSelectMany?.(selectedAssets)
                  onClose()
                }}
              >
                {tr('use_selected_files', 'Use selected files')}
              </button>
            </div>
          </div>
        ) : null}
      </div>
      {confirmDialog}
    </Modal>
  )
}
