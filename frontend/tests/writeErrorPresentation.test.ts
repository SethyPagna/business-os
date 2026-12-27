import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { buildSync } from 'esbuild'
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
assert.match(readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8'), /presentation\.restart \? \(\s*<button[\s\S]*?restartNow[\s\S]*?btn-primary[\s\S]*?'restart_now'/, 'a filled Restart now button sits in the bar')

// The old app cannot save, so its bar never answers "Save or discard work first": unsaved work is asked about once, then restarted.
{
  const bundle = buildSync({ stdin: { contents: "export { restartAskingOnce } from './src/utils/oldAppRestart.ts'; export { setAppUpdateUnsavedWorkNotice } from './src/utils/appUpdate.ts'; export { registerDirtyWork } from './src/utils/dirtyWork.ts'", resolveDir: fileURLToPath(new URL('../', import.meta.url)) }, bundle: true, write: false, platform: 'node', format: 'cjs' }).outputFiles[0].text
  // health: what the server says at each check, before the question and again after the yes.
  const run = async (dirtyAtPress: boolean, answer: boolean, dirtyDuringCheck = false, windowOpen = false, health: string[] = [], windowOpensDuringCheck = false) => {
    let dirty = dirtyAtPress, asked = 0, reloads = 0, notices = 0, checks = 0, shown = windowOpen
    const opened: string[] = []
    const unloadGuards: Array<{ handler: (event: { stopImmediatePropagation: () => void }) => void; options: { capture?: boolean } }> = []
    const location = { href: 'https://admin.shop.test/sales?tab=1', reload() { reloads++; opened.push('saved copy') }, replace(url: string) { reloads++; opened.push(url) } }
    const window = { location, setTimeout: (fn: () => void) => setTimeout(fn, 20), clearTimeout, removeEventListener() {}, addEventListener(type: string, handler: any, options: any) { if (type === 'beforeunload') unloadGuards.push({ handler, options }) } }
    const navigator = { serviceWorker: { getRegistration: async () => { if (dirtyDuringCheck) dirty = true; if (windowOpensDuringCheck) shown = true; return undefined } } }
    const fetch = async (path: string, init: { cache?: string }) => {
      assert.deepEqual([path, init.cache], ['/health', 'no-store'])
      const state = health[checks++] || 'up'
      if (state === 'offline') throw new TypeError('Failed to fetch')
      if (state === 'silent') return new Promise<never>(() => {})
      return { ok: state === 'up', type: state === 'sign-in' ? 'opaqueredirect' : 'basic' }
    }
    const module = { exports: {} as any }
    vm.runInNewContext(bundle, { module, exports: module.exports, window, navigator, fetch, URL, document: { addEventListener() {} }, console, setTimeout, clearTimeout })
    module.exports.setAppUpdateUnsavedWorkNotice(() => { notices++ })
    module.exports.registerDirtyWork({ key: 'form', pageId: 'fees', label: 'form', isDirty: () => dirty })
    const result = await module.exports.restartAskingOnce(async () => { asked++; return answer }, () => shown)
    return { result, asked, reloads, notices, unloadGuards, opened, checks }
  }
  // A window opened while the quiet update check ran is asked about before anything reloads.
  const late = await run(false, false, false, false, [], true)
  assert.deepEqual([late.result, late.asked, late.reloads, late.notices], ['blocked', 1, 0, 0], 'opened during the wait')
  // No connection: no question and nothing discarded.
  // The words must be true: no answer at all is one thing, an answer that is not ok another.
  for (const [down, said] of [['offline', 'unreachable'], ['silent', 'unreachable'], ['bad gateway', 'unavailable']] as const) {
    const none = await run(true, true, false, false, [down])
    assert.deepEqual([none.result, none.asked, none.reloads, none.unloadGuards.length], [said, 0, 0, 0], down)
    const dropped = await run(false, true, false, true, ['up', down])
    assert.deepEqual([dropped.result, dropped.asked, dropped.reloads], [said, 1, 0], `${down} while the question stood`)
  }
  assert.equal(en.restart_server_unreachable, 'Server unreachable. Not restarted.')
  assert.equal(km.restart_server_unreachable, `${km.write_server_unavailable.split('។')[0]}។${km.restart_no_connection.split('។')[1]}។`)
  assert.match(readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8'), /why === 'unavailable'[\s\S]*?'restart_server_unreachable'/)
  assert.equal((await run(true, true, false, false, ['sign-in', 'sign-in'])).result, 'reloading')
  // The leave-page silencer does not outlive a reload that never starts: a later, real prompt must still show.
  for (const way of ['timer', 'pageshow']) {
    const listeners = new Map<string, unknown>()
    const timers: Array<{ fn: () => void; ms: number }> = []
    const location = { href: 'https://admin.shop.test/', replace() {} }
    const window = { location, setTimeout: (fn: () => void, ms: number) => timers.push({ fn, ms }), clearTimeout() {}, addEventListener: (type: string, fn: unknown) => listeners.set(type, fn), removeEventListener: (type: string, fn: unknown) => { if (listeners.get(type) === fn) listeners.delete(type) } }
    const module = { exports: {} as any }
    vm.runInNewContext(bundle, { module, exports: module.exports, window, navigator: {}, fetch: async () => ({ ok: true }), URL, document: { addEventListener() {} }, console, setTimeout, clearTimeout })
    await module.exports.restartAskingOnce(async () => true, () => true)
    assert.ok(listeners.has('beforeunload'))
    if (way === 'pageshow') (listeners.get('pageshow') as () => void)()
    else for (const timer of timers.filter((entry) => entry.ms === 4000)) timer.fn()
    assert.ok(!listeners.has('beforeunload'), way)
  }
  // After the yes the page is fetched from the network: sw.js looks for the __bos_reload mark.
  const fresh = new URL((await run(true, true)).opened[0])
  assert.ok(fresh.searchParams.has('__bos_reload'))
  assert.equal(fresh.pathname + fresh.searchParams.get('tab'), '/sales1')
  assert.match(readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8'), /searchParams\.has\('__bos_reload'\)/)
  assert.match(readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8'), /why === 'unreachable'[\s\S]*?'restart_no_connection'/, 'the bar says there is no connection')
  assert.ok(en.restart_no_connection && /[ក-៿]/.test(km.restart_no_connection))
  // A window that registers nothing (a return, a shift close) is still asked about.
  const window_ = await run(false, false, false, true)
  assert.deepEqual([window_.result, window_.asked, window_.reloads, window_.notices], ['blocked', 1, 0, 0], 'an open window is asked about')
  const windowYes = await run(false, true, false, true)
  assert.deepEqual([windowYes.result, windowYes.asked, windowYes.reloads], ['reloading', 1, 1])
  assert.match(readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8'), /restartAskingOnce\(async \(\) => \{[\s\S]*?return agreed\s*\}, \(\) => raisedRef\.current\)/, 'the shell says when a window is open, as it is when asked')
  assert.match(readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8'), /raisedRef\.current = raised/)
  const clean = await run(false, false)
  assert.deepEqual([clean.result, clean.asked, clean.reloads, clean.notices, clean.unloadGuards.length], ['reloading', 0, 1, 0, 0], 'nothing unsaved: restarts at once')
  const kept = await run(true, false)
  assert.deepEqual([kept.result, kept.asked, kept.reloads, kept.notices], ['blocked', 1, 0, 0], 'Cancel keeps the app open, with no second message')
  for (const lost of [await run(true, true), await run(false, true, true)]) {
    assert.deepEqual([lost.result, lost.asked, lost.reloads, lost.notices], ['reloading', 1, 1, 0], 'one question, then the restart')
    assert.equal(lost.unloadGuards.length, 1, 'the browser does not ask a second time')
    assert.equal(lost.unloadGuards[0].options.capture, true, 'it runs before the app\'s own leave-page guard')
    let stopped = false
    lost.unloadGuards[0].handler({ stopImmediatePropagation() { stopped = true } })
    assert.equal(stopped, true)
  }
}

// The bar stays above an open dialog, pushes dialogs below itself, and its button cannot be pressed twice.
{
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  const banner = app.slice(app.indexOf('function SyncErrorBanner('), app.indexOf('\n}\n', app.indexOf('function SyncErrorBanner(')))
  // A bar that goes away (its X, a reconnect) answers its question "no": it must not wait and appear at a later error.
  const beforeReturn = banner.slice(0, banner.indexOf('if (!presentation) return null'))
  assert.match(beforeReturn, /oldAppBarRef\.current = Boolean\(presentation\?\.restart\)/)
  assert.match(beforeReturn, /useEffect\(\(\) => \{ if \(!presentation\?\.restart\) cancelConfirm\(\) \}, \[presentation\?\.restart, cancelConfirm\]\)/, 'the open question is answered no')
  assert.match(banner, /if \(!oldAppBarRef\.current\) return false[\s\S]*?askToConfirm\(/, 'and one not yet asked is not asked')
  const hook = readFileSync(new URL('../src/components/shared/useConfirmDialog.tsx', import.meta.url), 'utf8')
  assert.match(hook, /const cancelConfirm = useCallback\(\(\) => settle\(false\), \[settle\]\)/, 'cancel answers no and closes')
  assert.match(hook, /return \{ askToConfirm, askForPassword, cancelConfirm, confirmDialog \}/)
  assert.match(banner, /const raised = useDialogOpen\(Boolean\(presentation\?\.restart\)\)/)
  assert.match(banner, /raised \? createPortal\([\s\S]*?document\.body,?\s*\)/, 'over a dialog it leaves <main>')
  assert.match(banner, /\.fixed\.inset-0 \{ top: \$\{barHeight\}px/, 'dialogs start under the bar, so their close and save controls stay uncovered')
  const barLayer = Number(/fixed inset-x-0 top-0 z-\[(\d+)\]/.exec(banner)?.[1])
  const source = new URL('../src/', import.meta.url)
  const dialogLayers = (readdirSync(source, { recursive: true }) as string[])
    .filter((file) => file.endsWith('.tsx') && !file.endsWith('AppUpdateBanner.tsx'))
    .flatMap((file) => readFileSync(new URL(file.replace(/\\/g, '/'), source), 'utf8').split('\n'))
    .filter((line) => /\bfixed inset-0\b/.test(line))
    .flatMap((line) => [...line.matchAll(/z-\[(\d+)\]/g)].map((match) => Number(match[1])))
  assert.ok(dialogLayers.length > 20, 'the scan found the dialog layers')
  assert.ok(barLayer > Math.max(...dialogLayers), `the bar (${barLayer}) is above every dialog layer (${Math.max(...dialogLayers)})`)

  // The question opens above every window, the product sheet and "Discard unsaved changes?" included, and under the toasts.
  const asked = /askToConfirm\(\{[\s\S]*?\}\)/.exec(banner)?.[0] || ''
  const named = /layer: '(\w+)',/.exec(asked)?.[1]
  const source_ = (file: string) => readFileSync(new URL(file, source), 'utf8')
  const classFor = /\$\{(layer === [^}]*'z-\[\d+\]')\}/.exec(source_('components/shared/Modal.tsx'))?.[1]
  assert.ok(named && classFor, 'the question names a layer and Modal turns layers into classes')
  const lifted = Number(/z-\[(\d+)\]/.exec(new Function('layer', `return ${classFor}`)(named) as string)?.[1])
  // The layer is the question's alone: Modal's own line is the one place it may appear.
  assert.equal(dialogLayers.filter((value) => value === lifted).length, 1, `only Modal uses layer ${lifted}`)
  assert.ok(lifted === Math.max(...dialogLayers) && lifted < 1100, `question layer ${lifted}`)
  assert.match(source_('components/shared/ConfirmDialog.tsx'), /layer=\{resolvedLayer\}/, 'ConfirmDialog hands the layer to Modal')
  assert.doesNotMatch(app, /liftAboveWindows|style\.zIndex/)

  assert.match(banner, /if \(pressedRef\.current\) return\s+pressedRef\.current = true\s+setRestarting\(true\)/)
  assert.match(banner, /disabled=\{restarting\}/)
  assert.match(banner, /restarting \? translateOr\(t, 'restarting_app', 'Restarting\.\.\.'\)/)
  assert.doesNotMatch(banner, /save_or_discard_before_update/)
  // After anything but a restart (Cancel, no connection) the keyboard is back on Restart now, although the bar may have moved meanwhile.
  const after = /if \(result !== 'reloading'\) \{[\s\S]*?\n    \}/.exec(banner)?.[0] || ''
  assert.match(after, /\n\s*window\.setTimeout\(\(\) => focusIfFree\(restartButtonRef\.current\), 100\)/, 'focus returns for every result that stays on the page')
  assert.match(banner, /ref=\{restartButtonRef\}/)
  assert.match(banner, /askToConfirm\(\{[\s\S]*?'restart_unsaved_title'[\s\S]*?'restart_unsaved_message'[\s\S]*?'restart_unsaved_confirm'/)
  for (const key of ['restart_unsaved_title', 'restart_unsaved_message', 'restart_unsaved_confirm']) {
    assert.ok(en[key] && km[key] && /[ក-៿]/.test(km[key]), `${key} is a real pair`)
  }
}
// One bar at a time: the ordinary "New version ready" bar sits in the same place and its button refuses over unsaved work.
{
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
  const hook = app.slice(app.indexOf('function useSyncErrorBanner('), app.indexOf('function useDeferredImportTrackerMount('))
  const line = /appUpdate: (bannerCurrent && [^\r\n]*? \? null : appUpdate),/.exec(hook)?.[1]
  assert.ok(line, 'the hook hides the ordinary bar while the old-app bar shows')
  const shown = (bannerCurrent: boolean, syncError: object | null) => new Function('bannerCurrent', 'syncError', 'appUpdate', 'presentWriteError', `return ${line}`)(bannerCurrent, syncError, 'waiting', presentWriteError)
  assert.equal(shown(true, { code: 'client_request_id_required' }), null)
  assert.equal(shown(true, { code: 'validation_failed' }), 'waiting')
  assert.equal(shown(true, null), 'waiting', 'it comes back when the old-app bar goes')
  assert.equal(shown(false, { code: 'client_request_id_required' }), 'waiting', 'no old-app bar is drawn for another user')
}
// Escape on the question closes the question only. Windows under it listen on document; window hears the key first.
{
  const bundle = buildSync({ stdin: { contents: "export { escapeAnswersOnly } from './src/utils/oldAppRestart.ts'", resolveDir: fileURLToPath(new URL('../', import.meta.url)) }, bundle: true, write: false, platform: 'node', format: 'cjs' }).outputFiles[0].text
  const module = { exports: {} as any }
  vm.runInNewContext(bundle, { module, exports: module.exports, window: {}, document: {}, console })
  const windowListeners = new Set<(event: any) => void>()
  const window = { addEventListener(type: string, fn: any, capture: boolean) { assert.deepEqual([type, capture], ['keydown', true]); windowListeners.add(fn) }, removeEventListener(_type: string, fn: any) { windowListeners.delete(fn) } }
  let below = 0, answered = 0, sheet = 0, open = false
  // As the DOM does it: window listeners in the order added, then document.
  const press = (key: string) => {
    let stopped = false, stoppedNow = false, prevented = false
    const event = { key, preventDefault() { prevented = true }, stopPropagation() { stopped = true }, stopImmediatePropagation() { stopped = stoppedNow = true } }
    for (const listener of windowListeners) { listener(event); if (stoppedNow) break }
    if (!stopped) below++
    return prevented
  }
  const stop = module.exports.escapeAnswersOnly(window, () => open, () => { answered++ })
  // The stock session's option sheet also listens on window, and adds its listener later.
  windowListeners.add(() => { sheet++ })
  press('Escape')
  assert.deepEqual([answered, sheet, below], [0, 1, 1], 'no question: Escape passes')
  open = true
  assert.equal(press('Escape'), true)
  assert.deepEqual([answered, sheet, below], [1, 1, 1], 'neither the sheet nor the window underneath hears it')
  press('Enter')
  assert.deepEqual([answered, sheet, below], [1, 2, 2], 'other keys pass')
  stop()
  assert.equal(windowListeners.size, 1)
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
  assert.match(app, /questionOpenRef\.current = confirmDialog !== null\s+useEffect\(\(\) => escapeAnswersOnly\(window, \(\) => questionOpenRef\.current, cancelConfirm\), \[cancelConfirm\]\)[\s\S]*?if \(!presentation\) return null/, 'listening from the start, so it is first')
}
// The server check can take seconds: someone who went back to a field meanwhile keeps it.
{
  const bundle = buildSync({ stdin: { contents: "export { focusIfFree } from './src/utils/oldAppRestart.ts'", resolveDir: fileURLToPath(new URL('../', import.meta.url)) }, bundle: true, write: false, platform: 'node', format: 'cjs' }).outputFiles[0].text
  const document = { body: {}, activeElement: null as unknown }
  const module = { exports: {} as any }
  vm.runInNewContext(bundle, { module, exports: module.exports, window: {}, document, console })
  let focused = 0
  const button = { focus() { focused++ } }
  for (const [active, takes] of [[null, true], [document.body, true], [button, true], [{ tagName: 'INPUT' }, false]] as const) {
    document.activeElement = active
    focused = 0
    module.exports.focusIfFree(button)
    assert.equal(focused, takes ? 1 : 0, `active: ${JSON.stringify(active)}`)
  }
  module.exports.focusIfFree(null)
}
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
assert.match(appSource, /<span className="ui-notice-text"><Sentences text=\{(?:notRestartedText \|\| )?presentation\.barText\} \/><\/span>/, 'the bar draws the sentence, not only the short title')

console.log('write error presentation: all cases pass')
