// The one tile of the Files page and the file picker: a square picture from the small copy, one line of name, the size.
import { useState } from 'react'
import type { ReactNode } from 'react'
import Play from 'lucide-react/dist/esm/icons/play.js'
import { toImageVariantPath } from '../../utils/imageVariantUrl.ts'
import { resolvePublicAssetUrl } from '../../utils/publicAssetUrls.ts'

export const FILE_GRID_CLASS = 'grid grid-cols-2 gap-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6 min-[1440px]:grid-cols-7 beside:!grid-cols-[repeat(auto-fill,minmax(7.5rem,1fr))]'

/** The 40 px press area of a picture corner, and the small box drawn inside it. */
export const TILE_CORNER_CLASS = 'flex h-10 w-10 items-center justify-center'
export const TILE_CONTROL_CLASS = 'flex h-6 w-6 items-center justify-center rounded-md bg-white/90 text-slate-700 shadow-sm dark:bg-slate-900/90 dark:text-slate-200'

export type TileAsset = {
  public_path?: string | null
  browser_public_path?: string | null
  media_type?: string | null
  mime_type?: string | null
}

export function fileUrl(asset: TileAsset): string {
  return resolvePublicAssetUrl(asset.public_path) || asset.browser_public_path || asset.public_path || ''
}

export function formatFileSize(bytes: number | string | null | undefined): string {
  const size = Number(bytes || 0)
  if (!Number.isFinite(size) || size <= 0) return '-'
  if (size >= 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(2)} MB`
  if (size >= 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${size} B`
}

function Picture({ asset, name }: { asset: TileAsset; name: string }) {
  // A GIF, a video or an outside address has no small copy and shows its own file.
  const variantPath = toImageVariantPath(asset.public_path)
  const variant = variantPath ? resolvePublicAssetUrl(variantPath, { unversioned: true }) : ''
  const [variantFailed, setVariantFailed] = useState('')
  const source = variant && variantFailed !== variant ? variant : fileUrl(asset)
  if (asset.media_type === 'image') {
    return <img src={source} alt={name} width={320} height={320} loading="lazy" decoding="async" className="h-full w-full object-cover" onError={() => { if (variant) setVariantFailed(variant) }} />
  }
  if (asset.media_type === 'video') {
    return (
      <>
        <video src={fileUrl(asset)} className="h-full w-full object-cover" muted preload="metadata" />
        <span className="absolute inset-0 flex items-center justify-center" aria-hidden="true">
          <span className="flex h-9 w-9 items-center justify-center rounded-full bg-black/50 text-white"><Play className="h-4 w-4" /></span>
        </span>
      </>
    )
  }
  return <span className="flex h-full w-full items-center justify-center break-all px-2 text-center text-xs text-slate-500">{asset.mime_type || 'File'}</span>
}

export default function FileTile({ asset, name, size, onOpen, openLabel, open = false, selected = false, tick, menu, badge, nameField }: {
  asset: TileAsset
  name: string
  size: number | string | null | undefined
  onOpen: () => void
  openLabel: string
  /** Its details are open. */
  open?: boolean
  selected?: boolean
  /** Controls laid over the picture's two upper corners, each at least 40 px. */
  tick?: ReactNode
  menu?: ReactNode
  badge?: ReactNode
  /** Stands where the name is while it is being typed. */
  nameField?: ReactNode
}) {
  return (
    <div data-file-tile="" aria-current={open ? 'true' : undefined} className={`min-w-0 overflow-hidden rounded-lg border bg-white dark:bg-slate-900 ${open ? 'outline outline-2 outline-primary-600 ' : ''}${selected ? 'border-blue-500 ring-2 ring-blue-400' : 'border-slate-200 dark:border-slate-700'}`}>
      <div className="relative aspect-square w-full bg-slate-100 dark:bg-slate-800">
        <button type="button" data-file-open="" className="absolute inset-0 block h-full w-full overflow-hidden" onClick={onOpen} aria-label={openLabel}>
          <Picture asset={asset} name={name} />
        </button>
        {tick ? <div className="absolute left-0 top-0">{tick}</div> : null}
        {menu ? <div className="absolute right-0 top-0">{menu}</div> : null}
        {badge ? <span className="pointer-events-none absolute bottom-1 left-1 rounded-md bg-white/90 px-1.5 py-0.5 text-[10px] font-semibold text-slate-700 dark:bg-slate-900/90 dark:text-slate-200">{badge}</span> : null}
      </div>
      <div className="flex min-h-10 min-w-0 items-center gap-1 px-1.5">
        {nameField || (
          <>
            <button type="button" className="detail-scroll-text min-h-10 flex-1 text-left text-xs font-semibold text-slate-900 dark:text-white" title={name} onClick={onOpen}>{name}</button>
            <span className="shrink-0 whitespace-nowrap text-[10px] text-slate-500">{formatFileSize(size)}</span>
          </>
        )}
      </div>
    </div>
  )
}

export function FileTileSkeleton() {
  return (
    <div className="min-w-0 overflow-hidden rounded-lg border border-slate-200 dark:border-slate-700">
      <div className="aspect-square w-full animate-pulse bg-slate-200 dark:bg-slate-800" />
      <div className="flex min-h-10 items-center px-1.5"><div className="h-3 w-3/4 animate-pulse rounded bg-slate-200 dark:bg-slate-800" /></div>
    </div>
  )
}
