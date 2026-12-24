'use strict'
// The Shops page, and the Shops link of the home page. Wrapped so it can sit beside app.js.
;(() => {
  const TEXT = {
    en: {
      link: 'Shops', home: 'Home', waiting_title: 'Waiting requests', shops_title: 'Shops', more: 'Show more', none: 'None.',
      address: 'Address', plan: 'Plan', contact: 'Name', phone: 'Phone', day: 'Day', code: 'Six-digit code', note: 'Note',
      approve: 'Approve', refuse: 'Refuse', confirm: 'Confirm',
      approved: 'Approved. Not created yet.', creating: 'Being created.', live: 'Live.', disabled: 'Off.',
      address_taken: 'This address is taken.', address_rule: '3 to 30 letters, numbers or hyphens.', address_reserved: 'This address is reserved.',
      code_wrong: 'Wrong code.', code_required: 'Enter the code.', changed: 'This request changed. Reload.',
      too_long: 'Too long.', invalid_characters: 'Not allowed characters.', plan_unknown: 'Choose a plan.',
      too_many_attempts: 'Too many tries. Wait, then try again.', failed: 'It did not work. Try again.',
    },
    km: {
      link: 'ហាង', home: 'ទំព័រដើម', waiting_title: 'សំណើកំពុងរង់ចាំ', shops_title: 'ហាង', more: 'មើលទៀត', none: 'គ្មានទេ។',
      address: 'អាសយដ្ឋាន', plan: 'កញ្ចប់', contact: 'ឈ្មោះ', phone: 'ទូរស័ព្ទ', day: 'ថ្ងៃ', code: 'លេខកូដ ៦ ខ្ទង់', note: 'កំណត់ចំណាំ',
      approve: 'យល់ព្រម', refuse: 'បដិសេធ', confirm: 'បញ្ជាក់',
      approved: 'បានយល់ព្រម។ មិនទាន់បង្កើត។', creating: 'កំពុងបង្កើត។', live: 'កំពុងដំណើរការ។', disabled: 'បានបិទ។',
      address_taken: 'អាសយដ្ឋាននេះមានគេប្រើហើយ។', address_rule: 'អក្សរ លេខ ឬសញ្ញា - ពី ៣ ដល់ ៣០ តួ។', address_reserved: 'អាសយដ្ឋាននេះបានបម្រុងទុក។',
      code_wrong: 'លេខកូដមិនត្រឹមត្រូវ។', code_required: 'បញ្ចូលលេខកូដ។', changed: 'សំណើនេះបានផ្លាស់ប្តូរ។ សូមផ្ទុកឡើងវិញ។',
      too_long: 'វែងពេក។', invalid_characters: 'មានតួអក្សរមិនអនុញ្ញាត។', plan_unknown: 'ជ្រើសកញ្ចប់។',
      too_many_attempts: 'ព្យាយាមច្រើនពេក។ រង់ចាំ រួចសាកម្ដងទៀត។', failed: 'មិនបានជោគជ័យ។ សូមសាកម្ដងទៀត។',
    },
  }
  const byId = (id) => document.getElementById(id)
  const stored = () => { try { return localStorage.getItem('lang') === 'km' ? 'km' : 'en' } catch (error) { return 'en' } }
  let language = stored()
  const word = (key) => TEXT[language][key] || TEXT[language].failed

  // On the home page app.js owns the language button; this only follows it.
  if (document.body.dataset.page !== 'shops') {
    const link = byId('shops-link')
    const name = () => { language = stored(); link.textContent = TEXT[language].link }
    name()
    byId('lang').addEventListener('click', name)
    return
  }

  let token = ''
  let data = { waiting: 0, requests: [], shops: [], nextBefore: null }
  let plans = []
  let open = null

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

  function field(form, name, label, control) {
    const wrap = make('label')
    const error = make('span', 'error')
    error.hidden = true
    control.name = name
    wrap.append(make('span', '', word(label)), control, error)
    form.append(wrap)
    form.errors[name] = error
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
      const code = field(form, 'code', 'code', make('input'))
      code.inputMode = 'numeric'
      code.maxLength = 6
      code.autocomplete = 'one-time-code'
    } else {
      field(form, 'note', 'note', make('input')).maxLength = 200
    }
    const problem = make('p', 'error')
    problem.hidden = true
    const confirm = make('button', '', word('confirm'))
    confirm.type = 'submit'
    form.append(problem, confirm)

    const show = (node, key) => { node.textContent = word(key); node.hidden = false }
    form.addEventListener('submit', async (event) => {
      event.preventDefault()
      confirm.disabled = true
      for (const node of [problem, ...Object.values(form.errors)]) node.hidden = true
      try {
        const sent = Object.fromEntries(new FormData(form))
        const path = `/api/shop-requests/${request.id}/${kind}`
        const result = kind === 'approve'
          ? await call(path, { revision: request.revision, address: sent.address, plan: sent.plan },
            // Khmer digits are digits too.
            sent.code.replace(/\s/g, '').replace(/[០-៩]/g, (d) => String(d.charCodeAt(0) - 0x17e0)))
          : await call(path, { revision: request.revision, note: sent.note })
        if (result.ok) {
          open = null
          return await load()
        }
        const fields = result.json.fields
        if (fields) for (const [name, reason] of Object.entries(fields)) show(form.errors[name] || problem, reason)
        else if (result.json.code === 'address_taken') show(form.errors.address, 'address_taken')
        else if (result.json.code === 'code_wrong' || result.json.code === 'code_required') {
          form.elements.code.value = ''
          show(form.errors.code, result.json.code)
        } else show(problem, result.json.code)
      } catch (error) {
        show(problem, 'failed')
      }
      confirm.disabled = false
    })
    return form
  }

  function requestRow(request) {
    const row = make('div', 'request')
    row.append(
      make('strong', '', request.shop_name),
      fact('address', `${request.address}.khshop.workers.dev`),
      fact('plan', planName(request.plan)),
      fact('contact', request.contact_name),
      fact('phone', request.phone),
      fact('day', day(request.created_at)),
    )
    const buttons = make('div', 'pair')
    for (const kind of ['approve', 'refuse']) {
      const button = make('button', '', word(kind))
      button.type = 'button'
      button.addEventListener('click', () => {
        open = open && open.id === request.id && open.kind === kind ? null : { id: request.id, kind }
        render()
      })
      buttons.append(button)
    }
    row.append(buttons)
    if (open && open.id === request.id) row.append(decisionForm(request, open.kind))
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
    const waiting = data.requests.filter((r) => r.state === 'requested')
    byId('count').textContent = `(${data.waiting})`
    byId('waiting').replaceChildren(...(waiting.length ? waiting.map(requestRow) : [make('p', '', word('none'))]))
    byId('more').hidden = !data.nextBefore || waiting.length >= data.waiting
    byId('shops').replaceChildren(...data.shops.map(shopRow))
  }

  async function load() {
    const result = await call('/api/shops')
    if (!result.ok) {
      byId('message').textContent = word('failed')
      return
    }
    byId('message').textContent = ''
    data = result.json
    render()
  }

  byId('lang').addEventListener('click', () => {
    language = language === 'en' ? 'km' : 'en'
    try { localStorage.setItem('lang', language) } catch (error) { /* private window */ }
    render()
  })
  byId('more').addEventListener('click', async () => {
    const result = await call(`/api/shops?before=${data.nextBefore}`)
    if (!result.ok) return
    data = { ...result.json, requests: [...data.requests, ...result.json.requests] }
    render()
  })

  // Keeps the session while the page is in use; an hour without use ends it.
  let touched = 0
  const touch = async () => {
    if (!token || Date.now() - touched < 5 * 60 * 1000) return
    touched = Date.now()
    await call('/api/session/touch', {})
  }
  for (const type of ['click', 'keydown']) document.addEventListener(type, touch)

  ;(async () => {
    const me = await call('/api/me')
    if (!me.ok) return location.replace('/signin')
    token = me.json.token
    await touch()
    const draft = await call('/api/plans')
    plans = draft.json.plans || []
    await load()
  })()
})()
