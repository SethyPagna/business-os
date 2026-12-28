// The Website Editor's side of the accounts list (the rule and the stored shape are in portalSocialAccounts.ts): opening the older one-account
// fields as a list, adding, moving, checking, the preview, and joining two people's changes. Pure, so the unit tests load it directly.
import { deriveInstagramLink, deriveMessengerLink, deriveTelegramLink } from '../../utils/socialLinks.ts'
import { isDefaultSocialLabel } from '../../utils/socialHandles.ts'
import {
  checkSocialAccounts, cleanAccountLink, cleanAccountName, OLD_ACCOUNT_FIELDS, OLD_ACCOUNT_KEYS, oldFieldIsShown, oldFieldsOf, oldFieldsText, parseSocialAccounts,
  serializeSocialAccounts, SOCIAL_ACCOUNTS_KEY, withOldFieldAccounts,
  type AccountApp, type AccountProblem, type AccountUse, type OldAccountField, type SocialAccount, type SocialAccountList,
} from './portalSocialAccounts.ts'

type Draft = Record<string, unknown>
export const SOCIAL_ACCOUNTS_CHANGED = 'social_accounts_changed'

/** The list and the older fields that follow it: they are sent together, and only when the person changed an account. */
export const isSocialAccountSetting = (key: string): boolean => key === SOCIAL_ACCOUNTS_KEY || OLD_ACCOUNT_KEYS.has(key)
/** The name a refused account goes by in the editor's "which field" message. */
export const accountField = (id: string): string => `social_account:${id}`
export const isAccountField = (field: string | undefined): boolean => !!field?.startsWith(accountField(''))
export const accountLinkElementId = (id: string): string => `portal-account-link-${id}`

/** Why an account cannot be saved: the word's key, English, Khmer. */
export const ACCOUNT_PROBLEM_TEXT: Readonly<Record<AccountProblem, readonly [key: `web_editor_${string}`, en: string, km: string]>> = {
  link_missing: ['web_editor_account_link_missing', 'Type the link, name or number.', 'សូមវាយតំណ ឈ្មោះ ឬលេខ។'],
  link_https: ['web_editor_account_link_https', 'The link must start with https://.', 'តំណត្រូវចាប់ផ្ដើមដោយ https://។'],
  link_app: ['web_editor_account_link_app', 'This link or name does not belong to this app.', 'តំណ ឬឈ្មោះនេះមិនមែនរបស់កម្មវិធីនេះទេ។'],
  link_long: ['web_editor_account_link_long', 'The link has more than 500 characters.', 'តំណមានលើស 500 តួអក្សរ។'],
  phone: ['web_editor_account_phone', 'Type one phone number, 6 to 15 digits.', 'សូមវាយលេខទូរស័ព្ទមួយ ពី 6 ដល់ 15 ខ្ទង់។'],
  name_long: ['web_editor_account_name_long', 'The name has more than 60 characters.', 'ឈ្មោះមានលើស 60 តួអក្សរ។'],
  twice: ['web_editor_account_twice', 'This account is already in the list.', 'គណនីនេះមានក្នុងបញ្ជីរួចហើយ។'],
  too_many: ['web_editor_account_too_many', 'The website can have at most 40 accounts.', 'គេហទំព័រអាចមានគណនីច្រើនបំផុត 40។'],
  shape: ['web_editor_account_shape', 'This account could not be read. Remove it and add it again.', 'មិនអាចអានគណនីនេះបានទេ។ សូមលុប រួចបន្ថែមម្ដងទៀត។'],
}

/** Accounts of one app stand together, as the website shows them. */
function grouped(items: readonly SocialAccount[]): SocialAccount[] {
  const groups = new Map<string, SocialAccount[]>()
  for (const item of items) groups.set(`${item.use}|${item.app}`, [...(groups.get(`${item.use}|${item.app}`) ?? []), item])
  return [...groups.values()].flat()
}

// An empty chat field was never empty on the website: it followed the page of the same account. The list says it out loud.
function linkFromPage(field: OldAccountField, draft: Draft): string {
  const page = OLD_ACCOUNT_FIELDS.find((other) => other.use === 'page' && other.app === (field.app === 'messenger' ? 'facebook' : field.app))
  if (field.use !== 'chat' || !page || !oldFieldIsShown(page, (key) => draft[key])) return ''
  const link = cleanAccountLink('page', page.app, draft[page.link]).link ?? ''
  if (field.app === 'messenger') return deriveMessengerLink(link)
  return field.app === 'telegram' ? deriveTelegramLink(link) : deriveInstagramLink(link)
}

/** A shop that never saved a list: its older fields as one, showing exactly what the website shows today. */
export function accountsFromOldFields(draft: Draft): SocialAccount[] {
  const items: SocialAccount[] = []
  for (const field of OLD_ACCOUNT_FIELDS) {
    const shown = oldFieldIsShown(field, (key) => draft[key])
    const typed = String(draft[field.link] ?? '').trim()
    const isShopPhone = field.app === 'phone' && (!typed || typed === String(draft.business_phone ?? '').trim())
    // The shop's own phone is shown by its own switch and follows the shop's settings: as an account it would be a second, fixed copy.
    if (isShopPhone && (!shown || oldFieldIsShown({ ...field, show: 'customer_portal_show_phone', shownByDefault: true }, (key) => draft[key]))) continue
    const raw = typed || (isShopPhone ? String(draft.business_phone ?? '').trim() : shown ? linkFromPage(field, draft) : '')
    if (!raw) continue
    const label = cleanAccountName(draft[field.label])
    items.push({
      id: `${field.use}-${field.app}`,
      use: field.use,
      app: field.app,
      name: isDefaultSocialLabel(field.app, label) ? '' : label,
      link: cleanAccountLink(field.use, field.app, raw).link ?? raw,
      ...(shown ? {} : { hidden: true as const }),
    })
  }
  return items
}

/** The list the editor shows for a draft: the stored one, else the older fields. */
export function editorAccounts(draft: Draft): SocialAccountList {
  const list = parseSocialAccounts(draft[SOCIAL_ACCOUNTS_KEY]) ?? { rev: 0, items: accountsFromOldFields(draft) }
  return { rev: list.rev, items: grouped(list.items) }
}

/** After a load: the list with what an older version changed meanwhile, as the website shows it (withOldFieldAccounts). */
export function loadedAccountsText(draft: Draft): string {
  const list = parseSocialAccounts(draft[SOCIAL_ACCOUNTS_KEY])
  return list ? serializeSocialAccounts({ rev: list.rev, items: withOldFieldAccounts(list.items, (key) => draft[key]) }) : ''
}

/** The published accounts (config.socialAccounts) as a draft value. Hidden ones are not in it: the staff read brings those. */
export function publishedAccountsText(published: unknown): string {
  return Array.isArray(published) ? serializeSocialAccounts({ rev: 0, items: published as SocialAccount[] }) : ''
}

/** What the preview draws: the shown accounts whose link is complete. Undefined while the shop has no list. */
export function previewAccounts(draft: Draft): SocialAccount[] | undefined {
  const list = parseSocialAccounts(draft[SOCIAL_ACCOUNTS_KEY])
  return list?.items.flatMap((item) => {
    const { link } = cleanAccountLink(item.use, item.app, item.link)
    return link && !item.hidden ? [{ ...item, name: cleanAccountName(item.name), link }] : []
  })
}

/** A new account goes under the last one of its app, or at the end of its half. */
export function addAccount(items: readonly SocialAccount[], use: AccountUse, app: AccountApp, id: string): SocialAccount[] {
  return grouped([...items, { id, use, app, name: '', link: '' }])
}

/** One step up or down: inside its app, or, at the app's edge, the whole app past the next one. */
export function moveAccount(items: readonly SocialAccount[], id: string, step: -1 | 1): SocialAccount[] {
  const moved = items.find((item) => item.id === id)
  if (!moved) return [...items]
  const own = items.filter((item) => item.use === moved.use)
  const at = own.indexOf(moved)
  const neighbour = own[at + step]
  if (!neighbour) return [...items]
  let next = own.filter((item) => item !== moved)
  if (neighbour.app === moved.app) next.splice(at + step, 0, moved)
  else {
    const app = own.filter((item) => item.app === moved.app)
    const other = own.filter((item) => item.app === neighbour.app)
    next = own.filter((item) => item.app !== moved.app)
    const place = next.indexOf(step < 0 ? other[0] : other[other.length - 1]) + (step < 0 ? 0 : 1)
    next.splice(place, 0, ...app)
  }
  const rest = items.filter((item) => item.use !== moved.use)
  return moved.use === 'page' ? [...next, ...rest] : [...rest, ...next]
}

/** Every account that cannot be saved yet, by id. */
export function accountProblems(items: readonly SocialAccount[]): Map<string, AccountProblem> {
  const problems = new Map<string, AccountProblem>()
  const good: SocialAccount[] = []
  for (const item of items) {
    const alone = checkSocialAccounts([item])
    const beside = alone.ok ? checkSocialAccounts([...good, item]) : alone
    if (beside.ok) good.push(item)
    else problems.set(item.id, beside.problem)
  }
  return problems
}

type AccountsSave = { ok: true; list: SocialAccountList; values: Record<string, string> } | { ok: false; problem: AccountProblem; id: string }

/** The accounts as they were before the first unsaved edit, and the stored older fields beside them (oldFieldsText). */
export type OpenedAccounts = { items: readonly SocialAccount[]; from: string }

export function openedAccounts(draft: Draft, staff: Draft | null): OpenedAccounts {
  return { items: editorAccounts(draft).items, from: oldFieldsText((key) => staff?.[key]) }
}

/** What a save of the list sends: the list with the next number and what it was made from, and the older fields a server from before it reads. */
export function accountsSave(draft: Draft, { from }: Pick<OpenedAccounts, 'from'>): AccountsSave {
  const { rev, items } = editorAccounts(draft)
  const check = checkSocialAccounts(items)
  if (!check.ok) return { ok: false, problem: check.problem, id: items[check.position]?.id ?? '' }
  const list = { rev: rev + 1, items: check.items }
  return { ok: true, list, values: { ...oldFieldsOf(list.items), [SOCIAL_ACCOUNTS_KEY]: JSON.stringify({ ...list, from }) } }
}

/** The older fields as the draft holds them: their switches are true / false there. */
function draftValues(items: readonly SocialAccount[], list: string): Draft {
  const values: Draft = { ...oldFieldsOf(items), [SOCIAL_ACCOUNTS_KEY]: list }
  for (const field of OLD_ACCOUNT_FIELDS) values[field.show] = values[field.show] === 'true'
  return values
}

/**
 * What the editor holds after a save landed. Accounts and older fields equal to the stored ones (`staff`) were not written and keep the stored
 * number. `sentText` is the draft's list as it was sent: one edited since then keeps its edits.
 */
export function accountsAfterSave(sent: SocialAccountList, staff: Draft | null, sentText: unknown, draftNow: Draft): { staff: Draft; saved: Draft; draft: Draft } {
  const before = parseSocialAccounts(staff?.[SOCIAL_ACCOUNTS_KEY])
  const isStored = before && JSON.stringify(before.items) === JSON.stringify(sent.items) && Object.entries(oldFieldsOf(sent.items)).every(([key, value]) => staff?.[key] === value)
  const rev = isStored ? before.rev : sent.rev
  const text = serializeSocialAccounts({ rev, items: sent.items })
  const saved = draftValues(sent.items, text)
  return {
    staff: { ...oldFieldsOf(sent.items), [SOCIAL_ACCOUNTS_KEY]: text },
    saved,
    draft: draftNow[SOCIAL_ACCOUNTS_KEY] === sentText ? saved : { [SOCIAL_ACCOUNTS_KEY]: serializeSocialAccounts({ rev, items: editorAccounts(draftNow).items }) },
  }
}

const same = (a: SocialAccount, b: SocialAccount): boolean => a.name === b.name && a.link === b.link && !a.hidden === !b.hidden

/** The accounts both lists have stand in another order. */
function reordered(base: readonly SocialAccount[], items: readonly SocialAccount[]): boolean {
  const ids = (list: readonly SocialAccount[], other: readonly SocialAccount[]) => list.map((item) => item.id).filter((id) => other.some((item) => item.id === id)).join(' ')
  return ids(base, items) !== ids(items, base)
}

/** Both changed one account: each part is taken from the one who changed it; my change counts where both did. */
function mergeAccount(before: SocialAccount, my: SocialAccount, their: SocialAccount): SocialAccount {
  const { hidden } = !my.hidden === !before.hidden ? their : my
  return {
    id: their.id, use: their.use, app: their.app, name: my.name === before.name ? their.name : my.name, link: my.link === before.link ? their.link : my.link,
    ...(hidden ? { hidden: true as const } : {}),
  }
}

/**
 * Two people changed the list. `base` is what this editor opened, `mine` its draft, `theirs` what is stored now. New accounts of both are in,
 * a removed one is gone unless the other person changed it, and the order is theirs unless only I moved something.
 */
export function mergeAccounts(base: readonly SocialAccount[], mine: readonly SocialAccount[], theirs: readonly SocialAccount[]): SocialAccount[] {
  const find = (items: readonly SocialAccount[], id: string) => items.find((item) => item.id === id)
  const merged = new Map<string, SocialAccount>()
  const [first, second] = reordered(base, mine) && !reordered(base, theirs) ? [mine, theirs] : [theirs, mine]
  for (const { id } of [...first, ...second.filter((item) => !find(first, item.id))]) {
    const [before, my, their] = [find(base, id), find(mine, id), find(theirs, id)]
    const onlyOne = my ?? their
    const account = my && their ? (before ? mergeAccount(before, my, their) : their) : onlyOne && (!before || !same(before, onlyOne)) ? onlyOne : null
    if (!account) continue
    // Both have the same account: once, with the name one of them gave it, and hidden when one of them hid it.
    const link = cleanAccountLink(account.use, account.app, account.link).link?.toLowerCase()
    const key = link ? `${account.use}|${account.app}|${link}` : id
    const twin = merged.get(key)
    merged.set(key, twin ? { ...twin, name: twin.name || account.name, ...(twin.hidden || account.hidden ? { hidden: true as const } : {}) } : account)
  }
  return grouped([...merged.values()])
}

/**
 * The draft, and what it is made from now, after the server answered that the accounts changed meanwhile. `staff` are the stored settings with
 * the server's answer in them; `sent` is the list of the last save, whose answer may never have come: is that what is stored, then it is what
 * the draft was made from. A list that is stored no more (an older backup was restored) leaves nothing to join: mine stays whole.
 */
export function joinStoredAccounts(opened: OpenedAccounts, draft: Draft, staff: Draft, sent: readonly SocialAccount[] | null = null): { draft: Draft; opened: OpenedAccounts } {
  const mine = editorAccounts(draft)
  const stored = parseSocialAccounts(staff[SOCIAL_ACCOUNTS_KEY])
  const now = openedAccounts({ ...staff, [SOCIAL_ACCOUNTS_KEY]: loadedAccountsText(staff) }, staff)
  const base = sent && JSON.stringify(sent) === JSON.stringify(now.items) ? sent : opened.items
  const items = mine.rev > 0 && !stored ? mine.items : mergeAccounts(base, mine.items, now.items)
  return { draft: { [SOCIAL_ACCOUNTS_KEY]: serializeSocialAccounts({ rev: stored?.rev ?? 0, items }) }, opened: now }
}
