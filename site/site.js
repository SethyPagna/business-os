'use strict'

const STRINGS = {
  en: {
    skip: 'Skip to content',
    skip_demo: 'Skip to the demo',
    nav_label: 'Main menu',
    nav_intro: 'Introduction',
    nav_plans: 'Plans',
    nav_security: 'Security',
    lang_label: 'Language',
    title_index: '{name}: Introduction',
    title_pricing: '{name}: Plans and prices',
    title_security: '{name}: Security',
    title_404: '{name}: Page not found',
    nf_h: 'Page not found',
    nf_text: 'The address may be wrong, or the page has moved.',
    nf_back: 'Back to the introduction',

    hero_cta: 'See plans',
    guide_label: 'On this page',
    g_top: 'Start',
    g_try: 'Try it',
    g_shops: 'Shops',
    g_about: 'About',
    g_claims: 'What it does',

    h_shops: 'Shops running on {name}',
    shops_line: 'Open a shop\'s website.',
    shops_visit: 'Visit website',
    shops_tab: 'Opens in a new tab',

    h_safe: 'Safety',
    safe_more: 'How secure is it, and based on what?',
    h_plans: 'Plans',
    plans_link: 'Compare plans and prices',
    closing_h: 'Find the plan for your shop.',

    about_since: 'since {year}',
    about_first: 'First client',
    about_projects: 'Past work',
    h_about: 'Who builds {name}',

    sec_unavailable: 'The security details could not be shown. Please try again.',
    s_facts_h: 'In numbers',
    s_tap: 'Tap a group to open it.',
    s_items: '{n} items',
    s_not_lead: 'These are limits and open points. We list them so you can judge for yourself.',
    s_not_h: 'What we do not claim',
    s_based: 'Based on',
    s_do: 'What the system does',
    s_h1: 'Security',

    limits_h: 'Limits',

    h_contact: 'Contact us',
    contact_telegram: 'Telegram',
    contact_phone: 'Call us',
    contact_email: 'Email us',

    p_h1: 'Plans and prices',
    p_lead: 'Each plan includes everything in the plans before it.',
    p_every: 'In every plan',
    p_compare: 'Compare plans',
    p_caption: 'Which features each plan includes',
    p_feature: 'Feature',
    leg_included: 'Included',
    leg_partly: 'Partly: see note',
    leg_coming: 'Coming: not yet',
    plan_line: 'Each plan includes the plans before it.',
    partly: 'Partly',
    more_n: '+{n} more',
    group_from: 'From {plan}',

    ask_price: 'Ask for price',
    per_month: 'per month',
    per_year: 'per year',
    setup_fee: 'Set-up fee',
    coming: 'Coming',
    included: 'Included',
    not_included: 'Not included',
    plans_unavailable: 'The plans could not be shown. Please try again.',
    footer_note: 'English and Khmer. On phone, tablet and computer.'
  },
  km: {
    skip: 'រំលងទៅមាតិកា',
    skip_demo: 'រំលងទៅការសាកល្បង',
    nav_label: 'ម៉ឺនុយមេ',
    nav_intro: 'ការណែនាំ',
    nav_plans: 'កញ្ចប់',
    nav_security: 'សុវត្ថិភាព',
    lang_label: 'ភាសា',
    title_index: '{name}៖ ការណែនាំ',
    title_pricing: '{name}៖ កញ្ចប់ និងតម្លៃ',
    title_security: '{name}៖ សុវត្ថិភាព',
    title_404: '{name}៖ រកមិនឃើញទំព័រ',
    nf_h: 'រកមិនឃើញទំព័រ',
    nf_text: 'អាសយដ្ឋានអាចខុស ឬទំព័រនេះត្រូវបានផ្លាស់ទី។',
    nf_back: 'ត្រឡប់ទៅការណែនាំវិញ',

    hero_cta: 'មើលកញ្ចប់',
    guide_label: 'នៅលើទំព័រនេះ',
    g_top: 'ចាប់ផ្តើម',
    g_try: 'សាកល្បង',
    g_shops: 'ហាង',
    g_about: 'អំពី',
    g_claims: 'អ្វីដែលវាធ្វើ',

    h_shops: 'ហាងដែលប្រើ {name}',
    shops_line: 'បើកគេហទំព័ររបស់ហាង។',
    shops_visit: 'ចូលមើលគេហទំព័រ',
    shops_tab: 'បើកក្នុងផ្ទាំងថ្មី',

    h_safe: 'សុវត្ថិភាព',
    safe_more: 'សុវត្ថិភាពប៉ុណ្ណា ហើយផ្អែកលើអ្វី?',
    h_plans: 'កញ្ចប់',
    plans_link: 'ប្រៀបធៀបកញ្ចប់ និងតម្លៃ',
    closing_h: 'រកកញ្ចប់ដែលសមនឹងហាងអ្នក។',

    about_since: 'ចាប់តាំងពី {year}',
    about_first: 'អតិថិជនដំបូង',
    about_projects: 'ការងារពីមុន',
    h_about: 'អ្នកបង្កើត {name}',

    sec_unavailable: 'មិនអាចបង្ហាញព័ត៌មានសុវត្ថិភាពបានទេ។ សូមសាកម្តងទៀត។',
    s_facts_h: 'ជាតួលេខ',
    s_tap: 'ចុចក្រុមមួយដើម្បីបើក។',
    s_items: '{n} ចំណុច',
    s_not_lead: 'ទាំងនេះជាដែនកំណត់ និងចំណុចដែលនៅបើក។ យើងរាយបញ្ជីទុកឱ្យអ្នកវិនិច្ឆ័យដោយខ្លួនឯង។',
    s_not_h: 'អ្វីដែលយើងមិនអះអាង',
    s_based: 'ផ្អែកលើ',
    s_do: 'អ្វីដែលប្រព័ន្ធធ្វើ',
    s_h1: 'សុវត្ថិភាព',

    limits_h: 'ដែនកំណត់',

    h_contact: 'ទាក់ទងមកយើង',
    contact_telegram: 'Telegram',
    contact_phone: 'ទូរស័ព្ទមកយើង',
    contact_email: 'ផ្ញើអ៊ីមែលមកយើង',

    p_h1: 'កញ្ចប់ និងតម្លៃ',
    p_lead: 'កញ្ចប់នីមួយៗ មានមុខងារទាំងអស់របស់កញ្ចប់មុនៗ។',
    p_every: 'មានក្នុងគ្រប់កញ្ចប់',
    p_compare: 'ប្រៀបធៀបកញ្ចប់',
    p_caption: 'មុខងារដែលមានក្នុងកញ្ចប់នីមួយៗ',
    p_feature: 'មុខងារ',
    leg_included: 'មាន',
    leg_partly: 'មួយផ្នែក៖ មើលចំណាំ',
    leg_coming: 'នឹងមកដល់៖ មិនទាន់មាន',
    plan_line: 'កញ្ចប់នីមួយៗ មានមុខងារទាំងអស់របស់កញ្ចប់មុនៗ។',
    partly: 'មួយផ្នែក',
    more_n: '+{n} ទៀត',
    group_from: 'ចាប់ពីកញ្ចប់ {plan}',

    ask_price: 'សូមសួរតម្លៃ',
    per_month: 'ក្នុងមួយខែ',
    per_year: 'ក្នុងមួយឆ្នាំ',
    setup_fee: 'ថ្លៃដំឡើង',
    coming: 'នឹងមកដល់',
    included: 'មាន',
    not_included: 'មិនមាន',
    plans_unavailable: 'មិនអាចបង្ហាញកញ្ចប់បានទេ។ សូមសាកម្តងទៀត។',
    footer_note: 'ខ្មែរ និងអង់គ្លេស។ លើទូរស័ព្ទ ថេប្លេត កុំព្យូទ័រ។'
  }
}

if (typeof module !== 'undefined' && module.exports) module.exports = { STRINGS }

if (typeof document !== 'undefined') {
  const STORE_KEY = 'bos-site-lang'
  const THEME_KEY = 'bos-site-theme'
  const ICONS = {
    receipt: 'M6 3h12v18l-3-2-3 2-3-2-3 2z M9 8h6 M9 12h6',
    sales: 'M4 20V4 M4 20h16 M8 16v-4 M12 16V8 M16 16v-6',
    returns: 'M3 12a9 9 0 109-9 9.75 9.75 0 00-6.74 2.74L3 8 M3 3v5h5',
    shifts: 'M12 3a9 9 0 100 18 9 9 0 000-18z M12 7v5l3 2',
    half: 'M12 3a9 9 0 100 18 9 9 0 000-18z',
    products: 'M21 8l-9-5-9 5v8l9 5 9-5z M3 8l9 5 9-5 M12 13v8',
    stock: 'M12 3l9 5-9 5-9-5z M3 12l9 5 9-5 M3 16l9 5 9-5',
    expenses: 'M3 7a2 2 0 012-2h13v4 M3 7v11a2 2 0 002 2h15a1 1 0 001-1v-9a1 1 0 00-1-1H5a2 2 0 01-2-2 M16 14.5h.01',
    contacts: 'M16 20v-1a4 4 0 00-4-4H8a4 4 0 00-4 4v1 M10 11a3.5 3.5 0 100-7 3.5 3.5 0 000 7 M20 20v-1a4 4 0 00-3-3.9 M16 4.2a3.5 3.5 0 010 6.6',
    dashboard: 'M4 4h7v7H4z M13 4h7v4h-7z M13 10h7v10h-7z M4 13h7v7H4z',
    globe: 'M12 3a9 9 0 100 18 9 9 0 000-18z M3 12h18 M12 3c2.5 2.5 3.5 5.5 3.5 9s-1 6.5-3.5 9c-2.5-2.5-3.5-5.5-3.5-9s1-6.5 3.5-9',
    install: 'M12 4v11 M7.5 10.5L12 15l4.5-4.5 M5 20h14',
    shield: 'M12 3l8 3v6c0 4.6-3.2 7.8-8 9-4.8-1.2-8-4.4-8-9V6z M9 12l2.2 2.2L15.5 10',
    key: 'M7 11V8a5 5 0 0110 0v3 M5 11h14v10H5z M9 16h.01 M12 16h.01 M15 16h.01',
    log: 'M7 3h8l4 4v14H7z M15 3v4h4 M10 12h6 M10 16h6',
    backup: 'M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3z M4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6 M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6',
    check: 'M5 12.5l4.5 4.5L19 7.5',
    chevD: 'M6 9l6 6 6-6'
  }
  const EVERY_ICON = { till: 'receipt', sales: 'sales', returns: 'returns', shifts: 'shifts', products: 'products', stock: 'stock', expenses: 'expenses', contacts: 'contacts', dashboard: 'dashboard', languages: 'globe', install: 'install', safety: 'shield' }
  const THEMES = ['ink', 'gold', 'navy']

  let lang = 'en'
  let plansData = null
  let plansFailed = false
  let planOn = 'basic'

  const KEEP = [['ប្រូ', 'ម៉ូ', 'សិន'], ['កុំ', 'ព្យូ', 'ទ័រ'], ['ថេ', 'ប្លេ', 'ត']]
  const breaks = (text) => KEEP.reduce((s, parts) => s.split(parts.join('')).join(parts.join('\u2060')), text.replace(/(និង|ឬ|សម្រាប់|ដែល)(?=[\u1780-\u17B3])/g, '$1\u200B'))

  const t = (key, vars) => {
    const name = plansData ? plansData.product.name : 'Business OS'
    let text = String(STRINGS[lang][key]).replace('{name}', name)
    if (vars) Object.keys(vars).forEach((k) => { text = text.replace('{' + k + '}', vars[k]) })
    return lang === 'km' ? breaks(text) : text
  }

  const pick = (obj) => (lang === 'km' ? breaks(obj.km) : obj.en)

  const el = (tag, cls, text) => {
    const node = document.createElement(tag)
    if (cls) node.className = cls
    if (text != null) node.textContent = text
    return node
  }

  const clamped = (tag, cls, text) => {
    const node = el(tag, cls, text)
    node.setAttribute('data-clamp', '')
    return node
  }

  const oneRow = (node) => { node.setAttribute('data-one-row', ''); return node }

  const parseSvg = (markup) => {
    const holder = document.createElement('span')
    holder.innerHTML = markup
    return holder.firstChild
  }

  const icon = (name, cls) => parseSvg('<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" focusable="false" class="svg ' + (cls || '') + '"><path d="' + ICONS[name] + '"/>' + (name === 'half' ? '<path class="fill" d="M12 3a9 9 0 010 18z"/>' : '') + '</svg>')

  const markFor = (status) => icon(status === 'planned' ? 'shifts' : status === 'partly' ? 'half' : 'check')
  const statusWord = (status) => (status === 'planned' ? t('coming') : status === 'partly' ? t('partly') : t('included'))
  const withNote = (node, text) => { node.setAttribute('data-tip', text); node.setAttribute('tabindex', '0') }

  const markIcon = () => parseSvg('<svg viewBox="0 0 32 32" width="32" height="32" aria-hidden="true" class="mark"><rect width="32" height="32" rx="8"/><path d="M9 6h14v20l-3.5-2.3L16 26l-3.5-2.3L9 26z M12.5 14.5l2.5 2.5 4.5-5"/></svg>')

  const injectIcons = () => {
    document.querySelectorAll('[data-icon]').forEach((n) => {
      if (n.firstChild) return
      n.appendChild(n.getAttribute('data-icon') === 'mark' ? markIcon() : icon(n.getAttribute('data-icon')))
    })
  }

  const money = (amount) => new Intl.NumberFormat(lang === 'km' ? 'km-KH' : 'en-US', {
    style: 'currency',
    currency: plansData.currency
  }).format(amount)

  const visibleFeatures = () => plansData.features.filter((f) => f.status !== 'planned' || plansData.show_planned)

  const detectLang = () => {
    let saved = null
    try { saved = localStorage.getItem(STORE_KEY) } catch (e) { saved = null }
    if (saved === 'en' || saved === 'km') return saved
    const nav = String(navigator.language || '').toLowerCase()
    return nav.startsWith('km') ? 'km' : 'en'
  }

  const tip = { box: null, owner: null }

  const tipText = (node) => node.getAttribute('data-tip') || node.textContent.trim()

  const isCut = (node) => (node.hasAttribute('data-tip') && tipText(node) !== node.textContent.trim()) || node.scrollHeight > node.clientHeight + 1 || node.scrollWidth > node.clientWidth + 1

  const hideTip = () => {
    if (tip.box) tip.box.hidden = true
    tip.owner = null
  }

  const showTip = (node) => {
    if (!isCut(node)) return
    if (!tip.box) {
      tip.box = el('div', 'tip')
      tip.box.setAttribute('role', 'tooltip')
      document.body.appendChild(tip.box)
    }
    tip.owner = node
    tip.box.hidden = false
    tip.box.textContent = tipText(node)
    const r = node.getBoundingClientRect()
    const w = tip.box.offsetWidth
    const h = tip.box.offsetHeight
    const left = Math.min(Math.max(8, r.left + r.width / 2 - w / 2), window.innerWidth - w - 8)
    const top = r.bottom + 6 + h > window.innerHeight ? Math.max(8, r.top - h - 6) : r.bottom + 6
    tip.box.style.left = Math.round(left) + 'px'
    tip.box.style.top = Math.round(top) + 'px'
  }

  const markClamps = () => {
    document.querySelectorAll('[data-clamp]').forEach((node) => {
      const cut = isCut(node)
      if (cut) node.setAttribute('tabindex', '0')
      else node.removeAttribute('tabindex')
      node.toggleAttribute('data-cut', cut)
    })
  }

  const initTips = () => {
    const target = (e) => (e.target && e.target.closest ? e.target.closest('[data-clamp][data-cut], [data-tip]') : null)
    document.addEventListener('pointerover', (e) => { if (e.pointerType === 'mouse') { const n = target(e); if (n) showTip(n) } })
    document.addEventListener('pointerout', (e) => { if (e.pointerType === 'mouse' && tip.owner && !(e.relatedTarget && tip.owner.contains(e.relatedTarget))) hideTip() })
    document.addEventListener('focusin', (e) => { const n = target(e); if (n) showTip(n); else hideTip() })
    document.addEventListener('focusout', hideTip)
    document.addEventListener('click', (e) => {
      const n = target(e)
      if (n && n !== tip.owner && e.target.closest && !e.target.closest('a, button')) showTip(n)
      else if (!n) hideTip()
    })
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideTip() })
    window.addEventListener('scroll', hideTip, { passive: true })
    window.BOSTip = { mark: markClamps }
  }

  const priceBlock = (plan) => {
    const box = el('div', 'price')
    const lines = []
    if (plan.price_month != null) lines.push([money(plan.price_month), t('per_month')])
    if (plan.price_year != null) lines.push([money(plan.price_year), t('per_year')])
    if (!lines.length) {
      box.appendChild(oneRow(el('p', 'price-ask', t('ask_price'))))
    } else {
      lines.forEach(([amount, per]) => {
        const p = oneRow(el('p', 'price-line'))
        p.appendChild(el('strong', 'price-amount', amount))
        p.appendChild(el('span', 'price-per', ' ' + per))
        box.appendChild(p)
      })
    }
    if (plan.setup_fee != null) box.appendChild(oneRow(el('p', 'price-setup', t('setup_fee') + ': ' + money(plan.setup_fee))))
    return box
  }

  const comingTag = () => el('span', 'tag', t('coming'))

  const limitsList = () => (plansData.limits || [])

  const limitValue = (limit, planKey) => {
    const v = limit.values[planKey]
    if (v == null) return '\u2013'
    return typeof v === 'object' ? pick(v) : String(v)
  }

  const planTile = (plan) => {
    const li = el('li', 'card plan-tile')
    li.appendChild(oneRow(el('h3', 'plan-name', plan.name)))
    li.appendChild(clamped('p', 'plan-sum clamp-3', pick(plan.summary)))
    li.appendChild(priceBlock(plan))
    return li
  }

  const featureRows = (plan) => {
    const own = visibleFeatures().filter((f) => f.from === plan.key)
    return own.filter((f) => f.status !== 'planned').concat(own.filter((f) => f.status === 'planned'))
  }

  const planCard = (plan) => {
    const li = el('li', 'card plan-card')
    li.setAttribute('data-plan', plan.key)
    li.appendChild(oneRow(el('h3', 'plan-name', plan.name)))
    li.appendChild(clamped('p', 'plan-sum clamp-3', pick(plan.summary)))
    li.appendChild(priceBlock(plan))
    const own = featureRows(plan)
    const first = plansData.plans[0].key === plan.key
    const every = first ? plansData.every_plan : []
    const rows = own.slice(0, 4)
    const fill = every.slice(0, 4 - rows.length)
    const list = el('ul', 'plan-rows')
    rows.concat(fill).forEach((f) => {
      const row = el('li', 'plan-row')
      const status = f.status === 'planned' || f.status === 'partly' ? f.status : 'built'
      const mark = el('span', 'plan-mark')
      mark.appendChild(markFor(status))
      mark.setAttribute('role', 'img')
      mark.setAttribute('aria-label', statusWord(status))
      row.appendChild(mark)
      row.appendChild(clamped('span', 'plan-label clamp-2', pick(f.label)))
      if (status !== 'built') row.appendChild(el('span', 'tag', statusWord(status)))
      if (f.note) withNote(row, pick(f.label) + '. ' + pick(f.note))
      list.appendChild(row)
    })
    const left = first ? every.length - fill.length : own.length - 4
    const more = el('li', 'plan-row plan-more-row')
    if (left > 0) {
      const a = el('a', 'btn btn-quiet plan-more', t('more_n', { n: left }))
      a.href = first ? '#every' : '#compare'
      more.appendChild(a)
    }
    list.appendChild(more)
    li.appendChild(list)
    return li
  }

  const renderNames = () => {
    document.querySelectorAll('[data-product-name]').forEach((n) => { n.textContent = plansData.product.name })
    document.querySelectorAll('[data-product-tagline]').forEach((n) => { n.textContent = pick(plansData.product.tagline) })
  }

  const renderPlanRow = () => {
    const host = document.getElementById('plan-row')
    if (!host) return
    host.replaceChildren()
    plansData.plans.forEach((plan) => host.appendChild(planTile(plan)))
  }

  const paintPlanOn = () => {
    document.querySelectorAll('#plan-cards > li').forEach((li) => li.toggleAttribute('data-on', li.getAttribute('data-plan') === planOn))
    document.querySelectorAll('#plan-switch > button').forEach((b) => b.setAttribute('aria-pressed', String(b.getAttribute('data-plan') === planOn)))
  }

  const renderPlanCards = () => {
    const host = document.getElementById('plan-cards')
    if (!host) return
    host.replaceChildren()
    plansData.plans.forEach((plan) => host.appendChild(planCard(plan)))
    const sw = document.getElementById('plan-switch')
    sw.replaceChildren()
    plansData.plans.forEach((plan) => {
      const b = el('button', 'opt', plan.name)
      b.type = 'button'
      b.setAttribute('data-plan', plan.key)
      b.addEventListener('click', () => { planOn = plan.key; paintPlanOn() })
      sw.appendChild(b)
    })
    paintPlanOn()
  }

  const renderEvery = () => {
    const host = document.getElementById('every-list')
    if (!host) return
    host.replaceChildren()
    plansData.every_plan.forEach((item) => {
      const li = el('li', 'card every-tile')
      const box = el('span', 'ico')
      box.appendChild(icon(EVERY_ICON[item.key] || 'check'))
      li.appendChild(box)
      const text = clamped('span', 'tile-text clamp-1', pick(item.label))
      if (item.detail) text.setAttribute('data-tip', pick(item.detail))
      li.appendChild(text)
      host.appendChild(li)
    })
  }

  const tickCell = () => {
    const span = el('span', 'tick')
    span.appendChild(icon('check'))
    return span
  }

  const labelCell = (label, note) => {
    const th = el('th', 'col-feature')
    th.scope = 'row'
    const name = el('span', 'feature-name', label)
    if (note) withNote(name, label + '. ' + note)
    th.appendChild(name)
    return th
  }

  const renderTable = () => {
    const host = document.getElementById('compare-table')
    if (!host) return
    host.replaceChildren()
    host.appendChild(el('caption', 'sr-only', t('p_caption')))
    const head = el('tr')
    const corner = el('th', 'col-feature', t('p_feature'))
    corner.scope = 'col'
    head.appendChild(corner)
    plansData.plans.forEach((plan) => {
      const th = el('th', 'col-plan', plan.name)
      th.scope = 'col'
      head.appendChild(th)
    })
    const thead = el('thead')
    thead.appendChild(head)
    host.appendChild(thead)

    if (limitsList().length) {
      const tbody = el('tbody')
      const label = el('tr', 'group')
      const gh = el('th', null, t('limits_h'))
      gh.scope = 'rowgroup'
      gh.colSpan = plansData.plans.length + 1
      label.appendChild(gh)
      tbody.appendChild(label)
      limitsList().forEach((limit) => {
        const row = el('tr')
        row.appendChild(labelCell(pick(limit.label), null))
        plansData.plans.forEach((p) => row.appendChild(el('td', 'cell cell-limit', limitValue(limit, p.key))))
        tbody.appendChild(row)
      })
      host.appendChild(tbody)
    }

    const features = visibleFeatures()
    plansData.plans.forEach((plan, start) => {
      const group = features.filter((f) => f.from === plan.key)
      if (!group.length) return
      const tbody = el('tbody')
      const label = el('tr', 'group')
      const gh = el('th', null, t('group_from', { plan: plan.name }))
      gh.scope = 'rowgroup'
      gh.colSpan = plansData.plans.length + 1
      label.appendChild(gh)
      tbody.appendChild(label)
      group.forEach((feature) => {
        const row = el('tr')
        row.appendChild(labelCell(pick(feature.label), feature.note ? pick(feature.note) : null))
        plansData.plans.forEach((p, i) => {
          const td = el('td', 'cell')
          if (i < start) {
            td.textContent = '\u2013'
            td.setAttribute('aria-label', t('not_included'))
            td.classList.add('no')
          } else if (feature.status === 'planned' || feature.status === 'partly') {
            td.setAttribute('aria-label', statusWord(feature.status) + (feature.note ? '. ' + pick(feature.note) : ''))
            const wrap = el('span', 'cell-wrap')
            const mark = el('span', 'cell-mark')
            mark.appendChild(markFor(feature.status))
            wrap.appendChild(mark)
            wrap.appendChild(el('span', 'cell-tag', statusWord(feature.status)))
            td.appendChild(wrap)
            if (feature.note) td.setAttribute('data-tip', pick(feature.label) + '. ' + pick(feature.note))
          } else {
            td.setAttribute('aria-label', t('included'))
            td.classList.add('yes')
            td.appendChild(tickCell())
          }
          row.appendChild(td)
        })
        tbody.appendChild(row)
      })
      host.appendChild(tbody)
    })
  }

  const renderPlannedNote = () => {
    const note = document.getElementById('planned-note')
    if (!note) return
    note.replaceChildren()
    ;[['built', t('leg_included')], ['partly', t('leg_partly')], ['planned', t('leg_coming')]].forEach(([status, word]) => {
      if (status !== 'built' && !plansData.features.some((f) => f.status === status && (status !== 'planned' || plansData.show_planned))) return
      const item = el('li', 'legend-item')
      const mark = el('span', 'legend-mark')
      mark.appendChild(markFor(status))
      item.appendChild(mark)
      item.appendChild(document.createTextNode(word))
      note.appendChild(item)
    })
    note.hidden = note.children.length < 2
  }

  const renderContact = () => {
    const c = plansData.contact
    const links = []
    if (c.telegram) links.push([c.telegram, t('contact_telegram')])
    if (c.phone) links.push(['tel:' + c.phone, t('contact_phone')])
    if (c.email) links.push(['mailto:' + c.email, t('contact_email')])
    document.querySelectorAll('[data-contact]').forEach((box) => {
      const list = box.querySelector('ul')
      list.replaceChildren()
      links.forEach(([href, label]) => {
        const a = el('a', box.getAttribute('data-contact') === 'footer' ? 'foot-link' : 'btn btn-sec', label)
        a.href = href
        const li = el('li')
        li.appendChild(a)
        list.appendChild(li)
      })
      box.hidden = links.length === 0
    })
  }

  let securityData = null
  let securityFailed = false

  const SAFE_PICK = [
    'Passwords are never stored as readable text',
    'Sign-in requests sent from other websites are refused',
    'When an administrator rejects or removes a device',
    'Each shop is set up as its own copy',
    'An administrator can take a backup by hand at any time',
    'Repeated wrong passwords make sign-in wait'
  ]
  const SAFE_ICONS = ['key', 'globe', 'check', 'backup', 'install', 'shield']

  const renderSafety = () => {
    const list = document.getElementById('safety-list')
    if (!list) return
    list.replaceChildren()
    if (!securityData) return
    const claims = securityData.groups.reduce((all, g) => all.concat(g.claims), [])
    SAFE_PICK.forEach((start, i) => {
      const claim = claims.find((c) => c.claim.en.indexOf(start) === 0)
      if (!claim) return
      const li = el('li', 'card safety-tile')
      const ico = el('span', 'ico')
      ico.setAttribute('data-icon', SAFE_ICONS[i])
      li.appendChild(ico)
      li.appendChild(clamped('span', 'tile-text clamp-4', pick(claim.claim)))
      list.appendChild(li)
    })
    injectIcons()
  }

  const groupOpen = [true]
  const narrowQuery = window.matchMedia('(max-width: 699px)')

  const paintGroups = () => {
    const narrow = narrowQuery.matches
    document.querySelectorAll('.group-btn').forEach((b) => {
      const gi = Number(b.getAttribute('data-group'))
      const open = !!groupOpen[gi]
      const card = document.getElementById('group-card-' + gi)
      if (narrow) {
        b.removeAttribute('role')
        b.removeAttribute('tabindex')
        b.setAttribute('aria-expanded', String(open))
        b.setAttribute('aria-controls', 'group-card-' + gi)
      } else {
        b.setAttribute('role', 'presentation')
        b.setAttribute('tabindex', '-1')
        b.removeAttribute('aria-expanded')
        b.removeAttribute('aria-controls')
      }
      if (card) card.hidden = narrow && !open
    })
  }
  if (narrowQuery.addEventListener) narrowQuery.addEventListener('change', paintGroups)

  const renderSecurityPage = () => {
    const root = document.getElementById('sec-root')
    if (!root) return
    const intro = document.getElementById('sec-intro')
    const groups = document.getElementById('sec-groups')
    const notList = document.getElementById('sec-not-list')
    const strip = document.getElementById('sec-facts')
    if (!securityData) {
      if (securityFailed && groups) groups.textContent = t('sec_unavailable')
      return
    }
    intro.textContent = pick(securityData.intro)
    groups.replaceChildren()
    securityData.groups.forEach((g, gi) => {
      const block = el('section', 'sec-group')
      block.id = 'group-' + gi
      const heading = el('h3')
      const toggle = el('button', 'group-btn')
      toggle.type = 'button'
      toggle.setAttribute('data-group', String(gi))
      toggle.appendChild(oneRow(el('span', 'group-name', pick(g.title))))
      toggle.appendChild(el('span', 'group-count', t('s_items', { n: g.claims.length })))
      const chev = el('span', 'group-chev')
      chev.appendChild(icon('chevD'))
      toggle.appendChild(chev)
      heading.appendChild(toggle)
      block.appendChild(heading)
      const card = el('div', 'claim-card')
      card.id = 'group-card-' + gi
      toggle.setAttribute('aria-controls', card.id)
      toggle.addEventListener('click', () => { if (!narrowQuery.matches) return; groupOpen[gi] = !groupOpen[gi]; paintGroups() })
      const head = el('div', 'claim-head')
      head.setAttribute('aria-hidden', 'true')
      head.appendChild(el('span', null, t('s_do')))
      head.appendChild(el('span', null, t('s_based')))
      card.appendChild(head)
      g.claims.forEach((c) => {
        const row = el('div', 'claim')
        const left = el('div', 'claim-do')
        left.appendChild(el('span', 'claim-label', t('s_do')))
        left.appendChild(document.createTextNode(pick(c.claim)))
        const right = el('div', 'claim-based')
        right.appendChild(el('span', 'claim-label', t('s_based')))
        right.appendChild(document.createTextNode(pick(c.based_on)))
        row.appendChild(left)
        row.appendChild(right)
        card.appendChild(row)
      })
      block.appendChild(card)
      groups.appendChild(block)
    })
    paintGroups()
    notList.replaceChildren()
    securityData.not_claimed.forEach((n) => notList.appendChild(el('li', null, pick(n))))
    strip.replaceChildren()
    strip.setAttribute('data-count', String(securityData.facts.length))
    securityData.facts.forEach((f) => {
      const li = el('li', 'card fact-tile')
      li.appendChild(oneRow(el('span', 'num', f.value)))
      li.appendChild(clamped('span', 'num-text clamp-4', pick(f)))
      strip.appendChild(li)
    })
  }

  const initials = (name) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w.charAt(0).toUpperCase()).join('')

  const renderAbout = () => {
    const section = document.getElementById('about')
    const card = document.getElementById('about-card')
    if (!section || !card) return
    const about = plansData && plansData.about
    section.hidden = !about
    card.replaceChildren()
    const title = document.getElementById('h-about')
    if (!about) { if (title) title.textContent = ''; return }
    title.textContent = t('h_about', { name: plansData.product.name })
    const left = el('div')
    const id = el('div', 'about-id')
    if (about.photo) {
      const img = document.createElement('img')
      img.className = 'about-photo'
      img.src = 'img/' + about.photo
      img.width = 64
      img.height = 64
      img.alt = about.name
      img.loading = 'lazy'
      id.appendChild(img)
    } else {
      const init = el('span', 'about-initials', initials(about.name))
      init.setAttribute('aria-hidden', 'true')
      id.appendChild(init)
    }
    const who = el('div')
    who.appendChild(el('h3', 'about-name', about.name))
    who.appendChild(el('p', 'about-role', pick(about.role)))
    id.appendChild(who)
    left.appendChild(id)
    const right = el('div')
    right.appendChild(el('p', null, pick(about.bio)))
    if (about.projects && about.projects.length) {
      right.appendChild(el('h3', 'about-sub', t('about_projects')))
      const list = el('ul', 'about-list')
      about.projects.forEach((p) => {
        const li = el('li')
        const head = p.link ? el('a', null, p.name) : el('strong', null, p.name)
        if (p.link) head.href = p.link
        li.appendChild(head)
        li.appendChild(el('span', null, pick(p.what) + (p.year ? ' (' + p.year + ')' : '')))
        list.appendChild(li)
      })
      right.appendChild(list)
    }
    if (about.first_client) {
      const fc = about.first_client
      const box = el('p', 'about-first')
      box.appendChild(el('strong', null, t('about_first') + ': '))
      box.appendChild(document.createTextNode(fc.name + (fc.since ? ', ' + t('about_since', { year: fc.since }) : '') + (fc.note ? '. ' + pick(fc.note) : '')))
      right.appendChild(box)
    }
    card.appendChild(left)
    card.appendChild(right)
  }

  const safeUrl = (value) => {
    try { return new URL(String(value)).protocol === 'https:' ? String(value) : null } catch (e) { return null }
  }

  const renderShops = () => {
    const section = document.getElementById('shops')
    const host = document.getElementById('shops-list')
    if (!section || !host) return
    const shops = ((plansData && plansData.shops) || []).filter((s) => safeUrl(s.url))
    section.hidden = shops.length === 0
    host.replaceChildren()
    shops.forEach((shop) => {
      const li = el('li', 'card shop-card')
      const id = el('div', 'shop-id')
      if (shop.picture) {
        const img = document.createElement('img')
        img.className = 'shop-pic'
        img.src = 'img/' + shop.picture
        img.width = 48
        img.height = 48
        img.alt = ''
        img.loading = 'lazy'
        id.appendChild(img)
      } else {
        const init = el('span', 'shop-initials', initials(shop.name.en))
        init.setAttribute('aria-hidden', 'true')
        id.appendChild(init)
      }
      const who = el('div')
      who.appendChild(oneRow(el('h3', null, pick(shop.name))))
      who.appendChild(clamped('p', 'shop-what clamp-2', pick(shop.what)))
      id.appendChild(who)
      li.appendChild(id)
      const a = el('a', 'btn btn-sec')
      a.href = safeUrl(shop.url)
      a.target = '_blank'
      a.rel = 'noopener'
      a.appendChild(document.createTextNode(t('shops_visit')))
      a.appendChild(el('span', 'sr-only', ' (' + t('shops_tab') + ')'))
      li.appendChild(a)
      host.appendChild(li)
    })
  }

  let railParts = []
  let currentId = null
  let areaId = null
  let ticking = false

  const here = () => document.getElementById('here')
  const closePill = () => {
    const box = here()
    const pill = document.getElementById('here-pill')
    if (!box || !pill) return
    box.classList.remove('open')
    pill.setAttribute('aria-expanded', 'false')
  }

  const rd = () => {
    const d = el('span', 'rd')
    d.setAttribute('aria-hidden', 'true')
    d.appendChild(document.createElement('i'))
    return d
  }

  const demoLabel = () => {
    if (currentId !== 'try' || !window.BOSDemo || !areaId) return ''
    const found = window.BOSDemo.areas.find((a) => a.id === areaId)
    return found ? found.label() : ''
  }

  const paintRail = () => {
    const host = document.getElementById('rail')
    if (!host) return
    const inStage = currentId === 'try' && !!host.querySelector('.rail-sub button[data-area="' + areaId + '"]')
    host.querySelectorAll('a[data-id]').forEach((a) => {
      const on = a.getAttribute('data-id') === currentId
      if (on && !inStage) a.setAttribute('aria-current', 'location')
      else a.removeAttribute('aria-current')
      const li = a.parentNode
      li.classList.toggle('open', on && !!li.querySelector('.rail-sub'))
    })
    host.querySelectorAll('.rail-sub button').forEach((b) => {
      if (inStage && b.getAttribute('data-area') === areaId) b.setAttribute('aria-current', 'true')
      else b.removeAttribute('aria-current')
    })
    const text = document.querySelector('#here-pill .here-text')
    const part = railParts.find((s) => s.id === currentId)
    if (text && part) {
      text.replaceChildren(document.createTextNode(t(part.getAttribute('data-guide'))))
      const sub = demoLabel()
      if (sub) text.appendChild(el('span', 'here-area', ' \u00B7 ' + sub))
    }
  }

  const placeRail = () => {
    const root = document.documentElement
    const pad = document.querySelector('main .rail-pad')
    const topBar = document.querySelector('header.top')
    const track = document.querySelector('.try-track')
    if (pad) root.style.setProperty('--rail-left', Math.round(pad.getBoundingClientRect().left + (parseFloat(getComputedStyle(root).getPropertyValue('--gutter')) || 16)) + 'px')
    if (topBar) {
      const floor = topBar.offsetHeight + 8
      root.style.setProperty('--rail-top', (track ? Math.max(floor, Math.round(track.getBoundingClientRect().top)) : floor) + 'px')
    }
  }

  const onScroll = () => {
    ticking = false
    const doc = document.documentElement
    const room = doc.scrollHeight - window.innerHeight
    placeRail()
    const bar = document.getElementById('progress-bar')
    if (bar) bar.style.transform = 'scaleX(' + (room > 0 ? Math.min(1, Math.max(0, window.scrollY / room)) : 0) + ')'
    if (!railParts.length) return
    const line = window.innerHeight * 0.4
    let index = 0
    railParts.forEach((s, i) => { if (s.getBoundingClientRect().top <= line) index = i })
    if (room > 0 && window.scrollY >= room - 2) index = railParts.length - 1
    const id = railParts[index].id
    if (id !== currentId) { currentId = id; paintRail() }
    const list = document.querySelector('#rail .rail-list')
    if (!list || !list.offsetHeight) return
    const base = list.getBoundingClientRect().top
    const centre = (node) => { const r = node.getBoundingClientRect(); return r.top + r.height / 2 - base }
    const anchors = Array.from(list.querySelectorAll('a[data-id]'))
    let y = centre(anchors[index])
    const nested = list.querySelector('.rail-sub button[aria-current]')
    if (id === 'try' && nested && nested.offsetHeight) y = centre(nested)
    else if (index < railParts.length - 1) {
      const top = railParts[index].getBoundingClientRect().top
      const next = railParts[index + 1].getBoundingClientRect().top
      const p = Math.min(1, Math.max(0, (line - top) / Math.max(1, next - top)))
      y += p * (centre(anchors[index + 1]) - y)
    }
    list.style.setProperty('--fill', Math.max(0, y - 18) + 'px')
  }

  const queueScroll = () => {
    if (ticking) return
    ticking = true
    window.requestAnimationFrame(onScroll)
  }

  const buildRail = () => {
    const host = document.getElementById('rail')
    if (!host) return
    const list = host.querySelector('ul')
    railParts = Array.from(document.querySelectorAll('main section[data-guide]')).filter((s) => !s.hidden)
    host.setAttribute('aria-label', t('guide_label'))
    list.replaceChildren()
    railParts.forEach((section) => {
      const li = el('li')
      const a = el('a')
      a.href = '#' + section.id
      a.setAttribute('data-id', section.id)
      a.appendChild(rd())
      a.appendChild(el('span', 'clamp-1', t(section.getAttribute('data-guide'))))
      a.addEventListener('click', closePill)
      li.appendChild(a)
      if (section.id === 'try' && window.BOSDemo) {
        const sub = el('ul', 'rail-sub')
        window.BOSDemo.areas.forEach((area) => {
          const b = el('button')
          b.type = 'button'
          b.setAttribute('data-area', area.id)
          b.appendChild(rd())
          b.appendChild(el('span', 'clamp-1', area.label()))
          b.addEventListener('click', () => { window.BOSDemo.select(area.id); closePill() })
          const item = el('li')
          item.appendChild(b)
          sub.appendChild(item)
        })
        li.appendChild(sub)
      }
      list.appendChild(li)
    })
    currentId = null
    areaId = window.BOSDemo ? window.BOSDemo.current() : null
    onScroll()
    paintRail()
    onScroll()
  }

  const syncHead = () => {
    const bar = document.querySelector('header.top')
    if (bar && bar.offsetHeight) document.documentElement.style.setProperty('--head-h', bar.offsetHeight + 'px')
  }

  const initPill = () => {
    const pill = document.getElementById('here-pill')
    const box = here()
    if (!pill || !box) return
    pill.addEventListener('click', () => {
      const open = !box.classList.contains('open')
      box.classList.toggle('open', open)
      pill.setAttribute('aria-expanded', String(open))
    })
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && box.classList.contains('open')) { closePill(); pill.focus() } })
    document.addEventListener('pointerdown', (e) => { if (box.classList.contains('open') && !box.contains(e.target)) closePill() })
  }

  const initReveal = () => {
    const items = document.querySelectorAll('.reveal')
    const calm = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (calm || !('IntersectionObserver' in window)) { items.forEach((n) => n.classList.add('in')); return }
    const io = new IntersectionObserver((entries) => {
      entries.forEach((e) => { if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target) } })
    }, { rootMargin: '0px 0px -6% 0px' })
    items.forEach((n) => io.observe(n))
    revealVisible()
  }

  const revealVisible = () => {
    document.querySelectorAll('.reveal:not(.in)').forEach((n) => {
      if (n.getBoundingClientRect().top < window.innerHeight) n.classList.add('in', 'now')
    })
  }

  const initThemePicker = () => {
    const root = document.documentElement
    if (!root.hasAttribute('data-theme-picker')) return
    const box = el('div', 'theme-picker')
    box.appendChild(el('span', null, 'Theme:'))
    const seg = el('div', 'seg')
    seg.setAttribute('role', 'group')
    seg.setAttribute('aria-label', 'Theme')
    const paint = () => seg.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b.getAttribute('data-theme-pick') === (root.getAttribute('data-theme') || 'ink'))))
    THEMES.forEach((name, i) => {
      const b = el('button', 'opt', String(i + 1))
      b.type = 'button'
      b.setAttribute('data-theme-pick', name)
      b.setAttribute('aria-label', 'Theme ' + (i + 1))
      b.addEventListener('click', () => {
        root.setAttribute('data-theme', name)
        try { window.sessionStorage.setItem(THEME_KEY, name) } catch (e) { /* storage blocked: the choice lasts for this page */ }
        paint()
      })
      seg.appendChild(b)
    })
    box.appendChild(seg)
    document.body.appendChild(box)
    paint()
  }

  const renderPlans = () => {
    if (!plansData) return
    renderNames()
    renderPlanRow()
    renderPlanCards()
    renderEvery()
    renderTable()
    renderPlannedNote()
    renderContact()
    renderSafety()
    renderSecurityPage()
    renderAbout()
    renderShops()
    buildRail()
    markClamps()
    revealVisible()
  }

  const applyText = () => {
    document.documentElement.lang = lang
    document.querySelectorAll('[data-i18n]').forEach((n) => {
      const plan = n.getAttribute('data-plan')
      n.textContent = t(n.getAttribute('data-i18n'), plan ? { plan } : null)
    })
    document.querySelectorAll('[data-i18n-aria]').forEach((n) => { n.setAttribute('aria-label', t(n.getAttribute('data-i18n-aria'))) })
    document.querySelectorAll('[data-lang]').forEach((b) => { b.setAttribute('aria-pressed', String(b.getAttribute('data-lang') === lang)) })
    const title = document.querySelector('title[data-i18n]')
    if (title) document.title = t(title.getAttribute('data-i18n'))
    if (plansFailed) document.querySelectorAll('[data-plans-error]').forEach((n) => { n.textContent = t('plans_unavailable') })
  }

  const setLang = (next) => {
    lang = next
    try { localStorage.setItem(STORE_KEY, next) } catch (e) { /* storage blocked: keep the choice for this page only */ }
    applyText()
    renderPlans()
    buildRail()
    window.dispatchEvent(new CustomEvent('bos-lang'))
    paintRail()
    markClamps()
  }

  const asset = (name) => (document.documentElement.hasAttribute('data-root') ? '/' : '') + name

  const start = () => {
    lang = detectLang()
    injectIcons()
    document.querySelectorAll('[data-lang]').forEach((b) => {
      b.addEventListener('click', () => setLang(b.getAttribute('data-lang')))
    })
    applyText()
    initPill()
    initReveal()
    initTips()
    initThemePicker()
    buildRail()
    window.addEventListener('bos-ready', () => { buildRail(); markClamps() })
    window.addEventListener('bos-area', (e) => { areaId = e.detail.id; paintRail(); queueScroll() })
    window.addEventListener('scroll', queueScroll, { passive: true })
    window.addEventListener('resize', () => { syncHead(); queueScroll(); markClamps() })
    syncHead()
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { syncHead(); queueScroll(); markClamps() })
    fetch(asset('plans.json'))
      .then((r) => { if (!r.ok) throw new Error('plans'); return r.json() })
      .then((data) => { plansData = data; applyText(); renderPlans() })
      .catch(() => { plansFailed = true; applyText() })
    if (document.getElementById('safety-list') || document.getElementById('sec-root')) {
      fetch(asset('security.json'))
        .then((r) => { if (!r.ok) throw new Error('security'); return r.json() })
        .then((data) => { securityData = data; renderSafety(); renderSecurityPage(); applyText(); buildRail(); markClamps(); revealVisible() })
        .catch(() => { securityFailed = true; renderSecurityPage() })
    }
  }

  start()
}
