'use strict'

;(function (root) {
  const { h, ic, art, topTabs, foldRow, rowList } = root.BOSUI
  const core = root.BOSCore
  const screens = root.BOSScreens || (root.BOSScreens = {})

  const RANGES = [['today', 'today', 'dash-today'], ['week', 'last_7_days', 'dash-week'], ['month30', 'last_30_days', 'dash-month']]

  const ranked = (map, limit) => Object.keys(map).map((k) => ({ key: k, cents: map[k] })).sort((a, b) => b.cents - a.cents).slice(0, limit)

  const listCard = (title, rows, label) => h('section', { class: 'dcard' },
    h('h4', null, title),
    rows.length
      ? h('ol', { class: 'dlist' }, rows.map((r) => h('li', null, h('span', { class: 'dn' }, label(r)), h('b', null, core.usd(r.cents)))))
      : null)

  const dashboard = (ctx, host) => {
    const { S, T } = ctx
    const st = S.dash
    const rep = () => core.report(ctx.sales(), st.range, ctx.today)

    const rangeRow = foldRow({ label: T('range'), more: T('more_actions'), onText: T('fold_on'), act: 'dash', fill: true, current: st.range, onPick: (v) => { st.range = v; ctx.changed() },
      items: RANGES.map(([key, label, act]) => ({ v: key, text: T(label), short: key === 'week' ? T('last_7_days_short') : key === 'month30' ? T('last_30_days_short') : null, act })) })
    const body = h('div', { class: 'dbody' })

    const chart = (r) => {
      const max = Math.max(1, ...r.series.map((s) => s.cents))
      const bars = h('div', { class: 'bars', role: 'img', 'aria-label': T('revenue_flow') + ' ' + core.usd(r.revenue) }, r.series.map((s, i) => h('span', { class: 'cbar', title: s.label + ': ' + core.usd(s.cents) }, h('i', { data: { h: Math.round(s.cents / max * 100) } }), h('b', null, i % (r.series.length > 14 ? 5 : ctx.phone && r.series.length > 5 ? 2 : 1) === 0 ? s.label : ''))))
      window.requestAnimationFrame(() => window.requestAnimationFrame(() => bars.querySelectorAll('i').forEach((i) => { i.style.height = i.dataset.h + '%' })))
      return h('div', { class: 'chart' }, h('div', { class: 'chart-head' }, h('span', null, T('revenue_flow')), h('strong', { class: 'chart-total' }, core.usd(r.revenue))), bars)
    }

    const paint = () => {
      const r = rep()
      rangeRow.paint(st.range)
      const products = {}
      const people = {}
      r.rows.forEach((s) => {
        s.lines.forEach((l) => { products[l[0]] = (products[l[0]] || 0) + l[1] * core.saleUnit(l, ctx.data.products) - (l[2] || 0) })
        if (s.cust) people[s.cust] = (people[s.cust] || 0) + s.total
      })
      const recent = ctx.sales().slice().sort((a, b) => (a.ago - b.ago) || (a.time < b.time ? 1 : -1)).slice(0, 4)
      body.replaceChildren(
        chart(r),
        h('div', { class: 'dgrid' },
          listCard(T('top_products'), ranked(products, 4), (x) => ctx.data.products.find((p) => p.id === x.key).name),
          listCard(T('top_customers'), ranked(people, 4), (x) => ctx.customer(x.key).name)),
        h('section', { class: 'dcard' },
          h('h4', null, T('recent_sales')),
          h('ul', { class: 'dlist rec' }, recent.map((s) => h('li', { class: s.own ? 'own' : '', data: { receipt: s.receipt } },
            h('span', { class: 'dn' }, h('button', { type: 'button', class: 'linkbtn mono', data: { act: 'open-' + s.receipt }, on: { click: () => { ctx.S.receipt.id = s.receipt; ctx.go('receipts') } } }, s.receipt), h('small', null, ' \u00B7 ' + (s.cust ? ctx.customer(s.cust).name : T('walk_in')))), h('b', null, core.usd(s.total)))))))
    }

    host.append(h('div', { class: 'dash' },
      ctx.phone ? null : h('div', { class: 'top-tabs' }, h('button', { type: 'button', 'aria-pressed': 'true' }, T('dashboard'))),
      h('div', { class: 'rrange' }, h('span'), h('div', { class: 'r-line' }, rangeRow)),
      body))
    paint()
    return { refresh: paint }
  }

  const products = (ctx, host) => {
    const { S, T } = ctx
    const st = S.products
    const search = h('input', { type: 'search', class: 'inp', placeholder: T('search') + '\u2026', 'aria-label': T('search'), data: { act: 'pr-search' }, on: { input: (e) => { st.q = e.target.value; paint() } } })
    search.value = st.q
    const list = h('div', { class: 'plist' })
    const paint = () => {
      const q = st.q.trim().toLowerCase()
      const rows = ctx.data.products.filter((p) => !q || (p.name + ' ' + p.barcode + ' ' + p.category).toLowerCase().includes(q))
      const price = (p) => core.usd(core.cents(p.price))
      const open = () => ctx.toast('msg_product_open')
      const picture = (p) => h('span', { class: 'pr-art' }, art(p.id))
      const stockPill = (p) => { const n = ctx.stock(p.id); return h('span', { class: 'pill' + (n < 50 ? ' low' : '') }, n + ' ' + T('pcs')) }
      list.replaceChildren(ctx.phone
        ? rowList(rows.map((p) => ({ data: { pid: p.id }, art: picture(p), name: p.name, amount: price(p), sub: p.category, tag: stockPill(p), act: 'pr-' + p.id, run: open })))
        : h('div', { class: 'rt-scroll' }, h('table', { class: 'rt pr-table' },
          h('thead', null, h('tr', null, h('th', { scope: 'col' }, T('product')), h('th', { scope: 'col' }, T('price')), h('th', { scope: 'col' }, T('stock')))),
          h('tbody', null, rows.map((p) => h('tr', { data: { pid: p.id } },
            h('td', null, h('button', { type: 'button', class: 'pr-name rowbtn', data: { act: 'pr-' + p.id }, on: { click: open } }, picture(p), h('span', null, h('strong', null, p.name), h('small', null, p.category)))),
            h('td', null, price(p)),
            h('td', null, stockPill(p))))))))
    }
    host.append(h('div', { class: 'prod' },
      ctx.phone ? null : h('div', { class: 'top-tabs' }, h('button', { type: 'button', 'aria-pressed': 'true' }, T('products'))),
      h('div', { class: 'cu-bar' }, h('label', { class: 'inp-wrap' }, ic('search'), search)),
      list))
    paint()
    return { refresh: paint }
  }

  const sales = (ctx, host) => {
    const { T } = ctx
    const body = h('div', { class: 'slist' })
    const methodOf = (s) => (s.status === 'notpaid' && core.paidOf(s) === 0 ? '\u2013' : core.methodsOf(s).map((m) => T('m_' + m)).join(' + '))
    const statusChip = (s) => h('span', { class: 'chip ' + (s.status === 'notpaid' ? 'warn' : 'ok') }, s.status === 'notpaid' ? T('not_paid') : s.status === 'delivery' ? T('awaiting_delivery') : T('completed'))
    const paint = () => {
      const rows = ctx.sales().filter((s) => s.ago === 0).sort((a, b) => (a.time < b.time ? 1 : -1))
      const who = (s) => (s.cust ? ctx.customer(s.cust).name : T('walk_in'))
      const open = (s) => () => { ctx.S.receipt.id = s.receipt; ctx.go('receipts') }
      body.replaceChildren(h('p', { class: 'daterange' }, T('sales') + ' \u00B7 ' + T('today') + ' \u00B7 ' + rows.length),
        ctx.phone
          ? rowList(rows.map((s) => ({ data: { receipt: s.receipt }, own: s.own, name: s.receipt, amount: core.usd(s.total), sub: who(s), side: methodOf(s), note: s.time.slice(0, 5), tag: statusChip(s), act: 'open-' + s.receipt, run: open(s) })))
          : h('div', { class: 'rt-scroll' }, h('table', { class: 'rt rt-wide' },
            h('thead', null, h('tr', null, ['receipt', 'date', 'customer', 'payment', 'status', 'revenue'].map((k, i) => h('th', { scope: 'col', class: i === 5 ? 'end' : '' }, T('rpt_' + k))))),
            h('tbody', null, rows.map((s) => h('tr', { class: s.own ? 'own' : '', data: { receipt: s.receipt } },
              h('td', { class: 'mono' }, h('button', { type: 'button', class: 'linkbtn', data: { act: 'open-' + s.receipt }, on: { click: open(s) } }, s.receipt)), h('td', null, core.fmtDate(s.ymd) + ' ' + s.time.slice(0, 5)), h('td', null, who(s)), h('td', null, methodOf(s)), h('td', null, statusChip(s)), h('td', { class: 'end' }, core.usd(s.total))))))))
    }
    host.append(h('div', { class: 'sl' },
      ctx.phone ? null : topTabs(ctx, ['sales', 'returns', 'expenses', 'reports'], 'sales', { reports: 'reports' }),
      body))
    paint()
    return { refresh: paint }
  }

  screens.dashboard = dashboard
  screens.products = products
  screens.sales = sales
})(window)
