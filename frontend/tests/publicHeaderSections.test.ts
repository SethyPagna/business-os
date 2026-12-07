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
  assert.equal(sameLink.channels.find((channel) => channel.platform === 'telegram')?.pageHref, '', 'one link twice is one action')
})

runTest('C: the panel draws only safe links and has one entry point', () => {
  const dock = read('../src/components/catalog/PortalDock.tsx')
  assert.match(dock, /const safeContactHref = \(href: string\): string => \(\/\^\(\?:https:\\\/\\\/\|tel:\)\/i\.test\(href\) \? href : ''\)/)
  assert.match(dock, /rel=\{external \? 'noopener noreferrer' : undefined\}/)
  assert.equal((dock.match(/data-portal-header-button="contact"/g) || []).length, 1, 'one Contact button')
  assert.match(dock, /data-portal-contact-action=\{?kind\}?|data-portal-contact-action=/)
})

runTest('A: the header controls: Contact, Saved, Account, Language, Theme; on a phone Language and Theme go behind one More button', () => {
  const dock = read('../src/components/catalog/PortalDock.tsx')
  const controls = dock.slice(dock.indexOf('export function PortalHeaderControls'))
  for (const name of ['contact', 'saved', 'account', 'language', 'theme', 'more']) assert.match(controls, new RegExp(`data-portal-header-button="${name}"`))
  assert.match(controls, /themeButton\(true\)/)
  assert.match(controls, /<span className="sm:hidden">/, 'More shows only below 640 px')
  assert.match(dock, /const HEADER_BUTTON = `[^`]*h-11 w-11/, '44 px targets')
  assert.match(page, /contactChannels=\{contactChannels\}/)
  assert.doesNotMatch(surface, /<PortalDock\b/, 'the floating menu is gone: it would hold only Contact, which the header has')
})

await Promise.all(pending)
if (failed > 0) process.exit(1)
