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
        t.pill.textContent = T('stock') + ': ' + left + ' ' + T('pcs')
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
        const pill = h('span', { class: 'tile-stock' })
        const b = h('button', { type: 'button', class: 'tile', 'aria-label': p.name + ', ' + core.usd(core.cents(p.price)), data: { act: 'tile-' + p.id, hint: first ? 'h_stock' : null }, on: { click: (e) => openSheet(p.id, e.currentTarget) } },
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

    const addItem = (pid, from, qty) => {
      const line = st.cart.find((l) => l.pid === pid)
      const room = ctx.stock(pid) - (line ? line.qty : 0)
      if (room <= 0) { ctx.toast('no_more'); return false }
      const n = Math.min(qty || 1, room)
      if (line) line.qty += n
      else st.cart.push({ pid, qty: n })
      if (from) ctx.fly(from, pid, phone ? tabCart : cartHead)
      ctx.changed()
      return true
    }

    const openSheet = (pid, from) => {
      const p = P(pid)
      const inCart = (st.cart.find((l) => l.pid === pid) || { qty: 0 }).qty
      const left = ctx.stock(pid)
      if (left - inCart <= 0) { ctx.toast('no_more'); return }
      const received = core.fmtDate(core.addDays(ctx.today, -21))
      let picked = false
      let listOpen = false
      const lotText = h('span', { class: 'sheet-lotbtn-t' })
      const lotBtn = h('button', { type: 'button', class: 'sheet-lotbtn', 'aria-expanded': 'false', data: { act: 'sheet-lot-open' }, on: { click: () => { listOpen = !listOpen; paintSheet() } } }, lotText, ic('chevD'))
      const pill = h('button', { type: 'button', class: 'sheet-pill', 'aria-pressed': 'false', data: { act: 'sheet-lot' }, on: { click: () => { picked = true; listOpen = false; paintSheet() } } }, h('span', null, received), h('small', null, ' (' + (left - inCart) + ' ' + T('pcs') + ')'))
      const pills = h('div', { class: 'sheet-pills', hidden: true }, pill)
      const price = core.usd(core.cents(p.price))
      const sell = h('button', { type: 'button', class: 'btn-blue sheet-add', data: { act: 'sheet-add' }, on: { click: () => { if (!picked) return; addItem(pid, from, 1); ctx.closeModal() } } })
      const paintSheet = () => {
        lotText.textContent = picked ? received + ' \u00B7 ' + (left - inCart) : T('lot_choose')
        lotBtn.setAttribute('aria-expanded', String(listOpen))
        pills.hidden = !listOpen
        pill.setAttribute('aria-pressed', String(picked))
        sell.disabled = !picked
        sell.classList.toggle('dim', !picked)
        sell.textContent = picked ? T('selling_price') + ' ' + price : T('lot_first')
      }
      const body = h('div', { class: 'sheet' },
        h('div', { class: 'sheet-pic' }, art(pid)),
        h('div', { class: 'sheet-main' },
          h('p', { class: 'sheet-price' }, price, h('small', null, ' \u00B7 ' + core.riel(core.cents(p.price)))),
          h('div', { class: 'sheet-lot', role: 'group', 'aria-label': T('lot_title') }, h('strong', null, T('lot_title')), lotBtn, pills),
          sell))
      paintSheet()
      ctx.modal({
        title: p.name, body, focus: lotBtn,
        actions: [{ label: T('close'), act: 'sheet-cancel' }]
      })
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
      summary.textContent = T(st.cart.length === 1 ? 'item_one' : 'item_many', { count: st.cart.length }) + ' \u00B7 ' + T('total_qty', { quantity: t.qty })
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

    const discInput = h('input', { class: 'inp', type: 'text', inputmode: 'decimal', placeholder: '0.00', 'aria-label': T('discount'), value: st.discount.value, data: { act: 'disc-input' }, on: { input: (e) => { if (!checkDisc(e.target.value)) st.discount.value = e.target.value; ctx.changed() } } })
    const discErr = h('p', { class: 'err disc-err', role: 'alert', hidden: true }, T('disc_too_big'))
    const grossNow = () => core.cartTotals(st.cart, { type: 'pct', value: '' }, data.products).gross
    const checkDisc = (typed) => {
      const bad = core.discountTooBig(grossNow(), { type: st.discount.type, value: typed })
      discInput.classList.toggle('bad', bad)
      discInput.setAttribute('aria-invalid', String(bad))
      discErr.hidden = !bad
      return bad
    }
    const discSeg = seg([['pct', '%', 'disc-pct', 'h_discount'], ['usd', '$', 'disc-usd']], st.discount.type, (v) => { st.discount.type = v; if (checkDisc(discInput.value)) st.discount.value = ''; else st.discount.value = discInput.value; ctx.changed() }, T('discount'), 'seg-sm')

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
    const complete = h('button', { type: 'button', class: 'btn-go', data: { act: 'complete', hint: 'h_complete' }, on: { click: () => ctx.record() } }, T('complete_sale'))

    const searchBox = h('input', { class: 'inp', type: 'search', placeholder: T('search_products'), 'aria-label': T('search_products'), value: st.search, data: { act: 'search', hint: 'h_search' }, on: { input: (e) => { st.search = e.target.value; buildGrid() } } })
    const productsPane = h('div', { class: 'tl-products' },
      h('div', { class: 'tl-search' }, h('label', { class: 'inp-wrap' }, ic('search'), searchBox),
        h('button', { type: 'button', class: 'ibtn', 'aria-label': T('scan'), tabindex: '-1', on: { click: () => ctx.toast('demo') } }, ic('scan')),
        h('button', { type: 'button', class: 'ibtn', 'aria-label': T('filters'), tabindex: '-1', on: { click: () => ctx.toast('demo') } }, ic('filter'))),
      grid)

    const badge = h('span', { class: 'badge' })
    const cartHead = h('div', { class: 'cart-head' },
      h('button', { type: 'button', class: 'order-chip', tabindex: '-1', on: { click: () => ctx.toast('demo') } }, T('order_1'), ' ', h('span', { class: 'badge b-in' })),
      h('button', { type: 'button', class: 'order-add', 'aria-label': T('new_order'), tabindex: '-1', on: { click: () => ctx.toast('demo') } }, ic('plus')),
      h('span', { class: 'grow' }),
      h('button', { type: 'button', class: 'btn-line', tabindex: '-1', on: { click: () => ctx.toast('demo') } }, T('shift')))
    const cartBody = h('div', { class: 'cart-body' },
      h('div', { class: 'cart-bar' }, summary, h('button', { type: 'button', class: 'link-red', data: { act: 'clear-cart' }, on: { click: () => { st.cart = []; ctx.changed() } } }, T('clear_cart'))),
      list, empty,
      h('div', { class: 'cart-block' }, h('p', { class: 'lab' }, T('customer_optional')), custBtn, custList, custInfo),
      h('div', { class: 'cart-block disc' }, h('p', { class: 'lab' }, T('discount')), h('div', { class: 'disc-row' }, discSeg, discInput), discErr))
    const cartFoot = h('div', { class: 'cart-foot' },
      h('div', { class: 'tot-row' }, h('span', null, T('subtotal')), subV), offRow,
      h('div', { class: 'tot-main' }, h('span', null, T('total')), h('div', { class: 'tot-vals' }, totV, totR)),
      complete)
    const cartPane = h('div', { class: 'tl-cart' }, cartHead, cartBody, cartFoot)

    let tabCart = cartHead
    const root0 = h('div', { class: 'tl ' + (phone ? 'tl-phone' : 'tl-desk') })
    if (phone) {
      const tp = h('button', { type: 'button', role: 'tab', data: { act: 'tab-products' }, on: { click: () => { st.phoneTab = 'products'; ctx.changed() } } }, T('products'))
      tabCart = h('button', { type: 'button', role: 'tab', data: { act: 'tab-cart' }, on: { click: () => { st.phoneTab = 'cart'; ctx.changed() } } }, T('cart'), ' ', badge)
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
      if (core.discountTooBig(grossNow(), st.discount)) st.discount.value = ''
      checkDisc(discInput.value)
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

  const SWITCHES = [['date', 'show_date'], ['cashier', 'show_cashier'], ['rate', 'show_rate'], ['cname', 'show_cname'], ['cphone', 'show_cphone'], ['discount', 'show_discount']]

  const paper = (ctx, sale) => {
    const { S, T, core: c } = ctx
    const { lang, show } = S.receipt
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
    kids.push(row(L('rc_no') + ':', sale.receipt))
    if (show.date) kids.push(row(L('rc_date') + ':', date))
    if (show.cashier || show.rate) {
      const rate = show.rate ? h('small', null, '1 USD = ' + c.group(c.RATE) + '\u17DB') : null
      kids.push(row(show.cashier ? L('rc_cashier') + ':' : '', show.cashier ? h('span', null, ctx.data.cashier, rate ? ' \u00B7 ' : '', rate) : rate))
    }
    kids.push(rule('dash'))
    if (show.cname || (show.cphone && cust)) {
      if (show.cname) kids.push(row(L('rc_customer') + ':', cust ? cust.name : ctx.raw('walk_in', lang === 'km' ? 'km' : 'en')))
      if (show.cphone && cust) kids.push(row(L('rc_phone') + ':', cust.phone))
      kids.push(rule('dash'))
    }
    kids.push(h('div', { class: 'rp-head' }, h('span', null, 'Items (' + sale.lines.length + ')'), h('span', null, 'Qty'), h('span', null, 'Price'), h('span', null, 'Total')), rule('dash'))
    sale.lines.forEach((l, i) => {
      const p = ctx.data.products.find((x) => x.id === l[0])
      const pr = c.cents(p.price)
      kids.push(h('div', { class: 'rp-item' }, h('span', null, (i + 1) + '. ' + p.name), h('span', null, String(l[1])), h('span', null, c.usd(pr)), h('span', null, c.usd(pr * l[1]))))
    })
    kids.push(row(L('rc_subtotal') + ':', c.usd(t.gross), 'rp-sub'))
    if (t.off && show.discount) kids.push(row(L('rc_discount') + ':', '\u2212' + c.usd(t.off)))
    kids.push(rule('thick'), h('div', { class: 'rp-total' }, h('span', null, L('rc_total')), h('span', null, h('strong', null, c.usd(t.total)), h('small', null, c.riel(t.total)))), rule('thick'))
    if (sale.status === 'notpaid') kids.push(row(L('rc_notpaid'), c.usd(t.total), 'rp-sub'))
    else kids.push(row(L('rc_paid') + ': ' + methodName(sale.method), c.usd(t.total), 'rp-sub'))
    kids.push(h('div', { class: 'rp-foot' }, h('div', { 'aria-hidden': 'true' }, '----------------------------'),
      lang !== 'en' ? h('p', { lang: 'km' }, ctx.raw('rc_thanks', 'km')) : null,
      lang !== 'km' ? h('p', { lang: 'en' }, ctx.raw('rc_thanks', 'en')) : null,
      h('div', { 'aria-hidden': 'true' }, '----------------------------')))
    return h('div', { class: 'rp-paper', 'aria-label': T('receipt') }, kids)
  }

  const recent = (ctx) => ctx.sales().slice().sort((a, b) => (a.ago - b.ago) || (a.time < b.time ? 1 : -1)).slice(0, 6)
  const currentSale = (ctx) => ctx.sales().find((s) => s.receipt === ctx.S.receipt.id) || recent(ctx)[0]

  const receipts = (ctx, host) => {
    const { S, T } = ctx
    const rc = S.receipt
    const sel = h('select', { class: 'inp sel', 'aria-label': T('receipt'), data: { act: 'rc-pick' }, on: { change: (e) => { rc.id = e.target.value; ctx.changed() } } })
    const stage = h('div', { class: 'rc-stage' })
    const langSeg = seg([['en', T('english'), 'rc-en'], ['km', T('khmer'), 'rc-km'], ['both', T('both'), 'rc-both']], rc.lang, (v) => { rc.lang = v; ctx.changed() }, T('language'), null)
    langSeg.firstChild.dataset.hint = 'h_rclang'
    const bar = h('div', { class: 'rc-bar' },
      h('div', { class: 'rc-pick' }, sel),
      h('div', { class: 'rc-seg' }, langSeg),
      h('div', { class: 'rc-acts' },
        h('button', { type: 'button', class: 'btn-line', data: { act: 'rc-print' }, on: { click: () => ctx.toast('demo') } }, ic('print'), ' ', T('print')),
        h('button', { type: 'button', class: 'btn-line', data: { act: 'rc-pdf' }, on: { click: () => ctx.toast('demo') } }, ic('pdf'), ' ', T('pdf')),
        h('button', { type: 'button', class: 'btn-go sm', data: { act: 'rc-new' }, on: { click: () => ctx.go('till') } }, ic('plus'), ' ', T('new_sale'))))
    const rootEl = h('div', { class: 'rc ' + (ctx.phone ? 'rc-phone' : 'rc-desk') }, bar, stage)
    const paint = () => {
      const list = recent(ctx)
      if (!list.some((s) => s.receipt === rc.id)) rc.id = list[0].receipt
      sel.replaceChildren(...list.map((s) => h('option', { value: s.receipt }, s.receipt + '  ' + core.usd(s.total))))
      sel.value = rc.id
      langSeg.paint(rc.lang)
      const paperEl = paper(ctx, currentSale(ctx))
      paperEl.classList.add('rc-in')
      stage.replaceChildren(paperEl)
    }
    host.append(rootEl)
    paint()
    return { refresh: paint }
  }

  const receiptsettings = (ctx, host) => {
    const { S, T } = ctx
    const rc = S.receipt
    const preview = h('div', { class: 'rs-preview' })
    const switches = SWITCHES.map(([key, label]) => {
      const b = h('button', { type: 'button', role: 'switch', class: 'sw', 'aria-checked': 'true', data: { act: 'sw-' + key }, on: { click: () => { rc.show[key] = !rc.show[key]; ctx.changed() } } }, h('span', { class: 'sw-label' }, T(label)), h('span', { class: 'sw-track', 'aria-hidden': 'true' }, h('i')))
      b._key = key
      return b
    })
    const rootEl = h('div', { class: 'rs ' + (ctx.phone ? 'rs-phone' : 'rs-desk') },
      h('div', { class: 'rs-fields' }, h('h3', null, T('receipt_fields')), h('div', { class: 'sw-list' }, switches)),
      h('div', { class: 'rs-view' }, h('h3', null, T('receipt_preview')), preview))
    const paint = () => {
      switches.forEach((b) => b.setAttribute('aria-checked', String(!!rc.show[b._key])))
      const sale = currentSale(ctx)
      const paperEl = paper(ctx, sale)
      preview.replaceChildren(paperEl)
    }
    host.append(rootEl)
    paint()
    return { refresh: paint }
  }

  screens.till = till
  screens.receipts = receipts
  screens.receiptsettings = receiptsettings
})(window)
