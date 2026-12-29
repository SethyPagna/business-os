import { fmtDateTime24 } from '../../utils/formatters.ts'

export type DriveCopy = { id: string; name: string; createdTime: string; size: number; shop: 'this' | 'other' | 'unknown' }

type Copy = (key: string, fallback: string) => string

// The server takes the newest copy only when it is surely this shop's (lib/googleDrive.ts); otherwise it answers with the copies.
export function driveCopiesToChoose(job: { status?: string; code?: string; files?: DriveCopy[] } | null): DriveCopy[] | null {
  return job?.status === 'failed' && job.code === 'drive_copy_choice_needed' && Array.isArray(job.files) && job.files.length ? job.files : null
}

/** The sentence for a prepared copy: it says so when the copy is not surely this shop's, for the restore window shows only a file name. */
export function driveCopyReadyText(shop: unknown, copy: Copy): string {
  const ready = copy('drive_restore_stage_complete', 'Drive backup staged and validated')
  if (shop !== 'other' && shop !== 'unknown') return ready
  return `${ready}: ${shop === 'other' ? copy('drive_copy_other_shop', 'Another shop') : copy('drive_copy_unknown_shop', 'Shop not known')}`
}

function sizeText(bytes: number): string {
  if (!(bytes > 0)) return '—'
  const mb = bytes / 1024 / 1024
  return mb >= 0.1 ? `${mb.toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`
}

interface DriveCopyChoiceProps {
  copies: DriveCopy[]
  copy: Copy
  disabled: boolean
  onChoose: (fileId: string) => void
  onClose: () => void
}

/** Which Google Drive copy to prepare for a restore: date, size and whose it is, one row each. Preparing changes nothing in the shop. */
export default function DriveCopyChoice({ copies, copy, disabled, onChoose, onClose }: DriveCopyChoiceProps) {
  const shopText = {
    this: copy('drive_copy_this_shop', 'This shop'),
    other: copy('drive_copy_other_shop', 'Another shop'),
    unknown: copy('drive_copy_unknown_shop', 'Shop not known'),
  }
  return (
    <section data-testid="backup-drive-copy-choice" className="mt-4 rounded-2xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-700/40 dark:bg-amber-900/20 dark:text-amber-100">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h4 className="font-semibold">{copy('drive_copy_choose', 'Choose a copy to prepare')}</h4>
          <p className="mt-0.5 text-xs">{copy('drive_copy_choose_why', 'The newest copy may be the wrong one. Nothing was changed.')}</p>
        </div>
        <button type="button" className="btn-secondary shrink-0 px-3 py-1.5 text-xs" onClick={onClose}>{copy('clear', 'Clear')}</button>
      </div>
      <ul className="mt-2 max-h-72 divide-y divide-gray-100 overflow-y-auto rounded-lg border border-gray-200 bg-white text-gray-900 dark:divide-gray-700/60 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100">
        {copies.map((file) => (
          <li key={file.id} className="flex items-center justify-between gap-2 px-3 py-1.5">
            <div className="min-w-0">
              <div className="flex flex-wrap items-baseline gap-x-2 tabular-nums">
                <span className="font-medium">{fmtDateTime24(file.createdTime)}</span>
                <span className="text-xs text-gray-500 dark:text-gray-400">{sizeText(file.size)}</span>
              </div>
              <div className={`text-xs ${file.shop === 'this' ? 'text-emerald-700 dark:text-emerald-300' : 'text-amber-700 dark:text-amber-300'}`}>{shopText[file.shop] || shopText.unknown}</div>
            </div>
            <button type="button" className="btn-secondary shrink-0 px-3 py-1.5 text-xs" disabled={disabled} onClick={() => onChoose(file.id)}>
              {copy('drive_copy_prepare', 'Prepare')}
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}
