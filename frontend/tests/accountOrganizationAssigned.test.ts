import assert from 'node:assert/strict'
import fs from 'node:fs'

// An account made before the organisation was seeded is stored by the page with no organisation. Migration 0336 gives it one while the page is open.
// The page must still sign that account out (the Worker answers 409 signout_actor_changed for any other organisation), must treat it as the same
// account when it reconciles, and must carry its unsent drafts over to the new key.
const local = new Map<string, string>([['businessos_user', JSON.stringify({ id: 71, name: 'Old admin' })]])
const session = new Map<string, string>()
const store = (data: Map<string, string>) => ({
  getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => data.set(key, value), removeItem: (key: string) => data.delete(key),
  get length() { return data.size }, key: (index: number) => [...data.keys()][index] ?? null,
})
const events = new EventTarget()
let lockQueue = Promise.resolve()
const locks = { request: (_name: string, _options: unknown, action: () => unknown) => { const task = lockQueue.then(action); lockQueue = task.then(() => undefined, () => undefined); return task } }
Object.assign(globalThis, {
  window: { location: { origin: 'https://org.test', hostname: 'org.test', port: '', pathname: '/inventory' }, localStorage: store(local), sessionStorage: store(session), navigator: { locks },
    addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events), dispatchEvent: events.dispatchEvent.bind(events) },
  localStorage: store(local), sessionStorage: store(session),
})
const signout = await import('../src/api/unresolvedSignout.ts')
const http = await import('../src/api/http.ts')
const drafts = await import('../src/utils/workDrafts.ts')
const actor = await import('../src/utils/actorOrganization.ts')
http.setSyncServerUrl('https://org.test')

let passed = 0
const check = async (name: string, run: () => void | Promise<void>) => { await run(); passed++; console.log(`PASS ${name}`) }

await check('the organisation match: equal, or an account that had none and has one now; never another organisation, never the other way round', () => {
  const match = signout.signoutOrganizationMatches
  assert.equal(match(null, null), true)
  assert.equal(match(1, 1), true)
  assert.equal(match(null, 1), true)
  assert.equal(match(1, null), false, 'an account that lost its organisation is not the one signed in')
  assert.equal(match(1, 2), false)
  assert.equal(match(null, 0), false)
  assert.equal(match(null, undefined), false)
  assert.equal(match(null, '1'), false)
})

let ownerOrganization: number | null = 1
let logouts = 0
let signedIn = true
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  const path = String(url)
  if (path.endsWith('/api/sync/owner')) {
    if (!signedIn) return new Response(JSON.stringify({ error: 'Not authenticated', code: 'invalid_session' }), { status: 401 })
    return new Response(JSON.stringify({ owner: { actor_id: 71, organization_id: ownerOrganization, authority: 'https://org.test', runtime: 'cloudflare-workers', version: 1 } }))
  }
  if (path.endsWith('/api/auth/logout')) {
    logouts++
    assert.deepEqual(JSON.parse(String(init?.body)), { expected_actor_id: 71, expected_organization_id: null })
    signedIn = false
    return new Response(JSON.stringify({ ok: true }))
  }
  return new Response('{}', { status: 404 })
}) as typeof fetch

await check('a tab that stored the account with no organisation signs out after the migration gave it one (the sign-out would otherwise stay locked as "another account")', async () => {
  const intent = signout.beginUnresolvedSignout({ id: 71 })
  assert.equal(intent.organization_id, null)
  await http.recoverUnresolvedSignout(intent, true)
  assert.equal(logouts, 1)
  assert.equal(signout.readSignoutIntent()?.phase, 'confirmed')
  assert.equal(signout.signoutStatus(), 'signout-confirmed')
})

await check('another organisation, or an account that lost its organisation, still reads as a different account and sends no logout', async () => {
  local.delete(signout.SIGNOUT_INTENT_KEY)
  signout.acknowledgeConfirmedSignout(signout.readSignoutIntent()?.token ?? '')
  for (const [started, owner] of [[1, 2], [1, null]] as const) {
    local.delete(signout.SIGNOUT_INTENT_KEY)
    signedIn = true; ownerOrganization = owner; logouts = 0
    const intent = signout.beginUnresolvedSignout({ id: 71, organization_id: started })
    await assert.rejects(http.recoverUnresolvedSignout(intent, true), (error: any) => error.code === 'signout_actor_changed')
    assert.equal(logouts, 0, `started under ${started}, server says ${owner}: no logout is sent`)
    assert.equal(signout.signoutStatus(), 'signout-different-account')
  }
})

await check('the account reconciliation reads a stored account with no organisation as the same account once it has one, and no other change', () => {
  const same = actor.isSameReconciledActor
  assert.equal(same({ id: 71 }, { id: 71, organization_id: 1 }), true, 'none stored, one now: the same account')
  assert.equal(same({ id: 71, organization_id: 1 }, { id: 71, organization_id: 1 }), true)
  assert.equal(same({ id: 71, organization_id: 1 }, { id: 71 }), false, 'an organisation lost')
  assert.equal(same({ id: 71, organization_id: 1 }, { id: 71, organization_id: 2 }), false, 'one organisation for another')
  assert.equal(same({ id: 71 }, { id: 72, organization_id: 1 }), false, 'another account')
  assert.equal(same({ organization_id: 1 }, { id: 71, organization_id: 1 }), false, 'no stored account')
  assert.equal(same({ id: 71 }, undefined), false)
})

await check('the draft move runs only for the same account that gained its organisation', () => {
  const moves = actor.organizationNewlyAssigned
  assert.equal(moves({ id: 71 }, { id: 71, organization_id: 1 }), true)
  assert.equal(moves({ id: 71, organization_id: 1 }, { id: 71, organization_id: 1 }), false)
  assert.equal(moves({ id: 71, organization_id: 1 }, { id: 71, organization_id: 2 }), false)
  assert.equal(moves({ id: 71 }, { id: 72, organization_id: 1 }), false)
  assert.equal(moves({ id: 71 }, { id: 71 }), false)
  assert.equal(moves(null, { id: 71, organization_id: 1 }), false)
})

await check('AppContext uses both functions at the reconcile and the bootstrap', () => {
  const source = fs.readFileSync(new URL('../src/AppContext.tsx', import.meta.url), 'utf8')
  assert.ok(source.includes('isSameReconciledActor(user, nextUser)') && source.includes('organizationNewlyAssigned(storedBefore, nextUser)'))
})

await check('unsent drafts of an account that had no organisation move to its new key; nothing under the new key is overwritten; other accounts are untouched', () => {
  const keyFor = (organization: string | null, id: number, base: string) => {
    local.set('businessos_user', JSON.stringify({ id, ...(organization ? { organization_id: organization } : {}) }))
    return drafts.scopedWorkDraftKey(base)
  }
  const oldTask = keyFor(null, 71, 'count_task_9'), oldStock = keyFor(null, 71, 'fast_stockin'), otherAccount = keyFor(null, 72, 'fast_stockin')
  assert.match(decodeURIComponent(oldTask), /"default","71"/)
  const newStock = keyFor('1', 71, 'fast_stockin'), newTask = keyFor('1', 71, 'count_task_9')
  assert.notEqual(oldTask, newTask)
  for (const key of [oldTask, oldStock, otherAccount]) local.set(key, JSON.stringify({ at: 1, data: { key } }))
  local.set(newStock, JSON.stringify({ at: 2, data: { newer: true } }))
  assert.equal(drafts.readWorkDraft(newTask), null, 'before: the draft is not found under the new key')
  assert.equal(drafts.adoptOrganizationForWorkDrafts(71, 1), 1)
  assert.deepEqual((drafts.readWorkDraft(newTask)?.data as any)?.key, oldTask, 'after: the task draft is found under the new key')
  assert.equal(local.has(oldTask), false)
  assert.deepEqual(drafts.readWorkDraft(newStock)?.data, { newer: true }, 'a draft already under the new key stays')
  assert.equal(local.has(oldStock), true, 'the older copy is left, not merged')
  assert.equal(local.has(otherAccount), true, 'another account keeps its drafts')
  assert.equal(drafts.adoptOrganizationForWorkDrafts(71, 1), 0, 'a second run moves nothing')
  assert.equal(drafts.adoptOrganizationForWorkDrafts(71, null), 0)
})

console.log(`${passed} groups passed`)
