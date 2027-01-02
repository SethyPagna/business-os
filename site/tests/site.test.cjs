'use strict'
const fs = require('node:fs')
const path = require('node:path')

const SITE = path.resolve(process.argv[2] || path.join(__dirname, '..'))
const PLAN_KEYS = ['basic', 'pro', 'max', 'ultra']
const STATUSES = ['built', 'partly', 'planned']
const FORBIDDEN = [['lea', 'ng'].join(''), ['lea', 'ng', 'beauty'].join('')]
const FONT_LINK = new RegExp('<link[^>]*href="https:\\/\\/fonts\\.(?:googleapis|gstatic)\\.com[^"]*"[^>]*>', 'g')
const withoutFontLinks = (text) => text.replace(FONT_LINK, '')
const URL_PATTERN = new RegExp('https?' + ':\\/\\/', 'i')

let failed = 0
const check = (name, problems) => {
  if (problems.length === 0) {
    console.log('ok   ' + name)
  } else {
    failed += 1
    console.log('FAIL ' + name + ': ' + problems.slice(0, 6).join('; ') + (problems.length > 6 ? ' (+' + (problems.length - 6) + ' more)' : ''))
  }
}

const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const full = path.join(dir, e.name)
  return e.isDirectory() ? walk(full) : [full]
})
const rel = (file) => path.relative(SITE, file).split(path.sep).join('/')
const read = (file) => fs.readFileSync(file, 'utf8')

const allFiles = walk(SITE)
const textFiles = allFiles.filter((f) => /\.(html|css|js|json|cjs|md)$/i.test(f))
const codeFiles = allFiles.filter((f) => /\.(html|css|js)$/i.test(f))
const htmlFiles = allFiles.filter((f) => /\.html$/i.test(f))

const planFile = JSON.parse(read(path.join(SITE, 'plans.json')))
const infoFile = JSON.parse(read(path.join(SITE, 'site-info.json')))
const plans = { ...infoFile, ...planFile }
const nonEmpty = (v) => typeof v === 'string' && v.trim().length > 0
const bilingual = (v) => v && nonEmpty(v.en) && nonEmpty(v.km)

const planProblems = []
if (JSON.stringify(plans.plans.map((p) => p.key)) !== JSON.stringify(PLAN_KEYS)) planProblems.push('plan keys are ' + plans.plans.map((p) => p.key).join(','))
check('plans.json: plan keys are basic, pro, max, ultra in order', planProblems)

const textProblems = []
if (!nonEmpty(plans.product.name)) textProblems.push('product name empty')
if (!bilingual(plans.product.tagline)) textProblems.push('product tagline')
plans.plans.forEach((p) => { if (!nonEmpty(p.name)) textProblems.push('plan name ' + p.key); if (!bilingual(p.summary)) textProblems.push('summary ' + p.key) })
plans.every_plan.forEach((e) => { if (!bilingual(e.label)) textProblems.push('every_plan label ' + e.key) })
plans.features.forEach((f) => {
  if (!bilingual(f.label)) textProblems.push('feature label ' + f.key)
  if (f.note !== null && !bilingual(f.note)) textProblems.push('feature note ' + f.key)
  if (f.status === 'partly' && f.note === null) textProblems.push('partly feature without note ' + f.key)
})
check('plans.json: every label, summary, tagline and note has en and km', textProblems)

const featureProblems = []
plans.features.forEach((f) => {
  if (!PLAN_KEYS.includes(f.from)) featureProblems.push(f.key + ' from=' + f.from)
  if (!STATUSES.includes(f.status)) featureProblems.push(f.key + ' status=' + f.status)
})
const keys = plans.features.map((f) => f.key)
if (new Set(keys).size !== keys.length) featureProblems.push('duplicate feature keys')
check('plans.json: every feature has a valid from and status', featureProblems)

const priceProblems = []
plans.plans.forEach((p) => {
  ;['price_month', 'price_year', 'setup_fee'].forEach((field) => {
    const v = p[field]
    if (v !== null && !(typeof v === 'number' && Number.isFinite(v) && v > 0)) priceProblems.push(p.key + '.' + field + '=' + JSON.stringify(v))
  })
})
if (!nonEmpty(plans.currency)) priceProblems.push('currency')
check('plans.json: every price is null or a positive number', priceProblems)

const contactProblems = []
;['telegram', 'phone', 'email'].forEach((k) => {
  if (!(k in plans.contact)) contactProblems.push('missing contact.' + k)
  else if (plans.contact[k] !== null && !nonEmpty(plans.contact[k])) contactProblems.push('contact.' + k)
})
check('plans.json: contact fields are null or text', contactProblems)

const shopProblems = []
if (!Array.isArray(plans.shops)) shopProblems.push('shops must be an array')
else plans.shops.forEach((s, i) => {
  let ok = false
  try { ok = new URL(String(s.url)).protocol === 'https:' } catch (e) { ok = false }
  if (!ok) shopProblems.push('shop ' + i + ' needs an https url')
  if (!bilingual(s.name) || !bilingual(s.what)) shopProblems.push('shop ' + i + ' needs name and what in en and km')
  if (!(s.picture === null || (nonEmpty(s.picture) && fs.existsSync(path.join(SITE, 'img', s.picture))))) shopProblems.push('shop ' + i + ' picture must be null or a file in img')
})
const indexHtmlText = read(path.join(SITE, 'index.html'))
if (!/<section[^>]*id="shops"[^>]*hidden/.test(indexHtmlText)) shopProblems.push('shops section must start hidden')
const siteJsText = read(path.join(SITE, 'site.js'))
if (!/noopener/.test(siteJsText) || !/_blank/.test(siteJsText)) shopProblems.push('shop links open in a new tab with rel noopener')
if (!/section\.hidden = shops\.length === 0/.test(siteJsText)) shopProblems.push('the shops section must stay hidden while the list is empty')
if (!plans.shops.some((s) => s.url === 'https:' + '//bm.khshop.workers.dev/' && s.name.en === 'BM Shop')) shopProblems.push('BM Shop must be listed with its address')
if (!/a\.rel = 'noopener'/.test(siteJsText) || /\.href = (?!safeUrl)/.test(siteJsText.slice(siteJsText.indexOf('const renderShops'), siteJsText.indexOf('let railParts')))) shopProblems.push('shop links need rel noopener and only an https address')
check('shops: an array (empty until filled), each entry an https address with name and what in en and km, hidden while empty', shopProblems)

const linkProblems = []
if (!plans.links || typeof plans.links.marketplace !== 'string') linkProblems.push('plans.json needs links.marketplace (empty string while there is no address)')
else if (plans.links.marketplace !== '' && !/^https:\/\//.test(plans.links.marketplace)) linkProblems.push('links.marketplace must be empty or an https address')
if (!/const renderMarket/.test(siteJsText) || !/safeUrl\(plansData && plansData\.links && plansData\.links\.marketplace\)/.test(siteJsText) || !/if \(!url\) return/.test(siteJsText)) linkProblems.push('the Marketplace link is drawn only from a safe https links.marketplace')
const marketBlock = siteJsText.slice(siteJsText.indexOf('const renderMarket'), siteJsText.indexOf('const renderBar'))
if (/target|_blank/.test(marketBlock)) linkProblems.push('the Marketplace link opens in the same tab')
;['index.html', 'pricing.html', 'security.html', 'privacy.html', '404.html'].forEach((name) => {
  const s = read(path.join(SITE, name))
  if (!/id="create-box" role="dialog" aria-labelledby="create-title" hidden/.test(s) || !/id="create-close"/.test(s)) linkProblems.push(name + ' needs the Create shop box')
  if ((s.match(/data-create aria-haspopup="dialog" aria-expanded="false" aria-controls="create-box"/g) || []).length !== (name === 'index.html' ? 3 : 2)) linkProblems.push(name + ' needs Create shop in the bar and the phone menu' + (name === 'index.html' ? ' and the hero' : ''))
  if (/<a[^>]*data-create|<form\b/.test(s)) linkProblems.push(name + ' Create shop is a button that opens the box, never a link or a form')
})
if (!/const initCreate/.test(siteJsText) || !/e\.key === 'Escape'/.test(siteJsText.slice(siteJsText.indexOf('const initCreate'), siteJsText.indexOf('const initDoes')))) linkProblems.push('the Create shop box closes on Escape')
const indexHtml = read(path.join(SITE, 'index.html'))
const heroBlock = indexHtml.slice(indexHtml.indexOf('<section class="hero'), indexHtml.indexOf('</section>', indexHtml.indexOf('<section class="hero')))
const closingBlock = indexHtml.slice(indexHtml.indexOf('<section class="closing'), indexHtml.indexOf('</section>', indexHtml.indexOf('<section class="closing')))
if (!/href="pricing\.html" data-i18n="hero_plans"/.test(heroBlock) || /data-create/.test(heroBlock)) linkProblems.push('the hero keeps See plans and has no Create shop until sign-up exists')
if (!/data-create/.test(closingBlock) || !/href="pricing\.html" data-i18n="hero_cta"/.test(closingBlock)) linkProblems.push('the closing section holds See plans and Create shop side by side')
const STR = require(path.join(SITE, 'site.js')).STRINGS
;['create_shop', 'cr_title', 'cr_line', 'cr_close', 'nav_market'].forEach((k) => { if (!nonEmpty(STR.en[k]) || !nonEmpty(STR.km[k])) linkProblems.push('string ' + k + ' in both languages') })
if (STR.en.cr_title !== 'Create your shop' || STR.en.cr_line !== 'Online sign-up opens soon.') linkProblems.push('the Create shop box wording')
check('links: Create shop box on every page, Marketplace only from an https links.marketplace and in the same tab, BM Shop listed', linkProblems)

const splitProblems = []
const PLAN_FILE_KEYS = ['currency', 'show_planned', 'plans', 'groups', 'every_plan', 'features', 'sizes']
const INFO_FILE_KEYS = ['product', 'contact', 'links', 'shops', 'about']
if (Object.keys(planFile).join(',') !== PLAN_FILE_KEYS.join(',')) splitProblems.push('plans.json holds ' + Object.keys(planFile).join(','))
if (Object.keys(infoFile).join(',') !== INFO_FILE_KEYS.join(',')) splitProblems.push('site-info.json holds ' + Object.keys(infoFile).join(','))
for (const name of ['site-info.json', 'plans.json']) if (!siteJsText.includes("fetch(asset('" + name + "'))")) splitProblems.push('site.js must load ' + name)
const repoBuild = path.resolve(SITE, '..', 'plans', 'definition.json')
if (fs.existsSync(repoBuild)) {
  const run = require('node:child_process').spawnSync(process.execPath, [path.resolve(SITE, '..', 'ops', 'scripts', 'plans-build.mjs'), '--check'], { encoding: 'utf8' })
  if (run.status !== 0) splitProblems.push('plans.json differs from plans/definition.json: ' + String(run.stderr || run.error).trim().split('\n').pop())
}
check('plan data: plans.json is the generated copy of plans/definition.json, the rest is in site-info.json, the page loads both', splitProblems)

const nameProblems = []
const servedFiles = []
const walkServed = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => {
  const p = path.join(dir, e.name)
  if (e.isDirectory()) { if (e.name !== 'tests') walkServed(p) } else if (!['README.md', '.assetsignore'].includes(e.name)) servedFiles.push(p)
})
walkServed(SITE)
servedFiles.forEach((f) => { if (/business[\s\u00a0_-]*os/i.test(read(f))) nameProblems.push(path.relative(SITE, f) + ' still says the old name') })
if (plans.product.name !== 'FlexOS') nameProblems.push('product.name must be FlexOS')
if (!/'FlexOS'/.test(siteJsText)) nameProblems.push('the fallback name in site.js must be FlexOS')
check('name: FlexOS everywhere, the old name in no file that is served', nameProblems)

const urlProblems = []
codeFiles.concat(allFiles.filter((f) => /\.cjs$/i.test(f))).forEach((f) => {
  const text = withoutFontLinks(read(f))
  if (URL_PATTERN.test(text)) urlProblems.push(rel(f))
})
check('html, css, js: no absolute web address except the two font hosts in link tags', urlProblems)

const refProblems = []
htmlFiles.forEach((f) => {
  const text = withoutFontLinks(read(f))
  for (const m of text.matchAll(/\b(?:src|href)="([^"]*)"/g)) {
    const v = m[1]
    if (rel(f) === '404.html' && /^\/[a-z0-9._-]+(?:#[a-z0-9_-]+)?$/i.test(v)) {
      if (!fs.existsSync(path.join(SITE, v.slice(1).split('#')[0]))) refProblems.push(rel(f) + ' missing ' + v)
      continue
    }
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|\/)/i.test(v) && !/^(?:mailto|tel):/i.test(v)) refProblems.push(rel(f) + ' ' + v)
    if (/^[a-z0-9._-]+(?:\/[a-z0-9._-]+)*(?:#.*)?$/i.test(v) && !v.startsWith('#')) {
      const target = path.join(path.dirname(f), v.split('#')[0])
      if (!fs.existsSync(target)) refProblems.push(rel(f) + ' missing ' + v)
    }
  }
})
codeFiles.forEach((f) => {
  const text = read(f)
  for (const m of text.matchAll(/url\(\s*['"]?([^'")]+)/g)) if (!m[1].startsWith('#')) refProblems.push(rel(f) + ' url(' + m[1] + ')')
  for (const m of text.matchAll(/\bfetch\(\s*['"`]([^'"`]+)/g)) if (!/^[a-z0-9._-]+\.json$/i.test(m[1])) refProblems.push(rel(f) + ' fetch ' + m[1])
  for (const m of text.matchAll(/\bimport\s*(?:\(|[^;]*?from\s*)['"]([^'"]+)/g)) refProblems.push(rel(f) + ' import ' + m[1])
  if (/\bon(?:click|input|change|load|error|submit|pointer\w*|key\w*)\s*=\s*["']/i.test(text) && /\.html$/i.test(f)) refProblems.push(rel(f) + ' inline event handler')
  if (/\b(?:alert|confirm|prompt)\(|window\.open\(/.test(text) && /\.js$/i.test(f)) refProblems.push(rel(f) + ' pop-up or dialog call')
})
{
  // The only downloads and added tags there are. The page policy is the real barrier: this reads text.
  const own = allFiles.map(rel).filter((f) => /^[^/]+\.js$/i.test(f))
  const calls = allFiles.filter((f) => /\.js$/i.test(f)).flatMap((f) => [...read(f).matchAll(/\bfetch\b(\([^)]*\)?\)?)?/g)].map((m) => rel(f) + ' ' + m[0]))
  const allowed = ["demo.js fetch('demo-data.json')", 'demo.js fetch(file)', "site.js fetch(asset('plans.json'))", "site.js fetch(asset('security.json'))", "site.js fetch(asset('site-info.json'))"]
  if (calls.sort().join('|') !== allowed.join('|')) refProblems.push('downloads are ' + calls.join('|'))
  const dj = read(path.join(SITE, 'demo.js'))
  for (const line of ["const file = 'demo-' + pack + '.json'", "tagIn(document.head, 'link', { rel: 'stylesheet', href: 'demo-more.css' })", "tagIn(document.body, 'script', { src: 'demo-' + pack + '.js' })"]) if (dj.split(line).length !== 2) refProblems.push('the loader must hold once: ' + line)
  if (!/const PACKS = \{ [a-z]+: \[/.test(dj) || (dj.match(/\btagIn\(/g) || []).length !== 2) refProblems.push('the loader adds one style sheet and one script')
  for (const n of own) {
    const s = read(path.join(SITE, n))
    if ((s.match(/['"`](?:script|link)['"`]/g) || []).length !== (n === 'demo.js' ? 2 : 0)) refProblems.push(n + ' names a script or link tag')
    if (n !== 'site.js' && /\bnew (?:window\.)?Image\b|(?:\bh|\bcreateElement)\(\s*['"`](?:form|iframe|img)['"`]/.test(s)) refProblems.push(n + ' adds a picture address, a form or a frame')
    if (/['"`]password['"`]|type=["']?password/.test(s)) refProblems.push(n + ' has a password field')
  }
  // One data file for each pack and nothing else, so a pack nobody listed is seen.
  const packs = [...((dj.match(/const PACKS = \{([^}]*)\}/) || [])[1] || '').matchAll(/([a-z]+): \[/g)].map((m) => 'demo-' + m[1] + '.json')
  const packData = allFiles.map(rel).filter((f) => /^demo-.*\.json$/i.test(f)).sort()
  if (packData.join('|') !== ['demo-data.json', ...packs].sort().join('|')) refProblems.push('demo data files are ' + packData.join('|'))
}
check('html, css, js: only relative links, local fetch, no import, url(), inline handler, alert or pop-up', refProblems)

const wordProblems = []
textFiles.forEach((f) => {
  const text = read(f).toLowerCase()
  FORBIDDEN.forEach((w) => { if (text.includes(w)) wordProblems.push(rel(f) + ' has ' + w) })
})
allFiles.forEach((f) => {
  FORBIDDEN.forEach((w) => { if (rel(f).toLowerCase().includes(w)) wordProblems.push('file name ' + rel(f)) })
})
const demoData = JSON.parse(read(path.join(SITE, 'demo-data.json')))
if (/\bLC-/.test(JSON.stringify(demoData))) wordProblems.push('demo-data.json uses a membership prefix of a real shop')
check('no forbidden shop words in any file under site/', wordProblems)

const { STRINGS } = require(path.join(SITE, 'site.js'))
const enKeys = Object.keys(STRINGS.en)
const kmKeys = Object.keys(STRINGS.km)
const used = new Set()
htmlFiles.forEach((f) => {
  for (const m of read(f).matchAll(/data-(?:i18n(?:-alt|-aria)?|guide)="([^"]+)"/g)) used.add(m[1])
})
for (const m of siteJsText.matchAll(/\bt\('([a-z0-9_]+)'[,)]/g)) used.add(m[1])
for (const m of siteJsText.matchAll(/\bt\('([a-z0-9_]+_)'\s*\+/g)) enKeys.filter((k) => k.startsWith(m[1])).forEach((k) => used.add(k))

const missingProblems = []
used.forEach((k) => {
  if (!enKeys.includes(k)) missingProblems.push('en lacks ' + k)
  if (!kmKeys.includes(k)) missingProblems.push('km lacks ' + k)
})
enKeys.forEach((k) => { if (!kmKeys.includes(k)) missingProblems.push('km lacks ' + k) })
kmKeys.forEach((k) => { if (!enKeys.includes(k)) missingProblems.push('en lacks ' + k) })
enKeys.concat(kmKeys).forEach((k) => {
  if (!nonEmpty(STRINGS.en[k]) && k in STRINGS.en) missingProblems.push('en empty ' + k)
  if (!nonEmpty(STRINGS.km[k]) && k in STRINGS.km) missingProblems.push('km empty ' + k)
})
check('strings: every key used exists in English and Khmer', [...new Set(missingProblems)])

const unusedProblems = [...new Set(enKeys.concat(kmKeys))].filter((k) => !used.has(k)).map((k) => 'unused ' + k)
check('strings: no key is unused', unusedProblems)

const demoFiles = ['demo.js', 'demo-sell.js', 'demo-manage.js', 'demo-views.js', 'demo-ui.js', 'demo-core.js']
const demoSrc = demoFiles.map((f) => read(path.join(SITE, f))).join('\n')
const demoKeys = new Set()
for (const m of demoSrc.matchAll(/\b(?:T|raw|ctx\.raw|ctx\.T|toast)\(\s*'([a-z0-9_]+)'/g)) demoKeys.add(m[1])
for (const m of demoSrc.matchAll(/'(h_[a-z]+)'/g)) demoKeys.add(m[1])
for (const m of demoSrc.matchAll(/\bhint: '([a-z_]+)'/g)) demoKeys.add(m[1])
for (const m of demoSrc.matchAll(/\[\s*'([a-z_]+)'\s*,\s*'(?:[a-z_]+|dash|pos|box|clip|cash|users|receipt|folder|null)'/g)) if (demoData.strings[m[1]]) demoKeys.add(m[1])
const areaIds = []
const acts = {}
for (const m of demoSrc.matchAll(/\{ id: '([a-z]+)', icon: '[a-z]+',(?: (?:pro|loy): true,| tag: '[a-z_]+',)? acts: \[([^\]]+)\]/g)) { areaIds.push(m[1]); acts[m[1]] = m[2].split(',').map((s) => s.replace(/['\s]/g, '')) }
areaIds.forEach((a) => { demoKeys.add('a_' + a); demoKeys.add('l_' + a); acts[a].forEach((x) => demoKeys.add('p_' + a + '_' + x)) })
;['dashboard', 'pos', 'products', 'inventory', 'sales', 'contacts', 'receipt_settings', 'library', 'from_pro', 'loyalty_pro', 'hints', 'hints_toggle', 'rpt_overview', 'rpt_sales_list', 'rpt_payments', 'today', 'yesterday', 'last_7_days', 'last_30_days', 'this_month', 't_till', 't_receipts', 't_count', 't_reports', 't_customers', 't_backup'].forEach((k) => demoKeys.add(k))
if (/T\('m_' \+/.test(demoSrc)) ['m_cash', 'm_card', 'm_khqr'].forEach((k) => demoKeys.add(k))
;['demo', 'overview'].forEach((k) => demoKeys.delete(k))
Array.from(demoKeys).forEach((k) => { if (k.endsWith('_')) demoKeys.delete(k) })
const demoProblems = []
demoKeys.forEach((k) => {
  const s = demoData.strings[k]
  if (!s) demoProblems.push('demo string missing ' + k)
  else if (!nonEmpty(s.en) || !nonEmpty(s.km) || !nonEmpty(s.src)) demoProblems.push('demo string ' + k + ' needs en, km and src')
})
// A pack downloaded later uses some of these words too (a tag shown inside its screen).
const packSrc = read(path.join(SITE, 'demo-shop.js'))
Object.keys(demoData.strings).forEach((k) => { if (!demoKeys.has(k) && !(demoSrc + packSrc).includes("'" + k + "'") && !/^rpt_|^rc_|^h_|^mon_(1[0-2]|[1-9])$/.test(k)) demoProblems.push('demo string unused ' + k) })
const manageSrc = read(path.join(SITE, 'demo-manage.js'))
if (!/core\.histUndo\(st\.hist/.test(manageSrc) || !/core\.histRedo\(st\.hist/.test(manageSrc) || !/core\.histPush\(st\.hist/.test(manageSrc)) demoProblems.push('the customer screen must undo, redo and log through the core history stack')
if (/\.undone|st\.log\b|st\.seq\b/.test(manageSrc) || !/hist: core\.histNew\(\)/.test(demoSrc)) demoProblems.push('the customer screen must not keep its own undo log')
if (areaIds.join(',') !== 'till,receipts,count,reports,customers,backup') demoProblems.push('demo areas are ' + areaIds.join(','))
if (!/id: 'count', icon: 'clip', pro: true/.test(demoSrc)) demoProblems.push('the stock count area must carry the From Pro tag')
if (!/id: 'till', icon: 'pos', loy: true/.test(demoSrc) || !/id: 'customers', icon: 'users', loy: true/.test(demoSrc)) demoProblems.push('POS and Customers must carry the Loyalty: from Pro tag')
if (!demoData.strings.loyalty_pro || !/Pro/.test(demoData.strings.loyalty_pro.en) || !/Pro/.test(demoData.strings.loyalty_pro.km)) demoProblems.push('loyalty_pro must name Pro in both languages')
check('demo: every label key used exists in both languages with a source; the areas in order; stock count says From Pro', [...new Set(demoProblems)])

const labelProblems = []
const words = {
  a_till: ['POS', 'POS'], stock: ['Stock', '\u179F\u17D2\u178F\u17BB\u1780'], count_tasks: ['Tasks', '\u1780\u17B7\u1785\u17D2\u1785\u1780\u17B6\u179A\u179A\u17B6\u1794\u17CB'], cart_empty: ['Cart is empty', '\u1780\u1793\u17D2\u178F\u17D2\u179A\u1780\u1791\u1791\u17C1'],
  pdf: ['Download PDF', '\u1791\u17B6\u1789\u1799\u1780 PDF'], new_order: ['New order', '\u1780\u17B6\u179A\u1794\u1789\u17D2\u1787\u17B6\u1791\u17B7\u1789\u1790\u17D2\u1798\u17B8'],
  more_actions: ['More', '\u1785\u17D2\u179A\u17BE\u1793\u1791\u17C0\u178F'], record_sale_as: ['Record Sale As', '\u1780\u178F\u17CB\u178F\u17D2\u179A\u17B6\u1780\u17B6\u179A\u179B\u1780\u17CB\u1787\u17B6'],
  // Shorter than the app's text on purpose: the long one is cut in the demo's search box.
  cu_search: ['Name or phone', 'ស្វែងរកឈ្មោះ ឬទូរស័ព្ទ']
}
Object.keys(words).forEach((k) => {
  const row = demoData.strings[k]
  if (!row) { labelProblems.push('missing ' + k); return }
  if (row.en !== words[k][0]) labelProblems.push(k + ' English is not the app word')
  if (row.km !== words[k][1]) labelProblems.push(k + ' Khmer is not the app word')
})
if (/\bTill\b/.test(JSON.stringify(Object.keys(demoData.strings).map((k) => demoData.strings[k].en).filter((v) => /^Till$/.test(v))))) labelProblems.push('an area is still called Till')
;['rc_full', 'rc_compact', 'rc_size', 'rc_note_full', 'rc_note_compact', 'h_compact', 'loyalty_points'].forEach((k) => { if (demoData.strings[k]) labelProblems.push('string ' + k + ' should be gone') })
if (/rc-compact|rc-full|Compact/.test(demoSrc)) labelProblems.push('the demo still has a Full or Compact receipt button')
;['receipt_settings', 'show_date', 'show_cashier', 'show_rate', 'show_discount', 'show_cname', 'show_cphone', 'receipt_preview', 'receipt_fields', 'lot_title', 'lot_choose', 'lot_first', 'selling_price'].forEach((k) => { if (!demoData.strings[k] || !/^app:/.test(demoData.strings[k].src)) labelProblems.push(k + ' must be the app wording') })
check('demo wording: the app words from the review table, POS not Till, no Compact button, no loyalty column', labelProblems)
const chipProblems = []
{
  const css = read(path.join(SITE, 'demo.css'))
  const vars = {}
  for (const m of css.matchAll(/--(app-[a-z0-9-]+):\s*(#[0-9a-fA-F]{6})/g)) vars[m[1]] = m[2]
  const lum = (hex) => {
    const ch = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)))
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2]
  }
  const ratio = (a, b) => { const x = lum(a); const y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05) }
  const rules = [...css.matchAll(/([^{}]*\.order-chip[^{}]*)\{([^}]*)\}/g)].filter((m) => !/\.badge/.test(m[1]))
  const colors = rules.map((m) => (m[2].match(/(?:^|[;\s])color:\s*var\(--(app-[a-z0-9-]+)\)/) || [])[1]).filter(Boolean)
  const backs = rules.map((m) => (m[2].match(/background:\s*var\(--(app-[a-z0-9-]+)\)/) || [])[1]).filter(Boolean)
  const fg = vars[colors[colors.length - 1]]
  const bg = vars[backs[backs.length - 1]]
  if (!fg || !bg) chipProblems.push('the Order chip needs a resolvable text and background colour')
  else if (ratio(fg, bg) < 4.5) chipProblems.push('the Order chip text is ' + ratio(fg, bg).toFixed(2) + ':1, needs 4.5:1')
  if (!/\.app \.order-chip[^{]*\{[^}]*var\(--app-on-blue\)/.test(css)) chipProblems.push('the Order chip must win over the button text colour with .app .order-chip')
}
check('demo Order chip: white text on the system blue, at least 4.5:1 (the chip is one class everywhere it is drawn)', chipProblems)
const headProblems = []
{
  const src = read(path.join(SITE, 'demo-manage.js'))
  const m = src.match(/cu-table' \},\s*h\('thead', null, h\('tr', null, \[([^\]]+)\]\.map/)
  const keys = m ? m[1].split(',').map((x) => x.trim().replace(/'/g, '')) : []
  const heads = keys.map((k) => demoData.strings[k] && demoData.strings[k].en.toUpperCase())
  const REAL = ['NAME', 'MEMBERSHIP', 'LOYALTY POINTS', 'PHONE', 'EMAIL', 'GENDER', 'ADDED', 'OPTIONS']
  if (JSON.stringify(heads) !== JSON.stringify(REAL)) headProblems.push('customers table heads are ' + JSON.stringify(heads))
}
check('demo customers table has exactly the real column heads in the real order', headProblems)

const core = require(path.join(SITE, 'demo-core.js'))
const sumProblems = []
const fixedToday = { y: 2026, m: 12, d: 20 }
const built = core.buildSales(demoData, fixedToday)
const products = demoData.products
built.forEach((s) => {
  const gross = s.lines.reduce((t, l) => t + l[1] * Math.round(products.find((p) => p.id === l[0]).price * 100), 0)
  if (s.gross !== gross) sumProblems.push('sale gross ' + s.receipt)
  if (s.total !== s.gross - s.off) sumProblems.push('sale total ' + s.receipt)
  if (s.off < 0 || s.off > s.gross) sumProblems.push('sale discount ' + s.receipt)
  if (!s.lines.every((l) => products.some((p) => p.id === l[0]))) sumProblems.push('unknown product in ' + s.receipt)
  if (s.cust && !demoData.customers.some((c) => c.id === s.cust)) sumProblems.push('unknown customer in ' + s.receipt)
})
if (new Set(built.map((s) => s.receipt)).size !== built.length) sumProblems.push('duplicate receipt numbers')
core.RANGES.forEach((r) => {
  const rep = core.report(built, r, fixedToday)
  const fromRows = rep.rows.reduce((t, s) => t + core.saleMoney(s).net, 0)
  const fromSeries = rep.series.reduce((t, s) => t + s.cents, 0)
  const fromMethods = rep.methods.reduce((t, m) => t + m.cents, 0)
  if (rep.revenue !== fromRows) sumProblems.push(r + ' revenue differs from the receipts')
  if (rep.revenue !== fromSeries) sumProblems.push(r + ' revenue differs from the chart')
  if (rep.revenue !== fromMethods) sumProblems.push(r + ' revenue differs from the payment methods')
  const fromCollected = rep.methods.reduce((t, m) => t + m.collected, 0)
  if (rep.collected !== fromCollected) sumProblems.push(r + ' collected differs from the payment methods')
  const wantCollected = rep.rows.reduce((q, s) => q + core.saleMoney(s).collected, 0)
  if (rep.collected !== wantCollected) sumProblems.push(r + ' collected is not the money taken')
  const paidOnly = rep.rows.reduce((q, s) => q + (s.status === 'notpaid' ? 0 : core.saleMoney(s).net), 0)
  if (rep.revenue - rep.unpaid !== paidOnly) sumProblems.push(r + ' revenue (paid only) is not the sum of the paid receipts')
  if (rep.net !== rep.totalSales - rep.itemDisc - rep.storeDisc - rep.memberDisc + rep.floor) sumProblems.push(r + ' net sales')
  const costs = {}
  products.forEach((p) => { costs[p.id] = Math.round(demoData.extra[p.id].cost * 100) })
  const priced = core.report(built, r, fixedToday, costs)
  const byLine = priced.rows.reduce((t, s) => t + s.lines.reduce((q, l) => q + l[1] * costs[l[0]], 0), 0)
  if (priced.cogs !== byLine || priced.cogs <= 0) sumProblems.push(r + ' cost of goods sold')
  if (priced.profit !== priced.revenue - priced.cogs + priced.deliv) sumProblems.push(r + ' total profit is not revenue minus cost of goods sold')
  products.forEach((p) => { if (!(demoData.extra[p.id].cost > 0 && demoData.extra[p.id].cost < p.price)) sumProblems.push('cost of ' + p.id + ' must be below its price') })
  const want = demoData.check[r]
  if (!want) sumProblems.push('check block lacks ' + r)
  else if (want.count !== rep.count || want.total_sales !== rep.totalSales || want.store_discounts !== rep.storeDisc || want.net !== rep.net || want.revenue !== rep.revenue || want.collected !== rep.collected || want.unpaid !== rep.unpaid) sumProblems.push(r + ' differs from the recorded check numbers')
})
demoData.customers.forEach((cu) => {
  const pb = core.pointsBreakdown(cu.points)
  if (pb.earned !== cu.points || pb.redeemed !== 0 || pb.rewarded !== 0 || pb.deducted !== 0) sumProblems.push('points of ' + cu.id + ': earned is the balance and the other three are 0 (portal.ts:2210, fixture 9.5 / 9.5 / 0 / 0 / 0)')
  if (core.pointsBalance(pb) !== cu.points) sumProblems.push('points of ' + cu.id + ': max(0, earned - deducted - redeemed + rewarded) must equal the balance')
})
if (core.pts(311.35) !== '311.35' || core.pts(1234.5) !== '1,234.5' || core.pts(9.5) !== '9.5' || core.pts(0) !== '0') sumProblems.push('points are formatted like toLocaleString en-US with at most 2 decimals')
{
  const play = core.cartTotals([{ pid: demoData.products[5].id, qty: 1 }, { pid: demoData.products[2].id, qty: 1 }, { pid: demoData.products[3].id, qty: 1 }], { type: 'pct', value: '10' }, demoData.products)
  if (play.gross !== 1945 || play.total !== 1751 || play.off !== 194 || core.riel(play.total) !== '70,040.00' + '\u17DB') sumProblems.push('the play cart at 10 % must show $17.51 and 70,040' + '\u17DB' + ' (got ' + core.usd(play.total) + ' ' + core.riel(play.total) + ')')
  ;[[1945, 10, 1751], [1005, 5, 955], [1001, 50, 501], [999, 0, 999], [250, 100, 0], [333, 12.5, 291]].forEach(([g, p, want]) => {
    if (core.payableAfterPct(g, String(p)) !== want) sumProblems.push('payable after ' + p + ' % of ' + g + ' must round half away from zero to ' + want)
  })
  built.filter((s) => s.disc && s.disc.type === 'pct').forEach((s) => {
    const want = core.payableAfterPct(s.gross, s.disc.value)
    if (s.total !== want || s.off !== s.gross - want) sumProblems.push('sale ' + s.receipt + ' discount does not follow the system rounding')
  })
}
{
  const cases = [[1751, true, 70000], [1751, false, 70040], [368, true, 14700], [1, true, 100], [1, false, 40], [1945, true, 77800]]
  cases.forEach(([t, cash, want]) => {
    const got = core.exactRielTender(t, cash)
    if (got !== want) sumProblems.push('Exact riel for ' + t + ' cents (' + (cash ? 'cash' : 'other') + ') must be ' + want + ', got ' + got)
    if (cash && got % 100 !== 0) sumProblems.push('a cash riel box never shows a value that is not whole 100 riel (' + got + ')')
  })
  products.forEach((p) => { const got = core.exactRielTender(Math.round(p.price * 100), true); if (got % 100 !== 0) sumProblems.push('Exact riel for ' + p.id + ' is not in hundreds') })
  if (core.rielCashValid('14720') || !core.rielCashValid('14700') || !core.rielCashValid('')) sumProblems.push('riel cash is valid only in whole 100 riel')
  if (!core.tenderCovers({ method: 'cash', usd: '', khr: '70000' }, 1751)) sumProblems.push('a cash riel tender short by under 100 riel covers the total')
  if (core.tenderCovers({ method: 'cash', usd: '', khr: '69900' }, 1751)) sumProblems.push('a cash riel tender short by 100 riel or more does not cover the total')
  if (core.tenderCovers({ method: 'cash', usd: '', khr: '70020' }, 1751)) sumProblems.push('a cash riel box not in hundreds is refused')
}
const weekRep = core.report(built, 'thisweek', fixedToday)
const allRep = core.report(built, 'alltime', fixedToday)
if (allRep.count !== built.length || allRep.revenue < weekRep.revenue) sumProblems.push('all time must hold every sale')
const todayRep = core.report(built, 'today', fixedToday)
if (todayRep.count !== 5 || todayRep.unpaid <= 0) sumProblems.push('today needs 5 sales, one of them not paid')
if (core.riel(125) !== '5,000.00' + '\u17DB') sumProblems.push('riel rate')
if (core.usd(1945) !== '$19.45' || core.usd(116360) !== '$1,163.60') sumProblems.push('usd format')
const firstSale = built.filter((s) => s.ago === 0).sort((a, b) => (a.time < b.time ? -1 : 1))[0]
if (!firstSale || firstSale.total !== 1945) sumProblems.push('the first sale of the day should be $19.45')
const clockProblems = []
;[1, 59, 600, 3600, 8 * 3600 + 1799, 8 * 3600 + 1800, 9 * 3600, 14 * 3600, 23 * 3600 + 3000, 86399].forEach((sec) => {
  const ms = Date.UTC(2026, 11, 20) - 7 * 3600 * 1000 + sec * 1000
  const day = core.shopDay(ms)
  const live = core.buildSales(demoData, day.today, day.sec)
  const todays = live.filter((s) => s.ago === 0)
  const secs = todays.map((s) => Number(s.time.slice(0, 2)) * 3600 + Number(s.time.slice(3, 5)) * 60 + Number(s.time.slice(6, 8)))
  if (secs.some((n) => n < 8 * 3600 || n > 20 * 3600)) clockProblems.push('a sample sale is outside 08:00-20:00 at second ' + sec)
  if (day.today.d === fixedToday.d && secs.some((n) => n > sec)) clockProblems.push('a sample sale is after the clock at second ' + sec)
  if (day.today.d !== fixedToday.d && (sec >= 8 * 3600 + 1800 || day.today.d !== fixedToday.d - 1)) clockProblems.push('the shop day should only roll back before 08:30, at second ' + sec)
  if (live.filter((s) => s.ago > 0).some((s, i) => s.time !== built.filter((b) => b.ago > 0)[i].time)) clockProblems.push('earlier days must keep their times')
  if (core.report(live, 'today', day.today).revenue !== core.report(built, 'today', fixedToday).revenue) clockProblems.push('moving the times changed the sums at second ' + sec)
  if (new Set(todays.map((s) => s.receipt)).size !== todays.length) clockProblems.push('duplicate receipt numbers at second ' + sec)
})
check('demo times follow the visitor clock and are never in the future', clockProblems)
check('demo data adds up: every sale total, and revenue = receipts = chart = payment methods for each range', sumProblems)

const markupProblems = []
codeFiles.forEach((f) => {
  const text = read(f)
  const name = rel(f)
  if (/class="(?:[^"]*\s)?(?:dot|point-n|step-no|points|showcase)(?:\s[^"]*)?"/.test(text)) markupProblems.push(name + ' numbered pointer markup')
  if (/['"](?:dot|point-n|step-no)['"]/.test(text) && /\.js$/.test(name) && !/tests\//.test(name)) markupProblems.push(name + ' builds numbered pointers')
  if (/\.(?:css)$/.test(name) && /\.(?:dot|point-n|step-no|showcase)\s*[{,.:]/.test(text)) markupProblems.push(name + ' still styles numbered pointers')
})
const stageSrc = demoSrc
// An order chip's short word is its number: a chip in a row, not a dot over a picture. Only that one line is let by.
if (/\.dot\b|String\((?:i|n) \+ 1\)/.test(stageSrc.replace("T('pos_order_n', { n: i + 1 }), short: String(i + 1)", ''))) markupProblems.push('demo builds a numbered dot')
allFiles.forEach((f) => { if (/\.png$/i.test(f)) markupProblems.push('old screenshot still shipped: ' + rel(f)) })
check('no numbered-pointer markup and no old screenshots remain', markupProblems)

const railProblems = []
htmlFiles.filter((f) => !['404.html', 'privacy.html'].includes(rel(f))).forEach((f) => {
  const text = read(f)
  const name = rel(f)
  if (!/<nav class="rail" id="rail"/.test(text) || !/id="here-pill"/.test(text) || !/aria-expanded="false"/.test(text)) railProblems.push(name + ' needs the rail and the where-am-I pill')
  if (!/id="progress-bar"/.test(text)) railProblems.push(name + ' progress line')
  const main = text.slice(text.indexOf('<main'))
  const sections = Array.from(main.matchAll(/<section\b([^>]*)>/g)).map((m) => m[1]).filter((a) => /\sid="/.test(a))
  sections.forEach((a) => {
    const id = (a.match(/\sid="([^"]+)"/) || [])[1]
    if (!/data-guide="/.test(a) && !/sec-group/.test(a) && id && !/^group-/.test(id)) railProblems.push(name + ' section ' + id + ' is missing from the rail (no data-guide)')
    const g = (a.match(/data-guide="([^"]+)"/) || [])[1]
    if (g && (!STRINGS.en[g] || !STRINGS.km[g])) railProblems.push(name + ' rail label ' + g + ' lacks a language')
  })
})
const js = siteJsText
if (!/aria-current/.test(js) || !/'location'/.test(js)) railProblems.push('the rail must mark the current part with aria-current')
if (!/BOSDemo\.select/.test(js) || !/bos-area/.test(js) || !/bos-lang/.test(js) || !/bos-ready/.test(js)) railProblems.push('the rail and the stage must talk through bos-ready, bos-area, bos-lang and BOSDemo.select')
if (!/bos-lang/.test(read(path.join(SITE, 'demo.js'))) || !/bos-area/.test(read(path.join(SITE, 'demo.js')))) railProblems.push('demo.js must listen for bos-lang and announce bos-area')
check('rail: every section has a rail entry in both languages, the pill and progress line exist, stage and rail stay in step', railProblems)

const NOT_IN_EVERY_PLAN = {
  en: [/branch/i, /telegram/i, /loyalt/i, /points/i, /stock count/i, /import/i, /automatic/i, /excel/i, /second/i, /\bAI\b/],
  km: [/សាខា/, /Telegram/i, /ពិន្ទុ/, /នាំចូល/, /ស្វ័យប្រវត្តិ/, /Excel/i, /ទីពីរ/]
}
const everyPlanKeys = enKeys.filter((k) => /^(h_safe|safe_more|shops_line|g_try|g_top)$/.test(k))
const everyPlanProblems = []
everyPlanKeys.forEach((k) => {
  ;['en', 'km'].forEach((l) => NOT_IN_EVERY_PLAN[l].forEach((re) => { if (re.test(STRINGS[l][k])) everyPlanProblems.push(l + ' ' + k + ' mentions ' + re) }))
})
plans.every_plan.forEach((e) => {
  ;['en', 'km'].forEach((l) => NOT_IN_EVERY_PLAN[l].forEach((re) => { if (re.test(e.label[l])) everyPlanProblems.push(l + ' every_plan ' + e.key + ' mentions ' + re) }))
})
const everyDemoKeys = ['a_till', 'a_receipts', 'a_reports', 'a_customers', 'l_till', 'l_receipts', 'l_reports', 'l_customers', 'a_backup', 'l_backup']
everyDemoKeys.forEach((k) => {
  ;['en', 'km'].forEach((l) => NOT_IN_EVERY_PLAN[l].forEach((re) => { if (re.test(demoData.strings[k][l])) everyPlanProblems.push(l + ' ' + k + ' mentions ' + re) }))
})
;['grp_n', 'grp_of'].forEach((k) => { if (!STRINGS.en[k].includes('{n}') || !STRINGS.km[k].includes('{n}')) everyPlanProblems.push(k + ' needs {n}') })
if (!STRINGS.en.grp_of.includes('{m}') || !STRINGS.km.grp_of.includes('{m}')) everyPlanProblems.push('grp_of needs {m}')
if (!/Pro/.test(demoData.strings.from_pro.en) || !/Pro/.test(demoData.strings.from_pro.km)) everyPlanProblems.push('from_pro must name Pro')
check('wording: every-plan areas mention nothing from a higher plan; stock count says From Pro', everyPlanProblems)

const allCopy = []
Object.entries(STRINGS).forEach(([l, o]) => Object.entries(o).forEach(([k, v]) => allCopy.push([l + ' ' + k, v])))
Object.entries(demoData.strings).forEach(([k, v]) => ['en', 'km'].forEach((l) => allCopy.push([l + ' demo ' + k, v[l]])))
plans.plans.forEach((p) => ['en', 'km'].forEach((l) => allCopy.push([l + ' summary ' + p.key, p.summary[l]])))
plans.every_plan.forEach((e) => ['en', 'km'].forEach((l) => allCopy.push([l + ' every ' + e.key, e.label[l]])))
plans.features.forEach((f) => ['en', 'km'].forEach((l) => { allCopy.push([l + ' feature ' + f.key, f.label[l]]); if (f.note) allCopy.push([l + ' note ' + f.key, f.note[l]]) }))
const copyProblems = []
allCopy.forEach(([where, text]) => {
  if (/statements?\b/i.test(text)) copyProblems.push(where + ' says statements')
  if (/second branch/i.test(text)) copyProblems.push(where + ' says second branch')
  if (where.startsWith('km') && text.includes('គម្រោង')) copyProblems.push(where + ' uses គម្រោង')
  if (where.startsWith('km') && text.includes('ឆាប់ៗនេះ')) copyProblems.push(where + ' uses ឆាប់ៗនេះ')
  if (/\bcost\b|profit/i.test(text) && where.startsWith('en demo') && !/^en demo (rpt_|est_profit)/.test(where)) copyProblems.push(where + ' shows cost or profit')
})
const PLANNED_WORDS = {
  accounts: /customer accounts?/i,
  online_orders: /online order/i,
  branches_more: /more than two/i,
  own_brand: /\b(own name|icon|web address|domain|logo)\b/i,
  instalments: /instalment/i,
  online_pay: /online payment/i
}
plans.features.filter((f) => f.status === 'planned').forEach((f) => {
  if (!PLANNED_WORDS[f.key]) copyProblems.push('planned feature ' + f.key + ' has no summary word check')
  else plans.plans.forEach((p) => { if (PLANNED_WORDS[f.key].test(p.summary.en)) copyProblems.push('summary ' + p.key + ' names planned feature ' + f.key) })
  if (f.note && /\b(now|available|today|ready)\b/i.test(f.note.en)) copyProblems.push('planned feature ' + f.key + ' has a note that sounds available')
})
check('copy: no statements, no second branch, no គម្រោង, no cost or profit in the demo, no planned feature in a plan summary', copyProblems)

const fontProblems = []
htmlFiles.forEach((f) => {
  const text = read(f)
  const name = rel(f)
  if (!text.includes('<link rel="preconnect" href="https://fonts.googleapis.com">')) fontProblems.push(name + ' preconnect googleapis')
  if (!text.includes('<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>')) fontProblems.push(name + ' preconnect gstatic')
  if (!/family=Kantumruy\+Pro:wght@400;500;600;700&amp;display=swap/.test(text)) fontProblems.push(name + ' font stylesheet link')
  const headSrc = name === '404.html' ? '/head.js' : 'head.js'
  if (!text.includes('<script src="' + headSrc + '"></script>')) fontProblems.push(name + ' js class script')
  const hosts = new Set(Array.from(text.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)).map((m) => m[1]))
  hosts.forEach((h) => { if (h !== 'fonts.googleapis.com' && h !== 'fonts.gstatic.com') fontProblems.push(name + ' external host ' + h) })
})
const css = read(path.join(SITE, 'styles.css'))
const demoCss = read(path.join(SITE, 'demo.css'))
if (!/"Kantumruy Pro", "Noto Sans Khmer", "Khmer OS Battambang", "Leelawadee UI", system-ui, sans-serif/.test(css)) fontProblems.push('font stack')
;['--bg:', '--surface:', '--surface-2:', '--ink:', '--ink-2:', '--ink-3:', '--line:', '--line-2:', '--accent:', '--accent-ink:', '--accent-soft:', '--on-accent:', '--band:', '--on-band:', '--band-hover:', '--r-control:', '--r-card:', '--r-round:', '--ctl: 40px', 'color-scheme: light'].forEach((tok) => { if (!css.includes(tok)) fontProblems.push('token ' + tok) })
const rootBlock = (css.match(/:root\s*\{([^}]*)\}/) || [])[1] || ''
;['--bg', '--surface', '--surface-2', '--ink', '--ink-2', '--ink-3', '--line', '--line-2', '--line-3', '--accent', '--accent-ink', '--accent-soft', '--on-accent', '--band', '--on-band', '--on-band-2', '--band-hover', '--shadow-card', '--shadow-raised'].forEach((tok) => { if (!new RegExp(tok + ':').test(rootBlock)) fontProblems.push('light theme lacks ' + tok) })
for (const m of css.concat(demoCss).matchAll(/font-size:\s*([0-9.]+)rem/g)) if (parseFloat(m[1]) < 0.9) fontProblems.push('font-size under 0.9rem: ' + m[0])
// The one exception is the line of "=" signs on the drawn receipt.
const pxSizes = (body) => [...body.matchAll(/(?:font-size:\s*|(?:^|;)\s*font:[^;]*?)([0-9.]+)px/g)].map((m) => m[1])
if (pxSizes('font: 600 10px/1 a; font-size: 11px').length !== 2) fontProblems.push('the size check does not read the font shorthand')
for (const m of demoCss.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
  if (m[1].trim() === '.rp-paper .rp-eq') continue
  for (const s of pxSizes(m[2])) if (parseFloat(s) < 12) fontProblems.push('stage text under 12px: ' + m[1].trim() + ' ' + s)
}
if (!/prefers-reduced-motion/.test(css) || !/prefers-reduced-motion/.test(demoCss)) fontProblems.push('both style sheets need a reduced-motion rule')
check('fonts and tokens: Kantumruy Pro link on every page, only the two font hosts, design tokens, no small text, reduced motion handled', fontProblems)

const systemProblems = []
const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '')
const cssRules = (text) => Array.from(stripComments(text).matchAll(/([^{}]+)\{([^{}]*)\}/g)).map((m) => ({ sel: m[1].trim(), decls: m[2].split(';').map((d) => d.trim()).filter(Boolean).map((d) => { const i = d.indexOf(':'); return [d.slice(0, i).trim(), d.slice(i + 1).trim()] }) }))
const isTokenBlock = (r) => r.decls.length > 0 && r.decls.every(([p]) => p.startsWith('--') || p === 'color-scheme')
const COLOUR = /#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(|\b(white|black|red|green|blue|gray|grey|yellow|orange|purple|pink|silver|navy|gold)\b/i
const PAGE_COLOUR_PROPS = /^(color|background|background-color|border|border-color|border-top|border-bottom|border-left|border-right|outline|outline-color|box-shadow|fill|stroke|text-decoration-color|caret-color|accent-color)$/
cssRules(css).forEach((r) => {
  if (isTokenBlock(r)) return
  r.decls.forEach(([p, v]) => {
    if (PAGE_COLOUR_PROPS.test(p) && COLOUR.test(v.replace(/var\([^)]*\)/g, ''))) systemProblems.push('colour outside a token block: ' + r.sel + ' { ' + p + ': ' + v + ' }')
    if (/radius$/.test(p) && !/^(0|inherit|var\(--r-(control|card|round|chip)\))( |$)/.test(v) && !/^(var\(--r-(control|card|round|chip)\)|0)( (var\(--r-(control|card|round|chip)\)|0))*$/.test(v)) systemProblems.push('radius not a token: ' + r.sel + ' ' + v)
    if (p === 'font-size' && !/^(var\(--t-(12|14|16|20|28|display)\)|inherit|100%)$/.test(v)) systemProblems.push('font-size not a token: ' + r.sel + ' ' + v)
    if (p === 'font-weight' && !/^(400|600|700|inherit)$/.test(v)) systemProblems.push('font-weight not 400, 600 or 700: ' + r.sel + ' ' + v)
    if (/^(height|min-height|max-height)$/.test(p) && /(^|[\s>+~,])\.(btn|opt|seg)\b/.test(r.sel) && !/^(var\(--ctl\)|var\(--icon\)|auto|none|0|100%|inherit)$/.test(v) && !/\.device\b/.test(r.sel)) systemProblems.push('control sets its own height: ' + r.sel + ' ' + p + ': ' + v)
  })
})
const baseCount = (cls) => cssRules(css).filter((r) => r.sel.split(',').some((s) => s.trim() === cls) && r.decls.some(([p]) => p === 'display')).length
if (baseCount('.seg') !== 1) systemProblems.push('exactly one base .seg rule expected, found ' + baseCount('.seg'))
if (baseCount('.opt') !== 1) systemProblems.push('exactly one base .opt rule expected, found ' + baseCount('.opt'))
if (baseCount('.btn') !== 1) systemProblems.push('exactly one base .btn rule expected, found ' + baseCount('.btn'))
htmlFiles.forEach((f) => {
  const text = read(f)
  const needsEqual = !['404.html', 'privacy.html'].includes(rel(f))
  if ((needsEqual && !/\bdata-equal\b/.test(text)) || !/\bdata-one-row\b/.test(text)) systemProblems.push(rel(f) + ' needs data-equal and data-one-row marks')
})
const tabKeys = ['till', 'receipts', 'count', 'reports', 'customers', 'backup']
tabKeys.forEach((k) => {
  const s = demoData.strings['t_' + k]
  if (!s) systemProblems.push('missing tab label t_' + k)
  else if (s.en.length > 12 || s.km.length > 12) systemProblems.push('tab label too long: t_' + k)
})
Object.keys(demoData.strings).filter((k) => /^p_/.test(k)).forEach((k) => {
  const s = demoData.strings[k]
  if (s.en.length > 18) systemProblems.push('action label over 18 letters: ' + k + ' ' + s.en)
  if (s.km.length > 20) systemProblems.push('action label over 20 characters: ' + k + ' ' + s.km)
})
check('design system: colours, radii, sizes and weights only through tokens; one button, option and switch; equal and one-row marks; short tab and action labels', systemProblems)

const idProblems = []
const RESERVED = /^(settings|sidebar|customize|upgrade|downloads|comment-.*)$/i
const NEEDED = { 'index.html': ['top', 'try', 'safety', 'plans'], 'pricing.html': ['cards', 'compare'], 'security.html': ['claims', 'not-claimed', 'numbers'] }
htmlFiles.forEach((f) => {
  const text = read(f)
  const ids = Array.from(text.matchAll(/\sid="([^"]+)"/g)).map((m) => m[1])
  ids.forEach((id) => { if (RESERVED.test(id)) idProblems.push(rel(f) + ' id ' + id) })
  if (new Set(ids).size !== ids.length) idProblems.push(rel(f) + ' duplicate id')
  ;(NEEDED[rel(f)] || []).forEach((id) => { if (!new RegExp('<section[^>]*\\sid="' + id + '"[^>]*\\sdata-guide="').test(text) && !new RegExp('<section[^>]*\\sdata-guide="[^"]*"[^>]*\\sid="' + id + '"').test(text)) idProblems.push(rel(f) + ' section ' + id + ' with data-guide') })
})
demoSrc.split(/\n/).forEach((line) => { for (const m of line.matchAll(/\bid: '([a-z-]+)'/g)) if (RESERVED.test(m[1])) idProblems.push('demo id ' + m[1]) })
check('guide: short section ids, none reserved', idProblems)

const tierProblems = []
const feat = (k) => plans.features.find((f) => f.key === k)
;['website', 'site_editor'].forEach((k) => { if (!feat(k) || feat(k).from !== 'pro') tierProblems.push(k + ' must start at pro') })
const basic = plans.plans.find((p) => p.key === 'basic')
if (/website|site/i.test(basic.summary.en) || basic.summary.km.includes('គេហទំព័រ')) tierProblems.push('Basic summary mentions the website')
if (!/website/i.test(plans.plans.find((p) => p.key === 'pro').summary.en)) tierProblems.push('Pro summary must name the website')
if (/website/i.test(plans.product.tagline.en) || plans.product.tagline.km.includes('គេហទំព័រ')) tierProblems.push('tagline promises a website to every shop')
if (!Array.isArray(plans.sizes) || !plans.sizes.length) tierProblems.push('sizes must be a list')
else plans.sizes.forEach((size) => {
  if (!bilingual(size.label)) tierProblems.push('size label')
  PLAN_KEYS.forEach((k) => {
    if (!bilingual(size.values && size.values[k])) tierProblems.push(size.key + ' in words for ' + k)
    else if (/\p{Nd}/u.test(size.values[k].en + size.values[k].km)) tierProblems.push(size.key + ' names a figure for ' + k)
  })
})
if ('limits' in plans) tierProblems.push('the limits of the system are on the public page')
check('plans: website and website editor start at Pro, Basic says nothing about a website, sizes are words and no limit is published', tierProblems)

const secProblems = []
const FORBIDDEN_FIELDS = ['evidence', 'confidence', 'proof_shot', 'km_check', 'km_note', 'not_found', 'lead_notes', 'must_show', 'reach']
const PATH_LINE = /[A-Za-z0-9_./-]+\.(?:ts|tsx|cjs|mjs|js|json|toml|sql|md|yml):[0-9]+/
const inTests = (f) => /^tests\//.test(rel(f))
const secFile = path.join(SITE, 'security.json')
if (!fs.existsSync(secFile)) secProblems.push('security.json is missing')
else {
  const sec = JSON.parse(read(secFile))
  const walkKeys = (v, where) => {
    if (Array.isArray(v)) v.forEach((x, i) => walkKeys(x, where + '[' + i + ']'))
    else if (v && typeof v === 'object') Object.keys(v).forEach((k) => { if (FORBIDDEN_FIELDS.includes(k)) secProblems.push('forbidden field ' + k + ' at ' + where); walkKeys(v[k], where + '.' + k) })
  }
  walkKeys(sec, 'security.json')
  Object.keys(sec).forEach((k) => { if (!['intro', 'groups', 'not_claimed', 'facts'].includes(k)) secProblems.push('unexpected top-level field ' + k) })
  if (!bilingual(sec.intro)) secProblems.push('intro needs en and km')
  if (!Array.isArray(sec.groups) || sec.groups.length === 0) secProblems.push('no groups')
  else sec.groups.forEach((g, gi) => {
    Object.keys(g).forEach((k) => { if (!['title', 'claims'].includes(k)) secProblems.push('group ' + gi + ' field ' + k) })
    if (!bilingual(g.title)) secProblems.push('group ' + gi + ' title')
    g.claims.forEach((c, ci) => {
      Object.keys(c).forEach((k) => { if (!['claim', 'how'].includes(k)) secProblems.push('claim ' + gi + '.' + ci + ' field ' + k) })
      if (!bilingual(c.claim) || !bilingual(c.how)) secProblems.push('claim ' + gi + '.' + ci + ' needs claim and how in en and km')
      else {
        const cw = c.claim.en.trim().split(/\s+/).length
        const hw = c.how.en.trim().split(/\s+/).length
        if (cw > 14) secProblems.push('claim ' + gi + '.' + ci + ' has ' + cw + ' words, the limit is 14')
        if (hw > 30) secProblems.push('how ' + gi + '.' + ci + ' has ' + hw + ' words, the limit is 30')
      }
    })
  })
  if (!Array.isArray(sec.not_claimed) || sec.not_claimed.length === 0) secProblems.push('what we do not claim is empty')
  else sec.not_claimed.forEach((n, i) => {
    if (!bilingual(n)) secProblems.push('not claimed ' + i)
    else if (n.en.trim().split(/\s+/).length > 10) secProblems.push('not claimed ' + i + ' has more than 10 words')
  })
  const wc = (s) => s.trim().split(/\s+/).length
  const shownWords = wc(sec.intro.en) + sec.groups.reduce((n, g) => n + wc(g.title.en) + g.claims.reduce((m, c) => m + wc(c.claim.en), 0), 0) + sec.not_claimed.reduce((n, x) => n + wc(x.en), 0) + sec.facts.reduce((n, f) => n + wc(f.en) + 1, 0)
  if (shownWords > 900) secProblems.push('the security page shows ' + shownWords + ' English words with every How closed; the limit is 900 (45% of 2,446 before, with room for headings)')
  if (!/details/.test(siteJsText) || !/s_how/.test(siteJsText)) secProblems.push('each claim needs a How disclosure')
  if (!/matchMedia\('\(max-width: 899px\)'\)/.test(siteJsText)) secProblems.push('the security groups tap-to-open breakpoint must be 900px')
  if (!Array.isArray(sec.facts)) secProblems.push('facts')
  else sec.facts.forEach((f, i) => {
    Object.keys(f).forEach((k) => { if (!['value', 'en', 'km'].includes(k)) secProblems.push('fact ' + i + ' field ' + k) })
    if (!nonEmpty(f.value) || !bilingual(f)) secProblems.push('fact ' + i)
  })
}
textFiles.forEach((f) => {
  if (inTests(f)) return
  const text = read(f)
  if (PATH_LINE.test(text)) secProblems.push(rel(f) + ' has text that looks like a source file and line number')
  FORBIDDEN_FIELDS.forEach((k) => { if (new RegExp('["\'"]' + k + '["\'"]\\s*:').test(text)) secProblems.push(rel(f) + ' has the field name ' + k) })
})
check('security: only the reviewed fields are published, no evidence, confidence, proof or source line text, not-claimed list present', secProblems)

const aboutProblems = []
if (!('about' in plans)) aboutProblems.push('plans.json needs an about entry (null until filled)')
else if (plans.about !== null) {
  const a = plans.about
  if (!nonEmpty(a.name)) aboutProblems.push('about name')
  for (const k of ['role', 'bio']) if (a[k] !== null && !bilingual(a[k])) aboutProblems.push('about ' + k + ' is null or in both languages')
  if (!(a.photo === null || nonEmpty(a.photo))) aboutProblems.push('about photo')
  if (!Array.isArray(a.projects)) aboutProblems.push('about projects')
  else a.projects.forEach((p, i) => { if (!nonEmpty(p.name) || !bilingual(p.what)) aboutProblems.push('about project ' + i) })
  if (a.first_client !== null && !(a.first_client && nonEmpty(a.first_client.name) && bilingual(a.first_client.note))) aboutProblems.push('about first_client')
}
if (!/<section[^>]*id="about"[^>]*hidden/.test(indexHtmlText)) aboutProblems.push('about section must start hidden')
{ // Only what was given is drawn: a part left empty leaves no blank line, list or box behind.
  const code = siteJsText.replace(/\r\n/g, '\n')
  const body = code.slice(code.indexOf('  const initials = (name) =>'), code.indexOf('  const safeUrl = (value) =>'))
  const node = (tag, cls, text) => ({ tag, cls: cls || '', text: text || '', kids: [], attrs: {}, hidden: false, set textContent (v) { this.text = v }, appendChild (n) { this.kids.push(n) }, replaceChildren () { this.kids = [] }, setAttribute (k, v) { this.attrs[k] = v } })
  const draw = (about) => {
    const at = { about: node('section'), 'about-card': node('div'), 'h-about': node('h2') }
    const doc = { getElementById: (id) => at[id], createElement: (tag) => node(tag), createTextNode: (text) => node('#text', '', text) }
    new Function('document', 'plansData', 't', 'pick', 'el', body + '\nrenderAbout()')(doc, { about, product: { name: 'P' } }, (k) => k, (v) => v.en, node)
    const all = []
    const walk = (n) => { all.push(n); n.kids.forEach(walk) }
    at['about-card'].kids.forEach(walk)
    return { hidden: at.about.hidden, all, empty: all.filter((n) => !n.text && !n.kids.length && n.tag !== 'img').length, classes: all.map((n) => n.cls).filter(Boolean).join(' ') }
  }
  const two = (en) => ({ en, km: en })
  const only = draw({ name: 'Sample Maker', role: null, bio: null, photo: null, projects: [], first_client: null })
  if (only.hidden || only.empty || only.classes !== 'about-id about-initials about-name') aboutProblems.push('a name alone draws ' + only.classes + ', ' + only.empty + ' empty')
  const full = draw({ name: 'Sample Maker', role: two('role'), bio: two('bio'), photo: null, projects: [{ name: 'x', what: two('y') }], first_client: { name: 'z', note: two('n') } })
  if (full.empty || full.classes !== 'about-id about-initials about-name about-role about-sub about-list about-first' || !full.all.some((n) => n.text === 'bio')) aboutProblems.push('a full entry draws ' + full.classes)
  if (!draw(null).hidden) aboutProblems.push('no entry must keep the section hidden')
}
check('about: the slot exists, is null or has a name, draws only what was given, and the section starts hidden', aboutProblems)

const pageProblems = []
htmlFiles.forEach((f) => {
  const text = read(f)
  const name = rel(f)
  if ((text.match(/<h1[\s>]/g) || []).length !== 1) pageProblems.push(name + ' needs exactly one h1')
  if (!/<html lang="en"(?: data-root)?>/.test(text)) pageProblems.push(name + ' html lang')
  if (!/<meta name="viewport"/.test(text)) pageProblems.push(name + ' viewport')
  for (const m of text.matchAll(/<img\b[^>]*>/g)) {
    const tag = m[0]
    if (!/\balt="[^"]*"/.test(tag)) pageProblems.push(name + ' img without alt')
    if (!/\bwidth="\d+"/.test(tag) || !/\bheight="\d+"/.test(tag)) pageProblems.push(name + ' img without width and height')
  }
  if (!/data-lang-toggle/.test(text) || /data-lang="/.test(text)) pageProblems.push(name + ' needs the language button')
  if (/data-theme|theme-toggle|color-scheme" content="(?!light")/.test(text)) pageProblems.push(name + ' must have no theme attribute or button and a light color-scheme')
  if (!/<a class="btn bar-try" href="(?:\/?index\.html)?#try"/.test(text)) pageProblems.push(name + ' needs the Try the demo button in the bar')
  if (!/id="menu-btn"[^>]*aria-expanded="false"[^>]*aria-controls="menu-panel"/.test(text) || !/id="menu-panel" hidden/.test(text)) pageProblems.push(name + ' needs the phone menu button and panel')
  if (/class="seg\b[^"]*"[^>]*>\s*<a class="opt"/.test(text)) pageProblems.push(name + ' still has the boxed menu')
  if (!/<footer class="foot band">/.test(text) || !/href="\/?privacy\.html"/.test(text)) pageProblems.push(name + ' needs the footer with the privacy link')
  if (!/<nav\b/.test(text) || !/<main\b/.test(text) || !/<footer\b/.test(text)) pageProblems.push(name + ' landmarks')
})
const imgFiles = allFiles.filter((f) => /^img\//.test(rel(f)))
imgFiles.forEach((f) => { if (/expense/i.test(rel(f))) pageProblems.push('expenses picture ' + rel(f)) })
const scriptOrder = Array.from(indexHtmlText.matchAll(/<script src="([^"]+)" defer>/g)).map((m) => m[1]).join(',')
if (scriptOrder !== 'site.js,demo-core.js,demo-ui.js,demo-sell.js,demo-manage.js,demo-views.js,demo.js') pageProblems.push('script order is ' + scriptOrder)
const navProblems = []
if (!/class="skip" href="#main"[^>]*>[^<]*<\/a>\s*<a class="skip" href="#try" data-i18n="skip_demo"/.test(indexHtmlText)) navProblems.push('index.html needs the demo skip link right after the content skip link')
const demoJs = read(path.join(SITE, 'demo.js'))
const navRow = demoJs.match(/const NAV = \[(.*)\]\r?\n/)
if (!navRow) navProblems.push('NAV row not found')
else {
  const items = Array.from(navRow[1].matchAll(/\['([a-z_]+)', '([a-z]+)', (null|'[a-z]+')\]/g))
  if (items.length !== 13) navProblems.push('the demo sidebar should have the 13 items of the system')
  if (items.map((m) => m[1]).join(',') !== 'dashboard,notes,web_editor,promotions,pos,products,inventory,branches,sales,contacts,review,receipt_settings,library') navProblems.push('the demo sidebar order differs from the system')
  const screensDefined = ['till', 'receipts', 'receiptsettings', 'count', 'reports', 'customers', 'dashboard', 'products', 'sales', 'backup']
  items.forEach((m) => { if (m[3] !== 'null' && !screensDefined.includes(m[3].replace(/'/g, ''))) navProblems.push('sidebar item ' + m[1] + ' opens an unknown screen') })
  if (items.filter((m) => m[3] === 'null').length !== 6) navProblems.push('only the five parts without a demo screen and Library may answer with the toast')
}
check('demo sidebar and skip link: every item opens a screen, Library toasts, the demo skip link is second', navProblems)
check('pages: one h1, alt text, sizes, language buttons, landmarks, scripts load in order', pageProblems)

const policyProblems = []
htmlFiles.forEach((f) => {
  const text = read(f)
  const name = rel(f)
  const headEnd = text.indexOf('</head>')
  const scripts = Array.from(text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g))
  scripts.forEach((m) => {
    if (m[2].trim() !== '') policyProblems.push(name + ' has an inline script body')
    if (!/\bsrc="/.test(m[1])) policyProblems.push(name + ' has a script without src')
  })
  const first = scripts[0]
  const wantHead = name === '404.html' ? '/head.js' : 'head.js'
  if (!first || first[1].trim() !== 'src="' + wantHead + '"' || first.index > headEnd) policyProblems.push(name + ' must load ' + wantHead + ' first in the head, with no defer or async')
  if (/<style\b/i.test(text)) policyProblems.push(name + ' has an inline style element')
  if (/\sstyle\s*=/i.test(text)) policyProblems.push(name + ' has a style attribute')
  if (/\son[a-z]+\s*=/i.test(text.replace(/\bdata-[a-z-]+="[^"]*"/g, ''))) policyProblems.push(name + ' has an inline event handler')
  if (/javascript:/i.test(text)) policyProblems.push(name + ' has a javascript: link')
})
codeFiles.filter((f) => /\.js$/i.test(f)).forEach((f) => {
  const text = read(f)
  const name = rel(f)
  if (/\bstyle\s*=\s*\\?["']/.test(text)) policyProblems.push(name + ' builds a style attribute')
  if (/setAttribute\(\s*['"]style['"]/.test(text) || /['"]style['"]\s*:/.test(text)) policyProblems.push(name + ' sets a style attribute')
  if (/\beval\s*\(|new\s+Function\b|setTimeout\(\s*['"`]|setInterval\(\s*['"`]/.test(text)) policyProblems.push(name + ' uses eval, new Function or a string timer')
  if (/javascript:/i.test(text)) policyProblems.push(name + ' has a javascript: link')
  if (/<style\b/i.test(text)) policyProblems.push(name + ' builds a style element')
  if (/\bon(?:click|input|change|load|error|submit|key\w*|pointer\w*)\s*=\s*\\?["']/i.test(text)) policyProblems.push(name + ' builds an inline event handler')
})
codeFiles.filter((f) => /\.css$/i.test(f)).forEach((f) => { if (/@import/i.test(read(f))) policyProblems.push(rel(f) + ' uses @import') })
check('content policy: no inline script, style element or attribute, event handler, javascript: link or eval; head.js loads first on every page', policyProblems)

const notFoundProblems = []
const nf = path.join(SITE, '404.html')
if (!fs.existsSync(nf)) notFoundProblems.push('404.html is missing')
else {
  const text = read(nf)
  if (/demo[^"']*\.js/.test(text)) notFoundProblems.push('404.html must not load the demo scripts')
  if (!/<script src="\/site\.js" defer><\/script>/.test(text)) notFoundProblems.push('404.html loads site.js by an absolute path')
  if (!/<link rel="stylesheet" href="\/styles\.css">/.test(text)) notFoundProblems.push('404.html loads styles.css by an absolute path')
  if (!/data-i18n="nf_h"/.test(text) || !/data-i18n="nf_back"/.test(text)) notFoundProblems.push('404.html needs its heading and the way back')
  if (!/<a class="btn" href="\/index\.html"[^>]*data-i18n="nf_back"/.test(text) || !/<main id="main" class="nf-main">/.test(text)) notFoundProblems.push('404.html button must lead to the introduction')
  if (!/<header class="top">/.test(text) || !/<footer class="foot band">/.test(text)) notFoundProblems.push('404.html needs the site header and footer')
  if (!STRINGS.en.nf_h || !STRINGS.km.nf_h) notFoundProblems.push('404 heading in both languages')
}
const idFile = path.join(SITE, 'site-id.txt')
if (!fs.existsSync(idFile) || read(idFile).trim() !== 'flexos-site') notFoundProblems.push('site-id.txt must hold flexos-site')
check('404 page and site-id.txt: page in the site look with a way back, no demo scripts; the deploy guard marker', notFoundProblems)

const statusProblems = []
const siteSrc = read(path.join(SITE, 'site.js'))
plans.features.filter((f) => f.status !== 'built').forEach((f) => {
  if (f.status === 'partly' && !bilingual(f.note)) statusProblems.push(f.key + ' is partly and needs a note in both languages')
  if (f.status === 'planned' && f.note && !bilingual(f.note)) statusProblems.push(f.key + ' has a note that needs both languages')
})
;['partly', 'coming', 'leg_partly', 'leg_coming', 'leg_included', 'leg_no'].forEach((k) => { if (!nonEmpty(STRINGS.en[k]) || !nonEmpty(STRINGS.km[k])) statusProblems.push('string ' + k + ' in both languages') })
if (!/half:/.test(siteSrc) || !/status === 'partly' \? 'half'/.test(siteSrc)) statusProblems.push('a partly feature needs its own mark')
if ((siteSrc.match(/withNote\(/g) || []).length < 2) statusProblems.push('the note must be reachable by hover, focus and tap on the card row and in the table')
if (/line-clamp/.test(read(path.join(SITE, 'styles.css')).split('.feature-name')[1] || '')) statusProblems.push('table labels must not be clamped')
check('feature status: every feature that is not fully included has its own mark and word, and a note where plans.json has one, in both languages', statusProblems)

const groupProblems = []
const groupKeys = (plans.groups || []).map((g) => g.key)
const WANT_GROUPS = ['selling', 'stock', 'money', 'customers', 'website', 'messages', 'safety', 'setup']
if (JSON.stringify(groupKeys) !== JSON.stringify(WANT_GROUPS)) groupProblems.push('groups must be, in order: ' + WANT_GROUPS.join(', '))
;(plans.groups || []).forEach((g) => { if (!bilingual(g.label) || !g.icon) groupProblems.push('group ' + g.key + ' needs a label in both languages and an icon') })
const everyItem = plans.every_plan.concat(plans.features)
if (everyItem.length !== 34 || plans.every_plan.length !== 12 || plans.features.length !== 22) groupProblems.push('expected 12 every-plan items and 22 features, found ' + plans.every_plan.length + ' and ' + plans.features.length)
const seenKeys = new Set()
everyItem.forEach((f) => {
  if (seenKeys.has(f.key)) groupProblems.push('item ' + f.key + ' appears twice')
  seenKeys.add(f.key)
  if (!groupKeys.includes(f.group)) groupProblems.push('item ' + f.key + ' has no valid group')
  const words = f.label.en.trim().split(/\s+/).length
  if (words > 6) groupProblems.push('label of ' + f.key + ' has ' + words + ' words, the limit is 6')
  if (!bilingual(f.label)) groupProblems.push('label of ' + f.key + ' needs both languages')
})
groupKeys.forEach((k) => { if (!everyItem.some((f) => f.group === k)) groupProblems.push('group ' + k + ' is empty') })
if (!/groupRows\(group\)/.test(siteSrc) || !/data-closed/.test(siteSrc) || !/aria-expanded/.test(siteSrc)) groupProblems.push('the table needs closable groups built from groupRows')
if (/featureRows|renderEvery/.test(siteSrc)) groupProblems.push('the old card rows and In every plan tiles must be gone')
if (/id="every"|every-list/.test(read(path.join(SITE, 'pricing.html')))) groupProblems.push('pricing.html must not keep the In every plan section')
check('plans by feature area: 8 groups in order, 34 items each in exactly one group, labels at most six words, both languages', groupProblems)

const testCountProblems = []
const stated = (() => {
  const f = JSON.parse(read(path.join(SITE, 'security.json'))).facts[0]
  return Number(String(f.value).replace(/[^\d]/g, ''))
})()
const repoRoot = path.resolve(SITE, '..')
const serverTests = path.join(repoRoot, 'cloudflare', 'scripts')
const appTests = path.join(repoRoot, 'frontend', 'tests')
if (fs.existsSync(serverTests) && fs.existsSync(appTests)) {
  const total = fs.readdirSync(serverTests).filter((n) => /^test-.*\.cjs$/.test(n)).length + fs.readdirSync(appTests).filter((n) => /\.test\.ts$/.test(n)).length
  if (total < stated) testCountProblems.push('the page states ' + stated + ' test files but ' + total + ' exist')
}
if (!(stated >= 1000)) testCountProblems.push('the first fact must state a test-file floor')
if (/run before each release|before each release/i.test(read(path.join(SITE, 'security.json')))) testCountProblems.push('the page must not say the tests run before each release')
check('test-file fact: the number on the page is a floor the repository still reaches', testCountProblems)

const barProblems = []
const headJs = read(path.join(SITE, 'head.js'))
if (/theme|dark|localStorage/i.test(headJs)) barProblems.push('head.js must only add the js class')
const demoSheets = demoCss + read(path.join(SITE, 'demo-more.css'))
if (/data-theme|theme-toggle|prefers-color-scheme|isDark|setTheme|paintTheme|THEME_KEY|theme_to_/.test(siteSrc + css + demoSheets + htmlFiles.map(read).join(''))) barProblems.push('no theme attribute, toggle, string or media query may remain on the pages')
if (!/removeItem\('bos-site-theme'\)/.test(siteSrc) || /getItem\('bos-site-theme'\)|setItem\('bos-site-theme'/.test(siteSrc)) barProblems.push('the old theme key is removed once on load and never read or written')
if (/theme_to_|moon|sun:/.test(JSON.stringify(STRINGS)) || /\bmoon\b|\bsun:/.test(siteSrc)) barProblems.push('no theme strings or icons in site.js')
if ('sign_in_url' in plans.product) barProblems.push('product.sign_in_url is no longer used')
if (typeof plans.product.terms_ready !== 'boolean') barProblems.push('product.terms_ready must be true or false')
if (!/terms_ready !== true/.test(siteSrc)) barProblems.push('Terms shows only when terms_ready is true')
const { parseShopAddress } = require(path.join(SITE, 'site.js'))
const S = 'https:' + '//'
const BAD = ['http:' + '//x.com', 'x', 'a@b.com', S + 'user:pw@x.com', 'javascript:alert(1)', '//x.com', 'shop example.com', ' ', '', S, 'ftp:' + '//x.com', 'x.c0m1', '1.2.3.4', S + 'x.com@evil.com', '-a.example.com', 'a_b.example.com', 'data:text/html,hi', 'https:evil.com', 'shop.example.com:8443', S + 'shop.example.com:8443/', S + 'shop.example.com:443/', 'shop.example.com:']
BAD.forEach((s) => { if (parseShopAddress(s) !== null) barProblems.push('address "' + s + '" must be refused, got ' + parseShopAddress(s)) })
const OK = S + 'shop.example.com/'
const GOOD = [['shop.example.com', OK], [S + 'shop.example.com', OK], ['  Shop.Example.com ', OK], ['shop.example.com/path?x=1', OK], [S.toUpperCase() + 'shop.example.com', OK]]
GOOD.forEach(([s, want]) => { if (parseShopAddress(s) !== want) barProblems.push('address "' + s + '" should lead to ' + want + ', got ' + parseShopAddress(s)) })
if (/location\.(?:search|hash)|URLSearchParams|document\.referrer/.test(siteSrc)) barProblems.push('the shop address must never be read from the link, query string or hash')
if (!/window\.location\.href = url/.test(siteSrc) || (siteSrc.match(/location\.href\s*=/g) || []).length !== 1) barProblems.push('exactly one place sends the visitor away, and only with the parsed address')
htmlFiles.forEach((f) => {
  const s = read(f)
  if (!/id="signin-box" role="dialog" aria-labelledby="signin-title" hidden/.test(s) || !/data-signin aria-haspopup="dialog" aria-expanded="false" aria-controls="signin-box"/.test(s)) barProblems.push(rel(f) + ' needs the Sign in button and its dialog')
  if ((s.match(/<input\b/g) || []).length !== 1 || /type="(?:password|email|tel)"|autocomplete="(?:username|current-password|new-password|email)"|<form\b/i.test(s)) barProblems.push(rel(f) + ' must hold the single address field and no form, user name or password field')
})
;['si_title', 'si_line', 'si_label', 'si_note', 'si_open', 'si_forget', 'si_opens', 'si_error'].forEach((k) => { if (!nonEmpty(STRINGS.en[k]) || !nonEmpty(STRINGS.km[k])) barProblems.push('string ' + k) })
if (!STRINGS.en.si_opens.includes('{url}') || !STRINGS.km.si_opens.includes('{url}')) barProblems.push('si_opens needs {url}')
;['lang_other', 'lang_short', 'lang_aria', 'menu_open', 'menu_close'].forEach((k) => { if (!nonEmpty(STRINGS.en[k]) || !nonEmpty(STRINGS.km[k])) barProblems.push('string ' + k) })
if (STRINGS.en.lang_other !== '\u1781\u17D2\u1798\u17C2\u179A' || STRINGS.km.lang_other !== 'English') barProblems.push('the language button must name the other language')
if (!/\.quiet\s*\{[^}]*border:\s*0/.test(css) || !/\.nav a\s*\{[^}]*border:\s*0/.test(css)) barProblems.push('bar controls have no border')
check('top bar: one language button that alternates, quiet controls, Sign in and Terms only when set, light only (no theme button, attribute, string, icon or stored key)', barProblems)

const privProblems = []
const privFile = path.join(SITE, 'privacy.html')
if (!fs.existsSync(privFile)) privProblems.push('privacy.html is missing')
else {
  const text = read(privFile)
  const keys = Object.keys(STRINGS.en).filter((k) => /^priv_/.test(k))
  const enText = keys.map((k) => STRINGS.en[k]).join(' ')
  const wordCount = enText.split(/\s+/).filter(Boolean).length
  if (wordCount > 150) privProblems.push('privacy text has ' + wordCount + ' words, the limit is 150')
  ;['en', 'km'].forEach((l) => keys.forEach((k) => { if (l === 'en' && /\b(may|might|about)\b/i.test(STRINGS[l][k])) privProblems.push('hedge word in ' + k) }))
  keys.forEach((k) => { if (k !== 'priv_h1' && !new RegExp('data-i18n="' + k + '"').test(text)) privProblems.push('privacy.html does not show ' + k) })
  if (!/^Last changed: \d{1,2} [A-Z][a-z]+ \d{4}$/.test(STRINGS.en.priv_date)) privProblems.push('the page must show the date it was last changed')
  const jsAll = allFiles.filter((f) => /\.js$/i.test(f) && !inTests(f)).map((f) => [rel(f), read(f)])
  jsAll.forEach(([n, s]) => {
    if (/document\.cookie/.test(s)) privProblems.push(n + ' touches document.cookie')
    if (/XMLHttpRequest|sendBeacon|WebSocket|EventSource|navigator\.geolocation|method:\s*['"]POST/i.test(s)) privProblems.push(n + ' sends data out')
  })
  htmlFiles.forEach((f) => {
    const s = read(f)
    if (/<form\b|<textarea\b|<select\b/i.test(s) || (s.match(/<input\b/g) || []).length !== 1 || !/<input class="signin-input" id="signin-input" type="text"/.test(s)) privProblems.push(rel(f) + ' has a form or an input other than the shop address field')
    for (const m of s.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)) if (/^(?:[a-z]+:)?\/\//i.test(m[1])) privProblems.push(rel(f) + ' loads an outside script ' + m[1])
  })
  const consts = {}
  jsAll.forEach(([, s]) => { for (const m of s.matchAll(/const (\w+)\s*=\s*'(bos-[a-z-]+)'/g)) consts[m[1]] = m[2] })
  const keysUsed = new Set()
  jsAll.forEach(([, s]) => { for (const m of s.matchAll(/(?:local|session)Storage\.(?:get|set)Item\(\s*(?:'([^']+)'|(\w+))/g)) keysUsed.add(m[1] || consts[m[2]] || '?' + m[2]) })
  const want = ['bos-demo-device', 'bos-site-lang', 'bos-site-shop']
  if (JSON.stringify([...keysUsed].sort()) !== JSON.stringify(want)) privProblems.push('storage keys in use are ' + [...keysUsed].sort().join(',') + ', the page names language, demo view and shop address')
  if (!/Nothing you type on this website is sent to us/.test(STRINGS.en.priv_1) || !/shop address/.test(STRINGS.en.priv_7) || !/this browser until you press Forget/.test(STRINGS.en.priv_7)) privProblems.push('priv_1 and priv_7 must state what the code does with typed text and the shop address')
  const sentOut = jsAll.filter(([, s]) => /\blocation\.href\s*=|location\.assign|location\.replace|window\.open/.test(s)).map(([n]) => n)
  if (sentOut.join(',') !== 'site.js') privProblems.push('only site.js may send the visitor to another address, found ' + sentOut.join(','))
  if (!/language/.test(STRINGS.en.priv_3) || /theme/i.test(STRINGS.en.priv_3 + STRINGS.en.priv_7) || !/demo view/.test(STRINGS.en.priv_3)) privProblems.push('priv_3 must name the two things kept besides the shop address, and no theme')
  if (!/fonts\.googleapis\.com/.test(text) || !/Google Fonts/.test(STRINGS.en.priv_5)) privProblems.push('the font statement needs the font link it describes')
  const csp = read(path.join(SITE, '_headers'))
  if (!/connect-src 'self';/.test(csp) || !/script-src 'self';/.test(csp)) privProblems.push('the policy must keep connect-src and script-src to the site itself')
}
const pinProblems = []
const secText = read(secFile)
;['Once a device has its signed cookie', 'without full access', 'shared limit', 'Shop addresses use HTTPS, and browsers are told to keep using it', 'On Pro and higher', 'On Max and higher', 'Undo cannot reverse creating returns'].forEach((s) => { if (!secText.includes(s)) pinProblems.push('security.json must keep "' + s + '"') })
;['served over encrypted HTTPS', 'do not make shop staff wait', 'Non-administrator staff'].forEach((s) => { if (secText.includes(s)) pinProblems.push('security.json must not say "' + s + '"') })
if (!/Shop addresses use HTTPS/.test(siteSrc) || /served over encrypted HTTPS/.test(siteSrc)) pinProblems.push('the introduction Safety tile must pick the HTTPS claim by its new first words')
check('security wording pinned: the qualifiers added after the independent review cannot be shortened away again', pinProblems)

check('privacy page: at most 150 words, no hedge words, a date, in both languages, and every statement matches the site code (no cookie, no form, no outgoing data, no outside script, three storage keys, only the font hosts)', privProblems)

{
  const frameProblems = []
  const dj = read(path.join(SITE, 'demo.js'))
  const dc = read(path.join(SITE, 'demo.css'))
  const ds = read(path.join(SITE, 'demo-sell.js'))
  const dm = read(path.join(SITE, 'demo-manage.js'))
  const lw = dj.match(/const LAYOUT_W = (\d+)/)
  const ms = dj.match(/const MIN_SCALE = ([\d.]+)/)
  if (!lw || Number(lw[1]) < 1000 || Number(lw[1]) > 1100) frameProblems.push('the Computer frame has one fixed layout width between 1000 and 1100')
  if (!ms || Number(ms[1]) !== 0.6) frameProblems.push('the Computer frame never scales below 0.6')
  if (!/Math\.min\(1, Math\.max\(MIN_SCALE, bw \/ LAYOUT_W\)\)/.test(dj)) frameProblems.push('scale = box width / layout width, capped at 1, floored at MIN_SCALE')
  if (/DESIGN_W/.test(dj)) frameProblems.push('the old 780 reflow width must be gone')
  if (!/\.dev-box \{[^}]*touch-action: pan-x pan-y/.test(dc)) frameProblems.push('the frame pans by touch inside the stage')
  if (!/\.dev-fade/.test(dc) || !/data-more/.test(dj)) frameProblems.push('an edge fade shows there is more to pan to')
  if (!/\.chead \{[^}]*var\(--ccols\)/.test(dc) || !/\.crow \{[^}]*var\(--ccols\)/.test(dc)) frameProblems.push('Stock count header and rows share one column template')
  if (!/\.disc-row2 \.mbox[^{]*\{[^}]*min-width: \d+px/.test(dc) || !/\.mbox\[hidden\]/.test(dc)) frameProblems.push('the $ and riel discount boxes keep a minimum width and obey hidden')
  if (!/@media print/.test(dc) || !/#demo-print-sheet/.test(dc) || !/window\.print\(\)/.test(ds) || !/print_unavailable/.test(ds)) frameProblems.push('Print prints the receipt alone and says so when printing is unavailable')
  if (!/fill: 'forwards'/.test(dj) || !/window\.setTimeout\(done, \d+\)/.test(dj)) frameProblems.push('the add-to-cart thumbnail always ends and is removed')
  if (!/\.modal-back\.anim/.test(dc) || !/classList\.remove\('anim'\)/.test(dj)) frameProblems.push('windows settle without relying on animation events')
  if (!/lineOffCents/.test(ds) || !/ld-' \+ type/.test(ds)) frameProblems.push('the cart line has a working discount')
  if (!/crow-cnt' \}, countedEl, h\('span', \{ class: 'st-wrap' \}/.test(dm)) frameProblems.push('the status circle sits under Counted and the box under Count')
  check('demo frame: fixed layout width scaled to fit, panning below 0.6, shared count columns, discount boxes, print and save', frameProblems)
}

{
  const run = require('node:child_process').spawnSync(process.execPath, [path.join(__dirname, 'demo-core.test.cjs'), path.join(SITE, 'demo-core.js')], { encoding: 'utf8' })
  const out = String(run.stdout || '')
  const problems = out.split('\n').filter((l) => l.startsWith('FAIL'))
  if (run.error) problems.push('could not run: ' + run.error.message)
  if (run.status !== 0) problems.push('exit code ' + run.status + (run.stderr ? ' ' + String(run.stderr).trim().split('\n')[0] : ''))
  if (!out.includes('demo core checks passed')) problems.push('final line "demo core checks passed" missing')
  check('demo behaviour: report totals, split payments, membership, delivery fee, line price, discount limits', problems)
}

{
  const run = require('node:child_process').spawnSync(process.execPath, [path.join(__dirname, 'demo-fold.test.cjs')], { encoding: 'utf8' })
  const out = String(run.stdout || '')
  const problems = out.split('\n').filter((l) => l.startsWith('FAIL'))
  if (run.error) problems.push('could not run: ' + run.error.message)
  if (run.status !== 0) problems.push('exit code ' + run.status + (run.stderr ? ' ' + String(run.stderr).trim().split('\n')[0] : ''))
  if (!out.includes('demo fold checks passed')) problems.push('final line "demo fold checks passed" missing')
  check('demo rows: what does not fit folds into a "..." menu, and no converted row scrolls or wraps', problems)
}

{
  const problems = []
  const demoCss = read(path.join(SITE, 'demo.css'))
  const siteCss = read(path.join(SITE, 'styles.css'))
  for (const step of [4, 8, 12, 16, 24]) if (!new RegExp('--s-' + step + ':\\s*' + step + 'px;').test(siteCss)) problems.push('styles.css lacks --s-' + step + ': ' + step + 'px')
  const exceptions = new Set(['.bubble i|-5px', '.inp-wrap .inp|34px', '.sd-sub|116px', '.sh-body .sd-sub|96px'])
  const seen = new Set()
  const plain = demoCss.replace(/\/\*[\s\S]*?\*\//g, '')
  for (const rule of plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = rule[1].trim()
    for (const decl of rule[2].split(';')) {
      const m = decl.match(/^\s*((?:margin|padding)(?:-[a-z-]+)?|gap|row-gap|column-gap)\s*:\s*(.+?)\s*$/)
      if (!m) continue
      const rest = m[2].replace(/var\(--s-(4|8|12|16|24)\)/g, '').replace(/!important/g, '')
      for (const value of rest.match(/-?\d*\.?\d+(px|rem|em|pt)\b/g) || []) {
        if (value === '1px' || value === '2px') continue
        if (exceptions.has(selector + '|' + value)) { seen.add(selector + '|' + value); continue }
        problems.push(selector + ' { ' + m[1] + ': ' + m[2] + ' } is off the spacing scale')
      }
    }
  }
  for (const e of exceptions) if (!seen.has(e)) problems.push('spacing exception no longer used: ' + e)
  if (!/--app-field:\s*36px;/.test(demoCss) || !/--app-field-sm:\s*32px;/.test(demoCss)) problems.push('the field height must be 36px and the lone small button 32px')
  const heightOf = (selector) => {
    const hit = [...plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((r) => r[1].trim() === selector).map((r) => (r[2].match(/(?:^|;)\s*(?:min-)?height:\s*([^;]+)/) || [])[1]).filter(Boolean)
    return hit.length ? hit[hit.length - 1].trim() : ''
  }
  for (const selector of ['.ibtn', '.inp', '.btn-line, .btn-blue, .btn-go, .btn-send', '.mbox', '.cnt', '.stbtn']) {
    if (heightOf(selector) !== 'var(--app-field)') problems.push(selector + ' height is ' + (heightOf(selector) || 'not set') + ', not the one field height')
  }
  check('demo spacing: one scale (4, 8, 12, 16, 24) with listed exceptions, one field height', problems)
}

{
  const run = require('node:child_process').spawnSync(process.execPath, [path.join(__dirname, 'demo-areas.test.cjs')], { encoding: 'utf8' })
  const out = String(run.stdout || '')
  const problems = out.split('\n').filter((l) => l.startsWith('FAIL'))
  if (run.error) problems.push('could not run: ' + run.error.message)
  if (run.status !== 0) problems.push('exit code ' + run.status + (run.stderr ? ' ' + String(run.stderr).trim().split('\n')[0] : ''))
  if (!out.includes('demo areas checks passed')) problems.push('final line "demo areas checks passed" missing')
  check('demo areas: a pack downloads on first opening, the old screen stays until then, and Backup works', problems)
}
if (failed) {
  console.log(failed + ' check group(s) failed')
  process.exit(1)
}
console.log('all checks passed')
