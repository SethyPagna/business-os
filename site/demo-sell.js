'use strict'

;(function (root) {
  const { h, ic, art, tick, win, popover, popOptions, customerDialog } = root.BOSUI
  const core = root.BOSCore
  const screens = root.BOSScreens || (root.BOSScreens = {})

  const SHORT = { en: 'EN', km: 'KM', both: 'EN/KM' }
  const methodName = (ctx, m) => ctx.raw('m_' + m)

  const lotsOf = (ctx, pid) => {
    const left = ctx.stock(pid)
    const newer = Math.min(left, Math.max(3, Math.floor(left / 4)))
    return [{ n: 1, date: core.fmtDate(core.addDays(ctx.today, -84)), pcs: left - newer }, { n: 2, date: core.fmtDate(core.addDays(ctx.today, -21)), pcs: newer }]
  }

  const comp = (ctx, a, b) => ctx.T(a) + ' ' + ctx.T(b)

  const till = (ctx, host) => {
    const { S, T, data } = ctx
    const st = S.till
    const phone = ctx.phone
    const tiles = {}
    const rows = {}
    const P = (pid) => data.products.find((p) => p.id === pid)
    const lowAt = 20
    if (!st.f) st.f = { stock: 'all', cat: 'all' }
    if (!st.orders) { st.orders = [{ snap: null }]; st.cur = 0 }
    if (!st.view) st.view = 'all'
    const ORDER_KEYS = ['cart', 'customer', 'discount', 'custQ', 'pays', 'chg', 'units', 'loyalty']
    const freshOrder = () => ({ cart: [], customer: null, discount: { type: 'usd', value: '' }, custQ: '', pays: [{ method: 'cash', usd: null, khr: '' }], chg: { usd: '', khr: '' }, units: 0, loyalty: true })
    const stockOk = (p) => {
      const left = ctx.stock(p.id)
      const s = st.f.stock
      return s === 'all' || (s === 'in_stock' && left > 0) || (s === 'healthy' && left > lowAt) || (s === 'low' && left > 0 && left <= lowAt) || (s === 'out' && left <= 0)
    }

    const grid = h('div', { class: 'tiles', role: 'list' })
    const paintPills = () => {
      Object.keys(tiles).forEach((pid) => {
        const left = ctx.stock(pid)
        const t = tiles[pid]
        t.pill.textContent = left + ' ' + T('pcs')
        t.pill.classList.toggle('low', left > 0 && left <= lowAt)
        t.pill.classList.toggle('gone', left <= 0)
        t.b.classList.toggle('out', left <= 0)
      })
    }
    const buildGrid = () => {
      grid.replaceChildren()
      Object.keys(tiles).forEach((k) => delete tiles[k])
      const q = st.search.trim().toLowerCase()
      let first = true
      data.products.filter((p) => (!q || p.name.toLowerCase().includes(q) || p.barcode.includes(q)) && stockOk(p) && (st.f.cat === 'all' || p.category === st.f.cat)).forEach((p) => {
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

    const addItem = (pid, from, qty, lot) => {
      const line = st.cart.find((l) => l.pid === pid)
      const room = ctx.stock(pid) - (line ? line.qty : 0)
      if (room <= 0) { ctx.toast('no_more'); return false }
      const n = Math.min(qty || 1, room)
      if (line) line.qty += n
      else st.cart.push({ pid, qty: n, lot })
      if (from) ctx.fly(from, pid, phone ? tabCart : cartHead)
      ctx.changed()
      return true
    }

    const openSheet = (pid, from) => {
      const p = P(pid)
      const ex = data.extra[pid]
      const inCart = (st.cart.find((l) => l.pid === pid) || { qty: 0 }).qty
      const left = ctx.stock(pid)
      if (left - inCart <= 0) { ctx.toast('no_more'); return }
      const lots = lotsOf(ctx, pid)
      let picked = 0
      let listOpen = false
      const price = core.usd(core.cents(p.price))
      const lotText = h('span', { class: 'sheet-lotbtn-t' })
      const lotBtn = h('button', { type: 'button', class: 'sheet-lotbtn', 'aria-expanded': 'false', data: { act: 'sheet-lot-open' }, on: { click: () => { listOpen = !listOpen; paintSheet() } } }, lotText, ic('chevD'))
      const pills = h('div', { class: 'sheet-pills', hidden: true }, lots.map((l) => h('button', { type: 'button', class: 'sheet-pill', disabled: l.pcs <= 0, 'aria-pressed': 'false', data: { act: l.n === 1 ? 'sheet-lot' : 'sheet-lot-2' }, on: { click: () => { picked = l.n; listOpen = false; paintSheet() } } }, h('span', { class: 'mono' }, l.date), h('small', null, ' (' + l.pcs + ' ' + T('pcs') + ')'))))
      const sell = h('button', { type: 'button', class: 'btn-blue sheet-add', data: { act: 'sheet-add' }, on: { click: () => { if (!picked) return; addItem(pid, from, 1, lots[picked - 1].date); ctx.closeModal() } } })
      const paintSheet = () => {
        const cur = lots.find((l) => l.n === picked)
        lotText.textContent = cur ? cur.date + ' (' + cur.pcs + ' ' + T('pcs') + ')' : T('lot_choose')
        lotBtn.setAttribute('aria-expanded', String(listOpen))
        pills.hidden = !listOpen
        pills.querySelectorAll('button').forEach((b, i) => b.setAttribute('aria-pressed', String(lots[i].n === picked)))
        sell.disabled = !picked
        sell.classList.toggle('dim', !picked)
        sell.textContent = picked ? T('selling_price') + ' ' + price : T('lot_first')
      }
      const detail = (label, value, cls) => h('div', { class: 'sd-row' }, h('span', { class: 'sd-l' }, label), h('span', { class: 'sd-v ' + (cls || '') }, value))
      const box = h('div', { class: 'sheet2' },
        h('div', { class: 'sh-head' },
          h('span', { class: 'sh-pic' }, art(pid)),
          h('div', { class: 'sh-title' }, h('strong', null, p.name), h('small', { class: 'mono sku' }, ex.sku)),
          h('button', { type: 'button', class: 'sh-x', 'aria-label': T('close'), data: { act: 'sheet-close' }, on: { click: () => ctx.closeModal() } }, ic('x'))),
        h('div', { class: 'sh-body' },
          detail(T('category'), p.category),
          detail(T('supplier'), T('no_supplier')),
          detail(T('barcode'), p.barcode),
          detail(T('selling_price'), price, 'blue'),
          detail(T('stock'), left + ' ' + T('pcs'), 'green'),
          h('div', { class: 'sd-sub' }, T('shop') + ': ' + left),
          h('div', { class: 'sh-branch' }, h('p', null, '1. ' + T('branch')), h('span', { class: 'chip-blue' }, T('shop'), h('small', null, ' \u00B7 ' + left)))),
        h('div', { class: 'sh-lots', role: 'group', 'aria-label': T('lot_title') }, h('strong', null, T('lot_title')), lotBtn, pills),
        h('div', { class: 'sh-foot' }, sell))
      paintSheet()
      ctx.modal({ raw: box, label: p.name, focus: lotBtn, cls: 'sheet-back' })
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
    const demoTap = () => ctx.toast('demo')

    const makeLine = (pid, idx) => {
      const p = P(pid)
      const price = core.cents(p.price)
      const qty = h('input', { class: 'q qin', type: 'text', inputmode: 'numeric', autocomplete: 'off', 'aria-label': T('quantity') + ': ' + p.name, data: { act: 'qty-' + pid }, on: {
        input: (e) => {
          const v = e.target.value.replace(/\D/g, '').slice(0, 4)
          e.target.value = v
          const l = st.cart.find((x) => x.pid === pid)
          if (!l || v === '') return
          const n = Math.max(1, Math.min(Number(v), ctx.stock(pid)))
          l.qty = n
          if (String(n) !== v) e.target.value = String(n)
          ctx.changed()
        },
        blur: (e) => { const l = st.cart.find((x) => x.pid === pid); if (l) e.target.value = String(l.qty) }
      } })
      const total = h('strong', { class: 'lt' })
      const lr = h('span', { class: 'lr' })
      const lotEl = h('small', { class: 'line-lot' })
      const lineNow = () => st.cart.find((x) => x.pid === pid)
      const unit = () => { const l = lineNow(); return l ? core.unitOf(l, data.products) : price }
      const usdIn = h('input', { class: 'mb-in', type: 'text', inputmode: 'decimal', autocomplete: 'off', 'aria-label': T('price') + ' $: ' + p.name, data: { act: 'price-' + pid }, on: { keydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur() } }, blur: () => commitPrice('usd') } })
      const khrIn = h('input', { class: 'mb-in', type: 'text', inputmode: 'numeric', autocomplete: 'off', 'aria-label': T('price') + ' \u17DB: ' + p.name, data: { act: 'riel-' + pid }, on: { keydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur() } }, blur: () => commitPrice('khr') } })
      const showPrice = () => { usdIn.value = (unit() / 100).toFixed(2); khrIn.value = String(Math.round(unit() * core.RATE / 100)) }
      const commitPrice = (field) => {
        const l = lineNow()
        if (!l) return
        const raw = (field === 'usd' ? usdIn : khrIn).value.trim().replace(',', '.')
        if (!/^(\d+\.?\d*|\.\d+)$/.test(raw)) { ctx.toast('money_precision_unavailable'); showPrice(); return }
        const cents = field === 'usd' ? Math.ceil(Number(raw) * 100 - 1e-9) : Math.ceil(Number(raw) * 100 / core.RATE - 1e-9)
        if (l.ld && l.ld.type === 'usd' && l.ld.value && core.toCents(l.ld.value) > cents) { ctx.toast('sale_discount_exceeds_price', p.name); showPrice(); return }
        l.price = cents === price ? null : cents
        ctx.changed()
        showPrice()
      }
      const setLd = (patch) => {
        const l = lineNow()
        if (!l) return
        const cur = l.ld || { type: 'usd', value: '' }
        const next = Object.assign({}, cur, patch)
        if (patch.value !== undefined && next.type === 'pct' && Number(next.value) > 100) next.value = '100'
        l.ld = next
        if (core.lineDiscBad(unit(), next)) ctx.toast('sale_discount_exceeds_price', p.name)
        ctx.changed()
      }
      const ldClear = h('button', { type: 'button', class: 'link-grey', hidden: true, data: { act: 'ld-clear-' + pid }, on: { click: () => { const l = lineNow(); if (l) { l.ld = null; ctx.changed() } } } }, T('clear'))
      const ldSave = h('small', { class: 'line-save' })
      const ldErr = h('p', { class: 'err disc-err', role: 'alert', hidden: true }, T('sale_discount_exceeds_price'))
      const ldBtn = (type, label) => h('button', { type: 'button', 'aria-pressed': 'false', data: { act: 'ld-' + type + '-' + pid }, on: { click: () => setLd({ type }) } }, label)
      const ldSeg = h('div', { class: 'seg2', role: 'group', 'aria-label': T('discount') }, ldBtn('pct', '%'), ldBtn('usd', '$'))
      const ldIn = h('input', { class: 'mb-in', type: 'text', inputmode: 'decimal', placeholder: '0.00', 'aria-label': T('discount') + ': ' + p.name, data: { act: 'ldisc-' + pid }, on: { blur: () => { const l = lineNow(); ldIn.value = l && l.ld ? l.ld.value : '' }, input: (e) => { const v = e.target.value.replace(',', '.').replace(/[^\d.]/g, ''); setLd({ value: v }) } } })
      const ldPre = h('i', null, '$')
      const ldBox = h('label', { class: 'mbox' }, ldPre, ldIn)
      const el = h('li', { class: 'line', data: { pid } },
        h('div', { class: 'line-top' },
          h('span', { class: 'line-name' }, p.name, lotEl),
          h('span', { class: 'line-shop' }, T('shop') + ' *'),
          h('button', { type: 'button', class: 'rm', 'aria-label': T('remove') + ': ' + p.name, data: { act: 'rm-' + pid }, on: { click: () => removeLine(pid) } }, ic('x'))),
        h('div', { class: 'line-mid' },
          h('div', { class: 'stepper' },
            h('button', { type: 'button', 'aria-label': T('less') + ': ' + p.name, data: { act: 'qty-minus-' + pid }, on: { click: () => setQty(pid, -1) } }, '-'),
            qty,
            h('button', { type: 'button', 'aria-label': T('more') + ': ' + p.name, data: { act: 'qty-plus-' + pid, hint: idx === 0 ? 'h_qty' : null }, on: { click: () => setQty(pid, 1) } }, '+')),
          h('label', { class: 'mbox' }, h('i', null, '$'), usdIn),
          h('label', { class: 'mbox' }, khrIn, h('i', { class: 'sfx' }, '\u17DB'))),
        h('div', { class: 'line-disc' },
          h('span', null, T('discount')),
          ldSeg,
          ldBox,
          ldClear),
        ldErr,
        h('div', { class: 'line-sum' }, h('span', { class: 'line-lab' }, T('line')), h('div', null, total, lr, ldSave)))
      return {
        el,
        update: (l) => {
          const off = core.lineOffCents(l, data.products)
          const net = l.qty * core.unitOf(l, data.products) - off
          const ld = l.ld
          if (document.activeElement !== qty) qty.value = String(l.qty)
          if (document.activeElement !== usdIn && document.activeElement !== khrIn) showPrice()
          lotEl.textContent = l.lot || ''
          tick(total, net, core.usd)
          lr.textContent = core.riel(net)
          ldSeg.querySelectorAll('button').forEach((b, i) => b.setAttribute('aria-pressed', String(!!ld && (i === 0 ? 'pct' : 'usd') === ld.type)))
          ldPre.textContent = ld && ld.type === 'pct' ? '%' : '$'
          ldIn.disabled = !ld
          ldIn.placeholder = ld && ld.type === 'pct' ? '0%' : '0.00'
          ldClear.hidden = !ld
          const bad = core.lineDiscBad(core.unitOf(l, data.products), ld)
          ldBox.classList.toggle('bad', bad)
          ldIn.setAttribute('aria-invalid', String(bad))
          ldErr.hidden = !bad
          ldSave.hidden = !off
          ldSave.textContent = off ? '\u2212' + core.usd(off) + ' ' + T('discount') : ''
          if (document.activeElement !== ldIn) ldIn.value = ld ? ld.value : ''
        }
      }
    }

    const list = h('ul', { class: 'lines' })
    const empty = h('div', { class: 'cart-empty' }, ic('pos', 'big'), h('p', null, T('cart_empty')), h('small', null, T('tap_product_to_add')))
    const summary = h('span', { class: 'cart-sum' })
    const clearBtn = h('button', { type: 'button', class: 'link-red', data: { act: 'clear-cart' }, on: { click: () => { st.cart = []; ctx.changed() } } }, T('clear_cart'))
    const bar = h('div', { class: 'cart-bar' }, summary, clearBtn)
    const paintCart = () => {
      const seen = {}
      st.cart.forEach((l, i) => {
        seen[l.pid] = true
        if (!rows[l.pid]) { rows[l.pid] = makeLine(l.pid, i); list.append(rows[l.pid].el) }
        rows[l.pid].update(l)
      })
      Object.keys(rows).forEach((pid) => { if (!seen[pid]) { rows[pid].el.remove(); delete rows[pid] } })
      empty.hidden = st.cart.length > 0
      bar.hidden = st.cart.length === 0
      const t = core.cartTotals(st.cart, st.discount, data.products)
      summary.textContent = T(st.cart.length === 1 ? 'item_one' : 'item_many', { count: st.cart.length }) + ' \u00B7 ' + T('total_qty', { quantity: t.qty })
    }

    const custHead = h('div', { class: 'cust-head' })
    const custIn = h('input', { class: 'inp', type: 'text', autocomplete: 'off', placeholder: T('search_customer'), 'aria-label': T('customer'), data: { act: 'cust-search', hint: 'h_customer' }, on: { input: (e) => { st.customer = null; st.custQ = e.target.value; ctx.changed() } } })
    const custClear = h('button', { type: 'button', class: 'cust-clear', data: { act: 'cust-clear' }, on: { click: () => { st.customer = null; st.custQ = ''; ctx.changed() } } }, T('clear'))
    const custList = h('ul', { class: 'cust-list', role: 'listbox', 'aria-label': T('customer'), hidden: true })
    const phoneIn = h('input', { class: 'inp', type: 'text', readonly: true, placeholder: T('phone'), 'aria-label': T('phone') })
    const addrIn = h('input', { class: 'inp', type: 'text', readonly: true, placeholder: T('address'), 'aria-label': T('address') })
    const custForm = h('div', { class: 'cust-form' }, h('div', { class: 'cust-search' }, custIn, custClear, custList), h('div', { class: 'cust-two', hidden: true }, phoneIn, addrIn))
    const showBtn = h('button', { type: 'button', class: 'link-grey', on: { click: () => { st.custShow = !st.custShow; ctx.changed() } } })
    const paintCust = () => {
      const c = st.customer ? ctx.customer(st.customer) : null
      custHead.replaceChildren(h('strong', null, T('customer')), ' ', c ? h('span', { class: 'cust-pick' }, c.name) : h('span', { class: 'opt-note' }, '(' + T('optional') + ')'), h('span', { class: 'grow' }), showBtn,
        ...(c ? [h('button', { type: 'button', class: 'ibtn flat sm', 'aria-label': T('edit_customer'), data: { act: 'cust-edit' }, on: { click: () => customerDialog(ctx, c, () => ctx.changed()) } }, ic('pencil'))] : []),
        h('button', { type: 'button', class: 'link-blue', data: { act: 'cust-new' }, on: { click: () => customerDialog(ctx, null, (n) => { st.customer = n.id; st.custQ = ''; ctx.changed() }) } }, T('add_new')))
      showBtn.textContent = st.custShow ? T('hide') : T('show')
      custForm.hidden = !st.custShow
      if (document.activeElement !== custIn) custIn.value = c ? c.name : st.custQ
      custClear.hidden = !(c || st.custQ)
      phoneIn.value = c ? c.phone : ''
      custForm.querySelector('.cust-two').hidden = !c
      const q = st.custQ.trim().toLowerCase().replace(/[\s-]/g, '')
      custList.replaceChildren()
      if (!c && q) {
        const hits = ctx.customers().filter((x) => x.name.toLowerCase().replace(/[\s-]/g, '').includes(q) || x.phone.replace(/[\s-]/g, '').includes(q))
        hits.forEach((x) => custList.append(h('li', { role: 'none' }, h('button', { type: 'button', role: 'option', data: { act: 'cust-' + x.id }, on: { click: () => { st.customer = x.id; st.custQ = ''; ctx.changed() } } }, x.name, h('small', null, x.phone)))))
        if (!hits.length) custList.append(h('li', { class: 'cust-none' }, T('no_match')))
      }
      custList.hidden = !custList.children.length
    }

    const memBox = h('div', { class: 'mem' })
    const loyaltyRow = h('div', { class: 'loy' })
    const loySw = h('button', { type: 'button', role: 'switch', class: 'sw-lite', 'aria-checked': 'true', 'aria-label': T('loyalty_count'), on: { click: () => { st.loyalty = !st.loyalty; ctx.changed() } } }, h('i'))
    loyaltyRow.append(h('span', null, T('loyalty_count')), loySw)
    const setUnits = (n, keepFocus) => {
      st.units = n
      ctx.changed()
      if (keepFocus) { const i = memBox.querySelector('[data-act="mem-units"]'); if (i) { i.focus(); i.setSelectionRange(i.value.length, i.value.length) } }
    }
    const paintMem = () => {
      const c = st.customer ? ctx.customer(st.customer) : null
      memBox.replaceChildren()
      if (!c) { st.units = 0; st.discount.mem = 0 }
      if (c) {
        const gross = core.cartTotals(st.cart, { type: 'pct', value: '' }, data.products).gross
        const room = gross - core.discountCents(gross, st.discount)
        const cap = Math.min(Math.floor(c.points / 100), Math.ceil(room / 100))
        st.units = Math.max(0, Math.min(st.units || 0, cap))
        st.discount.mem = st.units * 100
      }
      if (!c) {
        memBox.append(h('div', { class: 'mem-line' }, T('member_select'), h('button', { type: 'button', class: 'info', 'aria-label': T('member_hint'), on: { click: () => ctx.toast('member_hint') } }, ic('info'))))
      } else {
        const units = Math.floor(c.points / 100)
        memBox.append(
          h('div', { class: 'mem-top' }, h('strong', { class: 'mono' }, c.member), h('span', null, T('balance') + ': ' + c.points.toFixed(2) + ' ' + T('points'))),
          h('div', { class: 'mem-mid' },
            h('label', { class: 'mem-units' }, h('span', null, T('units')), h('input', { class: 'inp', type: 'text', inputmode: 'numeric', autocomplete: 'off', value: st.units ? String(st.units) : '', 'aria-label': T('units'), data: { act: 'mem-units' }, on: { input: (e) => { const v = e.target.value.replace(/\D/g, '').slice(0, 4); e.target.value = v; setUnits(Number(v || 0), true) } } })),
            h('div', { class: 'mem-rule' }, h('p', null, T('one_unit') + ' = 100 ' + T('points') + ' = $1.00'), h('p', null, T('avail_units') + ': ' + units), h('p', null, T('membership_h') + ': ' + core.usd(st.units * 100) + ' / ' + core.riel(st.units * 100)))),
          h('div', { class: 'mem-acts' }, h('button', { type: 'button', data: { act: 'mem-clear' }, on: { click: () => setUnits(0) } }, T('clear')), h('i', null), h('button', { type: 'button', data: { act: 'mem-max' }, on: { click: () => setUnits(9999) } }, T('use_max'))))
      }
      memBox.classList.toggle('on', !!c)
      loyaltyRow.hidden = !c
      loySw.setAttribute('aria-checked', String(!!st.loyalty))
    }

    const discInput = h('input', { class: 'mb-in', type: 'text', inputmode: 'decimal', placeholder: '0.00', 'aria-label': T('discount'), value: st.discount.value, data: { act: 'disc-input' }, on: { input: (e) => { clampPct(e.target); st.discount.src = 'usd'; st.discount.raw = e.target.value; ctx.changed() } } })
    const clampPct = (inp) => {
      if (st.discount.type === 'pct' && Number(inp.value.replace(',', '.')) > 100) inp.value = '100'
      return inp.value
    }
    const discPre = h('i', null)
    const discKhr = h('input', { class: 'mb-in', type: 'text', inputmode: 'numeric', placeholder: '0', 'aria-label': T('discount') + ' \u17DB', data: { act: 'disc-khr' }, on: { input: (e) => { e.target.value = e.target.value.replace(/\D/g, ''); st.discount.src = 'khr'; st.discount.raw = e.target.value; ctx.changed() } } })
    const rawUsd = () => {
      const d = st.discount
      if (d.src === 'khr') return core.khrToUsd(d.raw)
      return d.raw == null ? d.value : d.raw
    }
    const discKhrBox = h('label', { class: 'mbox' }, discKhr, h('i', { class: 'sfx' }, '\u17DB'))
    const discErr = h('p', { class: 'err disc-err', role: 'alert', hidden: true }, T('disc_too_big'))
    const discNote = h('p', { class: 'disc-note' }, T('disc_note_pct'))
    const grossNow = () => core.cartTotals(st.cart, { type: 'pct', value: '' }, data.products).gross
    const checkDisc = (typed) => {
      const bad = core.discountTooBig(grossNow(), { type: st.discount.type, value: typed })
      discInput.parentElement.classList.toggle('bad', bad)
      discInput.setAttribute('aria-invalid', String(bad))
      discErr.hidden = !bad
      return bad
    }
    const discSeg = h('div', { class: 'seg2 big', role: 'group', 'aria-label': T('discount') },
      h('button', { type: 'button', 'aria-pressed': 'false', data: { act: 'disc-pct', hint: 'h_discount' }, on: { click: () => setDiscType('pct') } }, '%'),
      h('button', { type: 'button', 'aria-pressed': 'true', data: { act: 'disc-usd' }, on: { click: () => setDiscType('usd') } }, '$'))
    const setDiscType = (v) => {
      const d = st.discount
      const keep = d.src === 'khr' && v === 'pct' ? '' : rawUsd()
      d.type = v
      d.src = 'usd'
      d.raw = keep
      ctx.changed()
    }
    const discRow = h('div', { class: 'disc-row2' }, discSeg, h('label', { class: 'mbox grow' }, discPre, discInput), discKhrBox)

    const dvOf = () => { if (!st.discount.dv) st.discount.dv = { on: false, open: true, rider: '', fee: '', by: 'customer', cost: '' }; return st.discount.dv }
    const deliverySw = h('button', { type: 'button', role: 'switch', class: 'sw-lite orange', 'aria-checked': 'false', 'aria-label': T('delivery_row'), data: { act: 'dv-switch' }, on: { click: () => { const d = dvOf(); d.on = !d.on; ctx.changed() } } }, h('i'))
    const dvShow = h('button', { type: 'button', class: 'link-grey', data: { act: 'dv-show' }, on: { click: () => { const d = dvOf(); d.open = !d.open; ctx.changed() } } })
    const dvChips = h('span', { class: 'dv-chips' })
    const dvHead = h('div', { class: 'cart-sec row' }, h('strong', null, T('delivery_row')), dvChips, h('span', { class: 'grow' }), dvShow, deliverySw)
    const dvSearch = h('input', { class: 'inp', type: 'text', autocomplete: 'off', placeholder: T('search') + '...', 'aria-label': T('rider_contact'), data: { act: 'dv-rider' }, on: { input: (e) => { dvOf().rider = e.target.value; dvDrop.open = true; ctx.changed() }, focus: () => { dvDrop.open = true; ctx.changed() } } })
    const dvClear = h('button', { type: 'button', class: 'cust-clear', data: { act: 'dv-clear' }, on: { click: () => { dvOf().rider = ''; ctx.changed() } } }, T('clear'))
    const dvDrop = { open: false }
    const dvList = h('ul', { class: 'cust-list', role: 'listbox', 'aria-label': T('rider_contact'), hidden: true })
    const dvFee = h('input', { class: 'mb-in', type: 'text', inputmode: 'decimal', autocomplete: 'off', placeholder: '0.00', 'aria-label': T('delivery_fee'), data: { act: 'dv-fee' }, on: { input: (e) => { const v = e.target.value.replace(',', '.').replace(/[^\d.]/g, ''); e.target.value = v; dvOf().fee = v; ctx.changed() } } })
    const dvBy = (by, label) => h('button', { type: 'button', 'aria-pressed': 'false', data: { act: 'dv-by-' + by }, on: { click: () => { dvOf().by = by; ctx.changed() } } }, label)
    const dvSeg = h('div', { class: 'seg2', role: 'group', 'aria-label': T('fee_paid_by') }, dvBy('customer', T('fee_by_customer')), dvBy('store', T('fee_by_store')))
    const dvNote = h('p', { class: 'dv-note' })
    const dvPanel = h('div', { class: 'dv-panel' },
      h('div', { class: 'dv-lab' }, h('span', null, T('rider_contact')), h('span', null, T('delivery_fee'))),
      h('div', { class: 'dv-line' }, h('div', { class: 'cust-search' }, dvSearch, dvClear, dvList), h('label', { class: 'mbox dv-fee' }, h('i', null, '$'), dvFee)),
      h('div', { class: 'dv-line' }, h('span', { class: 'dv-lab1' }, T('fee_paid_by')), dvSeg, null),
      dvNote)
    const feeCents = () => { const d = dvOf(); return d.on && d.by === 'customer' ? core.toCents(d.fee) : 0 }
    const paintDv = () => {
      const d = dvOf()
      const fee = core.toCents(d.fee)
      st.discount.fee = feeCents()
      deliverySw.setAttribute('aria-checked', String(d.on))
      dvShow.hidden = !d.on
      dvShow.textContent = d.open ? T('hide') : T('show')
      dvChips.replaceChildren(...(d.on && d.rider ? [h('span', { class: 'dv-chip' }, d.rider)] : []), ...(d.on && fee > 0 ? [h('span', { class: 'dv-chip ' + (d.by === 'customer' ? 'cus' : 'sto') }, core.usd(fee))] : []))
      dvPanel.hidden = !(d.on && d.open) || st.view === 'products'
      dvSeg.querySelectorAll('button').forEach((b, i) => b.setAttribute('aria-pressed', String((i === 0 ? 'customer' : 'store') === d.by)))
      if (document.activeElement !== dvSearch) dvSearch.value = d.rider
      if (document.activeElement !== dvFee) dvFee.value = d.fee
      dvClear.hidden = !d.rider
      const q = d.rider.trim().toLowerCase()
      const hits = (data.riders || []).filter((r) => !q || r.name.toLowerCase().includes(q) || r.phone.replace(/\s/g, '').includes(q.replace(/\s/g, '')))
      dvList.replaceChildren(...hits.map((r) => h('li', { role: 'none' }, h('button', { type: 'button', role: 'option', data: { act: 'dv-pick-' + r.phone.replace(/\D/g, '') }, on: { click: () => { d.rider = r.name; dvDrop.open = false; ctx.changed() } } }, r.name, h('small', null, r.phone)))))
      dvList.hidden = !(dvDrop.open && d.rider !== (hits[0] && hits[0].name) && hits.length > 0)
      dvNote.hidden = fee <= 0
      dvNote.textContent = fee > 0 ? core.usd(fee) + ' (' + core.riel(fee) + ') ' + T(d.by === 'customer' ? 'added_to_total' : 'absorbed_by_store') : ''
      dvNote.className = 'dv-note ' + (d.by === 'customer' ? 'cus' : 'sto')
    }

    const subV = h('span', null)
    const offV = h('span', null)
    const offRow = h('div', { class: 'tot-row off' }, h('span', null, T('discount')), offV)
    const memV = h('span', null)
    const memRow = h('div', { class: 'tot-row off mem-off' }, h('span', null, T('membership_discount')), memV)
    const totV = h('strong', { class: 'tot-usd' })
    const totR = h('span', { class: 'tot-riel', data: { hint: 'h_riel' }, tabindex: '0' })
    const feeRow = h('div', { class: 'tot-row dv-row' }, h('span', null, T('delivery_row')), h('span', null))
    const paintTotals = () => {
      paintDv()
      const t = core.cartTotals(st.cart, st.discount, data.products)
      feeRow.hidden = !t.fee
      feeRow.lastChild.textContent = '+' + core.usd(t.fee)
      tick(subV, t.gross, core.usd)
      offRow.hidden = t.off - t.mem === 0
      tick(offV, t.off - t.mem, (c) => '\u2212' + core.usd(c))
      memRow.hidden = t.mem === 0
      tick(memV, t.mem, (c) => '\u2212' + core.usd(c))
      tick(totV, t.total, core.usd)
      totR.textContent = '(' + core.riel(t.total) + ')'
    }

    const listId = 'demo-pay-methods' + (listSeq ? '-' + listSeq : '')
    listSeq += 1
    const methodLabel = (m) => T('m_' + m)
    const methodList = h('datalist', { id: listId }, core.METHODS.map((m) => h('option', { value: methodLabel(m) })))
    const payRowsEl = h('div', { class: 'pay-rows' })
    const rowMap = new Map()
    const mkPayRow = (p) => {
      const method = h('input', { class: 'inp pm-in', type: 'text', list: listId, autocomplete: 'off', placeholder: T('rpt_payment'), on: { change: (e) => {
        const hit = core.METHODS.find((m) => methodLabel(m).toLowerCase() === e.target.value.trim().toLowerCase())
        if (hit) { p.method = hit; if (hit === 'cash' && p.khr) p.khr = String(Math.floor(Number(p.khr) / 100) * 100 || '') }
        ctx.changed()
      } } })
      const usd = h('input', { class: 'mb-in', type: 'text', inputmode: 'decimal', placeholder: '0.00', on: { input: (e) => { p.usd = e.target.value; ctx.changed() } } })
      const khr = h('input', { class: 'mb-in', type: 'text', inputmode: 'numeric', placeholder: '0', on: { input: (e) => { p.khr = e.target.value.replace(/\D/g, ''); if (p.usd == null) p.usd = ''; ctx.changed() } } })
      const khrBox = h('label', { class: 'mbox' }, khr, h('i', { class: 'sfx' }, '\u17DB'))
      const x = h('button', { type: 'button', class: 'pay-x', on: { click: () => { st.pays.splice(st.pays.indexOf(p), 1); ctx.changed() } } }, ic('x'))
      const err = h('p', { class: 'pay-err', role: 'alert', hidden: true }, T('riel_cash_error'))
      const row = h('div', { class: 'pay-line' }, h('div', { class: 'pay-row' }, method, h('label', { class: 'mbox' }, h('i', null, '$'), usd), khrBox, x), err)
      return { row, method, usd, khr, khrBox, x, err }
    }
    const totalNow = () => core.cartTotals(st.cart, st.discount, data.products).total
    const addPay = () => {
      const t = totalNow()
      if (st.pays[0].usd == null) st.pays[0].usd = t ? (t / 100).toFixed(2) : ''
      st.pays.push({ method: core.METHODS[0], usd: '', khr: '' })
      ctx.changed()
    }
    const exact = (cur) => () => {
      const t = totalNow()
      const f = st.pays[0]
      st.pays.length = 0
      st.pays.push(f)
      if (cur === 'usd') { f.usd = (t / 100).toFixed(2); f.khr = '' } else { f.usd = ''; f.khr = String(core.exactRielTender(t, f.method === 'cash')) }
      st.chg = { usd: '', khr: '' }
      ctx.changed()
    }
    let lastTn = null
    const chgUsdIn = h('input', { class: 'mb-in', type: 'text', inputmode: 'decimal', placeholder: '0.00', 'aria-label': T('change_given') + ' $', data: { act: 'chg-usd' }, on: { input: (e) => { st.chg.usd = e.target.value; ctx.changed() } } })
    const chgKhrIn = h('input', { class: 'mb-in', type: 'text', inputmode: 'numeric', placeholder: '0', 'aria-label': T('change_given') + ' \u17DB', data: { act: 'chg-khr' }, on: {
      input: (e) => { st.chg.khr = e.target.value.replace(/\D/g, ''); ctx.changed() },
      blur: () => { st.chg.khr = String(Math.floor((Number(st.chg.khr) || 0) / 100) * 100); ctx.changed() } } })
    const useBtn = h('button', { type: 'button', class: 'link-blue sm', data: { act: 'chg-computed' }, on: { click: () => { if (!lastTn) return; st.chg = { usd: lastTn.chg > 0 ? (lastTn.chg / 100).toFixed(2) : '', khr: '' }; ctx.changed() } } })
    const cashV = h('span', null)
    const cashLine = h('div', { class: 'tn-cash' }, h('span', null, T('pos_cash_change')), cashV)
    const shortV = h('div', { class: 'tn-short' })
    const okBox = h('div', { class: 'tn-ok' },
      h('div', { class: 'tn-top' }, h('span', null, T('change_given') + ':'), useBtn),
      cashLine,
      h('div', { class: 'tn-in' }, h('label', { class: 'mbox' }, h('i', null, '$'), chgUsdIn), h('label', { class: 'mbox' }, chgKhrIn, h('i', { class: 'sfx' }, '\u17DB'))))
    const noBox = h('div', { class: 'tn-no' }, h('span', null, T('change') + ':'), shortV)
    const tender = h('div', { class: 'tender', hidden: true, 'aria-live': 'polite' }, okBox, noBox)
    const payBlock = h('div', { class: 'pay' },
      h('div', { class: 'pay-head' }, h('strong', null, T('payment_methods')), h('button', { type: 'button', class: 'link-blue', data: { act: 'pay-add' }, on: { click: addPay } }, '+ ' + T('add_payment_method'))),
      methodList, payRowsEl,
      h('div', { class: 'pay-exact' }, h('button', { type: 'button', data: { act: 'pay-exact-usd' }, on: { click: exact('usd') } }, T('exact') + ' $'), h('i'), h('button', { type: 'button', data: { act: 'pay-exact-khr' }, on: { click: exact('khr') } }, T('exact') + ' \u17DB')),
      tender)
    const paintPay = () => {
      const t = totalNow()
      const seen = new Set()
      st.pays.forEach((p, i) => {
        let r = rowMap.get(p)
        if (!r) { r = mkPayRow(p); rowMap.set(p, r) }
        seen.add(p)
        const sfx = i ? '-' + (i + 1) : ''
        const nth = i ? ' ' + (i + 1) : ''
        r.method.dataset.act = 'pay-method' + sfx
        r.usd.dataset.act = 'pay-usd' + sfx
        r.khr.dataset.act = 'pay-khr' + sfx
        r.x.dataset.act = 'pay-remove' + sfx
        r.method.setAttribute('aria-label', T('rpt_payment') + nth)
        r.usd.setAttribute('aria-label', T('payment_methods') + ' $' + nth)
        r.khr.setAttribute('aria-label', T('payment_methods') + ' \u17DB' + nth)
        r.x.setAttribute('aria-label', T('remove') + ' ' + methodLabel(p.method) + nth)
        r.x.disabled = st.pays.length === 1
        if (document.activeElement !== r.method) r.method.value = methodLabel(p.method)
        if (document.activeElement !== r.usd) r.usd.value = p.usd == null ? (i === 0 && t ? (t / 100).toFixed(2) : '') : p.usd
        if (document.activeElement !== r.khr) r.khr.value = p.khr
        const bad = p.method === 'cash' && !core.rielCashValid(p.khr)
        r.khrBox.classList.toggle('bad', bad)
        r.err.hidden = !bad
        if (payRowsEl.children[i] !== r.row) payRowsEl.insertBefore(r.row, payRowsEl.children[i] || null)
      })
      rowMap.forEach((r, p) => { if (!seen.has(p)) { r.row.remove(); rowMap.delete(p) } })
      const tn = core.tenderOf(st.pays, t)
      lastTn = tn
      const touched = st.pays.some((p) => p.usd != null || Number(p.khr) > 0)
      tender.hidden = !(touched && (tn.usd > 0 || tn.khr > 0))
      okBox.hidden = !tn.covers
      noBox.hidden = tn.covers
      shortV.textContent = core.usd(tn.short) + ' ' + T('short')
      useBtn.textContent = T('use_computed') + ': ' + core.usd(tn.chg) + (tn.chgKhr > 1 ? ' / ' + core.group(tn.chgKhr) + '\u17DB' : '')
      cashLine.hidden = tn.cashChgKhr <= 0
      cashV.textContent = core.group(tn.cashChgKhr) + '\u17DB'
      chgUsdIn.placeholder = tn.chg > 0 ? (tn.chg / 100).toFixed(2) : '0.00'
      if (document.activeElement !== chgUsdIn) chgUsdIn.value = st.chg.usd
      if (document.activeElement !== chgKhrIn) chgKhrIn.value = st.chg.khr
    }

    const complete = h('button', { type: 'button', class: 'btn-go', data: { act: 'complete', hint: 'h_complete' }, on: { click: () => ctx.record() } }, T('complete_sale'))

    const openScan = () => {
      const body = h('div', { class: 'scan' },
        h('div', { class: 'scan-view', 'aria-hidden': 'true' }, ic('scan', 'big')),
        h('p', null, T('scan_sample')),
        h('div', { class: 'scan-list' }, data.products.map((p) => h('button', { type: 'button', class: 'btn-line', data: { act: 'scan-' + p.id }, on: { click: () => { ctx.closeModal(); st.search = p.barcode; searchBox.value = p.barcode; buildGrid() } } }, h('span', { class: 'mono' }, p.barcode), ' ', p.name))))
      ctx.modal({ raw: win(ctx, T('scan_barcode'), body, null), label: T('scan_barcode'), cls: 'win-back', focus: null })
    }
    const filterBtn = h('button', { type: 'button', class: 'ibtn', 'aria-label': T('filters'), data: { act: 'filter' } }, ic('filter'))
    const filterMenu = popover(filterBtn, (close, paint) => {
      const cats = data.products.map((p) => p.category).filter((c, i, a) => a.indexOf(c) === i)
      const pick = (key) => (v) => { st.f[key] = v; filterBtn.classList.toggle('on', st.f.stock !== 'all' || st.f.cat !== 'all'); buildGrid(); paint() }
      return [
        popOptions(T('stock'), [['all', 'all'], ['in_stock', 'in_stock'], ['healthy', 'healthy_stock'], ['low', 'low_stock'], ['out', 'out_of_stock']].map(([v, k]) => ({ v, label: T(k), on: st.f.stock === v })), pick('stock'), 'fstock'),
        popOptions(T('category'), [{ v: 'all', label: T('all'), on: st.f.cat === 'all' }].concat(cats.map((c) => ({ v: c, label: c, on: st.f.cat === c }))), pick('cat'), 'fcat')]
    }, 'right')

    const searchBox = h('input', { class: 'inp', type: 'text', placeholder: comp(ctx, 'search', 'products') + '...', 'aria-label': comp(ctx, 'search', 'products'), value: st.search, data: { act: 'search', hint: 'h_search' }, on: { input: (e) => { st.search = e.target.value; buildGrid() } } })
    const pgRange = h('span', { class: 'pg-range' })
    const pager = h('div', { class: 'pager', 'aria-hidden': 'true' }, h('button', { type: 'button', tabindex: '-1', disabled: true }, ic('chevL'), T('back')), pgRange, h('span', { class: 'pg-box' }, '1'), h('span', null, '/ 1'), h('button', { type: 'button', tabindex: '-1', disabled: true }, T('next'), ic('chevR')))
    const productsPane = h('div', { class: 'tl-products' },
      h('div', { class: 'tl-search' }, searchBox,
        h('button', { type: 'button', class: 'ibtn', 'aria-label': T('scan'), data: { act: 'scan' }, on: { click: openScan } }, ic('scan')),
        filterMenu),
      pager, grid)

    const badge = h('span', { class: 'badge' })
    const orderStrip = h('div', { class: 'order-strip' })
    const saveOrder = () => { const snap = {}; ORDER_KEYS.forEach((k) => { snap[k] = st[k] }); st.orders[st.cur].snap = snap }
    const loadOrder = (i) => { const s = st.orders[i].snap || freshOrder(); ORDER_KEYS.forEach((k) => { st[k] = s[k] }); st.cur = i }
    const switchOrder = (i) => { if (i === st.cur) return; saveOrder(); loadOrder(i); ctx.changed() }
    const addOrder = () => {
      if (st.orders.length >= 6) { ctx.toast('orders_max'); return }
      saveOrder()
      st.orders.push({ snap: null })
      loadOrder(st.orders.length - 1)
      ctx.changed()
    }
    const closeOrder = (i) => {
      if (st.orders.length < 2) return
      saveOrder()
      st.orders.splice(i, 1)
      loadOrder(Math.min(i === st.cur ? Math.max(0, i - 1) : (i < st.cur ? st.cur - 1 : st.cur), st.orders.length - 1))
      ctx.changed()
    }
    const paintOrders = () => {
      const nodes = st.orders.map((o, i) => {
        const n = (i === st.cur ? st.cart : (o.snap ? o.snap.cart : [])).reduce((s, l) => s + l.qty, 0)
        const on = i === st.cur
        const chip = h('button', { type: 'button', class: 'order-chip' + (on ? '' : ' idle'), 'aria-pressed': String(on), data: { act: 'order-' + (i + 1) }, on: { click: () => switchOrder(i) } }, T('pos_order_n', { n: i + 1 }), ' ', h('span', { class: 'badge b-in', hidden: n === 0 }, String(n)))
        return h('span', { class: 'otab' }, chip, st.orders.length > 1 ? h('button', { type: 'button', class: 'otab-x', 'aria-label': T('close') + ' ' + T('pos_order_n', { n: i + 1 }), data: { act: 'order-close-' + (i + 1) }, on: { click: () => closeOrder(i) } }, ic('x')) : null)
      })
      nodes.push(h('button', { type: 'button', class: 'order-add', 'aria-label': T('new_order'), data: { act: 'order-add' }, on: { click: addOrder } }, ic('plus')))
      orderStrip.replaceChildren(...nodes)
    }
    const fmtPair = (pair) => core.group(pair[0]) + '\u17DB \u00B7 ' + core.usd(pair[1] * 100)
    const openShift = () => {
      const view = { sel: null, q: '' }
      const bodyEl = h('div', { class: 'shift-body' })
      const cell = (label, value) => h('div', null, h('dt', null, label), h('dd', null, value))
      const dayOf = (s) => core.fmtDate(core.addDays(ctx.today, -s.ago))
      const card = (s, detail) => h('section', { class: 'sh-card' },
        h('div', { class: 'sh-hdr' }, h('strong', null, dayOf(s)), h('small', { class: 'mono' }, s.code), h('span', null, data.cashier), h('span', null, data.shop.name), h('span', { class: 'sh-pill' + (s.close ? '' : ' open') }, s.close ? T('shift_status_closed') : T('shift_status_open'))),
        h('dl', { class: 'sh-dl' }, cell(T('shift_open_time'), s.open), cell(T('shift_close_time'), s.close || T('shift_status_open')), cell(T('shift_before'), fmtPair(s.before)),
          cell(T('shift_recon_additional_cash'), (s.added[0] || s.added[1] ? '+ ' : '') + fmtPair(s.added)), cell(T('shift_after'), s.after ? fmtPair(s.after) : '\u2014')),
        detail ? h('div', { class: 'sh-more' }, h('strong', null, T('shift_cash_breakdown')),
          h('dl', { class: 'sh-dl two' }, cell(T('shift_before'), fmtPair(s.before)), cell(T('shift_after'), s.after ? fmtPair(s.after) : '\u2014'))) : null)
      const paintShift = () => {
        const head = box.querySelector('.win-head strong')
        if (view.sel) {
          const s = view.sel
          head.textContent = dayOf(s) + ' \u00B7 ' + s.code
          bodyEl.replaceChildren(
            h('button', { type: 'button', class: 'btn-line', data: { act: 'shift-back' }, on: { click: () => { view.sel = null; paintShift() } } }, ic('chevL'), ' ', T('back')),
            card(s, true),
            h('section', null, h('strong', null, T('shift_amendments')), h('p', { class: 'sh-none' }, T('shift_no_amendments'))))
          return
        }
        head.textContent = T('shift_history')
        bodyEl.replaceChildren(
          h('input', { class: 'inp', type: 'text', autocomplete: 'off', placeholder: T('shift_search_placeholder'), 'aria-label': T('shift_search_placeholder'), value: view.q, data: { act: 'shift-search' }, on: { input: (e) => { view.q = e.target.value; paintRows() } } }),
          h('p', { class: 'sh-own' }, T('shift_history_own')),
          h('div', { class: 'sh-list' }))
        const paintRows = () => {
          const list = bodyEl.querySelector('.sh-list')
          const qq = view.q.trim().toLowerCase()
          const hits = (data.shifts || []).filter((s) => !qq || (s.code + ' ' + data.cashier).toLowerCase().includes(qq))
          list.replaceChildren(...(hits.length ? hits.map((s) => h('button', { type: 'button', class: 'sh-row', data: { act: 'shift-' + s.code }, on: { click: () => { view.sel = s; paintShift() } } }, card(s, false))) : [h('p', { class: 'sh-none' }, T('shift_history_empty'))]))
        }
        paintRows()
      }
      const box = win(ctx, T('shift_history'), bodyEl, null)
      paintShift()
      ctx.modal({ raw: box, label: T('shift_history'), cls: 'win-back', focus: null })
    }
    const shiftBtn = h('button', { type: 'button', class: 'btn-line', data: { act: 'shift' }, on: { click: openShift } }, T('shift'))
    const cartHead = h('div', { class: 'cart-head' }, orderStrip, shiftBtn)
    const subTabs = h('div', { class: 'sub-tabs', role: 'group' }, [['products', 'products'], ['all', 'all'], ['details', 'details']].map(([v, k]) => h('button', { type: 'button', 'aria-pressed': String(st.view === v), data: { act: 'view-' + v }, on: { click: () => { st.view = v; ctx.changed() } } }, T(k))))
    const paintView = () => {
      subTabs.querySelectorAll('button').forEach((b, i) => b.setAttribute('aria-pressed', String(['products', 'all', 'details'][i] === st.view)))
      const itemsOff = st.view === 'details'
      bar.hidden = itemsOff || st.cart.length === 0
      list.hidden = itemsOff
      empty.hidden = itemsOff || st.cart.length > 0
      cartBody.querySelectorAll('.cart-sec').forEach((e) => { e.hidden = st.view === 'products' })
    }
    const cartBody = h('div', { class: 'cart-body' },
      bar, list, empty,
      h('div', { class: 'cart-sec' }, custHead, custForm),
      h('div', { class: 'cart-sec' }, h('p', { class: 'lab' }, T('membership_h')), memBox, loyaltyRow),
      h('div', { class: 'cart-sec' }, h('p', { class: 'lab' }, T('discount')), discRow, discNote, discErr),
      dvHead, dvPanel,
      h('div', { class: 'cart-sec tot' },
        h('div', { class: 'tot-box' }, h('div', { class: 'tot-row' }, h('span', null, T('subtotal')), subV), offRow, memRow, feeRow,
          h('div', { class: 'tot-main' }, h('span', null, T('total')), h('div', { class: 'tot-vals' }, h('span', null, totV, ' ', totR)))),
        payBlock))
    const cartFoot = h('div', { class: 'cart-foot' },
      h('div', { class: 'cue' }, T('stock_effect'), popover(h('button', { type: 'button', class: 'info', 'aria-label': T('stock_effect'), data: { act: 'stock-effect' } }, ic('info')), () => [h('p', { class: 'popm-p' }, T('completed') + ': ' + T('status_done_desc')), h('p', { class: 'popm-p' }, T('not_paid') + ': ' + T('status_unpaid_desc')), h('p', { class: 'popm-p' }, T('awaiting_delivery') + ': ' + T('status_deliv_desc'))], 'above')),
      complete)
    const cartPane = h('div', { class: 'tl-cart' }, cartHead, subTabs, cartBody, cartFoot)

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
      const rawNow = rawUsd()
      const badNow = checkDisc(rawNow)
      st.discount.value = badNow ? '' : rawNow
      paintPills()
      paintCart()
      paintCust()
      paintMem()
      paintTotals()
      paintPay()
      paintOrders()
      paintView()
      pgRange.textContent = '1-' + data.products.length + ' / ' + data.products.length
      discSeg.querySelectorAll('button').forEach((b, i) => b.setAttribute('aria-pressed', String((i === 0 ? 'pct' : 'usd') === st.discount.type)))
      discPre.textContent = st.discount.type === 'usd' ? '$' : '%'
      discKhrBox.hidden = st.discount.type !== 'usd'
      discNote.hidden = st.discount.type !== 'pct'
      if (document.activeElement !== discInput) discInput.value = st.discount.src === 'khr' ? (st.discount.value ? String(Math.round(Number(st.discount.value) * 100) / 100) : '') : rawNow
      if (document.activeElement !== discKhr) discKhr.value = st.discount.src === 'khr' ? (st.discount.raw || '') : (st.discount.type === 'usd' && st.discount.value ? String(Math.round(Number(st.discount.value) * core.RATE)) : '')
      const n = st.cart.reduce((s, l) => s + l.qty, 0)
      badge.textContent = String(n)
      badge.hidden = n === 0
      if (root0._paintTabs) root0._paintTabs()
      complete.classList.toggle('dim', st.cart.length === 0)
    }
    buildGrid()
    host.append(root0)
    paint()
    return { refresh: paint, bump: () => { const t = phone ? badge : (orderStrip.querySelector('.order-chip[aria-pressed="true"] .badge') || badge); t.classList.remove('bump'); void t.offsetWidth; t.classList.add('bump') } }
  }

  let listSeq = 0
  const STUB_ON = { dl_contact: 1, dl_dname: 1, dl_dphone: 1, dl_addr: 1, dl_fee: 1, it_qty: 1, it_price: 1, it_disc: 1, it_sep: 1, tt_mem: 1, tt_points: 1, tt_tax: 1, tt_deliv: 1, tt_paid: 1, tt_change: 1 }
  const isOn = (show, key) => (Object.prototype.hasOwnProperty.call(show, key) ? !!show[key] : !!STUB_ON[key])
  const isLive = (key) => Object.prototype.hasOwnProperty.call(DEFAULT_LIVE, key)
  const DEFAULT_LIVE = { subtotal: 1, discount: 1, tkhr: 1 }
  const FIELDS = [
    ['g_header', [['name', 'f_business_name', 'd_business_name'], ['address', 'f_address', 'd_address'], ['phone', 'f_phone', 'd_phone'], ['email', 'f_email', 'd_email'], ['tax', 'f_tax_id', 'd_tax_id']]],
    ['g_order', [['number', 'f_receipt_number', 'd_receipt_number'], ['date', 'show_date', 'd_date'], ['cashier', 'show_cashier', 'd_cashier'], ['payment', 'f_payment_method', 'd_payment_method'], ['rate', 'show_rate', 'd_rate']]],
    ['g_customer', [['cname', 'show_cname', 'd_cname'], ['cphone', 'show_cphone', 'd_cphone'], ['caddress', 'f_customer_address', 'd_caddress'], ['membership', 'f_membership', 'd_membership']]],
    ['g_delivery', [['dl_contact', 'l_dl_contact', 'x_dl_contact'], ['dl_dname', 'l_dl_dname', 'x_dl_dname'], ['dl_dphone', 'l_dl_dphone', 'x_dl_dphone'], ['dl_addr', 'l_dl_addr', 'x_dl_addr'], ['dl_fee', 'l_dl_fee', 'x_dl_fee']]],
    ['g_items', [['it_sku', 'l_it_sku', 'x_it_sku'], ['it_qty', 'l_it_qty', 'x_it_qty'], ['it_price', 'l_it_price', 'x_it_price'], ['it_khr', 'l_it_khr', 'x_it_khr'], ['it_disc', 'l_it_disc', 'x_it_disc'], ['it_sep', 'l_it_sep', 'x_it_sep']]],
    ['g_totals', [['subtotal', 'l_tt_subtotal', 'x_tt_subtotal'], ['discount', 'show_discount', 'x_tt_discount'], ['tt_dkhr', 'l_tt_dkhr', 'x_tt_dkhr'], ['tt_mem', 'l_tt_mem', 'x_tt_mem'], ['tt_mkhr', 'l_tt_mkhr', 'x_tt_mkhr'], ['tt_points', 'l_tt_points', 'x_tt_points'], ['tt_tax', 'l_tt_tax', 'x_tt_tax'], ['tt_deliv', 'l_tt_deliv', 'x_tt_deliv'], ['tt_dvkhr', 'l_tt_dvkhr', 'x_tt_dvkhr'], ['tkhr', 'l_tt_tkhr', 'x_tt_tkhr'], ['tt_paid', 'l_tt_paid', 'x_tt_paid'], ['tt_change', 'l_tt_change', 'x_tt_change']]]
  ]

  const paper = (ctx, sale) => {
    const { S, T, core: c, data } = ctx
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
    const t = { gross: sale.gross, off: sale.off - (sale.mem || 0), mem: sale.mem || 0, total: sale.total }
    const pd = sale.pay || { usd: sale.total, khr: 0 }
    const paidCents = pd.usd + Math.round(pd.khr * 100 / c.RATE)
    const methodText = (sale.methods || [sale.method]).map((m) => L('m_' + m)).join(' + ')
    const moneyOf = (usdC, khr) => (usdC > 0 ? h('span', null, c.usd(usdC), usdC > 0 && khr > 0 ? h('small', null, ' ' + c.group(khr) + '\u17DB') : null) : c.group(khr) + '\u17DB')
    const kids = []
    const head = []
    if (show.name) head.push(h('div', { class: 'rp-name' }, data.shop.name))
    if (show.address) head.push(h('div', null, data.shop.address))
    if (show.phone) head.push(h('div', null, data.shop.phone))
    if (show.email) head.push(h('div', null, data.shop.email))
    if (show.tax) head.push(h('div', null, L('rc_taxid') + ': ' + data.shop.tax))
    if (head.length) kids.push(h('div', { class: 'rp-head0' }, head))
    kids.push(h('div', { class: 'rp-eq', 'aria-hidden': 'true' }, '============================'))
    if (show.number) kids.push(row(L('rc_no') + ':', sale.receipt))
    if (show.date) kids.push(row(L('rc_date') + ':', date))
    if (show.cashier || show.rate) {
      const rate = show.rate ? h('small', null, '1 USD = ' + c.group(c.RATE) + '\u17DB') : null
      kids.push(row(show.cashier ? L('rc_cashier') + ':' : '', show.cashier ? h('span', null, data.cashier, rate ? ' \u00B7 ' : '', rate) : rate))
    }
    kids.push(rule('dash'))
    if (show.cname || (cust && (show.cphone || show.membership))) {
      if (show.cname) kids.push(row(L('rc_customer') + ':', cust ? cust.name : ctx.raw('walk_in', lang === 'km' ? 'km' : 'en')))
      if (show.cphone && cust) kids.push(row(L('rc_phone') + ':', cust.phone))
      if (show.membership && cust) kids.push(row(L('f_membership') + ':', h('span', { class: 'mono' }, cust.member)))
      kids.push(rule('dash'))
    }
    kids.push(h('div', { class: 'rp-head' }, h('span', null, L('rc_items') + ' (' + sale.lines.length + ')'), h('span', null, ctx.raw('rc_qty', lang === 'en' ? 'en' : 'km')), h('span', null, ctx.raw('rc_price', lang === 'en' ? 'en' : 'km')), h('span', null, ctx.raw('rc_total', lang === 'en' ? 'en' : 'km'))), rule('dash'))
    sale.lines.forEach((l, i) => {
      const p = data.products.find((x) => x.id === l[0])
      const pr = c.saleUnit(l, data.products)
      if (i > 0) kids.push(rule('sep'))
      kids.push(h('div', { class: 'rp-item' }, h('span', null, (i + 1) + '. ' + p.name), h('span', null, String(l[1])), h('span', null, c.usd(pr)), h('span', null, c.usd(pr * l[1] - (l[2] || 0)))))
    })
    if (show.subtotal) kids.push(row(L('rc_subtotal') + ':', c.usd(t.gross), 'rp-sub'))
    if (t.off && show.discount) kids.push(row(L('rc_discount') + ':', '\u2212' + c.usd(t.off)))
    if (t.mem && isOn(show, 'tt_mem')) kids.push(row(L('rc_memdisc'), '\u2212' + c.usd(t.mem), 'rp-mem'))
    if (sale.units && isOn(show, 'tt_points')) kids.push(row(L('rc_ptsred'), String(sale.units * 100)))
    kids.push(rule('thick'), h('div', { class: 'rp-total' }, h('span', null, L('rc_total')), h('span', null, h('strong', null, c.usd(t.total)), show.tkhr ? h('small', null, c.riel(t.total)) : null)), rule('thick'))
    if (isOn(show, 'tt_paid') && (pd.usd > 0 || pd.khr > 0) && !(sale.status === 'notpaid' && paidCents <= 0)) kids.push(row(L('rc_paid') + (show.payment ? ': ' + methodText : ':'), moneyOf(pd.usd, pd.khr), 'rp-sub'))
    if (sale.fee && isOn(show, 'tt_deliv')) kids.push(row(L('rc_delivery') + ':', '+' + c.usd(sale.fee)))
    if (sale.status === 'notpaid') kids.push(row(paidCents > 0 ? L('rc_balance') : L('rc_notpaid'), c.usd(Math.max(0, t.total - paidCents)), 'rp-sub'))
    const cg = sale.chg
    if (isOn(show, 'tt_change') && cg && (cg.usd > 0 || cg.khr > 0)) kids.push(row(L('rc_change'), moneyOf(cg.usd, cg.khr), 'rp-sub'))
    kids.push(h('div', { class: 'rp-foot' }, h('div', { 'aria-hidden': 'true' }, '----------------------------'),
      lang !== 'en' ? h('p', { lang: 'km' }, ctx.raw('rc_thanks', 'km')) : null,
      lang !== 'km' ? h('p', { lang: 'en' }, ctx.raw('rc_thanks', 'en')) : null,
      h('div', { 'aria-hidden': 'true' }, '----------------------------')))
    return h('div', { class: 'rp-paper', 'data-rl': lang, 'aria-label': T('receipt') }, kids)
  }

  let cleanPrev = null
  let pdfPending = false
  const printReceipt = (ctx, stage) => {
    const src = stage.querySelector('.rp-paper')
    if (!src || !stage.isConnected || typeof window.print !== 'function') { ctx.toast('print_unavailable'); return }
    if (pdfPending) return
    if (cleanPrev) cleanPrev()
    const copy = src.cloneNode(true)
    copy.classList.remove('rc-in')
    const sheet = h('div', { id: 'demo-print-sheet', lang: ctx.lang }, copy)
    document.body.append(sheet)
    document.documentElement.classList.add('demo-printing')
    let cleaned = false
    let timer = 0
    const clean = () => {
      if (cleaned) return
      cleaned = true
      window.clearTimeout(timer)
      window.removeEventListener('afterprint', clean)
      document.removeEventListener('pointerdown', clean, true)
      document.removeEventListener('keydown', clean, true)
      sheet.remove()
      if (cleanPrev === clean) { cleanPrev = null; document.documentElement.classList.remove('demo-printing') }
    }
    cleanPrev = clean
    window.addEventListener('afterprint', clean)
    timer = window.setTimeout(clean, 20000)
    try { window.print() } catch (e) { clean(); ctx.toast('print_unavailable'); return }
    document.addEventListener('pointerdown', clean, true)
    document.addEventListener('keydown', clean, true)
  }
  const pdfReceipt = (ctx, stage) => {
    if (pdfPending) return
    pdfPending = true
    ctx.toast('pdf_hint')
    window.setTimeout(() => {
      pdfPending = false
      if (stage.isConnected) printReceipt(ctx, stage)
    }, 700)
  }

  const receiptLines = (src) => {
    const out = []
    const txt = (n) => (n ? n.textContent.trim() : '')
    Array.from(src.children).forEach((n) => {
      const cl = n.classList
      if (cl.contains('rp-head0')) Array.from(n.children).forEach((d, i) => out.push({ k: 'c', a: txt(d), bold: cl.contains('rp-head0') && d.classList.contains('rp-name') }))
      else if (cl.contains('rp-eq')) out.push({ k: 'rule', a: '=' })
      else if (cl.contains('rp-row')) out.push({ k: 'r', a: txt(n.children[0]), b: txt(n.children[1]) })
      else if (cl.contains('rp-rule')) out.push({ k: 'rule', a: cl.contains('rp-thick') ? '#' : '-' })
      else if (cl.contains('rp-head') || cl.contains('rp-item')) out.push({ k: 'i', cols: Array.from(n.children).map(txt), bold: cl.contains('rp-head') })
      else if (cl.contains('rp-total')) {
        out.push({ k: 'r', a: txt(n.children[0]), b: txt(n.children[1].querySelector('strong')), bold: true })
        const sm = n.children[1].querySelector('small')
        if (sm) out.push({ k: 'r', a: '', b: txt(sm) })
      } else if (cl.contains('rp-foot')) Array.from(n.children).forEach((d) => out.push(d.tagName === 'P' ? { k: 'c', a: txt(d) } : { k: 'rule', a: '-' }))
    })
    return out
  }

  const saveReceiptImage = (ctx, stage, id) => {
    const ready = document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve()
    ready.then(() => drawReceiptImage(ctx, stage, id), () => drawReceiptImage(ctx, stage, id))
  }
  const drawReceiptImage = (ctx, stage, id) => {
    const src = stage.querySelector('.rp-paper')
    const canvas = document.createElement('canvas')
    const g = canvas.getContext ? canvas.getContext('2d') : null
    if (!src || !g || !canvas.toBlob) { ctx.toast('image_failed'); return }
    const lines = receiptLines(src)
    const W = 660
    const pad = 36
    const lh = 34
    canvas.width = W
    canvas.height = pad * 2 + lines.length * lh
    const pageFont = window.getComputedStyle(src).fontFamily
    const mono = src.getAttribute('data-rl') === 'en' ? '"Courier New", Courier, ' + pageFont : pageFont
    g.fillStyle = '#ffffff'
    g.fillRect(0, 0, W, canvas.height)
    g.fillStyle = '#111111'
    g.textBaseline = 'middle'
    lines.forEach((ln, i) => {
      const y = pad + i * lh + lh / 2
      g.font = (ln.bold ? '700 ' : '500 ') + '24px ' + mono
      if (ln.k === 'c') { g.textAlign = 'center'; g.fillText(ln.a, W / 2, y) }
      else if (ln.k === 'r') { g.textAlign = 'left'; g.fillText(ln.a, pad, y); g.textAlign = 'right'; g.fillText(ln.b, W - pad, y) }
      else if (ln.k === 'i') {
        const xs = [pad, W - pad - 250, W - pad - 130, W - pad]
        ln.cols.forEach((t, j) => { g.textAlign = j === 0 ? 'left' : 'right'; g.fillText(t, xs[j], y) })
      } else if (ln.k === 'rule') {
        g.fillRect(pad, y - (ln.a === '#' ? 2 : 1), W - pad * 2, ln.a === '#' ? 4 : 2)
      }
    })
    canvas.toBlob((blob) => {
      if (!blob) { ctx.toast('image_failed'); return }
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = 'receipt-' + id + '.png'
      document.body.append(a)
      a.click()
      a.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 4000)
      ctx.toast('image_saved')
    }, 'image/png')
  }

  const currentSale = (ctx) => ctx.sales().find((s) => s.receipt === ctx.S.receipt.id) || ctx.sales().slice().sort((a, b) => (a.ago - b.ago) || (a.time < b.time ? 1 : -1))[0]

  const receipts = (ctx, host) => {
    const { S, T } = ctx
    const rc = S.receipt
    const base = till(ctx, host)
    const stage = h('div', { class: 'rc-stage' })
    const langBtns = [['en', 'english', 'rc-en'], ['km', 'khmer', 'rc-km'], ['both', 'both', 'rc-both']].map(([v, k, act]) => h('button', { type: 'button', 'aria-pressed': 'false', 'aria-label': T(k), data: { act, hint: v === 'en' ? 'h_rclang' : null }, on: { click: () => { rc.lang = v; ctx.changed() } } }, ctx.phone ? SHORT[v] : T(k)))
    const iconBtn = (act, icon, label, primary, run) => h('button', { type: 'button', class: primary ? 'rc-ib primary' : 'rc-ib', 'aria-label': label, data: { act }, on: { click: run } }, ic(icon), ctx.phone ? null : h('span', null, label))
    const bar = h('div', { class: 'rc-tool' },
      h('button', { type: 'button', class: 'rc-ib', 'aria-label': T('back'), data: { act: 'rc-back' }, on: { click: () => ctx.go('till').then(() => { const t = document.querySelector('.stage .tile'); if (t) t.focus({ preventScroll: true }) }) } }, ic('arrowL'), ctx.phone ? null : h('span', null, T('back'))),
      h('div', { class: 'rc-langs' }, langBtns),
      h('span', { class: 'grow' }),
      iconBtn('rc-print', 'print', T('print'), true, () => printReceipt(ctx, stage)),
      iconBtn('rc-pdf', 'pdf', T('pdf'), false, () => pdfReceipt(ctx, stage)),
      iconBtn('rc-img', 'imgdown', T('receipt_image'), false, () => saveReceiptImage(ctx, stage, rc.id)))
    const box = h('div', { class: ctx.phone ? 'rc-box rc-ph' : 'rc-box' }, bar, h('div', { class: 'rc-scroll' }, stage, h('p', { class: 'rc-note' }, ic('pdf'), T('pdf_note'))))
    const paint = () => {
      langBtns.forEach((b, i) => b.setAttribute('aria-pressed', String(['en', 'km', 'both'][i] === rc.lang)))
      const paperEl = paper(ctx, currentSale(ctx))
      paperEl.classList.add('rc-in')
      stage.replaceChildren(paperEl)
    }
    ctx.modal({ raw: box, label: T('receipt'), cls: 'rc-back' })
    paint()
    return { refresh: () => { base.refresh(); paint() }, bump: base.bump }
  }

  const receiptsettings = (ctx, host) => {
    const { S, T } = ctx
    const rc = S.receipt
    const open = S.rsOpen
    const q = { v: '' }
    const preview = h('div', { class: 'rs-preview' })
    const groups = h('div', { class: 'rs-groups' })
    const tabs = [['receipt_fields', 'list'], ['rs_order', 'list'], ['rs_delivery', 'truck'], ['rs_style', 'palette'], ['rs_language', 'globe'], ['rs_footer', 'type'], ['rs_qr', 'qr'], ['print', 'print']]
    const tabBar = h('div', { class: 'rs-tabs', role: 'group' }, tabs.map(([k, icon], i) => h('button', { type: 'button', 'aria-pressed': String(i === 0), tabindex: i ? '-1' : null, on: { click: () => { if (i) ctx.toast('demo') } } }, ic(icon), T(k))))
    const saveBtn = h('button', { type: 'button', class: 'btn-blue rs-save', on: { click: () => ctx.toast('demo') } }, ic('save'), ' ', T('save'))
    const search = h('input', { class: 'inp', type: 'text', placeholder: T('search_fields'), 'aria-label': T('search_fields'), data: { act: 'rs-search' }, on: { input: (e) => { q.v = e.target.value.trim().toLowerCase(); paintGroups() } } })
    const paintGroups = () => {
      groups.replaceChildren(...FIELDS.map(([gk, fields], gi) => {
        const shown = fields.filter(([key, lk, dk]) => !q.v || (T(lk) + ' ' + T(dk)).toLowerCase().includes(q.v))
        if (!shown.length) return null
        const isOpen = open[gk] !== false
        return h('section', { class: 'rs-group' },
          h('div', { class: 'rs-ghead' }, h('strong', null, T(gk)), h('button', { type: 'button', class: 'link-grey', 'aria-expanded': String(isOpen), data: { act: 'rs-fold-' + gi }, on: { click: () => { open[gk] = !isOpen; paintGroups() } } }, (isOpen ? T('hide') : T('show')) + ' ' + fields.length + ' ' + T('fields_plural'))),
          isOpen ? h('div', { class: 'rs-list' }, shown.map(([key, lk, dk]) => h('button', { type: 'button', role: 'switch', class: 'sw2', 'aria-checked': String(isLive(key) || rc.show[key] !== undefined ? !!rc.show[key] : !!STUB_ON[key]), data: { act: 'sw-' + key }, on: { click: () => { if (!isLive(key) && rc.show[key] === undefined) { ctx.toast('demo'); return } rc.show[key] = !rc.show[key]; ctx.changed() } } }, h('span', { class: 'sw-track', 'aria-hidden': 'true' }, h('i')), h('span', { class: 'sw-text' }, h('b', null, T(lk)), h('small', null, T(dk)))))) : null)
      }))
    }
    const langBtns = [['en', 'english'], ['km', 'khmer'], ['both', 'both']].map(([v, k]) => h('button', { type: 'button', 'aria-pressed': 'false', data: { act: 'rs-lang-' + v }, on: { click: () => { rc.lang = v; ctx.changed() } } }, T(k)))
    const side = h('aside', { class: 'rs-side' }, h('div', { class: 'rs-shead' }, h('strong', null, ic('eye'), ' ', T('receipt_preview')), h('div', { class: 'rs-l3' }, langBtns)), preview)
    const previewBtn = h('button', { type: 'button', class: 'btn-line rs-pbtn', data: { act: 'rs-preview' }, on: { click: () => ctx.modal({ raw: h('div', { class: 'rc-box' }, h('div', { class: 'rc-tool' }, h('strong', null, T('receipt_preview')), h('span', { class: 'grow' }), h('button', { type: 'button', class: 'rc-ib', 'aria-label': T('close'), on: { click: () => ctx.closeModal() } }, ic('x'))), h('div', { class: 'rc-scroll' }, h('div', { class: 'rc-stage' }, paper(ctx, currentSale(ctx))))), label: T('receipt_preview'), cls: 'rc-back' }) } }, ic('eye'), ' ', T('preview'))
    const rootEl = h('div', { class: 'rs ' + (ctx.phone ? 'rs-phone' : 'rs-desk') },
      h('div', { class: 'rs-main' }, h('div', { class: 'rs-top' }, tabBar, saveBtn), search, groups, ctx.phone ? previewBtn : null),
      ctx.phone ? null : side)
    const paint = () => {
      langBtns.forEach((b, i) => b.setAttribute('aria-pressed', String(['en', 'km', 'both'][i] === rc.lang)))
      paintGroups()
      preview.replaceChildren(paper(ctx, currentSale(ctx)))
    }
    host.append(rootEl)
    paint()
    return { refresh: paint }
  }

  screens.till = till
  screens.receipts = receipts
  screens.receiptsettings = receiptsettings
})(window)
