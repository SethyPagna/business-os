'use strict'
// The Shops page.
;(() => {
  const TEXT = {
    en: {
      home: 'Home', waiting_title: 'Waiting', decided_title: 'Decided', shops_title: 'Shops', plans: 'Plans', more: 'Show more', none: 'None.',
      address: 'Address', plan: 'Plan', contact: 'Name', phone: 'Phone', day: 'Day', code: 'Six-digit code', note: 'Note',
      approve: 'Approve', refuse: 'Refuse', confirm: 'Confirm', undo: 'Cannot be undone.',
      shop: 'Shop', state: 'State', erased: 'Erased', loading: 'Loading...', more_menu: 'More',
      approved: 'Approved, not created yet', creating: 'Being created', live: 'Live', disabled: 'Off',
      address_taken: 'This address is taken.', address_rule: '3 to 30 of a-z, 0-9 and single hyphens. Starts with a letter, not ending in a hyphen.', address_reserved: 'This address is reserved.',
      code_wrong: 'Wrong code.', code_required: 'Enter the code.', changed: 'This request changed. Reload.',
      too_long: 'Too long.', invalid_characters: 'Not allowed characters.', plan_unknown: 'Choose a plan.',
      too_many_attempts: 'Too many tries. Wait, then try again.', failed: 'It did not work. Try again.', token_refused: 'Reload.',
      reference: 'Reference', request_approved: 'Approved', request_refused: 'Refused',
      unknown: 'Result unknown. Reload.', list_failed: 'List not loaded. Reload.',
    },
    km: {
      home: 'ទំព័រដើម', waiting_title: 'រង់ចាំ', decided_title: 'បានសម្រេច', shops_title: 'ហាង', plans: 'កញ្ចប់', more: 'មើលទៀត', none: 'គ្មានទេ។',
      address: 'អាសយដ្ឋាន', plan: 'កញ្ចប់', contact: 'ឈ្មោះ', phone: 'ទូរស័ព្ទ', day: 'ថ្ងៃ', code: 'លេខកូដ ៦ ខ្ទង់', note: 'កំណត់ចំណាំ',
      approve: 'យល់ព្រម', refuse: 'បដិសេធ', confirm: 'បញ្ជាក់', undo: 'មិនអាចត្រឡប់វិញបានទេ។',
      shop: 'ហាង', state: 'ស្ថានភាព', erased: 'បានលុប', loading: 'កំពុងផ្ទុក...', more_menu: 'ព័ត៌មានបន្ថែម',
      approved: 'បានយល់ព្រម មិនទាន់បង្កើត', creating: 'កំពុងបង្កើត', live: 'កំពុងដំណើរការ', disabled: 'បានបិទ',
      address_taken: 'អាសយដ្ឋាននេះមានគេប្រើហើយ។', address_rule: 'អក្សរ a-z លេខ 0-9 ឬសញ្ញា - (មិនជាប់គ្នា) ពី ៣ ដល់ ៣០ តួ។ ផ្ដើមដោយអក្សរ មិនបញ្ចប់ដោយសញ្ញា -។', address_reserved: 'អាសយដ្ឋាននេះបានបម្រុងទុក។',
      code_wrong: 'លេខកូដមិនត្រឹមត្រូវ។', code_required: 'បញ្ចូលលេខកូដ។', changed: 'សំណើនេះបានផ្លាស់ប្តូរ។ សូមផ្ទុកឡើងវិញ។',
      too_long: 'វែងពេក។', invalid_characters: 'មានតួអក្សរមិនអនុញ្ញាត។', plan_unknown: 'ជ្រើសកញ្ចប់។',
      too_many_attempts: 'ព្យាយាមច្រើនពេក។ រង់ចាំ រួចសាកម្ដងទៀត។', failed: 'មិនបានជោគជ័យ។ សូមសាកម្ដងទៀត។', token_refused: 'សូមផ្ទុកឡើងវិញ។',
      reference: 'លេខយោង', request_approved: 'បានយល់ព្រម', request_refused: 'បានបដិសេធ',
      unknown: 'មិនដឹងលទ្ធផល។ សូមផ្ទុកឡើងវិញ។', list_failed: 'មិនបានផ្ទុកបញ្ជី។ សូមផ្ទុកឡើងវិញ។',
    },
  }
  const byId = (id) => document.getElementById(id)
  const stored = () => { try { return localStorage.getItem('lang') === 'km' ? 'km' : 'en' } catch (error) { return 'en' } }
  let language = stored()
  const word = (key) => TEXT[language][key] || TEXT[language].failed

  let token = ''
  // Null until the list is read: an unread list is never drawn as an empty one.
  let data = null
  let plans = []
  let open = null
  const TABS = ['waiting', 'decided', 'shops']
  // Chosen once, by the first list; after that only a press changes it.
  let tab = ''
  // What the last redraw made, to put the focus on.
  const drawn = { form: null, pressed: new Map() }
  // Kept by its key, so a redraw keeps it and puts it in the chosen language.
  let messageKey = ''
  // Decisions whose answer was lost, by request id. While one stands it holds the message and closes
  // its row: only a list read begun after the loss, showing that row, says what really happened.
  const lost = new Map()
  let reads = 0
  // The decision just accepted, said near the heading until the next one or a page message.
  let done = null
  const showDone = () => {
    if (done) writeText(byId('done'), word(`request_${done.state}`), '', `: ${done.name}`)
    else byId('done').textContent = ''
  }
  const say = (key) => {
    messageKey = key
    if (key) done = null
    showDone()
    const names = [...lost.values()].map((mark) => mark.name)
    const [text, before] = names.length ? [word('unknown'), `${names.join(', ')}: `] : [key ? word(key) : '', '']
    writeText(byId('message'), text, before)
    byId('loading').hidden = !!data || !!key
  }
  const readBack = (rows, read) => {
    for (const { id } of rows) if (lost.get(id)?.after < read) lost.delete(id)
  }
  // From sending a decision until the list after it is read, nothing may draw the form again or send.
  let busy = false
  const closed = (id) => busy || lost.has(id)
  const hold = (on) => {
    busy = on
    byId('lang').disabled = on
    // In another tab the answer, or a refusal, would come unseen.
    for (const name of TABS) byId(`tab-${name}`).disabled = on
    for (const [key, button] of drawn.pressed) button.disabled = closed(parseInt(key, 10))
  }

  const make = (tag, className, text) => {
    const node = document.createElement(tag)
    if (className) node.className = className
    if (text !== undefined) node.textContent = text
    return node
  }
  const planName = (key) => plans.find((p) => p.key === key)?.name[language] || key
  // Cambodia is seven hours ahead of UTC all year.
  const day = (at) => new Date(Date.parse(at) + 7 * 60 * 60 * 1000).toISOString().slice(0, 10).split('-').reverse().join('/')

  async function call(path, body, code) {
    const headers = {}
    if (body) headers['Content-Type'] = 'application/json'
    if (body && token) headers['X-Console-Token'] = token
    if (code) headers['X-Console-Code'] = code
    const response = await fetch(path, { method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined })
    if (response.status === 401) location.replace('/signin')
    return { ok: response.ok, status: response.status, json: await response.json().catch(() => ({})) }
  }

  const words = (tag, className, key) => writeText(make(tag, className), word(key))
  const fact = (label, value, extra) => {
    const line = make('p', extra ? `fact ${extra}` : 'fact')
    line.append(words('span', 'label', label), typeof value === 'string' ? make('span', '', value) : value)
    return line
  }
  // A fact of a wide screen; an empty one keeps its place, so the columns stay under their names.
  const cell = (key, value) => (value ? fact(key, value, 'wide') : make('p', 'fact wide none'))
  // The column name carries the ending from 1280px; a phone shows the whole address.
  const addressFact = (address) => {
    const value = make('span', '', address)
    value.append(make('span', 'suffix', '.khshop.workers.dev'))
    return fact('address', value)
  }
  // The menu of a row: the facts a narrow table leaves out.
  function folded(name, facts) {
    const details = make('details', 'more')
    details.setAttribute('name', 'row')
    const summary = make('summary', '', '⋮')
    summary.setAttribute('aria-label', `${word('more_menu')}: ${name}`)
    const panel = make('div', 'panel')
    panel.append(...facts.filter(([, value]) => value).map(([key, value]) => fact(key, value)))
    details.append(summary, panel)
    return details
  }

  // The error stands beside the label, not in it, so it is no part of the field's name.
  function field(form, name, label, control) {
    const wrap = make('div', 'field')
    const caption = make('label')
    const error = make('span', 'error')
    error.hidden = true
    error.id = `error-${name}`
    error.setAttribute('role', 'alert')
    control.name = name
    control.setAttribute('aria-describedby', error.id)
    const title = make('span')
    title.append(words('span', '', label))
    // Every box but the note is needed.
    if (name !== 'note') {
      control.setAttribute('aria-required', 'true')
      const star = make('span', 'star', '*')
      star.setAttribute('aria-hidden', 'true')
      title.append(' ', star)
    }
    caption.append(title, control)
    wrap.append(caption, error)
    form.append(wrap)
    form.errors[name] = error
    form.controls[name] = control
    form.first ||= control
    return control
  }

  function decisionForm(request, kind) {
    const form = make('form', 'decision')
    form.errors = {}
    form.controls = {}
    if (kind === 'approve') {
      const address = field(form, 'address', 'address', make('input'))
      address.value = request.address
      address.maxLength = 30
      address.autocomplete = 'off'
      const plan = field(form, 'plan', 'plan', make('select'))
      for (const item of plans) {
        const option = make('option', '', item.name[language])
        option.value = item.key
        plan.append(option)
      }
      plan.value = request.plan
    } else {
      field(form, 'note', 'note', make('input')).maxLength = 200
    }
    const code = field(form, 'code', 'code', make('input'))
    code.inputMode = 'numeric'
    // Room for the space a pasted "123 456" carries.
    code.maxLength = 7
    code.autocomplete = 'one-time-code'
    const problem = make('p', 'error')
    problem.hidden = true
    problem.setAttribute('role', 'alert')
    const confirm = words('button', '', 'confirm')
    confirm.type = 'submit'
    form.append(problem, words('p', 'undo', 'undo'), confirm)

    // Said under the box it names, which turns red; anything else under the form.
    const show = (name, key) => {
      const node = form.errors[name] || problem
      writeText(node, word(key))
      node.hidden = false
      form.controls[name]?.setAttribute('aria-invalid', 'true')
    }
    form.addEventListener('submit', async (event) => {
      event.preventDefault()
      confirm.disabled = true
      hold(true)
      done = null
      say('')
      // Emptied too: a hidden error still describes its field.
      for (const node of [problem, ...Object.values(form.errors)]) {
        node.textContent = ''
        node.hidden = true
      }
      for (const control of Object.values(form.controls)) control.removeAttribute('aria-invalid')
      const sent = Object.fromEntries(new FormData(form))
      const body = kind === 'approve'
        ? { revision: request.revision, address: sent.address, plan: sent.plan }
        : { revision: request.revision, note: sent.note }
      // Khmer digits are digits too.
      const digits = plainDigits(sent.code.replace(/\s/g, ''))
      // The browser cannot send every sign in a header; that would look like a lost answer.
      if (digits && !/^\d{6}$/.test(digits)) {
        hold(false)
        confirm.disabled = false
        show('code', 'code_required')
        return form.elements.code.focus()
      }
      // No answer: the decision may have been stored, and the code may be spent.
      const result = await call(`/api/shop-requests/${request.id}/${kind}`, body, digits).catch(() => null)
      if (result && result.ok) {
        // Marked here too: the reload below may fail.
        const row = data.requests.find((r) => r.id === request.id)
        if (row?.state === 'requested') {
          Object.assign(row, { state: kind === 'approve' ? 'approved' : 'refused', decided_at: new Date().toISOString() })
          if (kind === 'approve') Object.assign(row, { address: body.address.trim().toLowerCase(), plan: body.plan })
          data.waiting -= 1
        }
        open = null
        done = { state: kind === 'approve' ? 'approved' : 'refused', name: request.shop_name }
        render()
        // The pressed button is gone; the heading stays through the reload.
        byId('title').focus()
        await load().catch(() => say('list_failed'))
        return hold(false)
      }
      hold(false)
      const status = result ? result.status : 500
      // Spent once it was checked, and after a 429 the wait outlasts it.
      if (status === 404 || status === 409 || status === 429 || status >= 500) form.elements.code.value = ''
      const fields = result?.json.fields
      // Said by the page, not the form, and kept until the row is read again.
      if (status >= 500) {
        lost.set(request.id, { name: request.shop_name, after: reads })
        if (open?.id === request.id) open = null
        render()
        return byId('title').focus()
      }
      if (fields) for (const [name, reason] of Object.entries(fields)) show(name, reason)
      else if (result.json.code === 'address_taken') show('address', 'address_taken')
      else if (result.json.code === 'code_wrong' || result.json.code === 'code_required') {
        form.elements.code.value = ''
        show('code', result.json.code)
      } else show('', result.json.code)
      confirm.disabled = false
      // The pressed button was off and lost the focus: to the first wrong field, else the code.
      const wrong = Object.keys(form.errors).find((name) => !form.errors[name].hidden)
      form.elements[wrong || 'code'].focus()
    })
    return form
  }

  // A decided request shows its state and day, and has no buttons. An erased one has no name or phone.
  function requestRow(request) {
    const waits = request.state === 'requested'
    const row = make('div', 'request')
    row.append(
      request.shop_name ? make('strong', '', request.shop_name) : words('strong', '', 'erased'),
      addressFact(request.address),
      fact('plan', planName(request.plan)),
      cell('contact', request.contact_name),
      cell('phone', request.phone),
    )
    const name = request.shop_name || request.reference
    if (!waits) {
      row.append(
        make('p', 'fact', `${word(`request_${request.state}`)} ${day(request.decided_at)}`),
        fact('reference', request.reference, 'wide'),
      )
      if (request.decision_note) row.append(fact('note', request.decision_note, 'wide'))
      else row.append(make('p', 'fact wide none'))
      row.append(folded(name, [['contact', request.contact_name], ['phone', request.phone], ['reference', request.reference], ['note', request.decision_note]]))
      return row
    }
    row.append(fact('day', day(request.created_at), 'wide'), fact('reference', request.reference, 'wide'))
    const buttons = make('div', 'pair')
    for (const kind of ['approve', 'refuse']) {
      const button = make('button', '', word(kind))
      button.type = 'button'
      button.setAttribute('aria-label', `${word(kind)}: ${request.shop_name}`)
      button.disabled = closed(request.id)
      button.setAttribute('aria-expanded', String(open?.id === request.id && open.kind === kind))
      button.addEventListener('click', () => {
        open = open && open.id === request.id && open.kind === kind ? null : { id: request.id, kind }
        render()
        // The list was drawn again: into the form just opened, or back to the new copy of this button.
        const next = open ? drawn.form.first : drawn.pressed.get(`${request.id} ${kind}`)
        next?.focus()
      })
      drawn.pressed.set(`${request.id} ${kind}`, button)
      buttons.append(button)
    }
    row.append(buttons, folded(name, [['contact', request.contact_name], ['phone', request.phone], ['day', day(request.created_at)], ['reference', request.reference]]))
    if (open && open.id === request.id && !lost.has(request.id)) {
      // A redraw keeps what was typed, never the code.
      const typed = open.form?.controls
      row.append(drawn.form = open.form = decisionForm(request, open.kind))
      for (const name of ['address', 'plan', 'note']) if (typed?.[name]) open.form.controls[name].value = typed[name].value
    }
    return row
  }

  function shopRow(shop) {
    const row = make('div', 'request')
    const tone = { live: ' live', approved: ' next', creating: ' next' }[shop.state] || ''
    row.append(
      make('strong', '', shop.shop_name),
      addressFact(shop.address),
      fact('plan', planName(shop.plan)),
      fact('state', words('span', `chip${tone}`, shop.state)),
    )
    return row
  }

  const requested = (request) => request.state === 'requested'

  // Which list shows, and "Show more" where the server has more of it.
  function showTab() {
    for (const name of TABS) {
      byId(`panel-${name}`).hidden = !data || tab !== name
      byId(`tab-${name}`).setAttribute('aria-current', String(tab === name))
    }
    const allWaiting = data && data.requests.filter(requested).length >= data.waiting
    byId('more').hidden = !data?.nextBefore || tab === 'shops' || (tab === 'waiting' && allWaiting)
  }

  function render() {
    document.documentElement.lang = language
    for (const node of document.querySelectorAll('[data-shops]')) writeText(node, word(node.dataset.shops))
    byId('lang').textContent = language === 'en' ? 'ខ្មែរ' : 'English'
    say(messageKey)
    if (data && !tab) tab = data.waiting ? 'waiting' : 'shops'
    showTab()
    if (!data) return
    const newest = (waits) => data.requests.filter((r) => requested(r) === waits).sort((a, b) => b.id - a.id)
    const waiting = newest(true)
    const decided = newest(false)
    const none = () => words('p', '', 'none')
    byId('count').textContent = `(${data.waiting})`
    byId('shop-count').textContent = `(${data.shops.length})`
    byId('waiting').replaceChildren(...(waiting.length ? waiting.map(requestRow) : [none()]))
    // "None." only once the server has no further page that could hold a decided request.
    byId('decided').replaceChildren(...(decided.length ? decided.map(requestRow) : data.nextBefore ? [] : [none()]))
    byId('shops').replaceChildren(...(data.shops.length ? data.shops.map(shopRow) : [none()]))
    for (const [name, rows] of [['waiting', waiting], ['decided', decided], ['shops', data.shops]]) byId(`head-${name}`).hidden = !rows.length
  }

  async function load() {
    const read = ++reads
    const result = await call('/api/shops').catch(() => null)
    if (!result || !result.ok) return say('list_failed')
    readBack(result.json.requests, read)
    say('')
    data = result.json
    render()
  }

  byId('lang').addEventListener('click', () => {
    language = language === 'en' ? 'km' : 'en'
    try { localStorage.setItem('lang', language) } catch (error) { /* private window */ }
    render()
  })
  for (const name of TABS) byId(`tab-${name}`).addEventListener('click', () => { tab = name; showTab() })
  const more = byId('more')
  more.addEventListener('click', async () => {
    if (more.disabled || busy) return
    more.disabled = true
    const shown = data
    const read = ++reads
    const result = await call(`/api/shops?before=${shown.nextBefore}`).catch(() => null)
    more.disabled = false
    if (!result || !result.ok) return say('list_failed')
    // Loaded afresh meanwhile, so this page belongs to the old list; or a decision is on its way and
    // drawing would replace its form.
    if (data !== shown || busy) return
    // A row decided elsewhere comes again in the other group: the newer copy replaces the older.
    const rows = new Map([...shown.requests, ...result.json.requests].map((r) => [r.id, r]))
    data = { ...result.json, requests: [...rows.values()] }
    readBack(result.json.requests, read)
    if (messageKey === 'list_failed') say('')
    render()
  })

  // Keeps the session while the page is in use; an hour without use ends it.
  let touched = 0
  const touch = async () => {
    if (!token || Date.now() - touched < 5 * 60 * 1000) return
    touched = Date.now()
    await call('/api/session/touch', {}).catch(() => null)
  }
  for (const type of ['click', 'keydown']) document.addEventListener(type, touch)

  // The fixed words are in the chosen language before anything answers.
  render()
  // Only a 401 sends to sign-in, and call() does that. Without the plans no form can be used.
  ;(async () => {
    const me = await call('/api/me')
    if (me.status === 401) return
    if (!me.ok) return say('list_failed')
    token = me.json.token
    await touch()
    const draft = await call('/api/plans')
    if (draft.status === 401) return
    if (!draft.ok || !draft.json.plans) return say('list_failed')
    plans = draft.json.plans
    await load()
  })().catch(() => say('list_failed'))
})()
