// Lock for the storefront legal pages (N45).
//
// The policy text is declared in components/catalog/legal/legalContent.ts --
// the storefront cannot afford to pull the ~1MB admin packs onto a phone just
// to render a policy page -- and MIRRORED into src/lang/en.json + km.json,
// the same "declared inline, locked against the pack" shape AppContext's
// CORE_ENGLISH_PACK already uses. This test is the lock:
//
//   1. every portal_legal_* key exists in EN and in KM (no half-translated key)
//   2. every key exists in en.json AND km.json with byte-identical text
//   3. the packs carry no portal_legal_* key the module does not declare
//   4. every section/table key the pages render actually resolves
//   5. Khmer really is Khmer (not an English string copied across)
//   6. interpolation fills the business details and leaves no {placeholder}
//   7. "Last updated" renders dd/mm/yyyy, day-first
//
// Run: node tests/portalLegalContent.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  LEGAL_PAGE_ORDER,
  LEGAL_PAGE_SECTIONS,
  LEGAL_PAGE_TITLE_KEY,
  LEGAL_STORAGE_ROWS,
  PORTAL_LEGAL_CONSENT_VERSION,
  PORTAL_LEGAL_EN,
  PORTAL_LEGAL_KM,
  PORTAL_LEGAL_LAST_UPDATED_ISO,
  formatLegalLastUpdated,
  interpolateLegal,
  isLegalPageKey,
  legalText,
} from '../src/components/catalog/legal/legalContent.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const readPack = (name: string): Record<string, unknown> =>
  JSON.parse(fs.readFileSync(path.join(here, '..', 'src', 'lang', name), 'utf8')) as Record<string, unknown>
const en = readPack('en.json')
const km = readPack('km.json')

const enKeys = Object.keys(PORTAL_LEGAL_EN).sort()
const kmKeys = Object.keys(PORTAL_LEGAL_KM).sort()

// 1. no half-translated key
assert.deepEqual(enKeys, kmKeys, 'legalContent EN and KM declare different keys')
assert.ok(enKeys.length > 60, `expected the full policy set, found ${enKeys.length} keys`)
for (const key of enKeys) {
  assert.match(key, /^portal_legal_[a-z0-9_]+$/, `${key} is outside this lane's portal_legal_* namespace`)
}

// 2 + 3. the packs mirror the module exactly
for (const key of enKeys) {
  assert.equal(typeof en[key], 'string', `en.json is missing ${key}`)
  assert.equal(typeof km[key], 'string', `km.json is missing ${key}`)
  assert.equal(en[key], PORTAL_LEGAL_EN[key], `en.json drifted from legalContent for ${key}`)
  assert.equal(km[key], PORTAL_LEGAL_KM[key], `km.json drifted from legalContent for ${key}`)
}
for (const pack of [en, km]) {
  for (const key of Object.keys(pack)) {
    if (!key.startsWith('portal_legal_')) continue
    assert.ok(enKeys.includes(key), `pack carries ${key} which legalContent does not declare`)
  }
}

// 4. every key the pages render resolves in both languages
const rendered = new Set<string>()
for (const page of LEGAL_PAGE_ORDER) {
  rendered.add(LEGAL_PAGE_TITLE_KEY[page])
  const sections = LEGAL_PAGE_SECTIONS[page]
  assert.ok(sections.length >= 5, `${page} has too few sections`)
  for (const section of sections) {
    rendered.add(section.heading)
    for (const body of section.bodies) rendered.add(body)
  }
}
for (const row of LEGAL_STORAGE_ROWS) {
  rendered.add(row.kindKey)
  rendered.add(row.purposeKey)
  rendered.add(row.lifetimeKey)
}
for (const key of [...rendered].sort()) {
  assert.ok(legalText('en', key), `English text missing for rendered key ${key}`)
  assert.ok(legalText('km', key), `Khmer text missing for rendered key ${key}`)
}
assert.equal(legalText('fr', 'portal_legal_privacy_title'), PORTAL_LEGAL_EN.portal_legal_privacy_title)
assert.equal(legalText('en', 'portal_legal_not_a_key'), '')
// lib/portalSession.ts slides a session only once SLIDE_AFTER_FRACTION (0.5)
// of its window has passed; G38 P0 states that plainly instead of 'may renew'.
assert.match(PORTAL_LEGAL_EN.portal_legal_store_session_l, /If you use your account after the first 200 days, this cookie is renewed for 399 days from that day/, 'the cookie row must describe conditional session renewal')
assert.doesNotMatch(PORTAL_LEGAL_EN.portal_legal_store_session_l, /each time|every visit/i, 'the policy overstates how often the server slides a session')

// The cookie table must enumerate the storage this storefront really writes.
const storageNames = LEGAL_STORAGE_ROWS.map((row) => row.name)
for (const expected of [
  'bos_portal',
  'business-os-portal-bucket-v1',
  'business-os-portal-wishlist-v1',
  'business-os:portal-translate-target',
]) {
  assert.ok(storageNames.includes(expected), `cookie policy does not disclose ${expected}`)
}
// ...and the names must still be the ones the code writes.
const source = (rel: string) => fs.readFileSync(path.join(here, '..', 'src', rel), 'utf8')
const bucketSource = source('components/catalog/portalBucket.ts')
assert.match(bucketSource, /'business-os-portal-bucket-v1'/, 'the bucket storage key moved; update the cookie policy')
assert.match(bucketSource, /'business-os-portal-wishlist-v1'/, 'the wishlist storage key moved; update the cookie policy')
assert.match(source('components/catalog/portalLanguageOptions.ts'), /'business-os:portal-translate-target'/, 'the language storage key moved; update the cookie policy')
// The storefront keeps no saved copy of the shop (owner rule); it only removes the old one.
assert.equal(storageNames.includes('business-os-catalog-portal-cache'), false, 'the cookie policy still lists the retired storefront cache')
assert.doesNotMatch(source('components/catalog/publicFirstPaint.ts'), /setItem\(RETIRED_PORTAL_CACHE_KEY/, 'the storefront writes its saved copy again; disclose it in the cookie policy')
// Owner, 21 Nov 2026: the About map loads without asking, so the policy lists no map-consent storage and the click-to-load component is gone.
assert.equal(storageNames.includes('business-os-portal-map-consent-v1'), false, 'the cookie policy still lists the retired map-consent key')
assert.equal(fs.existsSync(path.join(here, '..', 'src', 'components', 'catalog', 'legal', 'PortalEmbedConsent.tsx')), false, 'the click-to-load map component is back')
assert.equal('portal_legal_map_consent_revoke' in PORTAL_LEGAL_EN || 'portal_legal_store_map_consent_p' in PORTAL_LEGAL_EN, false, 'a map-consent string is back in English')
assert.equal('portal_legal_map_consent_revoke' in PORTAL_LEGAL_KM || 'portal_legal_store_map_consent_p' in PORTAL_LEGAL_KM, false, 'a map-consent string is back in Khmer')
// Owner, 21 Nov 2026 (A63, "Live Google map"): the About map loads straight away, with no consent click. It is the shop's own live embed:
// lazy, no referrer beyond the origin, a translated title.
const secondary = source('components/catalog/CatalogSecondaryTabs.tsx')
assert.match(secondary, /<iframe\s+src=\{mapEmbedUrl \|\| ''\}[\s\S]*?loading="lazy"[\s\S]*?referrerPolicy=\{PORTAL_MAP_FRAME_REFERRER\}/, 'the live map is a lazy iframe with a safe referrer policy')
assert.match(source('components/catalog/portalEditorUtils.ts'), /PORTAL_MAP_FRAME_REFERRER = 'strict-origin-when-cross-origin'/, 'the one referrer value is the origin-only policy')
assert.doesNotMatch(secondary, /PortalEmbedConsent/, 'About no longer goes through the click-to-load gate')

// The standing storefront notice used to end on "YOUR PRIVACY IS OUR PRIORITY"; an
// assurance with no policy behind it is exactly the unsupported claim the
// Law on Consumer Protection reaches, so any such sentence must carry the link.
const noPayment = source('components/catalog/PortalNoPaymentNotice.tsx')
// The overhaul dropped that sentence: the notice is the one payment line and makes no privacy promise. If one ever returns it must link the policy.
const noPaymentCode = noPayment.replace(/^\/\/.*$/gm, '')
if (/privacy/i.test(noPaymentCode)) {
  assert.match(noPayment, /<LegalInlineLink page="privacy"/, 'the privacy promise has no privacy policy behind it')
  assert.match(noPayment, /LEGAL_PAGE_TITLE_KEY.privacy/, 'the link label must come from the legal pack, not a hardcoded string')
}
assert.match(noPaymentCode, /noPaymentLine/, 'the notice is the one payment line')

// The AI panel carries TWO notices: the merchant's editable disclaimer, and
// the app's own, which says the shopper is talking to software, that the
// question leaves the shop, and where a health question actually belongs.
// The second one must not be reachable from the portal editor -- a notice a
// merchant can shorten to nothing is not a notice.
assert.match(secondary, /fillAiProviderTemplate\(language === 'km' \? ASSISTANT_AUTOMATED_KM : ASSISTANT_AUTOMATED_EN/, 'the automated-assistant notice must render beside the AI panel')
const automated = (secondary.match(/const ASSISTANT_AUTOMATED_EN = '([^']*)'/) || [])[1] || ''
for (const phrase of [/automated/i, /not medical advice/i, /third-party AI provider/i, /30 days/, /pharmacist or doctor/i]) {
  assert.match(automated, phrase, `the assistant notice no longer says ${phrase}`)
}
assert.match(secondary, /const ASSISTANT_AUTOMATED_KM = '[^']*[ក-៿]/, 'the assistant notice must ship a real Khmer string, not an English fallback')
assert.doesNotMatch(secondary, /aiDisclaimer \|\| copy\('assistantAutomatedNotice'/, 'the safety notice must not be a merchant-editable field')

// 5. Khmer is really Khmer
const KHMER = /[ក-៿]/
for (const key of enKeys) {
  const value = PORTAL_LEGAL_KM[key]
  assert.ok(value.trim().length > 0, `${key} has empty Khmer`)
  // Every Khmer string must contain Khmer script, and must not be the English
  // string copied across. The type cell reads "Cookie" in both (owner, 27 Dec 2026).
  if (key === 'portal_legal_kind_cookie') { assert.equal(value, 'Cookie'); continue }
  assert.ok(KHMER.test(value), `${key} Khmer contains no Khmer script: ${value}`)
  assert.notEqual(value, PORTAL_LEGAL_EN[key], `${key} Khmer is the English string`)
}
assert.doesNotMatch(JSON.stringify(PORTAL_LEGAL_KM), /�/, 'Khmer content contains replacement characters')

// 6. interpolation
const details = {
  name: 'Leang Beauty',
  legalName: 'Leang Beauty Co., Ltd.',
  registrationNumber: 'KH-0001',
  address: 'Street 271, Phnom Penh',
  phone: '012 345 678',
  email: 'hello@example.com',
}
const who = interpolateLegal(PORTAL_LEGAL_EN.portal_legal_privacy_who_b, details, 2026)
assert.match(who, /verified business details above/i, 'the policy must point to the rendered verified-details card')
const legalPages = source('components/catalog/legal/LegalPages.tsx')
assert.match(legalPages, /\[text\('portal_legal_identity_legal_name'\), details\.legalName\]/, 'the verified registered name is not rendered in the business-details card')
assert.doesNotMatch(who, /\{legalName\}/)
// A missing registered name must never be silently replaced with the trade
// name. Rendered policy text avoids the placeholder until the field exists.
const fallback = interpolateLegal('{legalName}', { ...details, legalName: '' }, 2026)
assert.equal(fallback, '{legalName}')
const rights = interpolateLegal(PORTAL_LEGAL_EN.portal_legal_footer_rights, details, 2026)
assert.equal(rights, 'Site operated by Leang Beauty.')
// No rendered string may leave an unfilled placeholder once interpolated.
for (const key of [...rendered, 'portal_legal_template_notice', 'portal_legal_footer_rights', 'portal_legal_footer_content_concerns', 'portal_legal_last_updated']) {
  for (const target of ['en', 'km']) {
    const filled = interpolateLegal(legalText(target, key), details, 2026)
    assert.doesNotMatch(filled, /\{(name|legalName|registration|address|phone|email|year|date)\}/, `${target}.${key} left a placeholder unfilled`)
  }
}

// The concerns route carries a real address without inventing a response or
// deletion deadline the business has not verified.
const takedown = interpolateLegal(PORTAL_LEGAL_EN.portal_legal_footer_content_concerns, details, 2026)
assert.match(takedown, /hello@example\.com/, 'the takedown line must resolve to the configured address')
assert.doesNotMatch(takedown, /business days|within \d+/i, 'the policy invents an unverified response deadline')
assert.match(PORTAL_LEGAL_KM.portal_legal_footer_content_concerns, /\{email\}/, 'the Khmer takedown line must interpolate the same address')
const footerSource = fs.readFileSync(path.join(here, '..', 'src', 'components', 'catalog', 'legal', 'LegalPages.tsx'), 'utf8')
assert.match(
  footerSource,
  /details\.email \? \([\s\S]{0,200}portal_legal_footer_content_concerns/,
  'the takedown line must render only when an address is configured',
)

// 7. day-first date, and a consent version tied to it
assert.match(PORTAL_LEGAL_LAST_UPDATED_ISO, /^\d{4}-\d{2}-\d{2}$/)
assert.equal(formatLegalLastUpdated('2026-09-07'), '07/09/2026')
// The day of the release stands in legalContent.ts alone: a release that moves changes that one line.
assert.ok(PORTAL_LEGAL_LAST_UPDATED_ISO > '2026-12-28', 'the sentences about signing in with Telegram moved the shown date')
assert.equal(formatLegalLastUpdated(), PORTAL_LEGAL_LAST_UPDATED_ISO.split('-').reverse().join('/'))
assert.ok(PORTAL_LEGAL_CONSENT_VERSION > 'portal-legal-2026-10-20', 'owner, 28 Dec 2026: with the sentences about Telegram the consent version goes one step up')
assert.ok(PORTAL_LEGAL_CONSENT_VERSION.slice('portal-legal-'.length) <= PORTAL_LEGAL_LAST_UPDATED_ISO, 'a consent version is never newer than the shown date')

// 8. Owner, 30 Sep 2026: welcoming privacy and terms texts that stay safe for the shop.
const pageText = (page: 'privacy' | 'terms', target: 'en' | 'km') =>
  LEGAL_PAGE_SECTIONS[page].flatMap((section) => [section.heading, ...section.bodies]).map((key) => interpolateLegal(legalText(target, key), details, 2026)).join('\n')
const privacyEn = pageText('privacy', 'en')
const privacyKm = pageText('privacy', 'km')
const termsEn = pageText('terms', 'en')
const termsKm = pageText('terms', 'km')
// Points are coming soon, so no policy may promise a points or loyalty programme.
for (const [key, value] of Object.entries(PORTAL_LEGAL_EN)) {
  assert.doesNotMatch(value, /\b(?:points?|rewards?|redeem\w*|redemption|loyalty)\b/i, `en ${key} still promises points: ${value}`)
}
for (const [key, value] of Object.entries(PORTAL_LEGAL_KM)) {
  assert.doesNotMatch(value, /ពិន្ទុ|រង្វាន់|ប្ដូរយក|ប្តូរយក|ស្មោះត្រង់|ភក្ដីភាព/, `km ${key} still promises points: ${value}`)
}
assert.ok(!('portal_legal_terms_membership_h' in PORTAL_LEGAL_EN), 'the "Membership and points" section is gone')
// Owner, 20 Oct 2026: plain factual copy -- the welcome opener and the effort/gladness sentences are gone.
assert.doesNotMatch(legalText('en', LEGAL_PAGE_SECTIONS.privacy[0].bodies[0]), /welcome/i, 'the privacy policy opens with a welcome')
assert.doesNotMatch(legalText('km', LEGAL_PAGE_SECTIONS.privacy[0].bodies[0]), /ស្វាគមន៍/, 'the Khmer privacy policy opens with a welcome')
// Account details exist only to know who is who and for safety; no billing details are kept or asked for.
assert.match(privacyEn, /only[^.]*know who is who[^.]*safe/i, 'the privacy policy says account details are kept only to know who is who and for safety')
assert.match(privacyKm, /ដឹងថានរណាជានរណា[^។]*សុវត្ថិភាព/, 'the Khmer privacy policy says the same')
for (const [text, where] of [[privacyEn, 'privacy'], [termsEn, 'terms']] as const) {
  assert.match(text, /(?:do not keep|keep no) billing information[^.]*never (?:ask|collect)/i, `the ${where} text says no billing information is kept or asked for`)
  assert.match(text, /payment details are never collected through this site|never collect payment details through this site/i, `the ${where} text says payment details are never collected through the site`)
  // The scam warning: bank details, card numbers and passwords, even for someone claiming to be the shop.
  assert.match(text, /bank details, card numbers or passwords/i, `the ${where} text names bank details, card numbers and passwords`)
  assert.match(text, /even (?:someone who says they are from our shop|if they say they are us)/i, `the ${where} text warns about someone claiming to be the shop`)
  assert.match(text, /scam/i, `the ${where} text calls it a scam`)
}
for (const [text, where] of [[privacyKm, 'privacy'], [termsKm, 'terms']] as const) {
  assert.match(text, /មិនរក្សាទុកព័ត៌មានទូទាត់ប្រាក់/, `the Khmer ${where} text says no billing information is kept`)
  for (const word of ['ធនាគារ', 'លេខកាត', 'ពាក្យសម្ងាត់', 'បោកប្រាស់']) assert.ok(text.includes(word), `the Khmer ${where} scam warning names ${word}`)
  assert.match(text, /ទោះបី[^។]*(?:ហាងយើង|ជាយើង)/, `the Khmer ${where} text warns about someone claiming to be the shop`)
}
// The brand-enquiry route stays.
assert.match(PORTAL_LEGAL_EN.portal_legal_terms_ip_b, /belong to their owners[\s\S]*contact the shop using the verified details above/)
assert.match(PORTAL_LEGAL_KM.portal_legal_terms_ip_b, /ម្ចាស់សិទ្ធិ[\s\S]*សូមទាក់ទងហាង/)
// Short and plain: the text may not grow past the 30 Sep rewrite plus the picture-review disclosure, the 7-day returns section, the age-16 wording and the assistant provider section and the one sentence that says translation is paused while signed in. Owner, 21 Nov 2026: the translator-safe rewording says each fact in a full short sentence (no clause chains), which costs 145 words: 1,217 English words now, and the cap moved with it.
const words = (text: string) => text.split(/\s+/).filter(Boolean).length
// 1237 since 28 Dec 2026: plus the one sentence that says earlier contact details stay in the record of changes and on past purchases (20 words).
// 1527 since release 47: the one sentence on Turso (17 words), shown only where the shop's records are at Turso, plus the sentences about signing in with Telegram, approved by the owner word for word (268 words, portalLegalTelegram.test.ts),
// and "If you continue with Telegram," before the one on devices, which is not true for a shop without that button.
assert.ok(words(privacyEn) + words(termsEn) <= 1527, `privacy + terms run ${words(privacyEn) + words(termsEn)} English words; keep them short`)

// Page keys
assert.equal(isLegalPageKey('privacy'), true)
assert.equal(isLegalPageKey('cookies'), true)
assert.equal(isLegalPageKey('refunds'), false)
assert.deepEqual([...LEGAL_PAGE_ORDER], ['privacy', 'terms', 'cookies'])

// The template disclaimer must be present and must not claim to be advice.
assert.match(PORTAL_LEGAL_EN.portal_legal_template_notice, /template/i)
assert.match(PORTAL_LEGAL_EN.portal_legal_template_notice, /not legal advice/i)
assert.doesNotMatch(footerSource, /fill\('portal_legal_template_notice'\)|text\('portal_legal_template_notice'\)/, 'the public policy reader renders an internal template warning')
// Governing law is Cambodia, stated once.
assert.match(PORTAL_LEGAL_EN.portal_legal_terms_law_b, /Kingdom of Cambodia/)

console.log(`PASS portalLegalContent: ${enKeys.length} keys mirrored in en.json + km.json, ${LEGAL_STORAGE_ROWS.length} storage rows disclosed`)
