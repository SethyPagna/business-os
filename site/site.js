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

    fact_install: 'Installs as an app',

    h_see: 'See it on screen',
    shots_note: 'The pictures show sample data.',
    shots_en_screens: 'The screens are in English.',
    shots_hint: 'Select a number on a picture to read about that detail.',
    points_label: 'Details in this picture',
    view_label: 'Show on',
    view_desktop: 'Computer',
    view_phone: 'Phone',
    alt_dash: 'The dashboard on a computer, with sales figures.',

    g_do: 'What it does',
    g_screens: 'Screens',
    g_receipts: 'Receipts',
    g_start: 'Getting started',
    guide_label: 'On this page',

    h_receipts: 'Receipts in English and Khmer',
    rc_lead: 'Print or save the receipt in English, Khmer or both.',
    rc_size: 'Receipt size',
    rc_full: 'Full',
    rc_compact: 'Compact',
    rc_en: 'English',
    rc_km: 'Khmer',
    rc_alt: 'Receipt ({mode}) in {lang}.',
    rc_alt_both: 'A receipt shown in English and in Khmer.',
    limits_h: 'Limits',
    sh1_d: 'Add items, then complete the sale.',
    sh2_t: 'Counting stock',
    sh2_d: 'Tick each line and report any difference.',
    sh3_t: 'Reports',
    sh3_d: 'Sales, cost and profit for a day or a period.',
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
    closing_h: 'See which plan fits your shop.',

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

    fact_install: 'ដំឡើងជាកម្មវិធីបាន',

    h_see: 'រូបភាពពីប្រព័ន្ធ',
    shots_note: 'រូបភាពប្រើទិន្នន័យគំរូ។',
    shots_en_screens: 'អេក្រង់ជាភាសាអង់គ្លេស។',
    shots_hint: 'ជ្រើសលេខលើរូបភាព ដើម្បីអានអំពីព័ត៌មានលម្អិតនោះ។',
    points_label: 'ព័ត៌មានលម្អិតក្នុងរូបភាពនេះ',
    view_label: 'មើលលើ',
    view_desktop: 'កុំព្យូទ័រ',
    view_phone: 'ទូរស័ព្ទ',
    alt_dash: 'ផ្ទាំងគ្រប់គ្រងលើកុំព្យូទ័រ បង្ហាញតួលេខលក់។',

    g_do: 'មុខងារ',
    g_screens: 'រូបភាព',
    g_receipts: 'វិក្កយបត្រ',
    g_start: 'ចាប់ផ្តើម',
    guide_label: 'នៅលើទំព័រនេះ',

    h_receipts: 'វិក្កយបត្រជាភាសាអង់គ្លេស និងខ្មែរ',
    rc_lead: 'បោះពុម្ព ឬរក្សាទុកវិក្កយបត្រជាភាសាអង់គ្លេស ខ្មែរ ឬទាំងពីរ។',
    rc_size: 'ទំហំវិក្កយបត្រ',
    rc_full: 'ពេញលេញ',
    rc_compact: 'តូច',
    rc_en: 'ភាសាអង់គ្លេស',
    rc_km: 'ខ្មែរ',
    rc_alt: 'វិក្កយបត្រ ({mode}) ជាភាសា{lang}។',
    rc_alt_both: 'វិក្កយបត្រដែលបង្ហាញជាភាសាអង់គ្លេស និងភាសាខ្មែរ។',
    limits_h: 'ដែនកំណត់',
    sh1_d: 'ដាក់ទំនិញចូលកន្ត្រក រួចបញ្ចប់ការលក់។',
    sh2_t: 'រាប់ស្តុក',
    sh2_d: 'ធីកជួរនីមួយៗ ហើយកត់ចំនួនណាដែលខុស។',
    sh3_t: 'របាយការណ៍',
    sh3_d: 'ការលក់ ថ្លៃដើម និងប្រាក់ចំណេញ សម្រាប់មួយថ្ងៃ ឬរយៈពេលដែលអ្នកជ្រើស។',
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
    closing_h: 'មើលកញ្ចប់ណាដែលសមនឹងហាងរបស់អ្នក។',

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
    devices: 'M7 3h10a1 1 0 011 1v16a1 1 0 01-1 1H7a1 1 0 01-1-1V4a1 1 0 011-1z M11 18h2',
    globe: 'M12 3a9 9 0 100 18 9 9 0 000-18z M3 12h18 M12 3c2.5 2.5 3.5 5.5 3.5 9s-1 6.5-3.5 9c-2.5-2.5-3.5-5.5-3.5-9s1-6.5 3.5-9',
    install: 'M12 4v11 M7.5 10.5L12 15l4.5-4.5 M5 20h14',
    lock: 'M6 11h12v9H6z M8.5 11V8a3.5 3.5 0 017 0v3',
    shield: 'M12 3l8 3v6c0 4.6-3.2 7.8-8 9-4.8-1.2-8-4.4-8-9V6z M9 12l2.2 2.2L15.5 10',
    key: 'M7 11V8a5 5 0 0110 0v3 M5 11h14v10H5z M9 16h.01 M12 16h.01 M15 16h.01',
    log: 'M7 3h8l4 4v14H7z M15 3v4h4 M10 12h6 M10 16h6',
    undo: 'M9 14L4 9l5-5 M4 9h10a6 6 0 010 12h-3',
    backup: 'M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3z M4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6 M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6',
    check: 'M5 12.5l4.5 4.5L19 7.5'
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

  let fellBack = false
  const viewState = {}
  let receiptMode = null

  const pictures = () => (plansData && plansData.pictures) || []

  const findPic = (key, wanted) => {
    const list = pictures()
    return list.find((p) => p.name === key + '-' + wanted) || list.find((p) => p.name === key + '-en') || null
  }

  const noteFallback = (pic) => { if (lang === 'km' && /-en$/.test(pic.name)) fellBack = true }

  const SHOW_META = {
    till: { title: () => t('c1_t'), text: () => t('sh1_d'), plan: null, alt: { desktop: () => t('alt1'), phone: () => t('alt2') } },
    count: { title: () => t('sh2_t'), text: () => t('sh2_d'), plan: 'Pro', alt: { desktop: () => t('alt3') } },
    reports: { title: () => t('sh3_t'), text: () => t('sh3_d'), plan: null, alt: { desktop: () => t('alt4') } }
  }

  const HERO = {
    'hero-main': [['dashboard-desktop', () => t('alt_dash')], ['till-desktop', () => t('alt1')]],
    'hero-phone': [['till-phone', () => t('alt2')]]
  }

  const renderHero = () => {
    document.querySelectorAll('img[data-pic]').forEach((img) => {
      const options = HERO[img.getAttribute('data-pic')] || []
      for (let i = 0; i < options.length; i += 1) {
        const pic = findPic(options[i][0], lang)
        if (!pic) continue
        noteFallback(pic)
        if (img.getAttribute('src') !== pic.file) img.setAttribute('src', pic.file)
        img.setAttribute('width', String(pic.width))
        img.setAttribute('height', String(pic.height))
        img.alt = options[i][1]()
        return
      }
    })
  }

  const frameBar = () => {
    const bar = el('div', 'frame-bar')
    bar.setAttribute('aria-hidden', 'true')
    for (let i = 0; i < 3; i += 1) bar.appendChild(document.createElement('i'))
    return bar
  }

  const stage = (pic, view, points, alt) => {
    const holder = el('div', view === 'phone' ? 'phone-solo' : 'frame')
    if (view !== 'phone') holder.appendChild(frameBar())
    const wrap = el('div', 'pic')
    const img = document.createElement('img')
    img.src = pic.file
    img.width = pic.width
    img.height = pic.height
    img.alt = alt
    img.loading = 'lazy'
    wrap.appendChild(img)
    points.forEach((pt, i) => {
      const dot = el('button', 'dot', String(i + 1))
      dot.type = 'button'
      dot.style.left = 'clamp(14px, ' + pt.x + '%, calc(100% - 14px))'
      dot.style.top = 'clamp(14px, ' + pt.y + '%, calc(100% - 14px))'
      dot.setAttribute('data-n', String(i))
      dot.setAttribute('aria-label', (i + 1) + '. ' + pick(pt.title))
      wrap.appendChild(dot)
    })
    holder.appendChild(wrap)
    return holder
  }

  const pointList = (points) => {
    const list = el('ol', 'points')
    list.setAttribute('aria-label', t('points_label'))
    points.forEach((pt, i) => {
      const li = el('li', 'point')
      li.setAttribute('data-n', String(i))
      const num = el('span', 'point-n', String(i + 1))
      num.setAttribute('aria-hidden', 'true')
      const body = el('span', 'point-body')
      body.appendChild(el('strong', 'point-title', pick(pt.title)))
      body.appendChild(el('span', 'point-text', pick(pt.text)))
      li.appendChild(num)
      li.appendChild(body)
      list.appendChild(li)
    })
    return list
  }

  const linkPoints = (root) => {
    const mark = (n) => root.querySelectorAll('[data-n]').forEach((node) => node.classList.toggle('is-on', node.getAttribute('data-n') === n))
    const target = (e) => (e.target.closest ? e.target.closest('[data-n]') : null)
    root.addEventListener('pointerover', (e) => { const node = target(e); if (node && e.pointerType === 'mouse') mark(node.getAttribute('data-n')) })
    root.addEventListener('pointerout', (e) => { if (e.pointerType === 'mouse' && !root.contains(e.relatedTarget)) mark(null) })
    root.addEventListener('focusin', (e) => { const node = target(e); if (node) mark(node.getAttribute('data-n')) })
    root.addEventListener('click', (e) => {
      const node = target(e)
      if (!node) return
      mark(node.getAttribute('data-n'))
      if (node.classList.contains('dot') && window.innerWidth < 768) {
        const item = root.querySelector('.point[data-n="' + node.getAttribute('data-n') + '"]')
        if (item) item.scrollIntoView({ block: 'nearest' })
      }
    })
  }

  const viewSwitch = (label, items, current, onPick, extraClass) => {
    const box = el('div', 'switch ' + (extraClass || ''))
    box.setAttribute('role', 'group')
    box.setAttribute('aria-label', label)
    items.forEach(([value, text]) => {
      const b = el('button', null, text)
      b.type = 'button'
      b.setAttribute('aria-pressed', String(value === current))
      b.addEventListener('click', () => onPick(value))
      box.appendChild(b)
    })
    return box
  }

  const buildRow = (row) => {
    const meta = SHOW_META[row.key]
    const devices = ['desktop', 'phone'].filter((d) => findPic(row.key + '-' + d, 'en'))
    if (!meta || !devices.length) return null
    const first = window.innerWidth < 768 && devices.indexOf('phone') !== -1 ? 'phone' : devices[0]
    const view = devices.indexOf(viewState[row.key]) === -1 ? first : viewState[row.key]
    const pic = findPic(row.key + '-' + view, lang)
    noteFallback(pic)
    const points = (row.views && row.views[view]) || []
    const article = el('article', 'show-row show-' + view)
    article.id = 'show-' + row.key
    const media = el('div', 'show-media')
    if (devices.length > 1) {
      media.appendChild(viewSwitch(t('view_label'), devices.map((d) => [d, t('view_' + d)]), view, (next) => {
        viewState[row.key] = next
        const fresh = buildRow(row)
        article.replaceWith(fresh)
        const again = fresh.querySelector('.switch button[aria-pressed="true"]')
        if (again) again.focus()
      }, 'switch-views'))
    }
    media.appendChild(stage(pic, view, points, meta.alt[view]()))
    const text = el('div', 'show-text')
    if (meta.plan) text.appendChild(el('p', 'pill', t('group_from', { plan: meta.plan })))
    text.appendChild(el('h3', null, meta.title()))
    text.appendChild(el('p', 'show-lead', meta.text()))
    if (points.length) text.appendChild(pointList(points))
    article.appendChild(media)
    article.appendChild(text)
    linkPoints(article)
    return article
  }

  const renderShowcase = () => {
    const host = document.getElementById('showcase')
    if (!host) return
    host.replaceChildren()
    ;(plansData.showcase || []).forEach((row) => {
      const article = buildRow(row)
      if (article) host.appendChild(article)
    })
  }

  const renderReceipts = () => {
    const section = document.getElementById('receipts')
    const host = document.getElementById('receipt-stage')
    if (!section || !host) return
    const list = pictures()
    let modes = ['full', 'compact'].filter((m) => list.some((p) => p.name.indexOf('receipt-' + m + '-') === 0))
    const both = list.find((p) => p.name === 'receipt-both')
    if (!modes.length && both) modes = ['both']
    section.hidden = modes.length === 0
    host.replaceChildren()
    if (!modes.length) return
    if (modes.indexOf(receiptMode) === -1) receiptMode = modes[0]
    const points = (plansData.receipts && plansData.receipts.points) || []
    const at = (pt) => (receiptMode === 'compact' && pt.compact ? pt.compact : pt)
    if (modes.length > 1) {
      host.appendChild(viewSwitch(t('rc_size'), modes.map((m) => [m, t('rc_' + m)]), receiptMode, (next) => { receiptMode = next; renderReceipts() }, 'switch-views'))
    }
    const pair = el('div', 'receipt-pair')
    const figures = receiptMode === 'both'
      ? [[both, null]]
      : ['en', 'km'].map((l) => [list.find((p) => p.name === 'receipt-' + receiptMode + '-' + l), l])
    figures.forEach(([pic, l]) => {
      if (!pic) return
      const fig = el('figure', 'receipt-fig')
      const paper = el('div', 'receipt-photo')
      const wrap = el('div', 'pic')
      const img = document.createElement('img')
      img.src = pic.file
      img.width = pic.width
      img.height = pic.height
      img.loading = 'lazy'
      img.alt = l ? t('rc_alt', { mode: t('rc_' + receiptMode), lang: t('rc_' + l) }) : t('rc_alt_both')
      wrap.appendChild(img)
      points.forEach((pt, i) => {
        const where = at(pt)
        const dot = el('button', 'dot', String(i + 1))
        dot.type = 'button'
        dot.style.left = 'clamp(14px, ' + where.x + '%, calc(100% - 14px))'
        dot.style.top = 'clamp(14px, ' + where.y + '%, calc(100% - 14px))'
        dot.setAttribute('data-n', String(i))
        dot.setAttribute('aria-label', (i + 1) + '. ' + pick(pt.title))
        wrap.appendChild(dot)
      })
      paper.appendChild(wrap)
      fig.appendChild(paper)
      if (l) fig.appendChild(el('figcaption', 'chip', t('rc_' + l)))
      pair.appendChild(fig)
    })
    host.appendChild(pair)
    if (points.length) host.appendChild(pointList(points))
    if (!host.hasAttribute('data-linked')) {
      host.setAttribute('data-linked', 'yes')
      linkPoints(host)
    }
  }

  const renderPictures = () => {
    if (!plansData) return
    fellBack = false
    renderHero()
    renderShowcase()
    renderReceipts()
    document.querySelectorAll('[data-en-screens]').forEach((n) => { n.hidden = !fellBack })
  }

  let guideNav = null
  let guideSections = []
  let currentId = null
  let ticking = false

  const markCurrent = (id) => {
    if (!guideNav) return
    guideNav.querySelectorAll('a').forEach((a) => {
      const on = a.getAttribute('data-id') === id
      if (on) a.setAttribute('aria-current', 'location')
      else a.removeAttribute('aria-current')
    })
    const active = guideNav.querySelector('a[aria-current]')
    const list = guideNav.querySelector('ul')
    if (active && list && list.scrollWidth > list.clientWidth) {
      list.scrollLeft = active.parentNode.offsetLeft - (list.clientWidth - active.parentNode.offsetWidth) / 2
    }
  }

  const onScroll = () => {
    ticking = false
    const doc = document.documentElement
    const room = doc.scrollHeight - window.innerHeight
    const bar = document.getElementById('progress-bar')
    if (bar) bar.style.transform = 'scaleX(' + (room > 0 ? Math.min(1, Math.max(0, window.scrollY / room)) : 0) + ')'
    let current = null
    guideSections.forEach((section) => { if (section.getBoundingClientRect().top <= window.innerHeight * 0.4) current = section })
    if (room > 0 && window.scrollY >= room - 2 && guideSections.length) current = guideSections[guideSections.length - 1]
    const id = current ? current.id : null
    if (id !== currentId) { currentId = id; markCurrent(id) }
  }

  const queueScroll = () => {
    if (ticking) return
    ticking = true
    window.requestAnimationFrame(onScroll)
  }

  const buildGuide = () => {
    guideSections = Array.from(document.querySelectorAll('main section[data-guide]')).filter((s) => !s.hidden)
    if (!guideNav) {
      guideNav = el('nav', 'guide')
      guideNav.appendChild(el('ul', 'guide-list'))
      const head = document.querySelector('header.top')
      if (!head) return
      head.insertAdjacentElement('afterend', guideNav)
    }
    guideNav.setAttribute('aria-label', t('guide_label'))
    const list = guideNav.querySelector('ul')
    list.replaceChildren()
    guideSections.forEach((section) => {
      const li = el('li')
      const a = el('a')
      a.href = '#' + section.id
      a.setAttribute('data-id', section.id)
      a.appendChild(el('span', 'g-dot'))
      a.appendChild(el('span', 'g-label', t(section.getAttribute('data-guide'))))
      li.appendChild(a)
      list.appendChild(li)
    })
    guideNav.hidden = guideSections.length < 2
    currentId = null
    onScroll()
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
    renderPictures()
    buildGuide()
  }

  const applyText = () => {
    document.documentElement.lang = lang
    document.querySelectorAll('[data-i18n]').forEach((n) => {
      const plan = n.getAttribute('data-plan')
      n.textContent = t(n.getAttribute('data-i18n'), plan ? { plan } : null)
    })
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
    buildGuide()
  }

  const start = () => {
    lang = detectLang()
    injectIcons()
    document.querySelectorAll('[data-lang]').forEach((b) => {
      b.addEventListener('click', () => setLang(b.getAttribute('data-lang')))
    })
    applyText()
    buildGuide()
    window.addEventListener('scroll', queueScroll, { passive: true })
    window.addEventListener('resize', queueScroll)
    fetch('plans.json')
      .then((r) => { if (!r.ok) throw new Error('plans'); return r.json() })
      .then((data) => { plansData = data; applyText(); renderPlans() })
      .catch(() => { plansFailed = true; applyText() })
  }

  start()
}
