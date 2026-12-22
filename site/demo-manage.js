'use strict'

;(function (root) {
  const { h, ic, art, tick, topTabs } = root.BOSUI
  const core = root.BOSCore
  const screens = root.BOSScreens || (root.BOSScreens = {})

  const pager = (ctx, total) => h('div', { class: 'pager pager-mid', 'aria-hidden': 'true' },
    h('button', { type: 'button', tabindex: '-1', on: { click: () => ctx.toast('demo') } }, ic('chevL'), ctx.T('back')),
    h('span', { class: 'pg-range' }, '1-' + total + ' / ' + total), h('span', { class: 'pg-box' }, '1'), h('span', null, '/ 1'),
    h('button', { type: 'button', tabindex: '-1', on: { click: () => ctx.toast('demo') } }, ctx.T('next'), ic('chevR')))

  const costsOf = (data) => { const out = {}; data.products.forEach((p) => { out[p.id] = core.cents(data.extra[p.id].cost) }); return out }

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
      const ex = data.extra[p.id]
      const input = h('input', {
        class: 'cnt', type: 'text', inputmode: 'numeric', autocomplete: 'off', 'aria-label': T('count') + ': ' + p.name, data: { act: 'cnt-' + p.id, hint: p.id === 'clay-mask' ? 'h_cnt' : null },
        on: { keydown: (e) => { if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && !/\d/.test(e.key)) e.preventDefault() }, input: (e) => { const v = e.target.value.replace(/\D/g, '').slice(0, 5); e.target.value = v; setEntry(p.id, v === '' ? null : { val: v }) } }
      })
      const stBtn = h('button', { type: 'button', class: 'stbtn', data: { act: 'st-' + p.id, hint: p.id === 'clay-mask' ? 'h_status' : null }, 'aria-haspopup': 'dialog', on: { click: () => openPop(p, input) } })
      const nowPill = h('span', { class: 'now' })
      const countedEl = h('span', { class: 'crow-counted' })
      const tag = h('span', { class: 'tag-wait' }, T('approval_pending'))
      const el = h('li', { class: 'crow', data: { pid: p.id } },
        h('span', { class: 'crow-art' }, art(p.id)),
        h('div', { class: 'crow-main' }, h('strong', null, p.name),
          h('small', { class: 'sub1' }, h('span', { class: 'sub-t' }, p.barcode + ' \u00B7 ' + p.category), h('span', { class: 'sub-f' }, ' \u00B7 '), h('b', { class: 'price' }, core.usd(core.cents(p.price))), h('span', { class: 'sub-f' }, ' \u00B7 '), h('b', { class: 'cost' }, core.usd(core.cents(ex.cost)))), tag),
        h('div', { class: 'crow-before' }),
        h('div', { class: 'crow-now' }, phone ? h('span', { class: 'lab' }, T('now')) : null, nowPill),
        phone ? h('div', { class: 'crow-cnt' }, countedEl) : h('div', { class: 'crow-cnt' }, countedEl, h('span', { class: 'st-wrap' }, stBtn)),
        phone ? h('div', { class: 'crow-ctl' }, h('span', { class: 'st-wrap' }, stBtn), input) : h('div', { class: 'crow-ctl' }, input),
        h('div', { class: 'crow-last' }))
      return { el, input, stBtn, nowPill, tag, countedEl }
    }

    const openPop = (p, input) => {
      const now = nowOf(p.id)
      const c = countedOf(p.id)
      const tool = (act, icon, label, run, cls) => h('button', { type: 'button', class: cls || '', data: { act }, on: { click: run } }, ic(icon), ' ', label)
      const newer = Math.min(now, Math.max(3, Math.floor(now / 4)))
      const lotsSeen = [{ date: core.fmtDate(core.addDays(ctx.today, -84)), seen: now - newer }, { date: core.fmtDate(core.addDays(ctx.today, -21)), seen: newer }]
      const totalVal = h('strong', null, '\u2014')
      const lotInputs = lotsSeen.map((l, n) => h('input', { class: 'inp lot-in', type: 'text', inputmode: 'decimal', autocomplete: 'off', placeholder: String(l.seen), 'aria-label': l.date, data: { act: 'lot-' + p.id + '-' + (n + 1) }, on: { input: () => {
        const vals = lotInputs.map((x) => x.value.trim())
        totalVal.textContent = vals.every((v) => /^\d+$/.test(v)) ? String(vals.reduce((a, v) => a + Number(v), 0)) : '\u2014'
      } } }))
      const lotRows = h('div', { class: 'cpop-lots' }, lotsSeen.map((l, n) => h('div', { class: 'cpop-lot' }, h('strong', null, l.date), h('span', { class: 'seen' }, String(l.seen)), lotInputs[n])))
      const totalRow = h('div', { class: 'cpop-total' }, h('span', null, T('c_total')), totalVal)
      const box = h('div', { class: 'winbox cpopw' },
        h('div', { class: 'win-head' }, h('strong', null, T('c_open', { name: p.name })), h('button', { type: 'button', class: 'sh-x', 'aria-label': T('close'), data: { act: 'pop-close-' + p.id }, on: { click: () => ctx.closeModal() } }, ic('x'))),
        h('div', { class: 'win-body' },
          h('div', { class: 'cpop-tools' },
            tool('match-' + p.id, 'check', T('matches'), () => { ctx.closeModal(); setEntry(p.id, { match: true }) }),
            tool('differs-' + p.id, 'x', T('c_differs'), () => { ctx.closeModal(); input.focus({ preventScroll: true }) }),
            st.entries[p.id] ? tool('clear-' + p.id, 'rotate', T('clear_count'), () => { ctx.closeModal(); setEntry(p.id, null) }, 'clr') : null),
          h('div', { class: 'cpop-now' }, h('span', null, T('now')), h('strong', null, now + ' ' + T('pcs'))),
          lotRows,
          totalRow))
      ctx.modal({ raw: box, label: p.name, cls: 'win-back', focus: box.querySelector('.cpop-tools button') })
    }

    const tabBtn = (key, label, hint, showN) => {
      const n = h('span', { class: 'n' })
      const b = h('button', { type: 'button', class: 'ctab', data: { act: 'ctab-' + key, hint }, on: { click: () => { st.tab = key; ctx.changed() } } }, label, ' ', n)
      return { b, n, key, showN }
    }
    const tabs = [tabBtn('all', T('all'), null, false), tabBtn('not', T('not_checked'), null, true), tabBtn('wait', T('approval_pending'), null, true)]
    const list = h('ul', { class: 'clist' })
    data.products.forEach((p) => { rowsEl[p.id] = makeRow(p); list.append(rowsEl[p.id].el) })
    const empty = h('p', { class: 'empty', hidden: true }, T('nothing_waiting'))
    const search = h('input', { class: 'inp', type: 'search', placeholder: T('search'), 'aria-label': T('search'), value: st.q, data: { act: 'csearch' }, on: { input: (e) => { st.q = e.target.value; paint() } } })
    const submit = h('button', { type: 'button', class: 'btn-send', data: { act: 'submit', hint: 'h_submit' }, on: { click: () => openReview() } }, ic('send'), ' ', T('submit'))
    const group = h('div', { class: 'cgroup' }, h('strong', null, T('c_group_never').toUpperCase()), ' ', h('span', { class: 'gn' }), h('span', { class: 'grow' }), ic('chevD'))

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
        title: T('c_submit_title'), body,
        actions: [
          { label: T('cancel'), act: 'review-cancel' },
          { label: T('submit'), act: 'review-submit', primary: true, run: () => {
            Object.keys(st.entries).forEach((pid) => { st.waiting[pid] = { counted: countedOf(pid), now: ctx.stock(pid) } })
            st.entries = {}
            st.pop = null
            st.tab = 'wait'
            ctx.changed()
            ctx.toast('c_submitted')
          } }
        ]
      })
    }

    const header = phone ? null : h('div', { class: 'chead' }, h('span'), h('span', null, T('product')), h('span', null, T('c_before')), h('span', null, T('now')), h('span', null, T('counted')), h('span', null, T('count')), h('span', null, T('c_last')))
    const rootEl = h('div', { class: 'cnt-screen ' + (phone ? 'c-phone' : 'c-desk') },
      phone ? null : topTabs(ctx, ['inventory', 'count_sessions', 'count_tasks'], 'inventory'),
      h('div', { class: 'ctabs', role: 'group', 'aria-label': T('inventory') }, tabs.map((t) => t.b)),
      h('div', { class: 'ctools' }, h('label', { class: 'inp-wrap' }, search),
        h('button', { type: 'button', class: 'ibtn', 'aria-label': T('scan'), tabindex: '-1', on: { click: () => ctx.toast('demo') } }, ic('scan')),
        h('button', { type: 'button', class: 'ibtn brown', 'aria-label': T('filters'), tabindex: '-1', on: { click: () => ctx.toast('demo') } }, ic('filter'), h('span', { class: 'fbadge' }, '1')),
        h('button', { type: 'button', class: 'ibtn flat', 'aria-label': T('more_actions'), tabindex: '-1', on: { click: () => ctx.toast('demo') } }, ic('dots')),
        h('span', { class: 'grow' }),
        phone ? null : h('button', { type: 'button', class: 'ibtn flat', 'aria-label': T('count'), tabindex: '-1', on: { click: () => ctx.toast('demo') } }, ic('cliplist'))),
      h('div', { class: 'ctools2' }, h('button', { type: 'button', class: 'ibtn flat', 'aria-label': T('count'), tabindex: '-1', on: { click: () => ctx.toast('demo') } }, ic('list')), h('span', { class: 'grow' }), submit),
      header, pager(ctx, data.products.length), group, list, empty, pager(ctx, data.products.length))
    if (header && 'ResizeObserver' in window) {
      const gutter = () => { header.style.paddingInlineEnd = (12 + list.offsetWidth - list.clientWidth) + 'px' }
      new ResizeObserver(gutter).observe(list)
      window.setTimeout(gutter, 0)
    }

    const paint = () => {
      const q = st.q.trim().toLowerCase()
      const nums = { all: data.products.length, not: 0, wait: 0 }
      data.products.forEach((p) => { const s = statusOf(p.id); if (s === 'not') nums.not += 1; if (s === 'wait') nums.wait += 1 })
      tabs.forEach((t) => {
        t.b.setAttribute('aria-pressed', String(st.tab === t.key))
        t.n.textContent = t.showN ? String(nums[t.key]) : ''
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
        r.nowPill.textContent = String(now)
        r.nowPill.setAttribute('data-unit', T('pcs'))
        r.input.placeholder = String(now)
        const c = countedOf(p.id)
        r.countedEl.textContent = c == null ? '' : String(c)
        if (document.activeElement !== r.input) r.input.value = c == null ? '' : String(c)
        r.input.readOnly = s === 'wait'
        r.input.classList.toggle('has', s !== 'not')
        r.stBtn.setAttribute('aria-label', T('status') + ': ' + p.name)
        r.stBtn.dataset.state = s === 'not' ? 'not' : c === now ? 'ok' : 'diff'
        r.tag.hidden = s !== 'wait'
        r.stBtn.disabled = s === 'wait'
      })
      group.hidden = st.tab !== 'all' || nums.not === 0
      group.querySelector('.gn').textContent = String(nums.not)
      empty.hidden = shown !== 0
      empty.textContent = st.tab === 'wait' ? T('nothing_waiting') : T('no_match')
      const has = Object.keys(st.entries).length > 0
      submit.classList.toggle('dim', !has)
    }
    host.append(rootEl)
    paint()
    return { refresh: paint }
  }

  const rangeKeys = [['alltime', 'all_time', 'range-alltime', true], ['today', 'today', 'range-today', true], ['yesterday', 'yesterday', 'range-yesterday', true], ['week', 'last_7_days', 'range-week', true], ['month30', 'last_30_days', 'range-month30', true], ['thisweek', 'this_week', 'range-thisweek', true], ['month', 'this_month', 'range-month', true], ['thisyear', 'this_year', 'range-thisyear', true], ['lastmonth', 'last_month', 'range-lastmonth', true]]

  const reports = (ctx, host) => {
    const { S, T, data } = ctx
    const st = S.reports
    const phone = ctx.phone
    const shown = S.shown
    const costs = costsOf(data)
    const rep = () => core.report(ctx.sales(), st.applied || st.range, ctx.today, costs)

    const rangeText = h('p', { class: 'daterange' })
    const chips = h('div', { class: 'rchips', role: 'group', 'aria-label': T('range') },
      rangeKeys.map(([key, label, act, real]) => h('button', { type: 'button', data: { act, hint: key === 'week' ? 'h_range' : null }, on: { click: () => { if (!real) { ctx.toast('demo'); return } st.range = key; ctx.changed() } } }, T(label))))
    if (!st.applied) st.applied = st.range
    const select = h('select', { class: 'vsel', 'aria-label': T('reports'), data: { act: 'view-select' }, on: { change: (e) => { st.view = e.target.value; ctx.changed() } } },
      h('option', { value: 'overview' }, T('rpt_overview')), h('option', { value: 'receipts' }, T('rpt_sales_list')), h('option', { value: 'methods' }, T('rpt_payments')))
    const mChip = h('button', { type: 'button', class: 'vchip', data: { act: 'view-methods' }, on: { click: () => { st.view = st.view === 'methods' ? 'overview' : 'methods'; ctx.changed() } } }, T('rpt_payments'), ' ', h('span', { class: 'n' }))
    const vchips = h('div', { class: 'vchips', role: 'group', 'aria-label': T('reports') }, mChip,
      h('button', { type: 'button', class: 'vchip', on: { click: () => ctx.toast('demo') } }, T('by_reason'), ' ', h('span', { class: 'n' }, '0')),
      h('button', { type: 'button', class: 'vchip', on: { click: () => ctx.toast('demo') } }, T('expenses'), ' \u00B7 ', T('by_type'), ' ', h('span', { class: 'n' }, '0')))
    const showBtn = h('button', { type: 'button', class: 'btn-blue', data: { act: 'show', hint: 'h_show' }, on: { click: () => { st.applied = st.range; paint(); body.classList.remove('flash'); void body.offsetWidth; body.classList.add('flash') } } }, ic('eye'), ' ', T('show'))
    const body = h('div', { class: 'rbody' })

    const info = () => h('span', { class: 'rinfo', 'aria-hidden': 'true' }, ic('info'))
    const line = (key, cents, o) => {
      const v = h('span', { class: 'amt' })
      const k = 'ov-' + key
      tick(v, cents, core.usd, shown[k])
      shown[k] = cents
      const label = T(o.label || 'rpt_' + key)
      const detail = o.detail ? h('td', { class: 'dtl' }, v) : h('td', { class: 'dtl' })
      let amount
      if (o.detail) amount = h('td', null)
      else if (o.pill) amount = h('td', null, h('span', { class: 'ppill' }, v))
      else amount = h('td', null, v)
      return h('tr', { class: o.strong ? 'strong' : '', data: { row: key } }, h('th', { scope: 'row', tabindex: o.hint ? '0' : null, data: { hint: o.hint } }, h('i', null, o.sign || ''), label, o.info ? info() : null), detail, amount)
    }

    const overview = (r) => {
      const t = h('table', { class: 'rt ovt' },
        h('thead', null, h('tr', null, h('th', { scope: 'col' }, T('rpt_line')), h('th', { scope: 'col', class: 'dtl' }, T('rpt_detail')), h('th', { scope: 'col' }, T('rpt_amount')))),
        h('tbody', null,
          line('total_sales', r.totalSales, { sign: '+', detail: true, info: true }),
          line('item_discounts', r.itemDisc, { sign: '\u2212', detail: true }),
          line('store_discounts', r.storeDisc, { sign: '\u2212', detail: true }),
          line('membership_discounts', r.memberDisc, { sign: '\u2212', detail: true }),
          line('net_sales', r.net, { strong: true }),
          line('refunds', r.refunds, { sign: '\u2212', detail: true }),
          line('revenue', r.revenue, { strong: true, hint: 'h_revenue', info: true }),
          line('collected_total', r.collected, { strong: true, hint: 'h_collected', label: 'collected_total', info: true }),
          line('carried', r.revenue, { strong: true, label: 'rpt_carried', info: true }),
          line('cogs', r.cogs, { sign: '\u2212', detail: true, label: 'rpt_cogs', info: true }),
          line('deliv_in', 0, { sign: '+', detail: true, label: 'rpt_deliv_in', info: true }),
          line('deliv_out', 0, { sign: '\u2212', detail: true, label: 'rpt_deliv_out', info: true }),
          line('gross', r.profit, { strong: true, pill: true, label: 'rpt_gross', info: true }),
          line('opex', 0, { sign: '\u2212', detail: true, label: 'rpt_opex', info: true }),
          line('final', r.profit, { strong: true, label: 'rpt_final' })))
      if (phone) {
        const pl = (sign, label, cents, strong, info) => h('div', { class: 'pl' + (strong ? ' strong' : '') }, h('span', null, sign ? sign + ' ' : '', T(label), info ? h('span', { class: 'rinfo' }, ic('info')) : null), h('span', { class: 'mono' }, core.usd(cents)))
        const gl = () => h('hr', { class: 'pl-rule' })
        const grp = (title, ...kids) => h('section', { class: 'pgroup' }, h('strong', { class: 'pg-t' }, T(title)), kids)
        return h('div', { class: 'ov' },
          grp('revenue', pl('+', 'rpt_total_sales', r.totalSales), pl('\u2212', 'rpt_item_discounts', r.itemDisc), pl('\u2212', 'rpt_store_discounts', r.storeDisc), pl('\u2212', 'rpt_membership_discounts', r.memberDisc), gl(), pl('', 'rpt_net_sales', r.net, true), pl('\u2212', 'rpt_refunds', r.refunds), gl(), pl('', 'rpt_revenue', r.revenue, true, true)),
          grp('rpt_group_collected', gl(), pl('', 'collected_total', r.collected, true, true)),
          grp('est_profit', gl(), pl('', 'rpt_carried', r.revenue, true, true), pl('\u2212', 'rpt_cogs', r.cogs, false, true), pl('+', 'rpt_deliv_in', 0, false, true), pl('\u2212', 'rpt_deliv_out', 0, false, true), gl(), pl('', 'rpt_gross', r.profit, true, true), pl('\u2212', 'rpt_opex', 0, false, true), gl(), pl('', 'rpt_final', r.profit, true)))
      }
      return h('div', { class: 'ov' }, t)
    }

    const statusText = (s) => (s.status === 'notpaid' ? T('not_paid') : s.status === 'delivery' ? T('awaiting_delivery') : T('completed'))
    const who = (s) => (s.cust ? ctx.customer(s.cust).name : T('walk_in'))
    const methodOf = (s) => (s.status === 'notpaid' ? '\u2013' : T('m_' + s.method))
    const receiptsView = (r) => {
      if (!r.rows.length) return h('p', { class: 'empty' }, T('no_sales'))
      const unpaid = r.unpaid
      const parts = [[null, String(r.count) + ' ' + (r.count === 1 ? T('rpt_sale_one') : T('sales')).toLowerCase()], [T('revenue'), core.usd(r.revenue)]]
      if (unpaid) parts.push([T('rpt_pending'), core.usd(unpaid)], [T('rpt_rev_paid'), core.usd(r.revenue - unpaid)])
      parts.push([T('rpt_gross'), core.usd(r.profit) + (r.revenue ? ' (' + (r.profit / r.revenue * 100).toFixed(1) + '%)' : '')])
      const summary = h('p', { class: 'rsum' }, parts.map(([k, v], i) => h('span', null, i ? ' | ' : '', k ? k + ' ' : '', k ? h('b', null, v) : v)))
      if (phone) return h('div', null, summary, h('ul', { class: 'rlist' }, r.rows.map((s) => h('li', { data: { receipt: s.receipt }, class: s.own ? 'own' : '' }, h('div', null, h('strong', null, s.receipt), h('small', null, core.fmtDate(s.ymd) + ' ' + s.time.slice(0, 5) + ' \u00B7 ' + who(s) + ' \u00B7 ' + methodOf(s))), h('div', { class: 'r-end' }, h('b', null, core.usd(s.total)), h('small', null, statusText(s)))))))
      return h('div', null, summary, h('table', { class: 'rt rt-wide' },
        h('thead', null, h('tr', null, ['rpt_receipt', 'rpt_date', 'rpt_customer', 'cashier', 'rpt_payment', 'rpt_status', 'rpt_refunds', 'rpt_revenue'].map((k, i) => h('th', { scope: 'col', class: i > 5 ? 'end' : '' }, T(k))))),
        h('tbody', null, r.rows.map((s) => h('tr', { data: { receipt: s.receipt }, class: s.own ? 'own' : '' }, h('td', { class: 'mono' }, s.receipt), h('td', null, core.fmtDate(s.ymd) + ' ' + s.time.slice(0, 5)), h('td', null, who(s)), h('td', null, data.cashier), h('td', null, methodOf(s)), h('td', null, statusText(s)), h('td', { class: 'end' }, core.usd(0)), h('td', { class: 'end' }, core.usd(s.total)))),
          h('tr', { class: 'strong' }, h('td', { colspan: '6' }, T('c_total')), h('td', { class: 'end' }, core.usd(0)), h('td', { class: 'end' }, core.usd(r.revenue))))))
    }
    const methodsView = (r) => h('table', { class: 'rt rt-wide' },
      h('thead', null, h('tr', null, [['rpt_payment', false], ['sales', true], ['rpt_revenue', true], ['collected_total', true]].map(([k, e]) => h('th', { scope: 'col', class: e ? 'end' : '' }, T(k))))),
      h('tbody', null,
        r.methods.map((m) => h('tr', { data: { row: m.key } }, h('th', { scope: 'row' }, m.key === 'notpaid' ? T('not_paid') : T('m_' + m.key)), h('td', { class: 'end' }, String(m.count)), h('td', { class: 'end' }, core.usd(m.cents)), h('td', { class: 'end' }, core.usd(m.key === 'notpaid' ? 0 : m.cents)))),
        h('tr', { class: 'strong', data: { row: 'total' } }, h('th', { scope: 'row' }, T('c_total')), h('td', { class: 'end' }, String(r.count)), h('td', { class: 'end' }, core.usd(r.revenue)), h('td', { class: 'end' }, core.usd(r.collected)))))

    const paint = () => {
      const r = rep()
      rangeText.textContent = core.fmtDate(r.fromDate) + ' 00:00 \u2192 ' + core.fmtDate(r.toDate) + ' 23:59'
      chips.querySelectorAll('button').forEach((b, i) => b.setAttribute('aria-pressed', String(rangeKeys[i][0] === st.range)))
      select.value = st.view
      mChip.setAttribute('aria-pressed', String(st.view === 'methods'))
      mChip.querySelector('.n').textContent = String(r.methods.filter((m) => m.count).length)
      body.classList.toggle('stale', (st.applied || st.range) !== st.range)
      body.replaceChildren(st.view === 'overview' ? overview(r) : st.view === 'receipts' ? receiptsView(r) : methodsView(r))
    }

    const card = h('div', { class: 'rcard' },
      h('div', { class: 'rhead' }, select, h('button', { type: 'button', class: 'ibtn', 'aria-label': T('filters'), tabindex: '-1', on: { click: () => ctx.toast('demo') } }, ic('filter')), showBtn, h('button', { type: 'button', class: 'ibtn flat', 'aria-label': T('more_actions'), tabindex: '-1', on: { click: () => ctx.toast('demo') } }, ic('dots'))),
      body)
    const rootEl = h('div', { class: 'rp ' + (phone ? 'r-phone' : 'r-desk') },
      phone ? null : topTabs(ctx, ['sales', 'returns', 'expenses', 'reports'], 'reports', { sales: 'sales' }),
      h('div', { class: 'rrange' }, rangeText, chips),
      vchips,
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
    const search = h('input', { class: 'inp', type: 'search', placeholder: T('cu_search'), 'aria-label': T('cu_search'), value: st.q, data: { act: 'cu-search', hint: 'h_csearch' }, on: { input: (e) => { st.q = e.target.value; paintList() } } })
    const demoTap = () => ctx.toast('demo')
    const added = (c) => core.fmtDate(c.fresh ? ctx.today : core.addDays(ctx.today, -2)) + ' 13:45'

    const win = (title, body, foot, label) => h('div', { class: 'winbox' },
      h('div', { class: 'win-head' }, h('strong', null, title), h('button', { type: 'button', class: 'sh-x', 'aria-label': T('close'), data: { act: 'win-x' }, on: { click: () => ctx.closeModal() } }, ic('x'))),
      h('div', { class: 'win-body' }, body), foot ? h('div', { class: 'win-foot' }, foot) : null, label ? null : null)

    const purchases = (c) => {
      const sales = ctx.sales().filter((s) => s.cust === c.id).sort((a, b) => (a.ago - b.ago) || (a.time < b.time ? 1 : -1))
      const collected = sales.reduce((t, s) => t + (s.status === 'notpaid' ? 0 : s.total), 0)
      const off = sales.reduce((t, s) => t + s.off, 0)
      const tile = (k, v) => h('div', { class: 'ptile' }, h('small', null, k), h('strong', { class: 'mono' }, v))
      const body = h('div', { class: 'pw' },
        h('p', { class: 'daterange' }, core.fmtDate(core.addDays(ctx.today, -29)) + ' 00:00 \u2192 ' + core.fmtDate(ctx.today) + ' 23:59'),
        h('div', { class: 'ptiles' }, tile(T('purchases'), String(sales.length)), tile(T('collected_total'), core.usd(collected)), tile(T('store_discount'), core.usd(off)), tile(T('membership_discount'), core.usd(0))),
        sales.length ? h('table', { class: 'rt rt-wide cd-sales' },
          h('thead', null, h('tr', null, [['rpt_receipt', 0], ['rpt_date', 0], ['branch', 0], ['rpt_status', 0], ['c_total', 1]].map(([k, e]) => h('th', { scope: 'col', class: e ? 'end' : '' }, T(k))))),
          h('tbody', null, sales.map((s) => h('tr', { data: { receipt: s.receipt }, class: s.own ? 'own' : '' }, h('td', { class: 'mono' }, s.receipt), h('td', null, core.fmtDate(s.ymd) + ' ' + s.time.slice(0, 5)), h('td', null, T('shop')), h('td', null, h('span', { class: s.status === 'notpaid' ? 'st-pill warn' : 'st-pill ok' }, s.status === 'notpaid' ? T('not_paid') : s.status === 'delivery' ? T('awaiting_delivery') : T('completed'))), h('td', { class: 'end' }, core.usd(s.total)))))) : h('p', { class: 'empty' }, T('no_purchases')))
      ctx.modal({ raw: win(T('purchases') + ' -- ' + c.name, body, null), label: T('purchases'), cls: 'win-back', focus: null })
    }

    const open = (id) => {
      const c = ctx.customer(id)
      const pb = core.pointsBreakdown(c.points)
      const field = (k, v, cls) => h('div', { class: 'sd-row' }, h('span', { class: 'sd-l' }, T(k)), h('span', { class: 'sd-v ' + (cls || '') }, v))
      const body = h('div', { class: 'cdet' }, field('name', c.name), field('membership', c.member), field('loyalty', core.pts(core.pointsBalance(pb))), ...[['pts_earned', 'earned'], ['pts_redeemed', 'redeemed'], ['pts_reward', 'rewarded'], ['pts_deducted', 'deducted']].map(([k, f]) => field(k, core.pts(pb[f]))), field('phone', c.phone), field('email', '-'), field('gender', T('unspecified')), field('contact_options', '-'), field('notes', '-'), field('added', added(c)))
      const foot = [
        h('button', { type: 'button', class: 'btn-line', data: { act: 'cd-purchases' }, on: { click: () => purchases(c) } }, T('purchases')),
        h('button', { type: 'button', class: 'btn-line', on: { click: demoTap } }, T('records')),
        h('button', { type: 'button', class: 'btn-line', on: { click: demoTap } }, T('edit')),
        h('button', { type: 'button', class: 'btn-line danger', on: { click: demoTap } }, T('delete')),
        h('button', { type: 'button', class: 'btn-blue', data: { act: 'cd-close' }, on: { click: () => ctx.closeModal() } }, T('close'))]
      const detBox = win(c.name, body, foot)
      detBox.querySelector('.win-foot').classList.add('foot-row')
      ctx.modal({ raw: detBox, label: c.name, cls: 'win-back', focus: null })
    }

    const addDialog = () => {
      const name = h('input', { class: 'inp', type: 'text', autocomplete: 'off', 'aria-label': T('name'), data: { act: 'add-name' } })
      const phoneIn = h('input', { class: 'inp', type: 'text', inputmode: 'tel', autocomplete: 'off', 'aria-label': T('phone_number'), data: { act: 'add-phone' } })
      const emailIn = h('input', { class: 'inp', type: 'text', readonly: true, 'aria-label': T('email'), on: { focus: demoTap } })
      const memIn = h('input', { class: 'inp', type: 'text', readonly: true, placeholder: T('membership_auto'), 'aria-label': T('membership_number') })
      const genIn = h('input', { class: 'inp', type: 'text', readonly: true, value: T('unspecified'), 'aria-label': T('gender'), on: { focus: demoTap } })
      const conIn = h('input', { class: 'inp', type: 'text', readonly: true, 'aria-label': T('contact_options'), on: { focus: demoTap } })
      const err = h('p', { class: 'err', hidden: true, role: 'alert' }, T('name_required'))
      const lab = (k, el, star) => h('label', null, h('span', null, T(k) + (star ? ' *' : '')), el)
      const body = h('div', { class: 'form' }, lab('name', name, true), lab('phone_number', phoneIn), lab('email', emailIn), lab('membership_number', memIn), lab('gender', genIn), lab('contact_options', conIn), err)
      const save = () => {
        const v = name.value.trim()
        if (!v) { err.hidden = false; name.setAttribute('aria-invalid', 'true'); name.focus({ preventScroll: true }); return }
        const c = ctx.addCustomer(v, phoneIn.value.trim())
        c.fresh = true
        st.q = ''
        ctx.closeModal()
        ctx.changed()
      }
      const foot = [h('button', { type: 'button', class: 'btn-blue grow', data: { act: 'add-save' }, on: { click: save } }, T('save')), h('button', { type: 'button', class: 'btn-line', data: { act: 'add-cancel' }, on: { click: () => ctx.closeModal() } }, T('cancel'))]
      ctx.modal({ raw: win(T('add_customer'), body, foot), label: T('add_customer'), cls: 'win-back', focus: name })
    }

    const paintList = () => {
      const q = norm(st.q)
      const all = ctx.customers()
      const rows = all.filter((c) => !q || norm(c.name).includes(q) || norm(c.phone).includes(q) || norm(c.member).includes(q))
      list.replaceChildren()
      if (!rows.length) { list.append(h('p', { class: 'empty' }, T('no_match'))); return }
      if (phone) {
        list.append(h('ul', { class: 'cu-cards' }, rows.map((c) => h('li', null, h('button', { type: 'button', data: { act: 'cu-' + c.id }, on: { click: () => open(c.id) } }, h('span', { class: 'av' }, c.name.charAt(0).toUpperCase()), h('span', { class: 'cu-main' }, h('strong', null, c.name), h('small', { class: 'blue mono' }, c.member + ' \u00B7 ' + core.pts(c.points) + ' pts'), h('small', null, c.phone)))))))
        return
      }
      const year = core.ymdOf(new Date(Date.UTC(ctx.today.y, ctx.today.m - 1, ctx.today.d))).y
      list.append(h('table', { class: 'rt cu-table' },
        h('thead', null, h('tr', null, ['name', 'membership', 'loyalty', 'phone', 'email', 'gender', 'added', 'options'].map((k) => h('th', { scope: 'col' }, T(k))))),
        h('tbody', null,
          h('tr', { class: 'cu-year' }, h('td', { colspan: '8' }, h('strong', null, String(year)), ' ', h('span', { class: 'gn' }, String(rows.length)), h('button', { type: 'button', class: 'link-grey fold', 'aria-expanded': String(!st.fold), data: { act: 'cu-fold' }, on: { click: () => { st.fold = !st.fold; paintList() } } }, ic(st.fold ? 'chevR' : 'chevD'), ' ', T('collapse')))),
          st.fold ? null : rows.map((c, i) => h('tr', { data: { cust: c.id } },
            h('td', null, h('button', { type: 'button', class: 'rowbtn', data: { act: 'cu-' + c.id, hint: i === 0 ? 'h_crow' : null }, on: { click: () => open(c.id) } }, c.name)),
            h('td', { class: 'mono blue' }, c.member), h('td', { class: 'blue' }, core.pts(c.points)), h('td', null, c.phone), h('td', null, '-'), h('td', null, T('unspecified')), h('td', null, added(c)),
            h('td', null, h('button', { type: 'button', class: 'ibtn dots', 'aria-label': T('options') + ': ' + c.name, on: { click: demoTap } }, ic('dots'))))))))
    }

    const rootEl = h('div', { class: 'cu ' + (phone ? 'cu-phone' : 'cu-desk') },
      phone ? null : topTabs(ctx, ['customers', 'suppliers', 'delivery', 'conflicts'], 'customers'),
      h('div', { class: 'cu-main' },
        phone ? null : h('div', { class: 'sub-tabs2', role: 'group' }, h('button', { type: 'button', 'aria-pressed': 'true' }, ic('list'), T('directory')), h('button', { type: 'button', tabindex: '-1', 'aria-pressed': 'false', on: { click: demoTap } }, ic('receiptd'), T('invoices'))),
        h('div', { class: 'cu-acts' },
          h('button', { type: 'button', class: 'btn-line', tabindex: '-1', on: { click: demoTap } }, ic('rotate'), ' ', T('history')),
          h('button', { type: 'button', class: 'btn-line grow', tabindex: '-1', on: { click: demoTap } }, ic('list'), ' ', T('manage')),
          h('button', { type: 'button', class: 'btn-blue grow', data: { act: 'add-customer', hint: 'h_add' }, on: { click: addDialog } }, ic('plus'), ' ', T('add_customer'))),
        h('div', { class: 'cu-bar' }, h('label', { class: 'inp-wrap' }, search), h('button', { type: 'button', class: 'btn-line', tabindex: '-1', on: { click: demoTap } }, ic('filter'), ' ', T('filters'))),
        pager(ctx, ctx.customers().length),
        h('div', { class: 'cu-body' }, list)))
    host.append(rootEl)
    paintList()
    return { refresh: paintList }
  }

  screens.count = count
  screens.reports = reports
  screens.customers = customers
})(window)
