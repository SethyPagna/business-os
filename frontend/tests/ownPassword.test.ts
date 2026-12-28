// The Users page and My Profile ask for the administrator's own password only when the Worker wants it, and send the same
// change again with it (components/users/ownPassword.ts). Before this, such a change was a plain refusal nobody could answer.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { ownPasswordRefusal, sendWithOwnPassword } from '../src/components/users/ownPassword.ts'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const tr = (key: string, fallback: string) => `${key}|${fallback}`
const refused = (code: string, status = 400) => Object.assign(new Error(code), { code, status })

// A person who types each of these in turn until one is accepted, and then presses Cancel.
function person(typed: string[], shown: string[]) {
  let asked = 0
  return { asked: () => asked, ask: async (attempt: (password: string) => Promise<string | null>) => {
    asked += 1
    for (const password of typed) {
      const refusal = await attempt(password)
      if (refusal === null) return true
      shown.push(refusal)
    }
    return false
  } }
}

// A change the Worker does not question is sent once, as it is, and nobody is asked.
{
  const sent: unknown[] = [], shown: string[] = [], who = person([], shown)
  assert.deepEqual(await sendWithOwnPassword(async (own) => { sent.push(own); return { success: true, id: 5 } }, who.ask, tr), { success: true, id: 5 })
  assert.deepEqual(sent, [{}]); assert.equal(who.asked(), 0)
}

// The Worker wants the password: a wrong one is said in the dialog, the right one saves. Thrown and returned refusals are the same.
for (const returned of [false, true]) {
  const sent: unknown[] = [], shown: string[] = [], who = person(['wrong', 'right'], shown)
  const answer = (code: string) => { if (returned) return { success: false, code }; throw refused(code) }
  const result = await sendWithOwnPassword(async (own) => {
    sent.push(own.currentPassword)
    if (!own.currentPassword) return answer('current_password_required')
    return own.currentPassword === 'right' ? { success: true, code: null } : answer('incorrect_password')
  }, who.ask, tr)
  assert.deepEqual(result, { success: true, code: null })
  assert.deepEqual(sent, [undefined, 'wrong', 'right'])
  assert.deepEqual(shown, ['incorrect_password|The current password is not correct. No data was changed.'])
  assert.equal(who.asked(), 1, 'one question, answered twice')
}

// Closed without a password: null, and the change was not sent again.
{
  const sent: unknown[] = [], who = person([], [])
  assert.equal(await sendWithOwnPassword(async (own) => { sent.push(own); throw refused('current_password_required') }, who.ask, tr), null)
  assert.equal(sent.length, 1)
}

// Any other failure is the caller's, before and after the question, and it is not sent a third time.
await assert.rejects(sendWithOwnPassword(async () => { throw refused('last_admin_required', 409) }, person([], []).ask, tr), { code: 'last_admin_required' })
{
  let calls = 0
  await assert.rejects(sendWithOwnPassword(async (own) => { calls += 1; throw refused(own.currentPassword ? 'write_conflict' : 'current_password_required') }, person(['right'], []).ask, tr), { code: 'write_conflict' })
  assert.equal(calls, 2)
}
assert.equal(ownPasswordRefusal(refused('current_password_rate_limited', 429), tr), 'current_password_rate_limited|Too many tries. Wait 15 minutes.')
for (const other of [null, 'text', {}, { code: 5 }, refused('toString')]) assert.equal(ownPasswordRefusal(other, tr), null)

// Every request of these pages that the Worker can question goes through it, undo and redo included.
const users = read('../src/components/users/Users.tsx'), profile = read('../src/components/users/UserProfileModal.tsx')
for (const [name, text, calls] of [['updateUser', users, 3], ['createUser', users, 1], ['resetPassword', users, 1], ['updateRole', users, 3], ['createRole', users, 3], ['updateUserProfile', profile, 1]] as const) {
  const found = [...text.matchAll(new RegExp(`Api\\(\\)\\.${name}\\(`, 'g'))]
  assert.equal(found.length, calls, name)
  for (const match of found) {
    const before = text.slice(Math.max(0, match.index - 320), match.index), after = text.slice(match.index, match.index + 700)
    assert.ok(/withOwnPassword\(\(own\) =>/.test(before), `${name} is not sent through withOwnPassword`)
    assert.ok(/\.\.\.own\b/.test(after), `${name} drops the typed password`)
  }
}
for (const text of [users, profile]) assert.ok(text.includes('{ownPasswordDialog}'), 'the question is on the page')
const packs = { en: JSON.parse(read('../src/lang/en.json')), km: JSON.parse(read('../src/lang/km.json')) }
for (const key of ['own_password_title', 'own_password_message', 'own_password_forgot', 'own_password_not_entered', 'incorrect_password', 'current_password_required', 'current_password_rate_limited']) {
  assert.ok(packs.en[key], key); assert.match(packs.km[key], /[\u1780-\u17FF]/, key); assert.doesNotMatch(packs.km[key], /[A-Za-z]/, key)
}
console.log('PASS own password for administrator changes')
