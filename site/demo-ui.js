'use strict'

;(function (root) {
  const NS = 'http:' + '//www.w3.org/2000/svg'

  const h = (tag, props, ...kids) => {
    const n = document.createElement(tag)
    Object.keys(props || {}).forEach((k) => {
      const v = props[k]
      if (v == null || v === false) return
      if (k === 'class') n.className = v
      else if (k === 'text') n.textContent = v
      else if (k === 'value') n.value = v
      else if (k === 'on') Object.keys(v).forEach((ev) => n.addEventListener(ev, v[ev]))
      else if (k === 'data') Object.keys(v).forEach((d) => { if (v[d] != null) n.setAttribute('data-' + d, v[d]) })
      else n.setAttribute(k, v === true ? '' : v)
    })
    kids.flat(2).forEach((c) => { if (c == null || c === false) return; n.append(c.nodeType ? c : document.createTextNode(String(c))) })
    return n
  }

  const PATHS = {
    search: 'M11 4a7 7 0 100 14 7 7 0 000-14z M20 20l-4-4',
    scan: 'M4 8V5h3 M17 5h3v3 M20 16v3h-3 M7 19H4v-3 M7 12h10',
    filter: 'M4 5h16l-6 7v6l-4 2v-8z',
    bell: 'M6 16v-5a6 6 0 1112 0v5l2 2H4z M10 20a2 2 0 004 0',
    moon: 'M20 14A8 8 0 0110 4a8 8 0 1010 10z',
    globe: 'M12 3a9 9 0 100 18 9 9 0 000-18z M3 12h18 M12 3c2.5 2.5 3.5 5.5 3.5 9s-1 6.5-3.5 9c-2.5-2.5-3.5-5.5-3.5-9s1-6.5 3.5-9',
    dash: 'M4 4h7v7H4z M13 4h7v4h-7z M13 10h7v10h-7z M4 13h7v7H4z',
    pos: 'M3 4h2l2.4 11h10.2L20 7H6 M9 20.5a.5.5 0 100-1 .5.5 0 000 1 M17 20.5a.5.5 0 100-1 .5.5 0 000 1',
    box: 'M21 8l-9-5-9 5v8l9 5 9-5z M3 8l9 5 9-5 M12 13v8',
    clip: 'M9 4h6v3H9z M7 5H6a1 1 0 00-1 1v14a1 1 0 001 1h12a1 1 0 001-1V6a1 1 0 00-1-1h-1 M9 14l2 2 4-4',
    cash: 'M12 3a9 9 0 100 18 9 9 0 000-18z M14.5 9.5c-.4-.9-1.4-1.5-2.5-1.5-1.4 0-2.5.8-2.5 2s1 1.7 2.5 2 2.5.8 2.5 2-1.1 2-2.5 2c-1.1 0-2.1-.6-2.5-1.5 M12 6.5V8 M12 16v1.5',
    users: 'M16 20v-1a4 4 0 00-4-4H8a4 4 0 00-4 4v1 M10 11a3.5 3.5 0 100-7 3.5 3.5 0 000 7 M20 20v-1a4 4 0 00-3-3.9 M16 4.2a3.5 3.5 0 010 6.6',
    receipt: 'M6 3h12v18l-3-2-3 2-3-2-3 2z M9 8h6 M9 12h6',
    folder: 'M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z',
    chevL: 'M15 5l-7 7 7 7',
    chevD: 'M6 9l6 6 6-6',
    plus: 'M12 5v14 M5 12h14',
    minus: 'M5 12h14',
    x: 'M6 6l12 12 M18 6L6 18',
    dots: 'M12 5h.01 M12 12h.01 M12 19h.01',
    eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z M12 9a3 3 0 100 6 3 3 0 000-6',
    print: 'M7 9V4h10v5 M7 17H5a1 1 0 01-1-1v-5a2 2 0 012-2h12a2 2 0 012 2v5a1 1 0 01-1 1h-2 M7 14h10v6H7z',
    pdf: 'M7 3h8l4 4v14H7z M15 3v4h4 M10 13h6 M10 17h6',
    send: 'M21 3L10 14 M21 3l-7 18-4-7-7-4z',
    check: 'M5 12.5l4.5 4.5L19 7.5',
    help: 'M12 3a9 9 0 100 18 9 9 0 000-18z M9.5 9.5a2.5 2.5 0 114 2c-.9.6-1.5 1.1-1.5 2.2 M12 17h.01',
    play: 'M8 5v14l11-7z',
    monitor: 'M3 5h18v11H3z M8 20h8 M12 16v4',
    phone: 'M8 3h8a1 1 0 011 1v16a1 1 0 01-1 1H8a1 1 0 01-1-1V4a1 1 0 011-1z M11 18h2',
    pencil: 'M4 20l4-1 11-11-3-3L5 16z M14 7l3 3',
    bag: 'M5 8h14l-1 12H6z M9 8V6a3 3 0 016 0v2',
    building: 'M6 3h12v18H6z M9 7h2 M13 7h2 M9 11h2 M13 11h2 M10 21v-4h4v4',
    contact: 'M5 3h14v18H5z M12 11a2.5 2.5 0 100-5 2.5 2.5 0 000 5 M8 17c0-2 2-3 4-3s4 1 4 3',
    cliplist: 'M9 4h6v3H9z M7 5H6a1 1 0 00-1 1v14a1 1 0 001 1h12a1 1 0 001-1V6a1 1 0 00-1-1h-1 M9 12h6 M9 16h6',
    receiptd: 'M6 3h12v18l-3-2-3 2-3-2-3 2z M14 9.5c-.4-.8-1.2-1-2-1-1 0-2 .4-2 1.3 0 2 4 1 4 3 0 .9-1 1.4-2 1.4-.9 0-1.6-.4-2-1',
    folderopen: 'M3 8a2 2 0 012-2h4l2 2h7a2 2 0 012 2v1 M3 19l2.5-8h15L18 19z',
    rotate: 'M4 12a8 8 0 0114-5.3 M18 3v4h-4 M20 12a8 8 0 01-14 5.3 M6 21v-4h4',
    undo: 'M9 14L4 9l5-5 M4 9h10.5a5.5 5.5 0 010 11H11',
    gear: 'M12 15a3 3 0 100-6 3 3 0 000 6z M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 11-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 11-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 11-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 110-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 112.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 114 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 112.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 110 4h-.09a1.65 1.65 0 00-1.51 1z',
    logout: 'M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4 M16 17l5-5-5-5 M21 12H9',
    download: 'M12 4v11 M7 11l5 5 5-5 M5 20h14',
    handcoins: 'M3 15h4l3 2h5a2 2 0 000-4h-3 M7 15v5H3 M15 13l5-2 M14 8a3 3 0 106 0 3 3 0 00-6 0',
    barchart: 'M5 20V10 M12 20V4 M19 20v-7',
    truck: 'M3 6h11v10H3z M14 10h4l3 3v3h-7 M7 19a1.5 1.5 0 100-3 1.5 1.5 0 000 3 M17 19a1.5 1.5 0 100-3 1.5 1.5 0 000 3',
    tri: 'M12 4l9 16H3z M12 10v4 M12 17h.01',
    info: 'M12 3a9 9 0 100 18 9 9 0 000-18z M12 11v5 M12 8h.01',
    imgdown: 'M4 5h16v14H4z M4 16l5-5 4 4 3-3 4 4 M9 9h.01',
    save: 'M5 4h12l2 2v14H5z M8 4v5h7V4 M8 20v-6h8v6',
    chevU: 'M6 15l6-6 6 6',
    sliders: 'M4 6h10 M18 6h2 M4 12h2 M10 12h10 M4 18h8 M16 18h4 M16 4v4 M8 10v4 M14 16v4',
    chevR: 'M9 5l7 7-7 7',
    arrowL: 'M19 12H5 M11 6l-6 6 6 6',
    list: 'M8 6h12 M8 12h12 M8 18h12 M4 6h.01 M4 12h.01 M4 18h.01',
    palette: 'M12 3a9 9 0 100 18c1.5 0 2-1 1.5-2s0-2 1.5-2h2a3 3 0 003-3A9 9 0 0012 3z M8 11h.01 M12 7h.01 M16 10h.01',
    type: 'M5 6V4h14v2 M12 4v16 M9 20h6',
    qr: 'M4 4h6v6H4z M14 4h6v6h-6z M4 14h6v6H4z M14 14h2v2h-2z M18 18h2v2h-2z M14 19h2'
  }

  const ic = (name, cls) => {
    const s = document.createElementNS(NS, 'svg')
    s.setAttribute('viewBox', '0 0 24 24')
    // Three 2 px dots are faint; "..." is the only sign that more exists, so it is drawn thicker.
    s.setAttribute('class', 'ic' + (name === 'dots' ? ' ic-dots' : '') + (cls ? ' ' + cls : ''))
    s.setAttribute('aria-hidden', 'true')
    s.setAttribute('focusable', 'false')
    const p = document.createElementNS(NS, 'path')
    p.setAttribute('d', PATHS[name])
    s.appendChild(p)
    return s
  }

  const art = (pid) => {
    const s = document.createElementNS(NS, 'svg')
    s.setAttribute('viewBox', '0 0 600 600')
    s.setAttribute('class', 'art')
    s.setAttribute('aria-hidden', 'true')
    const u = document.createElementNS(NS, 'use')
    u.setAttribute('href', '#art-' + pid)
    s.appendChild(u)
    return s
  }

  const reduced = () => !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)

  const ticks = new WeakMap()
  const tick = (el, to, fmt, from) => {
    const prev = ticks.get(el)
    const cur = prev ? prev.to : from
    const rec = { to }
    ticks.set(el, rec)
    if (cur == null || cur === to || reduced()) { el.textContent = fmt(to); return }
    const t0 = performance.now()
    const step = (now) => {
      if (ticks.get(el) !== rec) return
      const k = Math.min(1, (now - t0) / 320)
      const e = 1 - Math.pow(1 - k, 3)
      el.textContent = fmt(Math.round(cur + (to - cur) * e))
      if (k < 1) window.requestAnimationFrame(step)
    }
    window.requestAnimationFrame(step)
  }

  const seg = (items, current, onPick, label, extra) => {
    const box = h('div', { class: 'seg ' + (extra || ''), role: 'group', 'aria-label': label })
    items.forEach(([value, text, act, hint]) => {
      const b = h('button', { type: 'button', class: 'opt', 'aria-pressed': String(value === current), data: { act, hint }, on: { click: () => onPick(value) } }, text)
      b._v = value
      box.append(b)
    })
    box.paint = (cur) => box.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b._v === cur)))
    return box
  }

  const TAB_ICON = { sales: 'cash', returns: 'rotate', expenses: 'handcoins', reports: 'barchart', customers: 'users', suppliers: 'building', delivery: 'truck', conflicts: 'tri', products: 'box', dashboard: 'dash' }

  const topTabs = (ctx, keys, active, nav) => {
    const row = foldRow({ label: ctx.T('sections_label'), more: ctx.T('more_actions'), onText: ctx.T('fold_on'), act: 'top', current: active,
      items: keys.map((k) => ({ v: k, text: ctx.T(k), icon: TAB_ICON[k], act: 'top-' + k })),
      onPick: (k) => { if (k === active) return; if (nav && nav[k]) ctx.go(nav[k]); else ctx.toast('msg_page', ctx.T(k)) } })
    keys.forEach((k) => { if (!(nav && nav[k])) row.button(k).setAttribute('tabindex', '-1') })
    return h('div', { class: 'top-tabs' }, row)
  }

  const win = (ctx, title, body, foot) => h('div', { class: 'winbox' },
    h('div', { class: 'win-head' }, h('strong', null, title), h('button', { type: 'button', class: 'sh-x', 'aria-label': ctx.T('close'), data: { act: 'win-x' }, on: { click: () => ctx.closeModal() } }, ic('x'))),
    h('div', { class: 'win-body' }, body), foot ? h('div', { class: 'win-foot' }, foot) : null)

  // One popover is open at a time, however it was opened.
  let openClose = null
  const closeMenu = () => { if (openClose) openClose() }
  const popover = (trigger, build, cls, opt) => {
    const menu = !!(opt && opt.menu)
    const wrap = h('span', { class: 'popw' }, trigger)
    let box = null
    const close = () => {
      if (!box) return
      if (openClose === close) openClose = null
      box.remove()
      box = null
      trigger.setAttribute('aria-expanded', 'false')
      document.removeEventListener('pointerdown', away, true)
      document.removeEventListener('keydown', key, true)
    }
    const away = (e) => { if (!document.contains(wrap)) { close(); return } if (!wrap.contains(e.target)) close() }
    const key = (e) => {
      if (!document.contains(wrap)) { close(); return }
      if (e.key === 'Escape') { e.stopPropagation(); e.stopImmediatePropagation(); close(); trigger.focus({ preventScroll: true }); return }
      if (!menu || !box || !wrap.contains(document.activeElement)) return
      const list = Array.from(box.querySelectorAll('[role^="menuitem"]:not(:disabled)'))
      const at = list.indexOf(document.activeElement)
      const last = list.length - 1
      const to = e.key === 'ArrowDown' ? (at < last ? at + 1 : 0) : e.key === 'ArrowUp' ? (at > 0 ? at - 1 : last) : e.key === 'Home' ? 0 : e.key === 'End' ? last : null
      if (to == null && e.key !== 'Tab') return
      e.preventDefault()
      e.stopPropagation()
      if (to == null) { close(); trigger.focus({ preventScroll: true }) } else if (list[to]) list[to].focus({ preventScroll: true })
    }
    const paint = () => {
      if (!box) return
      const a = document.activeElement
      const act = a && box.contains(a) && a.dataset ? a.dataset.act : null
      box.replaceChildren(...[].concat(build(close, paint)).filter((x) => x != null && x !== false))
      const n = act ? box.querySelector('[data-act="' + act + '"]') : null
      if (n) n.focus({ preventScroll: true })
      box.style.transform = ''
      box.style.maxWidth = ''
      const screen = wrap.closest('.screen')
      const vw = document.documentElement.clientWidth
      const scr = screen ? screen.getBoundingClientRect() : { left: 0, top: 0, right: vw, bottom: window.innerHeight, width: vw }
      const main = wrap.closest('.app-main')
      const mr = main ? main.getBoundingClientRect() : scr
      const sr = { left: Math.max(scr.left, mr.left), right: Math.min(scr.right, mr.right), width: Math.min(scr.right, mr.right) - Math.max(scr.left, mr.left) }
      let r = box.getBoundingClientRect()
      const k = box.offsetWidth ? r.width / box.offsetWidth : 1
      box.style.maxWidth = Math.max(120, Math.floor((sr.width - 8) / k)) + 'px'
      box.style.maxHeight = ''
      r = box.getBoundingClientRect()
      box.style.top = ''
      box.style.bottom = ''
      let flip = box.classList.contains('above')
      if (!flip && r.height > scr.bottom - r.top - 6 && scr.bottom - r.top - 6 < 160 && wrap.getBoundingClientRect().top - scr.top > scr.bottom - r.top) {
        box.style.top = 'auto'
        box.style.bottom = 'calc(100% + 4px)'
        r = box.getBoundingClientRect()
        flip = true
      }
      const room = flip ? r.bottom - scr.top - 6 : scr.bottom - r.top - 6
      if (r.height > room) { box.style.maxHeight = Math.max(80, Math.floor(room / k)) + 'px'; box.style.overflowY = 'auto' }
      r = box.getBoundingClientRect()
      let dx = 0
      if (r.left < sr.left + 4) dx = sr.left + 4 - r.left
      else if (r.right > sr.right - 4) dx = sr.right - 4 - r.right
      if (dx) box.style.transform = 'translateX(calc(' + (box.classList.contains('above') ? '-50%' : '0px') + ' + ' + Math.round(dx / k) + 'px))'
    }
    trigger.setAttribute('aria-haspopup', menu ? 'menu' : 'true')
    trigger.setAttribute('aria-expanded', 'false')
    trigger.addEventListener('click', () => {
      if (box) { close(); return }
      if (openClose) openClose()
      openClose = close
      box = h('div', { class: 'popm ' + (cls || ''), role: menu ? 'menu' : 'group', 'aria-label': menu ? opt.label : null })
      box.addEventListener('click', () => { window.setTimeout(() => { if (document.activeElement === document.body && document.contains(trigger)) trigger.focus({ preventScroll: true }) }, 0) })
      wrap.append(box)
      trigger.setAttribute('aria-expanded', 'true')
      paint()
      document.addEventListener('pointerdown', away, true)
      document.addEventListener('keydown', key, true)
      if (menu) {
        const first = box.querySelector('[aria-checked="true"]') || box.querySelector('[role^="menuitem"]:not(:disabled)')
        if (first) first.focus({ preventScroll: true })
      }
    })
    wrap.close = close
    wrap.paint = paint
    return wrap
  }

  const foldWatch = 'ResizeObserver' in root ? new root.ResizeObserver((entries) => entries.forEach((e) => { if (e.target.isConnected) e.target.fit(); else foldWatch.unobserve(e.target) })) : null

  // A row of equal buttons; what does not fit goes into a "..." menu.
  const foldRow = (o) => {
    const items = o.items || []
    const extras = o.extras || []
    const btn = o.btn || 'fold-b'
    const moreW = o.moreW || 36
    const choice = typeof o.onPick === 'function'
    let current = o.current
    let pick = null
    const count = (it) => (it.n ? h('span', { class: 'n' }, String(it.n())) : null)
    const face = (it, text) => [it.icon ? ic(it.icon) : null, h('span', { class: 'fold-t' }, text), count(it)]
    // radio: a ticked choice among extras; unlike "on" it is never counted on the "..." button.
    const checked = (it) => (it.radio ? !!it.radio() : it.on ? !!it.on() : choice && it.v === current)
    const buttons = items.map((it) => h('button', { type: 'button', class: btn, data: Object.assign({ act: it.act, hint: it.hint }, it.data), on: { click: () => choose(it, false) } }, face(it, it.text)))
    const row = h('div', { class: 'fold-row', role: 'group', 'aria-label': o.label }, buttons)
    // The second set is what the row looks like with the short texts, which have no icon.
    const shorts = items.some((it) => it.short) ? items.map((it) => h('span', { class: btn }, h('span', { class: 'fold-t' }, it.short || it.text), count(it))) : []
    const probe = h('div', { class: 'fold-probe', 'aria-hidden': 'true' }, items.map((it) => h('span', { class: btn }, face(it, it.text))), shorts)
    const more = h('button', { class: 'ibtn fold-more', type: 'button', data: { act: o.act + '-more' } }, ic('dots'))
    const hidden = () => (pick ? items.map((it, i) => i).filter((i) => pick.indexOf(i) === -1) : [])

    const menuItem = (it, extra) => {
      const role = it.on ? 'menuitemcheckbox' : it.radio || (!extra && choice) ? 'menuitemradio' : 'menuitem'
      const marked = role !== 'menuitem' && checked(it)
      return h('button', { type: 'button', class: 'popm-item' + (it.tone ? ' tone-' + it.tone : ''), role, 'aria-checked': role === 'menuitem' ? null : String(marked), data: Object.assign({ act: it.act }, it.data), on: { click: () => choose(it, true) } },
        it.icon ? ic(it.icon) : null, h('span', { class: 'grow' }, it.text), count(it), marked ? ic('check') : null)
    }
    const pop = popover(more, () => hidden().map((i) => menuItem(items[i], false)).concat(extras.flatMap((x) => [x.head ? h('div', { class: 'fold-head' }, x.head) : null, menuItem(x, true)])), 'fold-menu', { menu: true, label: o.label })
    const box = h('div', { class: 'fold' + (o.fill ? ' fill' : ''), 'data-fold': '', 'data-n': items.length }, row, pop, probe)
    const inRow = (el) => el.parentNode === row

    const marks = () => {
      items.forEach((it, i) => {
        const b = buttons[i]
        if (it.on || choice) b.setAttribute('aria-pressed', String(checked(it)))
        if (it.n) {
          const v = String(it.n())
          b.querySelector('.n').textContent = v
          probe.children[i].querySelector('.n').textContent = v
          if (shorts.length) shorts[i].querySelector('.n').textContent = v
        }
      })
      const onCount = hidden().map((i) => items[i]).concat(extras).filter((it) => it.on && it.on()).length
      const name = o.more + ': ' + o.label + (onCount ? ', ' + o.onText.replace('{n}', onCount) : '')
      more.setAttribute('aria-label', name)
      more.setAttribute('title', name)
      more.classList.toggle('on', onCount > 0)
    }

    const fit = () => {
      const avail = box.clientWidth
      if (!avail) return
      const widths = Array.from(probe.children, (c) => 1 + c.offsetWidth)
      const full = widths.slice(0, items.length)
      const cuts = shorts.length ? widths.slice(items.length) : null
      const { short, n } = root.BOSCore.foldMode(avail, full, cuts, 4, moreW, extras.length > 0)
      const w = Math.max(0, ...((short && cuts) || full))
      box.classList.toggle('is-short', short)
      buttons.forEach((b, i) => {
        const it = items[i]
        const cut = short && it.short
        b.querySelector('.fold-t').textContent = cut ? it.short : it.text
        if (cut) {
          b.setAttribute('aria-label', it.text + (it.n && String(it.n()) ? ' ' + it.n() : ''))
          b.setAttribute('title', it.text)
        } else {
          b.removeAttribute('aria-label')
          b.removeAttribute('title')
        }
      })
      row.style.gridTemplateColumns = 'repeat(' + Math.max(1, n) + ', ' + (o.fill || (short && n === 1) ? 'minmax(0, 1fr)' : w + 'px') + ')'
      const next = root.BOSCore.foldPick(items.length, n, items.findIndex((it) => it.v === current && !it.on))
      if (pick && next.join() === pick.join()) return
      const focused = document.activeElement
      const had = box.contains(focused)
      pop.close()
      pick = next
      row.replaceChildren(...pick.map((i) => buttons[i]))
      pop.hidden = pick.length === items.length && !extras.length
      box.setAttribute('data-fold', hidden().map((i) => items[i].act).concat(extras.map((x) => x.act)).join(' '))
      marks()
      // A "..." that is now hidden cannot take focus.
      if (had) (focused.isConnected && row.contains(focused) ? focused : pop.hidden ? row.children[0] : more).focus({ preventScroll: true })
    }

    const paint = (cur) => {
      if (cur !== undefined) current = cur
      marks()
      fit()
    }

    const choose = (it, fromMenu) => {
      const action = !it.on && (!choice || extras.indexOf(it) !== -1)
      pop.close()
      if (action) {
        if (fromMenu) more.focus({ preventScroll: true })
        it.run()
        return
      }
      const b = buttons[items.indexOf(it)]
      // A menu choice presses the row button, so whoever listens to that button hears it too.
      if (fromMenu && b) {
        b.click()
        if (box.isConnected) (inRow(b) ? b : more).focus({ preventScroll: true })
        return
      }
      if (it.run) it.run()
      else o.onPick(it.v)
      // The screen repaints the row with its own state; the choice may have toggled off.
      if (box.isConnected) paint()
    }

    box.paint = paint
    box.fit = fit
    box.button = (v) => buttons[items.findIndex((it) => it.v === v)]
    box.acts = items.concat(extras).map((it) => it.act)
    pop.hidden = !extras.length
    row.style.gridTemplateColumns = 'repeat(' + Math.max(1, items.length) + ', minmax(0, 1fr))'
    marks()
    if (foldWatch) foldWatch.observe(box)
    return box
  }

  const popOptions = (title, options, onPick, act) => h('div', { class: 'popm-sec' },
    h('strong', null, title),
    h('div', { class: 'popm-opts' }, options.map((o) => h('button', { type: 'button', class: 'popm-opt', 'aria-pressed': String(!!o.on), data: { act: act + '-' + o.v }, on: { click: () => onPick(o.v) } }, o.label))))

  const customerDialog = (ctx, existing, onSaved) => {
    const T = ctx.T
    const name = h('input', { class: 'inp', type: 'text', autocomplete: 'off', 'aria-label': T('name'), value: existing ? existing.name : '', data: { act: 'add-name' } })
    const phoneIn = h('input', { class: 'inp', type: 'text', inputmode: 'tel', autocomplete: 'off', 'aria-label': T('phone_number'), value: existing && existing.phone !== '\u2013' ? existing.phone : '', data: { act: 'add-phone' } })
    const emailIn = h('input', { class: 'inp', type: 'text', inputmode: 'email', autocomplete: 'off', 'aria-label': T('email'), value: existing && existing.email ? existing.email : '', data: { act: 'add-email' } })
    const memIn = h('input', { class: 'inp', type: 'text', readonly: true, value: existing ? existing.member : '', placeholder: T('membership_auto'), 'aria-label': T('membership_number') })
    const genIn = h('select', { class: 'inp', 'aria-label': T('gender'), data: { act: 'add-gender' } }, [['', 'unspecified'], ['m', 'g_male'], ['f', 'g_female']].map(([v, k]) => h('option', { value: v }, T(k))))
    genIn.value = existing && existing.gender ? existing.gender : ''
    const conIn = h('input', { class: 'inp', type: 'text', readonly: true, 'aria-label': T('contact_options'), data: { act: 'add-contact' }, on: { focus: () => ctx.toast('msg_cust_contact') } })
    const err = h('p', { class: 'err', id: 'add-name-err', hidden: true, role: 'alert' }, T('name_required'))
    name.addEventListener('input', () => {
      err.hidden = true
      name.classList.remove('bad')
      name.removeAttribute('aria-invalid')
      name.removeAttribute('aria-describedby')
    })
    name.setAttribute('aria-required', 'true')
    const lab = (k, el, star) => h('label', null, h('span', null, T(k), star ? req() : null), el)
    const body = h('div', { class: 'form' }, h('div', null, lab('name', name, true), err), lab('phone_number', phoneIn), lab('email', emailIn), lab('membership_number', memIn), lab('gender', genIn), lab('contact_options', conIn))
    const save = () => {
      const v = name.value.trim()
      if (!v) {
        err.hidden = false
        name.setAttribute('aria-invalid', 'true')
        name.setAttribute('aria-describedby', 'add-name-err')
        name.classList.add('bad')
        name.focus({ preventScroll: true })
        // Name is the first field; scroll the window body, not the page.
        body.parentNode.scrollTop = 0
        return
      }
      let c = existing
      const before = c ? ctx.snap(c) : null
      if (c) { c.name = v; c.phone = phoneIn.value.trim() || '\u2013' } else c = ctx.addCustomer(v, phoneIn.value.trim())
      c.email = emailIn.value.trim()
      c.gender = genIn.value
      if (before) ctx.logEdit(c, before)
      ctx.closeModal()
      onSaved(c)
    }
    const foot = [h('button', { type: 'button', class: 'btn-blue grow', data: { act: 'add-save' }, on: { click: save } }, T('save')), h('button', { type: 'button', class: 'btn-line', data: { act: 'add-cancel' }, on: { click: () => ctx.closeModal() } }, T('cancel'))]
    const title = existing ? T('edit_customer_title') : T('add_customer')
    ctx.modal({ raw: win(ctx, title, body, foot), label: title, cls: 'win-back', focus: name })
  }

  // Phone: a table cannot fit, so each row is a card. Line 1: name and amount. Line 2: sub and side.
  // Line 3: note and tag.
  const rowList = (rows) => h('ul', { class: 'rlist' }, rows.map((r) => {
    const line = (cls, a, b) => (a || b ? h('span', { class: 'r-ln ' + cls }, h('span', { class: 'r-cut', title: typeof a === 'string' ? a : null }, a || ''), b || null) : null)
    const text = h('span', { class: 'r-txt' }, line('r-l1', r.name, h('b', { class: 'r-amt' }, r.amount)), line('r-l2', r.sub, r.side ? h('span', null, r.side) : null), line('r-l3', r.note, r.tag))
    const face = [r.art || null, text]
    return h('li', { data: r.data, class: [r.own ? 'own' : '', r.strong ? 'strong' : ''].join(' ').trim() || null },
      r.act ? h('button', { type: 'button', class: 'rowbtn', data: { act: r.act }, on: { click: r.run } }, face) : h('div', { class: 'rowbtn' }, face))
  }))

  // The star of a needed field.
  const req = () => h('i', { class: 'req', 'aria-hidden': 'true' }, '*')

  root.BOSUI = { h, ic, art, tick, seg, reduced, topTabs, NS, win, popover, popOptions, foldRow, closeMenu, customerDialog, rowList, req }
})(window)
