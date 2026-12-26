'use strict'

;(function (root) {
  const { h, ic, art, tick, topTabs, win, popover, popOptions, foldRow, rowList } = root.BOSUI
  const HINTS = { total_sales: 'rpt_hint_total_sales', revenue: 'rpt_hint_revenue', collected_total: 'rpt_hint_collected', carried: 'rpt_hint_revenue_carried', cogs: 'rpt_hint_cogs', deliv_in: 'rpt_hint_delivery_collected', deliv_out: 'rpt_hint_delivery_paid', gross: 'rpt_hint_gross_profit' }
  const core = root.BOSCore
  const screens = root.BOSScreens || (root.BOSScreens = {})

  const pager = (ctx, total) => {
    const box = h('input', { class: 'pg-box', type: 'text', inputmode: 'numeric', autocomplete: 'off', value: '1', 'aria-label': ctx.T('page'), data: { act: 'pg-box' }, on: { input: (e) => { e.target.value = e.target.value.replace(/\D/g, '').slice(0, 3) }, change: (e) => { e.target.value = '1' }, blur: (e) => { e.target.value = '1' } } })
    // Phone: the arrow alone, named.
    const btn = (key, act, kids) => h('button', { type: 'button', disabled: true, 'aria-label': ctx.phone ? ctx.T(key) : null, title: ctx.phone ? ctx.T(key) : null, data: { act } }, kids)
    return h('div', { class: 'pager pager-mid' },
      btn('back', 'pg-back', [ic('chevL'), ctx.phone ? null : ctx.T('back')]),
      h('span', { class: 'pg-range' }, '1-' + total + ' / ' + total), box, h('span', null, '/ 1'),
      btn('next', 'pg-next', [ctx.phone ? null : ctx.T('next'), ic('chevR')]))
  }

  const spanText = (ctx, from, to) => core.fmtDate(from) + (ctx.phone ? ' \u2192 ' : ' 00:00 \u2192 ') + core.fmtDate(to) + (ctx.phone ? '' : ' 23:59')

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

    const nums = { all: data.products.length, not: 0, wait: 0 }
    const tabRow = foldRow({ label: T('inventory'), more: T('more_actions'), onText: T('fold_on'), act: 'ctab', fill: phone, current: st.tab, onPick: (v) => { st.tab = v; ctx.changed() },
      items: [['all', 'all'], ['not', 'not_checked'], ['wait', 'approval_pending']].map(([key, k]) => ({ v: key, text: T(k), short: key === 'wait' ? T('approval_pending_short') : key === 'not' ? T('not_checked_short') : null, act: 'ctab-' + key, n: key === 'all' ? null : () => nums[key] })) })
    const tabs = ['all', 'not', 'wait'].map((key) => ({ key }))
    // Without this the bump plays again when a folded button returns to the row.
    tabs.forEach((t) => tabRow.button(t.key).addEventListener('animationend', (e) => e.currentTarget.classList.remove('bump')))
    const list = h('ul', { class: 'clist' })
    data.products.forEach((p) => { rowsEl[p.id] = makeRow(p); list.append(rowsEl[p.id].el) })
    const pageEnd = pager(ctx, data.products.length)
    pageEnd.classList.add('pager-end')
    const pageEndLi = h('li', { class: 'pager-li' }, pageEnd)
    list.append(pageEndLi)
    const empty = h('p', { class: 'empty', hidden: true }, T('nothing_waiting'))
    const search = h('input', { class: 'inp', type: 'search', placeholder: T('search'), 'aria-label': T('search'), value: st.q, data: { act: 'csearch' }, on: { input: (e) => { st.q = e.target.value; paint() } } })
    const openScan = () => {
      const body = h('div', { class: 'scan' },
        h('div', { class: 'scan-view', 'aria-hidden': 'true' }, ic('scan', 'big')),
        h('p', null, T('scan_sample')),
        h('div', { class: 'scan-list' }, data.products.map((p) => h('button', { type: 'button', class: 'btn-line', data: { act: 'cscan-' + p.id }, on: { click: () => { ctx.closeModal(); st.q = p.barcode; search.value = p.barcode; ctx.changed() } } }, h('span', { class: 'mono' }, p.barcode), ' ', p.name))))
      ctx.modal({ raw: win(ctx, T('scan_barcode'), body, null), label: T('scan_barcode'), cls: 'win-back', focus: null })
    }
    const filterBtn = h('button', { type: 'button', class: 'ibtn brown', data: { act: 'cfilter' } }, ic('filter'), h('span', { class: 'fbadge' }, '1'))
    // The badge and the name both say that a filter is on.
    const paintFilter = () => {
      const on = st.cat !== 'all'
      const name = T('filters') + (on ? ' (1)' : '')
      filterBtn.querySelector('.fbadge').hidden = !on
      filterBtn.setAttribute('aria-label', name)
      filterBtn.setAttribute('title', name)
    }
    paintFilter()
    const filterMenu = popover(filterBtn, (close, paintPop) => {
      const cats = data.products.map((p) => p.category).filter((c, i, a) => a.indexOf(c) === i)
      return [popOptions(T('category'), [{ v: 'all', label: T('all'), on: st.cat === 'all' }].concat(cats.map((c) => ({ v: c, label: c, on: st.cat === c }))), (v) => { st.cat = v; paintFilter(); ctx.changed(); paintPop() }, 'ccat')]
    }, 'right')
    const submit = h('button', { type: 'button', class: 'btn-send', data: { act: 'submit', hint: 'h_submit' }, on: { click: () => openReview() } }, ic('send'), ' ', T('submit'))
    const group = h('div', { class: 'cgroup' }, h('strong', null, T('c_group_never').toUpperCase()), ' ', h('span', { class: 'gn' }), h('span', { class: 'grow' }), ic('chevD'))
    group.setAttribute('role', 'button')
    group.setAttribute('tabindex', '0')
    group.dataset.act = 'cgroup'
    const toggleGroup = () => { st.collapsed = !st.collapsed; list.hidden = !!st.collapsed; group.setAttribute('aria-expanded', String(!st.collapsed)) }
    group.addEventListener('click', toggleGroup)
    group.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleGroup() } })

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

    const countTabs = () => {
      const t = topTabs(ctx, ['inventory', 'count_sessions', 'count_tasks'], st.view === 'sess' ? 'count_sessions' : 'inventory', { inventory: 'count', count_sessions: 'count' })
      const b = t.querySelectorAll('button')
      // A choice from "..." redraws the screen, which would leave focus on the page.
      const open = (view, key) => () => {
        if (st.view === view) return
        st.view = view
        Promise.resolve(ctx.go('count')).then(() => {
          const n = document.querySelector('[data-act="top-' + key + '"]') || document.querySelector('[data-act="top-more"]')
          if (n && document.activeElement === document.body) n.focus({ preventScroll: true })
        })
      }
      b[0].addEventListener('click', open('inv', 'inventory'))
      b[1].addEventListener('click', open('sess', 'count_sessions'))
      return t
    }
    // The redraw removes the control that was pressed, so focus goes to the way back, or to "..." on return.
    const toSessions = () => {
      st.view = st.view === 'sess' ? 'inv' : 'sess'
      Promise.resolve(ctx.go('count')).then(() => {
        const n = document.querySelector('[data-act="' + (st.view === 'sess' ? 'csessions' : 'ctool-more') + '"]')
        if (n && document.activeElement === document.body) n.focus({ preventScroll: true })
      })
    }
    // On the sessions view the button shares its line with the date box, so it is the way back in short form.
    const backName = T('back') + ': ' + T('t_count')
    const sessBack = () => h('button', { type: 'button', class: 'ibtn cs-back', 'aria-label': backName, title: backName, data: { act: 'csessions' }, on: { click: toSessions } }, ic('arrowL'), h('span', { class: 'back-word' }, T('t_count')))
    const colBoxes = () => [['barcode', 'barcode'], ['category', 'category'], ['price', 'price']].map(([k, label]) => h('label', { class: 'popm-item chk' }, h('input', { type: 'checkbox', checked: !!st.cols[k], data: { act: 'ccol-' + k }, on: { change: (e) => { st.cols[k] = e.target.checked; paint() } } }), ' ', T(label)))
    const colsMenu = phone ? null : popover(h('button', { type: 'button', class: 'ibtn flat', 'aria-label': T('cs_columns'), title: T('cs_columns'), data: { act: 'ccols' } }, ic('list')), () => [h('div', { class: 'popm-list' }, colBoxes())], 'right')
    const openCols = () => ctx.modal({ raw: win(ctx, T('cs_columns'), h('div', { class: 'popm-list cols-win' }, colBoxes()), null), label: T('cs_columns'), cls: 'win-back', focus: null })
    const issue = () => ctx.toast('msg_count_issue')
    const scanBtn = h('button', { type: 'button', class: 'ibtn', 'aria-label': T('scan'), title: T('scan'), data: { act: 'cscan' }, on: { click: openScan } }, ic('scan'))
    // Phone: the columns, the sessions and issuing a count task to staff share one "...".
    const tools = phone ? foldRow({ label: T('inventory'), more: T('more_actions'), onText: T('fold_on'), act: 'ctool', items: [], extras: [
      { text: T('cs_columns'), icon: 'list', act: 'ccols', run: openCols },
      { text: T('count_sessions'), icon: 'clip', act: 'csessions', run: toSessions },
      { text: T('cs_issue'), icon: 'cliplist', act: 'cissue', run: issue }] }) : null
    const header = phone ? null : h('div', { class: 'chead' }, h('span'), h('span', null, T('product')), h('span', null, T('c_before')), h('span', null, T('now')), h('span', null, T('counted')), h('span', null, T('count')), h('span', null, T('c_last')))
    const rootEl = h('div', { class: 'cnt-screen ' + (phone ? 'c-phone' : 'c-desk') },
      phone ? null : countTabs(),
      h('div', { class: 'ctabs' }, tabRow),
      h('div', { class: 'ctools' }, h('label', { class: 'inp-wrap' }, search), phone ? null : [scanBtn, filterMenu,
        h('span', { class: 'grow' }),
        h('button', { type: 'button', class: 'ibtn flat', 'aria-label': T('cs_issue'), title: T('cs_issue'), data: { act: 'cissue' }, on: { click: issue } }, ic('cliplist'))]),
      h('div', { class: 'ctools2' }, phone ? [scanBtn, filterMenu, tools] : colsMenu, h('span', { class: 'grow' }), submit),
      header, pager(ctx, data.products.length), group, list, empty)
    if (header && 'ResizeObserver' in window) {
      const gutter = () => { header.style.paddingInlineEnd = (12 + list.offsetWidth - list.clientWidth) + 'px' }
      if (root.__cntRO) root.__cntRO.disconnect()
      root.__cntRO = new ResizeObserver(gutter)
      root.__cntRO.observe(list)
      window.setTimeout(gutter, 0)
    }

    const paint = () => {
      list.hidden = !!st.collapsed
      group.setAttribute('aria-expanded', String(!st.collapsed))
      const q = st.q.trim().toLowerCase()
      nums.not = 0
      nums.wait = 0
      data.products.forEach((p) => { const s = statusOf(p.id); if (s === 'not') nums.not += 1; if (s === 'wait') nums.wait += 1 })
      tabRow.paint(st.tab)
      tabs.forEach((t) => {
        const b = tabRow.button(t.key)
        if (t._last != null && t._last !== nums[t.key]) { b.classList.remove('bump'); void b.offsetWidth; b.classList.add('bump') }
        t._last = nums[t.key]
      })
      let shown = 0
      data.products.forEach((p) => {
        const r = rowsEl[p.id]
        const s = statusOf(p.id)
        const show = (st.tab === 'all' || st.tab === s) && (st.cat === 'all' || p.category === st.cat) && (!q || p.name.toLowerCase().includes(q) || p.barcode.includes(q))
        r.el.hidden = !show
        const subT = r.el.querySelector('.sub-t')
        subT.textContent = [st.cols.barcode ? p.barcode : '', st.cols.category ? p.category : ''].filter(Boolean).join(' \u00B7 ')
        r.el.querySelector('.price').hidden = !st.cols.price
        r.el.querySelector('.sub-f').hidden = !(subT.textContent && st.cols.price)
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
    const sessionsRoot = () => {
      const total = data.products.length
      const sheetOf = (n, diffIdx) => data.products.slice(0, n).map((p, i) => ({ p, counted: ctx.stock(p.id) + (i === diffIdx ? 1 : 0), now: ctx.stock(p.id) }))
      const sessions = []
      const waitIds = Object.keys(st.waiting)
      if (waitIds.length) sessions.push({ id: 'you', open: false, approval: 'pending', ago: 0, time: '10:05', by: data.cashier, mine: true, sheet: waitIds.map((pid) => ({ p: data.products.find((x) => x.id === pid), counted: st.waiting[pid].counted, now: st.waiting[pid].now })), closed: '10:05' })
      sessions.push({ id: 'open', open: true, approval: null, ago: 1, time: '15:20', by: data.cashier, mine: true, sheet: sheetOf(4, -1) })
      sessions.push({ id: 'past', open: false, approval: 'approved', ago: 8, time: '16:40', by: T('cs_sample_staff'), mine: false, sheet: sheetOf(total, 2), closed: '17:15' })
      sessions.forEach((s) => { s.checked = s.sheet.length; s.differs = s.sheet.filter((r) => r.counted !== r.now).length; s.done = s.checked - s.differs })
      const shown = () => sessions.filter((s) => (st.sf === 'all' || (st.sf === 'open') === s.open) && (!st.sw || s.approval === 'pending') && (!st.sm || s.mine))
      const dayOf = (s) => core.fmtDate(core.addDays(ctx.today, -s.ago)) + ' ' + s.time
      const listEl = h('ul', { class: 'cs-list', 'aria-label': T('count_sessions') })
      const filterRow = foldRow({ label: T('status'), more: T('more_actions'), onText: T('fold_on'), act: 'cs', fill: phone, current: st.sf, onPick: (v) => { st.sf = v; paintSess() },
        items: [['all', 'all'], ['open', 'shift_status_open'], ['closed', 'shift_status_closed']].map(([v, k]) => ({ v, text: T(k), act: 'cs-f-' + v })).concat(
          { v: 'wait', text: T('approval_pending'), short: T('approval_pending_short'), act: 'cs-wait', on: () => st.sw, run: () => { st.sw = !st.sw; paintSess() } },
          { v: 'mine', text: T('cs_mine'), act: 'cs-mine', on: () => st.sm, run: () => { st.sm = !st.sm; paintSess() } }) })
      const openSheet = (s) => {
        const body = h('div', { class: 'pw' }, h('p', { class: 'daterange' }, dayOf(s) + ' \u00B7 @' + s.by),
          h('table', { class: 'rt rt-wide' }, h('thead', null, h('tr', null, [['product', 0], ['c_before', 1], ['counted', 1]].map(([k, e]) => h('th', { scope: 'col', class: e ? 'end' : '' }, T(k))))),
            h('tbody', null, s.sheet.map((r) => h('tr', { data: { pid: r.p.id } }, h('td', null, r.p.name), h('td', { class: 'end' }, String(r.now)), h('td', { class: 'end' }, h('b', { class: r.counted !== r.now ? 'neg' : '' }, String(r.counted))))))))
        ctx.modal({ raw: win(ctx, T('count_sessions') + ' \u00B7 ' + dayOf(s), body, null), label: T('count_sessions'), cls: 'win-back', focus: null })
      }
      const paintSess = () => {
        filterRow.paint(st.sf)
        const rows = shown()
        listEl.replaceChildren(...(rows.length ? rows.map((s) => h('li', { data: { session: s.id } }, h('button', { type: 'button', class: 'cs-row', data: { act: 'cs-open-' + s.id }, on: { click: () => openSheet(s) } },
          h('span', { class: 'st-pill ' + (s.open ? 'ok' : 'warn') }, T(s.open ? 'shift_status_open' : 'shift_status_closed')),
          s.approval ? h('span', { class: 'st-pill ' + (s.approval === 'pending' ? 'warn' : 'ok') }, T(s.approval === 'pending' ? 'approval_pending' : 'cs_approved')) : null,
          h('strong', null, dayOf(s)), h('span', null, T('shop')), h('span', { class: 'cs-by' }, '@' + s.by),
          h('span', { class: 'cs-n' }, s.checked + ' / ' + total), h('span', { class: 'cs-done' }, T('cs_done') + ' ' + s.done), h('span', { class: 'cs-diff' }, T('cs_differs') + ' ' + s.differs),
          s.closed ? h('small', null, T('shift_status_closed') + ' ' + core.fmtDate(core.addDays(ctx.today, -s.ago)) + ' ' + s.closed) : null))) : [h('p', { class: 'empty' }, T('no_match'))]))
      }
      paintSess()
      return h('div', { class: 'cnt-screen ' + (phone ? 'c-phone' : 'c-desk') },
        phone ? null : countTabs(),
        h('div', { class: 'ctools2' }, phone ? sessBack() : null, h('p', { class: 'daterange' }, spanText(ctx, core.addDays(ctx.today, -29), ctx.today))),
        h('div', { class: 'cs-fold' }, filterRow), listEl)
    }
    host.append(st.view === 'sess' ? sessionsRoot() : rootEl)
    if (st.view !== 'sess') paint()
    return { refresh: st.view === 'sess' ? () => {} : paint }
  }

  const rangeKeys = [['alltime', 'all_time', 'range-alltime', true], ['today', 'today', 'range-today', true], ['yesterday', 'yesterday', 'range-yesterday', true], ['week', 'last_7_days', 'range-week', true], ['month30', 'last_30_days', 'range-month30', true], ['thisweek', 'this_week', 'range-thisweek', true], ['month', 'this_month', 'range-month', true], ['thisyear', 'this_year', 'range-thisyear', true], ['lastmonth', 'last_month', 'range-lastmonth', true]]

  const reports = (ctx, host) => {
    const { S, T, data } = ctx
    const st = S.reports
    const phone = ctx.phone
    const shown = S.shown
    const costs = costsOf(data)
    if (!st.fm) { st.fm = 'all'; st.fs = 'all' }
    const rep = () => core.report(ctx.sales().filter((s) => (st.fm === 'all' || core.methodsOf(s).indexOf(st.fm) !== -1) && (st.fs === 'all' || s.status === st.fs)), st.applied || st.range, ctx.today, costs)
    const openSale = (receipt) => { S.receipt.id = receipt; ctx.go('receipts') }

    const rangeText = h('p', { class: 'daterange' })
    const rangeRow = foldRow({ label: T('range'), more: T('more_actions'), onText: T('fold_on'), act: 'range', fill: phone, current: st.range, onPick: (v) => { st.range = v; ctx.changed() },
      items: rangeKeys.map(([key, label, act]) => ({ v: key, text: T(label), short: key === 'week' ? T('last_7_days_short') : key === 'month30' ? T('last_30_days_short') : null, act, hint: key === 'alltime' ? 'h_range' : null })) })
    if (!st.applied) st.applied = st.range
    let paidMethods = 0
    const views = [{ v: 'overview', text: T('rpt_overview'), short: T('rpt_overview_short') },
      { v: 'receipts', text: T('rpt_sales_list'), short: T('t_receipts') },
      { v: 'methods', text: T('rpt_payments'), short: T('rpt_payments_short'), n: () => paidMethods },
      { v: 'reason', text: T('by_reason'), short: T('by_reason_short') },
      { v: 'expenses', text: T('expenses') + ' ' + T('by_type').toLowerCase(), short: T('expenses') }]
    const viewRow = foldRow({ label: T('reports'), more: T('more_actions'), onText: T('fold_on'), act: 'view', fill: phone, current: st.view, onPick: (v) => { st.view = v; ctx.changed() },
      items: views.map((x) => Object.assign({ act: 'view-' + x.v }, x)) })
    const title = h('h4', { class: 'vtitle' })
    const filterBtn = h('button', { type: 'button', class: 'ibtn', 'aria-label': T('filters'), title: T('filters'), data: { act: 'rfilter' } }, ic('filter'))
    const filterMenu = popover(filterBtn, (close, paintPop) => [
      popOptions(T('rpt_payment'), [{ v: 'all', label: T('all'), on: st.fm === 'all' }].concat(core.METHODS.map((m) => ({ v: m, label: T('m_' + m), on: st.fm === m }))), (v) => { st.fm = v; ctx.changed(); paintPop() }, 'rfm'),
      popOptions(T('rpt_status'), [['all', 'all'], ['completed', 'completed'], ['delivery', 'awaiting_delivery'], ['notpaid', 'not_paid']].map(([v, k]) => ({ v, label: T(k), on: st.fs === v })), (v) => { st.fs = v; ctx.changed(); paintPop() }, 'rfs')], 'right')
    const moreMenu = popover(h('button', { type: 'button', class: 'ibtn flat', 'aria-label': T('more_actions'), title: T('more_actions'), data: { act: 'rmore' } }, ic('dots')), (close) => [
      h('div', { class: 'popm-list' },
        [['rx-csv', 'download', 'export_csv', 'msg_export_csv'], ['rx-print', 'print', 'print', 'msg_print_report'], ['rx-xlsx', null, 'rpt_export_excel', 'msg_export_xlsx']].map(([act, icon, label, msg]) => h('button', { type: 'button', class: 'popm-item', data: { act }, on: { click: () => { close(); ctx.toast(msg) } } }, icon ? ic(icon) : null, ' ', T(label))))], 'right')
    const showBtn = h('button', { type: 'button', class: 'btn-blue', data: { act: 'show', hint: 'h_show' }, on: { click: () => { st.applied = st.range; paint(); body.classList.remove('flash'); void body.offsetWidth; body.classList.add('flash') } } }, ic('eye'), ' ', T('show'))
    const body = h('div', { class: 'rbody' })

    const info = (key) => (HINTS[key] ? popover(h('button', { type: 'button', class: 'rinfo', 'aria-label': T(HINTS[key]), title: T(HINTS[key]), data: { act: 'info-' + key } }, ic('info')), () => [h('p', { class: 'popm-p' }, T(HINTS[key]))], 'right') : null)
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
      return h('tr', { class: o.strong ? 'strong' : '', data: { row: key } }, h('th', { scope: 'row', tabindex: o.hint ? '0' : null, data: { hint: o.hint } }, h('i', null, o.sign || ''), label, o.info ? info(key) : null), detail, amount)
    }

    const overview = (r) => {
      const t = h('table', { class: 'rt ovt' },
        h('thead', null, h('tr', null, h('th', { scope: 'col' }, T('rpt_line')), h('th', { scope: 'col', class: 'dtl' }, T('rpt_detail')), h('th', { scope: 'col' }, T('rpt_amount')))),
        h('tbody', null,
          line('total_sales', r.totalSales, { sign: '+', detail: true, info: true }),
          line('item_discounts', r.itemDisc, { sign: '\u2212', detail: true }),
          line('store_discounts', r.storeDisc, { sign: '\u2212', detail: true }),
          line('membership_discounts', r.memberDisc, { sign: '\u2212', detail: true }),
          r.floor ? line('net_sales_floor', r.floor, { sign: '+', detail: true, label: 'rpt_net_sales_floor' }) : null,
          line('net_sales', r.net, { strong: true }),
          line('refunds', r.refunds, { sign: '\u2212', detail: true }),
          line('revenue', r.revenue, { strong: true, hint: 'h_revenue', info: true }),
          line('collected_total', r.collected, { strong: true, hint: 'h_collected', label: 'collected_total', info: true }),
          line('carried', r.revenue, { strong: true, label: 'rpt_carried', info: true }),
          line('cogs', r.cogs, { sign: '\u2212', detail: true, label: 'rpt_cogs', info: true }),
          line('deliv_in', r.deliv, { sign: '+', detail: true, label: 'rpt_deliv_in', info: true }),
          line('deliv_out', 0, { sign: '\u2212', detail: true, label: 'rpt_deliv_out', info: true }),
          line('gross', r.profit, { strong: true, pill: true, label: 'rpt_gross', info: true }),
          line('opex', 0, { sign: '\u2212', detail: true, label: 'rpt_opex', info: true }),
          line('final', r.profit, { strong: true, label: 'rpt_final' })))
      if (phone) {
        const pl = (sign, label, cents, strong, inf) => h('div', { class: 'pl' + (strong ? ' strong' : '') }, h('span', null, sign ? sign + ' ' : '', T(label), inf ? info(label === 'rpt_total_sales' ? 'total_sales' : label === 'rpt_carried' ? 'carried' : label === 'rpt_cogs' ? 'cogs' : label === 'rpt_deliv_in' ? 'deliv_in' : label === 'rpt_deliv_out' ? 'deliv_out' : label === 'rpt_gross' ? 'gross' : label === 'rpt_revenue' ? 'revenue' : 'collected_total') : null), h('span', { class: 'mono' }, core.usd(cents)))
        const gl = () => h('hr', { class: 'pl-rule' })
        const grp = (title, ...kids) => h('section', { class: 'pgroup' }, h('strong', { class: 'pg-t' }, T(title)), kids)
        return h('div', { class: 'ov' },
          grp('revenue', pl('+', 'rpt_total_sales', r.totalSales), pl('\u2212', 'rpt_item_discounts', r.itemDisc), pl('\u2212', 'rpt_store_discounts', r.storeDisc), pl('\u2212', 'rpt_membership_discounts', r.memberDisc), r.floor ? pl('+', 'rpt_net_sales_floor', r.floor) : null, gl(), pl('', 'rpt_net_sales', r.net, true), pl('\u2212', 'rpt_refunds', r.refunds), gl(), pl('', 'rpt_revenue', r.revenue, true, true)),
          grp('rpt_group_collected', gl(), pl('', 'collected_total', r.collected, true, true)),
          grp('est_profit', gl(), pl('', 'rpt_carried', r.revenue, true, true), pl('\u2212', 'rpt_cogs', r.cogs, false, true), pl('+', 'rpt_deliv_in', r.deliv, false, true), pl('\u2212', 'rpt_deliv_out', 0, false, true), gl(), pl('', 'rpt_gross', r.profit, true, true), pl('\u2212', 'rpt_opex', 0, false, false), gl(), pl('', 'rpt_final', r.profit, true)))
      }
      return h('div', { class: 'ov' }, t)
    }

    const statusText = (s) => (s.status === 'notpaid' ? T('not_paid') : s.status === 'delivery' ? T('awaiting_delivery') : T('completed'))
    const who = (s) => (s.cust ? ctx.customer(s.cust).name : T('walk_in'))
    const methodOf = (s) => (s.status === 'notpaid' && core.paidOf(s) === 0 ? '\u2013' : core.methodsOf(s).map((m) => T('m_' + m)).join(' + '))
    const receiptsView = (r) => {
      if (!r.rows.length) return h('p', { class: 'empty' }, T('no_sales'))
      const unpaid = r.unpaid
      const parts = [[null, String(r.count) + ' ' + (r.count === 1 ? T('rpt_sale_one') : T('sales')).toLowerCase()], [T('revenue'), core.usd(r.revenue)]]
      if (unpaid) parts.push([T('rpt_pending'), core.usd(unpaid)], [T('rpt_rev_paid'), core.usd(r.revenue - unpaid)])
      if (r.owed) parts.push([T('not_paid_owed'), core.usd(r.owed)])
      parts.push([T('rpt_gross'), core.usd(r.profit) + (r.revenue ? ' (' + (r.profit / r.revenue * 100).toFixed(1) + '%)' : '')])
      const summary = h('p', { class: 'rsum' }, parts.map(([k, v], i) => h('span', null, i ? ' | ' : '', k ? k + ' ' : '', k ? h('b', null, v) : v)))
      if (phone) return h('div', null, summary, rowList(r.rows.map((s) => ({ data: { receipt: s.receipt }, own: s.own, name: s.receipt, amount: core.usd(core.saleMoney(s).net), sub: who(s), side: methodOf(s), note: core.fmtDate(s.ymd) + ' ' + s.time.slice(0, 5), tag: h('span', null, statusText(s)), act: 'open-' + s.receipt, run: () => openSale(s.receipt) }))))
      return h('div', null, summary, h('table', { class: 'rt rt-wide rt-each' },
        h('thead', null, h('tr', null, ['rpt_receipt', 'rpt_date', 'rpt_customer', 'cashier', 'rpt_payment', 'rpt_status', 'rpt_refunds', 'rpt_revenue'].map((k, i) => h('th', { scope: 'col', class: i > 5 ? 'end' : '' }, T(k))))),
        h('tbody', null, r.rows.map((s) => h('tr', { data: { receipt: s.receipt }, class: (s.own ? 'own ' : '') + 'rowlink' }, h('td', { class: 'mono' }, h('button', { type: 'button', class: 'linkbtn', data: { act: 'open-' + s.receipt }, on: { click: () => openSale(s.receipt) } }, s.receipt)), h('td', null, core.fmtDate(s.ymd) + ' ' + s.time.slice(0, 5)), h('td', null, who(s)), h('td', null, data.cashier), h('td', null, methodOf(s)), h('td', null, statusText(s)), h('td', { class: 'end' }, core.usd(0)), h('td', { class: 'end' }, core.usd(core.saleMoney(s).net)))),
          h('tr', { class: 'strong' }, h('td', null, T('c_total')), ['', '', '', '', ''].map(() => h('td', null)), h('td', { class: 'end' }, core.usd(0)), h('td', { class: 'end' }, core.usd(r.revenue))))))
    }
    const methodName = (m) => (m.key === 'notpaid' ? T('not_paid') : m.parts.map((x) => T('m_' + x)).join(' + '))
    const methodCard = (row, name, count, cents, collected, strong) => ({ data: { row }, strong, name, amount: core.usd(cents), sub: count + ' ' + T('sales'), note: T('collected_total') + ' ' + core.usd(collected) })
    const methodsView = (r) => (phone
      ? rowList(r.methods.filter((m) => m.count).map((m) => methodCard(m.key, methodName(m), m.count, m.cents, m.collected)).concat(methodCard('total', T('c_total'), r.count, r.revenue, r.collected, true)))
      : h('table', { class: 'rt rt-wide' },
        h('thead', null, h('tr', null, [['rpt_payment', false], ['sales', true], ['rpt_revenue', true], ['collected_total', true]].map(([k, e]) => h('th', { scope: 'col', class: e ? 'end' : '' }, T(k))))),
        h('tbody', null,
          r.methods.map((m) => h('tr', { data: { row: m.key } }, h('th', { scope: 'row' }, methodName(m)), h('td', { class: 'end' }, String(m.count)), h('td', { class: 'end' }, core.usd(m.cents)), h('td', { class: 'end' }, core.usd(m.collected)))),
          h('tr', { class: 'strong', data: { row: 'total' } }, h('th', { scope: 'row' }, T('c_total')), h('td', { class: 'end' }, String(r.count)), h('td', { class: 'end' }, core.usd(r.revenue)), h('td', { class: 'end' }, core.usd(r.collected))))))

    const paint = () => {
      const r = rep()
      rangeText.textContent = spanText(ctx, r.fromDate, r.toDate)
      rangeRow.paint(st.range)
      title.textContent = (views.find((x) => x.v === st.view) || views[0]).text
      paidMethods = r.methods.filter((m) => m.count).length
      body.classList.toggle('stale', (st.applied || st.range) !== st.range)
      viewRow.paint(st.view)
      filterBtn.classList.toggle('on', st.fm !== 'all' || st.fs !== 'all')
      body.replaceChildren(st.view === 'overview' ? overview(r) : st.view === 'receipts' ? receiptsView(r) : st.view === 'methods' ? methodsView(r) : h('p', { class: 'empty' }, T('rpt_empty_hint')))
    }

    const card = h('div', { class: 'rcard' },
      h('div', { class: 'rhead' }, title, phone ? null : filterMenu, showBtn, moreMenu),
      body)
    const rootEl = h('div', { class: 'rp ' + (phone ? 'r-phone' : 'r-desk') },
      phone ? null : topTabs(ctx, ['sales', 'returns', 'expenses', 'reports'], 'reports', { sales: 'sales' }),
      h('div', { class: 'rrange' }, h('div', { class: 'r-line' }, rangeText, phone ? filterMenu : null), h('div', { class: 'r-line' }, rangeRow)),
      h('div', { class: 'vchips' }, viewRow),
      card)
    host.append(rootEl)
    paint()
    return { refresh: paint }
  }

  const customers = (ctx, host) => {
    const { S, T, data } = ctx
    const st = S.customers
    const phone = ctx.phone
    const norm = (s) => String(s).toLowerCase().replace(/[\s-]/g, '')
    const list = h('div', { class: 'cu-list' })
    const search = h('input', { class: 'inp', type: 'search', placeholder: T('cu_search'), 'aria-label': T('h_csearch'), value: st.q, data: { act: 'cu-search', hint: 'h_csearch' }, on: { input: (e) => { st.q = e.target.value; paintList() } } })
    const added = (c) => core.fmtDate(c.fresh ? ctx.today : core.addDays(ctx.today, -2)) + ' 13:45'
    const addedYmd = (c) => (c.fresh ? ctx.today : core.addDays(ctx.today, -2))
    const GENDERS = [['all', 'all'], ['m', 'g_male'], ['f', 'g_female'], ['o', 'cu_other'], ['', 'unspecified']]
    const genderLabel = (g) => T(g === 'm' ? 'g_male' : g === 'f' ? 'g_female' : g === 'o' ? 'cu_other' : 'unspecified')
    const snap = ctx.snap
    const FIELDS = [['name', 'name'], ['phone', 'phone'], ['email', 'email'], ['gender', 'gender']]
    const stamp = ctx.stamp
    const setFields = (c, to) => {
      FIELDS.forEach(([f]) => { if ((c[f] || '') !== (to[f] || '')) { st.recs.push({ cid: c.id, field: f, from: c[f] || '', to: to[f] || '', when: stamp() }); c[f] = to[f] } })
    }
    const arrange = (rows) => {
      let out = rows.filter((c) => (st.gender === 'all' || (c.gender || '') === st.gender) && (st.year === 'all' || addedYmd(c).y === st.year) && (st.month === 'all' || addedYmd(c).m === st.month))
      if (st.group === 'name') out = out.slice().sort((a, b) => String(a.name).localeCompare(String(b.name)))
      else if (st.sort === 'asc') out = out.slice().reverse()
      return out
    }
    const logAct = (e) => core.histPush(st.hist, e)
    const logLabel = (e) => T(e.kind === 'add' ? 'add_customer' : e.kind === 'edit' ? 'edit' : 'delete') + ' \u00B7 ' + e.name
    const applyEntry = (e, undo) => {
      const c = ctx.customer(e.cid)
      if (e.kind === 'add') { if (undo) ctx.forget(e.cid); else ctx.unforget(e.cid) }
      else if (e.kind === 'delete') { if (undo) ctx.unforget(e.cid); else ctx.forget(e.cid) }
      else if (c) setFields(c, undo ? e.before : e.after)
      paintList()
    }

    const win = (title, body, foot, label) => h('div', { class: 'winbox' },
      h('div', { class: 'win-head' }, h('strong', null, title), h('button', { type: 'button', class: 'sh-x', 'aria-label': T('close'), data: { act: 'win-x' }, on: { click: () => ctx.closeModal() } }, ic('x'))),
      h('div', { class: 'win-body' }, body), foot ? h('div', { class: 'win-foot' }, foot) : null, label ? null : null)

    const purchases = (c) => {
      const sales = ctx.sales().filter((s) => s.cust === c.id).sort((a, b) => (a.ago - b.ago) || (a.time < b.time ? 1 : -1))
      const collected = sales.reduce((t, s) => t + core.saleMoney(s).collected, 0)
      const off = sales.reduce((t, s) => t + core.saleMoney(s).store, 0)
      const memOff = sales.reduce((t, s) => t + core.saleMoney(s).mem, 0)
      const tile = (k, v) => h('div', { class: 'ptile' }, h('small', null, k), h('strong', { class: 'mono' }, v))
      const when = (s) => core.fmtDate(s.ymd) + ' ' + s.time.slice(0, 5)
      const state = (s) => h('span', { class: s.status === 'notpaid' ? 'st-pill warn' : 'st-pill ok' }, s.status === 'notpaid' ? T('not_paid') : s.status === 'delivery' ? T('awaiting_delivery') : T('completed'))
      const open = (s) => () => { ctx.S.receipt.id = s.receipt; ctx.go('receipts') }
      const list = () => (phone
        ? rowList(sales.map((s) => ({ data: { receipt: s.receipt }, own: s.own, name: s.receipt, amount: core.usd(s.total), note: when(s), tag: state(s), act: 'open-' + s.receipt, run: open(s) })))
        : h('div', { class: 'rt-scroll' }, h('table', { class: 'rt rt-wide cd-sales' },
          h('thead', null, h('tr', null, [['rpt_receipt', 0], ['rpt_date', 0], ['branch', 0], ['rpt_status', 0], ['c_total', 1]].map(([k, e]) => h('th', { scope: 'col', class: e ? 'end' : '' }, T(k))))),
          h('tbody', null, sales.map((s) => h('tr', { data: { receipt: s.receipt }, class: s.own ? 'own' : '' }, h('td', { class: 'mono' }, h('button', { type: 'button', class: 'linkbtn', data: { act: 'open-' + s.receipt }, on: { click: open(s) } }, s.receipt)), h('td', null, when(s)), h('td', null, T('shop')), h('td', null, state(s)), h('td', { class: 'end' }, core.usd(s.total))))))))
      const body = h('div', { class: 'pw' },
        h('p', { class: 'daterange' }, spanText(ctx, core.addDays(ctx.today, -29), ctx.today)),
        h('div', { class: 'ptiles' }, tile(T('purchases'), String(sales.length)), tile(T('collected_total'), core.usd(collected)), tile(T('store_discount'), core.usd(off)), tile(T('membership_discount'), core.usd(memOff))),
        sales.length ? list() : h('p', { class: 'empty' }, T('no_purchases')))
      ctx.modal({ raw: win(T('purchases') + ' -- ' + c.name, body, null), label: T('purchases'), cls: 'win-back', focus: null })
    }

    const records = (c) => {
      const mine = st.recs.filter((r) => r.cid === c.id).slice().reverse()
      const val = (f, v) => (f === 'gender' ? genderLabel(v) : v || '\u2013')
      const body = h('div', { class: 'pw' }, mine.length ? h('ul', { class: 'rec-list' }, mine.map((r) => h('li', { data: { rec: r.field } }, h('strong', null, T(r.field)), h('small', null, ' ' + data.cashier + ' \u00B7 ' + r.when), h('div', { class: 'rec-chg' }, val(r.field, r.from), ' \u2192 ', h('b', null, val(r.field, r.to)))))) : h('p', { class: 'empty' }, T('cu_no_data')))
      ctx.modal({ raw: win(T('records') + ' \u00B7 ' + c.name, body, null), label: T('records'), cls: 'win-back', focus: null })
    }
    const focusRow = (id) => window.setTimeout(() => {
      if (document.querySelector('.screen .modal-back')) return
      const n = document.querySelector('.screen ' + (id ? '[data-act="cu-' + id + '"]' : '.cu-table .rowbtn, .screen .cu-cards button')) || document.querySelector('.screen [data-act="cu-filter"]')
      if (n) n.focus({ preventScroll: true })
    }, 80)
    const editCust = (c) => {
      window.BOSUI.customerDialog(ctx, c, () => { ctx.changed(); focusRow(c.id) })
    }
    const delCust = (c) => ctx.modal({
      title: T('delete_customer'), body: h('p', { class: 'modal-p' }, T('confirm_delete')),
      actions: [{ label: T('cancel'), act: 'del-cancel' }, { label: T('delete'), act: 'del-confirm', primary: true, run: () => { logAct({ kind: 'delete', cid: c.id, name: c.name }); ctx.forget(c.id); ctx.changed(); ctx.toast('customer_deleted'); focusRow(null) } }]
    })

    const open = (id) => {
      const c = ctx.customer(id)
      const pb = core.pointsBreakdown(c.points)
      const field = (k, v, cls) => h('div', { class: 'sd-row' }, h('span', { class: 'sd-l' }, T(k)), h('span', { class: 'sd-v ' + (cls || '') }, v))
      const body = h('div', { class: 'cdet' }, field('name', c.name), field('membership', c.member), field('loyalty', core.pts(core.pointsBalance(pb))), ...[['pts_earned', 'earned'], ['pts_redeemed', 'redeemed'], ['pts_reward', 'rewarded'], ['pts_deducted', 'deducted']].map(([k, f]) => field(k, core.pts(pb[f]))), field('phone', c.phone), field('email', c.email || '-'), field('gender', genderLabel(c.gender || '')), field('contact_options', '-'), field('notes', '-'), field('added', added(c)))
      const foot = [
        h('button', { type: 'button', class: 'btn-line', data: { act: 'cd-purchases' }, on: { click: () => purchases(c) } }, T('purchases')),
        h('button', { type: 'button', class: 'btn-line', data: { act: 'cd-records' }, on: { click: () => records(c) } }, T('records')),
        h('button', { type: 'button', class: 'btn-line', data: { act: 'cd-edit' }, on: { click: () => editCust(c) } }, T('edit')),
        h('button', { type: 'button', class: 'btn-line danger', data: { act: 'cd-delete' }, on: { click: () => delCust(c) } }, T('delete')),
        h('button', { type: 'button', class: 'btn-blue', data: { act: 'cd-close' }, on: { click: () => ctx.closeModal() } }, T('close'))]
      const detBox = win(c.name, body, foot)
      detBox.querySelector('.win-foot').classList.add('foot-row')
      ctx.modal({ raw: detBox, label: c.name, cls: 'win-back', focus: null })
    }

    const addDialog = () => window.BOSUI.customerDialog(ctx, null, (c) => { c.fresh = true; st.q = ''; ctx.changed() })

    const paintList = () => {
      const q = norm(st.q)
      const all = ctx.customers()
      const rows = arrange(all.filter((c) => !q || norm(c.name).includes(q) || norm(c.phone).includes(q) || norm(c.member).includes(q)))
      list.replaceChildren()
      if (!rows.length) { list.append(h('p', { class: 'empty' }, T('no_match'))); return }
      if (phone) {
        list.append(h('ul', { class: 'cu-cards' }, rows.map((c) => h('li', null, h('button', { type: 'button', data: { act: 'cu-' + c.id }, on: { click: () => open(c.id) } }, h('span', { class: 'av' }, c.name.charAt(0).toUpperCase()), h('span', { class: 'cu-main' }, h('strong', null, c.name), h('small', { class: 'blue mono' }, c.member + ' \u00B7 ' + core.pts(c.points) + ' pts'), h('small', null, c.phone)))))))
        return
      }
      const year = core.ymdOf(new Date(Date.UTC(ctx.today.y, ctx.today.m - 1, ctx.today.d))).y
      list.append(h('table', { class: 'rt cu-table' },
        h('thead', null, h('tr', null, ['name', 'membership', 'loyalty', 'phone', 'email', 'gender', 'added', 'options'].map((k) => h('th', { scope: 'col', class: k === 'loyalty' ? 'cu-points' : null }, T(k))))),
        h('tbody', null,
          h('tr', { class: 'cu-year' }, h('td', { colspan: '8' }, h('strong', null, st.group === 'name' ? 'A-Z' : String(year)), ' ', h('span', { class: 'gn' }, String(rows.length)), h('button', { type: 'button', class: 'link-grey yfold', 'aria-expanded': String(!st.fold), data: { act: 'cu-fold' }, on: { click: () => { st.fold = !st.fold; paintList() } } }, ic(st.fold ? 'chevR' : 'chevD'), ' ', T('collapse')))),
          st.fold ? null : rows.map((c, i) => h('tr', { data: { cust: c.id } },
            h('td', null, h('button', { type: 'button', class: 'rowbtn', data: { act: 'cu-' + c.id, hint: i === 0 ? 'h_crow' : null }, on: { click: () => open(c.id) } }, h('span', { class: 'cu-short', title: c.name }, c.name))),
            h('td', { class: 'mono blue' }, c.member), h('td', { class: 'blue' }, core.pts(c.points)), h('td', null, c.phone), h('td', null, h('span', { class: 'cu-short', title: c.email || '-' }, c.email || '-')), h('td', null, genderLabel(c.gender || '')), h('td', null, added(c)),
            h('td', null, popover(h('button', { type: 'button', class: 'ibtn dots', 'aria-label': T('options') + ': ' + c.name, data: { act: 'cu-opt-' + c.id } }, ic('dots')), (close) => [h('div', { class: 'popm-list' }, h('button', { type: 'button', class: 'popm-item', data: { act: 'cu-edit-' + c.id }, on: { click: () => { close(); editCust(c) } } }, ic('pencil'), ' ', T('edit')), h('button', { type: 'button', class: 'popm-item', data: { act: 'cu-del-' + c.id }, on: { click: () => { close(); delCust(c) } } }, T('delete')))], 'right')))))))
    }

    const histRow = (e, kind) => h('button', { type: 'button', class: 'popm-item hist', data: { act: 'hist-' + kind + '-' + e.id }, on: { click: () => { if (kind === 'undo') core.histUndo(st.hist, e.id); else core.histRedo(st.hist, e.id); applyEntry(e, kind === 'undo'); histMenu.paint() } } }, h('span', { class: 'grow' }, logLabel(e)), h('span', { class: 'hist-tag ' + kind }, T(kind === 'undo' ? 'cu_undo' : 'cu_redo')))
    const histMenu = popover(h('button', { type: 'button', class: phone ? 'ibtn' : 'btn-line', 'aria-label': phone ? T('history') : null, title: phone ? T('history') : null, data: { act: 'cu-history' } }, ic('rotate'), phone ? null : [' ', T('history')]), () => {
      const undoable = st.hist.undo
      const redoable = st.hist.redo
      return [
        h('div', { class: 'hist-head' }, h('strong', null, T('history')),
          h('button', { type: 'button', class: 'btn-line sm', disabled: undoable.length ? null : true, data: { act: 'hist-undo' }, on: { click: () => { const e = core.histUndo(st.hist); if (e) { applyEntry(e, true); histMenu.paint() } } } }, T('cu_undo')),
          h('button', { type: 'button', class: 'btn-line sm', disabled: redoable.length ? null : true, data: { act: 'hist-redo' }, on: { click: () => { const e = core.histRedo(st.hist); if (e) { applyEntry(e, false); histMenu.paint() } } } }, T('cu_redo'))),
        undoable.length || redoable.length ? null : h('p', { class: 'popm-p' }, T('cu_none_recent')),
        ...undoable.slice(-10).reverse().map((e) => histRow(e, 'undo')),
        ...redoable.slice(-10).reverse().map((e) => histRow(e, 'redo'))].filter(Boolean)
    }, 'hist')
    const historyMenu = histMenu
    const exportDialog = () => {
      const cols = [['name', 'name'], ['membership', 'membership'], ['phone', 'phone'], ['email', 'email'], ['gender', 'gender'], ['added', 'added']]
      const on = {}
      cols.forEach(([k]) => { on[k] = true })
      const n = arrange(ctx.customers()).length
      const boxes = cols.map(([k, label]) => h('label', { class: 'chk' }, h('input', { type: 'checkbox', checked: true, data: { act: 'ex-col-' + k }, on: { change: (e) => { on[k] = e.target.checked } } }), ' ', T(label)))
      const fmt = (f) => h('button', { type: 'button', class: 'btn-line', data: { act: 'ex-' + f.toLowerCase() }, on: { click: () => { ctx.closeModal(); ctx.toast('msg_cust_export', f) } } }, f)
      ctx.modal({ raw: win(T('cu_export'), h('div', { class: 'pw' }, h('div', { class: 'ex-cols' }, boxes)), [fmt('CSV'), fmt('Excel'), fmt('PDF')]), label: T('cu_export'), cls: 'win-back', focus: null })
    }
    const manageMenu = popover(h('button', { type: 'button', class: 'btn-line grow', data: { act: 'cu-manage' } }, ic('sliders'), ' ', T('manage')), (close) => [h('div', { class: 'popm-list' },
      h('button', { type: 'button', class: 'popm-item', data: { act: 'mg-import' }, on: { click: () => { close(); ctx.toast('msg_cust_import') } } }, ic('download'), ' ', T('cu_import')),
      h('button', { type: 'button', class: 'popm-item', data: { act: 'mg-gender' }, on: { click: () => { close(); ctx.toast('msg_cust_gender') } } }, ic('users'), ' ', T('cu_gender_restore')),
      h('button', { type: 'button', class: 'popm-item', data: { act: 'mg-export' }, on: { click: () => { close(); exportDialog() } } }, ic('send'), ' ', T('cu_export')))], 'hist')
    const activeFilters = () => (st.sort !== 'desc' ? 1 : 0) + (st.group !== 'date' ? 1 : 0) + (st.year !== 'all' || st.month !== 'all' ? 1 : 0) + (st.gender !== 'all' ? 1 : 0)
    const filterBtn = h('button', { type: 'button', class: phone ? 'ibtn' : 'btn-line', data: { act: 'cu-filter' } }, ic('filter'), phone ? null : [' ', T('filters')], h('span', { class: 'fbadge', hidden: true }, '0'))
    const paintBadge = () => {
      const n = activeFilters()
      const b = filterBtn.querySelector('.fbadge')
      b.hidden = !n
      b.textContent = String(n)
      if (!phone) return
      const name = T('filters') + (n ? ' (' + n + ')' : '')
      filterBtn.setAttribute('aria-label', name)
      filterBtn.setAttribute('title', name)
    }
    paintBadge()
    const months = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
    const filterMenu = popover(filterBtn, (close, paint) => {
      const pick = (fn) => () => { fn(); paintList(); paintBadge(); paint() }
      return [
        popOptions(T('cu_sort'), [['desc', 'cu_newest'], ['asc', 'cu_oldest']].map(([v, k]) => ({ v, label: T(k), on: st.sort === v })), (v) => pick(() => { st.sort = v })(), 'cf-sort'),
        popOptions(T('cu_group'), [['date', T('cu_date')], ['name', T('cu_az')]].map(([v, label]) => ({ v, label, on: st.group === v })), (v) => pick(() => { st.group = v })(), 'cf-group'),
        popOptions(T('cu_period'), [{ v: 'all', label: T('cu_alltime'), on: st.year === 'all' }, { v: 'y', label: String(ctx.today.y), on: st.year !== 'all' && st.month === 'all' }].concat(st.year === 'all' ? [] : months.map((m) => ({ v: 'm' + m, label: T('mon_' + m), on: st.month === m }))), (v) => pick(() => { if (v === 'all') { st.year = 'all'; st.month = 'all' } else if (v === 'y') { st.year = ctx.today.y; st.month = 'all' } else { st.month = st.month === Number(v.slice(1)) ? 'all' : Number(v.slice(1)) } })(), 'cf-period'),
        popOptions(T('gender'), GENDERS.map(([v, k]) => ({ v: v || 'u', label: T(k), on: st.gender === v })), (v) => pick(() => { st.gender = v === 'u' ? '' : v })(), 'cf-gender'),
        h('button', { type: 'button', class: 'btn-line sm', data: { act: 'cf-clear' }, on: { click: pick(() => { st.sort = 'desc'; st.group = 'date'; st.year = 'all'; st.month = 'all'; st.gender = 'all' }) } }, T('clear'))]
    }, 'cfm')
    const subTabs = h('div', { class: 'sub-tabs2', role: 'group' },
      h('button', { type: 'button', 'aria-pressed': 'true', data: { act: 'cu-dir' }, on: { click: () => { st.tab = 'dir'; showTab() } } }, phone ? null : ic('list'), T('directory')),
      h('button', { type: 'button', 'aria-pressed': 'false', data: { act: 'cu-invoices' }, on: { click: () => { st.tab = 'inv'; showTab() } } }, phone ? null : ic('receiptd'), T('invoices')))
    const invHost = h('div', { class: 'cu-inv', hidden: true })
    const ivRows = () => ctx.sales().filter((s) => s.cust).sort((a, b) => (a.ago - b.ago) || (a.time < b.time ? 1 : -1)).map((s) => {
      return Object.assign({ s }, core.invoiceOf(s))
    }).filter((r) => (st.ic === 'all' || r.s.cust === st.ic) && (st.ist === 'all' || r.state === st.ist))
    // Built once: a repaint only replaces the list below, so the pressed button keeps focus.
    const ivWho = h('strong', { class: 'iv-who' })
    const ivBody = h('div', { class: 'iv-body' })
    const stateRow = foldRow({ label: T('iv_status'), more: T('more_actions'), onText: T('fold_on'), act: 'iv-s', fill: phone, current: st.ist, onPick: (v) => { st.ist = v; paintInv() },
      items: [['all', 'all'], ['owed', 'iv_owed'], ['balance', 'iv_balance'], ['paid', 'iv_paid']].map(([v, k]) => ({ v, text: T(k), short: v === 'balance' ? T('iv_balance_short') : null, act: 'iv-s-' + v })) })
    const pickBtn = h('button', { type: 'button', class: 'ibtn', data: { act: 'iv-cust' } }, ic('users'))
    const picker = popover(pickBtn, (close) => {
      const custs = ctx.customers().filter((c) => ctx.sales().some((s) => s.cust === c.id))
      return [popOptions(T('iv_customer'), [{ v: 'all', label: T('iv_all_customers'), on: st.ic === 'all' }].concat(custs.map((c) => ({ v: c.id, label: c.name, on: st.ic === c.id }))), (v) => { st.ic = v; close(); pickBtn.focus({ preventScroll: true }); paintInv() }, 'iv-c')]
    }, 'cfm')
    invHost.append(
      h('div', { class: 'iv-dates' }, h('p', { class: 'daterange' }, spanText(ctx, core.addDays(ctx.today, -29), ctx.today)), phone ? picker : ivWho),
      h('div', { class: 'iv-bar' }, stateRow, phone ? null : picker),
      ivBody)
    const paintInv = () => {
      const rows = ivRows()
      const sum = (f) => rows.reduce((t, r) => t + f(r), 0)
      const tile = (k, v) => h('div', { class: 'ptile' }, h('small', null, k), h('strong', { class: 'mono' }, v))
      const who = st.ic === 'all' ? T('iv_all_customers') : ctx.customer(st.ic).name
      const name = T('iv_customer') + ': ' + who
      pickBtn.setAttribute('aria-label', name)
      pickBtn.setAttribute('title', name)
      pickBtn.classList.toggle('on', st.ic !== 'all')
      ivWho.textContent = st.ic === 'all' ? '' : who
      ivWho.hidden = st.ic === 'all'
      stateRow.paint(st.ist)
      const pill = (r) => h('span', { class: 'st-pill ' + (r.state === 'owed' ? 'warn' : 'ok') }, T(r.state === 'owed' ? 'iv_owed' : r.state === 'balance' ? 'iv_balance' : 'iv_paid'))
      const openInvoice = (r) => () => { ctx.S.receipt.id = r.s.receipt; ctx.go('receipts') }
      const card = (r) => ({ data: { receipt: r.s.receipt }, own: r.s.own, name: r.s.receipt, amount: core.usd(r.s.total), sub: ctx.customer(r.s.cust).name, side: r.owed > 0 ? T('iv_owed') + ' ' + core.usd(r.owed) : null, note: core.fmtDate(r.s.ymd), tag: h('span', { class: 'st-pill ' + (r.state === 'owed' ? 'warn' : 'ok') }, T(r.state === 'owed' ? 'iv_owed' : r.state === 'balance' ? 'iv_balance_short' : 'iv_paid')), act: 'iv-open-' + r.s.receipt, run: openInvoice(r) })
      // Phone: the chosen customer's name stands above the list; the date line holds the picker.
      ivBody.replaceChildren(
        ...(phone ? [ivWho] : []),
        h('div', { class: 'ptiles' }, tile(T('invoices'), String(rows.length)), tile(T('iv_paid'), core.usd(sum((r) => r.paid))), tile(T('iv_owed'), core.usd(sum((r) => r.owed))), tile(T('iv_billed'), core.usd(sum((r) => r.s.total)))),
        !rows.length ? h('p', { class: 'empty' }, T('iv_empty')) : phone ? rowList(rows.map(card)) : h('div', { class: 'rt-scroll' }, h('table', { class: 'rt rt-wide iv-table' },
          h('thead', null, h('tr', null, [['iv_date', 0], ['iv_customer', 0], ['iv_no', 0], ['total', 1], ['iv_paid', 1], ['iv_owed', 1], ['iv_status', 0]].map(([k, e]) => h('th', { scope: 'col', class: e ? 'end' : '' }, T(k))))),
          h('tbody', null, rows.map((r) => h('tr', { data: { receipt: r.s.receipt } },
            h('td', null, core.fmtDate(r.s.ymd)), h('td', null, ctx.customer(r.s.cust).name),
            h('td', { class: 'mono' }, h('button', { type: 'button', class: 'linkbtn', data: { act: 'iv-open-' + r.s.receipt }, on: { click: openInvoice(r) } }, r.s.receipt)),
            h('td', { class: 'end' }, core.usd(r.s.total)), h('td', { class: 'end' }, core.usd(r.paid)), h('td', { class: 'end' }, core.usd(r.owed)), h('td', null, pill(r))))))))
    }
    const rootEl = h('div', { class: 'cu ' + (phone ? 'cu-phone' : 'cu-desk') },
      phone ? null : topTabs(ctx, ['customers', 'suppliers', 'delivery', 'conflicts'], 'customers'),
      h('div', { class: 'cu-main' },
        subTabs,
        invHost,
        h('div', { class: 'cu-acts' },
          historyMenu,
          manageMenu,
          h('button', { type: 'button', class: 'btn-blue grow', 'aria-label': phone ? T('add_customer') : null, data: { act: 'add-customer', hint: 'h_add' }, on: { click: addDialog } }, ic('plus'), ' ', T(phone ? 'add' : 'add_customer'))),
        h('div', { class: 'cu-bar' }, h('label', { class: 'inp-wrap' }, search), filterMenu),
        pager(ctx, ctx.customers().length),
        h('div', { class: 'cu-body' }, list)))
    const dirParts = Array.from(rootEl.querySelector('.cu-main').children).filter((e) => !e.classList.contains('sub-tabs2') && e !== invHost)
    const showTab = () => {
      subTabs.querySelectorAll('button').forEach((b, i) => b.setAttribute('aria-pressed', String((i === 0) === (st.tab === 'dir'))))
      dirParts.forEach((e) => { e.hidden = st.tab !== 'dir' })
      invHost.hidden = st.tab !== 'inv'
      if (st.tab === 'inv') paintInv()
    }
    showTab()
    host.append(rootEl)
    paintList()
    return { refresh: paintList }
  }

  screens.count = count
  screens.reports = reports
  screens.customers = customers
})(window)
