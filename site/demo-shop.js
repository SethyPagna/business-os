'use strict'

// The shop pack: screens downloaded when a visitor first opens one. Backup is sample work only: nothing
// is copied, restored or sent.
;(function (root) {
  const { h, ic, foldRow, topTabs, rowList, reduced } = root.BOSUI
  const screens = root.BOSScreens || (root.BOSScreens = {})

  const SECS = [['overview', 'overview'], ['doctor', 'doctor'], ['export', 'export'], ['restore', 'restore'], ['drive', 'google_drive'], ['maintenance', 'maintenance']]
  const CHECKS = ['bk_database', 'bk_files', 'bk_copies', 'google_drive']

  const backup = (ctx, host) => {
    const { S, T, data } = ctx
    const st = S.backup || (S.backup = { sec: 'export', last: null, drive: false, sync: null, busy: false, check: null })
    const body = h('div', { class: 'bk-body' })
    const press = (act, cls, text, run, off) => h('button', { type: 'button', class: cls, 'aria-disabled': off ? 'true' : null, data: { act }, on: { click: run } }, text)
    const focusOn = (act) => { const b = body.querySelector('[data-act="' + act + '"]'); if (b) b.focus({ preventScroll: true }) }
    const card = (title, ...kids) => h('section', { class: 'dcard' }, h('h4', null, title), ...kids)
    const tag = (text) => h('span', { class: 'pill' }, text)

    const open = (sec) => {
      if (sec === 'maintenance') { ctx.toast('msg_page', T('maintenance')); return }
      st.sec = sec
      ctx.changed()
    }
    const row = foldRow({ label: T('t_backup'), more: T('more_actions'), onText: T('fold_on'), act: 'bk', current: st.sec, fill: ctx.phone, onPick: open,
      items: SECS.map(([v, key]) => ({ v, text: T(key), act: 'bk-' + v })) })

    const create = () => {
      if (st.busy) return
      st.busy = true
      ctx.changed()
      window.setTimeout(() => { st.busy = false; st.last = ctx.stamp(); ctx.changed() }, reduced() ? 0 : 1500)
    }
    const run = () => {
      if (st.check === 'run') return
      st.check = 'run'
      ctx.changed()
      window.setTimeout(() => { st.check = 'done'; ctx.changed() }, reduced() ? 0 : 900)
    }
    const mark = (key) => {
      if (key === 'google_drive' && !st.drive) return h('span', { class: 'bk-state' }, T('not_connected'))
      if (st.check === 'run') return h('span', { class: 'bk-state' }, T('checking'))
      return st.check === 'done' ? h('span', { class: 'bk-ok', role: 'img', 'aria-label': T('completed'), title: T('completed') }, ic('check')) : ''
    }

    const SECTION = {
      overview: () => [rowList(SECS.filter((s) => s[0] !== 'overview').map(([v, key]) => ({ name: T(key), amount: ic('chevR'), act: 'bk-open-' + v, run: () => { open(v); if (st.sec === v) row.button(v).focus({ preventScroll: true }) } })))],
      doctor: () => [card(T('doctor'),
        press('bk-run', 'btn-blue', T('run_deep_doctor'), run, st.check === 'run'),
        rowList(CHECKS.map((key) => ({ name: T(key), amount: mark(key) }))))],
      export: () => [card(T('export'),
        press('bk-create', 'btn-blue', T('export_backup_btn'), create, st.busy),
        st.busy ? h('div', { class: 'bk-bar', role: 'progressbar', 'aria-label': T('export_backup_btn') }, h('i')) : null,
        !st.busy && st.last ? h('p', { class: 'bk-done', role: 'status' }, ic('check'), h('strong', null, T('completed')), h('span', null, st.last), h('span', null, data.shop.name)) : null,
        h('p', { class: 'bk-night' }, T('bk_nightly'), ' ', tag(T('from_pro'))))],
      restore: () => [card(T('restore'), press('bk-restore-go', 'btn-line', T('restore'), () => ctx.toast('msg_restore')))],
      drive: () => [card(T('google_drive'),
        h('p', { class: 'bk-night' }, h('strong', null, T(st.drive ? 'connected' : 'not_connected')), ' ', tag(T('drive_max'))),
        st.drive
          ? press('bk-sync', 'btn-blue', T('drive_sync_sync_now'), () => { st.sync = ctx.stamp(); ctx.changed() })
          : press('bk-connect', 'btn-blue', T('drive_sync_connect'), () => { ctx.toast('msg_drive'); st.drive = true; ctx.changed(); focusOn('bk-sync') }),
        st.sync ? h('p', { class: 'bk-night' }, T('last_sync') + ': ' + st.sync) : null)]
    }

    const paint = () => {
      row.paint(st.sec)
      const a = document.activeElement
      const act = a && body.contains(a) && a.dataset ? a.dataset.act : null
      body.replaceChildren(...SECTION[st.sec]())
      if (act) focusOn(act)
    }

    // As the other areas: the top tabs are a Computer view row.
    host.append(h('div', { class: 'bk' }, ctx.phone ? null : topTabs(ctx, ['settings', 'users', 't_backup'], 't_backup'), h('div', { class: 'bk-row' }, row), body))
    paint()
    return { refresh: paint }
  }

  screens.backup = backup
})(window)
