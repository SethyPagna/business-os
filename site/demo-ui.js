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
    phone: 'M8 3h8a1 1 0 011 1v16a1 1 0 01-1 1H8a1 1 0 01-1-1V4a1 1 0 011-1z M11 18h2'
  }

  const ic = (name, cls) => {
    const s = document.createElementNS(NS, 'svg')
    s.setAttribute('viewBox', '0 0 24 24')
    s.setAttribute('class', 'ic' + (cls ? ' ' + cls : ''))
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

  const TAB_ICON = { inventory: 'box', count_sessions: 'clip', count_tasks: 'check', sales: 'cash', returns: 'receipt', expenses: 'cash', reports: 'dash', customers: 'users', suppliers: 'box', delivery: 'send', conflicts: 'help', products: 'box', dashboard: 'dash' }

  const topTabs = (ctx, keys, active, nav) => h('div', { class: 'top-tabs', role: 'group' }, keys.map((k) => h('button', { type: 'button', 'aria-pressed': String(k === active), tabindex: nav && nav[k] ? null : '-1', on: { click: () => { if (k === active) return; if (nav && nav[k]) ctx.go(nav[k]); else ctx.toast('demo') } } }, ic(TAB_ICON[k] || 'dots'), ctx.T(k))))

  root.BOSUI = { h, ic, art, tick, seg, reduced, topTabs, NS }
})(window)
