'use strict'

;(function (root) {
  const { h, ic, art, seg, reduced, popover, foldRow, closeMenu } = root.BOSUI
  const core = root.BOSCore
  const screens = root.BOSScreens

  const AREAS = [
    { id: 'till', icon: 'pos', loy: true, acts: ['find', 'qty', 'customer', 'discount', 'complete'] },
    { id: 'receipts', icon: 'receipt', acts: ['lang', 'size', 'print'] },
    { id: 'count', icon: 'clip', pro: true, acts: ['type', 'match', 'submit', 'waiting'] },
    { id: 'reports', icon: 'cash', acts: ['range', 'overview', 'receipts', 'methods'] },
    { id: 'customers', icon: 'users', loy: true, acts: ['search', 'open', 'add'] },
    { id: 'backup', icon: 'save', tag: 'backup_pro', acts: ['make', 'check', 'drive', 'restore'] }
  ]
  const NAV = [['dashboard', 'dash', 'dashboard'], ['notes', 'pencil', null], ['web_editor', 'bag', null], ['promotions', 'dash', null], ['pos', 'pos', 'till'], ['products', 'box', 'products'], ['inventory', 'cliplist', 'count'], ['branches', 'building', null], ['sales', 'cash', 'sales'], ['contacts', 'contact', 'customers'], ['review', 'clip', null], ['receipt_settings', 'receiptd', 'receiptsettings'], ['library', 'folderopen', null]]
  const EXTRA = ['dashboard', 'products', 'sales']
  const AREA_OF = { receiptsettings: 'receipts' }
  const PHONE_TITLE = { receiptsettings: 'receipt_settings', till: 'pos', receipts: 'pos', count: 'inventory', reports: 'reports', customers: 'customers', dashboard: 'dashboard', products: 'products', sales: 'sales', backup: 'ac_settings' }
  const DEFAULT_SHOW = { name: true, address: true, phone: true, email: false, tax: true, number: true, date: true, cashier: true, payment: true, rate: true, cname: true, cphone: true, caddress: true, membership: true, dl_contact: true, dl_dname: true, dl_dphone: true, dl_addr: true, dl_fee: true, it_sku: false, it_qty: true, it_price: true, it_khr: false, it_disc: true, it_sep: true, subtotal: true, discount: true, tt_dkhr: false, tt_mem: true, tt_mkhr: false, tt_points: true, tt_tax: true, tt_deliv: true, tt_dvkhr: false, tkhr: true, tt_paid: true, tt_change: true }
  const defaultTpl = () => ({ order: ['header', 'order_info', 'customer', 'delivery', 'items', 'subtotal', 'discount', 'tax', 'delivery_fee', 'total', 'payment', 'change', 'footer'], compact: false, abaName: '', abaNumber: '', abaImg: '', note: 'none', font: 'monospace', size: 12, contrast: 'normal', align: 'center', hsep: '=', fsep: '-', isep: '-', header: '', footer: '', dfooter: '', dvPos: 'totals', discPos: 'before_tax', qr: { on: false, portal: true, url: '', label: '', social: false, links: [] }, dark: false, paper: '80', margins: { top: '0', bottom: '0', left: '0', right: '0' } })
  const hereItem = (screen) => (screen === 'reports' ? 'sales' : screen === 'receipts' ? 'till' : screen)
  const PIN_QUERY = '(min-width: 1100px) and (min-height: 640px)'
  const WIDE_QUERY = '(min-width: 1100px)'
  const STRETCH = AREAS.map((a, i) => (i ? 0.4 : 0.9))
  const LAYOUT_W = 1000
  const LAYOUT_H = 650
  const MIN_SCALE = 0.6
  const SCROLLBAR = 10

  const mount = document.getElementById('demo')
  if (!mount) return

  const DEVICE_KEY = 'bos-demo-device'
  const chosenDevice = () => {
    try {
      const v = window.sessionStorage.getItem(DEVICE_KEY)
      return v === 'computer' || v === 'phone' ? v : null
    } catch (e) { return null }
  }
  const rememberDevice = (v) => { try { window.sessionStorage.setItem(DEVICE_KEY, v) } catch (e) { /* storage blocked: the choice lasts for this page */ } }

  const state = {
    lang: document.documentElement.lang === 'km' ? 'km' : 'en',
    area: 'till',
    screen: 'till',
    device: chosenDevice() || (window.matchMedia('(min-width: 1100px)').matches ? 'computer' : 'phone'),
    hints: false,
    till: { cart: [], customer: null, discount: { type: 'usd', value: '' }, phoneTab: 'products', search: '', custQ: '', custShow: true, loyalty: true, pays: [{ method: 'cash', usd: null, khr: '' }], chg: { usd: '', khr: '' } },
    receipt: { id: null, lang: 'en', show: Object.assign({}, DEFAULT_SHOW), tpl: defaultTpl() },
    rsOpen: {},
    count: { tab: 'all', entries: {}, waiting: {}, q: '', pop: null, cat: 'all', view: 'inv', sf: 'all', sw: false, sm: false, cols: { barcode: true, category: true, price: true } },
    reports: { range: 'today', view: 'overview' },
    customers: { q: '', open: null, sort: 'desc', group: 'date', year: 'all', month: 'all', gender: 'all', hist: core.histNew(), recs: [], tab: 'dir', ic: 'all', ist: 'all' },
    dash: { range: 'week' },
    products: { q: '' },
    shown: {},
    sales: [],
    added: [],
    gone: []
  }

  let data = null
  let today = null
  let current = null
  let stage = null
  let token = 0
  let toastTimer = 0
  let hintEl = null
  let lastIdx = 0
  let opener = null
  let playing = false
  let playUndo = null
  let playingKey = null

  const lang = () => (document.documentElement.lang === 'km' ? 'km' : 'en')
  const raw = (key, l) => { const s = data.strings[key]; if (!s) throw new Error('demo string ' + key); return s[l || lang()] }
  const T = (key, vars) => {
    let text = raw(key)
    if (vars) Object.keys(vars).forEach((k) => { text = text.replace('{' + k + '}', vars[k]) })
    return text
  }
  const sleep = (ms) => new Promise((resolve, reject) => {
    const mine = token
    window.setTimeout(() => (mine === token ? resolve() : reject(new Error('cancel'))), reduced() ? 0 : ms)
  })

  const allSales = () => state.sales
  const customersEvery = () => state.added.concat(data.customers)
  const customersAll = () => customersEvery().filter((c) => state.gone.indexOf(c.id) === -1)
  const customerById = (id) => customersEvery().find((c) => c.id === id)
  const stockOf = (pid) => core.stockNow(data.products.find((p) => p.id === pid), state.sales)

  const el = {}

  const sprite = () => {
    const defs = data.products.map((p) => '<linearGradient id="g-' + p.id + '" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="' + p.art.bg[0] + '"/><stop offset="1" stop-color="' + p.art.bg[1] + '"/></linearGradient>').join('')
    const symbols = data.products.map((p) => '<symbol id="art-' + p.id + '" viewBox="0 0 600 600"><rect width="600" height="600" fill="url(#g-' + p.id + ')"/><ellipse cx="300" cy="500" rx="170" ry="22" fill="#000" opacity="0.12"/>' + p.art.body + '</symbol>').join('')
    const holder = document.createElement('div')
    holder.innerHTML = '<svg width="0" height="0" aria-hidden="true" focusable="false"><defs>' + defs + '</defs>' + symbols + '</svg>'
    holder.firstChild.style.position = 'absolute'
    document.body.prepend(holder.firstChild)
  }

  const ringTo = (target) => {
    const k = el.scale || 1
    const sr = el.screen.getBoundingClientRect()
    const r = target.getBoundingClientRect()
    const ring = el.ring
    const sheet = el.screen.querySelector('.modal-back')
    if (sheet && !sheet.contains(target)) { ringOff(); return }
    const place = () => {
      ring.style.left = ((r.left - sr.left) / k - 5) + 'px'
      ring.style.top = ((r.top - sr.top) / k - 5) + 'px'
      ring.style.width = (r.width / k + 10) + 'px'
      ring.style.height = (r.height / k + 10) + 'px'
    }
    if (!ring.classList.contains('on')) {
      ring.classList.add('jump')
      place()
      void ring.offsetWidth
      ring.classList.remove('jump')
    }
    place()
    ring.classList.add('on')
  }
  const ringOff = () => { if (el.ring) el.ring.classList.remove('on') }

  const toast = (key, prefix) => {
    el.toast.textContent = (prefix ? prefix + ': ' : '') + T(key)
    el.toast.classList.add('on')
    window.clearTimeout(toastTimer)
    toastTimer = window.setTimeout(() => el.toast.classList.remove('on'), 2200)
  }

  let lastFocus = null
  document.addEventListener('focusin', (e) => { if (el.screen && el.screen.contains(e.target) && !e.target.closest('.modal-back')) lastFocus = e.target })
  const closeModal = (silent) => {
    const m = el.screen.querySelector('.modal-back')
    const wasReceipt = !!(m && m.classList.contains('rc-back'))
    if (m) m.remove()
    if (m && !silent) {
      const back = [opener, lastFocus].find((n) => n && n !== document.body && document.contains(n)) || el.screen.querySelector('.tile')
      if (back) back.focus({ preventScroll: true })
    }
    opener = null
    if (wasReceipt && !silent && state.screen === 'receipts') {
      go('till', { keepPlay: true }).then(() => {
        const t = el.screen.querySelector('.tile')
        if (t && (!document.activeElement || document.activeElement === document.body)) t.focus({ preventScroll: true })
      })
    }
  }
  const modal = (spec) => {
    closeModal()
    ringOff()
    opener = document.activeElement
    let box
    if (spec.raw) {
      box = spec.raw
      box.classList.add('modal', 'modal-raw')
      box.setAttribute('role', 'dialog')
      box.setAttribute('aria-modal', 'true')
      box.setAttribute('aria-label', spec.label || '')
    } else {
      const title = h('h4', { id: 'demo-modal-title' }, spec.title)
      box = h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'demo-modal-title' }, title, spec.body,
        h('div', { class: 'modal-actions' }, spec.actions.map((a) => h('button', { type: 'button', class: a.primary ? 'btn-blue' : 'btn-line', data: { act: a.act }, on: { click: () => { const res = a.run ? a.run() : undefined; if (res === false) return; closeModal() } } }, a.label))))
    }
    const back = h('div', { class: 'modal-back ' + (spec.cls || ''), on: { pointerdown: (e) => { if (e.target === back) closeModal() } } }, box)
    back.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); closeModal(); return }
      if (e.key !== 'Tab') return
      const f = Array.from(box.querySelectorAll('button, input, select')).filter((n) => !n.disabled && !n.hidden)
      if (!f.length) return
      const first = f[0]
      const last = f[f.length - 1]
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus({ preventScroll: true }) } else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus({ preventScroll: true }) }
    })
    el.screen.append(back)
    if (!reduced() && !document.hidden) {
      back.classList.add('anim')
      window.setTimeout(() => back.classList.remove('anim'), 250)
    }
    centerFrame()
    ;(spec.focus || box.querySelector('button.btn-blue') || box.querySelector('button')).focus({ preventScroll: true })
  }

  const fly = (from, pid, target) => {
    if (reduced() || document.hidden || !from || !target) { if (current && current.bump) current.bump(); return }
    const a = from.getBoundingClientRect()
    const b = target.getBoundingClientRect()
    if (!a.width || !b.width) return
    const dot = h('div', { class: 'fly', 'aria-hidden': 'true' }, art(pid))
    document.body.append(dot)
    const x0 = a.left + a.width / 2 - 22
    const y0 = a.top + a.height / 2 - 22
    const x1 = b.left + b.width / 2 - 22
    const y1 = b.top + b.height / 2 - 22
    const anim = dot.animate([{ transform: 'translate(' + x0 + 'px,' + y0 + 'px) scale(1)', opacity: 1 }, { transform: 'translate(' + x1 + 'px,' + y1 + 'px) scale(0.35)', opacity: 0.5 }], { duration: 240, easing: 'ease-in', fill: 'forwards' })
    let gone = false
    const done = () => { if (gone) return; gone = true; dot.remove(); if (current && current.bump) current.bump() }
    anim.onfinish = done
    anim.oncancel = done
    window.setTimeout(done, 320)
  }

  const headOffset = () => {
    const bar = document.querySelector('header.top')
    const pin = document.getElementById('here')
    let off = bar ? bar.getBoundingClientRect().bottom : 0
    if (pin && getComputedStyle(pin).position === 'sticky') off = Math.max(off, pin.getBoundingClientRect().bottom)
    return Math.max(0, off)
  }

  const pinned = () => window.matchMedia(PIN_QUERY).matches
  const geometry = () => {
    const top = parseFloat(getComputedStyle(el.sticky).top) || 0
    const start = el.track.getBoundingClientRect().top + window.scrollY - top
    const vh = window.innerHeight
    const marks = []
    let acc = 0
    STRETCH.forEach((k) => { marks.push(start + acc); acc += k * vh })
    return { start, marks, end: start + acc }
  }
  const idxAt = (y) => { const g = geometry(); let idx = 0; g.marks.forEach((m, i) => { if (y >= m) idx = i }); return idx }
  const areaIdx = (id) => AREAS.findIndex((a) => a.id === id)
  const jumpTo = (idx) => {
    const g = geometry()
    window.scrollTo({ top: Math.max(0, Math.round(g.marks[idx] + 0.2 * STRETCH[idx] * window.innerHeight)), left: 0, behavior: 'instant' })
    lastIdx = idxAt(window.scrollY)
  }
  const insideStretch = (idx) => {
    const g = geometry()
    const y = window.scrollY
    return y >= g.marks[idx] && y < (idx + 1 < g.marks.length ? g.marks[idx + 1] : g.end)
  }
  const onTrackScroll = () => {
    if (!pinned()) return
    const idx = idxAt(window.scrollY)
    if (idx === lastIdx) return
    lastIdx = idx
    const id = AREAS[idx].id
    newChoice()
    if (state.area === id && state.screen === id) return
    // An area not downloaded yet waits until the visitor stays on it, so scrolling past loads nothing.
    if (screens[id]) go(id)
    else restTimer = window.setTimeout(() => go(id), 180)
  }

  const settleStage = () => {
    if (!el.stageBox) return
    const bar = el.stageBox.querySelector('.stage-head')
    const off = headOffset()
    if (bar.getBoundingClientRect().top >= off - 2) return
    if (pinned()) { jumpTo(areaIdx(state.area)); return }
    const top = el.stageBox.getBoundingClientRect().top + window.scrollY - off - 8
    window.scrollTo({ top: Math.max(0, top), behavior: reduced() ? 'auto' : 'smooth' })
  }

  const uniqueReceipt = (ymd, time) => {
    const base = core.stamp(ymd, time)
    const taken = state.sales.map((s) => s.receipt)
    let no = base
    let n = 1
    while (taken.indexOf(no) !== -1) { n += 1; no = base + '-' + n }
    return no
  }

  const finish = (status, method) => {
    const st = state.till
    const now = Date.now()
    const pp = core.phnomPenh(now)
    const day = core.shopDay(now)
    const sec = pp.getUTCHours() * 3600 + pp.getUTCMinutes() * 60 + pp.getUTCSeconds()
    const time = core.pad(Math.floor(sec / 3600)) + ':' + core.pad(Math.floor(sec % 3600 / 60)) + ':' + core.pad(sec % 60)
    const t = core.cartTotals(st.cart, st.discount, data.products)
    const tn = core.tenderOf(st.pays, t.total)
    const typed = st.chg.usd !== '' || st.chg.khr !== ''
    const chg = tn.covers ? { usd: typed ? core.toCents(st.chg.usd) : tn.chg, khr: typed ? Number(st.chg.khr || 0) : tn.chgKhr } : { usd: 0, khr: 0 }
    const methods = st.pays.map((p) => p.method).filter((m, i, a) => a.indexOf(m) === i)
    const sale = {
      id: 'new' + state.sales.length, ago: 0, ymd: day.today, time, receipt: uniqueReceipt(day.today, time),
      cust: st.customer, lines: st.cart.map((l) => (l.price != null ? [l.pid, l.qty, core.lineOffCents(l, data.products), l.price] : [l.pid, l.qty, core.lineOffCents(l, data.products)])), disc: t.off ? { type: st.discount.type, value: st.discount.value, mem: st.discount.mem || 0 } : null,
      method, methods, pay: { usd: tn.usd, khr: tn.khr }, chg, status, gross: t.gross, off: t.off, mem: t.mem, units: st.units || 0, fee: t.fee, dv: st.discount.dv && st.discount.dv.on ? { rider: st.discount.dv.rider, by: st.discount.dv.by } : null, total: t.total, own: true
    }
    state.sales.push(sale)
    const cu = st.customer ? customerById(st.customer) : null
    if (cu) {
      cu.points = core.pointsAfterSale(cu.points, st.units || 0, t.total, st.loyalty && status !== 'notpaid')
    }
    st.units = 0
    st.cart = []
    st.discount = { type: 'usd', value: '' }
    st.customer = null
    st.custQ = ''
    st.pays = [{ method: 'cash', usd: null, khr: '' }]
    st.chg = { usd: '', khr: '' }
    state.receipt.id = sale.receipt
    go('receipts', { keepPlay: true })
    settleStage()
  }

  const record = () => {
    const st = state.till
    if (!st.cart.length) { toast('add_first'); return }
    if (st.cart.some((l) => l.qty > stockOf(l.pid))) { toast('not_enough_stock'); return }
    const t = core.cartTotals(st.cart, st.discount, data.products)
    const covers = core.tenderOf(st.pays, t.total).covers
    const card = (act, label, desc, ok, why, run) => h('button', { type: 'button', class: 'rec-card', disabled: !ok, data: { act }, on: { click: run } },
      h('strong', null, label), h('small', null, ok ? desc : why))
    const box = h('div', { class: 'rec2' },
      h('div', { class: 'rec-head' }, h('strong', null, T('record_sale_as')), h('button', { type: 'button', class: 'link-grey', data: { act: 'record-cancel' }, on: { click: () => closeModal() } }, T('close'))),
      h('p', { class: 'rec-desc' }, T('status_choose')),
      card('rec-completed', T('completed'), T('status_done_desc'), covers, T('status_short'), () => { closeModal(); finish('completed', st.pays[0].method) }),
      card('rec-notpaid', T('not_paid'), T('status_unpaid_desc'), !covers, T('status_paid_resolved'), () => { closeModal(); finish('notpaid', st.pays[0].method) }),
      card('rec-delivery', T('awaiting_delivery'), T('status_deliv_desc'), covers, T('status_short'), () => { closeModal(); finish('delivery', st.pays[0].method) }))
    modal({ raw: box, label: T('record_sale_as'), cls: 'rec-back', focus: box.querySelector('button.rec-card:not([disabled])') || box.querySelector('button') })
  }

  const addCustomer = (name, phone) => {
    const n = data.customers.length + state.added.length + 1
    const c = { id: 'x' + n, name, member: 'MB-' + String(n).padStart(5, '0'), phone: phone || '\u2013', points: 0 }
    state.added.unshift(c)
    core.histPush(state.customers.hist, { kind: 'add', cid: c.id, name })
    return c
  }
  const stampNow = () => { const p = core.phnomPenh(Date.now()); return core.fmtDate(core.shopDay(Date.now()).today) + ' ' + core.pad(p.getUTCHours()) + ':' + core.pad(p.getUTCMinutes()) }
  const custSnap = (c) => ({ name: c.name, phone: c.phone, email: c.email || '', gender: c.gender || '' })
  const logEdit = (c, before) => {
    const after = custSnap(c)
    const changed = Object.keys(after).filter((f) => before[f] !== after[f])
    changed.forEach((f) => state.customers.recs.push({ cid: c.id, field: f, from: before[f], to: after[f], when: stampNow() }))
    if (changed.length) core.histPush(state.customers.hist, { kind: 'edit', cid: c.id, name: after.name, before, after })
  }

  const makeCtx = () => ({
    S: state, data, core, T, raw, phone: state.device === 'phone', lang: lang(), today,
    stock: stockOf, toast, go: (a) => go(a), changed, record, modal, closeModal, fly, addCustomer, snap: custSnap, logEdit, stamp: stampNow,
    customers: customersAll, customer: customerById, forget: (id) => { if (state.gone.indexOf(id) === -1) state.gone.push(id) }, unforget: (id) => { const i = state.gone.indexOf(id); if (i !== -1) state.gone.splice(i, 1) }, sales: allSales
  })

  const goPage = (label, area, close, back) => {
    if (close) close()
    // A download may end long after the press: focus the visitor has since put elsewhere stays.
    const refocus = () => { const t = back ? document.querySelector('.stage ' + back) : null; if (t && (!document.activeElement || document.activeElement === document.body)) t.focus({ preventScroll: true }) }
    if (!area) { toast('msg_page', T(label)); refocus() }
    else if (area !== hereItem(state.screen)) { go(area).then(refocus); settleStage() }
    else refocus()
  }

  const acctMenu = (close) => [
    h('button', { type: 'button', class: 'popm-item prof', 'aria-label': T('ac_profile'), data: { act: 'acct-profile' }, on: { click: () => { close(); toast('msg_profile') } } }, h('span', { class: 'avatar sm' }, 'D'), h('span', { class: 'grow' }, h('strong', null, data.cashier), h('small', null, T('admin')))),
    h('button', { type: 'button', class: 'popm-item', data: { act: 'acct-settings' }, on: { click: () => goPage('ac_settings', 'backup', close, '[data-act^="acct-"][aria-haspopup]') } }, ic('gear'), ' ', T('ac_settings')),
    h('button', { type: 'button', class: 'popm-item', data: { act: 'acct-receipt' }, on: { click: () => goPage('receipt_settings', 'receiptsettings', close, '[data-act^="acct-"][aria-haspopup]') } }, ic('receipt'), ' ', T('receipt_settings')),
    h('button', { type: 'button', class: 'popm-item tone-blue', data: { act: 'acct-update' }, on: { click: () => { close(); toast('msg_update') } } }, ic('rotate'), ' ', T('ac_update')),
    h('button', { type: 'button', class: 'popm-item tone-red', data: { act: 'acct-logout' }, on: { click: () => { close(); toast('msg_logout') } } }, ic('logout'), ' ', T('ac_logout'))]
  const bellMenu = () => popover(h('button', { type: 'button', class: 'ibtn flat', 'aria-label': T('bell'), data: { act: 'bell' } }, ic('bell')), () => [h('strong', null, T('notifications')), h('p', { class: 'popm-p' }, T('notification_all_clear'))], 'bellm')

  const sidebar = (ctx) => {
    const other = () => { const b = document.querySelector('.bar [data-lang-toggle]'); if (b) b.click() }
    return h('nav', { class: 'app-side', 'aria-label': T('menu') },
      h('div', { class: 'side-top' },
        popover(h('button', { type: 'button', class: 'avatar avatar-btn', 'aria-label': T('admin'), data: { act: 'acct-top' } }, 'D'), acctMenu, 'acct'),
        h('span', { class: 'grow' }),
        bellMenu(),
        h('button', { type: 'button', class: 'ibtn flat globe', 'aria-label': T('language'), on: { click: other } }, ic('globe'), h('b', null, lang() === 'km' ? 'KM' : 'EN'))),
      h('ul', { class: 'side-list' }, NAV.map(([label, icon, area]) => h('li', null, h('button', { type: 'button', class: 'side-item', 'aria-current': area && area === hereItem(state.screen) ? 'page' : null, data: { go: area }, on: { click: () => goPage(label, area) } }, ic(icon), h('span', null, T(label)))))),
      popover(h('button', { type: 'button', class: 'side-user', 'aria-label': T('admin'), data: { act: 'acct-side' } }, h('span', { class: 'avatar sm' }, 'D'), h('span', { class: 'grow' }, h('strong', null, data.cashier), h('small', null, T('admin'))), ic('chevU')), acctMenu, 'acct above-acct'))
  }

  const phoneHeader = () => h('header', { class: 'ph-top' },
    popover(h('button', { type: 'button', class: 'ibtn flat', 'aria-label': T('back'), data: { act: 'ph-pages' } }, ic('chevL')), (close) => [h('ul', { class: 'side-list' }, NAV.map(([label, icon, area]) => h('li', null, h('button', { type: 'button', class: 'side-item', 'aria-current': area && area === hereItem(state.screen) ? 'page' : null, data: { go: area }, on: { click: () => goPage(label, area, close, '[data-act="ph-pages"]') } }, ic(icon), h('span', null, T(label))))))], 'ph-pages'),
    h('strong', { class: 'ph-title' }, T(PHONE_TITLE[state.screen])),
    h('span', { class: 'grow' }),
    bellMenu(),
    h('button', { type: 'button', class: 'ibtn flat globe', 'aria-label': T('language'), on: { click: () => { const b = document.querySelector('.bar [data-lang-toggle]'); if (b) b.click() } } }, ic('globe'), h('b', null, lang() === 'km' ? 'KM' : 'EN')),
    popover(h('button', { type: 'button', class: 'avatar sm avatar-btn', 'aria-label': T('admin'), data: { act: 'acct-top' } }, 'D'), acctMenu, 'acct'))

  const fit = (again) => {
    const wrap = el.devWrap
    const box = el.devBox
    const pan = el.devPan
    const dev = el.device
    if (!wrap || !box) return
    if (state.device !== 'computer') {
      wrap.style.height = ''
      pan.style.cssText = ''
      dev.style.cssText = ''
      wrap.dataset.pan = '0'
      el.scale = 1
      return
    }
    wrap.style.height = ''
    const bw = box.clientWidth || wrap.clientWidth
    if (!bw) return
    const s = Math.min(1, Math.max(MIN_SCALE, bw / LAYOUT_W))
    const panning = LAYOUT_W * s > bw + 1
    const bar = panning ? SCROLLBAR : 0
    let lh = LAYOUT_H
    if (pinned()) {
      const bh = wrap.clientHeight - bar
      lh = Math.max(380, Math.round(bh / s))
    } else {
      wrap.style.height = Math.round(LAYOUT_H * s + bar) + 'px'
    }
    el.scale = s
    el.layoutH = lh
    pan.style.width = Math.round(LAYOUT_W * s) + 'px'
    pan.style.height = Math.round(lh * s) + 'px'
    dev.style.width = LAYOUT_W + 'px'
    dev.style.height = lh + 'px'
    dev.style.transform = 'scale(' + s + ')'
    wrap.dataset.pan = panning ? '1' : '0'
    paintFade()
    if (!again && pinned() && panning !== el.wasPanning) { el.wasPanning = panning; fit(true) }
    el.wasPanning = panning
  }

  const paintFade = () => {
    const box = el.devBox
    if (!box || !el.devWrap) return
    const more = box.scrollWidth - box.clientWidth - box.scrollLeft > 2
    el.devWrap.dataset.more = more && el.devWrap.dataset.pan === '1' ? '1' : '0'
  }

  const centerFrame = () => {
    const box = el.devBox
    if (!box || state.device !== 'computer' || el.devWrap.dataset.pan !== '1') return
    glide(box, (box.scrollWidth - box.clientWidth) / 2, true)
  }

  const render = () => {
    closeModal(true)
    el.holder.replaceChildren()
    const ctx = makeCtx()
    const app = h('div', { class: 'app ' + (ctx.phone ? 'app-phone' : 'app-desk'), lang: lang() })
    const body = h('div', { class: ctx.phone ? 'ph-body' : 'app-main' })
    if (ctx.phone) app.append(phoneHeader(), body)
    else app.append(sidebar(ctx), body)
    el.holder.append(app)
    current = screens[state.screen](ctx, body)
    fit()
    afterPaint()
  }

  const changed = () => {
    if (!current) return
    const a = document.activeElement
    const act = a && a !== document.body && a.dataset && el.screen.contains(a) ? a.dataset.act : null
    current.refresh()
    afterPaint()
    if (act && (!document.activeElement || document.activeElement === document.body)) {
      const n = el.screen.querySelector('[data-act="' + act + '"]') || (act.indexOf('order-close-') === 0 ? el.screen.querySelector('.order-chip[aria-pressed="true"]') : null)
      if (n && !n.disabled) n.focus({ preventScroll: true })
    }
  }

  const afterPaint = () => {
    const side = el.holder.querySelector('.app-side')
    if (side) side.querySelectorAll('.side-item').forEach((b) => { if (b.dataset.go) b.setAttribute('aria-current', b.dataset.go === hereItem(state.screen) ? 'page' : 'false'); else b.removeAttribute('aria-current') })
    hideBubble()
    el.screen.querySelectorAll('[data-receipt]').forEach((r) => { if (!r.querySelector('button.rowbtn')) r.setAttribute('tabindex', '0'); r.setAttribute('title', T('receipt')) })
    el.screen.querySelectorAll('.fold').forEach((f) => f.fit())
    paintMarks()
  }

  // Areas past the first load come as packs, downloaded when a visitor first opens one.
  const PACKS = { shop: ['backup'] }
  const loading = {}
  let moreCss = null
  let goNo = 0
  let restTimer = 0
  const tagIn = (parent, tag, props) => new Promise((resolve, reject) => {
    const n = h(tag, Object.assign({ on: { load: resolve, error: () => { n.remove(); reject(new Error(tag)) } } }, props))
    parent.append(n)
  })
  const need = (screen) => {
    const pack = Object.keys(PACKS).find((k) => PACKS[k].includes(screen))
    if (!pack) return Promise.reject(new Error(screen))
    if (!loading[pack]) {
      moreCss = moreCss || tagIn(document.head, 'link', { rel: 'stylesheet', href: 'demo-more.css' }).catch((e) => { moreCss = null; throw e })
      const file = 'demo-' + pack + '.json'
      const words = fetch(file).then((r) => { if (!r.ok) throw new Error(pack); return r.json() })
      loading[pack] = Promise.all([words, moreCss])
        .then(([d]) => { Object.assign(data.strings, d.strings); (data.packs || (data.packs = {}))[pack] = d.rows; return tagIn(document.body, 'script', { src: 'demo-' + pack + '.js' }) })
        .catch((e) => { loading[pack] = null; throw e })
    }
    // Every caller asks for its own screen; a script that lacks it is downloaded again next time.
    return loading[pack].then(() => { if (!screens[screen]) { loading[pack] = null; throw new Error(screen) } })
  }

  const show = (area) => {
    const same = area === state.screen
    const extra = EXTRA.includes(area)
    if (!extra) state.area = AREA_OF[area] || area
    state.screen = area
    paintAreas()
    if (!same) { window.clearTimeout(toastTimer); el.toast.classList.remove('on') }
    if (same) { render(); return Promise.resolve() }
    el.holder.classList.add('leaving')
    return new Promise((resolve) => {
      window.setTimeout(() => {
        render()
        el.holder.classList.remove('leaving')
        if (!extra) window.dispatchEvent(new CustomEvent('bos-area', { detail: { id: AREA_OF[area] || area } }))
        resolve()
      }, reduced() ? 0 : 110)
    })
  }

  // The button of an area still downloading says so: in the row of areas, on its "..." when folded away, and
  // in the page's side list, which takes the row's place on wide screens.
  let busyBtns = []
  const busy = (area) => {
    busyBtns.forEach((b) => b.removeAttribute('aria-busy'))
    busyBtns = []
    if (!area) return
    const own = el.areaRow.button(area)
    busyBtns = [own && own.isConnected ? own : el.areaRow.querySelector('.fold-more'), ...document.querySelectorAll('.rail-sub [data-area="' + area + '"]')].filter(Boolean)
    busyBtns.forEach((b) => b.setAttribute('aria-busy', 'true'))
  }
  // Every choice makes an older one stale, whether its download or its scroll timer is still pending.
  const newChoice = () => {
    busy(null)
    window.clearTimeout(restTimer)
    return (goNo += 1)
  }

  // The old screen stays until the new one is here; only the newest choice is shown.
  const go = (area, opts) => {
    if (!opts || !opts.keepPlay) cancelPlay()
    const no = newChoice()
    if (screens[area]) return show(area)
    busy(area)
    return need(area).then(() => {
      if (no !== goNo) return undefined
      busy(null)
      return show(area)
    }, () => {
      if (no !== goNo) return
      busy(null)
      toast('load_failed')
    })
  }

  const bubbleFor = (target) => {
    if (!target || !target.dataset.hint) return
    hintEl = target
    const b = el.bubble
    b.firstChild.textContent = T(target.dataset.hint)
    b.hidden = false
    const k = el.scale || 1
    const sr = el.screen.getBoundingClientRect()
    const r = target.getBoundingClientRect()
    b.style.left = '0px'
    b.style.top = '0px'
    const bw = b.offsetWidth
    const bh = b.offsetHeight
    const cx = (r.left + r.width / 2 - sr.left) / k
    let left = Math.min(Math.max(6, cx - bw / 2), sr.width / k - bw - 6)
    let top = (r.top - sr.top) / k - bh - 10
    let below = false
    if (top < 6) { top = (r.bottom - sr.top) / k + 10; below = true }
    b.style.left = left + 'px'
    b.style.top = top + 'px'
    b.classList.toggle('below', below)
    b.style.setProperty('--ax', Math.min(Math.max(14, cx - left), bw - 14) + 'px')
    target.setAttribute('aria-describedby', 'demo-bubble')
  }
  const hideBubble = () => {
    if (!el.bubble) return
    el.bubble.hidden = true
    if (hintEl) hintEl.removeAttribute('aria-describedby')
    hintEl = null
  }

  const textRects = () => {
    const out = []
    const walker = document.createTreeWalker(el.holder, NodeFilter.SHOW_TEXT)
    const range = document.createRange()
    while (walker.nextNode()) {
      const n = walker.currentNode
      if (!n.nodeValue.trim()) continue
      range.selectNodeContents(n)
      Array.from(range.getClientRects()).forEach((q) => { if (q.width > 0 && q.height > 0) out.push(q) })
    }
    return out
  }

  const paintMarks = () => {
    el.marks.replaceChildren()
    if (!state.hints) return
    const k = el.scale || 1
    const sr = el.screen.getBoundingClientRect()
    const texts = textRects()
    const boxes = []
    const S = 22
    const free = (x, y) => {
      if (x < 2 || y < 2 || x > sr.width / k - S - 2 || y > sr.height / k - S - 2) return false
      const L = x * k + sr.left
      const T0 = y * k + sr.top
      const hit = (q) => L < q.right && L + S * k > q.left && T0 < q.bottom && T0 + S * k > q.top
      if (texts.some(hit)) return false
      return !boxes.some((b) => x < b[0] + S && x + S > b[0] && y < b[1] + S && y + S > b[1])
    }
    el.screen.querySelectorAll('.app [data-hint]').forEach((t) => {
      const r = t.getBoundingClientRect()
      if (!r.width || !r.height || r.bottom < sr.top || r.top > sr.bottom || r.right < sr.left || r.left > sr.right) return
      const x0 = (r.left - sr.left) / k
      const y0 = (r.top - sr.top) / k
      const rw = r.width / k
      const rh = r.height / k
      const mid = y0 + (rh - S) / 2
      const spots = [[x0 - S - 2, mid], [x0, y0 - S - 2], [x0, y0 + rh + 2], [x0 + rw + 2, mid], [x0 + rw - S, y0 - S - 2], [x0 + rw - S, y0 + rh + 2], [x0 - S - 2, y0 - S - 2], [x0 + rw + 2, y0 - S - 2], [x0 - S - 2, y0 + rh + 2], [x0 - S / 2, y0 - S / 2], [x0 + rw - S / 2, y0 - S / 2], [x0 + 4, mid], [x0 + rw - S - 4, mid]]
      const at = spots.find((p) => free(p[0], p[1]))
      if (!at) return
      boxes.push(at)
      const m = h('button', { type: 'button', class: 'hmark', 'aria-label': T(t.dataset.hint), on: { click: (e) => { e.stopPropagation(); if (hintEl === t) hideBubble(); else bubbleFor(t) } } }, '?')
      m.style.left = at[0] + 'px'
      m.style.top = at[1] + 'px'
      el.marks.append(m)
    })
  }

  // Moves the sideways frame like a hand would. It stops when the visitor moves the frame, the play is
  // cancelled or a newer move starts. A cancelled play gets the same error as from the other waits.
  // keep: the move is not part of a play, so a cancel does not stop it.
  const GLIDE_MS = 260
  let glideNo = 0
  const glide = (box, to, keep) => {
    const no = (glideNo += 1)
    const mine = token
    const from = box.scrollLeft
    const end = Math.max(0, Math.min(to, box.scrollWidth - box.clientWidth))
    const place = (x) => { box.scrollLeft = x; paintFade() }
    if (reduced() || document.hidden || Math.abs(end - from) < 2) { place(end); return Promise.resolve() }
    return new Promise((resolve, reject) => {
      const t0 = performance.now()
      let last = from
      let over = false
      const cancelled = () => !keep && mine !== token
      const stop = () => { over = true; if (cancelled()) reject(new Error('cancel')); else resolve() }
      const step = (now) => {
        if (over) return
        if (no !== glideNo || cancelled() || Math.abs(box.scrollLeft - last) > 2) { stop(); return }
        const k = Math.max(0, Math.min(1, (now - t0) / GLIDE_MS))
        place(from + (end - from) * (1 - Math.pow(1 - k, 3)))
        last = box.scrollLeft
        if (k < 1) window.requestAnimationFrame(step)
        else stop()
      }
      window.requestAnimationFrame(step)
      // A hidden tab gets no frames.
      window.setTimeout(() => { if (!over) { if (no === glideNo && !cancelled()) place(end); stop() } }, GLIDE_MS + 140)
    })
  }

  const reveal = (target) => {
    let a = target.parentElement
    while (a && a !== el.screen) {
      const cs = getComputedStyle(a)
      if (/(auto|scroll)/.test(cs.overflowY) && a.scrollHeight > a.clientHeight + 1) {
        const ar = a.getBoundingClientRect()
        const tr = target.getBoundingClientRect()
        const k = el.scale || 1
        // At once: the ring is measured right after.
        if (tr.top < ar.top || tr.bottom > ar.bottom) a.scrollTo({ top: a.scrollTop + (tr.top - ar.top - ar.height / 3) / k, behavior: 'auto' })
      }
      if (/(auto|scroll)/.test(cs.overflowX) && a.scrollWidth > a.clientWidth + 1) {
        const ar = a.getBoundingClientRect()
        const tr = target.getBoundingClientRect()
        const k2 = el.scale || 1
        if (tr.left < ar.left || tr.right > ar.right) a.scrollTo({ left: a.scrollLeft + (tr.left - ar.left) / k2 - 20, behavior: 'auto' })
      }
      a = a.parentElement
    }
    // In Computer view on a narrow window the frame itself pans sideways, outside the screen.
    const box = el.devBox
    if (box && box.scrollWidth > box.clientWidth + 1) {
      const br = box.getBoundingClientRect()
      const tr = target.getBoundingClientRect()
      // The right margin also clears the 34 px fade over that edge.
      const from = br.left + 12
      const to = br.right - 34
      let by = 0
      if (tr.width > to - from) by = tr.left + tr.width / 2 - br.left - br.width / 2
      else if (tr.left < from) by = tr.left - from
      else if (tr.right > to) by = tr.right - to
      return by ? glide(box, box.scrollLeft + by) : Promise.resolve()
    }
    return Promise.resolve()
  }

  // The next frame after a scroll, when the target is where it will stay. The timer covers a hidden tab.
  const settle = () => {
    const mine = token
    return new Promise((resolve, reject) => {
      const done = () => (mine === token ? resolve() : reject(new Error('cancel')))
      window.requestAnimationFrame(done)
      window.setTimeout(done, 100)
    })
  }

  // A folded "Watch it" button is not in the page, so it is remembered.
  const unmarkPlaying = () => {
    if (el.playingBtn) el.playingBtn.classList.remove('playing')
    el.playingBtn = null
  }
  const cancelPlay = (e) => {
    // A play may have left "..." open. A pointer press inside that menu is the visitor's own, so it stays;
    // a key closes it, and Escape or Tab get the "..." button back.
    const wrap = e && e.target && e.target.closest ? e.target.closest('.popw') : null
    const byKey = !!(e && e.type === 'keydown')
    if (playing && (!wrap || byKey)) {
      closeMenu()
      const back = wrap && (e.key === 'Escape' || e.key === 'Tab') ? wrap.querySelector('[aria-haspopup]') : null
      if (back) back.focus({ preventScroll: true })
    }
    playing = false
    playingKey = null
    token += 1
    ringOff()
    unmarkPlaying()
  }

  const ops = {
    // go() does not watch for a cancel, and a wait started after it would take the new token.
    go: async (a) => {
      if (state.screen === a) return
      const mine = token
      await go(a, { keepPlay: true })
      // A screen that did not download ends the play as a cancel does.
      if (mine !== token || state.screen !== a) throw new Error('cancel')
      await sleep(250)
    },
    wait: (ms) => sleep(ms),
    find: async (sel) => {
      for (let i = 0; i < 6; i += 1) {
        const n = el.screen.querySelector(sel)
        if (n && !n.closest('[hidden]')) return n
        await sleep(60)
      }
      throw new Error('missing ' + sel)
    },
    tab: async (name) => {
      if (state.device !== 'phone' || state.screen !== 'till' || state.till.phoneTab === name) return
      await ops.tap('[data-act=tab-' + name + ']')
    },
    tap: async (sel) => {
      const act = sel.match(/^\[data-act=([\w-]+)\]$/)
      const fold = act && !el.screen.querySelector(sel) ? el.screen.querySelector('.fold[data-fold~="' + act[1] + '"]') : null
      if (fold) await ops.tap('[data-act=' + fold.querySelector('.fold-more').dataset.act + ']')
      const n = await ops.find(sel)
      await reveal(n)
      await settle()
      await sleep(120)
      ringTo(n)
      await sleep(520)
      n.click()
      const sheet = el.screen.querySelector('.modal-back')
      if (sheet && !sheet.contains(n)) ringOff()
      await sleep(320)
    },
    type: async (sel, text) => {
      const n = await ops.find(sel)
      await reveal(n)
      await settle()
      ringTo(n)
      await sleep(420)
      n.focus({ preventScroll: true })
      n.value = ''
      n.dispatchEvent(new Event('input', { bubbles: true }))
      for (const ch of text) {
        n.value += ch
        n.dispatchEvent(new Event('input', { bubbles: true }))
        await sleep(100)
      }
      await sleep(260)
    },
    clear: async (sel) => {
      const n = await ops.find(sel)
      if (!n.value) return
      await reveal(n)
      await settle()
      ringTo(n)
      await sleep(300)
      n.value = ''
      n.dispatchEvent(new Event('input', { bubbles: true }))
      await sleep(180)
    },
    inCart: (pid) => state.till.cart.some((l) => l.pid === pid),
    counted: () => Object.keys(state.count.entries).length
  }

  const addProduct = async (pid) => { await ops.tap('[data-act=tile-' + pid + ']'); await ops.tap('[data-act=sheet-lot-open]'); await ops.tap('[data-act=sheet-lot]'); await ops.tap('[data-act=sheet-add]'); await sleep(200) }
  const fillCart = async () => {
    await ops.tab('products')
    for (const pid of ['rose-serum', 'mint-balm', 'oat-soap']) if (!ops.inCart(pid)) await addProduct(pid)
  }
  const fillCount = async () => {
    await ops.tap('[data-act=ctab-all]')
    if (!state.count.entries['herbal-shampoo']) { await ops.type('[data-act=cnt-herbal-shampoo]', '16') }
    if (!state.count.entries['clay-mask']) { await ops.type('[data-act=cnt-clay-mask]', '498') }
  }

  const PLAYS = {
    till_find: async () => { await ops.go('till'); await ops.tab('products'); await ops.type('[data-act=search]', 'rose'); await addProduct('rose-serum'); await ops.clear('[data-act=search]'); await addProduct('mint-balm') },
    till_qty: async () => { await ops.go('till'); await ops.tab('products'); if (!ops.inCart('rose-serum')) await addProduct('rose-serum'); await ops.tab('cart'); await ops.tap('[data-act=qty-plus-rose-serum]'); await ops.tap('[data-act=qty-plus-rose-serum]'); await ops.tap('[data-act=qty-minus-rose-serum]') },
    till_customer: async () => { await ops.go('till'); await ops.tab('cart'); await ops.type('[data-act=cust-search]', 'sre'); await ops.tap('[data-act=cust-c1]') },
    till_discount: async () => { await ops.go('till'); await fillCart(); await ops.tab('cart'); await ops.tap('[data-act=disc-pct]'); await ops.type('[data-act=disc-input]', '10') },
    till_complete: async () => { await ops.go('till'); await fillCart(); await ops.tab('cart'); if (!state.till.customer) { await ops.type('[data-act=cust-search]', 'sre'); await ops.tap('[data-act=cust-c1]') } await ops.tap('[data-act=complete]'); await ops.tap('[data-act=rec-completed]'); await sleep(500) },
    receipts_lang: async () => { await ops.go('receipts'); await ops.tap('[data-act=rc-km]'); await sleep(500); await ops.tap('[data-act=rc-both]'); await sleep(500); await ops.tap('[data-act=rc-en]') },
    receipts_size: async () => { const before = Object.assign({}, state.receipt.show); playUndo = () => { state.receipt.show = before }; ;['date', 'rate', 'cphone'].forEach((k) => { state.receipt.show[k] = true }); await ops.go('receiptsettings'); changed(); for (const k of ['date', 'rate', 'cphone']) await ops.tap('[data-act=sw-' + k + ']') },
    receipts_print: async () => { await ops.go('receipts'); await ops.tap('[data-act=rc-print]') },
    count_type: async () => { await ops.go('count'); await fillCount() },
    count_match: async () => { await ops.go('count'); await ops.tap('[data-act=ctab-all]'); await ops.tap('[data-act=st-oat-soap]'); await ops.tap('[data-act=match-oat-soap]') },
    count_submit: async () => { await ops.go('count'); if (!ops.counted()) await fillCount(); await ops.tap('[data-act=submit]'); await ops.tap('[data-act=review-submit]') },
    count_waiting: async () => { await ops.go('count'); if (!Object.keys(state.count.waiting).length) { if (!ops.counted()) await fillCount(); await ops.tap('[data-act=submit]'); await ops.tap('[data-act=review-submit]') } await ops.tap('[data-act=ctab-wait]') },
    backup_make: async () => { await ops.go('backup'); await ops.tap('[data-act=bk-export]'); await ops.tap('[data-act=bk-create]'); await ops.wait(1600) },
    backup_check: async () => { await ops.go('backup'); await ops.tap('[data-act=bk-doctor]'); await ops.tap('[data-act=bk-run]'); await ops.wait(1000) },
    backup_drive: async () => { await ops.go('backup'); await ops.tap('[data-act=bk-drive]'); if (!(state.backup && state.backup.drive)) await ops.tap('[data-act=bk-connect]'); await ops.tap('[data-act=bk-sync]') },
    backup_restore: async () => { await ops.go('backup'); await ops.tap('[data-act=bk-restore]'); await ops.tap('[data-act=bk-restore-go]') },
    reports_range: async () => { await ops.go('reports'); await ops.tap('[data-act=range-week]'); await ops.tap('[data-act=show]'); await sleep(400); await ops.tap('[data-act=range-month30]'); await ops.tap('[data-act=show]') },
    reports_overview: async () => { await ops.go('reports'); await ops.tap('[data-act=range-today]'); await ops.tap('[data-act=show]'); await ops.tap('[data-act=view-overview]') },
    reports_receipts: async () => { await ops.go('reports'); await ops.tap('[data-act=view-receipts]') },
    reports_methods: async () => { await ops.go('reports'); await ops.tap('[data-act=view-methods]') },
    customers_search: async () => { await ops.go('customers'); await ops.type('[data-act=cu-search]', 'sre') },
    customers_open: async () => { await ops.go('customers'); await ops.clear('[data-act=cu-search]'); await ops.tap('[data-act=cu-c1]'); await sleep(500); await ops.tap('[data-act=cd-purchases]') },
    customers_add: async () => { await ops.go('customers'); await ops.tap('[data-act=add-customer]'); await ops.type('[data-act=add-name]', 'Kunthea Pich'); await ops.tap('[data-act=add-save]') }
  }

  const ensureStageVisible = (area) => {
    if (pinned()) {
      const idx = areaIdx(area)
      if (!insideStretch(idx)) jumpTo(idx)
      return sleep(60)
    }
    const r = el.stageBox.getBoundingClientRect()
    const off = headOffset()
    if (r.top < off - 4 || r.bottom > window.innerHeight + 4) {
      const top = r.top + window.scrollY - off - 8
      window.scrollTo({ top: Math.max(0, top), behavior: reduced() ? 'auto' : 'smooth' })
      return sleep(reduced() ? 0 : 500)
    }
    return Promise.resolve()
  }

  const play = async (area, act, button) => {
    cancelPlay()
    // A play on the shown screen never calls go, so it makes the older choice stale itself.
    newChoice()
    const mine = token
    playing = true
    playingKey = area + '_' + act
    el.playingBtn = button
    button.classList.add('playing')
    try {
      // The receipt size play opens its own screen.
      const opens = !(area === 'receipts' && act === 'size')
      if (opens && state.screen !== area) await go(area, { keepPlay: true })
      // A screen that did not download ends the play here.
      if (mine !== token || (opens && state.screen !== area)) throw new Error('cancel')
      await ensureStageVisible(area)
      await PLAYS[area + '_' + act]()
    } catch (e) {
      if (e && e.message !== 'cancel') console.warn(e.message)
    } finally {
      if (playUndo) { const undo = playUndo; playUndo = null; undo(); changed() }
      if (mine === token) { ringOff(); playingKey = null; unmarkPlaying(); playing = false }
    }
  }

  const areaById = (id) => AREAS.find((a) => a.id === id)

  const headKey = () => (EXTRA.includes(state.screen) ? 'x-' + state.screen : state.area)
  const buildHeadExtra = () => {
    const NAVI = NAV.find((n) => n[2] === state.screen)
    el.headIco.replaceChildren(ic(NAVI ? NAVI[1] : 'dash'))
    el.headName.textContent = T(PHONE_TITLE[state.screen])
    el.headLine.textContent = T('msg_head_screen')
    el.sideLine.textContent = T('msg_head_screen')
    el.headPill.hidden = true
    el.pillRow.hidden = true
    el.acts.replaceChildren()
    el.builtFor = headKey()
  }

  // Wide screens have room for every "Watch it" button; narrower ones fold them into "...".
  const buildActs = (a) => {
    const wide = window.matchMedia(WIDE_QUERY).matches
    const label = (act) => T('p_' + a.id + '_' + act)
    el.acts.classList.toggle('folds', !wide)
    if (wide) {
      el.acts.replaceChildren(...a.acts.map((act) => h('button', { type: 'button', class: 'opt act', data: { play: a.id + '_' + act }, on: { click: (e) => play(a.id, act, e.currentTarget) } }, ic('play'), h('span', { 'data-clamp': '' }, label(act)))))
    } else {
      const now = a.acts.find((act) => playingKey === a.id + '_' + act)
      const row = foldRow({ label: T('a_' + a.id), more: T('more_actions'), onText: T('fold_on'), act: 'play', btn: 'opt', fill: true, current: now || null,
        items: a.acts.map((act) => ({ v: act, text: label(act), icon: 'play', act: 'play-' + act, data: { play: a.id + '_' + act }, run: () => { row.paint(act); play(a.id, act, row.button(act)) } })) })
      el.acts.replaceChildren(row)
    }
    const on = el.acts.querySelector('[data-play="' + playingKey + '"]')
    if (on) { on.classList.add('playing'); el.playingBtn = on }
  }

  const buildHead = () => {
    if (EXTRA.includes(state.screen)) { buildHeadExtra(); return }
    const a = areaById(state.area)
    el.headIco.replaceChildren(ic(a.icon))
    el.headName.textContent = T('a_' + a.id)
    el.headLine.textContent = T('l_' + a.id)
    el.sideLine.textContent = T('l_' + a.id)
    const tagKey = a.tag || (a.pro ? 'from_pro' : 'loyalty_pro')
    const tagged = !!(a.tag || a.pro || a.loy)
    el.headPill.hidden = !tagged
    el.headPill.setAttribute('title', T(tagKey))
    el.headPill.setAttribute('aria-label', T(tagKey))
    el.headPill.firstChild.textContent = T(tagKey)
    el.headPill.lastChild.textContent = tagKey.endsWith('_max') ? 'Max' : 'Pro'
    el.pillRow.hidden = !tagged
    el.pillRow.firstChild.textContent = T(tagKey)
    buildActs(a)
    el.headLine.setAttribute('data-clamp', '')
    el.sideLine.setAttribute('data-clamp', '')
    el.builtFor = a.id
    if (window.BOSTip) window.BOSTip.mark()
  }

  const paintAreas = () => {
    if (el.builtFor !== headKey()) buildHead()
    el.areaRow.paint(EXTRA.includes(state.screen) ? null : state.area)
  }

  const buildAreas = () => {
    el.areaRow = foldRow({ label: T('areas_label'), more: T('more_actions'), onText: T('fold_on'), act: 'area', btn: 'opt', fill: true, moreW: 44, current: state.area, onPick: (id) => select(id, { scroll: false }),
      items: AREAS.map((a) => ({ v: a.id, text: T('t_' + a.id), icon: a.icon, act: 'area-' + a.id, data: { area: a.id } })) })
    el.tabs.replaceChildren(el.areaRow)
    buildHead()
    paintAreas()
  }

  const select = (area, opts) => {
    if (opts && opts.scroll && pinned()) jumpTo(areaIdx(area))
    if (area !== state.screen) return go(area)
    // The screen already shown is chosen again: one still downloading is no longer wanted.
    newChoice()
    return Promise.resolve()
  }

  const deviceLabel = (btn, icon, text) => { btn.replaceChildren(ic(icon), h('span', { class: 'opt-text' }, text)); btn.setAttribute('aria-label', text) }

  const paintDeviceLabels = () => {
    const [c, p] = el.devices.querySelectorAll('button')
    deviceLabel(c, 'monitor', T('view_computer'))
    deviceLabel(p, 'phone', T('view_phone'))
  }

  const buildStage = () => {
    const devices = seg([['computer', T('view_computer'), 'dev-computer'], ['phone', T('view_phone'), 'dev-phone']], state.device, (v) => { state.device = v; rememberDevice(v); paintDevice(); render() }, T('view_label'), 'devices')
    el.devices = devices
    paintDeviceLabels()
    el.holder = h('div', { class: 'holder' })
    el.ring = h('div', { class: 'ring', 'aria-hidden': 'true' })
    el.bubble = h('div', { class: 'bubble', id: 'demo-bubble', role: 'tooltip', hidden: true }, h('span'), h('i'))
    el.marks = h('div', { class: 'marks' })
    el.toast = h('div', { class: 'toast', role: 'status', 'aria-live': 'polite' })
    el.layer = h('div', { class: 'layer' }, el.ring, el.marks, el.bubble)
    el.screen = h('div', { class: 'screen' }, el.holder, el.layer, el.toast)
    const bar = state.device === 'computer' ? h('div', { class: 'frame-bar', 'aria-hidden': 'true' }, h('i'), h('i'), h('i')) : h('div', { class: 'notch', 'aria-hidden': 'true' })
    el.deviceTop = bar
    el.device = h('div', { class: 'device' }, bar, el.screen)
    el.devPan = h('div', { class: 'dev-pan' }, el.device)
    el.devBox = h('div', { class: 'dev-box', tabindex: '-1' }, el.devPan)
    el.devFade = h('i', { class: 'dev-fade', 'aria-hidden': 'true' })
    el.devWrap = h('div', { class: 'dev-wrap', 'data-pan': '0', 'data-more': '0' }, el.devBox, el.devFade)
    el.devBox.addEventListener('scroll', paintFade, { passive: true })
    el.hintBtn = h('button', { type: 'button', class: 'btn btn-quiet btn-icon hint-toggle', 'aria-pressed': 'false', 'aria-label': T('hints_toggle'), title: T('hints_toggle'), data: { act: 'hints' }, on: { click: () => { state.hints = !state.hints; el.hintBtn.setAttribute('aria-pressed', String(state.hints)); hideBubble(); paintMarks() } } }, ic('help'))
    el.headIco = h('span', { class: 'stage-ico', 'aria-hidden': 'true' })
    el.headName = h('h3', { class: 'stage-name' })
    el.headLine = h('p', { class: 'stage-line' })
    el.headPill = h('span', { class: 'pill', hidden: true }, h('span', { class: 'long' }), h('span', { class: 'short' }, 'Pro'))
    el.pillRow = h('p', { class: 'stage-pillrow', hidden: true }, h('span', { class: 'pill' }))
    el.sideLine = h('p', { class: 'stage-side-line' })
    el.acts = h('div', { class: 'stage-acts', role: 'group' })
    el.note = h('p', { class: 'stage-note' }, h('i', { 'aria-hidden': 'true' }), h('span', null, T('demo_tag')))
    el.stageBox = h('div', { class: 'stage', 'data-device': state.device },
      h('div', { class: 'stage-head' }, el.headIco, el.headName, el.headLine, el.headPill, h('div', { class: 'stage-tools' }, devices, el.hintBtn)),
      el.pillRow,
      h('div', { class: 'stage-main' }, h('div', { class: 'stage-side' }, el.sideLine, el.acts), el.devWrap),
      el.note)

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented || !el.screen.querySelector('.modal-back')) return
      const t = e.target
      if (el.screen.contains(t)) return
      if (t && t.matches && t.matches('input, textarea, select, [contenteditable]')) return
      closeModal()
    })
    const openReceipt = (row) => {
      const id = row.getAttribute('data-receipt')
      if (!id || row.closest('.rc-back')) return
      state.receipt.id = id
      go('receipts')
    }
    el.screen.addEventListener('click', (e) => { const row = e.target.closest ? e.target.closest('[data-receipt]') : null; if (row && !e.target.closest('button, a, input, select')) openReceipt(row) })
    el.screen.addEventListener('keydown', (e) => { if (e.key !== 'Enter' || !e.target.matches || !e.target.matches('[data-receipt]')) return; openReceipt(e.target) })
    el.screen.addEventListener('pointerover', (e) => { if (e.pointerType === 'mouse') { const t = e.target.closest ? e.target.closest('[data-hint]') : null; if (t && t !== hintEl) bubbleFor(t) } })
    el.screen.addEventListener('pointerout', (e) => { if (e.pointerType === 'mouse' && hintEl && !(e.relatedTarget && hintEl.contains(e.relatedTarget))) hideBubble() })
    el.screen.addEventListener('focusin', (e) => { const t = e.target.closest ? e.target.closest('[data-hint]') : null; if (t && t.matches(':focus-visible')) bubbleFor(t) })
    el.screen.addEventListener('focusout', () => hideBubble())
    el.screen.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideBubble() })
    el.screen.addEventListener('pointerdown', (e) => { cancelPlay(e); if (state.hints) hideBubble() }, true)
    ;['wheel', 'touchstart', 'touchmove', 'pointerdown', 'keydown', 'mousedown'].forEach((ev) => document.addEventListener(ev, (e) => { if (e.isTrusted && token > 0 && playing) cancelPlay(e) }, { capture: true, passive: true }))
    el.screen.addEventListener('scroll', () => { hideBubble(); paintMarks() }, true)
    el.screen.addEventListener('animationend', () => { if (state.hints) paintMarks() }, true)
    const stillIfHidden = () => el.stageBox.classList.toggle('still', document.hidden)
    document.addEventListener('visibilitychange', stillIfHidden)
    stillIfHidden()
    const refit = () => { fit(); mount.querySelectorAll('.fold').forEach((f) => f.fit()); paintMarks() }
    window.matchMedia(WIDE_QUERY).addEventListener('change', () => { el.builtFor = null; paintAreas() })
    window.addEventListener('resize', refit)
    window.addEventListener('orientationchange', () => window.setTimeout(refit, 60))
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(refit)
    if ('ResizeObserver' in window) new ResizeObserver(refit).observe(el.devWrap)
  }

  const paintDevice = () => {
    el.stageBox.dataset.device = state.device
    if (el.grid) el.grid.dataset.device = state.device
    el.devices.paint(state.device)
    const bar = state.device === 'computer' ? h('div', { class: 'frame-bar', 'aria-hidden': 'true' }, h('i'), h('i'), h('i')) : h('div', { class: 'notch', 'aria-hidden': 'true' })
    el.deviceTop.replaceWith(bar)
    el.deviceTop = bar
    fit()
  }

  let yAtToggle = null
  document.addEventListener('click', (e) => {
    if (e.target.closest && e.target.closest('[data-lang-toggle]')) yAtToggle = window.scrollY
  }, true)

  const retext = () => {
    const keepY = yAtToggle
    yAtToggle = null
    window.clearTimeout(toastTimer)
    el.toast.classList.remove('on')
    el.note.lastChild.textContent = T('demo_tag')
    el.hintBtn.setAttribute('aria-label', T('hints_toggle'))
    el.hintBtn.setAttribute('title', T('hints_toggle'))
    el.devices.setAttribute('aria-label', T('view_label'))
    paintDeviceLabels()
    el.builtFor = null
    buildAreas()
    render()
    if (keepY != null) {
      const back = () => { if (Math.abs(window.scrollY - keepY) > 2) window.scrollTo({ top: keepY, left: 0, behavior: 'instant' }) }
      back()
      window.requestAnimationFrame(() => { back(); window.setTimeout(back, 120) })
    }
  }

  const init = () => {
    sprite()
    const day = core.shopDay(Date.now())
    today = day.today
    state.sales = core.buildSales(data, today, day.sec)
    state.receipt.id = state.sales.filter((s) => s.ago === 0).sort((a, b) => (a.time < b.time ? -1 : 1))[0].receipt
    el.tabs = h('div', { class: 'area-tabs' })
    buildStage()
    el.sticky = h('div', { class: 'stage-sticky' }, el.stageBox)
    el.track = h('div', { class: 'try-track' }, el.sticky, h('div', { class: 'stretches', 'aria-hidden': 'true' }, STRETCH.map((k) => { const d = h('div', { class: 'stretch' }); d.style.height = (k * 100) + 'vh'; return d })))
    el.grid = h('div', { class: 'try-grid', 'data-device': state.device }, el.tabs, el.track)
    mount.append(el.grid)
    buildAreas()
    paintDevice()
    render()
    window.addEventListener('bos-lang', retext)
    window.addEventListener('scroll', onTrackScroll, { passive: true })
    document.addEventListener('click', (e) => {
      const a = e.target.closest ? e.target.closest('.rail a[data-id]') : null
      if (!a || !pinned() || e.defaultPrevented || e.button) return
      const sec = document.getElementById(a.getAttribute('data-id'))
      if (!sec) return
      e.preventDefault()
      const margin = parseFloat(getComputedStyle(sec).scrollMarginTop) || 0
      window.scrollTo({ top: Math.max(0, Math.round(sec.getBoundingClientRect().top + window.scrollY - margin)), left: 0, behavior: 'instant' })
      lastIdx = idxAt(window.scrollY)
      try { window.history.replaceState(null, '', '#' + sec.id) } catch (err) { /* sandboxed frame: the jump still worked */ }
    })
    window.addEventListener('resize', () => { if (pinned()) lastIdx = idxAt(window.scrollY) })
    const pictures = []
    const PIC_W = 720
    const PIC_H = 470
    const drawPicture = (box) => {
      const keep = state.screen
      state.screen = 'till'
      const one = (device, width, height, scale) => {
        const ps = JSON.parse(JSON.stringify(state))
        ps.device = device
        ps.till.cart = data.products.slice(0, 2).map((p, i) => ({ pid: p.id, qty: i === 0 ? 2 : 1 }))
        ps.till.phoneTab = 'cart'
        const phone = device === 'phone'
        const ctx = Object.assign(makeCtx(), { S: ps, phone, lang: lang(), toast: () => {}, go: () => {}, changed: () => {}, record: () => {}, modal: () => {}, closeModal: () => {}, fly: () => {} })
        const app = h('div', { class: 'app ' + (phone ? 'app-phone' : 'app-desk'), lang: lang() })
        const body = h('div', { class: phone ? 'ph-body' : 'app-main' })
        if (phone) app.append(phoneHeader(), body)
        else app.append(body)
        const holder = h('div', { class: 'holder' }, app)
        holder.style.width = width + 'px'
        holder.style.height = height + 'px'
        holder.style.transform = 'scale(' + scale + ')'
        holder.style.transformOrigin = '0 0'
        screens.till(ctx, body)
        const screen = h('div', { class: 'screen' }, holder)
        const top = phone ? h('div', { class: 'notch' }) : h('div', { class: 'frame-bar' }, h('i'), h('i'), h('i'))
        return h('div', { class: 'device' }, top, screen)
      }
      const desk = h('div', { class: 'pic-desk' }, one('computer', 1120, 720, 0.46))
      const phone = h('div', { class: 'pic-phone' }, one('phone', 360, 764, 0.5))
      state.screen = keep
      const inner = h('div', { class: 'pic-inner' }, desk, phone)
      box.replaceChildren(inner)
      inner.setAttribute('inert', '')
      inner.setAttribute('aria-hidden', 'true')
      const fitPicture = () => {
        const on = box.querySelector('.pic-inner')
        if (!on) return
        const s = Math.min(1, box.clientWidth / PIC_W) || 1
        on.style.transform = 'scale(' + s + ')'
        box.style.height = Math.round(PIC_H * s) + 'px'
      }
      fitPicture()
      if (!pictures.includes(box)) {
        pictures.push(box)
        if ('ResizeObserver' in window) new ResizeObserver(fitPicture).observe(box)
        else window.addEventListener('resize', fitPicture)
      }
    }
    window.addEventListener('bos-lang', () => pictures.forEach(drawPicture))
    const hero = document.getElementById('hero-pic')
    if (hero) drawPicture(hero)
    window.BOSDemo = {
      areas: AREAS.map((a) => ({ id: a.id, label: () => T('a_' + a.id) })),
      select: (id) => select(id, { scroll: true }),
      current: () => state.area
    }
    window.dispatchEvent(new CustomEvent('bos-ready'))
  }

  fetch('demo-data.json')
    .then((r) => { if (!r.ok) throw new Error('demo'); return r.json() })
    .then((d) => { data = d; init() })
    .catch(() => { mount.textContent = '' })
})(window)
