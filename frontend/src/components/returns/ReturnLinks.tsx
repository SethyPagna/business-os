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
}

/** `onLeave` closes the window the link stands in before the page changes. */
function useGo(onLeave?: () => void): EntityNavigate {
  const { navigateTo } = useApp()
  return (page, anchor) => { onLeave?.(); navigateTo(page, anchor) }
}

export function ReturnReceiptLink({ saleId, receipt, tr, className = '', onLeave }: {
  saleId: unknown
  receipt?: string | null
  tr: Translate
  className?: string
  onLeave?: () => void
}) {
  const { can } = useApp()
  const go = useGo(onLeave)
  const text = String(receipt ?? '').trim()
  if (!text) return null
  if (!can?.('sales', 'view')) {
    return <CopyableId value={text} copyLabel={tr('copy_receipt_number', 'Copy receipt number')} copiedLabel={tr('copied', 'Copied')} valueClassName={`font-mono ${className}`} />
  }
  return (
    <EntityLink page="sales" anchor="hub:sales:sales" {...saleLinkTarget(saleId, text)} navigate={go} className={`break-all font-mono ${className}`}>
      {/* Held, the number is still copied; a press opens the sale. */}
      <span data-copy-value={text} data-copy-success={tr('copied', 'Copied')}>{text}</span>
    </EntityLink>
  )
}

export function ReturnPartyLink({ ret, supplier, tr, onLeave }: {
  ret: { customer_name?: string | null; customer_is_anonymous?: number | boolean; supplier_name?: string | null }
  supplier: boolean
  tr: Translate
  onLeave?: () => void
}) {
  const { canAccessPage } = useApp()
  const go = useGo(onLeave)
  const shown = supplier ? supplierDisplay(ret.supplier_name, tr) : customerDisplayName(ret, tr('walk_in', 'General'))
  // Only a stored record is linked: General and a missing name have none.
  const name = String((supplier ? ret.supplier_name : Number(ret.customer_is_anonymous || 0) === 1 ? '' : ret.customer_name) ?? '').trim()
  if (!name || !canAccessPage?.('contacts')) return <>{shown}</>
  return (
    <EntityLink page="contacts" anchor={supplier ? 'hub:contacts:suppliers' : 'hub:contacts:customers'} search={name} navigate={go}>{shown}</EntityLink>
  )
}
