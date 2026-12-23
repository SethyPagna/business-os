'use strict'
const TEXT = {
  en: {
    signin_title: 'Sign in', username: 'User name', password: 'Password', code: 'Six-digit code', recovery: 'Recovery code',
    use_recovery: 'Use a recovery code', use_code: 'Use the six-digit code', setup_title: 'Make your account',
    setup_code: 'Setup code from Cloudflare', new_password: 'Password (10 characters or more)', next: 'Next',
    add_key: 'Add this key to your authenticator app.', open_app: 'Open the authenticator app', finish: 'Finish',
    save_codes: 'Save these recovery codes now. They are shown only once. Each works one time.',
    next_code: 'To sign in, wait for the next code in your app.', signed_in_as: 'Signed in as', signout: 'Sign out',
    signout_all: 'Sign out everywhere', failed_tries: 'Wrong sign-in tries since your last sign-in:',
    signin_failed: 'Wrong user name, password or code.', too_many_attempts: 'Too many tries. Wait, then try again.',
    setup_code_wrong: 'Wrong setup code.', code_wrong: 'Wrong code.', setup_expired: 'Time ran out. Start again.',
    username_invalid: 'User name: 3 or more letters or numbers, no spaces.', password_too_short: 'The password is too short.',
    password_edge_whitespace: 'The password cannot start or end with a space.', password_too_long: 'The password is too long.',
    password_known_leaked: 'This password is too easy to guess. Choose another.', failed: 'It did not work. Try again.',
  },
  km: {
    signin_title: 'ចូលគណនី', username: 'ឈ្មោះអ្នកប្រើ', password: 'ពាក្យសម្ងាត់', code: 'លេខកូដ ៦ ខ្ទង់', recovery: 'កូដសង្គ្រោះ',
    use_recovery: 'ប្រើកូដសង្គ្រោះ', use_code: 'ប្រើលេខកូដ ៦ ខ្ទង់', setup_title: 'បង្កើតគណនីរបស់អ្នក',
    setup_code: 'កូដរៀបចំពី Cloudflare', new_password: 'ពាក្យសម្ងាត់ (១០ តួ ឬច្រើនជាងនេះ)', next: 'បន្ទាប់',
    add_key: 'បញ្ចូលសោនេះទៅក្នុងកម្មវិធីផ្ទៀងផ្ទាត់របស់អ្នក។', open_app: 'បើកកម្មវិធីផ្ទៀងផ្ទាត់', finish: 'បញ្ចប់',
    save_codes: 'រក្សាទុកកូដសង្គ្រោះទាំងនេះឥឡូវនេះ។ វាបង្ហាញតែម្ដងគត់។ កូដនីមួយៗប្រើបានម្ដង។',
    next_code: 'ដើម្បីចូលគណនី សូមរង់ចាំលេខកូដបន្ទាប់ក្នុងកម្មវិធី។', signed_in_as: 'បានចូលជា', signout: 'ចាកចេញ',
    signout_all: 'ចាកចេញពីគ្រប់ឧបករណ៍', failed_tries: 'ការចូលខុស ចាប់ពីអ្នកចូលលើកមុន៖',
    signin_failed: 'ឈ្មោះអ្នកប្រើ ពាក្យសម្ងាត់ ឬលេខកូដមិនត្រឹមត្រូវ។', too_many_attempts: 'ព្យាយាមច្រើនពេក។ រង់ចាំ រួចសាកម្ដងទៀត។',
    setup_code_wrong: 'កូដរៀបចំមិនត្រឹមត្រូវ។', code_wrong: 'លេខកូដមិនត្រឹមត្រូវ។', setup_expired: 'ហួសពេលហើយ។ សូមចាប់ផ្ដើមម្ដងទៀត។',
    username_invalid: 'ឈ្មោះអ្នកប្រើ៖ អក្សរឡាតាំង ឬលេខ ៣ តួឡើងទៅ គ្មានដកឃ្លា។', password_too_short: 'ពាក្យសម្ងាត់ខ្លីពេក។',
    password_edge_whitespace: 'ពាក្យសម្ងាត់មិនអាចចាប់ផ្ដើម ឬបញ្ចប់ដោយដកឃ្លាទេ។', password_too_long: 'ពាក្យសម្ងាត់វែងពេក។',
    password_known_leaked: 'ពាក្យសម្ងាត់នេះងាយទាយពេក។ សូមជ្រើសពាក្យផ្សេង។', failed: 'មិនបានជោគជ័យ។ សូមសាកម្ដងទៀត។',
  },
}

let language = 'en'
let messageKey = ''
try { if (localStorage.getItem('lang') === 'km') language = 'km' } catch (error) { /* private window */ }
const byId = (id) => document.getElementById(id)

function draw() {
  document.documentElement.lang = language
  for (const node of document.querySelectorAll('[data-t]')) node.textContent = TEXT[language][node.dataset.t]
  byId('lang').textContent = language === 'en' ? 'ខ្មែរ' : 'English'
  byId('message').textContent = messageKey ? TEXT[language][messageKey] : ''
}
function say(key) {
  messageKey = key && !TEXT.en[key] ? 'failed' : key
  draw()
}
byId('lang').addEventListener('click', () => {
  language = language === 'en' ? 'km' : 'en'
  try { localStorage.setItem('lang', language) } catch (error) { /* private window */ }
  draw()
})

async function call(path, body, token) {
  const headers = {}
  if (body) headers['Content-Type'] = 'application/json'
  if (token) headers['X-Console-Token'] = token
  const response = await fetch(path, { method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined })
  const json = await response.json().catch(() => ({}))
  return { ok: response.ok, json }
}

function onSubmit(form, run) {
  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    const button = form.querySelector('button[type="submit"]')
    button.disabled = true
    say('')
    try { await run(Object.fromEntries(new FormData(form))) } catch (error) { say('failed') }
    button.disabled = false
  })
}

const pages = {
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
      draw()
    })
    onSubmit(form, async (fields) => {
      const body = { username: fields.username, password: fields.password }
      if (recovery) body.recoveryCode = fields.recoveryCode
      else body.code = fields.code.replace(/\s/g, '')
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
      const result = await call('/api/setup/confirm', { ...kept, code: fields.code.replace(/\s/g, '') })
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
    if (!me.ok) return location.replace('/signin')
    byId('who').textContent = me.json.username
    byId('tries-count').textContent = String(me.json.failedTries)
    byId('tries').hidden = !me.json.failedTries
    const token = me.json.token
    let touched = 0
    // Keeps the session while the page is in use; an hour without use ends it.
    const touch = async () => {
      if (Date.now() - touched < 5 * 60 * 1000) return
      touched = Date.now()
      const result = await call('/api/session/touch', {}, token)
      if (!result.ok) location.replace('/signin')
    }
    for (const type of ['click', 'keydown']) document.addEventListener(type, touch)
    await touch()
    for (const [id, path] of [['signout', '/api/signout'], ['signout-all', '/api/signout-all']]) {
      byId(id).addEventListener('click', async () => {
        const result = await call(path, {}, token)
        if (result.ok) location.replace('/signin')
        else say(result.json.code)
      })
    }
  },
}

draw()
pages[document.body.dataset.page]()
