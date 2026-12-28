// Copy beside a receipt number: the number itself may be a link, so copying has a button of its own.
import Copy from 'lucide-react/dist/esm/icons/copy.js'

type ReceiptCopyButtonProps = {
  value: string
  t: (key: string) => string | undefined
  notify: (message: string, tone?: string) => void
}

export default function ReceiptCopyButton({ value, t, notify }: ReceiptCopyButtonProps) {
  const label = t('copy_receipt_number') || 'Copy receipt number'
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value)
      notify(t('copied') || 'Copied', 'success')
    } catch {
      notify(t('copy_failed') || 'Copy failed', 'error')
    }
  }
  return (
    <button
      type="button"
      data-receipt-copy=""
      aria-label={`${label}: ${value}`}
      title={label}
      onClick={(event) => { event.stopPropagation(); copy() }}
      className="-my-2 inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg align-middle text-gray-400 hover:text-blue-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
    >
      <Copy className="h-4 w-4" aria-hidden="true" />
    </button>
  )
}
