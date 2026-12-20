'use strict'

;(function (root) {
  const { h, ic, art, tick } = root.BOSUI
  const core = root.BOSCore
  const screens = root.BOSScreens || (root.BOSScreens = {})

  const topTabs = (ctx, keys, active) => h('div', { class: 'top-tabs', role: 'group' }, keys.map((k) => h('button', { type: 'button', 'aria-pressed': String(k === active), on: { click: () => { if (k !== active) ctx.toast('demo') } } }, ctx.T(k))))

  const count = (ctx, host) => {
    const { S, T, data } = ctx
    const st = S.count
    const phone = ctx.phone
    const rowsEl = {}
    const statusOf = (pid) => (st.waiting[pid] ? 'wait' : st.entries[pid] ? 'counted' : 'not')
    const countedOf = (pid) => (st.waiting[pid] ? st.waiting[pid].counted : st.entries[pid] ? (st.entries[pid].match ? ctx.stock(pid) : Number(st.entries[pid].val)) : null)
    const nowOf = (pid) => (st.waiting[pid] ? st.waiting[pid].now : ctx.stock(pid))

    const setEntry = (pid, entry) => {
      if (entry) st.entries[pid] = entry
      else delete st.entries[pid]
      st.pop = null
      ctx.changed()
    }

    const makeRow = (p) => {
      const input = h('input', {
        class: 'cnt', type: 'text', inputmode: 'numeric', autocomplete: 'off', 'aria-label': T('count') + ': ' + p.name, data: { act: 'cnt-' + p.id, hint: p.id === 'clay-mask' ? 'h_cnt' : null },
        on: { input: (e) => { const v = e.target.value.replace(/\D/g, '').slice(0, 5); e.target.value = v; setEntry(p.id, v === '' ? null : { val: v }) } }
      })
      const stBtn = h('button', { type: 'button', class: 'stbtn', data: { act: 'st-' + p.id, hint: p.id === 'clay-mask' ? 'h_status' : null }, 'aria-haspopup': 'true', on: { click: () => { st.pop = st.pop === p.id ? null : p.id; paint() } } }, ic('check'))
      const diff = h('span', { class: 'diff' })
      const nowPill = h('span', { class: 'now' })
      const pop = h('div', { class: 'cpop', role: 'group', hidden: true },
        h('button', { type: 'button', data: { act: 'match-' + p.id }, on: { click: () => setEntry(p.id, { match: true }) } }, ic('check'), ' ', T('matches')),
        h('button', { type: 'button', class: 'clr', data: { act: 'clear-' + p.id }, on: { click: () => setEntry(p.id, null) } }, ic('x'), ' ', T('clear_count')))
      const tag = h('span', { class: 'tag-wait' }, T('approval_pending'))
      const el = h('li', { class: 'crow', data: { pid: p.id } },
        h('span', { class: 'crow-art' }, art(p.id)),
        h('div', { class: 'crow-main' }, h('strong', null, p.name), h('small', null, p.barcode + ' \u00B7 ' + p.category + ' \u00B7 ' + core.usd(core.cents(p.price))), tag),
        h('div', { class: 'crow-now' }, phone ? h('span', { class: 'lab' }, T('now')) : null, nowPill),
        h('div', { class: 'crow-ctl' }, h('span', { class: 'st-wrap' }, stBtn, pop), input, diff))
      return { el, input, stBtn, diff, nowPill, pop, tag }
    }

    const tabBtn = (key, labelKey, hint) => {
      const n = h('span', { class: 'n' })
      const b = h('button', { type: 'button', class: 'ctab', data: { act: 'ctab-' + key, hint }, on: { click: () => { st.tab = key; ctx.changed() } } }, T(labelKey), ' ', n)
      return { b, n, key }
    }
    const tabs = [tabBtn('all', 'all'), tabBtn('not', 'not_checked'), tabBtn('wait', 'approval_pending')]
    const list = h('ul', { class: 'clist' })
    data.products.forEach((p) => { rowsEl[p.id] = makeRow(p); list.append(rowsEl[p.id].el) })
    const empty = h('p', { class: 'empty', hidden: true }, T('nothing_waiting'))
    const search = h('input', { class: 'inp', type: 'search', placeholder: T('search'), 'aria-label': T('search'), value: st.q, data: { act: 'csearch' }, on: { input: (e) => { st.q = e.target.value; paint() } } })
    const submit = h('button', { type: 'button', class: 'btn-send', data: { act: 'submit', hint: 'h_submit' }, on: { click: () => openReview() } }, ic('send'), ' ', T('submit'))

    const openReview = () => {
      const ids = Object.keys(st.entries)
      if (!ids.length) { ctx.toast('count_first'); return }
      const body = h('ul', { class: 'review' }, ids.map((pid) => {
        const p = data.products.find((x) => x.id === pid)
        const c = countedOf(pid)
        const d = c - ctx.stock(pid)
        return h('li', null, h('span', null, p.name), h('span', { class: 'rv' }, T('counted'), ' ', h('strong', null, String(c)), ' \u00B7 ', T('now'), ' ', ctx.stock(pid), d ? h('b', { class: d < 0 ? 'neg' : 'pos' }, ' ' + (d > 0 ? '+' : '\u2212') + Math.abs(d)) : null))
      }))
      ctx.modal({
        title: T('submit'), body,
        actions: [
          { label: T('cancel'), act: 'review-cancel' },
          { label: T('submit'), act: 'review-submit', primary: true, run: () => {
            Object.keys(st.entries).forEach((pid) => { st.waiting[pid] = { counted: countedOf(pid), now: ctx.stock(pid) } })
            st.entries = {}
            st.pop = null
            st.tab = 'wait'
            ctx.changed()
            ctx.toast('approval_pending')
          } }
        ]
      })
    }

    const header = phone ? null : h('div', { class: 'chead' }, h('span', null, T('product')), h('span', null, T('now')), h('span', null, T('count')))
    const rootEl = h('div', { class: 'cnt-screen ' + (phone ? 'c-phone' : 'c-desk') },
      phone ? null : topTabs(ctx, ['stock', 'count_sessions', 'count_tasks'], 'stock'),
      h('div', { class: 'ctabs', role: 'group', 'aria-label': T('inventory') }, tabs.map((t) => t.b)),
      h('div', { class: 'ctools' }, h('label', { class: 'inp-wrap' }, ic('search'), search),
        h('button', { type: 'button', class: 'ibtn', 'aria-label': T('scan'), on: { click: () => ctx.toast('demo') } }, ic('scan')),
        h('button', { type: 'button', class: 'ibtn', 'aria-label': T('filters'), on: { click: () => ctx.toast('demo') } }, ic('filter')),
        h('span', { class: 'grow' }), submit),
      header, list, empty)

    const paint = () => {
      const q = st.q.trim().toLowerCase()
      const nums = { all: data.products.length, not: 0, wait: 0 }
      data.products.forEach((p) => { const s = statusOf(p.id); if (s === 'not') nums.not += 1; if (s === 'wait') nums.wait += 1 })
      tabs.forEach((t) => {
        t.b.setAttribute('aria-pressed', String(st.tab === t.key))
        t.n.textContent = t.key === 'all' ? '' : String(nums[t.key])
        if (t._last != null && t._last !== nums[t.key]) { t.b.classList.remove('bump'); void t.b.offsetWidth; t.b.classList.add('bump') }
        t._last = nums[t.key]
      })
      let shown = 0
      data.products.forEach((p) => {
        const r = rowsEl[p.id]
        const s = statusOf(p.id)
        const show = (st.tab === 'all' || st.tab === s) && (!q || p.name.toLowerCase().includes(q) || p.barcode.includes(q))
        r.el.hidden = !show
        if (show) shown += 1
        r.el.dataset.status = s
        const now = nowOf(p.id)
        r.nowPill.textContent = now + ' ' + T('pcs')
        r.input.placeholder = String(now)
        const c = countedOf(p.id)
        if (document.activeElement !== r.input) r.input.value = c == null ? '' : String(c)
        r.input.readOnly = s === 'wait'
        r.input.classList.toggle('has', s !== 'not')
        r.stBtn.setAttribute('aria-label', T('status') + ': ' + p.name)
        r.stBtn.dataset.state = s === 'not' ? 'not' : c === now ? 'ok' : 'diff'
        const d = c == null ? 0 : c - now
        r.diff.textContent = c == null ? '' : d === 0 ? '\u2713' : (d > 0 ? '+' : '\u2212') + Math.abs(d)
        r.diff.className = 'diff' + (c == null ? '' : d === 0 ? ' ok' : d < 0 ? ' neg' : ' pos')
        r.tag.hidden = s !== 'wait'
        r.pop.hidden = st.pop !== p.id || s === 'wait'
        r.pop.querySelector('.clr').hidden = !st.entries[p.id]
        r.stBtn.disabled = s === 'wait'
      })
      empty.hidden = shown !== 0
      empty.textContent = st.tab === 'wait' ? T('nothing_waiting') : T('no_match')
      const has = Object.keys(st.entries).length > 0
      submit.classList.toggle('dim', !has)
    }
    host.append(rootEl)
    paint()
    return { refresh: paint }
  }

  const rangeKeys = [['today', 'today', 'range-today'], ['yesterday', 'yesterday', 'range-yesterday'], ['week', 'last_7_days', 'range-week'], ['month30', 'last_30_days', 'range-month30'], ['month', 'this_month', 'range-month']]

  const reports = (ctx, host) => {
    const { S, T } = ctx
    const st = S.reports
    const phone = ctx.phone
    const shown = S.shown
    const rep = () => core.report(ctx.sales(), st.range, ctx.today)

    const rangeText = h('p', { class: 'daterange' })
    const chips = h('div', { class: 'rchips', role: 'group', 'aria-label': T('range') },
      rangeKeys.map(([key, label, act]) => h('button', { type: 'button', data: { act, hint: key === 'week' ? 'h_range' : null }, on: { click: () => { st.range = key; ctx.changed() } } }, T(label))))
    const viewDefs = [['overview', 'rpt_overview', null], ['receipts', 'rpt_sales_list', 'n'], ['methods', 'rpt_payments', 'm']]
    const viewBtns = viewDefs.map(([key, label]) => {
      const n = h('span', { class: 'n' })
      const b = h('button', { type: 'button', class: 'vchip', data: { act: 'view-' + key }, on: { click: () => { st.view = key; ctx.changed() } } }, T(label), ' ', n)
      return { b, n, key }
    })
    const title = h('h3', { class: 'vtitle' })
    const showBtn = h('button', { type: 'button', class: 'btn-blue', data: { act: 'show', hint: 'h_show' }, on: { click: () => { body.classList.remove('flash'); void body.offsetWidth; body.classList.add('flash') } } }, ic('eye'), ' ', T('show'))
    const body = h('div', { class: 'rbody' })

    const amt = (cls, key, cents, sign, strong) => {
      const v = h('span', { class: 'amt' })
      const k = 'ov-' + key
      tick(v, cents, core.usd, shown[k])
      shown[k] = cents
      return h('tr', { class: cls + (strong ? ' strong' : ''), data: { row: key } }, h('th', { scope: 'row' }, sign ? h('i', null, sign) : null, T('rpt_' + key)), h('td', null, v))
    }

    const chart = (r) => {
      const max = Math.max(1, ...r.series.map((s) => s.cents))
      const bars = h('div', { class: 'bars', role: 'img', 'aria-label': T('revenue') + ' ' + core.usd(r.revenue) }, r.series.map((s, i) => h('span', { class: 'cbar', title: s.label + ': ' + core.usd(s.cents) }, h('i', { style: 'height:0%', data: { h: Math.round(s.cents / max * 100) } }), h('b', null, r.series.length <= 14 || i % 5 === 0 ? s.label : ''))))
      window.requestAnimationFrame(() => window.requestAnimationFrame(() => bars.querySelectorAll('i').forEach((i) => { i.style.height = i.dataset.h + '%' })))
      return h('div', { class: 'chart' }, h('div', { class: 'chart-head' }, h('span', null, T('revenue')), h('strong', { class: 'chart-total' }, core.usd(r.revenue))), bars)
    }

    const overview = (r) => h('div', { class: 'ov' }, chart(r), h('table', { class: 'rt' }, h('tbody', null,
      amt('', 'total_sales', r.totalSales, '+'), amt('', 'item_discounts', r.itemDisc, '\u2212'), amt('', 'store_discounts', r.storeDisc, '\u2212'), amt('', 'membership_discounts', r.memberDisc, '\u2212'),
      amt('', 'net_sales', r.net, '', true), amt('', 'refunds', r.refunds, '\u2212'), amt('', 'revenue', r.revenue, '', true),
      h('tr', { class: 'strong', data: { row: 'collected_total' } }, h('th', { scope: 'row', 'tabindex': '0', data: { hint: 'h_collected' } }, T('collected_total')), h('td', null, (() => { const v = h('span', { class: 'amt' }); tick(v, r.collected, core.usd, shown['ov-collected']); shown['ov-collected'] = r.collected; return v })())))))

    const statusChip = (s) => h('span', { class: 'chip ' + (s.status === 'notpaid' ? 'warn' : 'ok') }, s.status === 'notpaid' ? T('not_paid') : T('completed'))
    const who = (s) => (s.cust ? ctx.customer(s.cust).name : T('walk_in'))
    const methodOf = (s) => (s.status === 'notpaid' ? '\u2013' : { cash: 'Cash', card: 'Card', khqr: 'KHQR' }[s.method])
    const receiptsView = (r) => {
      if (!r.rows.length) return h('p', { class: 'empty' }, T('no_sales'))
      if (phone) return h('ul', { class: 'rlist' }, r.rows.map((s) => h('li', { data: { receipt: s.receipt }, class: s.own ? 'own' : '' }, h('div', null, h('strong', null, s.receipt), h('small', null, core.fmtDate(s.ymd) + ' ' + s.time.slice(0, 5) + ' \u00B7 ' + who(s) + ' \u00B7 ' + methodOf(s))), h('div', { class: 'r-end' }, h('b', null, core.usd(s.total)), statusChip(s)))))
      return h('table', { class: 'rt rt-wide' },
        h('thead', null, h('tr', null, ['receipt', 'date', 'customer', 'payment', 'status', 'revenue'].map((k, i) => h('th', { scope: 'col', class: i === 5 ? 'end' : '' }, T('rpt_' + k))))),
        h('tbody', null, r.rows.map((s) => h('tr', { data: { receipt: s.receipt }, class: s.own ? 'own' : '' }, h('td', { class: 'mono' }, s.receipt), h('td', null, core.fmtDate(s.ymd) + ' ' + s.time.slice(0, 5)), h('td', null, who(s)), h('td', null, methodOf(s)), h('td', null, statusChip(s)), h('td', { class: 'end' }, core.usd(s.total))))))
    }
    const methodsView = (r) => h('table', { class: 'rt' }, h('tbody', null,
      r.methods.map((m) => h('tr', { data: { row: m.key } }, h('th', { scope: 'row' }, m.key === 'notpaid' ? T('not_paid') : { cash: 'Cash', card: 'Card', khqr: 'KHQR' }[m.key], h('small', null, ' \u00B7 ' + m.count)), h('td', null, core.usd(m.cents)))),
      h('tr', { class: 'strong', data: { row: 'total' } }, h('th', { scope: 'row' }, T('revenue')), h('td', null, core.usd(r.revenue)))))

    const paint = () => {
      const r = rep()
      rangeText.textContent = core.fmtDate(r.fromDate) + ' 00:00 \u2192 ' + core.fmtDate(r.toDate) + ' 23:59'
      chips.querySelectorAll('button').forEach((b, i) => b.setAttribute('aria-pressed', String(rangeKeys[i][0] === st.range)))
      viewBtns.forEach((v) => {
        v.b.setAttribute('aria-pressed', String(v.key === st.view))
        v.n.textContent = v.key === 'receipts' ? String(r.count) : v.key === 'methods' ? String(r.methods.filter((m) => m.count).length) : ''
      })
      title.textContent = T(viewDefs.find((v) => v[0] === st.view)[1])
      body.replaceChildren(st.view === 'overview' ? overview(r) : st.view === 'receipts' ? receiptsView(r) : methodsView(r))
    }

    const card = h('div', { class: 'rcard' },
      h('div', { class: 'rhead' }, title, h('button', { type: 'button', class: 'ibtn', 'aria-label': T('filters'), on: { click: () => ctx.toast('demo') } }, ic('filter')), showBtn, h('button', { type: 'button', class: 'ibtn', 'aria-label': T('more_actions'), on: { click: () => ctx.toast('demo') } }, ic('dots'))),
      body)
    const rootEl = h('div', { class: 'rp ' + (phone ? 'r-phone' : 'r-desk') },
      phone ? null : topTabs(ctx, ['sales', 'returns', 'expenses', 'reports'], 'reports'),
      h('div', { class: 'rrange' }, rangeText, chips),
      h('div', { class: 'vchips', role: 'group', 'aria-label': T('reports') }, viewBtns.map((v) => v.b)),
      card)
    host.append(rootEl)
    paint()
    return { refresh: paint }
  }

  const customers = (ctx, host) => {
    const { S, T } = ctx
    const st = S.customers
    const phone = ctx.phone
    const norm = (s) => String(s).toLowerCase().replace(/[\s-]/g, '')
    const list = h('div', { class: 'cu-list' })
    const detail = h('aside', { class: 'cu-detail', 'aria-label': T('customer'), hidden: true })
    const search = h('input', { class: 'inp', type: 'search', placeholder: T('cu_search'), 'aria-label': T('cu_search'), value: st.q, data: { act: 'cu-search', hint: 'h_csearch' }, on: { input: (e) => { st.q = e.target.value; paintList() } } })

    const open = (id) => { st.open = id; ctx.changed() }
    const addDialog = () => {
      const name = h('input', { class: 'inp', type: 'text', autocomplete: 'off', 'aria-label': T('name'), data: { act: 'add-name' } })
      const phoneIn = h('input', { class: 'inp', type: 'text', inputmode: 'tel', autocomplete: 'off', 'aria-label': T('phone'), data: { act: 'add-phone' } })
      const err = h('p', { class: 'err', hidden: true, role: 'alert' }, T('name_required'))
      ctx.modal({
        title: T('add_customer'), focus: name,
        body: h('div', { class: 'form' }, h('label', null, h('span', null, T('name'), ' *'), name), h('label', null, h('span', null, T('phone')), phoneIn), err),
        actions: [
          { label: T('cancel'), act: 'add-cancel' },
          { label: T('save'), act: 'add-save', primary: true, keep: true, run: () => {
            const v = name.value.trim()
            if (!v) { err.hidden = false; name.setAttribute('aria-invalid', 'true'); name.focus(); return false }
            const c = ctx.addCustomer(v, phoneIn.value.trim())
            st.q = ''
            st.open = c.id
            ctx.changed()
            return true
          } }
        ]
      })
    }
    const initials = (n) => n.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w.charAt(0).toUpperCase()).join('')

    const paintList = () => {
      const q = norm(st.q)
      const all = ctx.customers()
      const rows = all.filter((c) => !q || norm(c.name).includes(q) || norm(c.phone).includes(q) || norm(c.member).includes(q))
      list.replaceChildren()
      if (!rows.length) { list.append(h('p', { class: 'empty' }, T('no_match'))); return }
      if (phone) {
        list.append(h('ul', { class: 'cu-cards' }, rows.map((c) => h('li', null, h('button', { type: 'button', data: { act: 'cu-' + c.id, hint: null }, on: { click: () => open(c.id) } }, h('span', { class: 'av' }, initials(c.name)), h('span', { class: 'cu-main' }, h('strong', null, c.name), h('small', null, c.member + ' \u00B7 ' + c.phone)), h('span', { class: 'pts' }, String(c.points)))))))
      } else {
        list.append(h('table', { class: 'rt cu-table' },
          h('thead', null, h('tr', null, [['name', 'name'], ['membership', 'membership'], ['loyalty_points', 'loyalty_points'], ['phone', 'phone']].map(([k, t]) => h('th', { scope: 'col' }, T(t))))),
          h('tbody', null, rows.map((c, i) => h('tr', { class: st.open === c.id ? 'sel' : '', data: { cust: c.id } },
            h('td', null, h('button', { type: 'button', class: 'rowbtn', 'aria-pressed': String(st.open === c.id), data: { act: 'cu-' + c.id, hint: i === 0 ? 'h_crow' : null }, on: { click: () => open(c.id) } }, h('span', { class: 'av' }, initials(c.name)), c.name)),
            h('td', { class: 'mono' }, c.member), h('td', { class: 'pts' }, String(c.points)), h('td', null, c.phone))))))
      }
    }

    const paintDetail = () => {
      const c = st.open ? ctx.customer(st.open) : null
      detail.hidden = !c
      detail.replaceChildren()
      if (!c) return
      const sales = ctx.sales().filter((s) => s.cust === c.id).sort((a, b) => (a.ago - b.ago) || (a.time < b.time ? 1 : -1))
      const collected = sales.reduce((t, s) => t + (s.status === 'notpaid' ? 0 : s.total), 0)
      detail.append(
        h('div', { class: 'cd-head' },
          phone ? h('button', { type: 'button', class: 'ibtn', 'aria-label': T('back'), data: { act: 'cd-back' }, on: { click: () => open(null) } }, ic('chevL')) : null,
          h('span', { class: 'av lg' }, initials(c.name)),
          h('div', { class: 'cd-name' }, h('strong', null, c.name), h('small', null, c.member + ' \u00B7 ' + c.phone)),
          phone ? null : h('button', { type: 'button', class: 'ibtn', 'aria-label': T('close'), data: { act: 'cd-close' }, on: { click: () => open(null) } }, ic('x'))),
        h('h4', null, T('purchases')),
        sales.length ? h('ul', { class: 'cd-sales' }, sales.map((s) => h('li', { data: { receipt: s.receipt }, class: s.own ? 'own' : '' },
          h('div', null, h('strong', { class: 'mono' }, s.receipt), h('small', null, core.fmtDate(s.ymd) + ' ' + s.time.slice(0, 5))),
          h('div', { class: 'r-end' }, h('b', null, core.usd(s.total)), h('span', { class: 'chip ' + (s.status === 'notpaid' ? 'warn' : 'ok') }, s.status === 'notpaid' ? T('not_paid') : T('completed')))))) : h('p', { class: 'empty' }, T('no_purchases')),
        h('div', { class: 'cd-sum' }, h('span', null, T('collected_total')), h('strong', null, core.usd(collected))))
    }

    const rootEl = h('div', { class: 'cu ' + (phone ? 'cu-phone' : 'cu-desk') },
      phone ? null : topTabs(ctx, ['customers', 'suppliers', 'delivery', 'conflicts'], 'customers'),
      h('div', { class: 'cu-main' },
        h('div', { class: 'cu-bar' }, h('label', { class: 'inp-wrap' }, ic('search'), search),
          h('button', { type: 'button', class: 'btn-blue', data: { act: 'add-customer', hint: 'h_add' }, on: { click: addDialog } }, ic('plus'), ' ', T('add_customer'))),
        h('div', { class: 'cu-body' }, list, detail)))
    const paint = () => {
      rootEl.classList.toggle('has-open', !!st.open)
      paintList()
      paintDetail()
    }
    host.append(rootEl)
    paint()
    return { refresh: paint }
  }

  screens.count = count
  screens.reports = reports
  screens.customers = customers
})(window)
