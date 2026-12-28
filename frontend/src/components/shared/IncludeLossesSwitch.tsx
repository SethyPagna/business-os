import { lossLabels, useIncludeLosses, writeIncludeLosses } from '../../utils/lossView.ts'

/** Revenue and profit as sold, or with the stock losses taken off. One choice for Dashboard, Reports and Sales. */
export default function IncludeLossesSwitch({ tr, className = '' }: { tr: (key: string, fallback: string, khmerFallback?: string) => string; className?: string }) {
  const include = useIncludeLosses()
  return (
    <button
      type="button"
      role="switch"
      aria-checked={include}
      onClick={() => writeIncludeLosses(!include)}
      className={`inline-flex min-h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800 ${className}`}
    >
      {lossLabels(tr).include}
      <span aria-hidden="true" className={`flex h-4 w-7 items-center rounded-full p-0.5 transition-colors ${include ? 'justify-end bg-blue-600' : 'justify-start bg-slate-300 dark:bg-slate-600'}`}>
        <span className="h-3 w-3 rounded-full bg-white" />
      </span>
    </button>
  )
}
