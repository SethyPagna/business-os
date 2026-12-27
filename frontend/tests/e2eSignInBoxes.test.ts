// The browser suite's sign-in typed the password into the username box when Login.tsx's 150 ms autofocus landed between
// Playwright's focus and its typing, and then sent that. The Worker answered 401 and a later health check failed.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { typeCredentials, type LoginBox } from '../e2e/support/credentials.ts'

/** A form whose autofocus fires during the n-th fill, between the focus and the typing. */
function form(stealDuringFill: number) {
  const values = { username: '', password: '' }
  let focus: 'username' | 'password' | '' = ''
  let fills = 0
  const box = (name: 'username' | 'password'): LoginBox => ({
    fill: async (value) => {
      focus = name
      fills += 1
      if (fills === stealDuringFill) { focus = 'username'; values.username += value; return }
      values[focus] = value
    },
    inputValue: async () => values[name],
    focused: async () => focus === name,
  })
  return { values, username: box('username'), password: box('password') }
}
const wanted = { username: 'cashier_a', password: 'synthetic-only' }
const quick = { focusMs: 0, attempts: 5 }

// Control: one box at a time, each checked after its own fill, leaves a wrong username to be sent.
{
  const { values, username, password } = form(2)
  for (const [box, value] of [[username, wanted.username], [password, wanted.password]] as const) {
    while ((await box.inputValue()) !== value) await box.fill(value)
  }
  assert.equal(values.username, 'cashier_asynthetic-only', 'the control reproduces the bad sign-in')
}

for (const steal of [0, 1, 2]) {
  const { values, username, password } = form(steal)
  assert.equal(await typeCredentials(username, password, wanted, quick), true)
  assert.deepEqual(values, wanted, `autofocus during fill ${steal}: each box holds its own value`)
}

const session = readFileSync(new URL('../e2e/support/session.ts', import.meta.url), 'utf8')
assert.equal((session.match(/await fillCredentials\(page, account\.username, password\)/g) || []).length, 2, 'both sign-in helpers type this way')

console.log('PASS the sign-in helper cannot send one box\'s value in the other')
