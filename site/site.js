'use strict'

const STRINGS = {
  en: {
    skip: 'Skip to content',
    skip_demo: 'Skip to the demo',
    nav_label: 'Main menu',
    nav_intro: 'Introduction',
    nav_plans: 'Plans and prices',
    nav_security: 'Security',
    lang_label: 'Language',
    title_index: '{name}: Introduction',
    title_pricing: '{name}: Plans and prices',
    title_security: '{name}: Security',
    title_404: '{name}: Page not found',
    nf_h: 'Page not found',
    nf_text: 'The address may be wrong, or the page has moved.',
    nf_back: 'Back to the introduction',

    hero_cta: 'See plans and prices',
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
    closing_h: 'See which plan fits your shop.',

    about_since: 'since {year}',
    about_first: 'First client',
    about_projects: 'Past work',
    h_about: 'Who builds {name}',

    sec_unavailable: 'The security details could not be shown. Please try again.',
    s_facts_h: 'In numbers',
    s_not_lead: 'These are limits and open points. We list them so you can judge for yourself.',
    s_not_h: 'What we do not claim',
    s_based: 'Based on',
    s_do: 'What the system does',
    s_h1: 'Security: what we do, and what it rests on',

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
    p_planned_note: 'Features marked Coming are not available yet.',
    adds_prev: 'Everything in {plan}, plus:',
    every_line: 'and everything in every plan',
    group_from: 'From {plan}',

    ask_price: 'Ask for price',
    per_month: 'per month',
    per_year: 'per year',
    setup_fee: 'Set-up fee',
    coming: 'Coming',
    included: 'Included',
    not_included: 'Not included',
    plans_unavailable: 'The plans could not be shown. Please try again.',
    footer_note: 'English and Khmer. Works on phone, tablet and computer.'
  },
  km: {
    skip: 'រំលងទៅមាតិកា',
    skip_demo: 'រំលងទៅការសាកល្បង',
    nav_label: 'ម៉ឺនុយមេ',
    nav_intro: 'ការណែនាំ',
    nav_plans: 'កញ្ចប់ និងតម្លៃ',
    nav_security: 'សុវត្ថិភាព',
    lang_label: 'ភាសា',
    title_index: '{name}៖ ការណែនាំ',
    title_pricing: '{name}៖ កញ្ចប់ និងតម្លៃ',
    title_security: '{name}៖ សុវត្ថិភាព',
    title_404: '{name}៖ រកមិនឃើញទំព័រ',
    nf_h: 'រកមិនឃើញទំព័រ',
    nf_text: 'អាសយដ្ឋានអាចខុស ឬទំព័រនេះត្រូវបានផ្លាស់ទី។',
    nf_back: 'ត្រឡប់ទៅការណែនាំវិញ',

    hero_cta: 'មើលកញ្ចប់ និងតម្លៃ',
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
    closing_h: 'មើលកញ្ចប់ណាដែលសមនឹងហាងរបស់អ្នក។',

    about_since: 'ចាប់តាំងពី {year}',
    about_first: 'អតិថិជនដំបូង',
    about_projects: 'ការងារពីមុន',
    h_about: 'អ្នកបង្កើត {name}',

    sec_unavailable: 'មិនអាចបង្ហាញព័ត៌មានសុវត្ថិភាពបានទេ។ សូមសាកម្តងទៀត។',
    s_facts_h: 'ជាតួលេខ',
    s_not_lead: 'ទាំងនេះជាដែនកំណត់ និងចំណុចដែលនៅបើក។ យើងរាយបញ្ជីទុកឱ្យអ្នកវិនិច្ឆ័យដោយខ្លួនឯង។',
    s_not_h: 'អ្វីដែលយើងមិនអះអាង',
    s_based: 'ផ្អែកលើ',
    s_do: 'អ្វីដែលប្រព័ន្ធធ្វើ',
    s_h1: 'សុវត្ថិភាព៖ អ្វីដែលយើងធ្វើ និងអ្វីដែលវាពឹងផ្អែកលើ',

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
    p_planned_note: 'មុខងារដែលមានស្លាក «នឹងមកដល់» មិនទាន់អាចប្រើបានទេ។',
    adds_prev: 'ទាំងអស់ក្នុងកញ្ចប់ {plan} និងបន្ថែម៖',
    every_line: 'និងអ្វីៗទាំងអស់ដែលមានក្នុងគ្រប់កញ្ចប់',
    group_from: 'ចាប់ពីកញ្ចប់ {plan}',

    ask_price: 'សូមសួរតម្លៃ',
    per_month: 'ក្នុងមួយខែ',
    per_year: 'ក្នុងមួយឆ្នាំ',
    setup_fee: 'ថ្លៃដំឡើង',
    coming: 'នឹងមកដល់',
    included: 'មាន',
    not_included: 'មិនមាន',
    plans_unavailable: 'មិនអាចបង្ហាញកញ្ចប់បានទេ។ សូមសាកម្តងទៀត។',
    footer_note: 'ភាសាអង់គ្លេស និងខ្មែរ។ ប្រើបានលើទូរស័ព្ទ ថេប្លេត និងកុំព្យូទ័រ។'
  }
}

if (typeof module !== 'undefined' && module.exports) module.exports = { STRINGS }

if (typeof document !== 'undefined') {
  const STORE_KEY = 'bos-site-lang'
  const ICONS = {
    receipt: 'M6 3h12v18l-3-2-3 2-3-2-3 2z M9 8h6 M9 12h6',
    sales: 'M4 20V4 M4 20h16 M8 16v-4 M12 16V8 M16 16v-6',
    returns: 'M3 12a9 9 0 109-9 9.75 9.75 0 00-6.74 2.74L3 8 M3 3v5h5',
    shifts: 'M12 3a9 9 0 100 18 9 9 0 000-18z M12 7v5l3 2',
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

  let lang = 'en'
  let plansData = null
  let plansFailed = false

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

  const parseSvg = (markup) => {
    const holder = document.createElement('span')
    holder.innerHTML = markup
    return holder.firstChild
  }

  const icon = (name, cls) => parseSvg('<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" focusable="false" class="svg ' + (cls || '') + '"><path d="' + ICONS[name] + '"/></svg>')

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

  const planIndex = (key) => plansData.plans.findIndex((p) => p.key === key)

  const detectLang = () => {
    let saved = null
    try { saved = localStorage.getItem(STORE_KEY) } catch (e) { saved = null }
    if (saved === 'en' || saved === 'km') return saved
    const nav = String(navigator.language || '').toLowerCase()
    return nav.startsWith('km') ? 'km' : 'en'
  }

  const priceBlock = (plan) => {
    const box = el('div', 'price')
    const lines = []
    if (plan.price_month != null) lines.push([money(plan.price_month), t('per_month')])
    if (plan.price_year != null) lines.push([money(plan.price_year), t('per_year')])
    if (!lines.length) {
      box.appendChild(el('p', 'price-ask', t('ask_price')))
    } else {
      lines.forEach(([amount, per]) => {
        const p = el('p', 'price-line')
        p.appendChild(el('strong', 'price-amount', amount))
        p.appendChild(el('span', 'price-per', ' ' + per))
        box.appendChild(p)
      })
    }
    if (plan.setup_fee != null) box.appendChild(el('p', 'price-setup', t('setup_fee') + ': ' + money(plan.setup_fee)))
    return box
  }

  const comingTag = () => el('span', 'tag', t('coming'))

  const limitsList = () => (plansData.limits || [])

  const limitValue = (limit, planKey) => {
    const v = limit.values[planKey]
    if (v == null) return '\u2013'
    return typeof v === 'object' ? pick(v) : String(v)
  }

  const receipt = (plan, withList) => {
    const wrap = el('li', 'receipt')
    const paper = el('div', 'receipt-paper')
    paper.appendChild(el('h3', 'receipt-name', plan.name))
    paper.appendChild(el('p', 'receipt-summary', pick(plan.summary)))
    if (withList) {
      const index = planIndex(plan.key)
      const own = visibleFeatures().filter((f) => f.from === plan.key)
      const built = own.filter((f) => f.status !== 'planned')
      const planned = own.filter((f) => f.status === 'planned')
      const list = el('ul', 'receipt-lines')
      if (index > 0) list.appendChild(el('li', 'receipt-lead', t('adds_prev', { plan: plansData.plans[index - 1].name })))
      built.forEach((f) => {
        const li = el('li', 'receipt-line')
        const text = el('span', 'receipt-text')
        text.appendChild(el('span', 'receipt-label', pick(f.label)))
        if (f.note) text.appendChild(el('span', 'receipt-note', pick(f.note)))
        li.appendChild(text)
        const tick = el('span', 'receipt-tick')
        tick.setAttribute('role', 'img')
        tick.setAttribute('aria-label', t('included'))
        tick.appendChild(icon('check'))
        li.appendChild(tick)
        list.appendChild(li)
      })
      if (index === 0) list.appendChild(el('li', 'receipt-lead', t('every_line')))
      paper.appendChild(list)
      if (planned.length) {
        const soon = el('ul', 'receipt-lines receipt-soon')
        planned.forEach((f) => {
          const li = el('li', 'receipt-line')
          const text = el('span', 'receipt-text')
          text.appendChild(el('span', 'receipt-label', pick(f.label)))
          li.appendChild(text)
          li.appendChild(comingTag())
          soon.appendChild(li)
        })
        paper.appendChild(soon)
      }
    }
    if (withList && limitsList().length) {
      const sizes = el('ul', 'receipt-lines receipt-limits')
      sizes.appendChild(el('li', 'receipt-lead', t('limits_h')))
      limitsList().forEach((limit) => {
        const li = el('li', 'receipt-line')
        li.appendChild(el('span', 'receipt-label', pick(limit.label)))
        li.appendChild(el('strong', 'receipt-value', limitValue(limit, plan.key)))
        sizes.appendChild(li)
      })
      paper.appendChild(sizes)
    }
    paper.appendChild(priceBlock(plan))
    wrap.appendChild(paper)
    return wrap
  }

  const renderNames = () => {
    document.querySelectorAll('[data-product-name]').forEach((n) => { n.textContent = plansData.product.name })
    document.querySelectorAll('[data-product-tagline]').forEach((n) => { n.textContent = pick(plansData.product.tagline) })
  }

  const renderPlanRow = () => {
    const host = document.getElementById('plan-row')
    if (!host) return
    host.replaceChildren()
    plansData.plans.forEach((plan) => host.appendChild(receipt(plan, false)))
  }

  const renderPlanCards = () => {
    const host = document.getElementById('plan-cards')
    if (!host) return
    host.replaceChildren()
    plansData.plans.forEach((plan) => host.appendChild(receipt(plan, true)))
  }

  const renderEvery = () => {
    const host = document.getElementById('every-list')
    if (!host) return
    host.replaceChildren()
    plansData.every_plan.forEach((item) => {
      const li = el('li', 'every-item')
      const box = el('span', 'ico')
      box.appendChild(icon(EVERY_ICON[item.key] || 'check'))
      li.appendChild(box)
      li.appendChild(el('span', null, pick(item.label)))
      host.appendChild(li)
    })
  }

  const tickCell = () => {
    const span = el('span', 'tick')
    span.appendChild(icon('check'))
    return span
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
        const th = el('th', 'col-feature')
        th.scope = 'row'
        th.appendChild(el('span', 'feature-name', pick(limit.label)))
        row.appendChild(th)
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
        const th = el('th', 'col-feature')
        th.scope = 'row'
        th.appendChild(el('span', 'feature-name', pick(feature.label)))
        if (feature.status === 'planned') th.appendChild(comingTag())
        if (feature.note) th.appendChild(el('span', 'feature-note', pick(feature.note)))
        row.appendChild(th)
        plansData.plans.forEach((p, i) => {
          const td = el('td', 'cell')
          if (i < start) {
            td.textContent = '\u2013'
            td.setAttribute('aria-label', t('not_included'))
            td.classList.add('no')
          } else if (feature.status === 'planned') {
            td.setAttribute('aria-label', t('coming'))
            td.appendChild(el('span', 'cell-tag', t('coming')))
            const mark = el('span', 'cell-mark', '\u25CB')
            mark.setAttribute('aria-hidden', 'true')
            td.appendChild(mark)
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
    if (note) note.hidden = !(plansData.show_planned && plansData.features.some((f) => f.status === 'planned'))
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
        const a = el('a', box.getAttribute('data-contact') === 'footer' ? 'foot-link' : 'btn btn-ghost', label)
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
    'Repeated wrong passwords make sign-in wait',
    'When an administrator rejects or removes a device',
    'Risky actions such as restoring a backup',
    'An administrator can take a backup by hand at any time'
  ]
  const SAFE_ICONS = ['key', 'shield', 'shield', 'log', 'backup']

  const renderSafety = () => {
    const list = document.getElementById('safety-list')
    if (!list) return
    list.replaceChildren()
    if (!securityData) return
    const claims = securityData.groups.reduce((all, g) => all.concat(g.claims), [])
    SAFE_PICK.forEach((start, i) => {
      const claim = claims.find((c) => c.claim.en.indexOf(start) === 0)
      if (!claim) return
      const li = el('li')
      const ico = el('span', 'ico')
      ico.setAttribute('data-icon', SAFE_ICONS[i])
      li.appendChild(ico)
      li.appendChild(el('span', null, pick(claim.claim)))
      list.appendChild(li)
    })
    injectIcons()
  }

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
      block.appendChild(el('h3', null, pick(g.title)))
      const head = el('div', 'claim-head')
      head.setAttribute('aria-hidden', 'true')
      head.appendChild(el('span', null, t('s_do')))
      head.appendChild(el('span', null, t('s_based')))
      block.appendChild(head)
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
        block.appendChild(row)
      })
      groups.appendChild(block)
    })
    notList.replaceChildren()
    securityData.not_claimed.forEach((n) => notList.appendChild(el('li', null, pick(n))))
    strip.replaceChildren()
    securityData.facts.forEach((f) => {
      const li = el('li')
      li.appendChild(el('span', 'num', f.value))
      li.appendChild(el('span', 'num-text', pick(f)))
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
      img.width = 88
      img.height = 88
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
      const li = el('li', 'shop-card')
      const id = el('div', 'shop-id')
      if (shop.picture) {
        const img = document.createElement('img')
        img.className = 'shop-pic'
        img.src = 'img/' + shop.picture
        img.width = 56
        img.height = 56
        img.alt = ''
        img.loading = 'lazy'
        id.appendChild(img)
      } else {
        const init = el('span', 'shop-initials', initials(shop.name.en))
        init.setAttribute('aria-hidden', 'true')
        id.appendChild(init)
      }
      const who = el('div')
      who.appendChild(el('h3', null, pick(shop.name)))
      who.appendChild(el('p', 'shop-what', pick(shop.what)))
      id.appendChild(who)
      li.appendChild(id)
      const a = el('a', 'btn')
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
    host.querySelectorAll('a[data-id]').forEach((a) => {
      const on = a.getAttribute('data-id') === currentId
      if (on) a.setAttribute('aria-current', 'location')
      else a.removeAttribute('aria-current')
      const li = a.parentNode
      li.classList.toggle('open', on && !!li.querySelector('.rail-sub'))
    })
    host.querySelectorAll('.rail-sub button').forEach((b) => {
      if (b.getAttribute('data-area') === areaId) b.setAttribute('aria-current', 'true')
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

  const onScroll = () => {
    ticking = false
    const doc = document.documentElement
    const room = doc.scrollHeight - window.innerHeight
    const track = document.querySelector('.try-track')
    const topBar = document.querySelector('header.top')
    if (track && topBar) document.documentElement.style.setProperty('--rail-top', Math.max(topBar.offsetHeight + 12, Math.round(track.getBoundingClientRect().top)) + 'px')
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
    list.style.setProperty('--fill', Math.max(0, y - 17) + 'px')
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
      a.appendChild(el('span', null, t(section.getAttribute('data-guide'))))
      a.addEventListener('click', closePill)
      li.appendChild(a)
      if (section.id === 'try' && window.BOSDemo) {
        const sub = el('ul', 'rail-sub')
        window.BOSDemo.areas.forEach((area) => {
          const b = el('button')
          b.type = 'button'
          b.setAttribute('data-area', area.id)
          b.appendChild(rd())
          b.appendChild(el('span', null, area.label()))
          b.addEventListener('click', () => { window.BOSDemo.select(area.id); closePill() })
          const item = el('li')
          item.appendChild(b)
          if (window.BOSDemo.block) item.appendChild(window.BOSDemo.block(area.id))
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
    buildRail()
    window.addEventListener('bos-ready', buildRail)
    window.addEventListener('bos-area', (e) => { areaId = e.detail.id; paintRail(); queueScroll() })
    window.addEventListener('scroll', queueScroll, { passive: true })
    window.addEventListener('resize', () => { syncHead(); queueScroll() })
    syncHead()
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { syncHead(); queueScroll() })
    fetch(asset('plans.json'))
      .then((r) => { if (!r.ok) throw new Error('plans'); return r.json() })
      .then((data) => { plansData = data; applyText(); renderPlans() })
      .catch(() => { plansFailed = true; applyText() })
    if (document.getElementById('safety-list') || document.getElementById('sec-root')) {
      fetch(asset('security.json'))
        .then((r) => { if (!r.ok) throw new Error('security'); return r.json() })
        .then((data) => { securityData = data; renderSafety(); renderSecurityPage(); applyText(); buildRail() })
        .catch(() => { securityFailed = true; renderSecurityPage() })
    }
  }

  start()
}
