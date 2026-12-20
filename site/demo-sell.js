'use strict'

;(function (root) {
  const { h, ic, art, tick, seg } = root.BOSUI
  const core = root.BOSCore
  const screens = root.BOSScreens || (root.BOSScreens = {})

  const till = (ctx, host) => {
    const { S, T, data } = ctx
    const st = S.till
    const phone = ctx.phone
    const tiles = {}
    const rows = {}
    const P = (pid) => data.products.find((p) => p.id === pid)

    const grid = h('div', { class: 'tiles', role: 'list' })
    const paintPills = () => {
      Object.keys(tiles).forEach((pid) => {
        const left = ctx.stock(pid)
        const t = tiles[pid]
        t.pill.textContent = left + ' ' + T('pcs')
        t.pill.classList.toggle('low', left <= 20)
        t.b.classList.toggle('out', left <= 0)
      })
    }
    const buildGrid = () => {
      grid.replaceChildren()
      Object.keys(tiles).forEach((k) => delete tiles[k])
      const q = st.search.trim().toLowerCase()
      let first = true
      data.products.filter((p) => !q || p.name.toLowerCase().includes(q) || p.barcode.includes(q)).forEach((p) => {
        const pill = h('span', { class: 'pill' })
        const b = h('button', { type: 'button', class: 'tile', 'aria-label': p.name + ', ' + core.usd(core.cents(p.price)), data: { act: 'tile-' + p.id, hint: first ? 'h_stock' : null }, on: { click: (e) => addItem(p.id, e.currentTarget) } },
          h('span', { class: 'tile-art' }, art(p.id)),
          h('span', { class: 'tile-name' }, p.name),
          h('span', { class: 'tile-price' }, core.usd(core.cents(p.price))),
          pill)
        first = false
        tiles[p.id] = { b, pill }
        grid.append(h('div', { role: 'listitem' }, b))
      })
      if (!grid.children.length) grid.append(h('p', { class: 'empty' }, T('no_match')))
      paintPills()
    }

    const addItem = (pid, from) => {
      const line = st.cart.find((l) => l.pid === pid)
      if (ctx.stock(pid) <= (line ? line.qty : 0)) { ctx.toast('no_more'); return }
      if (line) line.qty += 1
      else st.cart.push({ pid, qty: 1 })
      if (from) ctx.fly(from, pid, phone ? tabCart : cartHead)
      ctx.changed()
    }
    const setQty = (pid, d) => {
      const line = st.cart.find((l) => l.pid === pid)
      if (!line) return
      if (d > 0 && ctx.stock(pid) <= line.qty) { ctx.toast('no_more'); return }
      line.qty += d
      if (line.qty <= 0) st.cart = st.cart.filter((l) => l.pid !== pid)
      ctx.changed()
    }
    const removeLine = (pid) => { st.cart = st.cart.filter((l) => l.pid !== pid); ctx.changed() }

    const makeLine = (pid, idx) => {
      const p = P(pid)
      const price = core.cents(p.price)
      const qty = h('output', { class: 'q' })
      const total = h('strong', { class: 'lt' })
      const lr = h('span', { class: 'lr' })
      const el = h('li', { class: 'line', data: { pid } },
        h('div', { class: 'line-top' },
          h('span', { class: 'line-name' }, p.name, h('small', null, core.usd(price))),
          h('button', { type: 'button', class: 'rm', 'aria-label': T('remove') + ': ' + p.name, data: { act: 'rm-' + pid }, on: { click: () => removeLine(pid) } }, ic('x'))),
        h('div', { class: 'line-bot' },
          h('div', { class: 'stepper' },
            h('button', { type: 'button', 'aria-label': T('less') + ': ' + p.name, data: { act: 'qty-minus-' + pid }, on: { click: () => setQty(pid, -1) } }, ic('minus')),
            qty,
            h('button', { type: 'button', 'aria-label': T('more') + ': ' + p.name, data: { act: 'qty-plus-' + pid, hint: idx === 0 ? 'h_qty' : null }, on: { click: () => setQty(pid, 1) } }, ic('plus'))),
          h('div', { class: 'line-sum' }, total, lr)))
      return {
        el,
        update: (l) => { qty.textContent = String(l.qty); tick(total, l.qty * price, core.usd); lr.textContent = core.riel(l.qty * price) }
      }
    }

    const list = h('ul', { class: 'lines' })
    const empty = h('p', { class: 'empty cart-empty' }, T('cart_empty'))
    const summary = h('span', { class: 'cart-sum' })
    const paintCart = () => {
      const seen = {}
      st.cart.forEach((l, i) => {
        seen[l.pid] = true
        if (!rows[l.pid]) { rows[l.pid] = makeLine(l.pid, i); list.append(rows[l.pid].el) }
        rows[l.pid].update(l)
      })
      Object.keys(rows).forEach((pid) => { if (!seen[pid]) { rows[pid].el.remove(); delete rows[pid] } })
      empty.hidden = st.cart.length > 0
      const t = core.cartTotals(st.cart, st.discount, data.products)
      summary.textContent = T('cart_summary', { n: st.cart.length, q: t.qty })
    }

    const custLabel = h('span', { class: 'cust-name' })
    const custInfo = h('p', { class: 'cust-info' })
    const custList = h('ul', { class: 'cust-list', role: 'listbox', 'aria-label': T('customer'), hidden: true })
    const custBtn = h('button', { type: 'button', class: 'cust-btn', 'aria-haspopup': 'listbox', 'aria-expanded': 'false', data: { act: 'customer-open', hint: 'h_customer' }, on: { click: () => { st.custOpen = !st.custOpen; paintCust() } } }, custLabel, ic('chevD'))
    const options = [[null, T('walk_in')]].concat(ctx.customers().map((c) => [c.id, c.name]))
    options.forEach(([id, name]) => {
      custList.append(h('li', { role: 'none' }, h('button', { type: 'button', role: 'option', data: { act: 'cust-' + (id || 'general') }, on: { click: () => { st.customer = id; st.custOpen = false; ctx.changed() } } }, name, id ? h('small', null, ctx.customer(id).phone) : null)))
    })
    const paintCust = () => {
      const c = st.customer ? ctx.customer(st.customer) : null
      custLabel.textContent = c ? c.name : T('walk_in')
      custInfo.textContent = c ? c.member + ' \u00B7 ' + c.phone : ''
      custInfo.hidden = !c
      custList.hidden = !st.custOpen
      custBtn.setAttribute('aria-expanded', String(!!st.custOpen))
      custList.querySelectorAll('button').forEach((b, i) => b.setAttribute('aria-selected', String((options[i][0] || null) === (st.customer || null))))
    }

    const discInput = h('input', { class: 'inp', type: 'text', inputmode: 'decimal', placeholder: '0.00', 'aria-label': T('discount'), value: st.discount.value, data: { act: 'disc-input' }, on: { input: (e) => { st.discount.value = e.target.value; ctx.changed() } } })
    const discSeg = seg([['pct', '%', 'disc-pct', 'h_discount'], ['usd', '$', 'disc-usd']], st.discount.type, (v) => { st.discount.type = v; ctx.changed() }, T('discount'), 'seg-sm')

    const subV = h('span', null)
    const offV = h('span', null)
    const offRow = h('div', { class: 'tot-row off' }, h('span', null, T('discount')), offV)
    const totV = h('strong', { class: 'tot-usd' })
    const totR = h('span', { class: 'tot-riel', data: { hint: 'h_riel' }, tabindex: '0' })
    const paintTotals = () => {
      const t = core.cartTotals(st.cart, st.discount, data.products)
      tick(subV, t.gross, core.usd)
      offRow.hidden = t.off === 0
      tick(offV, t.off, (c) => '\u2212' + core.usd(c))
      tick(totV, t.total, core.usd)
      totR.textContent = core.riel(t.total)
    }
    const complete = h('button', { type: 'button', class: 'btn-go', data: { act: 'complete', hint: 'h_complete' }, on: { click: () => ctx.complete() } }, T('complete_sale'))

    const searchBox = h('input', { class: 'inp', type: 'search', placeholder: T('search_products'), 'aria-label': T('search_products'), value: st.search, data: { act: 'search', hint: 'h_search' }, on: { input: (e) => { st.search = e.target.value; buildGrid() } } })
    const productsPane = h('div', { class: 'tl-products' },
      h('div', { class: 'tl-search' }, h('label', { class: 'inp-wrap' }, ic('search'), searchBox),
        h('button', { type: 'button', class: 'ibtn', 'aria-label': T('scan'), on: { click: () => ctx.toast('demo') } }, ic('scan')),
        h('button', { type: 'button', class: 'ibtn', 'aria-label': T('filters'), on: { click: () => ctx.toast('demo') } }, ic('filter'))),
      grid)

    const badge = h('span', { class: 'badge' })
    const cartHead = h('div', { class: 'cart-head' },
      h('button', { type: 'button', class: 'order-chip', on: { click: () => ctx.toast('demo') } }, T('order_1'), ' ', h('span', { class: 'badge b-in' })),
      h('button', { type: 'button', class: 'order-add', 'aria-label': T('new_order'), on: { click: () => ctx.toast('demo') } }, ic('plus')),
      h('span', { class: 'grow' }),
      h('button', { type: 'button', class: 'btn-line', on: { click: () => ctx.toast('demo') } }, T('shift')))
    const cartBody = h('div', { class: 'cart-body' },
      h('div', { class: 'cart-bar' }, summary, h('button', { type: 'button', class: 'link-red', data: { act: 'clear-cart' }, on: { click: () => { st.cart = []; ctx.changed() } } }, T('clear_cart'))),
      list, empty,
      h('div', { class: 'cart-block' }, h('p', { class: 'lab' }, T('customer_optional')), custBtn, custList, custInfo),
      h('div', { class: 'cart-block disc' }, h('p', { class: 'lab' }, T('discount')), h('div', { class: 'disc-row' }, discSeg, discInput)))
    const cartFoot = h('div', { class: 'cart-foot' },
      h('div', { class: 'tot-row' }, h('span', null, T('subtotal')), subV), offRow,
      h('div', { class: 'tot-main' }, h('span', null, T('total')), h('div', { class: 'tot-vals' }, totV, totR)),
      complete)
    const cartPane = h('div', { class: 'tl-cart' }, cartHead, cartBody, cartFoot)

    let tabCart = cartHead
    const root0 = h('div', { class: 'tl ' + (phone ? 'tl-phone' : 'tl-desk') })
    if (phone) {
      const tp = h('button', { type: 'button', role: 'tab', data: { act: 'tab-products' }, on: { click: () => { st.phoneTab = 'products'; paint() } } }, T('products'))
      tabCart = h('button', { type: 'button', role: 'tab', data: { act: 'tab-cart' }, on: { click: () => { st.phoneTab = 'cart'; paint() } } }, T('cart'), ' ', badge)
      const tabs = h('div', { class: 'ph-tabs', role: 'tablist' }, tp, tabCart)
      root0.append(tabs, productsPane, cartPane)
      root0._paintTabs = () => {
        tp.setAttribute('aria-selected', String(st.phoneTab === 'products'))
        tabCart.setAttribute('aria-selected', String(st.phoneTab === 'cart'))
        productsPane.hidden = st.phoneTab !== 'products'
        cartPane.hidden = st.phoneTab !== 'cart'
      }
    } else {
      root0.append(productsPane, cartPane)
    }

    const paint = () => {
      paintPills()
      paintCart()
      paintCust()
      paintTotals()
      discSeg.paint(st.discount.type)
      const n = st.cart.reduce((s, l) => s + l.qty, 0)
      badge.textContent = String(n)
      badge.hidden = n === 0
      const chip = cartHead.querySelector('.b-in')
      chip.textContent = String(n)
      if (root0._paintTabs) root0._paintTabs()
      complete.classList.toggle('dim', st.cart.length === 0)
    }
    buildGrid()
    host.append(root0)
    paint()
    return { refresh: paint, bump: () => { const t = phone ? badge : cartHead.querySelector('.b-in'); t.classList.remove('bump'); void t.offsetWidth; t.classList.add('bump') } }
  }

  const methodName = (m) => ({ cash: 'Cash', card: 'Card', khqr: 'KHQR' }[m] || m)

  const paper = (ctx, sale) => {
    const { S, T, core: c } = ctx
    const { lang, size } = S.receipt
    const full = size === 'full'
    const L = (k) => {
      const en = ctx.raw(k, 'en')
      const km = ctx.raw(k, 'km')
      return lang === 'en' ? en : lang === 'km' ? km : km + ' / ' + en
    }
    const row = (label, value, cls) => h('div', { class: 'rp-row ' + (cls || '') }, h('span', { class: 'rp-l' }, label), h('span', { class: 'rp-v' }, value))
    const rule = (ch) => h('div', { class: 'rp-rule rp-' + ch, 'aria-hidden': 'true' })
    const cust = sale.cust ? ctx.customer(sale.cust) : null
    const date = c.fmtDate(sale.ymd) + ' ' + sale.time.slice(0, 5)
    const t = { gross: sale.gross, off: sale.off, total: sale.total }
    const kids = [h('div', { class: 'rp-eq', 'aria-hidden': 'true' }, '============================')]
    if (full) {
      kids.push(row(L('rc_no') + ':', sale.receipt), row(L('rc_date') + ':', date), row(L('rc_cashier') + ':', h('span', null, ctx.data.cashier, ' ', h('small', null, '\u00B7 1 USD = ' + c.group(c.RATE) + '\u17DB'))), rule('dash'))
    } else kids.push(rule('dash'))
    kids.push(row(L('rc_customer') + ':', cust ? cust.name : ctx.raw('walk_in', lang === 'km' ? 'km' : 'en')))
    if (full && cust) kids.push(row(L('rc_phone') + ':', cust.phone))
    kids.push(rule('dash'))
    kids.push(h('div', { class: 'rp-head' }, h('span', null, 'Items (' + sale.lines.length + ')'), h('span', null, 'Qty'), h('span', null, 'Price'), h('span', null, 'Total')), rule('dash'))
    sale.lines.forEach((l, i) => {
      const p = ctx.data.products.find((x) => x.id === l[0])
      const pr = c.cents(p.price)
      kids.push(h('div', { class: 'rp-item' }, h('span', null, (i + 1) + '. ' + p.name), h('span', null, String(l[1])), h('span', null, c.usd(pr)), h('span', null, c.usd(pr * l[1]))))
    })
    kids.push(row(L('rc_subtotal') + ':', c.usd(t.gross), 'rp-sub'))
    if (t.off) kids.push(row(L('rc_discount') + ':', '\u2212' + c.usd(t.off)))
    kids.push(rule('thick'), h('div', { class: 'rp-total' }, h('span', null, L('rc_total')), h('span', null, h('strong', null, c.usd(t.total)), h('small', null, c.riel(t.total)))), rule('thick'))
    if (sale.status === 'notpaid') kids.push(row(L('rc_notpaid'), c.usd(t.total), 'rp-sub'))
    else kids.push(row(L('rc_paid') + ': ' + methodName(sale.method), c.usd(t.total), 'rp-sub'))
    kids.push(h('div', { class: 'rp-foot' }, h('div', { 'aria-hidden': 'true' }, '----------------------------'),
      lang !== 'en' ? h('p', { lang: 'km' }, ctx.raw('rc_thanks', 'km')) : null,
      lang !== 'km' ? h('p', { lang: 'en' }, ctx.raw('rc_thanks', 'en')) : null,
      h('div', { 'aria-hidden': 'true' }, '----------------------------')))
    return h('div', { class: 'rp-paper', 'aria-label': T('receipt') }, kids)
  }

  const receipts = (ctx, host) => {
    const { S, T } = ctx
    const rc = S.receipt
    const recent = () => ctx.sales().slice().sort((a, b) => (a.ago - b.ago) || (a.time < b.time ? 1 : -1)).slice(0, 6)
    const sel = h('select', { class: 'inp sel', 'aria-label': T('receipt'), data: { act: 'rc-pick' }, on: { change: (e) => { rc.id = e.target.value; ctx.changed() } } })
    const note = h('p', { class: 'rc-note' })
    const stage = h('div', { class: 'rc-stage' })
    const langSeg = seg([['en', T('english'), 'rc-en'], ['km', T('khmer'), 'rc-km'], ['both', T('both'), 'rc-both']], rc.lang, (v) => { rc.lang = v; ctx.changed() }, T('language'), null)
    langSeg.firstChild.dataset.hint = 'h_rclang'
    const sizeSeg = seg([['full', T('rc_full'), 'rc-full'], ['compact', T('rc_compact'), 'rc-compact', 'h_compact']], rc.size, (v) => { rc.size = v; ctx.changed() }, T('rc_size'), null)
    const bar = h('div', { class: 'rc-bar' },
      h('div', { class: 'rc-pick' }, sel),
      h('div', { class: 'rc-seg' }, langSeg, sizeSeg),
      h('div', { class: 'rc-acts' },
        h('button', { type: 'button', class: 'btn-line', data: { act: 'rc-print' }, on: { click: () => ctx.toast('demo') } }, ic('print'), ' ', T('print')),
        h('button', { type: 'button', class: 'btn-line', data: { act: 'rc-pdf' }, on: { click: () => ctx.toast('demo') } }, ic('pdf'), ' ', T('pdf')),
        h('button', { type: 'button', class: 'btn-go sm', data: { act: 'rc-new' }, on: { click: () => ctx.go('till') } }, ic('plus'), ' ', T('new_sale'))))
    const rootEl = h('div', { class: 'rc ' + (ctx.phone ? 'rc-phone' : 'rc-desk') }, bar, note, stage)
    const current = () => ctx.sales().find((s) => s.receipt === rc.id) || recent()[0]
    const paint = () => {
      const list = recent()
      if (!list.some((s) => s.receipt === rc.id)) rc.id = list[0].receipt
      sel.replaceChildren(...list.map((s) => h('option', { value: s.receipt }, s.receipt + '  ' + core.usd(s.total))))
      sel.value = rc.id
      langSeg.paint(rc.lang)
      sizeSeg.paint(rc.size)
      note.textContent = T(rc.size === 'compact' ? 'rc_note_compact' : 'rc_note_full')
      const paperEl = paper(ctx, current())
      paperEl.classList.add('rc-in')
      stage.replaceChildren(paperEl)
    }
    host.append(rootEl)
    paint()
    return { refresh: paint }
  }

  screens.till = till
  screens.receipts = receipts
})(window)
