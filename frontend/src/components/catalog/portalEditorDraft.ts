import type { PrivateAiState } from './portalPrivateAi.ts'
import { safeLinkUrl } from '../../utils/safeLinkUrl.ts'
import { SOCIAL_ACCOUNTS_KEY } from './portalSocialAccounts.ts'
import { editorAccounts, isSocialAccountSetting, loadedAccountsText } from './portalSocialAccountsDraft.ts'

export type EditorDraft = Record<string, unknown>
export type StaffSettings = Record<string, unknown>
export type EditedKeys = ReadonlySet<string>

const DRAFT_KEYS_WITH_FIXED_VALUES: ReadonlySet<string> = new Set(['customer_portal_show_membership'])
const SWITCH_ON_VALUES = new Set(['1', 'true', 'yes', 'on'])
const SITE_UPLOADS_PREFIX = '/uploads/'
export const ABOUT_IMAGE_REFUSAL_CODE = 'invalid_about_image'
const NO_EDITED_KEYS: EditedKeys = new Set()

const hasOwn = (record: object, key: string): boolean => Object.prototype.hasOwnProperty.call(record, key)

export function readStaffSettings(value: unknown): StaffSettings | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as StaffSettings : null
}

function storedSwitch(value: unknown, fallback: boolean): boolean {
  const text = String(value ?? '').trim().toLowerCase()
  return text ? SWITCH_ON_VALUES.has(text) : fallback
}

export function overlayStaffSettings(draft: EditorDraft, staff: StaffSettings | null, keepAsTyped: EditedKeys = NO_EDITED_KEYS): EditorDraft {
  if (!staff) return draft
  const next: EditorDraft = { ...draft }
  for (const key of Object.keys(draft)) {
    if (!hasOwn(staff, key) || keepAsTyped.has(key) || DRAFT_KEYS_WITH_FIXED_VALUES.has(key)) continue
    const stored = staff[key]
    next[key] = typeof draft[key] === 'boolean' ? storedSwitch(stored, draft[key] as boolean) : String(stored ?? '')
  }
  if (hasOwn(next, SOCIAL_ACCOUNTS_KEY) && !keepAsTyped.has(SOCIAL_ACCOUNTS_KEY)) next[SOCIAL_ACCOUNTS_KEY] = loadedAccountsText(next)
  return next
}

/**
 * A Save sends the settings the person edited and those written along with them, nothing it only loaded: another device may have changed that
 * one meanwhile, or it may be a default the storefront config stood in for.
 */
export function isEditedSetting(key: string, edited: EditedKeys): boolean {
  return edited.has(key)
    || (key === 'customer_portal_title' && edited.has('business_name'))
    || (isSocialAccountSetting(key) && edited.has(SOCIAL_ACCOUNTS_KEY))
}

export function markEdited(edited: EditedKeys, key: string): EditedKeys {
  if (edited.has(key)) return edited
  return new Set([...edited, key])
}

export function unmarkEdited(edited: EditedKeys, key: string): EditedKeys {
  return edited.has(key) ? new Set([...edited].filter((entry) => entry !== key)) : edited
}

const sameSetting = (a: unknown, b: unknown): boolean => String(a ?? '') === String(b ?? '')

/** A value typed back to what was loaded is no change. */
export function isLoadedValue(key: string, value: unknown, loaded: EditorDraft): boolean {
  if (key !== SOCIAL_ACCOUNTS_KEY) return sameSetting(value, loaded[key])
  return JSON.stringify(editorAccounts({ ...loaded, [key]: value }).items) === JSON.stringify(editorAccounts(loaded).items)
}

/**
 * The settings edited here that another device changed since the first edit (`opened`): a Save would replace the other person's value unseen.
 * The accounts are not among them: two changed lists are joined (joinStoredAccounts).
 */
export function changedElsewhere(edited: EditedKeys, opened: ReadonlyMap<string, unknown>, loaded: EditorDraft, draft: EditorDraft): string[] {
  return [...edited].filter((key) => opened.has(key) && !sameSetting(opened.get(key), loaded[key]) && !sameSetting(loaded[key], draft[key]))
}

export function settleSavedEdits(edited: EditedKeys, sentDraft: EditorDraft, draftNow: EditorDraft): EditedKeys {
  return new Set([...edited].filter((key) => !hasOwn(sentDraft, key) || !Object.is(sentDraft[key], draftNow[key])))
}

export function replaceDraftValues(draft: EditorDraft, values: EditorDraft): EditorDraft {
  return { ...draft, ...values }
}

export function keepEditedValues(loadedDraft: EditorDraft, currentDraft: EditorDraft, edited: EditedKeys): EditorDraft {
  const next: EditorDraft = { ...loadedDraft }
  for (const key of edited) {
    if (hasOwn(currentDraft, key)) next[key] = currentDraft[key]
  }
  return next
}

export function discardEditorDraft(loadedDraft: EditorDraft, staff: StaffSettings | null, privateAi: PrivateAiState): {
  draft: EditorDraft
  editedKeys: EditedKeys
  privateAi: PrivateAiState
} {
  return {
    draft: overlayStaffSettings(loadedDraft, staff),
    editedKeys: NO_EDITED_KEYS,
    privateAi: { ...privateAi, edits: {} },
  }
}

// resolveUploadUrl is how this site shows an upload path; only a URL it would
// produce for that same path is this site's own upload.
export function siteUploadPath(value: unknown, resolveUploadUrl: (path: string) => string): string | null {
  const raw = String(value ?? '').trim()
  if (!raw) return ''
  if (raw.startsWith(SITE_UPLOADS_PREFIX)) return raw
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  const path = `${url.pathname}${url.search}${url.hash}`
  return url.pathname.startsWith(SITE_UPLOADS_PREFIX) && resolveUploadUrl(path) === raw ? path : null
}

export type LinkFields = {
  logo: unknown
  cover: unknown
  aboutBlocks: ReadonlyArray<{ mediaUrl?: unknown }>
  promoItems: ReadonlyArray<{ mediaUrl?: unknown; linkUrl?: unknown }>
}
export type RefusedLink = { field: string; value: string }

function pastedLinks(fields: LinkFields): Array<[field: string, value: unknown]> {
  return [
    ['customer_portal_logo_image', fields.logo],
    ['customer_portal_cover_image', fields.cover],
    ...fields.aboutBlocks.map((block, index): [string, unknown] => [`about_blocks[${index}].mediaUrl`, block.mediaUrl]),
    ...fields.promoItems.flatMap((item, index): Array<[string, unknown]> => [
      [`promo_items[${index}].mediaUrl`, item.mediaUrl],
      [`promo_items[${index}].linkUrl`, item.linkUrl],
    ]),
  ]
}

export function findUnsafeLink(fields: LinkFields): RefusedLink | null {
  for (const [field, raw] of pastedLinks(fields)) {
    const value = String(raw ?? '').trim()
    if (value && safeLinkUrl(value) === null) return { field, value }
  }
  return null
}

export function isAboutImageRefusal(result: unknown): boolean {
  const error = (result as { error?: { code?: unknown } } | null)?.error
  return error?.code === ABOUT_IMAGE_REFUSAL_CODE
}
