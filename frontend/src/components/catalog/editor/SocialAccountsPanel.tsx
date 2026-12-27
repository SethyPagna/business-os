import ArrowDown from 'lucide-react/dist/esm/icons/arrow-down.js'
import ArrowUp from 'lucide-react/dist/esm/icons/arrow-up.js'
import Eye from 'lucide-react/dist/esm/icons/eye.js'
import EyeOff from 'lucide-react/dist/esm/icons/eye-off.js'
import MoreHorizontal from 'lucide-react/dist/esm/icons/more-horizontal.js'
import Plus from 'lucide-react/dist/esm/icons/plus.js'
import Trash2 from 'lucide-react/dist/esm/icons/trash-2.js'
import { useEffect, useState } from 'react'
import InfoHint from '../../shared/InfoHint'
import LazyPortalMenu from '../../shared/LazyPortalMenu'
import { resolveSocialDisplay } from '../../../utils/socialHandles.ts'
import { PORTAL_SOCIAL_ICONS } from '../PortalSocialRow.tsx'
import {
  ACCOUNT_APPS, cleanAccountLink, MAX_ACCOUNT_NAME_LENGTH, MAX_SOCIAL_ACCOUNTS, serializeSocialAccounts, SOCIAL_ACCOUNTS_KEY,
  type AccountApp, type AccountUse, type SocialAccount,
} from '../portalSocialAccounts.ts'
import { ACCOUNT_PROBLEM_TEXT, accountField, accountLinkElementId, accountProblems, addAccount, editorAccounts, moveAccount } from '../portalSocialAccountsDraft.ts'
import EditorIconButton from './EditorIconButton.tsx'
import type { EditorText } from './editorText.ts'
import './accounts-panel.css'

type SocialAccountsPanelProps = {
  ed: EditorText
  language: string
  draft: Record<string, unknown>
  setDraft: (key: string, value: string) => void
  /** The sentence of a refused save for one field, '' when it is not the one. */
  failedField: (field: string) => string
}

const ROW_BUTTON = 'inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-slate-600 hover:bg-slate-100 aria-disabled:opacity-30 dark:text-slate-300 dark:hover:bg-slate-800 [@media(pointer:fine)]:h-9 [@media(pointer:fine)]:w-9'

const appNames = (ed: EditorText): Record<AccountApp, string> => ({
  website: ed('web_editor_website', 'Website', 'គេហទំព័រ'),
  facebook: ed('web_editor_facebook', 'Facebook', 'Facebook'),
  instagram: ed('web_editor_instagram', 'Instagram', 'Instagram'),
  tiktok: 'TikTok',
  telegram: ed('web_editor_telegram', 'Telegram', 'Telegram'),
  phone: ed('web_editor_call', 'Call', 'ហៅទូរស័ព្ទ'),
  messenger: ed('web_editor_messenger', 'Messenger', 'Messenger'),
  whatsapp: 'WhatsApp',
})

/** The accounts of the website: the pages to look at and the ways to chat or call, each a list with any number per app. */
export default function SocialAccountsPanel({ ed, language, draft, setDraft, failedField }: SocialAccountsPanelProps) {
  const { rev, items } = editorAccounts(draft)
  const problems = accountProblems(items)
  const names = appNames(ed)
  // A sentence waits until the person has left the field; a refused save shows it at once.
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set())
  const [focusId, setFocusId] = useState<string | null>(null)
  useEffect(() => {
    if (!focusId) return
    // A phone has the arrows in the "More" menu; there the row's own button takes the focus back.
    const wanted = document.getElementById(focusId)
    const seen = wanted?.offsetParent ? wanted : document.getElementById(focusId.replace(/^portal-account-(?:up|down)-/, 'portal-account-more-'))
    seen?.focus()
    setFocusId(null)
  }, [focusId])

  const save = (next: readonly SocialAccount[]) => setDraft(SOCIAL_ACCOUNTS_KEY, serializeSocialAccounts({ rev, items: [...next] }))
  const change = (id: string, patch: Partial<SocialAccount>) => save(items.map((item) => (item.id === id ? { ...item, ...patch } : item)))
  const add = (use: AccountUse, app: AccountApp) => {
    const id = crypto.randomUUID().slice(0, 8)
    save(addAccount(items, use, app, id))
    setFocusId(accountLinkElementId(id))
  }
  const remove = (item: SocialAccount) => {
    save(items.filter((other) => other !== item))
    setFocusId(`portal-account-add-${item.use}`)
  }
  const move = (item: SocialAccount, step: -1 | 1, buttonId: string) => {
    save(moveAccount(items, item.id, step))
    setFocusId(buttonId)
  }
  const toggle = (item: SocialAccount) => {
    const { hidden, ...shown } = item
    save(items.map((other) => (other === item ? (hidden ? shown : { ...shown, hidden: true }) : other)))
  }
  const leaveLink = (item: SocialAccount) => {
    setLeft((ids) => new Set(ids).add(item.id))
    const { link } = cleanAccountLink(item.use, item.app, item.link)
    if (link && link !== item.link) change(item.id, { link })
  }

  const full = items.length >= MAX_SOCIAL_ACCOUNTS
  const lists: ReadonlyArray<{ use: AccountUse; title: string }> = [
    { use: 'page', title: ed('web_editor_accounts_pages', 'Pages', 'ទំព័រ') },
    { use: 'chat', title: ed('web_editor_accounts_chat', 'Chat and call', 'ឆាត និងហៅ') },
  ]
  const shopPhone = String(draft.business_phone ?? '').trim()

  const row = (item: SocialAccount, position: number, own: readonly SocialAccount[]) => {
    const Icon = PORTAL_SOCIAL_ICONS[item.app]
    const app = names[item.app]
    const linkId = accountLinkElementId(item.id)
    const problem = problems.get(item.id)
    const sentence = failedField(accountField(item.id)) || (problem && left.has(item.id) ? ed(...ACCOUNT_PROBLEM_TEXT[problem]) : '')
    const seen = resolveSocialDisplay({ platform: item.app, href: cleanAccountLink(item.use, item.app, item.link).link ?? '', language })
    const sameApp = own.filter((other) => other.app === item.app)
    const needsName = !item.name && !problem && !item.hidden && sameApp.length > 1 && seen.kind === 'platform'
    const nameLabel = ed('web_editor_account_name', 'Name', 'ឈ្មោះ')
    const linkLabel = item.app === 'phone' || item.app === 'whatsapp'
      ? ed('web_editor_account_number', 'Number', 'លេខទូរស័ព្ទ')
      : ed('web_editor_account_link', 'Link or name', 'តំណ ឬឈ្មោះ')
    const actions = {
      up: { label: ed('web_editor_account_up', 'Move up', 'ឡើងលើ'), icon: ArrowUp, off: position === 0, run: () => move(item, -1, `portal-account-up-${item.id}`) },
      down: { label: ed('web_editor_account_down', 'Move down', 'ចុះក្រោម'), icon: ArrowDown, off: position === own.length - 1, run: () => move(item, 1, `portal-account-down-${item.id}`) },
      remove: { label: ed('web_editor_account_remove', 'Remove', 'លុប'), icon: Trash2, off: false, run: () => remove(item) },
    }
    const inline = (key: keyof typeof actions) => (
      <EditorIconButton id={`portal-account-${key}-${item.id}`} icon={actions[key].icon} label={`${actions[key].label}: ${app}`} aria-disabled={actions[key].off || undefined} className={ROW_BUTTON} onClick={() => { if (!actions[key].off) actions[key].run() }} />
    )
    return (
      <li key={item.id} className="portal-account-row" data-portal-account={item.app}>
        <span className="portal-account-app" title={app}>
          <Icon className={`h-5 w-5 shrink-0 ${item.hidden ? 'text-slate-400' : 'text-slate-700 dark:text-slate-200'}`} />
          <span className="portal-account-app-name truncate text-sm text-slate-700">{app}</span>
        </span>
        <input
          className={`input portal-account-name ${item.hidden ? 'opacity-60' : ''}`}
          aria-label={`${nameLabel}: ${app}`}
          placeholder={seen.kind === 'platform' ? nameLabel : seen.visibleText}
          maxLength={MAX_ACCOUNT_NAME_LENGTH}
          autoComplete="off"
          value={item.name}
          onChange={(event) => change(item.id, { name: event.target.value })}
        />
        <span className="portal-account-link">
          <input
            id={linkId}
            className={`input ${item.hidden ? 'opacity-60' : ''}`}
            aria-label={`${linkLabel}: ${app}`}
            aria-required="true"
            aria-invalid={sentence ? true : undefined}
            aria-describedby={sentence ? `${linkId}-error` : undefined}
            placeholder={linkLabel}
            inputMode={item.app === 'phone' || item.app === 'whatsapp' ? 'tel' : 'url'}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            value={item.link}
            onChange={(event) => change(item.id, { link: event.target.value })}
            onBlur={() => leaveLink(item)}
          />
          {item.link ? null : <span aria-hidden="true" className="portal-account-needed">*</span>}
        </span>
        <span className="portal-account-actions">
          <span className="portal-account-wide">{inline('up')}{inline('down')}</span>
          <EditorIconButton
            icon={item.hidden ? EyeOff : Eye}
            label={`${item.hidden ? ed('web_editor_account_show', 'Show', 'បង្ហាញ') : ed('web_editor_account_hide', 'Hide', 'លាក់')}: ${app}`}
            className={ROW_BUTTON}
            onClick={() => toggle(item)}
          />
          <span className="portal-account-wide">{inline('remove')}</span>
          <span className="portal-account-narrow">
            <LazyPortalMenu
              align="right"
              trigger={<EditorIconButton id={`portal-account-more-${item.id}`} icon={MoreHorizontal} label={`${ed('web_editor_account_more', 'More', 'ច្រើនទៀត')}: ${app}`} className={ROW_BUTTON} />}
              items={(['up', 'down', 'remove'] as const).map((key) => {
                const Action = actions[key].icon
                return { label: actions[key].label, icon: <Action className="h-4 w-4" />, disabled: actions[key].off, color: key === 'remove' ? 'red' : 'gray', onClick: actions[key].run }
              })}
            />
          </span>
        </span>
        {sentence || needsName ? (
          <p id={`${linkId}-error`} role={sentence ? 'alert' : undefined} className={`portal-account-note ${sentence ? 'ui-error-field' : 'text-xs text-amber-800 dark:text-amber-300'}`}>
            {sentence || ed('web_editor_account_needs_name', 'Type a name, so visitors know which one this is.', 'សូមវាយឈ្មោះ ដើម្បីឱ្យភ្ញៀវដឹងថាមួយណា។')}
          </p>
        ) : null}
      </li>
    )
  }

  return (
    <>
      {lists.map(({ use, title }) => {
        const own = items.filter((item) => item.use === use)
        return (
          <div key={use} className="portal-accounts min-w-0 rounded-xl border border-slate-200 bg-white px-3 py-2" data-testid={`portal-accounts-${use}`}>
            <div className="flex min-h-11 items-center gap-1.5">
              <h3 className="text-base font-semibold text-slate-900">{title}</h3>
              <InfoHint
                label={title}
                text={ed('web_editor_accounts_hint', 'Several accounts of one app become one line on the website. It opens a small list of their names.', 'គណនីច្រើនរបស់កម្មវិធីមួយ បង្ហាញជាជួរតែមួយលើគេហទំព័រ។ ចុចវា ដើម្បីបើកបញ្ជីឈ្មោះ។')}
              />
              <span className="ml-auto">
                <LazyPortalMenu
                  align="right"
                  trigger={(
                    <button id={`portal-account-add-${use}`} type="button" className="btn-secondary inline-flex min-h-11 items-center gap-1.5 px-3 py-1 text-sm [@media(pointer:fine)]:min-h-9" disabled={full} title={full ? ed(...ACCOUNT_PROBLEM_TEXT.too_many) : undefined}>
                      <Plus className="h-4 w-4" aria-hidden />
                      {ed('web_editor_account_add', 'Add', 'បន្ថែម')}
                    </button>
                  )}
                  items={ACCOUNT_APPS[use].map((app) => {
                    const Icon = PORTAL_SOCIAL_ICONS[app]
                    return { label: names[app], icon: <Icon className="h-4 w-4" />, onClick: () => add(use, app) }
                  })}
                />
              </span>
            </div>
            {use === 'chat' && shopPhone && draft.customer_portal_show_phone ? (
              <p className="flex min-h-9 items-center gap-2 text-sm text-slate-600">
                <PORTAL_SOCIAL_ICONS.phone className="h-5 w-5 shrink-0" />
                <span translate="no">{shopPhone}</span>
                <span className="text-slate-500">{ed('web_editor_account_shop_phone', 'Shop phone', 'ទូរស័ព្ទហាង')}</span>
              </p>
            ) : null}
            {own.length ? <ul className="divide-y divide-slate-100 dark:divide-slate-800">{own.map(row)}</ul> : null}
          </div>
        )
      })}
    </>
  )
}
