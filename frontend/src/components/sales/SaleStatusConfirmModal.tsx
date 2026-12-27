import Sentences from '../shared/Sentences.tsx'
import ConfirmDialog from '../shared/ConfirmDialog.tsx'

type TranslateFn = (key: string) => string | undefined

type SaleStatusConfirmModalProps = {
  // What is being changed -- a receipt number for one sale, or an "N sales"
  // label for a bulk change.
  label: string
  // Current status, as the shopper-facing label. Bulk selections can hold
  // several at once, so this may be a joined list (see `mixed`).
  fromLabel: string
  toLabel: string
  mixed?: boolean
  // Does this transition move stock at all (the kernel's held() rule:
  // completed / awaiting_payment / awaiting_delivery / return statuses hold
  // units, while cancelled holds none)? Purely for the sentence shown -- the
  // server decides.
  movesStock: boolean
  // The sale carries stock_skipped (import or migration), so no stock moves
  // for it. Stated plainly instead of promising a deduction.
  alreadySkipped?: boolean
  saving?: boolean
  onClose: () => void
  onConfirm: () => void
  t: TranslateFn
}

// The confirmation the user asked for on every sale status change (2026-09-03).
// It states what changes BEFORE it happens -- old status → new status, and
// what that does to stock -- because a bulk status flip is exactly how 9
// already-counted units were deducted a second time on Sep 3.
export default function SaleStatusConfirmModal({
  label,
  fromLabel,
  toLabel,
  mixed = false,
  movesStock,
  alreadySkipped = false,
  saving = false,
  onClose,
  onConfirm,
  t,
}: SaleStatusConfirmModalProps) {
  const isKhmer = /[ក-៿]/.test(t('cancel') || '')
  const tr = (key: string, fallbackEn: string, fallbackKm = fallbackEn): string => {
    const value = t(key)
    if (value && value !== key) return value
    return isKhmer ? fallbackKm : fallbackEn
  }

  const stockWillMove = movesStock && !alreadySkipped

  return (
    <ConfirmDialog
      title={tr('sale_status_confirm_title', 'Confirm status change', 'បញ្ជាក់ការប្ដូរស្ថានភាព')}
      message={label}
      items={[
        { label: tr('sale_status_confirm_from', 'Current status', 'ស្ថានភាពបច្ចុប្បន្ន'), value: fromLabel },
        { label: tr('sale_status_confirm_to', 'New status', 'ស្ថានភាពថ្មី'), value: toLabel },
        {
          label: tr('stock', 'Stock', 'ស្តុក'),
          value: stockWillMove
            ? tr('sale_status_confirm_stock_moves', 'Stock will change with this update.', 'ស្តុកនឹងផ្លាស់ប្ដូរតាមការកែប្រែនេះ។')
            : tr('sale_status_confirm_stock_frozen', 'Stock will not change.', 'ស្តុកនឹងមិនផ្លាស់ប្ដូរទេ។'),
        },
      ]}
      note={mixed ? tr('sale_status_confirm_mixed', 'The selected sales are not all in the same status right now.', 'ការលក់ដែលបានជ្រើសរើស មិនស្ថិតក្នុងស្ថានភាពដូចគ្នាទាំងអស់ទេ។') : undefined}
      working={saving}
      workingLabel={tr('saving', 'Saving...')}
      confirmLabel={tr('confirm', 'Confirm')}
      cancelLabel={tr('cancel', 'Cancel', 'បោះបង់')}
      onConfirm={onConfirm}
      onClose={onClose}
      t={t}
    >
      {alreadySkipped ? (
        <div className="rounded-xl bg-gray-100 p-3 text-xs text-gray-600 dark:bg-gray-700/40 dark:text-gray-300">
          <Sentences text={tr('sale_status_already_skipped', 'This sale does not move stock. If goods come back, use Return.', 'ការលក់នេះមិនផ្លាស់ប្ដូរស្តុកទេ។ បើទំនិញត្រឡប់មកវិញ សូមប្រើ «ការប្រគល់មកវិញ»។')} />
        </div>
      ) : null}
    </ConfirmDialog>
  )
}
