'use strict'
// Areas past the first load: the loader, the packs and what a visitor touches in them.

const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const { SITE, read, fakeDom, stage, data, demoSrc } = require(path.join(__dirname, 'demo-dom.cjs'))

let failed = 0
const pending = []
const passed = (name) => console.log('ok   ' + name)
const failure = (name) => (e) => {
  failed += 1
  console.log('FAIL ' + name + ': ' + String(e.message).split('\n')[0])
}
const check = (name, fn) => {
  try {
    const out = fn()
    if (out) pending.push(out.then(() => passed(name), failure(name)))
    else passed(name)
  } catch (e) {
    failure(name)(e)
  }
}

// Read apart from the small DOM's copy, which takes the pack words as the loader would.
const first = JSON.parse(read('demo-data.json')).strings
const plans = JSON.parse(read('plans.json'))
const cut = (from, to) => {
  assert.ok(demoSrc.includes(from) && demoSrc.includes(to), 'demo.js lacks ' + from.trim())
  return from + demoSrc.split(from)[1].split(to)[0]
}
const areas = () => new Function('return ' + cut('const AREAS = [', '\n  const NAV').slice('const AREAS = '.length))()
const packs = () => new Function('return ' + demoSrc.match(/const PACKS = (\{.*\})/)[1])()
const packFiles = () => Object.keys(packs()).map((k) => ({ pack: k, js: read('demo-' + k + '.js'), raw: read('demo-' + k + '.json'), json: JSON.parse(read('demo-' + k + '.json')) }))

check('every area has its names in both languages and a play for every act', () => {
  const plays = cut('const PLAYS = {', 'const ensureStageVisible')
  const want = []
  for (const a of areas()) {
    want.push('t_' + a.id, 'a_' + a.id, 'l_' + a.id)
    for (const act of a.acts) {
      want.push('p_' + a.id + '_' + act)
      assert.ok(new RegExp('\\b' + a.id + '_' + act + ': async').test(plays), 'no play ' + a.id + '_' + act)
    }
  }
  for (const k of want) assert.ok(first[k] && first[k].en && first[k].km && first[k].src, k)
  assert.ok(areas().some((a) => a.id === 'backup'), 'no Backup area')
})

check('the scroll steps follow the number of areas, each packed screen has its file, and no pack is in the first load', () => {
  const list = areas()
  const stretch = new Function('AREAS', 'return ' + demoSrc.match(/const STRETCH = (.*)/)[1])(list)
  assert.deepStrictEqual(stretch, list.map((a, i) => (i ? 0.4 : 0.9)))
  const all = packs()
  assert.ok(Object.keys(all).length)
  for (const p of packFiles()) for (const screen of all[p.pack]) assert.ok(new RegExp('screens\\.' + screen + ' = ').test(p.js), 'demo-' + p.pack + '.js lacks ' + screen)
  const index = read('index.html')
  for (const f of ['demo-shop', 'demo-web', 'demo-more']) assert.ok(!index.includes(f), f + ' is named in index.html')
})

check('pack words: both languages and a source, each used, no key twice, the app text where the app has it', () => {
  const lang = {}
  for (const l of ['en', 'km']) {
    const file = path.join(SITE, '..', 'frontend', 'src', 'lang', l + '.json')
    lang[l] = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null
  }
  const seen = new Set(Object.keys(first))
  for (const p of packFiles()) {
    const words = p.json.strings
    for (const [k, s] of Object.entries(words)) {
      assert.ok(s.en && s.km && s.src, k + ' needs en, km and src')
      assert.ok(!seen.has(k), 'key twice: ' + k)
      seen.add(k)
      assert.strictEqual(p.raw.split('"' + k + '":').length, 2, 'key twice in the file: ' + k)
      assert.ok(new RegExp('\'' + k + '\'').test(p.js), 'unused ' + k)
      assert.ok(!/\b(optional|required|needed)\b/i.test(s.en) && !/ស្រេចចិត្ត|មិនបង្ខំ|តម្រូវ|ចាំបាច់/.test(s.km), k + ' says optional or required')
      const app = (s.src.match(/^app:(\w+)$/) || [])[1]
      if (app && lang.en) assert.deepStrictEqual([s.en, s.km], [lang.en[app], lang.km[app]], k + ' is not the app text')
    }
  }
})

// Who and what a pack may name: the demo's own made-up data, or names that start with "Sample".
const known = new Set([data.cashier, data.shop.name].concat(data.customers.map((c) => c.name), data.products.map((p) => p.name)))
const outside = (text, rows) => {
  const out = []
  for (const m of text.matchAll(/(?:\+855|\b0)[\d -]{7,12}\d/g)) if (!/^012 (000|555) \d{3}$/.test(m[0]) && m[0] !== data.shop.phone) out.push('phone ' + m[0])
  if (/https?:|www\./i.test(text)) out.push('a web address')
  if (/\.(png|jpe?g|webp|gif)\b/i.test(text)) out.push('a picture file')
  const walk = (v, key) => {
    if (Array.isArray(v)) v.forEach((x) => walk(x, key))
    else if (v && typeof v === 'object') Object.keys(v).forEach((k) => walk(v[k], k))
    else if (/^(name|supplier|shop|person|by|cashier|customer)$/.test(key) && !known.has(v) && !/^Sample /.test(v)) out.push('name ' + v)
    else if (/^(pid|product)$/.test(key) && !data.products.some((p) => p.id === v)) out.push('product ' + v)
  }
  walk(rows, '')
  return out
}
check('packs name only the made-up people, shops, phones and products; no picture and no address', () => {
  assert.strictEqual(outside('call 012 345 679 at www.shop.test/a.png', { name: 'Real Person', pid: 'nothing' }).length, 5, 'the allow-list does not see')
  assert.deepStrictEqual(outside('012 000 123, 012 555 456', { name: 'Sample Cashier', by: data.cashier, pid: data.products[0].id }), [])
  for (const p of packFiles()) assert.deepStrictEqual(outside(p.js + p.raw, p.json.rows), [], 'demo-' + p.pack)
})

check('each tag names the plan where its feature starts', () => {
  const planOf = (feature) => plans.plans.find((p) => p.key === plans.features.find((f) => f.key === feature).from).name
  assert.deepStrictEqual([planOf('backup_auto'), planOf('gdrive')], ['Pro', 'Max'])
  for (const [key, feature] of [['backup_pro', 'backup_auto'], ['from_pro', 'backup_auto'], ['drive_max', 'gdrive']]) {
    for (const l of ['en', 'km']) assert.ok(first[key] && first[key][l].includes(planOf(feature)), key + ' ' + l + ' does not name ' + planOf(feature))
  }
  assert.strictEqual(areas().find((a) => a.id === 'backup').tag, 'backup_pro')
  const shop = read('demo-shop.js')
  assert.ok(/T\('from_pro'\)/.test(shop) && /T\('drive_max'\)/.test(shop), 'the small tags are not in the Backup screen')
  assert.ok(/endsWith\('_max'\) \? 'Max' : 'Pro'/.test(demoSrc), 'the short pill does not follow the tag')
})

// The loader and what calls it, cut out of demo.js and run with stand-ins. No file or network is read.
// From the line "Areas past the first load" down to bubbleFor is the loader.
const tick = () => new Promise((resolve) => setImmediate(resolve))
const harness = (opts) => {
  const o = opts || {}
  const seen = { fetches: [], tags: [], removed: [], toasts: [], rendered: [], pressed: [] }
  const state = { screen: o.screen || 'till', area: o.screen || 'till' }
  const screens = { till: () => {}, reports: () => {} }
  const waits = []
  const fetchStub = (url) => {
    seen.fetches.push(url)
    return new Promise((resolve, reject) => waits.push({
      ok: () => resolve({ ok: true, json: () => Promise.resolve({ strings: { pack_word: { en: 'a', km: 'b' } }, rows: { n: 1 } }) }),
      fail: () => reject(new Error('offline')),
      missing: () => resolve({ ok: false })
    }))
  }
  const hStub = (tag, props) => ({ tag, props, remove () { seen.removed.push(this) } })
  const failing = new Set(o.failing || [])
  const load = (n) => {
    seen.tags.push(n)
    setImmediate(() => {
      if (failing.delete(n.tag)) { n.props.on.error(); return }
      if (n.tag === 'script') screens.backup = () => {}
      n.props.on.load()
    })
  }
  const doc = { head: { append: load }, body: { append: load } }
  const none = () => {}
  const strings = {}
  const d = { strings, shop: { name: 'Sample Shop' } }
  const el = { toast: { classList: { remove: none } }, holder: { classList: { add: none, remove: none } } }
  const win = { setTimeout: (f) => f(), clearTimeout: none, dispatchEvent: none }
  const select = cut('const select = (area, opts) => {', 'const deviceLabel')
  const opsGo = cut('  const ops = {', '    wait: (ms)').replace('  const ops = {', '')
  const play = cut('const play = async (area, act, button) => {', 'const areaById')
  const body = [
    'let token = 0; let playing = false; let playingKey = null; let playUndo = null; const toastTimer = 0',
    'const cancelPlay = () => { token += 1 }',
    'const sleep = () => { const mine = token; return Promise.resolve().then(() => { if (mine !== token) throw new Error(\'cancel\') }) }',
    'const pinned = () => false; const jumpTo = () => {}; const areaIdx = () => 0',
    cut('  // Areas past the first load', '  const bubbleFor'),
    select,
    'const ops = {' + opsGo + '}',
    'const ringOff = () => {}; const unmarkPlaying = () => {}; const changed = () => {}',
    'const ensureStageVisible = () => Promise.resolve()',
    play,
    'return { go, need, select, ops, play, cancel: cancelPlay }'
  ].join('\n')
  const PLAYS = {}
  const api = new Function('screens', 'toast', 'fetch', 'document', 'h', 'data', 'EXTRA', 'AREA_OF', 'state', 'paintAreas', 'window', 'el', 'render', 'reduced', 'CustomEvent', 'PLAYS', body)(
    screens, (k) => seen.toasts.push(k), fetchStub, doc, hStub, d, [], {}, state, none, win, el, () => seen.rendered.push(state.screen), () => true, function () {}, PLAYS)
  PLAYS.backup_make = async () => { await api.ops.go('backup'); seen.pressed.push('bk-create') }
  const settle = async () => { for (let i = 0; i < 6; i += 1) await tick() }
  return Object.assign(api, { seen, state, screens, data: d, waits, settle })
}
const playButton = () => ({ classList: { add: () => {} } })

check('loader: a loaded screen shows at once and nothing is fetched', () => {
  const t = harness({ screen: 'reports' })
  t.go('till')
  assert.deepStrictEqual([t.seen.rendered, t.seen.fetches, t.seen.tags], [['till'], [], []])
})
check('loader: two calls make one download, and the pack words and rows are there', async () => {
  const t = harness()
  t.go('backup')
  t.go('backup')
  assert.deepStrictEqual(t.seen.rendered, [], 'the old screen must stay while loading')
  t.waits[0].ok()
  await t.settle()
  assert.deepStrictEqual(t.seen.fetches, ['demo-shop.json'])
  assert.deepStrictEqual(t.seen.tags.map((n) => n.props.href || n.props.src), ['demo-more.css', 'demo-shop.js'])
  assert.deepStrictEqual(t.seen.rendered, ['backup'])
  assert.ok(t.data.strings.pack_word && t.data.packs.shop.n === 1)
  // The pack is named shop, as is the shop's own name and address.
  assert.deepStrictEqual(t.data.shop, { name: 'Sample Shop' })
})
check('loader: a second area chosen while the first loads is the only one shown', async () => {
  const t = harness()
  t.go('backup')
  t.go('reports')
  t.waits[0].ok()
  await t.settle()
  assert.deepStrictEqual(t.seen.rendered, ['reports'])
  assert.strictEqual(t.state.screen, 'reports')
})
check('loader: choosing the screen already shown also drops the one still loading', async () => {
  const t = harness()
  t.go('backup')
  t.select('till')
  t.waits[0].ok()
  await t.settle()
  assert.deepStrictEqual([t.seen.rendered, t.state.screen], [[], 'till'])
})
check('loader: a failed download leaves the old screen, says so, and a second try downloads again', async () => {
  for (const how of ['fail', 'missing', 'link', 'script']) {
    const t = harness({ failing: how === 'link' || how === 'script' ? [how] : [] })
    t.go('backup')
    if (how === 'fail' || how === 'missing') t.waits[0][how](); else t.waits[0].ok()
    await t.settle()
    assert.deepStrictEqual([t.state.screen, t.seen.rendered, t.seen.toasts], ['till', [], ['load_failed']], how)
    assert.strictEqual(t.seen.removed.length, how === 'link' || how === 'script' ? 1 : 0, how)
    t.go('backup')
    t.waits[1].ok()
    await t.settle()
    assert.deepStrictEqual([t.seen.fetches.length, t.seen.rendered], [2, ['backup']], how)
  }
})
check('a play cancelled while its pack downloads presses nothing', async () => {
  const run = async (cancel) => {
    const t = harness()
    const done = t.play('backup', 'make', playButton())
    if (cancel) t.cancel()
    t.waits[0].ok()
    await done
    await t.settle()
    return t.seen.pressed
  }
  assert.deepStrictEqual(await run(false), ['bk-create'], 'a play that is left alone presses')
  assert.deepStrictEqual(await run(true), [])
  // A step inside a play that changes the screen.
  const t = harness()
  const step = t.ops.go('backup')
  t.cancel()
  t.waits[0].ok()
  await assert.rejects(step, /cancel/)
})
check('a play whose pack does not download presses nothing', async () => {
  const t = harness()
  const done = t.play('backup', 'make', playButton())
  for (let i = 0; i < 3; i += 1) { await t.settle(); if (t.waits[i]) t.waits[i].fail() }
  await done
  assert.deepStrictEqual(t.seen.pressed, [])
})

check('scrolling past an area not yet downloaded loads nothing; staying on it does', () => {
  const body = cut('const onTrackScroll = () => {', 'const settleStage')
  const went = []
  const timers = new Map()
  let next = 0
  let at = 0
  const win = { scrollY: 0, setTimeout: (f, ms) => { next += 1; timers.set(next, [f, ms]); return next }, clearTimeout: (n) => timers.delete(n) }
  const list = [{ id: 'till' }, { id: 'backup' }, { id: 'reports' }]
  const state = { area: 'till', screen: 'till' }
  const scroll = new Function('pinned', 'idxAt', 'window', 'AREAS', 'state', 'screens', 'go', 'let lastIdx = 0; let goNo = 0; let restTimer = 0\n' + body + '\nreturn onTrackScroll')(
    () => true, () => at, win, list, state, { till: 1, reports: 1 }, (id) => went.push(id))
  at = 1
  scroll()
  assert.deepStrictEqual([went, [...timers.values()].map((t) => t[1])], [[], [180]])
  at = 2
  scroll()
  assert.deepStrictEqual([went, timers.size], [['reports'], 0])
  at = 1
  scroll()
  timers.get(next)[0]()
  assert.deepStrictEqual(went, ['reports', 'backup'])
})

// The Backup screen on the small DOM, with the pack words in. One small DOM: the screens keep the window
// they first saw.
fakeDom()
const backup = (phone, lang) => {
  const pack = JSON.parse(read('demo-shop.json'))
  Object.assign(data.strings, pack.strings)
  const env = stage(phone, lang)
  require(path.join(SITE, 'demo-shop.js'))
  const T = (k, v) => {
    assert.ok(data.strings[k], 'no string ' + k)
    return data.strings[k][lang].replace(/\{(\w+)\}/g, (m, n) => (v && n in v ? v[n] : m))
  }
  env.said = []
  env.ctx.T = env.ctx.raw = env.T = T
  env.ctx.stamp = () => '25/12/2026 10:00'
  env.ctx.toast = (k) => env.said.push(k)
  env.width = 1000
  env.draw('backup')
  env.text = () => env.q('.bk-body').textContent
  env.press = (a) => { const b = env.act(a); assert.ok(b, 'no control ' + a); b.click(); env.fit() }
  return env
}
check('Backup, both languages and views: create, check, Drive and restore', () => {
  for (const phone of [true, false]) {
    for (const lang of ['en', 'km']) {
      const where = (phone ? 'phone ' : 'computer ') + lang
      const env = backup(phone, lang)
      const T = env.T
      assert.ok(env.act('bk-export') && env.act('bk-export').getAttribute('aria-pressed') === 'true', 'opens on Export ' + where)
      assert.ok(env.text().includes(T('bk_nightly')) && env.text().includes(T('from_pro')), where)
      assert.ok(!env.q('.bk-done'))
      env.press('bk-create')
      const done = env.q('.bk-done').textContent
      assert.ok(done.includes(T('completed')) && done.includes('25/12/2026 10:00') && done.includes('Sample Shop'), where + ' ' + done)

      const rows = () => env.q('.bk-body').querySelectorAll('li')
      const marks = () => rows().map((r) => (r.querySelector('.bk-ok') ? 'ok' : r.querySelector('.r-amt') ? r.querySelector('.r-amt').textContent : ''))
      env.press('bk-doctor')
      assert.strictEqual(rows().length, 4)
      env.press('bk-run')
      assert.deepStrictEqual(marks(), ['ok', 'ok', 'ok', T('not_connected')], where)
      const mark = env.q('.bk-ok')
      assert.ok(mark.getAttribute('aria-label') === T('completed') && mark.getAttribute('title') === T('completed'))

      env.press('bk-drive')
      assert.ok(env.text().includes(T('not_connected')) && env.text().includes(T('drive_max')), where)
      assert.ok(!env.act('bk-sync'))
      env.press('bk-connect')
      assert.ok(env.text().includes(T('connected')) && !env.text().includes(T('not_connected')), where)
      assert.ok(!env.text().includes(T('last_sync')))
      env.press('bk-sync')
      assert.ok(env.text().includes(T('last_sync') + ': 25/12/2026 10:00'), where + ' ' + env.text())
      env.press('bk-doctor')
      env.press('bk-run')
      assert.deepStrictEqual(marks(), ['ok', 'ok', 'ok', 'ok'], where)

      env.press('bk-restore')
      const kept = () => JSON.stringify([env.S.backup, env.S.till, env.S.receipt, data.products, data.customers])
      const before = kept()
      env.press('bk-restore-go')
      assert.strictEqual(kept(), before, 'restore must change nothing')
      assert.deepStrictEqual(env.said, ['msg_drive', 'msg_restore'], where)

      env.press('bk-maintenance')
      assert.strictEqual(env.said[2], 'msg_page')
      assert.strictEqual(env.S.backup.sec, 'restore')
      env.press('bk-overview')
      env.press('bk-open-drive')
      assert.strictEqual(env.S.backup.sec, 'drive')
      env.press('top-settings')
      assert.strictEqual(env.said[3], 'msg_page')
    }
  }
  for (const p of packFiles()) assert.ok(!/['"]password['"]|type="password"/.test(p.js + p.raw), 'a password field in demo-' + p.pack)
})
check('Backup: the card fills for 1.5 s before it says Completed, and a second press starts nothing', () => {
  const timers = []
  const env = backup(true, 'en')
  const { matchMedia, setTimeout: wait } = window
  window.matchMedia = () => ({ matches: false })
  window.setTimeout = (f, ms) => timers.push([f, ms])
  try {
    env.press('bk-create')
    assert.ok(env.q('.bk-bar') && !env.q('.bk-done'), 'the card does not fill')
    env.press('bk-create')
    assert.deepStrictEqual(timers.map((t) => t[1]), [1500])
    timers[0][0]()
    assert.ok(env.q('.bk-done') && !env.q('.bk-bar'))
  } finally {
    Object.assign(window, { matchMedia, setTimeout: wait })
  }
})

check('demo-more.css: the spacing scale, no text under 12 px, 40 px to press on the phone', () => {
  const css = read('demo-more.css').replace(/\/\*[\s\S]*?\*\//g, '')
  const problems = []
  for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    for (const d of rule[2].split(';')) {
      const m = d.match(/^\s*((?:margin|padding)(?:-[a-z-]+)?|gap|row-gap|column-gap)\s*:\s*(.+?)\s*$/)
      if (m && (m[2].replace(/var\(--s-(4|8|12|16|24)\)/g, '').match(/-?\d*\.?\d+(px|rem|em|pt)\b/g) || []).some((v) => v !== '1px' && v !== '2px')) problems.push(rule[1].trim() + ' ' + d.trim())
      const size = d.match(/(?:font-size:\s*|font:[^;]*?)([0-9.]+)px/)
      if (size && Number(size[1]) < 12) problems.push(rule[1].trim() + ' ' + d.trim())
    }
  }
  assert.deepStrictEqual(problems, [])
  assert.ok(/\.app-phone \.bk \.btn-blue[^{]*\{[^}]*min-height:\s*40px/.test(css))
  // The row's own button is what takes the press, not the card around it.
  assert.ok(/\.app-phone \.bk \.rlist button\.rowbtn[^{]*\{[^}]*min-height:\s*40px/.test(css), 'Overview rows')
  assert.ok(/prefers-reduced-motion/.test(css))
})

Promise.all(pending).then(() => {
  if (failed) {
    console.log(failed + ' areas check(s) failed')
    process.exit(1)
  }
  console.log('demo areas checks passed')
})
