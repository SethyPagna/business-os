'use strict'

;(function (root) {
  const { h, ic, art, tick } = root.BOSUI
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

    const moneyBox = (prefix, suffix, value, act) => {
      const inp = h('input', { class: 'mb-in', type: 'text', readonly: true, value, 'aria-label': prefix || suffix, data: { act }, on: { focus: demoTap } })
      return h('label', { class: 'mbox' }, prefix ? h('i', null, prefix) : null, inp, suffix ? h('i', { class: 'sfx' }, suffix) : null)
    }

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
      const setLd = (patch) => {
        const l = lineNow()
        if (!l) return
        const cur = l.ld || { type: 'usd', value: '' }
        const next = Object.assign({}, cur, patch)
        const bad = core.discountTooBig(l.qty * price, next)
        ldBox.classList.toggle('bad', bad)
        ldIn.setAttribute('aria-invalid', String(bad))
        if (bad) next.value = cur.value
        l.ld = next
        ctx.changed()
      }
      const ldBtn = (type, label) => h('button', { type: 'button', 'aria-pressed': 'false', data: { act: 'ld-' + type + '-' + pid }, on: { click: () => setLd({ type }) } }, label)
      const ldSeg = h('div', { class: 'seg2', role: 'group', 'aria-label': T('discount') }, ldBtn('pct', '%'), ldBtn('usd', '$'))
      const ldIn = h('input', { class: 'mb-in', type: 'text', inputmode: 'decimal', placeholder: '0.00', 'aria-label': T('discount') + ': ' + p.name, data: { act: 'ldisc-' + pid }, on: { input: (e) => { const v = e.target.value.replace(',', '.').replace(/[^\d.]/g, ''); setLd({ value: v }) } } })
      const ldPre = h('i', null, '$')
      const ldBox = h('label', { class: 'mbox' }, ldPre, ldIn)
      const el = h('li', { class: 'line', data: { pid } },
        h('div', { class: 'line-top' },
          h('span', { class: 'line-name' }, p.name, lotEl),
          h('button', { type: 'button', class: 'line-shop', on: { click: demoTap } }, T('shop') + ' *'),
          h('button', { type: 'button', class: 'rm', 'aria-label': T('remove') + ': ' + p.name, data: { act: 'rm-' + pid }, on: { click: () => removeLine(pid) } }, ic('x'))),
        h('div', { class: 'line-mid' },
          h('div', { class: 'stepper' },
            h('button', { type: 'button', 'aria-label': T('less') + ': ' + p.name, data: { act: 'qty-minus-' + pid }, on: { click: () => setQty(pid, -1) } }, '-'),
            qty,
            h('button', { type: 'button', 'aria-label': T('more') + ': ' + p.name, data: { act: 'qty-plus-' + pid, hint: idx === 0 ? 'h_qty' : null }, on: { click: () => setQty(pid, 1) } }, '+')),
          moneyBox('$', '', p.price.toFixed(2), 'price-' + pid),
          moneyBox('', '\u17DB', String(Math.round(price * core.RATE / 100)), 'riel-' + pid)),
        h('div', { class: 'line-disc' },
          h('span', null, T('discount')),
          ldSeg,
          ldBox),
        h('div', { class: 'line-sum' }, h('span', { class: 'line-lab' }, T('line')), h('div', null, total, lr)))
      return {
        el,
        update: (l) => {
          const net = l.qty * price - core.lineOffCents(l, data.products)
          const ld = l.ld || { type: 'usd', value: '' }
          if (document.activeElement !== qty) qty.value = String(l.qty)
          lotEl.textContent = l.lot || ''
          tick(total, net, core.usd)
          lr.textContent = core.riel(net)
          ldSeg.querySelectorAll('button').forEach((b, i) => b.setAttribute('aria-pressed', String((i === 0 ? 'pct' : 'usd') === ld.type)))
          ldPre.textContent = ld.type === 'pct' ? '%' : '$'
          if (document.activeElement !== ldIn) ldIn.value = ld.value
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
    const phoneIn = h('input', { class: 'inp', type: 'text', readonly: true, placeholder: T('phone'), 'aria-label': T('phone'), on: { focus: demoTap } })
    const addrIn = h('input', { class: 'inp', type: 'text', readonly: true, placeholder: T('address'), 'aria-label': T('address'), on: { focus: demoTap } })
    const custForm = h('div', { class: 'cust-form' }, h('div', { class: 'cust-search' }, custIn, custClear, custList), h('div', { class: 'cust-two', hidden: true }, phoneIn, addrIn))
    const showBtn = h('button', { type: 'button', class: 'link-grey', on: { click: () => { st.custShow = !st.custShow; ctx.changed() } } })
    const paintCust = () => {
      const c = st.customer ? ctx.customer(st.customer) : null
      custHead.replaceChildren(h('strong', null, T('customer')), ' ', c ? h('span', { class: 'cust-pick' }, c.name) : h('span', { class: 'opt-note' }, '(' + T('optional') + ')'), h('span', { class: 'grow' }), showBtn,
        ...(c ? [h('button', { type: 'button', class: 'ibtn flat sm', 'aria-label': T('edit_customer'), on: { click: demoTap } }, ic('pencil'))] : []),
        h('button', { type: 'button', class: 'link-blue', on: { click: demoTap } }, T('add_new')))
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
    const paintMem = () => {
      const c = st.customer ? ctx.customer(st.customer) : null
      memBox.replaceChildren()
      if (!c) {
        memBox.append(h('div', { class: 'mem-line' }, T('member_select'), h('button', { type: 'button', class: 'info', 'aria-label': T('member_hint'), on: { click: () => ctx.toast('member_hint') } }, ic('info'))))
      } else {
        const units = Math.floor(c.points / 100)
        memBox.append(
          h('div', { class: 'mem-top' }, h('strong', { class: 'mono' }, c.member), h('span', null, T('balance') + ': ' + c.points.toFixed(2) + ' ' + T('points'))),
          h('div', { class: 'mem-mid' },
            h('label', { class: 'mem-units' }, h('span', null, T('units')), h('input', { class: 'inp', type: 'text', readonly: true, 'aria-label': T('units'), on: { focus: demoTap } })),
            h('div', { class: 'mem-rule' }, h('p', null, T('one_unit') + ' = 100 ' + T('points') + ' = $1.00'), h('p', null, T('avail_units') + ': ' + units), h('p', null, T('membership_h') + ': $0.00 / 0.00\u17DB'))),
          h('div', { class: 'mem-acts' }, h('button', { type: 'button', on: { click: demoTap } }, T('clear')), h('i', null), h('button', { type: 'button', on: { click: demoTap } }, T('use_max'))))
      }
      memBox.classList.toggle('on', !!c)
      loyaltyRow.hidden = !c
      loySw.setAttribute('aria-checked', String(!!st.loyalty))
    }

    const discInput = h('input', { class: 'mb-in', type: 'text', inputmode: 'decimal', placeholder: '0.00', 'aria-label': T('discount'), value: st.discount.value, data: { act: 'disc-input' }, on: { input: (e) => { st.discount.value = checkDisc(e.target.value) ? '' : e.target.value; ctx.changed() } } })
    const discPre = h('i', null)
    const discKhr = h('input', { class: 'mb-in', type: 'text', inputmode: 'numeric', placeholder: '0', 'aria-label': T('discount') + ' \u17DB', data: { act: 'disc-khr' }, on: { input: (e) => { const n = Number(e.target.value.replace(/\D/g, '')) || 0; const usd = n ? (n / core.RATE).toFixed(2) : ''; if (!checkDisc(usd)) st.discount.value = usd; ctx.changed() } } })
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
    const setDiscType = (v) => { st.discount.type = v; if (checkDisc(discInput.value)) st.discount.value = ''; else st.discount.value = discInput.value; ctx.changed() }
    const discRow = h('div', { class: 'disc-row2' }, discSeg, h('label', { class: 'mbox grow' }, discPre, discInput), discKhrBox)

    const deliverySw = h('button', { type: 'button', role: 'switch', class: 'sw-lite', 'aria-checked': 'false', 'aria-label': T('delivery_row'), on: { click: demoTap } }, h('i'))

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
      totR.textContent = '(' + core.riel(t.total) + ')'
    }

    const listId = 'demo-pay-methods' + (listSeq ? '-' + listSeq : '')
    listSeq += 1
    const methodLabel = (m) => T('m_' + m)
    const methodList = h('datalist', { id: listId }, core.METHODS.map((m) => h('option', { value: methodLabel(m) })))
    const payMethod = h('input', { class: 'inp pm-in', type: 'text', list: listId, autocomplete: 'off', placeholder: T('rpt_payment'), 'aria-label': T('rpt_payment'), data: { act: 'pay-method' }, on: { change: (e) => {
      const hit = core.METHODS.find((m) => methodLabel(m).toLowerCase() === e.target.value.trim().toLowerCase())
      if (hit) { st.pay.method = hit; if (hit === 'cash' && st.pay.khr) st.pay.khr = String(Math.floor(Number(st.pay.khr) / 100) * 100 || '') }
      ctx.changed()
    } } })
    const payErr = h('p', { class: 'pay-err', role: 'alert', hidden: true }, T('riel_cash_error'))
    const payUsd = h('input', { class: 'mb-in', type: 'text', inputmode: 'decimal', placeholder: '0.00', 'aria-label': T('payment_methods') + ' $', data: { act: 'pay-usd' }, on: { input: (e) => { st.pay.usd = e.target.value; ctx.changed() } } })
    const payKhr = h('input', { class: 'mb-in', type: 'text', inputmode: 'numeric', placeholder: '0', 'aria-label': T('payment_methods') + ' \u17DB', data: { act: 'pay-khr' }, on: { input: (e) => { st.pay.khr = e.target.value.replace(/\D/g, ''); if (st.pay.usd == null) st.pay.usd = ''; ctx.changed() } } })
    const exact = (cur) => () => {
      const t = core.cartTotals(st.cart, st.discount, data.products).total
      if (cur === 'usd') { st.pay.usd = (t / 100).toFixed(2); st.pay.khr = '' } else { st.pay.usd = ''; st.pay.khr = String(core.exactRielTender(t, st.pay.method === 'cash')) }
      ctx.changed()
    }
    const payBlock = h('div', { class: 'pay' },
      h('div', { class: 'pay-head' }, h('strong', null, T('payment_methods')), h('button', { type: 'button', class: 'link-blue', on: { click: demoTap } }, '+ ' + T('add_payment_method'))),
      h('div', { class: 'pay-row' }, payMethod, methodList, h('label', { class: 'mbox' }, h('i', null, '$'), payUsd), h('label', { class: 'mbox' }, payKhr, h('i', { class: 'sfx' }, '\u17DB')), h('button', { type: 'button', class: 'pay-x', 'aria-label': T('remove'), on: { click: demoTap } }, ic('x'))),
      payErr,
      h('div', { class: 'pay-exact' }, h('button', { type: 'button', data: { act: 'pay-exact-usd' }, on: { click: exact('usd') } }, T('exact') + ' $'), h('i'), h('button', { type: 'button', data: { act: 'pay-exact-khr' }, on: { click: exact('khr') } }, T('exact') + ' \u17DB')))
    const paintPay = () => {
      const t = core.cartTotals(st.cart, st.discount, data.products).total
      if (document.activeElement !== payMethod) payMethod.value = methodLabel(st.pay.method)
      if (document.activeElement !== payUsd) payUsd.value = st.pay.usd == null ? (t ? (t / 100).toFixed(2) : '') : st.pay.usd
      if (document.activeElement !== payKhr) payKhr.value = st.pay.khr
      const badKhr = st.pay.method === 'cash' && !core.rielCashValid(st.pay.khr)
      payKhr.parentNode.classList.toggle('bad', badKhr)
      payErr.hidden = !badKhr
    }

    const complete = h('button', { type: 'button', class: 'btn-go', data: { act: 'complete', hint: 'h_complete' }, on: { click: () => ctx.record() } }, T('complete_sale'))

    const searchBox = h('input', { class: 'inp', type: 'text', placeholder: comp(ctx, 'search', 'products') + '...', 'aria-label': comp(ctx, 'search', 'products'), value: st.search, data: { act: 'search', hint: 'h_search' }, on: { input: (e) => { st.search = e.target.value; buildGrid() } } })
    const pager = h('div', { class: 'pager', 'aria-hidden': 'true' }, h('button', { type: 'button', tabindex: '-1', on: { click: demoTap } }, ic('chevL'), T('back')), h('span', { class: 'pg-range' }, '1-' + data.products.length + ' / ' + data.products.length), h('span', { class: 'pg-box' }, '1'), h('span', null, '/ 1'), h('button', { type: 'button', tabindex: '-1', on: { click: demoTap } }, T('next'), ic('chevR')))
    const productsPane = h('div', { class: 'tl-products' },
      h('div', { class: 'tl-search' }, searchBox,
        h('button', { type: 'button', class: 'ibtn', 'aria-label': T('scan'), tabindex: '-1', on: { click: demoTap } }, ic('scan')),
        h('button', { type: 'button', class: 'ibtn', 'aria-label': T('filters'), tabindex: '-1', on: { click: demoTap } }, ic('filter'))),
      pager, grid)

    const badge = h('span', { class: 'badge' })
    const inBadge = h('span', { class: 'badge b-in' })
    const cartHead = h('div', { class: 'cart-head' },
      h('button', { type: 'button', class: 'order-chip', tabindex: '-1', on: { click: demoTap } }, T('order_1'), ' ', inBadge),
      h('button', { type: 'button', class: 'order-add', 'aria-label': T('new_order'), tabindex: '-1', on: { click: demoTap } }, ic('plus')),
      h('span', { class: 'grow' }),
      h('button', { type: 'button', class: 'btn-line', tabindex: '-1', on: { click: demoTap } }, T('shift')))
    const subTabs = h('div', { class: 'sub-tabs', role: 'group' },
      h('button', { type: 'button', tabindex: '-1', on: { click: demoTap } }, T('products')),
      h('button', { type: 'button', 'aria-pressed': 'true' }, T('all')),
      h('button', { type: 'button', tabindex: '-1', on: { click: demoTap } }, T('details')))
    const cartBody = h('div', { class: 'cart-body' },
      bar, list, empty,
      h('div', { class: 'cart-sec' }, custHead, custForm),
      h('div', { class: 'cart-sec' }, h('p', { class: 'lab' }, T('membership_h')), memBox, loyaltyRow),
      h('div', { class: 'cart-sec' }, h('p', { class: 'lab' }, T('discount')), discRow, discNote, discErr),
      h('div', { class: 'cart-sec row' }, h('strong', null, T('delivery_row')), h('span', { class: 'grow' }), h('small', null, T('show')), deliverySw),
      h('div', { class: 'cart-sec tot' },
        h('div', { class: 'tot-box' }, h('div', { class: 'tot-row' }, h('span', null, T('subtotal')), subV), offRow,
          h('div', { class: 'tot-main' }, h('span', null, T('total')), h('div', { class: 'tot-vals' }, h('span', null, totV, ' ', totR)))),
        payBlock))
    const cartFoot = h('div', { class: 'cart-foot' },
      h('div', { class: 'cue' }, T('stock_effect'), h('button', { type: 'button', class: 'info', 'aria-label': T('stock_effect'), tabindex: '-1', on: { click: demoTap } }, ic('info'))),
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
      if (core.discountTooBig(grossNow(), st.discount)) st.discount.value = ''
      checkDisc(discInput.value)
      paintPills()
      paintCart()
      paintCust()
      paintMem()
      paintTotals()
      paintPay()
      discSeg.querySelectorAll('button').forEach((b, i) => b.setAttribute('aria-pressed', String((i === 0 ? 'pct' : 'usd') === st.discount.type)))
      discPre.textContent = st.discount.type === 'usd' ? '$' : '%'
      discKhrBox.hidden = st.discount.type !== 'usd'
      discNote.hidden = st.discount.type !== 'pct'
      if (document.activeElement !== discInput) discInput.value = st.discount.value
      if (document.activeElement !== discKhr) discKhr.value = st.discount.type === 'usd' && st.discount.value ? String(Math.round(Number(st.discount.value) * core.RATE)) : ''
      const n = st.cart.reduce((s, l) => s + l.qty, 0)
      badge.textContent = String(n)
      badge.hidden = n === 0
      inBadge.textContent = String(n)
      inBadge.hidden = n === 0
      if (root0._paintTabs) root0._paintTabs()
      complete.classList.toggle('dim', st.cart.length === 0)
    }
    buildGrid()
    host.append(root0)
    paint()
    return { refresh: paint, bump: () => { const t = phone ? badge : inBadge; t.classList.remove('bump'); void t.offsetWidth; t.classList.add('bump') } }
  }

  let listSeq = 0
  const STUB_ON = { dl_contact: 1, dl_dname: 1, dl_dphone: 1, dl_addr: 1, dl_fee: 1, it_qty: 1, it_price: 1, it_disc: 1, it_sep: 1, tt_mem: 1, tt_points: 1, tt_tax: 1, tt_deliv: 1, tt_paid: 1, tt_change: 1 }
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
    const t = { gross: sale.gross, off: sale.off, total: sale.total }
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
      const pr = c.cents(p.price)
      if (i > 0) kids.push(rule('sep'))
      kids.push(h('div', { class: 'rp-item' }, h('span', null, (i + 1) + '. ' + p.name), h('span', null, String(l[1])), h('span', null, c.usd(pr)), h('span', null, c.usd(pr * l[1] - (l[2] || 0)))))
    })
    if (show.subtotal) kids.push(row(L('rc_subtotal') + ':', c.usd(t.gross), 'rp-sub'))
    if (t.off && show.discount) kids.push(row(L('rc_discount') + ':', '\u2212' + c.usd(t.off)))
    kids.push(rule('thick'), h('div', { class: 'rp-total' }, h('span', null, L('rc_total')), h('span', null, h('strong', null, c.usd(t.total)), show.tkhr ? h('small', null, c.riel(t.total)) : null)), rule('thick'))
    if (sale.status === 'notpaid') kids.push(row(L('rc_notpaid'), c.usd(t.total), 'rp-sub'))
    else if (show.payment) kids.push(row(L('rc_paid') + ': ' + methodName(ctx, sale.method), c.usd(t.total), 'rp-sub'))
    kids.push(h('div', { class: 'rp-foot' }, h('div', { 'aria-hidden': 'true' }, '----------------------------'),
      lang !== 'en' ? h('p', { lang: 'km' }, ctx.raw('rc_thanks', 'km')) : null,
      lang !== 'km' ? h('p', { lang: 'en' }, ctx.raw('rc_thanks', 'en')) : null,
      h('div', { 'aria-hidden': 'true' }, '----------------------------')))
    return h('div', { class: 'rp-paper', 'data-rl': lang, 'aria-label': T('receipt') }, kids)
  }

  const printReceipt = (ctx, stage) => {
    const src = stage.querySelector('.rp-paper')
    if (!src || typeof window.print !== 'function') { ctx.toast('print_unavailable'); return }
    const old = document.getElementById('demo-print-sheet')
    if (old) old.remove()
    const copy = src.cloneNode(true)
    copy.classList.remove('rc-in')
    const sheet = h('div', { id: 'demo-print-sheet', lang: ctx.lang }, copy)
    document.body.append(sheet)
    document.documentElement.classList.add('demo-printing')
    let cleaned = false
    const clean = () => {
      if (cleaned) return
      cleaned = true
      window.removeEventListener('afterprint', clean)
      sheet.remove()
      document.documentElement.classList.remove('demo-printing')
    }
    window.addEventListener('afterprint', clean)
    window.setTimeout(clean, 120000)
    try { window.print() } catch (e) { clean(); ctx.toast('print_unavailable') }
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
    const mono = '"Courier New", Courier, "Noto Sans Khmer", "Khmer OS", monospace'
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
      h('button', { type: 'button', class: 'rc-ib', 'aria-label': T('back'), data: { act: 'rc-back' }, on: { click: () => ctx.go('till') } }, ic('arrowL'), ctx.phone ? null : h('span', null, T('back'))),
      h('div', { class: 'rc-langs' }, langBtns),
      h('span', { class: 'grow' }),
      iconBtn('rc-print', 'print', T('print'), true, () => printReceipt(ctx, stage)),
      iconBtn('rc-pdf', 'pdf', T('pdf'), false, () => { ctx.toast('pdf_hint'); window.setTimeout(() => printReceipt(ctx, stage), 700) }),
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
