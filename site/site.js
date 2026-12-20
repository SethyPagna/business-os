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
    c2_t: 'Sales and returns', c2_d: 'Every sale is recorded. Take returns and exchanges from the original receipt.',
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
    alt3: 'A stock count list with a current stock figure, a count box, a tick box and an exclamation mark button on each line.',
    alt4: 'A sales report with total sales, revenue, cost and profit.',

    h_how: 'How it works for a new shop',
    how1_t: 'Set up for you', how1_d: 'We set up the system for your shop.',
    how2_t: 'Your data is separate', how2_d: 'Your shop data is kept apart from other shops.',
    how3_t: 'English and Khmer', how3_d: 'Staff can switch language at any time.',
    how4_t: 'Phone, tablet and computer', how4_d: 'Install it as an app on any of them.',

    h_safe: 'Safety',
    s1: 'A new device needs an administrator to approve it before staff can sign in.',
    s2: 'Two-step sign-in with an authenticator app, if you turn it on.',
    s3: 'An audit log shows who did what, and when.',
    s4: 'Undo reverses many recent changes, such as stock and sale edits.',
    s5: 'An administrator can take a backup at any time.',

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
    plans_unavailable: 'The plans could not be shown. Please try again.',
    footer_note: 'English and Khmer. Works on phone, tablet and computer.'
  },
  km: {
    skip: 'រំលងទៅមាតិកា',
    nav_label: 'ម៉ឺនុយមេ',
    nav_intro: 'ការណែនាំ',
    nav_plans: 'កញ្ចប់ និងតម្លៃ',
    lang_label: 'ភាសា',
    title_index: '{name}៖ ការណែនាំ',
    title_pricing: '{name}៖ កញ្ចប់ និងតម្លៃ',

    hero_cta: 'មើលកញ្ចប់ និងតម្លៃ',

    h_do: 'អ្វីដែលអ្នកអាចធ្វើបាន',
    c1_t: 'POS និងវិក្កយបត្រ', c1_d: 'លក់បានលឿន រួចបោះពុម្ព ឬទាញយកវិក្កយបត្រ។',
    c2_t: 'ការលក់ និងការប្រគល់មកវិញ', c2_d: 'កត់ត្រាគ្រប់ការលក់។ ទទួលទំនិញប្រគល់មកវិញ ឬប្តូរទំនិញ ពីវិក្កយបត្រដើម។',
    c3_t: 'វេន និងសាច់ប្រាក់', c3_d: 'បើក និងបិទវេន ដោយរាប់សាច់ប្រាក់។',
    c4_t: 'ផលិតផល', c4_d: 'ផលិតផល តម្លៃ និងប្រភេទ ទាំងអស់នៅក្នុងបញ្ជីតែមួយ។',
    c5_t: 'ស្តុក', c5_d: 'មើលស្តុកដែលអ្នកមាន។ បន្ថែម ដក ឬកំណត់ចំនួនស្តុក។',
    c6_t: 'ចំណាយ', c6_d: 'កត់ត្រាអ្វីដែលហាងចំណាយ។',
    c7_t: 'ទំនាក់ទំនង', c7_d: 'អតិថិជន អ្នកផ្គត់ផ្គង់ និងអ្នកដឹកជញ្ជូន នៅកន្លែងតែមួយ។',
    c8_t: 'ផ្ទាំងគ្រប់គ្រង', c8_d: 'មើលការលក់ ទំនិញលក់ដាច់ និងម៉ោងលក់ដាច់ បានភ្លាមៗ។',

    h_see: 'រូបភាពពីប្រព័ន្ធ',
    shots_note: 'រូបភាពប្រើទិន្នន័យគំរូ ហើយអេក្រង់ជាភាសាអង់គ្លេស។',
    cap1: 'POS៖ ដាក់ទំនិញចូលកន្ត្រក រួចបញ្ចប់ការលក់។',
    cap2: 'POS លើទូរស័ព្ទ។',
    cap3: 'រាប់ស្តុក (ចាប់ពីកញ្ចប់ Pro)៖ ធីកជួរនីមួយៗ ហើយកត់ចំនួនណាដែលខុស។',
    cap4: 'របាយការណ៍៖ ការលក់ ថ្លៃដើម និងប្រាក់ចំណេញ សម្រាប់មួយថ្ងៃ ឬរយៈពេលដែលអ្នកជ្រើស។',
    alt1: 'POS លើកុំព្យូទ័រ មានទំនិញបីមុខក្នុងកន្ត្រក និងតម្លៃសរុប។',
    alt2: 'POS លើទូរស័ព្ទ មានទំនិញមួយមុខក្នុងកន្ត្រក។',
    alt3: 'បញ្ជីរាប់ស្តុក មានស្តុកបច្ចុប្បន្ន ប្រអប់បញ្ចូលចំនួន ប្រអប់ធីក និងប៊ូតុងសញ្ញាឧទាន នៅជួរនីមួយៗ។',
    alt4: 'របាយការណ៍លក់ បង្ហាញការលក់សរុប ចំណូល ថ្លៃដើម និងប្រាក់ចំណេញ។',

    h_how: 'ចាប់ផ្តើមសម្រាប់ហាងថ្មី',
    how1_t: 'យើងរៀបចំឱ្យអ្នក', how1_d: 'យើងរៀបចំប្រព័ន្ធសម្រាប់ហាងរបស់អ្នក។',
    how2_t: 'ទិន្នន័យដាច់ដោយឡែក', how2_d: 'ទិន្នន័យហាងរបស់អ្នក រក្សាទុកដាច់ដោយឡែកពីហាងផ្សេង។',
    how3_t: 'ភាសាអង់គ្លេស និងខ្មែរ', how3_d: 'បុគ្គលិកអាចប្តូរភាសាបានគ្រប់ពេល។',
    how4_t: 'ទូរស័ព្ទ ថេប្លេត និងកុំព្យូទ័រ', how4_d: 'ដំឡើងជាកម្មវិធីលើឧបករណ៍ណាមួយក៏បាន។',

    h_safe: 'សុវត្ថិភាព',
    s1: 'ឧបករណ៍ថ្មី ត្រូវឱ្យអ្នកគ្រប់គ្រងជាន់ខ្ពស់អនុម័តសិន ទើបបុគ្គលិកចូលប្រើបាន។',
    s2: 'ការចូលពីរជំហាន ដោយប្រើកូដពីកម្មវិធីផ្ទៀងផ្ទាត់ (បើអ្នកបើកមុខងារនេះ)។',
    s3: 'កំណត់ហេតុសកម្មភាព បង្ហាញថាអ្នកណាធ្វើអ្វី នៅពេលណា។',
    s4: '«ត្រឡប់វិញ» ធ្វើឱ្យការកែប្រែថ្មីៗជាច្រើន ដូចជាស្តុក និងការលក់ ត្រឡប់ទៅដូចដើមវិញ។',
    s5: 'អ្នកគ្រប់គ្រងជាន់ខ្ពស់ អាចបម្រុងទុកទិន្នន័យបានគ្រប់ពេល។',

    h_plans: 'កញ្ចប់',
    plans_link: 'ប្រៀបធៀបកញ្ចប់ និងតម្លៃ',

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
    p_back: 'ត្រឡប់ទៅការណែនាំ',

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
