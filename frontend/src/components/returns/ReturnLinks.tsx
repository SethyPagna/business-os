import Copy from 'lucide-react/dist/esm/icons/copy.js'
import { useApp as useAppHook } from '../../AppContext.tsx'
import { customerDisplayName } from '../../utils/customerIdentity.ts'
import { supplierDisplay } from '../../utils/supplierDisplay.ts'
import { saleLinkTarget } from '../sales/salesFocus.ts'
import CopyableId from '../shared/CopyableId.tsx'
import EntityLink, { type EntityNavigate } from '../shared/EntityLink.tsx'

// The receipts and the person of a return, as links to their records. Without the right to the other page the value stays plain text.
type Translate = (key: string, fallback: string) => string

const useApp = useAppHook as () => {
  can?: (section: string, action: string) => boolean
  canAccessPage?: (page: string) => boolean
  navigateTo: EntityNavigate
  notify?: (message: string, tone?: string) => void
}

/** `onLeave` closes the window the link stands in before the page changes. */
function useGo(onLeave?: () => void): EntityNavigate {
  const { navigateTo } = useApp()
  return (page, anchor) => { onLeave?.(); navigateTo(page, anchor) }
}

/** `plain` draws the number alone, so a tap belongs to the row (ticking). `copy` adds a button for a mouse, which cannot hold. */
export function ReturnReceiptLink({ saleId, receipt, tr, className = '', onLeave, plain = false, copy = false }: {
  saleId: unknown
  receipt?: string | null
  tr: Translate
  className?: string
  onLeave?: () => void
  plain?: boolean
  copy?: boolean
}) {
  const { can, notify } = useApp()
  const go = useGo(onLeave)
  const text = String(receipt ?? '').trim()
  if (!text) return null
  if (plain) return <span className={`break-all font-mono ${className}`}>{text}</span>
  const link = !can?.('sales', 'view') ? (
    <CopyableId value={text} copyLabel={tr('copy_receipt_number', 'Copy receipt number')} copiedLabel={tr('copied', 'Copied')} valueClassName={`font-mono ${className}`} />
  ) : (
    <EntityLink page="sales" anchor="hub:sales:sales" {...saleLinkTarget(saleId, text)} navigate={go} className={`break-all font-mono ${className}`}>
      {/* A press opens the sale; a touch held on the number copies it. */}
      <span data-copy-value={text} data-copy-success={tr('copied', 'Copied')}>{text}</span>
    </EntityLink>
  )
  if (!copy) return link
  const copyText = async () => {
    try {
      await navigator.clipboard.writeText(text)
      notify?.(tr('copied', 'Copied'), 'success')
    } catch {
      notify?.(tr('copy_failed', 'Copy failed'), 'error')
    }
  }
  return (
    <span className="inline-flex min-w-0 items-center gap-1">
      {link}
      <button type="button" data-return-copy={text} onClick={() => void copyText()} className="-my-3 inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-700" aria-label={tr('copy_receipt_number', 'Copy receipt number')} title={tr('copy_receipt_number', 'Copy receipt number')}>
        <Copy className="h-4 w-4" aria-hidden="true" />
      </button>
    </span>
  )
}

export function ReturnPartyLink({ ret, supplier, tr, onLeave, plain = false, className = '' }: {
  ret: { customer_name?: string | null; customer_is_anonymous?: number | boolean; supplier_name?: string | null }
  supplier: boolean
  tr: Translate
  onLeave?: () => void
  plain?: boolean
  className?: string
}) {
  const { canAccessPage } = useApp()
  const go = useGo(onLeave)
  const shown = supplier ? supplierDisplay(ret.supplier_name, tr) : customerDisplayName(ret, tr('walk_in', 'General'))
  // Only a stored record is linked: General and a missing name have none.
  const name = String((supplier ? ret.supplier_name : Number(ret.customer_is_anonymous || 0) === 1 ? '' : ret.customer_name) ?? '').trim()
  if (plain || !name || !canAccessPage?.('contacts')) return <>{shown}</>
  return (
    <EntityLink page="contacts" anchor={supplier ? 'hub:contacts:suppliers' : 'hub:contacts:customers'} search={name} navigate={go} className={className}>{shown}</EntityLink>
  )
}
