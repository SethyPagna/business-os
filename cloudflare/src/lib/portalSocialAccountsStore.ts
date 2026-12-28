// What the Worker does with the website's accounts: checks a save, and says what the public website may show.
import {
  checkSocialAccounts, cleanAccountLink, cleanAccountName, MAX_ACCOUNT_LINK_LENGTH, MAX_ACCOUNT_NAME_LENGTH, MAX_SOCIAL_ACCOUNTS, OLD_ACCOUNT_FIELDS,
  OLD_ACCOUNT_KEYS, oldFieldsOf, parseSocialAccounts, serializeSocialAccounts, SOCIAL_ACCOUNTS_KEY, storedAccountsText, withOldFieldAccounts,
  type AccountApp, type AccountProblem, type SocialAccount,
} from './portalSocialAccounts'

const APP_NAMES: Readonly<Record<AccountApp, string>> = {
  facebook: 'Facebook', instagram: 'Instagram', tiktok: 'TikTok', telegram: 'Telegram', website: 'Website', messenger: 'Messenger', whatsapp: 'WhatsApp', phone: 'Phone',
}

function problemSentence(problem: AccountProblem, app: string): string {
  switch (problem) {
    case 'link_missing': return 'Type the link, name or number.'
    case 'link_https': return 'The link must start with https://.'
    case 'link_app': return `This is not a ${app} link or name.`
    case 'link_long': return `The link can have at most ${MAX_ACCOUNT_LINK_LENGTH} characters.`
    case 'phone': return 'Type one phone number, 6 to 15 digits.'
    case 'name_long': return `The name can have at most ${MAX_ACCOUNT_NAME_LENGTH} characters.`
    case 'twice': return 'This account is already in the list.'
    case 'too_many': return `The website can have at most ${MAX_SOCIAL_ACCOUNTS} accounts.`
    default: return 'The list of accounts could not be read. Refresh the page.'
  }
}

export type SocialAccountsRefusal = {
  status: 400 | 409
  body: { error: string; code: string; problem?: AccountProblem; position?: number; conflict?: true; entity?: 'settings'; currentSettings?: Record<string, string> }
}
/** `values` are the rows to write; null when the sent list is the stored one. */
type SocialAccountsWrite = { values: Record<string, string> | null; refusal?: undefined } | { values?: undefined; refusal: SocialAccountsRefusal }

/** The rows a save of the list is checked against. */
export const ACCOUNT_ROW_KEYS: readonly string[] = [SOCIAL_ACCOUNTS_KEY, ...OLD_ACCOUNT_KEYS]
type ReadStored = (key: string) => string | undefined

/** Someone else saved the accounts after this copy was opened. What is stored goes back with the answer so the editor can put both together. */
export function accountsChangedRefusal(stored: ReadStored): SocialAccountsRefusal {
  return {
    status: 409,
    body: {
      error: 'The accounts were changed on another device.',
      code: 'social_accounts_changed',
      conflict: true,
      entity: 'settings',
      currentSettings: Object.fromEntries(ACCOUNT_ROW_KEYS.map((key) => [key, stored(key) ?? ''])),
    },
  }
}

/**
 * The rows one save of the list writes: the list itself and the older one-account fields that follow it. The page sends the number after the one
 * it opened, and what it opened (`from`): an older page or version changes that without the number. A server from before the list stores what it
 * is sent, so the number has to go up in what is sent, not here.
 */
export function planSocialAccountsWrite(sent: unknown, stored: ReadStored): SocialAccountsWrite {
  const storedList = stored(SOCIAL_ACCOUNTS_KEY)
  if (storedList !== undefined && sent === storedList) return { values: null }
  const list = readSentList(sent)
  const check = checkSocialAccounts(list?.items)
  if (!check.ok) {
    const app = APP_NAMES[(list?.items[check.position] as SocialAccount | undefined)?.app ?? 'website'] ?? ''
    const place = check.position >= 0 ? `Account ${check.position + 1}${app ? ` (${app})` : ''}: ` : ''
    return { refusal: { status: 400, body: { error: `${place}${problemSentence(check.problem, app)}`, code: 'invalid_social_account', problem: check.problem, position: check.position } } }
  }
  const current = parseSocialAccounts(storedList)
  const oldFields = oldFieldsOf(check.items)
  const isStored = current && JSON.stringify(current.items) === JSON.stringify(check.items) && Object.entries(oldFields).every(([key, value]) => stored(key) === value)
  if (isStored) return { values: null }
  const rev = (current?.rev ?? 0) + 1
  if (list?.rev !== rev || list.from !== storedAccountsText(stored)) return { refusal: accountsChangedRefusal(stored) }
  return { values: { ...oldFields, [SOCIAL_ACCOUNTS_KEY]: serializeSocialAccounts({ rev, items: check.items }) } }
}

function readSentList(sent: unknown): { rev: number; from: unknown; items: unknown[] } | null {
  try {
    const parsed = typeof sent === 'string' ? JSON.parse(sent) as { rev?: unknown; from?: unknown; items?: unknown } : null
    return parsed && Array.isArray(parsed.items) ? { rev: Number(parsed.rev) || 0, from: parsed.from, items: parsed.items } : null
  } catch {
    return null
  }
}

/**
 * A page from before the list still saves one account per app. `changed` are the older fields it wants to change. With a list stored that edit
 * has no sure place in it, so it is refused and nothing is overwritten; without one the fields are checked like the list.
 */
export function oldAccountFieldsRefusal(changed: Record<string, unknown>, listIsStored: boolean): SocialAccountsRefusal | null {
  if (listIsStored) {
    return { status: 400, body: { error: 'The website accounts are a list now. Refresh the page, then change them. / គណនីគេហទំព័រឥឡូវជាបញ្ជី។ សូមបើកទំព័រឡើងវិញ រួចកែ។', code: 'social_accounts_need_refresh' } }
  }
  for (const field of OLD_ACCOUNT_FIELDS) {
    const refuse = (problem: AccountProblem): SocialAccountsRefusal => ({
      status: 400,
      body: { error: `${APP_NAMES[field.app]}: ${problemSentence(problem, APP_NAMES[field.app])}`, code: 'invalid_social_account', problem, position: -1 },
    })
    const link = changed[field.link]
    if (link !== undefined && link !== null && String(link).trim()) {
      const { problem } = cleanAccountLink(field.use, field.app, link)
      if (problem) return refuse(problem)
    }
    const label = changed[field.label]
    if (label === undefined || label === null) continue
    if (typeof label !== 'string') return refuse('shape')
    if (Array.from(cleanAccountName(label)).length > MAX_ACCOUNT_NAME_LENGTH) return refuse('name_long')
  }
  return null
}

export const isOldAccountKey = (key: string): boolean => OLD_ACCOUNT_KEYS.has(key)

type PublishedAccount = Pick<SocialAccount, 'id' | 'use' | 'app' | 'name' | 'link'>

/** What visitors may see of the stored list: hidden accounts never leave the server. Null while the shop has no list. */
export function publishSocialAccounts(settings: Record<string, string>): { accounts: PublishedAccount[]; oldFields: Record<string, string> } | null {
  const stored = parseSocialAccounts(settings[SOCIAL_ACCOUNTS_KEY])
  if (!stored) return null
  const shown = withOldFieldAccounts(stored.items, (key) => settings[key]).flatMap((item) => {
    const { link } = cleanAccountLink(item.use, item.app, item.link)
    return link && !item.hidden ? [{ ...item, link }] : []
  })
  return { accounts: shown.map(({ id, use, app, name, link }) => ({ id, use, app, name, link })), oldFields: oldFieldsOf(shown) }
}

/** Every contact value the editor can switch off, beside its switch. The accounts list has its own (`hidden`). */
const SWITCHED_CONTACT_VALUES: ReadonlyArray<{ link: string; label?: string; show: string; shownByDefault: boolean }> = [
  ...OLD_ACCOUNT_FIELDS,
  { link: 'customer_portal_address_link', show: 'customer_portal_show_address', shownByDefault: true },
  { link: 'customer_portal_google_maps_embed', show: 'customer_portal_show_google_map', shownByDefault: true },
]
// As the public config reads its switches (routes/portal.ts normalizeBoolean): a stored blank is off.
const isOn = (stored: string | undefined, shownByDefault: boolean): boolean => (stored == null ? shownByDefault : ['1', 'true', 'yes', 'on'].includes(stored.trim().toLowerCase()))

/** The settings the public answer is built from: a contact value that is switched off never leaves the server, nor does its name. */
export function withoutHiddenContactValues(settings: Record<string, string>): Record<string, string> {
  const shown = { ...settings }
  for (const { link, label, show, shownByDefault } of SWITCHED_CONTACT_VALUES) {
    if (isOn(settings[show], shownByDefault)) continue
    delete shown[link]
    if (label) delete shown[label]
  }
  return shown
}

/**
 * The other side of it: a page from before that which could not read the staff settings shows a hidden value as empty and sends it back so. Such
 * a blank is no clear unless the save names it as one (`clearKeys`): the stored value and its name are put back into `body`.
 */
export async function keepHiddenContactValues(body: Record<string, unknown>, stored: (key: string) => string | undefined, readSwitches: (keys: string[]) => Promise<(key: string) => string | undefined>): Promise<void> {
  const cleared = new Set(Array.isArray(body.clearKeys) ? body.clearKeys : [])
  const blanked = SWITCHED_CONTACT_VALUES.filter(({ link }) => link in body && !String(body[link] ?? '').trim() && !cleared.has(link) && stored(link))
  if (!blanked.length) return
  const switches = await readSwitches(blanked.map(({ show }) => show))
  for (const { link, label, show, shownByDefault } of blanked) {
    if (isOn(switches(show), shownByDefault)) continue
    body[link] = stored(link)
    if (label && label in body) body[label] = stored(label) ?? ''
  }
}

const RUNS_CODE =/^(?:javascript|data|vbscript|file|blob|filesystem|about):/i

/** An older field may have been stored before its link was checked: a script link is never published. */
export function publishedOldLink(value: string | undefined): string {
  return RUNS_CODE.test((value ?? '').replace(/[\u0000-\u0020]/g, '')) ? '' : value ?? ''
}
