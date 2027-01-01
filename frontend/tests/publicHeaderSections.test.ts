// Public storefront header and sections (owner, 4 Dec 2026).
// Run: node tests/publicHeaderSections.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'

let failed = 0
const pending: Array<Promise<void>> = []
function runTest(name: string, fn: () => void | Promise<void>): void {
  pending.push((async () => {
    try {
      await fn()
      console.log(`PASS ${name}`)
    } catch (error) {
      failed += 1
      console.error(`FAIL ${name}`)
      console.error(error)
    }
  })())
}

function read(relative: string): string {
  return fs.readFileSync(new URL(relative, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
}

const surface = read('../src/components/catalog/CatalogPreviewSurface.tsx')
const page = read('../src/components/catalog/PublicCatalogPage.tsx')

runTest('D: a section change scrolls to the header row, never to the tab strip under it', () => {
  const start = surface.indexOf('const scrollToSectionStart')
  assert.ok(start > 0, 'one shared scroll helper exists')
  const helper = surface.slice(start, surface.indexOf('const handleFooterQuickLink'))
  assert.match(helper, /querySelector\('header\.portal-header-shell'\)/)
  assert.doesNotMatch(helper, /publicPortalNavRef/, 'the strip is not the scroll target')
  const tabClick = surface.slice(surface.indexOf('const handlePortalTabClick'), surface.indexOf('return (\n    <div\n      data-portal-root'))
  assert.match(tabClick, /scrollToSectionStart\(\)/)
  assert.doesNotMatch(tabClick, /rect\.top - /, 'no 4 / 12 px offset onto the strip')
  const footer = surface.slice(surface.indexOf('const handleFooterQuickLink'), surface.indexOf('const lightboxLabels'))
  assert.match(footer, /scrollToSectionStart\(\)/)
  assert.doesNotMatch(surface, /scrollIntoView\(\{ block: 'start' \}\)/)
})

runTest('D: the section lives in the address so reload, a shared link and Back land on it', () => {
  assert.match(page, /const SECTION_HASH: Record<string, string> = \{ about: 'about', products: 'products', faq: 'faq', ai: 'assistant' \}/)
  assert.match(page, /readSectionHash\(\)/)
  assert.match(page, /window\.history\.replaceState\(window\.history\.state, '', `\$\{window\.location\.pathname\}\$\{window\.location\.search\}#\$\{hash\}`\)/)
  assert.match(page, /listView === 'list' \? 'my-list'/)
})

const tabs = read('../src/components/catalog/CatalogSecondaryTabs.tsx')

runTest('E: the top About block is not a card and nothing white sits behind the picture or the logo', () => {
  const top = tabs.slice(tabs.indexOf('data-portal-about-top="true"'), tabs.indexOf('data-portal-about-top="true"') + 160)
  assert.doesNotMatch(top, /SURFACE|border|bg-|shadow/)
  const hero = tabs.slice(tabs.indexOf('data-portal-about-top="true"'), tabs.indexOf('{previewConfig.businessTagline'))
  assert.doesNotMatch(hero, /bg-white|border-white/)
  const cover = tabs.slice(tabs.indexOf('function AboutCover'), tabs.indexOf('const ABOUT_STORY_TWO_COLUMN_FROM'))
  assert.doesNotMatch(cover, /shape === 'tall' \? 'p-3/)
  assert.match(cover, /roundCover \? '!rounded-full'/, 'a square cover is shown as its circle')
})

runTest('B: every section link shows its icon and word at every width, My List sits between Products and FAQ, the current one is marked', () => {
  const strip = surface.slice(surface.indexOf('{navItems.map((item) => {'), surface.indexOf('data-portal-nav-search-slot'))
  assert.match(strip, /<Icon className="h-4 w-4 shrink-0" \/>/)
  assert.doesNotMatch(strip, /sm:hidden/, 'the icon is not phone-only')
  assert.match(strip, /aria-current=\{selected \? 'page' : undefined\}/)
  assert.match(strip, /font-semibold/, 'the current link is bolder as well as underlined')
  assert.match(strip, /item\.key === MY_LIST_NAV_KEY \? Boolean\(listPage\)/, 'My List is current while its page is open')
  assert.match(surface, /const after = portalTabs\.findIndex\(\(tab\) => tab\.key === 'products'\)/)
  assert.match(surface, /\[\.\.\.portalTabs\.slice\(0, at\), myList, \.\.\.portalTabs\.slice\(at\)\]/)
  assert.match(read('../vite.config.ts'), /'list-checks'/, 'the icon is in the storefront icon chunk')
})

const LIVE = {
  links: { website: 'https://leang.example', facebook: 'https://www.facebook.com/share/1EuXg47WiG', instagram: 'https://instagram.com/leanggirlactik', telegram: 'https://t.me/Leangcosmetic' },
  linkLabels: {}, contactLinks: { messenger: 'https://m.me/leanggirlactik', telegram: 'https://t.me/Leangcosmetic_bot', whatsapp: '', phone: '', instagram: '' }, contactLinkLabels: {},
  showWebsite: true, showFacebook: true, showInstagram: true, showTelegram: true,
  showContactMessenger: true, showContactTelegram: true, showContactWhatsapp: false, showContactPhone: false, showContactInstagram: true,
}

runTest('C: each platform line carries its page link and its direct-message link, with the real account name', async () => {
  const { buildPortalContactEntries, buildPortalSocialFromConfig } = await import('../src/components/catalog/portalSocialLinks.ts')
  const built = buildPortalSocialFromConfig(LIVE, 'en')
  const { channels } = buildPortalContactEntries({ social: built.social, contact: built.contact, phone: '012 345 678', shopName: 'Leang Cosmetics', language: 'en' })
  const by = (platform: string) => channels.find((channel) => channel.platform === platform)
  assert.deepEqual(channels.map((channel) => channel.platform), ['facebook', 'instagram', 'telegram', 'website', 'phone'])
  assert.equal(by('facebook')?.pageHref, 'https://www.facebook.com/share/1EuXg47WiG')
  assert.equal(by('facebook')?.messageHref, 'https://m.me/leanggirlactik')
  assert.equal(by('instagram')?.pageHref, 'https://instagram.com/leanggirlactik')
  assert.equal(by('instagram')?.messageHref, 'https://ig.me/m/leanggirlactik')
  assert.equal(by('telegram')?.pageHref, 'https://t.me/Leangcosmetic')
  assert.equal(by('telegram')?.messageHref, 'https://t.me/Leangcosmetic_bot')
  assert.equal(by('website')?.messageHref, '', 'a website has no direct message')
  assert.equal(by('phone')?.pageHref, '', 'a phone has only the call')
  assert.match(by('phone')?.messageHref || '', /^tel:/)
  assert.equal(by('phone')?.messageKind, 'call')
  for (const channel of channels) assert.ok(channel.label && !channel.label.startsWith('@') && channel.label !== channel.platformName, `${channel.platform}: a real name, never a bare @`)
  const sameLink = buildPortalContactEntries({ social: built.social, contact: buildPortalSocialFromConfig({ ...LIVE, contactLinks: { ...LIVE.contactLinks, telegram: LIVE.links.telegram } }, 'en').contact, language: 'en' })
  const telegram = sameLink.channels.find((channel) => channel.platform === 'telegram')
  assert.equal(telegram?.pageHref, 'https://t.me/Leangcosmetic', 'owner: Visit and Message both show when the two links are the same')
  assert.equal(telegram?.messageHref, 'https://t.me/Leangcosmetic')
  assert.equal(sameLink.channels.filter((channel) => channel.platform === 'telegram').length, 1, 'still one row')
})

const social = (platform: string, href: string, visibleText: string) => ({ platform, links: [{ href, visibleText, accessibleName: `${platform}: ${visibleText}`, kind: 'username' }] })

runTest('C: a message link is paired with the page of the SAME account, never by position', async () => {
  const { buildPortalContactEntries } = await import('../src/components/catalog/portalSocialLinks.ts')
  const built = buildPortalContactEntries({
    social: [social('instagram', 'https://instagram.com/acct_a', 'acct_a'), social('instagram', 'https://instagram.com/acct_b', 'acct_b'), social('facebook', 'https://www.facebook.com/page.one', 'page.one'), social('facebook', 'https://www.facebook.com/page.two', 'page.two')] as never,
    contact: [social('instagram', 'https://ig.me/m/acct_b', 'acct_b'), social('messenger', 'https://m.me/page.two', 'page.two')] as never,
    language: 'en',
  })
  const row = (platform: string, label: string) => built.channels.find((channel) => channel.platform === platform && channel.label === label)
  assert.equal(row('instagram', 'acct_a')?.messageHref, '', 'A has no direct-message link: it must not borrow B\'s')
  assert.equal(row('instagram', 'acct_a')?.pageHref, 'https://instagram.com/acct_a')
  assert.equal(row('instagram', 'acct_b')?.messageHref, 'https://ig.me/m/acct_b')
  assert.equal(row('instagram', 'acct_b')?.pageHref, 'https://instagram.com/acct_b')
  assert.equal(row('facebook', 'page.one')?.messageHref, '')
  assert.equal(row('facebook', 'page.two')?.messageHref, 'https://m.me/page.two')
  const dmOnly = buildPortalContactEntries({ contact: [social('instagram', 'https://ig.me/m/only_dm', 'only_dm')] as never, language: 'en' })
  assert.deepEqual(dmOnly.channels.map((channel) => [channel.label, channel.pageHref, channel.messageHref]), [['only_dm', '', 'https://ig.me/m/only_dm']], 'a message-only account is never offered as a page to visit')
  const bot = buildPortalContactEntries({ social: [social('telegram', 'https://t.me/shop', 'shop')] as never, contact: [social('telegram', 'https://t.me/shop_bot', 'shop_bot')] as never, language: 'en' })
  assert.deepEqual(bot.channels.map((channel) => [channel.pageHref, channel.messageHref]), [['https://t.me/shop', 'https://t.me/shop_bot']], 'a bot belongs to the channel it is named after')
})

runTest('C: exactly one page and one message left unmatched on a platform are one row; two or more are never guessed', async () => {
  const { buildPortalContactEntries } = await import('../src/components/catalog/portalSocialLinks.ts')
  const rows = (socialGroups: unknown[], contactGroups: unknown[]) => buildPortalContactEntries({ social: socialGroups as never, contact: contactGroups as never, language: 'en' })
    .channels.map((channel) => [channel.platform, channel.label, channel.pageHref, channel.messageHref])
  assert.deepEqual(rows([social('facebook', 'https://www.facebook.com/share/abc', 'Sample Shop')], [social('messenger', 'https://m.me/sample.page', 'sample.page')]),
    [['facebook', 'Sample Shop', 'https://www.facebook.com/share/abc', 'https://m.me/sample.page']], 'a label on the page only')
  const numeric = { platform: 'messenger', links: [{ href: 'https://m.me/123456789', visibleText: 'Messenger', accessibleName: 'Messenger', kind: 'platform' }] }
  assert.deepEqual(rows([social('facebook', 'https://www.facebook.com/sample.page', 'sample.page')], [numeric]),
    [['facebook', 'sample.page', 'https://www.facebook.com/sample.page', 'https://m.me/123456789']], 'a numeric Messenger id')
  assert.deepEqual(rows([social('instagram', 'https://instagram.com/shop_ig', 'shop_ig')], [social('instagram', 'https://ig.me/m/other_name', 'other_name')]),
    [['instagram', 'shop_ig', 'https://instagram.com/shop_ig', 'https://ig.me/m/other_name']], 'one and one, other names')
  assert.deepEqual(rows([social('facebook', 'https://www.facebook.com/one', 'one'), social('facebook', 'https://www.facebook.com/two', 'two')], [social('messenger', 'https://m.me/three', 'three')]),
    [['facebook', 'one', 'https://www.facebook.com/one', ''], ['facebook', 'two', 'https://www.facebook.com/two', ''], ['messenger', 'three', '', 'https://m.me/three']], 'two pages and one message stay apart')
  assert.deepEqual(rows([social('facebook', 'https://www.facebook.com/one', 'one')], [social('messenger', 'https://m.me/two', 'two'), social('messenger', 'https://m.me/three', 'three')]),
    [['facebook', 'one', 'https://www.facebook.com/one', ''], ['messenger', 'two', '', 'https://m.me/two'], ['messenger', 'three', '', 'https://m.me/three']], 'one page and two messages stay apart')
  assert.deepEqual(rows([social('facebook', 'https://www.facebook.com/one', 'one'), social('facebook', 'https://www.facebook.com/two', 'two')], [social('messenger', 'https://m.me/two', 'two'), social('messenger', 'https://m.me/zed', 'zed')]),
    [['facebook', 'one', 'https://www.facebook.com/one', 'https://m.me/zed'], ['facebook', 'two', 'https://www.facebook.com/two', 'https://m.me/two']], 'names match first; the one page and one message left over pair')
})

runTest('C: a row with no usable action is not drawn (an http link is dropped, so is its row)', async () => {
  const { buildPortalContactEntries, safeContactHref } = await import('../src/components/catalog/portalSocialLinks.ts')
  assert.equal(safeContactHref('http://shop.example'), '')
  assert.equal(safeContactHref('javascript:alert(1)'), '')
  assert.equal(safeContactHref('//shop.example'), '')
  assert.equal(safeContactHref('https://shop.example'), 'https://shop.example')
  assert.equal(safeContactHref('tel:+85512345678'), 'tel:+85512345678')
  const built = buildPortalContactEntries({
    social: [social('website', 'http://shop.example', 'shop.example'), social('facebook', 'http://www.facebook.com/plain', 'plain'), social('tiktok', 'https://tiktok.com/@ok', 'ok')] as never,
    contact: [social('messenger', 'https://m.me/plain', 'plain')] as never,
    language: 'en',
  })
  assert.deepEqual(built.channels.map((channel) => channel.platform), ['messenger', 'tiktok'])
  assert.deepEqual([built.channels[0].pageHref, built.channels[0].messageHref], ['', 'https://m.me/plain'], 'the http page is dropped, the https message stays')
  for (const channel of built.channels) assert.ok(channel.pageHref || channel.messageHref, `${channel.platform} has an action`)
})

runTest('C: an unusable page is dropped BEFORE the one-and-one pairing, so it cannot take in the leftover message', async () => {
  const { buildPortalContactEntries } = await import('../src/components/catalog/portalSocialLinks.ts')
  const built = buildPortalContactEntries({
    social: [social('facebook', 'http://www.facebook.com/old.page', 'old.page')] as never,
    contact: [social('messenger', 'https://m.me/new_name', 'new_name')] as never,
    language: 'en',
  })
  assert.deepEqual(built.channels.map((channel) => [channel.platform, channel.label, channel.pageHref, channel.messageHref]), [['messenger', 'new_name', '', 'https://m.me/new_name']], 'the message keeps its own name and the dead page label is not borrowed')
  const usable = buildPortalContactEntries({
    social: [social('facebook', 'https://www.facebook.com/old.page', 'old.page')] as never,
    contact: [social('messenger', 'https://m.me/new_name', 'new_name')] as never,
    language: 'en',
  })
  assert.deepEqual(usable.channels.map((channel) => [channel.platform, channel.pageHref, channel.messageHref]), [['facebook', 'https://www.facebook.com/old.page', 'https://m.me/new_name']], 'a usable page still takes the one leftover message')
})

runTest('B: Saved does not mark My List current, and My List opens from Saved', () => {
  const strip = surface.slice(surface.indexOf('{navItems.map((item) => {'), surface.indexOf('data-portal-nav-search-slot'))
  assert.match(strip, /item\.key === MY_LIST_NAV_KEY \? Boolean\(listPage\) && listSegment !== 'saved'/)
  assert.match(strip, /\(selected \? undefined : onOpenList\?\.\(\)\)/, 'a click on My List does nothing only while My List itself is current')
  assert.match(page, /listSegment=\{listView\}/)
})

runTest('M2: a hash that names no section or list page is ignored while the page is open (the skip link)', () => {
  const follow = page.slice(page.indexOf('followAddressRef.current = () => {'), page.indexOf('const onHashChange'))
  assert.match(follow, /const target = readSectionHash\(\)\n\s+if \(!target\.tab && !target\.list\) return\n/)
})

runTest('C: the panel draws only safe links and has one entry point', () => {
  const dock = read('../src/components/catalog/PortalDock.tsx')
  assert.match(read('../src/components/catalog/portalSocialLinks.ts'), /export const safeContactHref = \(href: string\): string => \(\/\^\(\?:https:\\\/\\\/\|tel:\)\/i\.test\(href\) \? href : ''\)/)
  assert.match(dock, /import \{ groupByPlatform, safeContactHref \} from '\.\/portalSocialLinks\.ts'/, 'one allow-list, not a second copy')
  assert.match(dock, /rel=\{external \? 'noopener noreferrer' : undefined\}/)
  assert.equal((dock.match(/data-portal-header-button="contact"/g) || []).length, 1, 'one Contact button')
  assert.match(dock, /data-portal-contact-action=\{?kind\}?|data-portal-contact-action=/)
})

runTest('A: the header controls: Contact, Saved, Account, Language, Theme; only under 360 px do Language and Theme go behind one More button', () => {
  const dock = read('../src/components/catalog/PortalDock.tsx')
  const controls = dock.slice(dock.indexOf('export function PortalHeaderControls'))
  for (const name of ['contact', 'saved', 'account', 'language', 'theme', 'more']) assert.match(controls, new RegExp(`data-portal-header-button="${name}"`))
  assert.match(controls, /themeButton\(true\)/)
  assert.match(controls, /<span className="min-\[360px\]:hidden">/, 'More shows only below 360 px')
  assert.match(controls, /<span className="max-\[359px\]:hidden">/, 'Language stands in the row from 360 px')
  assert.match(dock, /const HEADER_BUTTON = `[^`]*h-11 w-11/, '44 px targets')
  assert.match(page, /contactChannels=\{contactChannels\}/)
  assert.doesNotMatch(surface, /<PortalDock\b/, 'the floating menu is gone: it would hold only Contact, which the header has')
})

await Promise.all(pending)
if (failed > 0) process.exit(1)
