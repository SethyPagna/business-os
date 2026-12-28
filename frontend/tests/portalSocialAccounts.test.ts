// Several accounts per app (owner, 27 Dec 2026): the Website Editor's list and what the website draws from it.
//
// Wrong implementations this file catches:
//   - two accounts whose shown name is the same become one, so an account vanishes (two Facebook share links both read as the shop's name);
//   - opening an older shop's settings as a list changes what its website shows (a Messenger chat that only followed the Facebook page);
//   - a chat is offered under another account's name, or the owner's order is replaced by a fixed one;
//   - saving anything else sends the accounts too, or two people's changes to the list lose one of them;
//   - several accounts of one app take several rows of the page.
//
// Run: node tests/portalSocialAccounts.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { buildSync } from 'esbuild'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { buildPortalContactEntries, buildPortalSocialFromConfig, portalContactFooterLinks } from '../src/components/catalog/portalSocialLinks.ts'
import { MAX_SOCIAL_ACCOUNTS, oldFieldsOf, parseSocialAccounts, serializeSocialAccounts, SOCIAL_ACCOUNTS_KEY, type SocialAccount } from '../src/components/catalog/portalSocialAccounts.ts'
import {
  ACCOUNT_PROBLEM_TEXT, accountField, accountLinkElementId, accountProblems, accountsAfterSave, accountsFromOldFields, accountsSave, addAccount,
  editorAccounts, isSocialAccountSetting, joinStoredAccounts, loadedAccountsText, mergeAccounts, moveAccount, openedAccounts, previewAccounts, publishedAccountsText,
} from '../src/components/catalog/portalSocialAccountsDraft.ts'
import { editorFieldTarget } from '../src/components/catalog/editor/editorSections.ts'

const requireActual = createRequire(import.meta.url)
const SRC = path.join(import.meta.dirname, '..', 'src')

let passed = 0
let failed = 0
function check(name: string, fn: () => void) {
  try {
    fn()
    passed += 1
    console.log(`PASS ${name}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL ${name}: ${(error as Error).message.split('\n').slice(0, 14).join('\n').slice(0, 900)}`)
  }
}
function loadModule(relative: string) {
  const bundle = buildSync({
    entryPoints: [path.join(SRC, relative)],
    bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic',
    external: ['react', 'react-dom'], loader: { '.css': 'empty' }, write: false, logLevel: 'silent',
  })
  const module = { exports: {} as Record<string, unknown> }
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(requireActual, module, module.exports)
  return module.exports
}

const page = (id: string, app: SocialAccount['app'], link: string, extra: Partial<SocialAccount> = {}): SocialAccount => ({ id, use: 'page', app, name: '', link, ...extra })
const chat = (id: string, app: SocialAccount['app'], link: string, extra: Partial<SocialAccount> = {}): SocialAccount => ({ id, use: 'chat', app, name: '', link, ...extra })
type Config = Parameters<typeof buildPortalSocialFromConfig>[0]
const website = (config: Config, options: { phone?: string; language?: 'en' | 'km' } = {}) => {
  const language = options.language ?? 'en'
  const built = buildPortalSocialFromConfig(config, language)
  return buildPortalContactEntries({ social: built.social, contact: built.contact, ownerList: built.ownerList, phone: options.phone, shopName: 'Leang Cosmetics', language })
}
const rows = (channels: ReturnType<typeof website>['channels']) => channels.map((channel) => [channel.platform, channel.label, channel.pageHref, channel.messageHref])

// ---- the website --------------------------------------------------------------------------------------------------------------------------

const SHARE_ONE = 'https://www.facebook.com/share/1EuXg47WiG'
const SHARE_TWO = 'https://www.facebook.com/share/19zzzzzzzz'

check('two accounts that would show the same name are both there, and told apart', () => {
  const { accounts } = website({ socialAccounts: [page('a', 'facebook', SHARE_ONE), page('b', 'facebook', SHARE_TWO)] })
  assert.deepEqual(accounts.map((entry) => [entry.label, entry.href]), [['Leang Cosmetics', SHARE_ONE], ['Leang Cosmetics 2', SHARE_TWO]])
  const sameName = website({ socialAccounts: [page('a', 'facebook', 'https://www.facebook.com/one', { name: 'Leang' }), page('b', 'facebook', 'https://www.facebook.com/two', { name: 'Leang' })] })
  assert.equal(sameName.accounts.length, 2, 'the same name typed twice is still two accounts')
})

check('the old one-account shape: two groups with one name keep both accounts too', () => {
  const link = (href: string) => ({ platform: 'facebook', links: [{ platform: 'facebook', href, visibleText: 'Leang', accessibleName: 'Facebook: Leang', latin: true, kind: 'label' }] })
  const { accounts } = buildPortalContactEntries({ social: [link(SHARE_ONE), link(SHARE_TWO)] as never, language: 'en' })
  assert.deepEqual(accounts.map((entry) => entry.href), [SHARE_ONE, SHARE_TWO])
})

check('the owner\'s order is the website\'s order, in every list', () => {
  const { accounts, chat: ways, channels } = website({ socialAccounts: [
    page('t', 'tiktok', 'https://www.tiktok.com/@leang'), page('f', 'facebook', 'https://www.facebook.com/leang'), page('t2', 'tiktok', 'https://www.tiktok.com/@leang.two'),
    chat('w', 'whatsapp', 'https://wa.me/85512345678'), chat('g', 'telegram', 'https://t.me/leangshop'),
  ] }, { phone: '012 345 678' })
  assert.deepEqual(accounts.map((entry) => entry.label), ['leang', 'leang.two', 'leang'], 'one app stands together, at the place of its first')
  assert.deepEqual(accounts.map((entry) => entry.platform), ['tiktok', 'tiktok', 'facebook'])
  assert.deepEqual(ways.map((entry) => entry.platform), ['phone', 'whatsapp', 'telegram'], 'the shop phone first, then his order')
  assert.deepEqual(channels.map((channel) => channel.platform), ['tiktok', 'tiktok', 'facebook', 'phone', 'whatsapp', 'telegram'])
})

check('a chat is joined to the page of the same account, keeps the name the owner gave it, and is never put under another account', () => {
  const same = website({ socialAccounts: [page('a', 'facebook', 'https://www.facebook.com/leang'), page('b', 'facebook', 'https://www.facebook.com/leangwholesale', { name: 'Wholesale' }), chat('c', 'messenger', 'https://m.me/leangwholesale')] })
  assert.deepEqual(rows(same.channels), [['facebook', 'leang', 'https://www.facebook.com/leang', ''], ['facebook', 'Wholesale', 'https://www.facebook.com/leangwholesale', 'https://m.me/leangwholesale']])
  const named = website({ socialAccounts: [page('a', 'facebook', SHARE_ONE, { name: 'Main shop' }), chat('c', 'messenger', 'https://m.me/leangorders', { name: 'Orders' })] })
  assert.deepEqual(rows(named.channels), [['facebook', 'Main shop', SHARE_ONE, ''], ['messenger', 'Orders', '', 'https://m.me/leangorders']], 'a chat with its own name is not hidden under the page')
  const unnamed = website({ socialAccounts: [page('a', 'facebook', SHARE_ONE), chat('c', 'messenger', 'https://m.me/leang')] })
  assert.deepEqual(rows(unnamed.channels), [['facebook', 'leang', SHARE_ONE, 'https://m.me/leang']], 'one page and one chat with no names are the one shop, as before')
  const two = website({ socialAccounts: [page('a', 'facebook', 'https://www.facebook.com/leang'), page('b', 'facebook', 'https://www.facebook.com/leangwholesale'), chat('c', 'messenger', 'https://m.me/leang'), chat('d', 'messenger', 'https://m.me/someone.else')] })
  assert.deepEqual(rows(two.channels), [['facebook', 'leang', 'https://www.facebook.com/leang', 'https://m.me/leang'], ['facebook', 'leangwholesale', 'https://www.facebook.com/leangwholesale', ''], ['messenger', 'someone.else', '', 'https://m.me/someone.else']], 'the leftover chat is not the leftover page')
  const invites = website({ socialAccounts: [page('n', 'telegram', 'https://t.me/+NEWS', { name: 'News' }), page('v', 'telegram', 'https://t.me/+VIP'), chat('o', 'telegram', 'https://t.me/+442079460958')] })
  assert.equal(invites.channels.length, 3, 'two links that name nobody both read "Telegram": that is no shared name')
  const sameName = website({ socialAccounts: [page('a', 'facebook', 'https://www.facebook.com/leang', { name: 'Main shop' }), chat('c', 'messenger', 'https://m.me/leangchat', { name: 'Main shop' })] })
  assert.deepEqual(rows(sameName.channels), [['facebook', 'Main shop', 'https://www.facebook.com/leang', 'https://m.me/leangchat']], 'the owner gave both the same name: one row')
  const [north, south] = ['north', 'south'].map((place) => page(place, 'facebook', `https://www.facebook.com/leang.${place}`, { name: 'Leang' }))
  const [chatNorth, chatSouth] = ['north', 'south'].map((place) => chat(`c-${place}`, 'messenger', `https://m.me/leang.${place}`, { name: 'Leang' }))
  const pairs = (items: SocialAccount[]) => website({ socialAccounts: items }).channels.map((channel) => [channel.pageHref.split('.').at(-1), channel.messageHref.split('.').at(-1)])
  assert.deepEqual(pairs([north, south, chatSouth, chatNorth]), [['north', 'north'], ['south', 'south']], 'all have one name: the account decides')
  assert.deepEqual(pairs([north, south, chatSouth]), [['north', ''], ['south', 'south']], 'a chat is never put under another account\'s page')
  const share = page('share', 'facebook', 'https://www.facebook.com/share/1Eu', { name: 'leang.sales' })
  const sales = page('sales', 'facebook', 'https://www.facebook.com/leang.sales', { name: 'Sales' })
  const chatSales = chat('c-sales', 'messenger', 'https://m.me/leang.sales')
  for (const list of [[share, sales, chatSales], [sales, share, chatSales]]) {
    assert.equal(website({ socialAccounts: list }).channels.find((channel) => channel.messageHref)?.pageHref, 'https://www.facebook.com/leang.sales', 'a page named like another page\'s account does not take its chat')
  }
  const moved = website({ socialAccounts: [page('a', 'facebook', 'https://www.facebook.com/leangnew'), chat('c', 'messenger', 'https://m.me/leangold')] })
  assert.deepEqual(rows(moved.channels), [['facebook', 'leangnew', 'https://www.facebook.com/leangnew', ''], ['messenger', 'leangold', '', 'https://m.me/leangold']], 'two different names are two accounts, also when they are the only two')
  const channel = website({ socialAccounts: [page('a', 'telegram', 'https://t.me/leang'), page('b', 'telegram', 'https://t.me/leang?direct')] })
  assert.equal(channel.accounts.length, 2, 'what the editor lists as two is two on the website')
})

check('the published list wins over the one-account fields; anything unreadable in it is left out alone', () => {
  const config = { links: { facebook: 'https://www.facebook.com/old' }, showFacebook: true, socialAccounts: [page('a', 'facebook', 'https://www.facebook.com/new'), null, { use: 'page', app: 'toString', name: '', link: 'https://x.example' }, page('b', 'website', 'javascript:alert(1)'), page('c', 'website', 'http://plain.example')] }
  assert.deepEqual(website(config as Config).accounts.map((entry) => entry.href), ['https://www.facebook.com/new'])
  assert.deepEqual(website({ ...config, socialAccounts: undefined }).accounts.map((entry) => entry.href), ['https://www.facebook.com/old'], 'an older server: the old fields')
  assert.deepEqual(website({ ...config, socialAccounts: [] }).accounts, [], 'an empty list is a choice, not a missing one')
})

const { PortalContactRows } = loadModule('components/catalog/PortalSocialRow.tsx') as { PortalContactRows: React.ComponentType<Record<string, unknown>> }
const { ContactPanelContent } = loadModule('components/catalog/PortalDock.tsx') as { ContactPanelContent: React.ComponentType<Record<string, unknown>> }
const footerModule = loadModule('components/catalog/legal/LegalPages.tsx') as { default: React.ComponentType<Record<string, unknown>> }
const copyFor = (language: 'en' | 'km') => (_key: string, en = '', km = en) => (language === 'km' ? km : en)
const several: Config = { socialAccounts: [
  page('a', 'facebook', 'https://www.facebook.com/leang', { name: 'Main shop' }), page('b', 'facebook', 'https://www.facebook.com/leangwholesale', { name: 'ហាងលក់ដុំ' }),
  page('i', 'instagram', 'https://www.instagram.com/leang'), chat('p', 'phone', '012345678', { name: 'Shop' }), chat('q', 'phone', '098765432', { name: 'Delivery' }),
] }

for (const language of ['en', 'km'] as const) {
  check(`${language}: one account is a link that opens at once; several are one closed row with their number`, () => {
    const built = website(several, { language })
    const inline = renderToStaticMarkup(React.createElement(PortalContactRows, { entries: built.chat, copy: copyFor(language), inline: true }))
    assert.equal((inline.match(/<button/g) ?? []).length, 1, inline)
    assert.match(inline, /<button[^>]*aria-expanded="false"[^>]*data-portal-app-group="phone"/)
    assert.equal((inline.match(/<a /g) ?? []).length, 0, 'the names wait behind the row')
    assert.match(inline, /<ul id="[^"]+" hidden=""/)
    const panel = renderToStaticMarkup(React.createElement(ContactPanelContent, { channels: built.channels, copy: copyFor(language) }))
    assert.match(panel, /data-portal-app-group="facebook"/)
    assert.match(panel, /href="https:\/\/www\.instagram\.com\/leang"/, 'the only Instagram account has its button at once')
    assert.doesNotMatch(panel, /facebook\.com\/leang"/)
    const footer = renderToStaticMarkup(React.createElement(footerModule.default, { config: { businessName: 'Leang Cosmetics' }, copy: copyFor(language), language, socialLinks: portalContactFooterLinks(built.accounts), onOpenLegal() {}, onNavigate() {} }))
    assert.match(footer, /data-portal-app-group="facebook"/)
    assert.match(footer, /href="https:\/\/www\.instagram\.com\/leang"/)
    for (const html of [inline, panel, footer]) assert.doesNotMatch(html.replace(/<[^>]*>/g, ''), /@/, 'no "@" is shown')
  })
}

// ---- opening older settings as a list -----------------------------------------------------------------------------------------------------

// Every way an older shop may have filled the nine fields: the website must read the same after the editor turned them into a list.
const OLD_SHOPS: Record<string, Record<string, unknown>> = {
  live: {
    business_phone: '012 345 678', customer_portal_show_phone: true,
    customer_portal_website: 'https://leang.example', customer_portal_facebook: SHARE_ONE, customer_portal_instagram: 'https://instagram.com/leanggirlactik', customer_portal_telegram: 'https://t.me/Leangcosmetic?direct',
    customer_portal_contact_messenger: 'https://m.me/leanggirlactik', customer_portal_contact_telegram: 'https://t.me/Leangcosmetic?direct',
    customer_portal_facebook_label: 'Facebook', customer_portal_contact_messenger_label: 'Messenger',
  },
  chatsFollowThePages: { customer_portal_facebook: 'https://www.facebook.com/leang', customer_portal_telegram: 'https://t.me/leangshop', customer_portal_instagram: 'https://www.instagram.com/leang' },
  named: { customer_portal_facebook: 'https://www.facebook.com/leang', customer_portal_facebook_label: 'Leang Cosmetics', customer_portal_contact_whatsapp: '+855 12 999 888', customer_portal_show_contact_whatsapp: true, customer_portal_contact_whatsapp_label: 'WhatsApp' },
  callButtonOnly: { business_phone: '012 345 678', customer_portal_show_phone: false, customer_portal_show_contact_phone: true },
  empty: {},
}
const DEFAULT_ON = ['website', 'facebook', 'instagram', 'telegram', 'contact_messenger', 'contact_telegram', 'contact_instagram']
const oldDraft = (shop: Record<string, unknown>): Record<string, unknown> => ({ ...Object.fromEntries(DEFAULT_ON.map((name) => [`customer_portal_show_${name}`, true])), ...shop })
const oldConfig = (draft: Record<string, unknown>): Config => {
  const read = (names: string[], prefix: string, suffix = '') => Object.fromEntries(names.map((name) => [name, String(draft[`customer_portal_${prefix}${name}${suffix}`] ?? '')]))
  const pages = ['website', 'facebook', 'instagram', 'telegram']
  const chats = ['messenger', 'telegram', 'whatsapp', 'phone', 'instagram']
  const contactLinks = read(chats, 'contact_')
  return {
    links: read(pages, ''), linkLabels: read(pages, '', '_label'), contactLinkLabels: read(chats, 'contact_', '_label'),
    contactLinks: { ...contactLinks, phone: contactLinks.phone || String(draft.business_phone ?? '') },
    showWebsite: draft.customer_portal_show_website, showFacebook: draft.customer_portal_show_facebook, showInstagram: draft.customer_portal_show_instagram, showTelegram: draft.customer_portal_show_telegram,
    showContactMessenger: draft.customer_portal_show_contact_messenger, showContactTelegram: draft.customer_portal_show_contact_telegram, showContactInstagram: draft.customer_portal_show_contact_instagram,
    showContactWhatsapp: draft.customer_portal_show_contact_whatsapp ?? false, showContactPhone: draft.customer_portal_show_contact_phone ?? false,
  }
}
// The same place, however the link is written: with or without www, a "/" at the end, or +855.
const place = (href: string) => href.replace('://www.', '://').replace(/\/$/, '').replace(/^tel:(?:\+855|0)/, 'tel:0')

for (const [name, shop] of Object.entries(OLD_SHOPS)) {
  check(`older settings as a list, "${name}": the website offers the same accounts, names and actions as before`, () => {
    const draft = oldDraft(shop)
    const phone = draft.customer_portal_show_phone === false ? '' : String(draft.business_phone ?? '')
    const before = website(oldConfig(draft), { phone })
    const accounts = accountsFromOldFields(draft)
    assert.ok(accountProblems(accounts).size === 0, 'the list can be saved as it is')
    const after = website({ socialAccounts: accounts.filter((item) => !item.hidden) }, { phone })
    const seen = (built: typeof before) => built.channels.map((channel) => [channel.platform, channel.label, place(channel.pageHref), place(channel.messageHref)].join(' ')).sort()
    assert.deepEqual(seen(after), seen(before))
    const listed = (entries: typeof before.accounts) => entries.map((entry) => [entry.platform, entry.label, place(entry.href)].join(' ')).sort()
    assert.deepEqual(listed(after.accounts), listed(before.accounts))
    assert.deepEqual(listed(after.chat), listed(before.chat))
  })
}

check('a WhatsApp number typed the local way opens nothing on the older website; the list gives it its country code', () => {
  const draft = oldDraft({ customer_portal_contact_whatsapp: '012 999 888', customer_portal_show_contact_whatsapp: true })
  assert.equal(website(oldConfig(draft)).chat[0].href, 'https://wa.me/012999888')
  assert.equal(website({ socialAccounts: accountsFromOldFields(draft) }).chat[0].href, 'https://wa.me/85512999888')
})

check('a hidden older account comes in hidden, a refused link comes in as typed, and the shop phone is not copied', () => {
  const items = accountsFromOldFields(oldDraft({ ...OLD_SHOPS.live, customer_portal_show_facebook: false, customer_portal_website: 'http://leang.example', customer_portal_contact_phone: '012 345 678', customer_portal_show_contact_phone: true }))
  assert.deepEqual(items.find((item) => item.id === 'page-facebook')?.hidden, true)
  assert.equal(items.find((item) => item.id === 'page-website')?.link, 'http://leang.example')
  assert.equal(accountProblems(items).get('page-website'), 'link_https')
  assert.equal(items.some((item) => item.app === 'phone'), false)
  assert.equal(items.find((item) => item.id === 'page-facebook')?.name, '', '"Facebook" was the field\'s own word, not a name')
})

// ---- editing ------------------------------------------------------------------------------------------------------------------------------

const three = [page('f1', 'facebook', '@leang'), page('f2', 'facebook', '@leang2'), page('i1', 'instagram', '@leang'), chat('p1', 'phone', '012345678')]
const ids = (items: readonly SocialAccount[]) => items.map((item) => item.id).join(' ')

check('a new account goes under the others of its app; one step moves it inside its app, then the whole app', () => {
  assert.equal(ids(addAccount(three, 'page', 'facebook', 'f3')), 'f1 f2 f3 i1 p1')
  assert.equal(ids(addAccount(three, 'chat', 'telegram', 't1')), 'f1 f2 i1 p1 t1')
  assert.equal(ids(moveAccount(three, 'f1', 1)), 'f2 f1 i1 p1')
  assert.equal(ids(moveAccount(three, 'f2', 1)), 'i1 f1 f2 p1', 'past the edge of its app: the app moves, its accounts stay in order')
  assert.equal(ids(moveAccount(three, 'i1', -1)), 'i1 f1 f2 p1')
  assert.equal(ids(moveAccount(three, 'f1', -1)), 'f1 f2 i1 p1', 'the first stays')
  assert.equal(ids(moveAccount(three, 'p1', -1)), 'f1 f2 i1 p1', 'a chat never moves into the pages')
})

check('every bad account is named at once; the preview leaves them out', () => {
  const items = [...three, page('empty', 'tiktok', ''), page('again', 'facebook', 'https://m.facebook.com/leang'), page('bad', 'telegram', 'https://evil.example/x'), chat('two', 'phone', '012 345 678 / 098 765 432')]
  assert.deepEqual(Object.fromEntries(accountProblems(items)), { empty: 'link_missing', again: 'twice', bad: 'link_app', two: 'phone' })
  const shown = previewAccounts({ [SOCIAL_ACCOUNTS_KEY]: serializeSocialAccounts({ rev: 1, items: [...items, page('h', 'website', 'leang.example', { hidden: true })] }) }) ?? []
  assert.deepEqual(shown.map((item) => item.id), ['f1', 'f2', 'i1', 'p1', 'again'])
  assert.equal(shown[0].link, 'https://www.facebook.com/leang')
  assert.equal(previewAccounts({}), undefined)
  const many = Array.from({ length: MAX_SOCIAL_ACCOUNTS + 1 }, (_, index) => page(`n${index}`, 'facebook', `@leang${index}`))
  assert.deepEqual([...accountProblems(many)], [[`n${MAX_SOCIAL_ACCOUNTS}`, 'too_many']])
})

check('a refused account is found on the screen, and each reason has its sentence in both packs', () => {
  assert.deepEqual(editorFieldTarget(accountField('ab12'), { promo: [], about: [] }), { section: 'contact', elementId: accountLinkElementId('ab12') })
  const pack = (language: string) => JSON.parse(fs.readFileSync(path.join(SRC, 'lang', `${language}.json`), 'utf8')) as Record<string, string>
  const [en, km] = [pack('en'), pack('km')]
  for (const [key, english, khmer] of Object.values(ACCOUNT_PROBLEM_TEXT)) assert.deepEqual([en[key], km[key]], [english, khmer], key)
  assert.equal(typeof km.web_editor_accounts_joined, 'string')
})

// ---- saving -------------------------------------------------------------------------------------------------------------------------------

const stored = (rev: number, items: SocialAccount[]) => serializeSocialAccounts({ rev, items })
const draftOf = (rev: number, items: SocialAccount[]) => ({ [SOCIAL_ACCOUNTS_KEY]: stored(rev, items) })

check('a save sends the list and the older fields, cleaned; a bad account stops it and is named', () => {
  const from = 'the older fields it was made from'
  const save = accountsSave(draftOf(4, [page('a', 'facebook', ' m.facebook.com/leang ', { name: ' @Main shop ' }), page('b', 'facebook', '@two')]), { from })
  assert.ok(save.ok)
  assert.equal(JSON.parse(save.values[SOCIAL_ACCOUNTS_KEY]).from, from)
  assert.deepEqual(parseSocialAccounts(save.values[SOCIAL_ACCOUNTS_KEY]), { rev: 5, items: [page('a', 'facebook', 'https://www.facebook.com/leang', { name: 'Main shop' }), page('b', 'facebook', 'https://www.facebook.com/two')] })
  assert.deepEqual([save.values.customer_portal_facebook, save.values.customer_portal_facebook_label, save.values.customer_portal_show_instagram], ['https://www.facebook.com/leang', 'Main shop', 'false'])
  assert.ok(Object.keys(save.values).every(isSocialAccountSetting))
  assert.deepEqual(accountsSave(draftOf(4, [three[0], page('bad', 'telegram', 'x y')]), { from }), { ok: false, problem: 'link_app', id: 'bad' })
})

check('after a save the next one starts from the new number; an edit typed meanwhile stays; an unchanged list was not written', () => {
  const draft = draftOf(2, three)
  const save = accountsSave(draft, { from: '' })
  assert.ok(save.ok)
  const after = accountsAfterSave(save.list, draftOf(2, []), draft[SOCIAL_ACCOUNTS_KEY], draft)
  assert.equal(parseSocialAccounts(after.draft[SOCIAL_ACCOUNTS_KEY])?.rev, 3)
  assert.equal(after.staff[SOCIAL_ACCOUNTS_KEY], after.draft[SOCIAL_ACCOUNTS_KEY])
  assert.equal(after.staff.customer_portal_show_facebook, 'true')
  assert.equal(after.draft.customer_portal_show_facebook, true, 'a switch in the draft is true or false, not a word')
  const typed = accountsAfterSave(save.list, draftOf(2, []), draft[SOCIAL_ACCOUNTS_KEY], draftOf(2, [...three, page('new', 'tiktok', '@leang')]))
  assert.deepEqual([parseSocialAccounts(typed.draft[SOCIAL_ACCOUNTS_KEY])?.rev, parseSocialAccounts(typed.draft[SOCIAL_ACCOUNTS_KEY])?.items.length], [3, 5])
  const revWith = (staff: Record<string, unknown>) => parseSocialAccounts(accountsAfterSave(save.list, staff, draft[SOCIAL_ACCOUNTS_KEY], draft).staff[SOCIAL_ACCOUNTS_KEY])?.rev
  const storedSame = { ...oldFieldsOf(save.list.items), [SOCIAL_ACCOUNTS_KEY]: stored(2, save.list.items) }
  assert.equal(revWith(storedSame), 2)
  assert.equal(revWith({ ...storedSame, customer_portal_show_facebook: 'false' }), 3, 'the same accounts, but the older version had switched one off: that save was written')
})

check('two people changed the list: every change of both is in the joined one', () => {
  const base = three
  const mine = [page('f1', 'facebook', '@leang', { name: 'Main' }), three[2], three[3], page('mine', 'tiktok', '@mine')]
  const theirs = [three[2], three[0], page('f2', 'facebook', '@leang2', { hidden: true }), three[3], page('theirs', 'facebook', '@theirs')]
  const merged = mergeAccounts(base, mine, theirs)
  assert.equal(ids(merged), 'i1 f1 f2 theirs p1 mine', 'their order; the account I removed stays because they changed it')
  assert.equal(merged.find((item) => item.id === 'f1')?.name, 'Main')
  const [renamed, hidden] = [{ ...three[0], name: 'Main' }, { ...three[0], hidden: true as const }]
  assert.deepEqual(mergeAccounts(base, [renamed, ...three.slice(1)], [hidden, ...three.slice(1)])[0], { ...renamed, hidden: true }, 'I named it, they hid it: it is named and stays hidden')
  assert.deepEqual(mergeAccounts(base, [hidden, ...three.slice(1)], [renamed, ...three.slice(1)])[0], { ...renamed, hidden: true })
  assert.deepEqual(mergeAccounts([hidden], [three[0]], [{ ...hidden, name: 'Main' }])[0], renamed, 'I showed it again, they named it')
  assert.equal(ids(mergeAccounts(base, [three[1], three[0], ...three.slice(2)], [...three, page('theirs', 'facebook', '@theirs')])), 'f2 f1 theirs i1 p1', 'only I moved something: my order')
  assert.equal(ids(mergeAccounts(base, three.slice(1), three)), 'f2 i1 p1', 'an account only I touched is removed')
  assert.equal(ids(mergeAccounts(base, three, three.slice(1))), 'f2 i1 p1', 'an account they removed and I left alone stays removed')
  assert.deepEqual(mergeAccounts([], [page('x', 'facebook', '@leang', { name: 'Main' })], [page('y', 'facebook', 'https://www.facebook.com/leang')]), [page('y', 'facebook', 'https://www.facebook.com/leang', { name: 'Main' })], 'both added the same account: once, with its name')
  assert.equal(mergeAccounts([], [page('x', 'facebook', ''), page('z', 'facebook', '')], []).length, 2, 'two rows still being typed are two rows')
  const [a, b] = [page('a', 'facebook', 'https://www.facebook.com/leang'), page('b', 'facebook', 'https://www.facebook.com/leang2')]
  assert.deepEqual(mergeAccounts([a, b], [{ ...a, link: b.link }], [a, { ...b, hidden: true }]), [{ ...a, link: b.link, hidden: true }], 'I put the link on another row, they hid that account: it stays hidden')
})

check('the answer "the list changed" becomes a list that can be saved, with accounts this editor never saw', () => {
  const opened = openedAccounts({ [SOCIAL_ACCOUNTS_KEY]: publishedAccountsText([three[0]]) }, null)
  const theirs = [three[0], page('secret', 'instagram', 'https://www.instagram.com/hidden', { hidden: true })]
  const staff = { ...oldFieldsOf(theirs), [SOCIAL_ACCOUNTS_KEY]: stored(7, theirs) }
  const joined = joinStoredAccounts(opened, draftOf(0, [three[0], page('mine', 'tiktok', '@mine')]), staff)
  const list = parseSocialAccounts(joined.draft[SOCIAL_ACCOUNTS_KEY])
  assert.deepEqual([list?.rev, ids(list?.items ?? [])], [7, 'f1 secret mine'])
  assert.deepEqual(joined.opened, openedAccounts(staff, staff), 'the next save is made from what is stored now')
})

check('no list is stored yet: an older page changed its fields meanwhile, and the shop\'s own phone is not taken for a removed account', () => {
  const staff = { customer_portal_facebook: 'https://www.facebook.com/leangold', customer_portal_show_contact_phone: 'true', customer_portal_show_phone: 'false', business_phone: '012 345 678' }
  const opened = openedAccounts(staff, staff)
  const mine = { ...staff, [SOCIAL_ACCOUNTS_KEY]: stored(0, [...opened.items, page('mine', 'tiktok', '@mine')]) }
  const joined = joinStoredAccounts(opened, mine, { ...staff, customer_portal_facebook: 'https://www.facebook.com/leangnew' })
  assert.deepEqual(editorAccounts(joined.draft).items.map((item) => item.link).sort(), ['012345678', '@mine', 'https://m.me/leangnew', 'https://www.facebook.com/leangnew'], 'the Messenger link follows the page, as on the website')
})

check('the stored list is gone (an older backup came back): the editor keeps its whole list and saves it as a first one', () => {
  const mine = [...three, page('mine', 'tiktok', '@mine')]
  const joined = joinStoredAccounts({ items: three, from: '' }, draftOf(5, mine), { customer_portal_facebook: 'https://www.facebook.com/from.the.backup', [SOCIAL_ACCOUNTS_KEY]: '' })
  assert.deepEqual(parseSocialAccounts(joined.draft[SOCIAL_ACCOUNTS_KEY]), { rev: 0, items: mine })
})

check('the page joins from the list its first edit started from, not from settings another device\'s save refreshed meanwhile', () => {
  const source = fs.readFileSync(path.join(SRC, 'components', 'catalog', 'CatalogPage.tsx'), 'utf8').replace(/\r\n/g, '\n')
  assert.match(source, /if \(key === SOCIAL_ACCOUNTS_KEY && !editedKeysRef\.current\.has\(key\)\) accountsOpenedRef\.current = openedAccounts\(editorDraft, staffSettingsRef\.current\)\n[\s\S]{0,500}?markDraftEdited\(key\)/)
  assert.match(source, /joinStoredAccounts\(accountsOpenedRef\.current, editorFormRef\.current, staff, accountsSentRef\.current\)\s+accountsOpenedRef\.current = joined\.opened/)
  assert.match(source, /if \(savedAccounts\) accountsOpenedRef\.current = openedAccounts\(savedAccounts\.staff, savedAccounts\.staff\)/)
  const [asked, sentAt, refusedAt] = ['return joinAccountsChangedElsewhere(', 'accountsSentRef.current = accountsChange.list.items', 'if (result?.success === false) return'].map((text) => source.indexOf(text))
  assert.ok(asked > 0 && asked < sentAt && sentAt < refusedAt, 'the sent list is kept also when no answer came, and not when it was refused')
  const theirs = [{ ...three[0], name: 'Theirs' }, { ...three[1], hidden: true as const }, three[2], three[3], page('new', 'tiktok', '@theirs')]
  const mine = [...three, page('mine', 'website', 'leang.example')]
  assert.deepEqual(new Set(mergeAccounts(three, mine, theirs)), new Set([...theirs, mine[4]]), 'every change of theirs and mine')
  assert.equal(mergeAccounts(theirs, mine, theirs).some((item) => item.id === 'new'), false, 'control: joined from the refreshed settings, their new account would be lost')
})

check('an account typed into an older field while an older version ran is in the editor\'s list; nothing changes otherwise', () => {
  const text = stored(3, [page('a', 'facebook', 'https://www.facebook.com/leang')])
  const fields = { customer_portal_facebook: 'https://www.facebook.com/leang', customer_portal_show_facebook: true }
  assert.equal(loadedAccountsText({ [SOCIAL_ACCOUNTS_KEY]: text, ...fields }), text)
  assert.equal(loadedAccountsText({ ...fields }), '')
  const kept = editorAccounts({ [SOCIAL_ACCOUNTS_KEY]: loadedAccountsText({ [SOCIAL_ACCOUNTS_KEY]: text, ...fields, customer_portal_instagram: '@leang', customer_portal_show_instagram: true }) })
  assert.deepEqual(kept.items.map((item) => item.link), ['https://www.facebook.com/leang', 'https://www.instagram.com/leang'])
})

// ---- the editor's panel -------------------------------------------------------------------------------------------------------------------

const Panel = loadModule('components/catalog/editor/SocialAccountsPanel.tsx').default as React.ComponentType<Record<string, unknown>>
const panelHtml = (language: 'en' | 'km', draft: Record<string, unknown>, failedField: (field: string) => string = () => '') =>
  renderToStaticMarkup(React.createElement(Panel, { ed: (_key: string, en: string, km: string) => (language === 'km' ? km : en), language, draft, setDraft() {}, failedField }))

for (const language of ['en', 'km'] as const) {
  check(`${language}: the editor has the two lists, one row per account, and a needed link is a red star, not a word`, () => {
    const html = panelHtml(language, { ...draftOf(1, [...three, page('empty', 'tiktok', '')]), business_phone: '012 999 111', customer_portal_show_phone: true })
    assert.match(html, /data-testid="portal-accounts-page"/)
    assert.match(html, /data-testid="portal-accounts-chat"/)
    assert.equal((html.match(/data-portal-account="/g) ?? []).length, 5)
    assert.equal((html.match(/class="portal-account-needed">\*</g) ?? []).length, 1)
    const words = html.replace(/<[^>]*>/g, ' ')
    assert.match(words, /012 999 111/)
    assert.doesNotMatch(words, /optional|@/i)
    assert.match(words, language === 'km' ? /ឆាត និងហៅ/ : /Chat and call/)
  })
}

check('a refused account shows its sentence at its own field and nowhere else', () => {
  const html = panelHtml('en', draftOf(1, three), (field) => (field === accountField('f2') ? 'This account is already in the list.' : ''))
  assert.equal((html.match(/aria-invalid="true"/g) ?? []).length, 1)
  assert.match(html, /<p id="portal-account-link-f2-error" role="alert"[^>]*>This account is already in the list\.<\/p>/)
})

console.log(`\nportalSocialAccounts: ${passed} passed, ${failed} failed`)
if (failed) process.exit(1)
