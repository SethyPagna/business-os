import {
  failedSignInOtherTries,
  failedSignInPlaceText,
  failedSignInReasons,
  failedSignInTriesText,
  failedSignInWho,
  type FailedSignInRecord,
} from '../../utils/failedSignIn.ts'
import type { LabelFn } from '../../utils/auditVocabulary.ts'

interface FailedSignInLinesProps {
  record: FailedSignInRecord
  label: LabelFn
  /** The page's own date and time format (Cambodia time). */
  formatTime: (raw: string) => string
}

/** The opened row of a failed sign-in: who was tried, what was wrong, and one line per device and network. */
export default function FailedSignInLines({ record, label, formatTime }: FailedSignInLinesProps) {
  const others = failedSignInOtherTries(record)
  return (
    <div data-failed-sign-in>
      <div className="mb-1 flex flex-wrap gap-x-3 text-xs font-semibold text-gray-700 dark:text-gray-200">
        <span>{failedSignInWho(record, label)}</span>
        {failedSignInReasons(record, label).map((reason) => <span key={reason} className="text-red-700 dark:text-red-300">{reason}</span>)}
      </div>
      <ul className="divide-y divide-gray-100 rounded-lg border border-gray-200 bg-white text-xs dark:divide-gray-700/60 dark:border-gray-700 dark:bg-gray-900/40">
        {record.places.map((place, index) => (
          <li key={`${place.network}:${place.device}:${index}`} className="flex flex-wrap items-baseline justify-between gap-x-3 px-3 py-1.5">
            <span className="min-w-0 break-words text-gray-800 dark:text-gray-200">{failedSignInPlaceText(place) || label('unknown', 'Unknown')}</span>
            <span className="tabular-nums text-gray-500 dark:text-gray-400">{failedSignInTriesText(place.tries, label)} · {formatTime(place.lastTryAt)}</span>
          </li>
        ))}
        {others > 0 ? (
          <li className="flex justify-between gap-x-3 px-3 py-1.5 text-gray-500 dark:text-gray-400">
            <span>{label('failed_sign_in_other_places', 'Other places')}</span>
            <span className="tabular-nums">{failedSignInTriesText(others, label)}</span>
          </li>
        ) : null}
      </ul>
    </div>
  )
}
