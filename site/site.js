'use strict'

const STRINGS = {
  en: {
    skip: 'Skip to content',
    nav_label: 'Main menu',
    nav_intro: 'Introduction',
    nav_plans: 'Plans and prices',
    lang_label: 'Language',
    title_index: '{name}: Introduction',
    title_pricing: '{name}: Plans and prices',

    hero_cta: 'See plans and prices',

    h_do: 'What you can do',
    c1_t: 'Till and receipts', c1_d: 'Sell fast, then print or download the receipt.',
    c2_t: 'Sales and returns', c2_d: 'Every sale is recorded. Handle returns in a few taps.',
    c3_t: 'Shifts and cash', c3_d: 'Open and close each shift with the cash counted.',
    c4_t: 'Products', c4_d: 'Your products, prices and categories in one list.',
    c5_t: 'Stock', c5_d: 'See what you have in stock. Add, remove or set it.',
    c6_t: 'Expenses', c6_d: 'Write down what the shop spends.',
    c7_t: 'Contacts', c7_d: 'Customers, suppliers and delivery people in one place.',
    c8_t: 'Dashboard', c8_d: 'Sales, top products and best hours at a glance.',

    h_see: 'See it on screen',
    shots_note: 'The pictures show sample data.',
    cap1: 'The till: add items, then complete the sale.',
    cap2: 'The till on a phone.',
    cap3: 'Counting stock (from the Pro plan): tick each line and report any difference.',
    cap4: 'Reports: sales, cost and profit for a day or a period.',
    alt1: 'The till on a computer, with three items in the cart and the total.',
    alt2: 'The till on a phone, with one item in the cart.',
    alt3: 'A stock count sheet with a tick box and a report-difference button on each line.',
    alt4: 'A sales report with total sales, revenue, cost and profit.',

    h_how: 'How it works for a new shop',
    how1_t: 'Set up for you', how1_d: 'We set up the system for your shop.',
    how2_t: 'Your own database', how2_d: 'Your shop data is kept apart from other shops.',
    how3_t: 'English and Khmer', how3_d: 'Staff can switch language at any time.',
    how4_t: 'Phone, tablet and computer', how4_d: 'Install it as an app on any of them.',

    h_safe: 'Safety',
    s1: 'A new device needs an administrator to approve it before staff can sign in.',
    s2: 'Two-step sign-in with an authenticator app, if you turn it on.',
    s3: 'An audit log shows who did what.',
    s4: 'Undo brings back a recent change.',
    s5: 'Save a backup by hand whenever you want.',

    h_plans: 'Plans',
    plans_link: 'Compare plans and prices',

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
    p_back: 'Back to the introduction',

    ask_price: 'Ask for price',
    per_month: 'per month',
    per_year: 'per year',
    setup_fee: 'Set-up fee',
    coming: 'Coming',
    included: 'Included',
    not_included: 'Not included',
    plans_unavailable: 'The plans could not be loaded.',
    footer_note: 'English and Khmer. Works on phone, tablet and computer.'
  },
  km: {
    skip: 'រំលងទៅមាតិកា',
    nav_label: 'ម៉ឺនុយមេ',
    nav_intro: 'ការណែនាំ',
    nav_plans: 'គម្រោង និងតម្លៃ',
    lang_label: 'ភាសា',
    title_index: '{name}៖ ការណែនាំ',
    title_pricing: '{name}៖ គម្រោង និងតម្លៃ',

    hero_cta: 'មើលគម្រោង និងតម្លៃ',

    h_do: 'អ្វីដែលអ្នកអាចធ្វើបាន',
    c1_t: 'POS និងវិក្កយបត្រ', c1_d: 'លក់បានលឿន រួចបោះពុម្ព ឬទាញយកវិក្កយបត្រ។',
    c2_t: 'ការលក់ និងការប្រគល់មកវិញ', c2_d: 'រាល់ការលក់ត្រូវបានកត់ត្រា។ ទទួលទំនិញប្រគល់មកវិញបានយ៉ាងងាយ។',
    c3_t: 'វេន និងសាច់ប្រាក់', c3_d: 'បើក និងបិទវេននីមួយៗ ជាមួយសាច់ប្រាក់ដែលបានរាប់។',
    c4_t: 'ទំនិញ', c4_d: 'ទំនិញ តម្លៃ និងប្រភេទទាំងអស់ក្នុងបញ្ជីតែមួយ។',
    c5_t: 'ស្តុក', c5_d: 'មើលថាអ្នកមានស្តុកប៉ុន្មាន។ បន្ថែម ដកចេញ ឬកំណត់ចំនួន។',
    c6_t: 'ចំណាយ', c6_d: 'កត់ត្រាអ្វីដែលហាងចំណាយ។',
    c7_t: 'ទំនាក់ទំនង', c7_d: 'អតិថិជន អ្នកផ្គត់ផ្គង់ និងអ្នកដឹកជញ្ជូននៅកន្លែងតែមួយ។',
    c8_t: 'ផ្ទាំងគ្រប់គ្រង', c8_d: 'មើលការលក់ ទំនិញលក់ដាច់ និងម៉ោងលក់ដាច់ភ្លាមៗ។',

    h_see: 'មើលលើអេក្រង់',
    shots_note: 'រូបភាពប្រើទិន្នន័យគំរូ។',
    cap1: 'POS៖ ដាក់ទំនិញ រួចបញ្ចប់ការលក់។',
    cap2: 'POS លើទូរស័ព្ទ។',
    cap3: 'រាប់ស្តុក (ចាប់ពីគម្រោង Pro)៖ ធីកគ្រប់ជួរ ហើយរាយការណ៍ភាពខុសគ្នា។',
    cap4: 'របាយការណ៍៖ ការលក់ ថ្លៃដើម និងប្រាក់ចំណេញ តាមថ្ងៃ ឬរយៈពេល។',
    alt1: 'POS លើកុំព្យូទ័រ មានទំនិញបីមុខក្នុងកន្ត្រក និងតម្លៃសរុប។',
    alt2: 'POS លើទូរស័ព្ទ មានទំនិញមួយមុខក្នុងកន្ត្រក។',
    alt3: 'សន្លឹករាប់ស្តុក មានប្រអប់ធីក និងប៊ូតុងរាយការណ៍ភាពខុសគ្នានៅគ្រប់ជួរ។',
    alt4: 'របាយការណ៍លក់ បង្ហាញការលក់សរុប ចំណូល ថ្លៃដើម និងប្រាក់ចំណេញ។',

    h_how: 'របៀបដំណើរការសម្រាប់ហាងថ្មី',
    how1_t: 'យើងដំឡើងឱ្យអ្នក', how1_d: 'យើងរៀបចំប្រព័ន្ធសម្រាប់ហាងរបស់អ្នក។',
    how2_t: 'មូលដ្ឋានទិន្នន័យផ្ទាល់ខ្លួន', how2_d: 'ទិន្នន័យហាងរបស់អ្នកត្រូវបានរក្សាទុកដាច់ពីហាងដទៃ។',
    how3_t: 'ភាសាអង់គ្លេស និងខ្មែរ', how3_d: 'បុគ្គលិកអាចប្តូរភាសាបានគ្រប់ពេល។',
    how4_t: 'ទូរស័ព្ទ ថេប្លេត និងកុំព្យូទ័រ', how4_d: 'ដំឡើងជាកម្មវិធីលើឧបករណ៍ណាមួយក៏បាន។',

    h_safe: 'សុវត្ថិភាព',
    s1: 'ឧបករណ៍ថ្មីត្រូវតែមានអ្នកគ្រប់គ្រងជាន់ខ្ពស់អនុម័តសិន បុគ្គលិកទើបចូលប្រើបាន។',
    s2: 'ការចូលពីរជំហានដោយកម្មវិធី authenticator ប្រសិនបើអ្នកបើក។',
    s3: 'កំណត់ហេតុសកម្មភាពបង្ហាញថាអ្នកណាបានធ្វើអ្វី។',
    s4: 'ត្រឡប់វិញ ជួយយកការផ្លាស់ប្តូរថ្មីៗមកវិញ។',
    s5: 'រក្សាទុកការបម្រុងទុកដោយដៃនៅពេលណាក៏បាន។',

    h_plans: 'គម្រោង',
    plans_link: 'ប្រៀបធៀបគម្រោង និងតម្លៃ',

    h_contact: 'ទាក់ទងមកយើង',
    contact_telegram: 'Telegram',
    contact_phone: 'ទូរស័ព្ទមកយើង',
    contact_email: 'ផ្ញើអ៊ីមែលមកយើង',

    p_h1: 'គម្រោង និងតម្លៃ',
    p_lead: 'គម្រោងនីមួយៗមានអ្វីៗទាំងអស់នៃគម្រោងមុនវា។',
    p_every: 'មានក្នុងគ្រប់គម្រោង',
    p_compare: 'ប្រៀបធៀបគម្រោង',
    p_caption: 'មុខងារដែលមានក្នុងគម្រោងនីមួយៗ',
    p_feature: 'មុខងារ',
    p_planned_note: 'មុខងារដែលមានស្លាក «ឆាប់ៗនេះ» មិនទាន់អាចប្រើបានទេ។',
    p_back: 'ត្រឡប់ទៅការណែនាំ',

    ask_price: 'សូមសួរតម្លៃ',
    per_month: 'ក្នុងមួយខែ',
    per_year: 'ក្នុងមួយឆ្នាំ',
    setup_fee: 'ថ្លៃដំឡើង',
    coming: 'ឆាប់ៗនេះ',
    included: 'មាន',
    not_included: 'មិនមាន',
    plans_unavailable: 'មិនអាចផ្ទុកគម្រោងបានទេ។',
    footer_note: 'ភាសាអង់គ្លេស និងខ្មែរ។ ប្រើបានលើទូរស័ព្ទ ថេប្លេត និងកុំព្យូទ័រ។'
  }
}

if (typeof module !== 'undefined' && module.exports) module.exports = { STRINGS }

if (typeof document !== 'undefined') {
  const STORE_KEY = 'bos-site-lang'
  let lang = 'en'
  let plansData = null
  let plansFailed = false

  const t = (key) => {
    const name = plansData ? plansData.product.name : 'Business OS'
    return String(STRINGS[lang][key]).replace('{name}', name)
  }

  const pick = (obj) => obj[lang]

  const el = (tag, cls, text) => {
    const node = document.createElement(tag)
    if (cls) node.className = cls
    if (text != null) node.textContent = text
    return node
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

  const renderNames = () => {
    document.querySelectorAll('[data-product-name]').forEach((n) => { n.textContent = plansData.product.name })
    document.querySelectorAll('[data-product-tagline]').forEach((n) => { n.textContent = pick(plansData.product.tagline) })
  }

  const renderPlanRow = () => {
    const host = document.getElementById('plan-row')
    if (!host) return
    host.replaceChildren()
    plansData.plans.forEach((plan) => {
      const card = el('li', 'plan-mini')
      card.appendChild(el('h3', null, plan.name))
      card.appendChild(el('p', null, pick(plan.summary)))
      host.appendChild(card)
    })
  }

  const renderPlanCards = () => {
    const host = document.getElementById('plan-cards')
    if (!host) return
    host.replaceChildren()
    plansData.plans.forEach((plan) => {
      const card = el('li', 'plan-card')
      card.appendChild(el('h3', null, plan.name))
      card.appendChild(el('p', 'plan-summary', pick(plan.summary)))
      card.appendChild(priceBlock(plan))
      host.appendChild(card)
    })
  }

  const renderEvery = () => {
    const host = document.getElementById('every-list')
    if (!host) return
    host.replaceChildren()
    plansData.every_plan.forEach((item) => host.appendChild(el('li', null, pick(item.label))))
  }

  const comingTag = () => el('span', 'tag', t('coming'))

  const renderTable = () => {
    const host = document.getElementById('compare')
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

    const tbody = el('tbody')
    visibleFeatures().forEach((feature) => {
      const row = el('tr')
      const th = el('th', 'col-feature')
      th.scope = 'row'
      th.appendChild(el('span', 'feature-name', pick(feature.label)))
      if (feature.status === 'planned') th.appendChild(comingTag())
      if (feature.note) th.appendChild(el('span', 'feature-note', pick(feature.note)))
      row.appendChild(th)
      const start = planIndex(feature.from)
      plansData.plans.forEach((plan, i) => {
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
          td.textContent = '\u2713'
          td.setAttribute('aria-label', t('included'))
          td.classList.add('yes')
        }
        row.appendChild(td)
      })
      tbody.appendChild(row)
    })
    host.appendChild(tbody)
  }

  const renderPlannedNote = () => {
    const note = document.getElementById('planned-note')
    if (note) note.hidden = !(plansData.show_planned && plansData.features.some((f) => f.status === 'planned'))
  }

  const renderContact = () => {
    const section = document.getElementById('contact')
    if (!section) return
    const list = section.querySelector('.contact-buttons')
    list.replaceChildren()
    const c = plansData.contact
    const add = (href, label) => {
      const a = el('a', 'btn', label)
      a.href = href
      const li = el('li')
      li.appendChild(a)
      list.appendChild(li)
    }
    if (c.telegram) add(c.telegram, t('contact_telegram'))
    if (c.phone) add('tel:' + c.phone, t('contact_phone'))
    if (c.email) add('mailto:' + c.email, t('contact_email'))
    section.hidden = list.children.length === 0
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
  }

  const applyText = () => {
    document.documentElement.lang = lang
    document.querySelectorAll('[data-i18n]').forEach((n) => { n.textContent = t(n.getAttribute('data-i18n')) })
    document.querySelectorAll('[data-i18n-alt]').forEach((n) => { n.alt = t(n.getAttribute('data-i18n-alt')) })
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
  }

  const start = () => {
    lang = detectLang()
    document.querySelectorAll('[data-lang]').forEach((b) => {
      b.addEventListener('click', () => setLang(b.getAttribute('data-lang')))
    })
    applyText()
    fetch('plans.json')
      .then((r) => { if (!r.ok) throw new Error('plans'); return r.json() })
      .then((data) => { plansData = data; applyText(); renderPlans() })
      .catch(() => { plansFailed = true; applyText() })
  }

  start()
}
