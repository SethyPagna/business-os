// The sign-in page focuses the username box a moment after it opens. Someone already typing the password kept typing into the
// username box, in clear text.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'

const source = readFileSync(new URL('../src/components/auth/Login.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const end = source.indexOf('}, [otpRequired, showEmailReset, recoveryAccessToken])')
const start = source.lastIndexOf('useEffect(() => {', end)
assert.ok(start > 0 && end > start, 'the focus effect located')
const effect = ts.transpileModule(source.slice(start + 'useEffect(() => {'.length, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText

class Input {
  value = ''
  focus() { fake.document.activeElement = this }
}
const fake = { document: { activeElement: null as unknown } }

/** Opens the page, lets `before` happen, then lets the delayed focus run and types on. */
function open(before: (username: Input, password: Input) => void, otpRequired = false) {
  const username = new Input(), password = new Input(), otp = new Input()
  fake.document.activeElement = null
  let fire = () => {}
  new Function('setTimeout', 'clearTimeout', 'document', 'HTMLInputElement', 'otpRequired', 'otpRef', 'usernameRef', effect)(
    (run: () => void) => { fire = run; return 1 }, () => {}, fake.document, Input, otpRequired, { current: otp }, { current: username })
  before(username, password)
  fire()
  return { username, password, otp, focused: fake.document.activeElement }
}

{
  const page = open((_username, password) => { password.focus(); password.value = 'sec' })
  assert.equal(page.focused, page.password, 'the box being typed in keeps the focus')
}
{
  const page = open(() => {})
  assert.equal(page.focused, page.username, 'an untouched page still focuses the username box')
}
{
  const page = open(() => {}, true)
  assert.equal(page.focused, page.otp)
}
console.log('PASS the sign-in page does not take the focus from a box in use')
