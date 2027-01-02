'use strict'

const STRINGS = {
  en: {
    skip: 'Skip to content',
    skip_demo: 'Skip to the demo',
    nav_label: 'Main menu',
    nav_intro: 'Introduction',
    nav_plans: 'Plans',
    nav_security: 'Security',
    nav_market: 'Marketplace',
    lang_other: 'ខ្មែរ',
    lang_short: 'ខ្មែរ',
    lang_aria: 'Change language to Khmer',
    menu_open: 'Open the menu',
    menu_close: 'Close the menu',
    sign_in: 'Sign in',
    create_shop: 'Create shop',
    cr_title: 'Create your shop',
    cr_line: 'Online sign-up opens soon.',
    cr_close: 'Close',
    try_demo: 'Try the demo',
    title_index: '{name}: Introduction',
    title_pricing: '{name}: Plans and prices',
    title_security: '{name}: Security',
    title_privacy: '{name}: Privacy',
    foot_line: 'Shop system: till, stock, sales and reports.',
    foot_product: 'Product',
    foot_policies: 'Policies',
    foot_privacy: 'Privacy',
    foot_terms: 'Terms',
    foot_copy: '© 2026 {name}',
    priv_h1: 'Privacy',
    priv_lead: 'This covers this website only. A shop\'s own system has its own terms.',
    si_title: 'Sign in to your shop',
    si_line: 'Each shop has its own address. Type yours.',
    si_label: 'Shop address',
    si_note: 'You sign in on your shop\'s own page.',
    si_open: 'Open',
    si_forget: 'Forget',
    si_opens: 'Opens {url}',
    si_error: 'Type an address like shop.example.com',
    priv_1: 'This website uses no cookies. Nothing you type on this website is sent to us.',
    priv_2: 'It has no visitor statistics and no tracking scripts.',
    priv_3: 'The language and demo view you choose are kept in your browser. They are not sent anywhere.',
    priv_4: 'The demo runs in your browser. Nothing you type in it leaves your device.',
    priv_5: 'Fonts load from Google Fonts, so Google receives the request for them, with your internet address and browser details.',
    priv_6: 'Cloudflare delivers the pages and processes each request to do so.',
    priv_7: 'The shop address you open from Sign in is kept in this browser until you press Forget. This website sends it nowhere.',
    priv_date: 'Last changed: 22 December 2026',
    title_404: '{name}: Page not found',
    nf_h: 'Page not found',
    nf_text: 'The address may be wrong, or the page has moved.',
    nf_back: 'Back to the introduction',

    hero_cta: 'See plans',
    hero_plans: 'See plans',
    hero_kicker: 'For shops in Cambodia',
    hero_h: 'Your whole shop on one screen.',
    hero_line: 'Sell at the counter, keep stock right and see the day\'s money. In Khmer and English, on a phone or a computer.',
    tick_lang: 'Khmer and English',
    tick_money: 'Dollars and riel',
    tick_device: 'Phone and computer',
    hero_pic: 'The till on a computer and on a phone, with two items in the cart',
    does_sell: 'Sell',
    does_sell_line: 'Tap products, take payment, print the receipt.',
    does_stock: 'Stock',
    does_stock_line: 'Stock goes down with each sale. Count it and fix differences.',
    does_money: 'Money',
    does_money_line: 'See sales, expenses and estimated profit for any day.',
    does_cust: 'Customers',
    does_cust_line: 'Keep each customer, what they bought and what they owe.',
    does_see: 'See it',
    try_line: 'A sample shop. Press anything. Nothing is saved.',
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
    s_not_lead: 'Limits and open points, listed so you can judge.',
    s_not_h: 'What is not claimed',
    s_how: 'How',
    s_h1: 'Security',

    sizes_h: 'Size and speed',

    h_contact: 'Contact us',
    contact_telegram: 'Telegram',
    contact_phone: 'Call us',
    contact_email: 'Email us',

    p_h1: 'Plans and prices',
    p_lead: 'Each plan includes everything in the plans before it.',
    p_compare: 'What you get',
    p_caption: 'Which features each plan includes',
    p_feature: 'Feature',
    leg_included: 'Included',
    leg_partly: 'Partly',
    leg_coming: 'Coming',
    leg_no: 'Not in this plan',
    plan_see: 'See what is in it',
    grp_one: '1 feature',
    grp_n: '{n} features',
    grp_of: '{n} of {m}',
    grp_of_partly: '{n} of {m} \u00B7 {p} partly',
    plan_line: 'Each plan includes the plans before it.',
    partly: 'Partly',

    ask_price: 'Ask for price',
    per_month: 'per month',
    per_year: 'per year',
    setup_fee: 'Set-up fee',
    coming: 'Coming',
    included: 'Included',
    not_included: 'Not included',
    plans_unavailable: 'The plans could not be shown. Please try again.'
  },
  km: {
    skip: 'រំលងទៅមាតិកា',
    skip_demo: 'រំលងទៅការសាកល្បង',
    nav_label: 'ម៉ឺនុយមេ',
    nav_intro: 'ការណែនាំ',
    nav_plans: 'កញ្ចប់',
    nav_security: 'សុវត្ថិភាព',
    nav_market: 'ទីផ្សារ',
    lang_other: 'English',
    lang_short: 'EN',
    lang_aria: 'ប្តូរទៅភាសាអង់គ្លេស',
    menu_open: 'បើកម៉ឺនុយ',
    menu_close: 'បិទម៉ឺនុយ',
    sign_in: 'ចូលគណនី',
    create_shop: 'បង្កើតហាង',
    cr_title: 'បង្កើតហាងរបស់អ្នក',
    cr_line: 'ការចុះឈ្មោះតាមអនឡាញនឹងបើកឆាប់ៗ។',
    cr_close: 'បិទ',
    try_demo: 'សាកល្បងគំរូ',
    title_index: '{name}៖ ការណែនាំ',
    title_pricing: '{name}៖ កញ្ចប់ និងតម្លៃ',
    title_security: '{name}៖ សុវត្ថិភាព',
    title_privacy: '{name}៖ ភាពឯកជន',
    foot_line: 'ប្រព័ន្ធហាង៖ POS ស្តុក ការលក់ និងរបាយការណ៍។',
    foot_product: 'ប្រព័ន្ធ',
    foot_policies: 'គោលការណ៍',
    foot_privacy: 'ភាពឯកជន',
    foot_terms: 'លក្ខខណ្ឌ',
    foot_copy: '© 2026 {name}',
    priv_h1: 'ភាពឯកជន',
    priv_lead: 'ទំព័រនេះសម្រាប់តែគេហទំព័រនេះប៉ុណ្ណោះ។ ប្រព័ន្ធរបស់ហាងមួយៗ មានលក្ខខណ្ឌផ្ទាល់ខ្លួន។',
    si_title: 'ចូលទៅហាងរបស់អ្នក',
    si_line: 'ហាងនីមួយៗមានអាសយដ្ឋានផ្ទាល់ខ្លួន។ វាយអាសយដ្ឋានរបស់អ្នក។',
    si_label: 'អាសយដ្ឋានហាង',
    si_note: 'អ្នកចូលគណនីនៅលើទំព័ររបស់ហាងអ្នកផ្ទាល់។',
    si_open: 'បើក',
    si_forget: 'លុប',
    si_opens: 'នឹងបើក {url}',
    si_error: 'វាយអាសយដ្ឋានដូចជា shop.example.com',
    priv_1: 'គេហទំព័រនេះមិនប្រើ Cookie ទេ។ អ្វីដែលអ្នកវាយនៅលើគេហទំព័រនេះ មិនត្រូវបានផ្ញើមកយើងទេ។',
    priv_2: 'គ្មានស្ថិតិអ្នកទស្សនា និងគ្មានកូដតាមដានទេ។',
    priv_3: 'ភាសា និងទិដ្ឋភាពសាកល្បង ដែលអ្នកជ្រើស ត្រូវបានរក្សាទុកក្នុងកម្មវិធីរុករករបស់អ្នក។ វាមិនត្រូវបានផ្ញើទៅកន្លែងណាទេ។',
    priv_4: 'ការសាកល្បងដំណើរការក្នុងកម្មវិធីរុករករបស់អ្នក។ អ្វីដែលអ្នកវាយចូល មិនចាកចេញពីឧបករណ៍របស់អ្នកទេ។',
    priv_5: 'ពុម្ពអក្សរផ្ទុកពី Google Fonts ដូច្នេះ Google ទទួលសំណើសុំពុម្ពអក្សរ រួមទាំងអាសយដ្ឋានអ៊ីនធឺណិត និងព័ត៌មានកម្មវិធីរុករករបស់អ្នក។',
    priv_6: 'Cloudflare ចែកចាយទំព័រទាំងនេះ ហើយដំណើរការរាល់សំណើដើម្បីចែកចាយ។',
    priv_7: 'អាសយដ្ឋានហាងដែលអ្នកបើកពី «ចូលគណនី» ត្រូវបានរក្សាទុកក្នុងកម្មវិធីរុករកនេះ រហូតដល់អ្នកចុច «លុប»។ គេហទំព័រនេះមិនផ្ញើវាទៅកន្លែងណាទេ។',
    priv_date: 'កែប្រែចុងក្រោយ៖ 22 ធ្នូ 2026',
    title_404: '{name}៖ រកមិនឃើញទំព័រ',
    nf_h: 'រកមិនឃើញទំព័រ',
    nf_text: 'អាសយដ្ឋានអាចខុស ឬទំព័រនេះត្រូវបានផ្លាស់ទី។',
    nf_back: 'ត្រឡប់ទៅការណែនាំវិញ',

    hero_cta: 'មើលកញ្ចប់',
    hero_plans: 'មើលកញ្ចប់',
    hero_kicker: 'សម្រាប់ហាងនៅកម្ពុជា',
    hero_h: 'ហាងទាំងមូលរបស់អ្នក នៅលើអេក្រង់តែមួយ។',
    hero_line: 'លក់នៅបញ្ជរ រក្សាស្តុកឱ្យត្រឹមត្រូវ ហើយមើលលុយប្រចាំថ្ងៃ។ មានភាសាខ្មែរ និងអង់គ្លេស លើទូរសព្ទ ឬកុំព្យូទ័រ។',
    tick_lang: 'ភាសាខ្មែរ និងអង់គ្លេស',
    tick_money: 'ដុល្លារ និងរៀល',
    tick_device: 'ទូរសព្ទ និងកុំព្យូទ័រ',
    hero_pic: 'ម៉ាស៊ីនគិតលុយលើកុំព្យូទ័រ និងលើទូរសព្ទ មានទំនិញពីរក្នុងកន្ត្រក',
    does_sell: 'លក់',
    does_sell_line: 'ចុចទំនិញ ទទួលការទូទាត់ បោះពុម្ពបង្កាន់ដៃ។',
    does_stock: 'ស្តុក',
    does_stock_line: 'ស្តុកថយចុះរាល់ពេលលក់។ រាប់ស្តុក ហើយកែភាពខុសគ្នា។',
    does_money: 'លុយ',
    does_money_line: 'មើលការលក់ ចំណាយ និងប្រាក់ចំណេញប៉ាន់ស្មាន សម្រាប់ថ្ងៃណាក៏បាន។',
    does_cust: 'អតិថិជន',
    does_cust_line: 'ទុកអតិថិជននីមួយៗ អ្វីដែលគេបានទិញ និងអ្វីដែលគេជំពាក់។',
    does_see: 'មើលវា',
    try_line: 'ហាងគំរូ។ ចុចអ្វីក៏បាន។ គ្មានអ្វីត្រូវបានរក្សាទុកទេ។',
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
    s_not_lead: 'ដែនកំណត់ និងចំណុចនៅបើក ដែលរាយទុកឱ្យអ្នកវិនិច្ឆ័យ។',
    s_not_h: 'អ្វីដែលមិនអះអាង',
    s_how: 'របៀប',
    s_h1: 'សុវត្ថិភាព',

    sizes_h: 'ទំហំ និងល្បឿន',

    h_contact: 'ទាក់ទងមកយើង',
    contact_telegram: 'Telegram',
    contact_phone: 'ទូរស័ព្ទមកយើង',
    contact_email: 'ផ្ញើអ៊ីមែលមកយើង',

    p_h1: 'កញ្ចប់ និងតម្លៃ',
    p_lead: 'កញ្ចប់នីមួយៗ មានមុខងារទាំងអស់របស់កញ្ចប់មុនៗ។',
    p_compare: 'អ្វីដែលអ្នកទទួលបាន',
    p_caption: 'មុខងារដែលមានក្នុងកញ្ចប់នីមួយៗ',
    p_feature: 'មុខងារ',
    leg_included: 'មាន',
    leg_partly: 'មួយផ្នែក',
    leg_coming: 'នឹងមកដល់',
    leg_no: 'មិនមានក្នុងកញ្ចប់នេះ',
    plan_see: 'មើលអ្វីដែលមាន',
    grp_one: '1 មុខងារ',
    grp_n: '{n} មុខងារ',
    grp_of: '{n} ក្នុង {m}',
    grp_of_partly: '{n} ក្នុង {m} \u00B7 {p} មួយផ្នែក',
    plan_line: 'កញ្ចប់នីមួយៗ មានមុខងារទាំងអស់របស់កញ្ចប់មុនៗ។',
    partly: 'មួយផ្នែក',

    ask_price: 'សូមសួរតម្លៃ',
    per_month: 'ក្នុងមួយខែ',
    per_year: 'ក្នុងមួយឆ្នាំ',
    setup_fee: 'ថ្លៃដំឡើង',
    coming: 'នឹងមកដល់',
    included: 'មាន',
    not_included: 'មិនមាន',
    plans_unavailable: 'មិនអាចបង្ហាញកញ្ចប់បានទេ។ សូមសាកម្តងទៀត។'
  }
}

const parseShopAddress = (raw) => {
  const text = String(raw == null ? '' : raw).trim()
  if (!text || text.length > 120 || /\s/.test(text) || text.includes('@') || text.startsWith('//')) return null
  const scheme = 'https:' + '//'
  let rest = text
  if (text.slice(0, scheme.length).toLowerCase() === scheme) rest = text.slice(scheme.length)
  else if (/^[a-z][a-z0-9+.-]*:/i.test(text)) return null
  if (rest.split(/[/?#]/)[0].includes(':')) return null
  const full = scheme + rest
  let u
  try { u = new URL(full) } catch (e) { return null }
  if (u.protocol !== 'https:' || u.username || u.password) return null
  const host = u.hostname.toLowerCase()
  const labels = host.split('.')
  const last = labels[labels.length - 1]
  if (labels.length < 2 || !labels.every((l) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(l)) || !/^(?:[a-z]{2,}|xn--[a-z0-9-]+)$/.test(last)) return null
  return scheme + host + '/'
}

if (typeof module !== 'undefined' && module.exports) module.exports = { STRINGS, parseShopAddress }

if (typeof document !== 'undefined') {
  const STORE_KEY = 'bos-site-lang'
  const SHOP_KEY = 'bos-site-shop'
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
    chevD: 'M6 9l6 6 6-6',
    menu: 'M4 7h16 M4 12h16 M4 17h16',
    close: 'M6 6l12 12 M18 6L6 18',
    chat: 'M4 5h16v11H9l-5 4z',
    sliders: 'M4 7h9 M17 7h3 M4 17h3 M11 17h9 M13 5v4 M7 15v4'
  }

  let lang = 'en'
  let plansData = null
  let plansFailed = false
  let planOn = 'basic'
  let planLit = null

  const KEEP = [['ប្រូ', 'ម៉ូ', 'សិន'], ['កុំ', 'ព្យូ', 'ទ័រ'], ['ថេ', 'ប្លេ', 'ត']]
  const breaks = (text) => KEEP.reduce((s, parts) => s.split(parts.join('')).join(parts.join('\u2060')), text.replace(/(និង|ឬ|សម្រាប់|ដែល)(?=[\u1780-\u17B3])/g, '$1\u200B'))

  const t = (key, vars) => {
    const name = plansData ? plansData.product.name : 'FlexOS'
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

  const planSizes = (plan) => {
    const list = el('dl', 'plan-fit')
    plansData.sizes.forEach((size) => {
      const row = el('div')
      row.appendChild(el('dt', null, pick(size.label)))
      row.appendChild(el('dd', null, pick(size.values[plan.key])))
      list.appendChild(row)
    })
    return list
  }

  const planTile = (plan) => {
    const li = el('li', 'card plan-tile')
    li.appendChild(oneRow(el('h3', 'plan-name', plan.name)))
    li.appendChild(clamped('p', 'plan-sum clamp-3', pick(plan.summary)))
    li.appendChild(priceBlock(plan))
    return li
  }

  const planCard = (plan) => {
    const li = el('li', 'card plan-card')
    li.setAttribute('data-plan', plan.key)
    li.appendChild(oneRow(el('h3', 'plan-name', plan.name)))
    li.appendChild(clamped('p', 'plan-sum clamp-3', pick(plan.summary)))
    li.appendChild(planSizes(plan))
    li.appendChild(priceBlock(plan))
    const a = el('a', 'btn btn-sec plan-see', t('plan_see'))
    a.href = '#compare'
    a.setAttribute('data-plan-see', plan.key)
    a.setAttribute('aria-label', t('plan_see') + ': ' + plan.name)
    a.addEventListener('click', () => { planOn = plan.key; planLit = plan.key; paintPlanOn() })
    li.appendChild(a)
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

  const planIndex = (key) => plansData.plans.findIndex((p) => p.key === key)

  const groupRows = (group) => {
    const every = plansData.every_plan.filter((f) => f.group === group.key).map((f) => ({ label: f.label, note: f.detail || null, from: plansData.plans[0].key, status: 'built' }))
    const own = visibleFeatures().filter((f) => f.group === group.key).slice().sort((a, b) => planIndex(a.from) - planIndex(b.from))
    return every.concat(own)
  }

  const cellStatus = (feature, planKey) => (planIndex(planKey) < planIndex(feature.from) ? 'no' : (feature.status === 'planned' || feature.status === 'partly' ? feature.status : 'built'))

  const closedGroups = new Set()
  const phoneOpen = new Set(['selling'])

  const paintPlanOn = () => {
    document.querySelectorAll('#plan-switch > button').forEach((b) => b.setAttribute('aria-pressed', String(b.getAttribute('data-plan') === planOn)))
    const table = document.getElementById('compare-table')
    if (table) { if (planLit) table.setAttribute('data-lit', planLit); else table.removeAttribute('data-lit') }
    renderPhoneGroups()
  }

  const renderPlanCards = () => {
    const host = document.getElementById('plan-cards')
    if (!host) return
    host.replaceChildren()
    plansData.plans.forEach((plan) => host.appendChild(planCard(plan)))
    const sw = document.getElementById('plan-switch')
    if (!sw) return
    sw.replaceChildren()
    plansData.plans.forEach((plan) => {
      const b = el('button', 'opt', plan.name)
      b.type = 'button'
      b.setAttribute('data-plan', plan.key)
      b.addEventListener('click', () => { planOn = plan.key; planLit = plan.key; paintPlanOn() })
      sw.appendChild(b)
    })
    paintPlanOn()
  }

  const groupCountWord = (n) => (n === 1 ? t('grp_one') : t('grp_n', { n }))

  const phoneMark = (status) => {
    if (status === 'no') return el('span', 'pg-no', '\u2013')
    if (status === 'built') return tickCell()
    return el('span', 'cell-tag', statusWord(status))
  }

  const renderPhoneGroups = () => {
    const host = document.getElementById('plan-groups')
    if (!host || !plansData) return
    host.replaceChildren()
    const plan = plansData.plans.find((p) => p.key === planOn) || plansData.plans[0]
    plansData.groups.forEach((group) => {
      const rows = groupRows(group)
      const have = rows.filter((f) => cellStatus(f, plan.key) === 'built').length
      const open = phoneOpen.has(group.key)
      const box = el('div', 'pg')
      const btn = el('button', 'pg-btn')
      btn.type = 'button'
      btn.id = 'pg-btn-' + group.key
      btn.setAttribute('aria-expanded', String(open))
      btn.setAttribute('aria-controls', 'pg-list-' + group.key)
      const ico = el('span', 'ico')
      ico.appendChild(icon(group.icon))
      btn.appendChild(ico)
      btn.appendChild(el('span', 'group-name', pick(group.label)))
      const partly = rows.filter((f) => cellStatus(f, plan.key) === 'partly').length
      btn.appendChild(el('span', 'group-count', partly ? t('grp_of_partly', { n: have, m: rows.length, p: partly }) : t('grp_of', { n: have, m: rows.length })))
      const chev = el('span', 'chev')
      chev.appendChild(icon('chevD'))
      btn.appendChild(chev)
      btn.addEventListener('click', () => {
        if (phoneOpen.has(group.key)) phoneOpen.delete(group.key); else phoneOpen.add(group.key)
        renderPhoneGroups()
        const again = document.getElementById('pg-btn-' + group.key)
        if (again) again.focus()
      })
      box.appendChild(btn)
      if (open) {
        const list = el('ul', 'pg-list')
        list.id = 'pg-list-' + group.key
        list.setAttribute('aria-labelledby', btn.id)
        rows.forEach((f) => {
          const status = cellStatus(f, plan.key)
          const row = el('li', 'pg-row')
          const name = el('span', 'feature-name', pick(f.label))
          if (f.note) withNote(name, pick(f.label) + '. ' + pick(f.note))
          row.appendChild(name)
          const mark = phoneMark(status)
          row.appendChild(mark)
          row.setAttribute('aria-label', pick(f.label) + ': ' + (status === 'no' ? t('not_included') : statusWord(status)) + (f.note && status !== 'built' ? '. ' + pick(f.note) : ''))
          list.appendChild(row)
        })
        box.appendChild(list)
      }
      host.appendChild(box)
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
      th.setAttribute('data-plan', plan.key)
      th.scope = 'col'
      head.appendChild(th)
    })
    const thead = el('thead')
    thead.appendChild(head)
    host.appendChild(thead)

    if (plansData.sizes.length) {
      const tbody = el('tbody')
      const label = el('tr', 'group')
      const gh = el('th', null, t('sizes_h'))
      gh.scope = 'rowgroup'
      gh.colSpan = plansData.plans.length + 1
      label.appendChild(gh)
      tbody.appendChild(label)
      plansData.sizes.forEach((size) => {
        const row = el('tr')
        row.appendChild(labelCell(pick(size.label), size.note ? pick(size.note) : null))
        plansData.plans.forEach((p) => {
          const td = el('td', 'cell cell-size', pick(size.values[p.key]))
          td.setAttribute('data-plan', p.key)
          row.appendChild(td)
        })
        tbody.appendChild(row)
      })
      host.appendChild(tbody)
    }

    plansData.groups.forEach((group) => {
      const rows = groupRows(group)
      const tbody = el('tbody')
      tbody.setAttribute('data-group', group.key)
      if (closedGroups.has(group.key)) tbody.setAttribute('data-closed', '')
      const label = el('tr', 'group-row')
      const gh = el('th')
      gh.scope = 'rowgroup'
      gh.colSpan = plansData.plans.length + 1
      const btn = el('button', 'group-toggle')
      btn.type = 'button'
      btn.setAttribute('aria-expanded', String(!closedGroups.has(group.key)))
      const ico = el('span', 'ico')
      ico.appendChild(icon(group.icon))
      btn.appendChild(ico)
      btn.appendChild(el('span', 'group-name', pick(group.label)))
      btn.appendChild(el('span', 'group-count', groupCountWord(rows.length)))
      const chev = el('span', 'chev')
      chev.appendChild(icon('chevD'))
      btn.appendChild(chev)
      btn.addEventListener('click', () => {
        const closed = !closedGroups.has(group.key)
        if (closed) closedGroups.add(group.key); else closedGroups.delete(group.key)
        tbody.toggleAttribute('data-closed', closed)
        btn.setAttribute('aria-expanded', String(!closed))
      })
      gh.appendChild(btn)
      label.appendChild(gh)
      tbody.appendChild(label)
      rows.forEach((feature) => {
        const row = el('tr')
        row.appendChild(labelCell(pick(feature.label), feature.note ? pick(feature.note) : null))
        plansData.plans.forEach((p) => {
          const status = cellStatus(feature, p.key)
          const td = el('td', 'cell')
          td.setAttribute('data-plan', p.key)
          if (status === 'no') {
            td.textContent = '\u2013'
            td.setAttribute('aria-label', t('not_included'))
            td.classList.add('no')
          } else if (status === 'planned' || status === 'partly') {
            td.setAttribute('aria-label', statusWord(status) + (feature.note ? '. ' + pick(feature.note) : ''))
            const wrap = el('span', 'cell-wrap')
            const mark = el('span', 'cell-mark')
            mark.appendChild(markFor(status))
            wrap.appendChild(mark)
            wrap.appendChild(el('span', 'cell-tag', statusWord(status)))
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
    paintPlanOn()
  }

  const renderPlannedNote = () => {
    const note = document.getElementById('planned-note')
    if (!note) return
    note.replaceChildren()
    ;[['built', t('leg_included')], ['partly', t('leg_partly')], ['planned', t('leg_coming')], ['no', t('leg_no')]].forEach(([status, word]) => {
      if (status !== 'built' && status !== 'no' && !plansData.features.some((f) => f.status === status && (status !== 'planned' || plansData.show_planned))) return
      const item = el('li', 'legend-item')
      const mark = el('span', 'legend-mark')
      if (status === 'no') mark.textContent = '\u2013'
      else mark.appendChild(markFor(status))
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
    'Passwords are stored only as one-way codes',
    'Shop addresses use HTTPS',
    'Rejecting or removing a device',
    'Each shop has its own copy',
    'An administrator can take a backup by hand',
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
  const narrowQuery = window.matchMedia('(max-width: 899px)')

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
      g.claims.forEach((c) => {
        const row = el('details', 'claim')
        const sum = el('summary')
        sum.appendChild(el('span', 'claim-do', pick(c.claim)))
        const tag = el('span', 'how-tag')
        tag.appendChild(el('span', null, t('s_how')))
        tag.appendChild(icon('chevD'))
        sum.appendChild(tag)
        row.appendChild(sum)
        row.appendChild(el('p', 'how-text', pick(c.how)))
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
    if (about.role) who.appendChild(el('p', 'about-role', pick(about.role)))
    id.appendChild(who)
    left.appendChild(id)
    const right = el('div')
    if (about.bio) right.appendChild(el('p', null, pick(about.bio)))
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
    if (about.bio || (about.projects && about.projects.length) || about.first_client) card.appendChild(right)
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
    const track = document.getElementById('does') || document.querySelector('.try-track')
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

  const paintLang = () => {
    const other = lang === 'en' ? 'km' : 'en'
    document.querySelectorAll('[data-lang-toggle]').forEach((b) => {
      b.setAttribute('aria-label', t('lang_aria'))
      const long = b.querySelector('.lang-long')
      const short = b.querySelector('.lang-short')
      if (long) { long.textContent = t('lang_other'); long.setAttribute('lang', other) }
      if (short) { short.textContent = t('lang_short'); short.setAttribute('lang', other) }
    })
  }

  const menuState = () => {
    const btn = document.getElementById('menu-btn')
    const panel = document.getElementById('menu-panel')
    return { btn, panel }
  }

  const paintMenu = () => {
    const { btn, panel } = menuState()
    if (!btn || !panel) return
    const open = !panel.hidden
    btn.replaceChildren(icon(open ? 'close' : 'menu'))
    btn.setAttribute('aria-label', open ? t('menu_close') : t('menu_open'))
    btn.setAttribute('aria-expanded', String(open))
  }

  const setMenu = (open) => {
    const { panel } = menuState()
    if (!panel) return
    panel.hidden = !open
    paintMenu()
  }

  const initMenu = () => {
    const { btn, panel } = menuState()
    if (!btn || !panel) return
    btn.addEventListener('click', () => {
      setMenu(panel.hidden)
      if (!panel.hidden) { const first = panel.querySelector('a:not([hidden])'); if (first) first.focus() }
    })
    panel.addEventListener('click', (e) => { if (e.target.closest && e.target.closest('a')) setMenu(false) })
    document.addEventListener('pointerdown', (e) => { if (!panel.hidden && !panel.contains(e.target) && !btn.contains(e.target)) setMenu(false) })
    document.addEventListener('keydown', (e) => {
      if (panel.hidden) return
      if (e.key === 'Escape') { setMenu(false); btn.focus(); return }
      if (e.key !== 'Tab') return
      const items = [btn].concat(Array.from(panel.querySelectorAll('a, button, input')).filter((a) => !a.hidden && !a.closest('[hidden]')))
      const at = items.indexOf(document.activeElement)
      const next = e.shiftKey ? (at <= 0 ? items.length - 1 : at - 1) : (at === items.length - 1 ? 0 : at + 1)
      e.preventDefault()
      items[next].focus()
    })
    const wide = window.matchMedia('(min-width: 920px)')
    if (wide.addEventListener) wide.addEventListener('change', (e) => { if (e.matches) setMenu(false) })
    paintMenu()
  }

  const signin = () => ({
    box: document.getElementById('signin-box'),
    input: document.getElementById('signin-input'),
    opens: document.getElementById('signin-opens'),
    open: document.getElementById('signin-open'),
    forget: document.getElementById('signin-forget'),
    triggers: Array.from(document.querySelectorAll('[data-signin]'))
  })

  const shopFromInput = () => parseShopAddress(signin().input.value)

  const paintSignin = (showError) => {
    const s = signin()
    const url = shopFromInput()
    s.opens.textContent = url ? t('si_opens', { url: url.replace(/\/$/, '') }) : (showError ? t('si_error') : '')
    s.opens.classList.toggle('bad', !url && !!showError)
    let saved = null
    try { saved = localStorage.getItem(SHOP_KEY) } catch (e) { saved = null }
    s.forget.hidden = !saved
  }

  const goShop = () => {
    const url = shopFromInput()
    if (!url) { paintSignin(true); signin().input.focus(); return }
    try { localStorage.setItem(SHOP_KEY, new URL(url).hostname) } catch (e) { /* storage blocked: the address is not kept */ }
    window.location.href = url
  }

  const initSignin = () => {
    const s = signin()
    if (!s.box || !s.input) return
    const narrow = window.matchMedia('(max-width: 919px)')
    let from = null
    const place = (trigger) => {
      const slot = narrow.matches ? document.querySelector('.signin-slot') : null
      if (slot) slot.appendChild(s.box)
      else document.querySelector('.top').appendChild(s.box)
      s.box.classList.toggle('in-menu', !!slot)
      from = narrow.matches ? document.querySelector('.signin-item') : document.querySelector('.bar-signin')
      if (trigger && !narrow.matches) from = trigger
    }
    const close = (back) => {
      s.box.hidden = true
      s.triggers.forEach((b) => b.setAttribute('aria-expanded', 'false'))
      if (back && from) from.focus()
    }
    const open = (trigger) => {
      place(trigger)
      let saved = null
      try { saved = localStorage.getItem(SHOP_KEY) } catch (e) { saved = null }
      s.input.value = saved && parseShopAddress(saved) ? saved : ''
      s.box.hidden = false
      s.triggers.forEach((b) => b.setAttribute('aria-expanded', 'true'))
      paintSignin(false)
      s.input.focus()
    }
    s.triggers.forEach((b) => b.addEventListener('click', () => { if (s.box.hidden) open(b); else close(true) }))
    s.input.addEventListener('input', () => paintSignin(false))
    s.input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); goShop() } })
    s.open.addEventListener('click', goShop)
    s.forget.addEventListener('click', () => {
      try { localStorage.removeItem(SHOP_KEY) } catch (e) { /* storage blocked: nothing was kept */ }
      s.input.value = ''
      paintSignin(false)
      s.input.focus()
    })
    s.box.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(true) } })
    document.addEventListener('pointerdown', (e) => {
      if (s.box.hidden || s.box.contains(e.target) || s.triggers.some((b) => b.contains(e.target))) return
      const opener = from
      close(false)
      setTimeout(() => {
        if (document.activeElement && document.activeElement !== document.body) return
        const back = opener && opener.getClientRects().length ? opener : document.getElementById('menu-btn')
        if (back) back.focus()
      }, 0)
    })
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !s.box.hidden) close(true) })
    if (narrow.addEventListener) narrow.addEventListener('change', () => { if (!s.box.hidden) close(false) })
  }

  const initCreate = () => {
    const box = document.getElementById('create-box')
    const close = document.getElementById('create-close')
    if (!box || !close) return
    const triggers = Array.from(document.querySelectorAll('[data-create]'))
    let from = null
    const hide = (back) => {
      box.hidden = true
      triggers.forEach((b) => b.setAttribute('aria-expanded', 'false'))
      if (!back) return
      const target = from && from.getClientRects().length ? from : document.getElementById('menu-btn')
      if (target) target.focus()
    }
    const show = (trigger) => {
      from = trigger
      if (trigger.closest('.menu-panel')) setMenu(false)
      box.hidden = false
      triggers.forEach((b) => b.setAttribute('aria-expanded', 'true'))
      close.focus()
    }
    triggers.forEach((b) => b.addEventListener('click', () => { if (box.hidden) show(b); else hide(true) }))
    close.addEventListener('click', () => hide(true))
    box.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); hide(true) }
      if (e.key === 'Tab') { e.preventDefault(); close.focus() }
    })
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !box.hidden) hide(true) })
    document.addEventListener('pointerdown', (e) => {
      if (box.hidden || box.contains(e.target) || triggers.some((b) => b.contains(e.target))) return
      hide(false)
      setTimeout(() => {
        if (document.activeElement && document.activeElement !== document.body) return
        const back = from && from.getClientRects().length ? from : document.getElementById('menu-btn')
        if (back) back.focus()
      }, 0)
    })
  }

  const initDoes = () => {
    document.querySelectorAll('[data-demo-area]').forEach((a) => {
      a.addEventListener('click', (e) => {
        if (!window.BOSDemo) return
        e.preventDefault()
        window.BOSDemo.select(a.getAttribute('data-demo-area'))
        if (window.matchMedia('(min-width: 1100px) and (min-height: 640px)').matches) return
        const sec = document.getElementById('try')
        const margin = parseFloat(getComputedStyle(sec).scrollMarginTop) || 0
        window.scrollTo({ top: Math.max(0, Math.round(sec.getBoundingClientRect().top + window.scrollY - margin)), left: 0, behavior: 'instant' })
      })
    })
  }

  const renderMarket = () => {
    document.querySelectorAll('[data-market]').forEach((n) => n.remove())
    const url = safeUrl(plansData && plansData.links && plansData.links.marketplace)
    if (!url) return
    const link = () => {
      const a = el('a', null, t('nav_market'))
      a.href = url
      a.setAttribute('data-i18n', 'nav_market')
      return a
    }
    const nav = document.querySelector('.nav')
    if (nav) { const a = link(); a.setAttribute('data-market', ''); nav.appendChild(a) }
    const menu = document.querySelector('.menu-list')
    const slot = document.querySelector('.menu-list .signin-slot')
    if (menu && slot) { const li = el('li'); li.setAttribute('data-market', ''); li.appendChild(link()); menu.insertBefore(li, slot) }
    const foot = document.querySelector('.foot-col:not([data-contact]) ul:not([data-policies])')
    if (foot) { const li = el('li'); li.setAttribute('data-market', ''); li.appendChild(link()); foot.appendChild(li) }
  }

  const renderBar = () => {
    renderMarket()
    document.querySelectorAll('[data-policies]').forEach((list) => {
      list.querySelectorAll('[data-terms]').forEach((n) => n.remove())
      if (!plansData || plansData.product.terms_ready !== true) return
      const li = el('li')
      li.setAttribute('data-terms', '')
      const a = el('a', null, t('foot_terms'))
      a.href = 'terms.html'
      li.appendChild(a)
      list.appendChild(li)
    })
  }

  const renderPlans = () => {
    if (!plansData) return
    renderNames()
    renderBar()
    renderPlanRow()
    renderPlanCards()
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
    paintLang()
    paintMenu()
    if (document.getElementById('signin-opens')) paintSignin(false)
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
    try { localStorage.removeItem('bos-site-theme') } catch (e) { /* storage blocked: nothing was kept */ }
    lang = detectLang()
    injectIcons()
    document.querySelectorAll('[data-lang-toggle]').forEach((b) => {
      b.addEventListener('click', () => setLang(lang === 'en' ? 'km' : 'en'))
    })
    applyText()
    initMenu()
    initSignin()
    initCreate()
    initDoes()
    initPill()
    initReveal()
    initTips()
    buildRail()
    window.addEventListener('bos-ready', () => { buildRail(); markClamps() })
    window.addEventListener('bos-area', (e) => { areaId = e.detail.id; paintRail(); queueScroll() })
    window.addEventListener('scroll', queueScroll, { passive: true })
    window.addEventListener('resize', () => { syncHead(); queueScroll(); markClamps() })
    syncHead()
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { syncHead(); queueScroll(); markClamps() })
    const json = (r) => { if (!r.ok) throw new Error('plans'); return r.json() }
    Promise.all([fetch(asset('site-info.json')).then(json), fetch(asset('plans.json')).then(json)])
      .then(([info, plans]) => { plansData = Object.assign({}, info, plans); applyText(); renderPlans() })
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
