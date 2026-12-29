// What the policies say about signing in with Telegram, as the owner approved it on 28 Dec 2026: every sentence, in English and Khmer,
// stands in the text, in both language packs and on the page the customer opens. That the shop does what they say is held by
// cloudflare/scripts/test-portal-telegram-promises-pure.cjs. The sentence on devices got its first words on 29 Dec, so that it is true without the button.
//
// Run: node tests/portalLegalTelegram.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { resolveStorefrontCopy } from '../src/components/catalog/portalLanguagePacks.ts'
import { LEGAL_STORAGE_ROWS, PORTAL_LEGAL_EN, PORTAL_LEGAL_KM } from '../src/components/catalog/legal/legalContent.ts'

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')

type Page = 'privacy' | 'terms' | 'cookies'
const APPROVED: ReadonlyArray<{ page: Page; key: string; en: string; km: string }> = [
  {
    page: 'privacy', key: 'portal_legal_privacy_collect_list',
    en: 'If you continue with Telegram, we keep your phone number, your Telegram name and your Telegram account number with your account. We see what you send to our bot and do not keep it. We cannot see your Telegram password, your other chats or your contact list.',
    km: 'បើអ្នកបន្តជាមួយ Telegram យើងរក្សាទុកលេខទូរស័ព្ទ ឈ្មោះ Telegram និងលេខគណនី Telegram របស់អ្នក ជាមួយគណនីរបស់អ្នក។ យើងឃើញអ្វីដែលអ្នកផ្ញើទៅបូតរបស់យើង ហើយមិនរក្សាទុកវាទេ។ យើងមិនអាចឃើញពាក្យសម្ងាត់ Telegram ការសន្ទនាផ្សេងទៀត ឬបញ្ជីទំនាក់ទំនងរបស់អ្នកឡើយ។',
  },
  {
    page: 'privacy', key: 'portal_legal_privacy_why_b',
    en: 'We use your Telegram account number only to recognise you when you sign in. We do not send you advertising through the sign-in bot.',
    km: 'យើងប្រើលេខគណនី Telegram របស់អ្នកសម្រាប់តែស្គាល់អ្នកពេលអ្នកចូលគណនី។ យើងមិនផ្ញើការផ្សាយពាណិជ្ជកម្មតាមបូតចូលគណនីទេ។',
  },
  {
    page: 'privacy', key: 'portal_legal_privacy_basis_b',
    en: 'With Telegram, you agree by pressing "Continue with Telegram"; the line under the button says so.',
    km: 'ជាមួយ Telegram អ្នកយល់ព្រមដោយចុច «បន្តជាមួយ Telegram»។ បន្ទាត់នៅក្រោមប៊ូតុងបញ្ជាក់រឿងនេះ។',
  },
  {
    page: 'privacy', key: 'portal_legal_privacy_retention_b',
    en: 'We delete a Telegram sign-in that was not finished within 2 days. When we close your account, we delete its phone number, Telegram account number, email, password hash and saved lists at once, and you are signed out on every device. We keep the name, the membership ID, the record of your agreement and a short record of what our staff changed.',
    km: 'យើងលុបការចូលគណនីតាម Telegram ដែលមិនបានបញ្ចប់ ក្នុងរយៈពេល ២ ថ្ងៃ។ ពេលយើងបិទគណនីរបស់អ្នក យើងលុបលេខទូរស័ព្ទ លេខគណនី Telegram អ៊ីមែល កូដមួយទិសនៃពាក្យសម្ងាត់ និងបញ្ជីដែលបានរក្សាទុកភ្លាមៗ ហើយឧបករណ៍ទាំងអស់ចេញពីគណនី។ យើងរក្សាឈ្មោះ លេខសមាជិក កំណត់ត្រានៃការយល់ព្រមរបស់អ្នក និងកំណត់ត្រាខ្លីនៃអ្វីដែលបុគ្គលិកយើងបានផ្លាស់ប្ដូរ។',
  },
  {
    page: 'privacy', key: 'portal_legal_privacy_sharing_list',
    en: 'If you continue with Telegram, Telegram carries the messages between you and our sign-in bot, under its own privacy policy and outside Cambodia. We tell Telegram nothing about your list or your purchases.',
    km: 'បើអ្នកបន្តជាមួយ Telegram នោះ Telegram បញ្ជូនសាររវាងអ្នក និងបូតចូលគណនីរបស់យើង តាមគោលការណ៍ឯកជនភាពផ្ទាល់របស់ខ្លួន និងនៅក្រៅប្រទេសកម្ពុជា។ យើងមិនប្រាប់ Telegram អំពីបញ្ជី ឬការទិញរបស់អ្នកទេ។',
  },
  {
    page: 'privacy', key: 'portal_legal_privacy_security_b',
    en: 'If you continue with Telegram, your account shows on how many devices you are signed in, and one button signs the others out.',
    km: 'បើអ្នកបន្តជាមួយ Telegram គណនីរបស់អ្នកបង្ហាញចំនួនឧបករណ៍ដែលអ្នកបានចូល ហើយប៊ូតុងមួយធ្វើឱ្យឧបករណ៍ផ្សេងទៀតចេញ។',
  },
  {
    page: 'privacy', key: 'portal_legal_privacy_scam_b',
    en: 'Share your phone number with our bot only when you have just pressed "Continue with Telegram" on this website yourself. We never ask for a Telegram login code.',
    km: 'សូមចែករំលែកលេខទូរស័ព្ទជាមួយបូតរបស់យើង តែពេលអ្នកទើបតែចុច «បន្តជាមួយ Telegram» លើគេហទំព័រនេះដោយខ្លួនឯង។ យើងមិនដែលសុំលេខកូដចូល Telegram ទេ។',
  },
  {
    page: 'terms', key: 'portal_legal_terms_account_b',
    en: 'With Telegram, your account stays the same when you change your phone number: just sign in as always. If you have a new Telegram account, come to the shop; we check who you are, and you open the same account.',
    km: 'ជាមួយ Telegram គណនីរបស់អ្នកនៅដដែល ទោះអ្នកប្ដូរលេខទូរស័ព្ទក៏ដោយ។ សូមចូលគណនីដូចធម្មតា។ បើអ្នកមានគណនី Telegram ថ្មី សូមមកហាង។ យើងពិនិត្យអត្តសញ្ញាណរបស់អ្នក ហើយអ្នកបើកគណនីដដែល។',
  },
  {
    page: 'cookies', key: 'portal_legal_store_telegram_p',
    en: 'Connects this browser to the Telegram sign-in you started. Set when you press "Continue with Telegram"; scripts cannot read it.',
    km: 'ភ្ជាប់កម្មវិធីរុករកនេះទៅនឹងការចូលគណនីតាម Telegram ដែលអ្នកបានចាប់ផ្ដើម។ កំណត់ពេលអ្នកចុច «បន្តជាមួយ Telegram» ហើយស្គ្រីបមិនអាចអានវាបានទេ។',
  },
  {
    page: 'cookies', key: 'portal_legal_store_telegram_l',
    en: '10 minutes. It is deleted when you are signed in.',
    km: '១០ នាទី។ វាត្រូវបានលុបពេលអ្នកចូលគណនីរួច។',
  },
]

const bundle = buildSync({
  entryPoints: [path.join(SRC, 'components/catalog/legal/LegalPages.tsx')],
  bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic', write: false, logLevel: 'silent',
  external: ['react', 'react-dom'],
})
const moduleObj = { exports: {} as Record<string, unknown> }
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), moduleObj, moduleObj.exports)
const PortalFooter = moduleObj.exports.default as React.ComponentType<Record<string, unknown>>

const globals = globalThis as unknown as { window?: unknown }
// The page wraps sentences and names in elements of their own, so the words are compared without their spaces.
const words = (text: string) => text.replace(/\s+/g, '')
const shown = (page: Page, language: 'en' | 'km') => {
  const copy = (key: string, fallback = '', fallbackKm = fallback) => resolveStorefrontCopy(language, (k: string) => k, key, fallback, fallbackKm)
  globals.window = { location: { search: `?legal=${page}`, pathname: '/' } }
  try {
    const html = renderToStaticMarkup(React.createElement(PortalFooter, { copy, businessName: 'Example Shop' }))
    return words(html.replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, '&'))
  } finally { delete globals.window }
}

for (const [language, text] of [['en', PORTAL_LEGAL_EN], ['km', PORTAL_LEGAL_KM]] as const) {
  const pack = JSON.parse(fs.readFileSync(path.join(SRC, 'lang', `${language}.json`), 'utf8')) as Record<string, string>
  const pages = { privacy: shown('privacy', language), terms: shown('terms', language), cookies: shown('cookies', language) }
  for (const each of APPROVED) {
    assert.ok(text[each.key].includes(each[language]), `${language} ${each.key} is not the approved text`)
    assert.equal(pack[each.key], text[each.key], `${language}.json ${each.key} differs from the text`)
    assert.ok(pages[each.page].includes(words(each[language])), `${language} ${each.key} is not on the ${each.page} page`)
  }
  assert.ok(pages.cookies.includes('bos_portal_tg'), `the ${language} cookie list does not name bos_portal_tg`)
  assert.ok(!pages.terms.includes(words(APPROVED[0][language])), 'control: a sentence of another page is not found')
}

const row = LEGAL_STORAGE_ROWS.find((each) => each.name === 'bos_portal_tg')
assert.deepEqual([row?.kindKey, row?.purposeKey, row?.lifetimeKey], ['portal_legal_kind_cookie', 'portal_legal_store_telegram_p', 'portal_legal_store_telegram_l'])

console.log(`PASS portalLegalTelegram: ${APPROVED.length} approved texts in English and Khmer, in the packs and on their pages`)
