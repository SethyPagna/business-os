'use strict'
// The Shops page.
;(() => {
  const TEXT = {
    en: {
      home: 'Home', waiting_title: 'Waiting requests', decided_title: 'Decided', shops_title: 'Shops', more: 'Show more', none: 'None.',
      address: 'Address', plan: 'Plan', contact: 'Name', phone: 'Phone', day: 'Day', code: 'Six-digit code', note: 'Note',
      approve: 'Approve', refuse: 'Refuse', confirm: 'Confirm',
      approved: 'Approved. Not created yet.', creating: 'Being created.', live: 'Live.', disabled: 'Off.',
      address_taken: 'This address is taken.', address_rule: '3 to 30 of a-z, 0-9 and single hyphens. Starts with a letter, not ending in a hyphen.', address_reserved: 'This address is reserved.',
      code_wrong: 'Wrong code.', code_required: 'Enter the code.', changed: 'This request changed. Reload.',
      too_long: 'Too long.', invalid_characters: 'Not allowed characters.', plan_unknown: 'Choose a plan.',
      too_many_attempts: 'Too many tries. Wait, then try again.', failed: 'It did not work. Try again.', token_refused: 'Reload.',
      reference: 'Reference', request_approved: 'Approved', request_refused: 'Refused',
      unknown: 'Result unknown. Reload.', list_failed: 'List not loaded. Reload.',
    },
    km: {
      home: 'ទំព័រដើម', waiting_title: 'សំណើកំពុងរង់ចាំ', decided_title: 'បានសម្រេច', shops_title: 'ហាង', more: 'មើលទៀត', none: 'គ្មានទេ។',
      address: 'អាសយដ្ឋាន', plan: 'កញ្ចប់', contact: 'ឈ្មោះ', phone: 'ទូរស័ព្ទ', day: 'ថ្ងៃ', code: 'លេខកូដ ៦ ខ្ទង់', note: 'កំណត់ចំណាំ',
      approve: 'យល់ព្រម', refuse: 'បដិសេធ', confirm: 'បញ្ជាក់',
      approved: 'បានយល់ព្រម។ មិនទាន់បង្កើត។', creating: 'កំពុងបង្កើត។', live: 'កំពុងដំណើរការ។', disabled: 'បានបិទ។',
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
  const showDone = () => { byId('done').textContent = done ? `${word(`request_${done.state}`)}: ${done.name}` : '' }
  const say = (key) => {
    messageKey = key
    if (key) done = null
    showDone()
    const names = [...lost.values()].map((mark) => mark.name)
    byId('message').textContent = names.length ? `${names.join(', ')}: ${word('unknown')}` : key ? word(key) : ''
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

  const fact = (label, value) => {
    const line = make('p', 'fact')
    line.append(make('span', 'label', word(label)), make('span', '', value))
    return line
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
    caption.append(make('span', '', word(label)), control)
    wrap.append(caption, error)
    form.append(wrap)
    form.errors[name] = error
    form.first ||= control
    return control
  }

  function decisionForm(request, kind) {
    const form = make('form', 'decision')
    form.errors = {}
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
    code.maxLength = 6
    code.autocomplete = 'one-time-code'
    const problem = make('p', 'error')
    problem.hidden = true
    problem.setAttribute('role', 'alert')
    const confirm = make('button', '', word('confirm'))
    confirm.type = 'submit'
    form.append(problem, confirm)

    const show = (node, key) => { node.textContent = word(key); node.hidden = false }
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
      const sent = Object.fromEntries(new FormData(form))
      const body = kind === 'approve'
        ? { revision: request.revision, address: sent.address, plan: sent.plan }
        : { revision: request.revision, note: sent.note }
      // Khmer digits are digits too.
      const digits = sent.code.replace(/\s/g, '').replace(/[០-៩]/g, (d) => String(d.charCodeAt(0) - 0x17e0))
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
      if (fields) for (const [name, reason] of Object.entries(fields)) show(form.errors[name] || problem, reason)
      else if (result.json.code === 'address_taken') show(form.errors.address, 'address_taken')
      else if (result.json.code === 'code_wrong' || result.json.code === 'code_required') {
        form.elements.code.value = ''
        show(form.errors.code, result.json.code)
      } else show(problem, result.json.code)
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
    if (request.shop_name) row.append(make('strong', '', request.shop_name))
    if (!waits) row.append(make('p', 'fact', `${word(`request_${request.state}`)} ${day(request.decided_at)}`))
    row.append(
      fact('reference', request.reference),
      fact('address', `${request.address}.khshop.workers.dev`),
      fact('plan', planName(request.plan)),
    )
    if (request.contact_name) row.append(fact('contact', request.contact_name))
    if (request.phone) row.append(fact('phone', request.phone))
    if (request.decision_note) row.append(fact('note', request.decision_note))
    if (!waits) return row
    row.append(fact('day', day(request.created_at)))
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
    row.append(buttons)
    if (open && open.id === request.id && !lost.has(request.id)) row.append(drawn.form = decisionForm(request, open.kind))
    return row
  }

  function shopRow(shop) {
    const row = make('div', 'request')
    row.append(
      make('strong', '', shop.shop_name),
      fact('address', `${shop.address}.khshop.workers.dev`),
      fact('plan', planName(shop.plan)),
      make('p', 'fact', word(shop.state)),
    )
    return row
  }

  function render() {
    document.documentElement.lang = language
    for (const node of document.querySelectorAll('[data-shops]')) node.textContent = word(node.dataset.shops)
    byId('lang').textContent = language === 'en' ? 'ខ្មែរ' : 'English'
    say(messageKey)
    if (!data) return
    const newest = (waits) => data.requests.filter((r) => (r.state === 'requested') === waits).sort((a, b) => b.id - a.id)
    const waiting = newest(true)
    byId('count').textContent = `(${data.waiting})`
    const decided = newest(false)
    byId('waiting').replaceChildren(
      ...(waiting.length ? waiting.map(requestRow) : [make('p', '', word('none'))]),
      ...(decided.length ? [make('h2', '', word('decided_title')), ...decided.map(requestRow)] : []),
    )
    byId('more').hidden = !data.nextBefore
    byId('shops').replaceChildren(...data.shops.map(shopRow))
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
