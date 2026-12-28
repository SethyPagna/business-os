// P-public-9 (owner, 2026-09-25): About overhaul + a real storefront footer
// with contact, quick links, social links and policies.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PORTAL_LEGAL_EN, PORTAL_LEGAL_KM } from '../src/components/catalog/legal/legalContent.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (relative: string) => fs.readFileSync(path.join(here, '..', relative), 'utf8').replace(/\r\n/g, '\n')
const footer = read('src/components/catalog/legal/LegalPages.tsx')
const surface = read('src/components/catalog/CatalogPreviewSurface.tsx')
const publicPage = read('src/components/catalog/PublicCatalogPage.tsx')
const tabs = read('src/components/catalog/CatalogSecondaryTabs.tsx')

// 1. Footer columns: each renders only with content; all targets >= 40px.
assert.match(footer, /quickLinks = \[\],\s*socialLinks = \[\],/, 'both new props are optional (CatalogPage mounts the footer without them)')
assert.match(footer, /\{quickLinks\.length \? \(\s*<nav aria-label=\{text\('portal_legal_footer_quick_links'\)\}/)
assert.match(footer, /\{socialLinks\.length \? \(\s*<div className="min-w-0" data-portal-footer-social="true">/)
assert.match(footer, /href=\{link\.value\} target="_blank" rel="noreferrer"/, 'social links open outside and drop the referrer')
assert.match(footer, /data-portal-footer-policies="true"/, 'policies stay in the footer')
assert.match(footer, /FOOTER_LINK_CLASS = 'inline-flex min-h-10/, 'footer links are 40px touch targets')
assert.match(footer, /grid max-w-5xl gap-6 sm:grid-cols-2 lg:grid-cols-4/, 'columns stack on a phone')

// 2. Quick links come from the surface's own tabs, for every footer caller.
assert.match(surface, /isValidElement<PortalFooterProps>\(footer\)\s*\? cloneElement\(footer, \{ quickLinks: portalTabs\.map/)
assert.match(surface, /\{footerWithQuickLinks\}/)
assert.doesNotMatch(surface, /^\s*\{footer\}\s*$/m, 'the raw footer node is no longer mounted')
assert.match(publicPage, /<PortalFooter [^>]*socialLinks=\{socialLinks\}/, 'the storefront hands the footer its configured social links')

// 3. Headings exist in both languages, and km is not English.
for (const key of ['portal_legal_footer_contact', 'portal_legal_footer_quick_links'] as const) {
  assert.ok(PORTAL_LEGAL_EN[key], `en ${key}`)
  assert.ok(PORTAL_LEGAL_KM[key], `km ${key}`)
  assert.notEqual(PORTAL_LEGAL_EN[key], PORTAL_LEGAL_KM[key], `km ${key} is untranslated`)
}

// The social column is headed Contact (it carries the Contact names); the Follow us heading is retired.
const socialColumn = footer.slice(footer.indexOf('data-portal-footer-social="true"'), footer.indexOf('data-portal-footer-policies="true"'))
assert.ok(socialColumn.includes("text('portal_legal_footer_contact')"), 'the social column heading is Contact')
assert.doesNotMatch(footer, /portal_legal_footer_follow/, 'the Follow us heading is back')
assert.equal(PORTAL_LEGAL_EN.portal_legal_footer_contact, 'Contact')
assert.equal('portal_legal_footer_follow' in PORTAL_LEGAL_EN, false, 'the Follow us key is back in the English pack')
assert.equal('portal_legal_footer_follow' in PORTAL_LEGAL_KM, false, 'the Follow us key is back in the Khmer pack')

// Google Translate runs on this page for four languages: names, numbers and addresses are left alone, labels and sentences stay translatable.
const footerBody = footer.slice(footer.indexOf('const details'), footer.indexOf('data-portal-footer-policies="true"'))
for (const value of ['details.name', 'details.legalName', 'details.registrationNumber', 'details.address', 'details.phone', 'details.email']) {
  const token = '{' + value + '}'
  let from = 0
  let sites = 0
  for (let at = footerBody.indexOf(token, from); at >= 0; at = footerBody.indexOf(token, from)) {
    from = at + token.length
    if (footerBody.charAt(at - 1) === String.fromCharCode(36)) continue // a template literal in script code, not an element
    sites += 1
    const marked = footerBody.lastIndexOf('translate="no"', at)
    assert.ok(marked > footerBody.lastIndexOf('</', at) && at - marked < 220, `${value} must sit inside an element with translate="no"`)
    assert.ok(footerBody.lastIndexOf('notranslate', at) > footerBody.lastIndexOf('</', at) - 1, `${value} must carry the notranslate class`)
  }
  assert.ok(sites > 0, `${value} is shown in the footer`)
}
assert.ok(!footerBody.includes('{telegramLink.label}'), 'the takedown sentence points at the page and no longer repeats the Telegram handle')
const accountRow = footer.slice(footer.indexOf('function footerAccount('), footer.indexOf('export function', footer.indexOf('function footerAccount(')))
assert.ok(accountRow.includes('<span className="notranslate" translate="no"><PortalSocialText'), 'the account names in the Contact column are not translated')
assert.equal(socialColumn.match(/footerAccount\(/g)?.length, 2, 'every account of the column, alone or in a group, is that row')
assert.ok(!footerBody.includes('translate="no">{link.label}'), 'quick-link labels stay translatable')
assert.ok(!footerBody.includes("translate=\"no\">{text("), 'footer labels and headings stay translatable')
const identityCard = footer.slice(footer.indexOf('function BusinessIdentityCard'), footer.indexOf('function StorageTable'))
assert.ok(identityCard.includes('<dd className="notranslate') && identityCard.includes('translate="no">{value}</dd>'), 'identity card values are not translated')
assert.ok(!identityCard.includes('<dt className="notranslate'), 'identity card labels stay translatable')

// 4. About: the story no longer prints twice (hero intro used to fall back
//    to it), and on a phone the story comes before the contact tray.
assert.doesNotMatch(tabs, /previewConfig\.intro \|\| storyText/, 'the hero intro falls back to the story again')
assert.match(tabs, /const introText = configuredIntro && configuredIntro !== storyText \? configuredIntro : ''/)
const about = tabs.slice(tabs.indexOf('function CatalogAboutSection'), tabs.indexOf('function CatalogFaqSection'))
assert.ok(about.indexOf('<OwnerText text={storyText} />') < about.indexOf('data-portal-contact-tray="true"'), 'story card precedes the contact tray in DOM order')
assert.doesNotMatch(about, /h-9 min-w-9/, 'social buttons are 40px targets')
console.log('PASS storefront footer columns and About story order')
