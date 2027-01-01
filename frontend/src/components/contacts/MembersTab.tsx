import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import Link2 from 'lucide-react/dist/esm/icons/link-2.js'
import Pause from 'lucide-react/dist/esm/icons/pause.js'
import Play from 'lucide-react/dist/esm/icons/play.js'
import RefreshCw from 'lucide-react/dist/esm/icons/refresh-cw.js'
import Send from 'lucide-react/dist/esm/icons/send.js'
import Unlink from 'lucide-react/dist/esm/icons/unlink.js'
import UserX from 'lucide-react/dist/esm/icons/user-x.js'
import { useApp as useAppHook } from '../../AppContext.tsx'
import {
  changePortalMember, getPortalMemberHistory, getPortalMembers,
  type MemberCustomer, type PortalMember, type PortalMemberAction, type PortalMemberEvent, type PortalMemberFilter,
} from '../../api/portalMembersTransport.ts'
import { fmtDate, fmtDateTime24 } from '../../utils/formatters'
import { useDebouncedValue } from '../../utils/useDebouncedValue.ts'
import AppSelect from '../shared/AppSelect.tsx'
import EntityLink from '../shared/EntityLink.tsx'
import Modal from '../shared/Modal'
import SearchInput from '../shared/SearchInput'
import Sentences from '../shared/Sentences.tsx'
import { useConfirmDialog } from '../shared/useConfirmDialog.tsx'

// Contacts > Members: the people who signed in on the website, and what staff decide about them. The Worker proposes a customer only when
// the phone numbers are the same; if they differ, staff correct the customer's phone number first.

type TranslateFn = (key: string) => string | undefined
type AppValue = {
  getPermissionTier: (key: string) => string
  can: (key: string, action: string) => boolean
  navigateTo: (page: string, anchor?: string) => void
}
const useApp = useAppHook as unknown as () => AppValue

const FILTERS: Array<[PortalMemberFilter, string]> = [
  ['all', 'all'], ['unlinked', 'members_not_linked'], ['linked', 'members_linked'], ['paused', 'members_paused'], ['closed', 'members_closed'],
]
const ACTIONS: Record<PortalMemberAction, { label: string; confirm: string; icon: typeof Link2; danger?: boolean }> = {
  link: { label: 'members_link', confirm: 'members_link_confirm', icon: Link2 },
  unlink: { label: 'members_unlink', confirm: 'members_unlink_confirm', icon: Unlink },
  pause: { label: 'members_pause', confirm: 'members_pause_confirm', icon: Pause },
  resume: { label: 'members_resume', confirm: 'members_resume_confirm', icon: Play },
  new_telegram: { label: 'members_new_telegram', confirm: 'members_new_telegram_confirm', icon: Send },
  close: { label: 'members_close', confirm: 'members_close_confirm', icon: UserX, danger: true },
}

function actionsFor(member: PortalMember): PortalMemberAction[] {
  if (member.status === 'closed') return []
  return [
    ...(member.customer ? ['unlink' as const] : []),
    member.status === 'suspended' ? 'resume' : 'pause',
    ...(member.phoneProvedAt ? ['new_telegram' as const] : []),
    'close',
  ]
}

const customerLabel = (customer: MemberCustomer) => [customer.name, customer.number].filter(Boolean).join(' · ')

function StateChip({ member, t }: { member: PortalMember; t: TranslateFn }) {
  if (member.status === 'active') return null
  const paused = member.status === 'suspended'
  return (
    <span className={`shrink-0 rounded px-1.5 py-0.5 text-xs font-medium ${paused ? 'bg-amber-100 text-amber-900 dark:bg-amber-900/40 dark:text-amber-200' : 'bg-gray-200 text-gray-700 dark:bg-zinc-700 dark:text-gray-200'}`}>
      {t(paused ? 'members_paused' : 'members_closed')}
    </span>
  )
}

export default function MembersTab({ t, notify }: { t: TranslateFn; notify: (message: string, tone?: string) => void }) {
  const { getPermissionTier, can, navigateTo } = useApp()
  const mayAct = getPermissionTier('contacts') === 'full' && can('contacts', 'edit')
  const { askToConfirm, confirmDialog } = useConfirmDialog(t as (key: string) => string | undefined)
  const [filter, setFilter] = useState<PortalMemberFilter>('all')
  const [search, setSearch] = useState('')
  const settledSearch = useDebouncedValue(search.trim(), 250)
  const [list, setList] = useState<{ items: PortalMember[]; page: number; more: boolean } | null>(null)
  const [failed, setFailed] = useState(false)
  const [openId, setOpenId] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const newest = useRef(0)

  const load = useCallback(async (page: number) => {
    const mine = newest.current += 1
    setFailed(false)
    try {
      const answer = await getPortalMembers(filter, settledSearch, page)
      if (mine !== newest.current) return
      setList((before) => ({ items: page > 1 && before ? [...before.items, ...answer.items] : answer.items, page, more: answer.more }))
    } catch {
      if (mine === newest.current) setFailed(true)
    }
  }, [filter, settledSearch])

  useEffect(() => { void load(1); return () => { newest.current += 1 } }, [load])

  const run = async (member: PortalMember, action: PortalMemberAction, customer?: MemberCustomer, note = ''): Promise<void> => {
    const { label, confirm, danger } = ACTIONS[action]
    const linked = customer ?? (action === 'unlink' ? member.customer : null)
    const phone = (action === 'new_telegram' && member.customer?.phone) || member.phone
    const agreed = await askToConfirm({
      title: t(label),
      message: <Sentences text={t(confirm) || ''} />,
      items: [
        { label: t('membership_short'), value: member.name },
        ...(phone ? [{ label: t('phone'), value: phone }] : []),
        ...(linked ? [{ label: t('customer'), value: customerLabel(linked) }] : []),
      ],
      confirmLabel: t(label),
      danger,
    })
    if (!agreed) return
    setBusy(true)
    try {
      const { member: after } = await changePortalMember(member, action, { customerId: customer?.id, note })
      setList((before) => before && { ...before, items: before.items.map((each) => (each.id === after.id ? after : each)) })
    } catch (error) {
      const { status, code } = (error ?? {}) as { status?: unknown; code?: unknown }
      notify(t(code === 'member_phone_taken' ? 'members_phone_taken' : status === 409 ? 'members_changed' : 'members_failed') || '', 'error')
      await load(1) // a lost answer can hide a change that was made
    } finally {
      setBusy(false)
    }
  }

  const open = list?.items.find((member) => member.id === openId)
  const linkButton = (member: PortalMember, customer: MemberCustomer, note?: string) => (
    <button type="button" className="btn-secondary inline-flex min-h-11 shrink-0 items-center gap-1.5" disabled={busy} onClick={() => { void run(member, 'link', customer, note) }}>
      <Link2 className="h-4 w-4" aria-hidden="true" />{t('members_link')}
    </button>
  )
  const customerLink = (customer: MemberCustomer) => (
    <EntityLink page="contacts" anchor="hub:contacts:customers" search={customer.number || customer.name || ''} navigate={navigateTo}>{customerLabel(customer)}</EntityLink>
  )

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <SearchInput id="members-search" value={search} onChange={setSearch} placeholder={t('members_search')} />
        <AppSelect id="members-filter" className="w-36 shrink-0" buttonClassName="min-h-10" ariaLabel={t('filters')} value={filter} options={FILTERS.map(([value, key]) => ({ value, label: t(key) || value }))} onChange={(value) => setFilter(value as PortalMemberFilter)} />
      </div>
      {failed ? (
        <div role="alert" className="ui-error flex items-center gap-2">
          <span className="min-w-0 flex-1"><Sentences text={t('members_not_loaded') || ''} /></span>
          <button type="button" className="btn-secondary min-h-11 min-w-11" aria-label={t('retry')} title={t('retry')} onClick={() => { void load(1) }}><RefreshCw className="h-4 w-4" aria-hidden="true" /></button>
        </div>
      ) : null}
      {list && !list.items.length ? <p className="py-6 text-center text-sm text-gray-600 dark:text-gray-300">{t(settledSearch || filter !== 'all' ? 'no_results' : 'members_none')}</p> : null}
      {list?.items.length ? (
        <ul className="card divide-y divide-gray-200 dark:divide-zinc-700">
          {list.items.map((member) => (
            <li key={member.id} data-member-row={member.id} aria-current={openId === member.id ? 'true' : undefined} className="flex items-center gap-2 px-3">
              <button type="button" className="grid min-h-14 min-w-0 flex-1 gap-x-4 py-2 text-left text-sm md:grid-cols-[minmax(0,2fr)_9rem_minmax(0,2fr)_7rem] md:items-center beside:grid-cols-[minmax(0,2fr)_7rem]" onClick={() => setOpenId(member.id)}>
                <span className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 break-words font-medium text-gray-900 dark:text-gray-100">{member.name}</span>
                  <StateChip member={member} t={t} />
                </span>
                <span className="tabular-nums text-gray-700 dark:text-gray-200">{member.phone}</span>
                <span className="beside:hidden min-w-0 break-words text-gray-600 dark:text-gray-300">{member.customer ? customerLabel(member.customer) : null}</span>
                <span className="beside:hidden hidden text-gray-600 dark:text-gray-300 md:block">{fmtDate(member.lastSeenAt)}</span>
              </button>
              {mayAct && member.suggestions.length === 1 ? linkButton(member, member.suggestions[0]) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {list?.more ? <button type="button" className="btn-secondary min-h-11 w-full" onClick={() => { void load(list.page + 1) }}>{t('load_more')}</button> : null}
      {open ? (
        <MemberDetail key={`${open.id}-${open.version}`} member={open} t={t} busy={busy} mayAct={mayAct} customerLink={customerLink} linkButton={linkButton}
          onAction={(action, note) => { void run(open, action, undefined, note) }} onClose={() => setOpenId(null)} />
      ) : null}
      {confirmDialog}
    </div>
  )
}

function Row({ label, children }: { label?: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1.5">
      <dt className="shrink-0 text-gray-600 dark:text-gray-300">{label}</dt>
      <dd className="min-w-0 break-words text-right font-medium text-gray-900 dark:text-gray-100">{children}</dd>
    </div>
  )
}

function MemberDetail({ member, t, busy, mayAct, customerLink, linkButton, onAction, onClose }: {
  member: PortalMember
  t: TranslateFn
  busy: boolean
  mayAct: boolean
  customerLink: (customer: MemberCustomer) => ReactNode
  linkButton: (member: PortalMember, customer: MemberCustomer, note?: string) => ReactNode
  onAction: (action: PortalMemberAction, note: string) => void
  onClose: () => void
}) {
  const [record, setRecord] = useState<{ items: PortalMemberEvent[]; devices: number } | null>(null)
  const [note, setNote] = useState('')
  useEffect(() => {
    let gone = false
    getPortalMemberHistory(member.id).then((answer) => { if (!gone) setRecord(answer) }, () => {})
    return () => { gone = true }
  }, [member.id])

  return (
    <Modal title={<span className="flex items-center gap-2">{member.name}<StateChip member={member} t={t} /></span>} onClose={onClose} size="sm" beside unsavedChanges={{ dirty: note.trim() !== '' }}>
      <div className="space-y-3 text-sm">
        <dl className="beside-rows divide-y divide-gray-200 dark:divide-zinc-700">
          <Row label={t('members_code')}>{member.memberCode}</Row>
          {member.phone ? <Row label={t('phone')}>{member.phone}</Row> : null}
          {member.telegram && member.phoneProvedAt ? <Row label={t('members_phone_proved')}>{fmtDate(member.phoneProvedAt)}</Row> : null}
          <Row label={t('members_joined')}>{fmtDate(member.createdAt)}</Row>
          {member.lastSeenAt ? <Row label={t('last_seen')}>{fmtDate(member.lastSeenAt)}</Row> : null}
          {member.status === 'closed' ? null : <Row label={t('members_signs_in_with')}>{t(member.telegram ? 'telegram' : member.phoneProvedAt ? 'members_new_telegram' : 'password')}</Row>}
          {record ? <Row label={t('members_devices')}>{record.devices}</Row> : null}
          {member.customer ? <Row label={t('customer')}>{customerLink(member.customer)}</Row> : null}
          {member.suggestions.map((customer) => (
            <div key={customer.id} className="flex items-center justify-between gap-3 py-1.5">
              <span className="min-w-0 break-words">{customerLink(customer)}</span>
              {mayAct ? linkButton(member, customer, note) : null}
            </div>
          ))}
        </dl>
        {mayAct && member.status !== 'closed' ? (
          <>
            <input id="member-note" name="member_note" className="input" autoComplete="off" maxLength={500} aria-label={t('note')} placeholder={t('note')} value={note} onChange={(event) => setNote(event.target.value)} />
            <div className="grid grid-cols-2 gap-2">
              {actionsFor(member).map((action) => {
                const { icon: Icon, label, danger } = ACTIONS[action]
                return (
                  <button key={action} type="button" disabled={busy} onClick={() => onAction(action, note)} className={`${danger ? 'btn-danger' : 'btn-secondary'} inline-flex min-h-11 items-center justify-center gap-1.5`}>
                    <Icon className="h-4 w-4" aria-hidden="true" />{t(label)}
                  </button>
                )
              })}
            </div>
            {member.phoneProvedAt ? <p className="text-sm text-gray-600 dark:text-gray-300"><Sentences text={t('members_new_telegram_note')} /></p> : null}
          </>
        ) : null}
        {record?.items.length ? (
          <section>
            <h3 className="font-semibold text-gray-900 dark:text-gray-100">{t('history')}</h3>
            <ul className="divide-y divide-gray-200 dark:divide-zinc-700">
              {record.items.map((event) => (
                <li key={event.id} className="py-1.5">
                  <span className="font-medium text-gray-900 dark:text-gray-100">{[t(ACTIONS[event.action]?.label), event.customerAfter ?? event.customerBefore].filter(Boolean).join(': ')}</span>
                  <span className="block text-gray-600 dark:text-gray-300">{[fmtDateTime24(event.createdAt), event.userName, event.note].filter(Boolean).join(' · ')}</span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>
    </Modal>
  )
}
