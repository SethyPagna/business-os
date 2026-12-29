// The receipt, customer and product of a report row, as links to their records. Without the right to the other page the value
// stays plain text. A press belongs to the link alone: the row never opens with it.
import { useContext, type ReactNode } from 'react'
import { useApp as useAppHook } from '../../../AppContext.tsx'
import CopyableId from '../../shared/CopyableId.tsx'
import EntityLink, { type EntityNavigate } from '../../shared/EntityLink.tsx'
import { saleLinkTarget } from '../salesFocus.ts'
import { ReportSlotsContext } from './reportSlots.ts'

const useApp = useAppHook as unknown as () => {
  t: (key: string) => string
  can?: (section: string, action: string) => boolean
  canAccessPage?: (page: string) => boolean
  navigateTo?: EntityNavigate
}

const LINK = '-my-2 inline-block py-2'

// An open report panel holds a history step and takes it back as it goes, which would undo the move. Asking the panels to
// close as for Back, with the step already unmarked, leaves nothing to take back.
function dropPanelHistory(): void {
  const state = window.history.state as Record<string, unknown> | null
  if (!state?.__businessOsFold) return
  window.history.replaceState({ ...state, __businessOsFold: false }, '')
  window.dispatchEvent(new Event('popstate'))
}

/** `onLeave` closes a window the link stands in; a report preview gives its own through ReportSlotsContext. */
function useGo(onLeave?: () => void): EntityNavigate | undefined {
  const { navigateTo } = useApp()
  const { leave } = useContext(ReportSlotsContext)
  if (!navigateTo) return undefined
  return (page, anchor) => {
    onLeave?.()
    leave?.()
    dropPanelHistory()
    navigateTo(page, anchor)
  }
}

// A press with a modifier key opens a new tab and must not reach the row either.
const alone = (link: ReactNode) => <span onClick={(event) => event.stopPropagation()}>{link}</span>

export function ReceiptLink({ saleId, receipt }: { saleId?: unknown; receipt: string }) {
  const { t, can } = useApp()
  const go = useGo()
  const word = (key: string, fallback: string) => { const value = t(key); return value && value !== key ? value : fallback }
  const text = receipt.trim()
  if (!text) return <>—</>
  if (!go || !can?.('sales', 'view')) {
    return <CopyableId value={text} copyLabel={word('copy_receipt_number', 'Copy receipt number')} copiedLabel={word('copied', 'Copied')} className="whitespace-nowrap font-mono" />
  }
  return alone(
    <EntityLink page="sales" anchor="hub:sales:sales" {...saleLinkTarget(saleId, text)} navigate={go} className={`${LINK} whitespace-nowrap font-mono`}>
      <span data-copy-value={text} data-copy-success={word('copied', 'Copied')}>{text}</span>
    </EntityLink>,
  )
}

/** A General customer has no record: the reports send it without a name. `id` null: the name on the sale belongs to no record, so there is nothing to open. */
export function CustomerLink({ id, name, general }: { id?: number | null; name: string; general: string }) {
  const { canAccessPage } = useApp()
  const go = useGo()
  const text = name.trim()
  if (!text || id === null || !go || !canAccessPage?.('contacts')) return <>{text || general}</>
  return alone(<EntityLink page="contacts" anchor="hub:contacts:customers" search={text} focus={id ? { customerId: id } : undefined} navigate={go} className={LINK}>{text}</EntityLink>)
}

export function ProductLink({ name, onLeave }: { name: string; onLeave?: () => void }) {
  const { canAccessPage } = useApp()
  const go = useGo(onLeave)
  const text = name.trim()
  if (!text || !go || !canAccessPage?.('products')) return <>{text || '—'}</>
  return alone(<EntityLink page="products" anchor="hub:products:products" search={text} navigate={go} className={LINK}>{text}</EntityLink>)
}
