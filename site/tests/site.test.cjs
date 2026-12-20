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

const plans = JSON.parse(read(path.join(SITE, 'plans.json')))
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
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|\/)/i.test(v) && !/^(?:mailto|tel):/i.test(v)) refProblems.push(rel(f) + ' ' + v)
    if (/^[a-z0-9._-]+(?:\/[a-z0-9._-]+)*(?:#.*)?$/i.test(v) && !v.startsWith('#')) {
      const target = path.join(path.dirname(f), v.split('#')[0])
      if (!fs.existsSync(target)) refProblems.push(rel(f) + ' missing ' + v)
    }
  }
})
codeFiles.forEach((f) => {
  const text = read(f)
  for (const m of text.matchAll(/url\(\s*['"]?([^'")]+)/g)) refProblems.push(rel(f) + ' url(' + m[1] + ')')
  for (const m of text.matchAll(/\bfetch\(\s*['"`]([^'"`]+)/g)) if (!/^[a-z0-9._-]+\.json$/i.test(m[1])) refProblems.push(rel(f) + ' fetch ' + m[1])
  for (const m of text.matchAll(/\bimport\s*(?:\(|[^;]*?from\s*)['"]([^'"]+)/g)) refProblems.push(rel(f) + ' import ' + m[1])
})
check('html, css, js: only relative links, local fetch, no import or url()', refProblems)

const wordProblems = []
textFiles.forEach((f) => {
  const text = read(f).toLowerCase()
  FORBIDDEN.forEach((w) => { if (text.includes(w)) wordProblems.push(rel(f) + ' has ' + w) })
})
allFiles.forEach((f) => {
  FORBIDDEN.forEach((w) => { if (rel(f).toLowerCase().includes(w)) wordProblems.push('file name ' + rel(f)) })
})
check('no forbidden shop words in any file under site/', wordProblems)

const { STRINGS } = require(path.join(SITE, 'site.js'))
const enKeys = Object.keys(STRINGS.en)
const kmKeys = Object.keys(STRINGS.km)
const jsText = read(path.join(SITE, 'site.js'))
const used = new Set()
htmlFiles.forEach((f) => {
  for (const m of read(f).matchAll(/data-(?:i18n(?:-alt|-aria)?|guide)="([^"]+)"/g)) used.add(m[1])
})
for (const m of jsText.matchAll(/\bt\('([a-z0-9_]+)'[,)]/g)) used.add(m[1])
for (const m of jsText.matchAll(/\bt\('([a-z0-9_]+_)'\s*\+/g)) enKeys.filter((k) => k.startsWith(m[1])).forEach((k) => used.add(k))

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

const NOT_IN_EVERY_PLAN = {
  en: [/branch/i, /telegram/i, /loyalt/i, /points/i, /stock count/i, /import/i, /automatic/i, /excel/i, /second/i, /\bAI\b/],
  km: [/សាខា/, /Telegram/i, /ពិន្ទុ/, /នាំចូល/, /ស្វ័យប្រវត្តិ/, /Excel/i, /ទីពីរ/]
}
const everyPlanKeys = enKeys.filter((k) => /^(c[1-8]_[td]|how[1-4]_[td]|s[1-5]|h_do|h_how|h_safe)$/.test(k))
const everyPlanProblems = []
everyPlanKeys.forEach((k) => {
  ;['en', 'km'].forEach((l) => NOT_IN_EVERY_PLAN[l].forEach((re) => { if (re.test(STRINGS[l][k])) everyPlanProblems.push(l + ' ' + k + ' mentions ' + re) }))
})
plans.every_plan.forEach((e) => {
  ;['en', 'km'].forEach((l) => NOT_IN_EVERY_PLAN[l].forEach((re) => { if (re.test(e.label[l])) everyPlanProblems.push(l + ' every_plan ' + e.key + ' mentions ' + re) }))
})
if (!/count: \{[^}]*plan: 'Pro'/.test(jsText) || !/t\('group_from', \{ plan: meta\.plan \}\)/.test(jsText)) everyPlanProblems.push('the stock count showcase must carry the From Pro tag')
if (!STRINGS.en.group_from.includes('{plan}') || !STRINGS.km.group_from.includes('{plan}')) everyPlanProblems.push('group_from needs {plan}')
check('wording: every-plan sections mention nothing from a higher plan; count picture says Pro', everyPlanProblems)

const allCopy = []
Object.entries(STRINGS).forEach(([l, o]) => Object.entries(o).forEach(([k, v]) => allCopy.push([l + ' ' + k, v])))
plans.plans.forEach((p) => ['en', 'km'].forEach((l) => allCopy.push([l + ' summary ' + p.key, p.summary[l]])))
plans.every_plan.forEach((e) => ['en', 'km'].forEach((l) => allCopy.push([l + ' every ' + e.key, e.label[l]])))
plans.features.forEach((f) => ['en', 'km'].forEach((l) => { allCopy.push([l + ' feature ' + f.key, f.label[l]]); if (f.note) allCopy.push([l + ' note ' + f.key, f.note[l]]) }))
const copyProblems = []
allCopy.forEach(([where, text]) => {
  if (/statements?\b/i.test(text)) copyProblems.push(where + ' says statements')
  if (/second branch/i.test(text)) copyProblems.push(where + ' says second branch')
  if (where.startsWith('km') && text.includes('គម្រោង')) copyProblems.push(where + ' uses គម្រោង')
  if (where.startsWith('km') && text.includes('ឆាប់ៗនេះ')) copyProblems.push(where + ' uses ឆាប់ៗនេះ')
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
  if (f.note) copyProblems.push('planned feature ' + f.key + ' still has a note')
})
check('copy: no statements, no second branch, no គម្រោង, no planned feature in a plan summary', copyProblems)

const fontProblems = []
htmlFiles.forEach((f) => {
  const text = read(f)
  const name = rel(f)
  if (!text.includes('<link rel="preconnect" href="https://fonts.googleapis.com">')) fontProblems.push(name + ' preconnect googleapis')
  if (!text.includes('<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>')) fontProblems.push(name + ' preconnect gstatic')
  if (!/family=Kantumruy\+Pro:wght@400;500;600;700&amp;display=swap/.test(text)) fontProblems.push(name + ' font stylesheet link')
  const hosts = new Set(Array.from(text.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)).map((m) => m[1]))
  hosts.forEach((h) => { if (h !== 'fonts.googleapis.com' && h !== 'fonts.gstatic.com') fontProblems.push(name + ' external host ' + h) })
})
const css = read(path.join(SITE, 'styles.css'))
if (!/"Kantumruy Pro", "Noto Sans Khmer", "Khmer OS Battambang", "Leelawadee UI", system-ui, sans-serif/.test(css)) fontProblems.push('font stack')
;['--ink: #0d1b2a', '--blue: #1657c9', '--blue-soft: #e8f0fd', '--surface: #f4f6fa', '--card: #ffffff', '--line: #dde3ec', '--muted: #51607a', '--ok: #1b7f4d', '--gold: #f2a900', '--paper: #fbfaf6', 'color-scheme: light'].forEach((tok) => { if (!css.includes(tok)) fontProblems.push('token ' + tok) })
for (const m of css.matchAll(/font-size:\s*([0-9.]+)rem/g)) if (parseFloat(m[1]) < 0.9) fontProblems.push('font-size under 0.9rem: ' + m[0])
check('fonts and tokens: Kantumruy Pro link on every page, only the two font hosts, design tokens, no text under 0.9rem', fontProblems)

const picProblems = []
const listed = plans.pictures
const NAME_OK = /^(?:(?:till|count|reports|dashboard|[a-z]+(?:-[a-z]+)*)-(?:desktop|phone)-(?:en|km)|receipt-(?:full|compact)-(?:en|km|both))$/
if (!Array.isArray(listed)) picProblems.push('plans.json pictures must be a list')
else {
  const names = listed.map((p) => p.name)
  if (new Set(names).size !== names.length) picProblems.push('duplicate picture names')
  listed.forEach((p) => {
    if (!NAME_OK.test(p.name)) picProblems.push('picture name ' + p.name)
    if (p.file !== 'img/' + p.name + '.png') picProblems.push('picture file for ' + p.name)
    if (!fs.existsSync(path.join(SITE, p.file))) picProblems.push('listed picture missing ' + p.file)
    if (!Number.isInteger(p.width) || p.width <= 0 || !Number.isInteger(p.height) || p.height <= 0) picProblems.push('picture size ' + p.name)
    else if (fs.existsSync(path.join(SITE, p.file))) {
      const head = fs.readFileSync(path.join(SITE, p.file)).subarray(0, 24)
      const pw = head.readUInt32BE(16)
      const ph = head.readUInt32BE(20)
      if (pw !== p.width * 2 || ph !== p.height * 2) picProblems.push('size of ' + p.name + ' is ' + p.width + 'x' + p.height + ' but the file is ' + pw + 'x' + ph + ' (listed size must be half)')
    }
  })
  const files = allFiles.filter((f) => /^img\//.test(rel(f))).map(rel)
  files.forEach((f) => { if (!names.some((n) => 'img/' + n + '.png' === f)) picProblems.push('picture on disk but not listed: ' + f) })
  ;['till-desktop-en', 'count-desktop-en', 'reports-desktop-en'].forEach((n) => { if (!names.includes(n)) picProblems.push('missing English computer picture ' + n) })
}
if (!/-en'/.test(jsText) && !/'-en'/.test(jsText) && !/\+ '-en'/.test(jsText)) picProblems.push('site.js has no fallback to the English picture')
if (/km_images/.test(jsText) || 'km_images' in plans) picProblems.push('old km_images list is still used')
htmlFiles.forEach((f) => {
  for (const m of read(f).matchAll(/<img\b[^>]*>/g)) {
    if (/data-pic=/.test(m[0]) && /\ssrc=/.test(m[0])) picProblems.push(rel(f) + ' img with data-pic must get its src from the script, so the other language is never requested')
  }
})
check('pictures: one list of pictures that exist, named by screen, device and language; English fallback in the code', picProblems)

const SUPERLATIVE = /\b(best|fastest|easiest|simplest|perfect|ultimate|guarantee[sd]?|unlimited|never fails|number one)\b/i
const showProblems = []
const showKeys = plans.showcase.map((r) => r.key)
if (JSON.stringify(showKeys) !== JSON.stringify(['till', 'count', 'reports', 'customers', 'receipt-settings'])) showProblems.push('showcase rows are ' + showKeys.join(','))
const pointOk = (pt, where) => {
  if (!(typeof pt.x === 'number' && pt.x >= 0 && pt.x <= 100 && typeof pt.y === 'number' && pt.y >= 0 && pt.y <= 100)) showProblems.push(where + ' position outside 0 to 100')
  if (!bilingual(pt.title) || !bilingual(pt.text)) showProblems.push(where + ' needs title and text in en and km')
  ;['en', 'km'].forEach((l) => ['title', 'text'].forEach((k) => { if (pt[k] && SUPERLATIVE.test(String(pt[k][l] || ''))) showProblems.push(where + ' ' + k + ' ' + l + ' promises too much') }))
  ;['tx', 'ty'].forEach((k) => { if (k in pt && !(typeof pt[k] === 'number' && pt[k] >= 0 && pt[k] <= 100)) showProblems.push(where + ' ' + k + ' outside 0 to 100') })
}
plans.showcase.forEach((row) => {
  Object.keys(row.views).forEach((view) => {
    if (!['desktop', 'phone'].includes(view)) showProblems.push(row.key + ' view ' + view)
    const pts = row.views[view]
    if (pts.length < 3 || pts.length > 5) showProblems.push(row.key + ' ' + view + ' has ' + pts.length + ' pointers, want 3 to 5')
    pts.forEach((pt, i) => pointOk(pt, row.key + ' ' + view + ' pointer ' + (i + 1)))
    if (!plans.pictures.some((p) => p.name.startsWith(row.key + '-' + view + '-'))) showProblems.push(row.key + ' ' + view + ' has pointers but no picture')
  })
})
const rcPoints = plans.receipts && plans.receipts.points
if (!Array.isArray(rcPoints) || rcPoints.length !== 3) showProblems.push('receipts need exactly 3 pointers')
else rcPoints.forEach((pt, i) => {
  if (!bilingual(pt.title) || !bilingual(pt.text)) showProblems.push('receipt pointer ' + (i + 1) + ' needs title and text in en and km')
  ;['full', 'compact'].forEach((mode) => ['en', 'km', 'both'].forEach((l) => {
    const at = pt.at && pt.at[mode] && pt.at[mode][l]
    if (!at) showProblems.push('receipt pointer ' + (i + 1) + ' has no place on ' + mode + ' ' + l)
    else pointOk(Object.assign({ title: pt.title, text: pt.text }, at), 'receipt pointer ' + (i + 1) + ' ' + mode + ' ' + l)
  }))
})
check('pointers: 3 to 5 per picture, position 0 to 100, both languages, no big promises', showProblems)

const idProblems = []
const RESERVED = /^(settings|sidebar|customize|upgrade|downloads|comment-.*)$/i
const NEEDED = { 'index.html': ['do', 'screens', 'receipts', 'start', 'safety', 'plans'], 'pricing.html': ['cards', 'every', 'compare'], 'security.html': ['claims', 'not-claimed', 'numbers'] }
htmlFiles.forEach((f) => {
  const text = read(f)
  const ids = Array.from(text.matchAll(/\sid="([^"]+)"/g)).map((m) => m[1])
  ids.forEach((id) => { if (RESERVED.test(id)) idProblems.push(rel(f) + ' id ' + id) })
  if (new Set(ids).size !== ids.length) idProblems.push(rel(f) + ' duplicate id')
  ;(NEEDED[rel(f)] || []).forEach((id) => { if (!new RegExp('<section[^>]*\\sid="' + id + '"[^>]*\\sdata-guide="').test(text) && !new RegExp('<section[^>]*\\sdata-guide="[^"]*"[^>]*\\sid="' + id + '"').test(text)) idProblems.push(rel(f) + ' section ' + id + ' with data-guide') })
  if (!/id="progress-bar"/.test(text)) idProblems.push(rel(f) + ' progress bar')
})
check('guide: short section ids, none reserved, a progress bar on both pages', idProblems)

const tierProblems = []
const feat = (k) => plans.features.find((f) => f.key === k)
;['website', 'site_editor'].forEach((k) => { if (!feat(k) || feat(k).from !== 'pro') tierProblems.push(k + ' must start at pro') })
const basic = plans.plans.find((p) => p.key === 'basic')
if (/website|site/i.test(basic.summary.en) || basic.summary.km.includes('គេហទំព័រ')) tierProblems.push('Basic summary mentions the website')
if (!/website/i.test(plans.plans.find((p) => p.key === 'pro').summary.en)) tierProblems.push('Pro summary must name the website')
if (/website/i.test(plans.product.tagline.en) || plans.product.tagline.km.includes('គេហទំព័រ')) tierProblems.push('tagline promises a website to every shop')
Object.entries(STRINGS).forEach(([l, o]) => Object.entries(o).forEach(([k, v]) => { if (/h_do|c[1-8]_|how[1-4]_|^s[1-5]$|fact_/.test(k) && (/website/i.test(v) || v.includes('គេហទំព័រ'))) tierProblems.push(l + ' ' + k + ' mentions the website') }))
if (!Array.isArray(plans.limits)) tierProblems.push('limits must be a list')
else plans.limits.forEach((lim) => {
  if (!bilingual(lim.label)) tierProblems.push('limit label')
  PLAN_KEYS.forEach((k) => { if (!(lim.values && k in lim.values)) tierProblems.push('limit value for ' + k) })
})
check('plans: website and website editor start at Pro, Basic says nothing about a website, limits is a list', tierProblems)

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
      Object.keys(c).forEach((k) => { if (!['claim', 'based_on'].includes(k)) secProblems.push('claim ' + gi + '.' + ci + ' field ' + k) })
      if (!bilingual(c.claim) || !bilingual(c.based_on)) secProblems.push('claim ' + gi + '.' + ci + ' needs claim and based_on in en and km')
    })
  })
  if (!Array.isArray(sec.not_claimed) || sec.not_claimed.length === 0) secProblems.push('what we do not claim is empty')
  else sec.not_claimed.forEach((n, i) => { if (!bilingual(n)) secProblems.push('not claimed ' + i) })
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
  if (!nonEmpty(a.name) || !bilingual(a.role) || !bilingual(a.bio)) aboutProblems.push('about name, role and bio')
  if (!(a.photo === null || nonEmpty(a.photo))) aboutProblems.push('about photo')
  if (!Array.isArray(a.projects)) aboutProblems.push('about projects')
  else a.projects.forEach((p, i) => { if (!nonEmpty(p.name) || !bilingual(p.what)) aboutProblems.push('about project ' + i) })
  if (a.first_client !== null && !(a.first_client && nonEmpty(a.first_client.name) && bilingual(a.first_client.note))) aboutProblems.push('about first_client')
}
const indexHtml = read(path.join(SITE, 'index.html'))
if (!/<section[^>]*id="about"[^>]*hidden/.test(indexHtml)) aboutProblems.push('about section must start hidden')
check('about: the slot exists, is null or complete, and the section starts hidden', aboutProblems)

const pageProblems = []
htmlFiles.forEach((f) => {
  const text = read(f)
  const name = rel(f)
  if ((text.match(/<h1[\s>]/g) || []).length !== 1) pageProblems.push(name + ' needs exactly one h1')
  if (!/<html lang="en">/.test(text)) pageProblems.push(name + ' html lang')
  if (!/<meta name="viewport"/.test(text)) pageProblems.push(name + ' viewport')
  for (const m of text.matchAll(/<img\b[^>]*>/g)) {
    const tag = m[0]
    if (!/\balt="[^"]+"/.test(tag)) pageProblems.push(name + ' img without alt')
    if (!/\bwidth="\d+"/.test(tag) || !/\bheight="\d+"/.test(tag)) pageProblems.push(name + ' img without width and height')
    if (/data-i18n-alt/.test(tag) === false) pageProblems.push(name + ' img alt not translated')
  }
  if (!/data-lang="en"/.test(text) || !/data-lang="km"/.test(text)) pageProblems.push(name + ' language buttons')
  if (!/<nav\b/.test(text) || !/<main\b/.test(text) || !/<footer\b/.test(text)) pageProblems.push(name + ' landmarks')
})
const imgs = allFiles.filter((f) => /^img\//.test(rel(f)))
if (imgs.length < 3) pageProblems.push('expected at least 3 pictures, found ' + imgs.length)
imgs.forEach((f) => { if (/expense/i.test(rel(f))) pageProblems.push('expenses picture ' + rel(f)) })
check('pages: one h1, alt text, sizes, language buttons, landmarks, 3 or more pictures', pageProblems)

if (failed) {
  console.log(failed + ' check group(s) failed')
  process.exit(1)
}
console.log('all checks passed')
