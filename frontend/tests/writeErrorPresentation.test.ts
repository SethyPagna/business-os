import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { presentWriteError } from '../src/utils/writeErrorPresentation.ts'

const en = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const km = JSON.parse(readFileSync(new URL('../src/lang/km.json', import.meta.url), 'utf8')) as Record<string, string>
const translate = (pack: Record<string, string>) => (key: string) => pack[key] || key

const timeout = presentWriteError({ code: 'request_timeout', outcome: 'unknown', timeoutMs: 12_000 }, translate(en))
assert.equal(timeout.title, en.write_outcome_unknown_title)
assert.equal(timeout.detail, en.write_outcome_unknown_timeout.replace('{seconds}', '12'))
assert.equal(timeout.unknownOutcome, true)
assert.doesNotMatch(timeout.detail, /Request timed out after/)

const timeoutKhmer = presentWriteError({ code: 'request_timeout', outcome: 'unknown', timeoutMs: 12_000 }, translate(km))
assert.equal(timeoutKhmer.detail, km.write_outcome_unknown_timeout.replace('{seconds}', '12'))
assert.match(timeoutKhmer.detail, /[ក-៿]/)
assert.doesNotMatch(timeoutKhmer.detail, /Request timed out after/)

const stale = presentWriteError({ code: 'client_request_id_required' }, translate(en))
assert.equal(stale.detail, en.write_failed_app_out_of_date)
assert.equal(stale.unknownOutcome, false)
// N13: a write without its version (expense / promotion edit) is the same out-of-date-app case, in both packs.
for (const pack of [en, km]) {
  const noVersion = presentWriteError({ code: 'expected_updated_at_required' }, translate(pack))
  assert.equal(noVersion.detail, pack.write_failed_app_out_of_date)
  assert.equal(noVersion.title, pack.write_failed_title)
  // The bar itself asks for the action: it shows the words and offers Restart now without a tap.
  assert.equal(noVersion.barText, pack.write_failed_app_out_of_date_bar)
  assert.equal(noVersion.restart, true)
}
assert.match(readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8'), /presentation\.restart \? \(\s*<button[\s\S]*?restartIntoLatestApp[\s\S]*?btn-primary[\s\S]*?'restart_now'/, 'a filled Restart now button sits in the bar')
assert.notEqual(presentWriteError({ code: 'validation_failed' }, translate(en)).restart, true)

const rejectedKhmer = presentWriteError({ code: 'validation_failed' }, translate(km))
assert.equal(rejectedKhmer.detail, km.write_rejected_details)
assert.match(rejectedKhmer.detail, /[ក-៿]/)

const portalLanguage = presentWriteError({ code: 'invalid_portal_language' }, translate(en))
assert.equal(portalLanguage.title, en.write_rejected_title)
assert.equal(portalLanguage.detail, en.write_rejected_portal_language)
assert.match(portalLanguage.detail, /English or Khmer/)
const portalLanguageKhmer = presentWriteError({ code: 'invalid_portal_language' }, translate(km))
assert.equal(portalLanguageKhmer.detail, km.write_rejected_portal_language)
assert.match(portalLanguageKhmer.detail, /[ក-៿]/)
const settingsRouteSource = readFileSync(new URL('../../cloudflare/src/routes/settings.ts', import.meta.url), 'utf8')
assert.match(settingsRouteSource, /code: 'invalid_portal_language'/, 'the Worker still refuses a website language with the code this presenter translates')

// 6.0.896: a translation entry named like a private field is refused at save.
const privateKey = presentWriteError({ code: 'portal_translation_private_key' }, translate(en))
assert.equal(privateKey.detail, en.write_rejected_portal_translation_key)
assert.match(presentWriteError({ code: 'portal_translation_private_key' }, translate(km)).detail, /[ក-៿]/)
assert.match(settingsRouteSource, /code: 'portal_translation_private_key'/, 'the Worker refuses with the code this presenter translates')

for (const inheritedName of ['constructor', '__proto__', 'toString']) {
  assert.equal(presentWriteError({ code: inheritedName }, translate(en)).detail, en.write_rejected_details, inheritedName)
}

const unavailable = presentWriteError({ reason: 'server_unreachable' }, translate(en))
assert.equal(unavailable.detail, en.write_server_unavailable)

const appSource = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
const appContextSource = readFileSync(new URL('../src/AppContext.tsx', import.meta.url), 'utf8')
assert.match(appSource, /presentWriteError\(error, t\)/, 'the global banner must use the shared presenter')
assert.match(appContextSource, /presentWriteError\(writeError, t\)/, 'the Settings save error toast must use the shared presenter')

// The save may have reached the server: the bar itself, with no tap, says to check before saving again.
for (const pack of [en, km]) {
  const unknown = presentWriteError({ code: 'write_outcome_unknown' }, translate(pack))
  assert.equal(unknown.barText, pack.write_outcome_unknown_bar)
}
assert.match(en.write_outcome_unknown_bar, /Result unknown\. Check the record first\./)
assert.match(km.write_outcome_unknown_bar, /ពិនិត្យកំណត់ត្រា/)
assert.equal(presentWriteError({ code: 'validation_failed' }, translate(en)).barText, en.write_rejected_title)
assert.match(appSource, /<span className="ui-notice-text">\{presentation\.barText\}<\/span>/, 'the bar draws the sentence, not only the short title')

console.log('write error presentation: all cases pass')
