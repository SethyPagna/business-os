'use strict'
const TEXT = {
  en: {
    signin_title: 'Sign in', username: 'User name', password: 'Password', code: 'Six-digit code', recovery: 'Recovery code',
    use_recovery: 'Use a recovery code', use_code: 'Use the six-digit code', setup_title: 'Make your account',
    setup_code: 'Setup code from Cloudflare', new_password: 'Password (14 characters or more)', next: 'Next',
    add_key: 'Add this key to your authenticator app.', open_app: 'Open the authenticator app', finish: 'Finish',
    save_codes: 'Save these recovery codes now. They are shown only once. Each works one time.',
    next_code: 'To sign in, wait for the next code in your app.', signed_in_as: 'Signed in as', signout: 'Sign out',
    signout_all: 'Sign out everywhere', failed_tries: 'Wrong sign-in tries since your last sign-in:',
    signin_failed: 'Wrong user name, password or code.', too_many_attempts: 'Too many tries. Wait, then try again.',
    setup_code_wrong: 'Wrong setup code.', code_wrong: 'Wrong code.', setup_expired: 'Time ran out. Start again.',
    username_invalid: 'User name: 3 or more letters or numbers, no spaces.', password_too_short: 'The password is too short.',
    password_edge_whitespace: 'The password cannot start or end with a space.', password_too_long: 'The password is too long.',
    password_known_leaked: 'This password is too easy to guess. Choose another.', failed: 'It did not work. Try again.',
    home: 'Home', plans_link: 'Edit plans', shops_link: 'Shops', plans_title: 'Plans', draft_note: 'Draft. Shops do not see it yet.',
    from_plan: 'Starts from plan', limits_title: 'Limits', limits_note: 'Empty = no limit.', coming: 'Coming', partly: 'Partly',
    loading: 'Loading...', field_empty: 'Empty.', six_digits: 'Six digits.',
    only_tells: 'Warns only', fill_up: 'Fill from Basic upward.', in_every: 'In every plan',
    setup_closed: 'Setup is closed. Make a new setup code in Cloudflare.', saved: 'Saved.', draft_changed: 'Changed in another window. Loaded again.',
    change_refused: 'This change is not allowed.', limit_min: 'Must be 1 or more.', limit_order: 'A higher plan cannot have less.',
    limit_whole: 'Numbers only.', limit_big: 'The number is too large.', needs: 'Another feature must be in the same plan:', base: 'This is in every plan.',
    needs_choice: 'Needs a new choice', signed_out: 'Signed out. Sign in, then save again.', save: 'Save',
  },
  km: {
    signin_title: 'ចូលគណនី', username: 'ឈ្មោះអ្នកប្រើ', password: 'ពាក្យសម្ងាត់', code: 'លេខកូដ ៦ ខ្ទង់', recovery: 'កូដសង្គ្រោះ',
    use_recovery: 'ប្រើកូដសង្គ្រោះ', use_code: 'ប្រើលេខកូដ ៦ ខ្ទង់', setup_title: 'បង្កើតគណនីរបស់អ្នក',
    setup_code: 'កូដរៀបចំពី Cloudflare', new_password: 'ពាក្យសម្ងាត់ (១៤ តួ ឬច្រើនជាងនេះ)', next: 'បន្ទាប់',
    add_key: 'បញ្ចូលសោនេះទៅក្នុងកម្មវិធីផ្ទៀងផ្ទាត់របស់អ្នក។', open_app: 'បើកកម្មវិធីផ្ទៀងផ្ទាត់', finish: 'បញ្ចប់',
    save_codes: 'រក្សាទុកកូដសង្គ្រោះទាំងនេះឥឡូវនេះ។ វាបង្ហាញតែម្ដងគត់។ កូដនីមួយៗប្រើបានម្ដង។',
    next_code: 'ដើម្បីចូលគណនី សូមរង់ចាំលេខកូដបន្ទាប់ក្នុងកម្មវិធី។', signed_in_as: 'បានចូលជា', signout: 'ចាកចេញ',
    signout_all: 'ចាកចេញពីគ្រប់ឧបករណ៍', failed_tries: 'ការចូលខុស ចាប់ពីអ្នកចូលលើកមុន៖',
    signin_failed: 'ឈ្មោះអ្នកប្រើ ពាក្យសម្ងាត់ ឬលេខកូដមិនត្រឹមត្រូវ។', too_many_attempts: 'ព្យាយាមច្រើនពេក។ រង់ចាំ រួចសាកម្ដងទៀត។',
    setup_code_wrong: 'កូដរៀបចំមិនត្រឹមត្រូវ។', code_wrong: 'លេខកូដមិនត្រឹមត្រូវ។', setup_expired: 'ហួសពេលហើយ។ សូមចាប់ផ្ដើមម្ដងទៀត។',
    username_invalid: 'ឈ្មោះអ្នកប្រើ៖ អក្សរឡាតាំង ឬលេខ ៣ តួឡើងទៅ គ្មានដកឃ្លា។', password_too_short: 'ពាក្យសម្ងាត់ខ្លីពេក។',
    password_edge_whitespace: 'ពាក្យសម្ងាត់មិនអាចចាប់ផ្ដើម ឬបញ្ចប់ដោយដកឃ្លាទេ។', password_too_long: 'ពាក្យសម្ងាត់វែងពេក។',
    password_known_leaked: 'ពាក្យសម្ងាត់នេះងាយទាយពេក។ សូមជ្រើសពាក្យផ្សេង។', failed: 'មិនបានជោគជ័យ។ សូមសាកម្ដងទៀត។',
    home: 'ទំព័រដើម', plans_link: 'កែកញ្ចប់', shops_link: 'ហាង', plans_title: 'កញ្ចប់', draft_note: 'សេចក្ដីព្រាង។ ហាងមិនទាន់ឃើញទេ។',
    from_plan: 'ចាប់ពីកញ្ចប់', limits_title: 'ចំនួនកំណត់', limits_note: 'ទទេ = គ្មានកំណត់។', coming: 'ឆាប់ៗ', partly: 'មួយផ្នែក',
    loading: 'កំពុងផ្ទុក...', field_empty: 'ទទេ។', six_digits: 'ត្រូវមាន ៦ ខ្ទង់។',
    only_tells: 'គ្រាន់តែព្រមាន', fill_up: 'បំពេញចាប់ពី Basic ឡើងទៅ។', in_every: 'មាននៅគ្រប់កញ្ចប់',
    setup_closed: 'ការរៀបចំបានបិទ។ សូមបង្កើតកូដរៀបចំថ្មីក្នុង Cloudflare។', saved: 'បានរក្សាទុក។', draft_changed: 'បានកែក្នុងផ្ទាំងផ្សេង។ បានផ្ទុកម្ដងទៀត។',
    change_refused: 'មិនអនុញ្ញាតឱ្យកែបែបនេះទេ។', limit_min: 'ត្រូវតែ ១ ឬច្រើនជាង។', limit_order: 'កញ្ចប់ខ្ពស់ជាង មិនអាចមានតិចជាងទេ។',
    limit_whole: 'បញ្ចូលតែលេខប៉ុណ្ណោះ។', limit_big: 'លេខធំពេក។', needs: 'មុខងារមួយទៀតត្រូវនៅក្នុងកញ្ចប់ដូចគ្នា៖', base: 'មាននៅគ្រប់កញ្ចប់។',
    needs_choice: 'ត្រូវជ្រើសរើសម្ដងទៀត', signed_out: 'បានចាកចេញ។ សូមចូលគណនី រួចរក្សាទុកម្ដងទៀត។', save: 'រក្សាទុក',
  },
}

let language = 'en'
let messageKey = ''
let messageAbout = () => ''
let messageActions = () => []
let redraw = () => {}
try { if (localStorage.getItem('lang') === 'km') language = 'km' } catch (error) { /* private window */ }
const byId = (id) => document.getElementById(id)

function draw() {
  document.documentElement.lang = language
  for (const node of document.querySelectorAll('[data-t]')) writeText(node, TEXT[language][node.dataset.t])
  byId('lang').textContent = language === 'en' ? 'ខ្មែរ' : 'English'
  const about = messageKey ? messageAbout() : ''
  if (messageKey) writeText(byId('message'), TEXT[language][messageKey], '', about ? ` ${about}` : '')
  else byId('message').textContent = ''
  byId('message').append(...messageActions())
  byId('message').className = messageKey === 'saved' ? 'ok' : ''
}
function say(key, about = () => '', actions = () => []) {
  messageKey = key && !TEXT.en[key] ? 'failed' : key
  messageAbout = about
  messageActions = actions
  draw()
}
byId('lang').addEventListener('click', () => {
  language = language === 'en' ? 'km' : 'en'
  try { localStorage.setItem('lang', language) } catch (error) { /* private window */ }
  draw()
  redraw()
})

async function call(path, body, token) {
  const headers = {}
  if (body) headers['Content-Type'] = 'application/json'
  if (token) headers['X-Console-Token'] = token
  const response = await fetch(path, { method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined })
  const json = await response.json().catch(() => ({}))
  return { ok: response.ok, status: response.status, json }
}

// Keeps the session while the page is in use; an hour without use ends it.
async function keepSignedIn(token, signedOut = () => location.replace('/signin')) {
  let touched = 0
  const touch = async () => {
    if (Date.now() - touched < 5 * 60 * 1000) return
    touched = Date.now()
    // A lost connection must not stop the page; the next press asks again.
    const result = await call('/api/session/touch', {}, token()).catch(() => null)
    if (!result) touched = 0
    else if (result.status === 401) signedOut()
  }
  for (const type of ['click', 'keydown']) document.addEventListener(type, touch)
  await touch()
}

function make(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) writeText(node, text)
  return node
}

// Words under a box and its red rectangle; an empty key takes both away.
function mark(input, key) {
  const error = byId(`error-${input.name}`)
  if (key) {
    input.setAttribute('aria-invalid', 'true')
    error.dataset.t = key
    writeText(error, TEXT[language][key])
  } else {
    input.removeAttribute('aria-invalid')
    delete error.dataset.t
    error.textContent = ''
  }
  error.hidden = !key
}

// The page says what is wrong in its own language, not the browser's. The focus goes to the first such box.
function boxesFilled(form) {
  let first = null
  for (const input of form.elements) {
    if (!input.name) continue
    const value = input.name === 'password' ? input.value : input.value.trim()
    const key = !input.required ? ''
      : !value ? 'field_empty'
        : input.name === 'code' && !/^\d{6}$/.test(plainDigits(value.replace(/\s/g, ''))) ? 'six_digits' : ''
    mark(input, key)
    if (key) first ||= input
  }
  first?.focus()
  return !first
}

function onSubmit(form, run) {
  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    say('')
    if (!boxesFilled(form)) return
    const button = form.querySelector('button[type="submit"]')
    button.disabled = true
    try { await run(Object.fromEntries(new FormData(form))) } catch (error) { say('failed') }
    button.disabled = false
  })
}

const pages = {
  // Only words, and the language button.
  closed() {},

  signin() {
    const form = byId('signin')
    let recovery = false
    byId('use-recovery').addEventListener('click', (event) => {
      recovery = !recovery
      byId('code-field').hidden = recovery
      byId('recovery-field').hidden = !recovery
      form.code.required = !recovery
      form.recoveryCode.required = recovery
      event.target.dataset.t = recovery ? 'use_code' : 'use_recovery'
      mark(recovery ? form.code : form.recoveryCode, '')
      draw()
    })
    onSubmit(form, async (fields) => {
      const body = { username: fields.username, password: fields.password }
      if (recovery) body.recoveryCode = fields.recoveryCode
      else body.code = plainDigits(fields.code.replace(/\s/g, ''))
      const result = await call('/api/signin', body)
      form.code.value = ''
      if (result.ok) location.replace('/home')
      else say(result.json.code)
    })
  },

  setup() {
    let kept = null
    onSubmit(byId('start'), async (fields) => {
      const result = await call('/api/setup/start', fields)
      if (!result.ok) return say(result.json.code)
      kept = { setupCode: fields.setupCode, pending: result.json.pending }
      byId('secret').textContent = result.json.secret.match(/.{1,4}/g).join(' ')
      byId('otpauth').href = result.json.otpauthUrl
      byId('start').hidden = true
      byId('start').reset()
      byId('confirm').hidden = false
    })
    onSubmit(byId('confirm'), async (fields) => {
      const result = await call('/api/setup/confirm', { ...kept, code: plainDigits(fields.code.replace(/\s/g, '')) })
      if (!result.ok) return say(result.json.code)
      kept = null
      for (const code of result.json.recoveryCodes) {
        const item = document.createElement('li')
        const text = document.createElement('code')
        text.textContent = code
        item.append(text)
        byId('codes').append(item)
      }
      byId('secret').textContent = ''
      byId('otpauth').removeAttribute('href')
      byId('confirm').hidden = true
      byId('done').hidden = false
    })
  },

  async home() {
    const me = await call('/api/me')
    if (me.status === 401) return location.replace('/signin')
    if (!me.ok) return say('failed')
    byId('who').textContent = me.json.username
    byId('tries-count').textContent = String(me.json.failedTries)
    byId('tries').hidden = !me.json.failedTries
    const token = me.json.token
    await keepSignedIn(() => token)
    for (const [id, path] of [['signout', '/api/signout'], ['signout-all', '/api/signout-all']]) {
      byId(id).addEventListener('click', async () => {
        const result = await call(path, {}, token).catch(() => null)
        if (result?.ok) location.replace('/signin')
        else say(result?.json.code || 'failed')
      })
    }
  },

  async plans() {
    const loaded = () => { byId('loading').hidden = true }
    const me = await call('/api/me').catch(() => ({}))
    if (me.status === 401) return location.replace('/signin')
    if (!me.ok) { loaded(); return say('failed') }
    let token = me.json.token
    // Changes not saved because the session ended: they stay on screen until saved.
    const unsaved = new Map()
    const signInAgain = () => {
      const link = make('a', '', TEXT[language].signin_title)
      link.href = '/signin'
      link.target = '_blank'
      const again = make('button', '', TEXT[language].save)
      again.type = 'button'
      again.addEventListener('click', () => {
        say('')
        for (const [id, change] of [...unsaved]) save(id, change)
      })
      return [' ', link, ' ', again]
    }
    const signedOut = () => say('signed_out', () => '', signInAgain)
    await keepSignedIn(() => token, signedOut)
    let data = null
    // One save at a time, each from the revision the one before it returned.
    let queue = Promise.resolve()
    const word = (text) => text[language]
    const planName = (key) => word(data.plans.find((p) => p.key === key).name)
    const featureName = (key) => word(([...data.features, ...data.limits].find((f) => f.key === key) || { label: { en: key, km: key } }).label)

    // A name is one line; pressing it shows all of it.
    const nameButton = (text) => {
      const button = make('button', 'name', text)
      button.type = 'button'
      button.title = text
      button.addEventListener('click', () => button.classList.toggle('open'))
      return button
    }
    const tag = (row, key) => { if (key) row.append(make('small', 'tag', TEXT[language][key])) }

    const problemText = (problem) => () => [
      problem.key && featureName(problem.key),
      problem.other && `+ ${featureName(problem.other)}`,
      problem.plan && `(${planName(problem.plan)})`,
    ].filter(Boolean).join(' ')

    // Each control, by the row it edits, and the number of its newest edit: only the newest one's answer
    // may set the control, and it sets it to what is stored.
    const shows = new Map()
    const edits = new Map()
    let reloads = 0
    // Boxes typed in and not sent yet, which no answer may write over, and the value each is waiting on.
    const typing = new Set()
    const sent = new Map()
    const save = (id, change) => {
      const edit = (edits.get(id) || 0) + 1
      edits.set(id, edit)
      sent.set(id, change.value)
      const seen = reloads
      const showStored = () => {
        if (edits.get(id) !== edit) return
        sent.delete(id)
        if (!typing.has(id)) shows.get(id)()
      }
      queue = queue.then(async () => {
        // Waiting edits of a draft that was since reloaded would overwrite the other window's values.
        if (seen !== reloads) return
        const post = () => call('/api/plans/draft', { revision: data.revision, changes: [change] }, token)
        let result = await post()
        if (result.status === 401 || result.json.code === 'token_refused') {
          // Signed in again in another tab: this page needs the new session's token.
          const again = await call('/api/me')
          if (again.ok) token = again.json.token
          result = again.ok ? await post() : again
        }
        if (result.ok) {
          unsaved.delete(id)
          data = result.json
          showStored()
          return say('saved')
        }
        if (result.status === 401) {
          unsaved.set(id, change)
          showStored()
          return signedOut()
        }
        unsaved.delete(id)
        if (result.status === 409) {
          reloads += 1
          sent.clear()
          if (await load()) say('draft_changed')
          return
        }
        showStored()
        const problem = result.json.problem
        if (!problem) return say(result.json.code)
        say(TEXT.en[problem.reason] ? problem.reason : 'change_refused', problemText(problem))
      }).catch(() => { showStored(); say('failed') })
    }

    const featureRow = (feature) => {
      const row = make('div', 'row')
      row.append(nameButton(word(feature.label)))
      tag(row, feature.status === 'planned' ? 'coming' : feature.status === 'partly' ? 'partly' : '')
      // Why this one cannot be moved.
      tag(row, feature.kind === 'base' ? 'in_every' : '')
      const select = make('select')
      select.setAttribute('aria-label', word(feature.label))
      for (const plan of data.plans) {
        const option = make('option', '', word(plan.name))
        option.value = plan.key
        select.append(option)
      }
      const id = `feature.${feature.key}.from`
      // A refused choice shows no plan until one is picked again.
      const none = make('option', '', '—')
      none.value = ''
      select.append(none)
      const mark = make('small', 'tag warn', TEXT[language].needs_choice)
      shows.set(id, () => {
        const stale = data.stale.includes(id)
        mark.hidden = none.hidden = !stale
        select.value = unsaved.get(id)?.from ?? (stale ? '' : data.features.find((f) => f.key === feature.key).from)
      })
      shows.get(id)()
      select.disabled = feature.kind === 'base'
      select.addEventListener('change', () => save(id, { kind: 'feature', key: feature.key, from: select.value }))
      row.append(mark, select)
      return row
    }

    const limitRow = (limit) => {
      const box = make('div', 'limit')
      const head = make('div', 'row')
      head.append(nameButton(word(limit.label) + (limit.unit === 'mb' ? ' (MB)' : '')))
      tag(head, limit.mode === 'tell' ? 'only_tells' : '')
      const mark = make('small', 'tag warn', TEXT[language].needs_choice)
      const marks = () => { mark.hidden = !data.stale.some((id) => id.startsWith(`limit.${limit.key}.`)) }
      marks()
      head.append(mark)
      const cells = make('div', 'cells')
      for (const plan of data.plans) {
        const cell = make('label')
        cell.append(make('span', '', word(plan.name)))
        const input = make('input')
        input.inputMode = 'numeric'
        // Room for a too long number, so it is answered rather than silently cut.
        input.maxLength = 16
        input.setAttribute('aria-label', `${word(limit.label)}, ${word(plan.name)}`)
        const id = `limit.${limit.key}.${plan.key}`
        shows.set(id, () => {
          const kept = unsaved.get(id)
          input.value = (kept ? kept.value : data.limits.find((l) => l.key === limit.key).values[plan.key]) ?? ''
          input.className = data.stale.includes(id) ? 'stale' : ''
          marks()
        })
        shows.get(id)()
        // Saved after a short pause in typing, and at once on leaving the box: one call per value.
        let timer
        const commit = (leaving) => {
          clearTimeout(timer)
          const resend = unsaved.has(id) && !sent.has(id)
          if (!typing.has(id) && !resend) return
          // Khmer digits are digits too.
          const typed = plainDigits(input.value.trim())
          // The server takes plain whole numbers up to a thousand million; no grouping marks.
          const wrong = !/^\d*$/.test(typed) ? 'limit_whole' : Number(typed) > 1e9 ? 'limit_big' : ''
          if (wrong) {
            // Half typed may still become a number; say so only once the box is left.
            if (!leaving) return
            typing.delete(id)
            shows.get(id)()
            return say(wrong)
          }
          typing.delete(id)
          const value = typed === '' ? null : Number(typed)
          const waiting = sent.has(id) ? sent.get(id) : data.limits.find((l) => l.key === limit.key).values[plan.key] ?? null
          if (value === waiting && !resend && !data.stale.includes(id)) {
            if (!sent.has(id)) shows.get(id)()
            return
          }
          save(id, { kind: 'limit', key: limit.key, plan: plan.key, value })
        }
        input.addEventListener('input', () => {
          typing.add(id)
          clearTimeout(timer)
          timer = setTimeout(() => commit(false), 600)
        })
        input.addEventListener('change', () => commit(true))
        input.addEventListener('blur', () => commit(true))
        cell.append(input)
        cells.append(cell)
      }
      box.append(head, cells)
      return box
    }

    const render = () => {
      const features = make('section')
      features.append(make('h2', '', TEXT[language].from_plan))
      for (const group of data.groups) {
        const inGroup = data.features.filter((f) => f.group === group.key)
        if (!inGroup.length) continue
        const rows = make('div', 'rows')
        rows.append(...inGroup.map(featureRow))
        features.append(make('h3', '', word(group.label)), rows)
      }
      const limits = make('section')
      limits.append(make('h2', '', TEXT[language].limits_title), make('p', 'note', TEXT[language].limits_note),
        make('p', 'note', TEXT[language].fill_up), ...data.limits.map(limitRow))
      byId('editor').replaceChildren(features, limits)
    }
    const load = async () => {
      const result = await call('/api/plans').catch(() => ({}))
      loaded()
      if (result.status === 401) return location.replace('/signin')
      if (!result.ok) return say('failed')
      data = result.json
      render()
      return true
    }
    redraw = () => { if (data) render() }
    await load()
  },
}

draw()
pages[document.body.dataset.page]()
