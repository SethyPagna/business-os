'use strict'
// The live connection of a page (GET /ws, every change in the shop as it happens) was checked once, when it opened: whoever was
// switched off, signed out by an administrator or had their password changed went on hearing it for as long as the page stayed open.
// The real Worker with its real live hub: whoever ends a sign-in closes that person's connections, and a page that asks again is let
// in or told to sign in. Nobody else's page is touched.
// Run (from cloudflare/): node scripts/test-live-connection-ends-native.cjs
const { randomBytes } = require('node:crypto')
const { bootWorld, createReporter } = require('./harness/real_worker_world.cjs')

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function main() {
  const adminPassword = randomBytes(12).toString('base64url'), newPassword = randomBytes(12).toString('base64url')
  const world = await bootWorld({ adminPassword })
  const { check, finish } = createReporter()

  async function open(as, headers = {}, query = '') {
    const answer = await world.mf.dispatchFetch(`http://localhost/ws${query}`, { headers: { Upgrade: 'websocket', cookie: `bos_session=${world.tokens[as]}`, ...headers } })
    const page = { closed: null, heard: [] }
    const socket = answer.webSocket
    socket.addEventListener('close', (event) => { page.closed = event.code })
    socket.addEventListener('message', (event) => { const { type, channel } = JSON.parse(event.data); page.heard.push(channel || type) })
    socket.accept()
    page.end = () => { try { socket.close(1000) } catch { /* closed */ } }
    await wait(150)
    return page
  }
  const closed = async (page) => { for (let i = 0; i < 200 && page.closed == null; i += 1) await wait(50); return page.closed }
  let made = 0
  const person = async () => world.account(`till-${made += 1}`, { roleCode: 'live-test', permissions: { pos: true }, passwordHash: world.adminPasswordHash })
  const trust = async (user, status) => {
    await world.run("INSERT INTO trusted_devices (user_id, device_id, device_name, status) VALUES (?, ?, 'Test', ?)", user.id, `device-${user.id}`, status)
    await world.run('UPDATE user_sessions SET device_id = ? WHERE user_id = ?', `device-${user.id}`, user.id)
    return (await world.first('SELECT id FROM trusted_devices WHERE user_id = ?', user.id)).id
  }

  const endings = {
    'the account is switched off': (user) => world.api('PUT', `/api/users/${user.id}`, { username: user.username, name: user.username, role_id: user.role, is_active: 0, currentPassword: adminPassword }),
    'an administrator sets a new password': (user) => world.api('POST', `/api/users/${user.id}/reset-password`, { newPassword, currentPassword: adminPassword }),
    'an administrator signs the person out everywhere': (user) => world.api('POST', '/api/auth/devices/sessions/revoke-user', { userId: user.id }),
    'an administrator ends that one sign-in': async (user) => world.api('POST', `/api/auth/devices/sessions/${(await world.first('SELECT id FROM user_sessions WHERE user_id = ?', user.id)).id}/revoke`, {}),
    'the device is refused': async (user) => world.api('POST', `/api/auth/devices/${await trust(user, 'pending')}/reject`, {}),
    'a trusted device is taken back': async (user) => world.api('POST', `/api/auth/devices/${await trust(user, 'approved')}/revoke`, {}),
    'the person signs out': (user) => world.api('POST', '/api/auth/logout', {}, { as: user.username }),
    'the shop device is unmarked': async (user) => {
      await world.run("INSERT INTO shop_devices (device_id, label) VALUES (?, 'Till')", `shop-${user.id}`)
      const { id } = await world.first('SELECT id FROM shop_devices WHERE device_id = ?', `shop-${user.id}`)
      await world.run('UPDATE user_sessions SET shop_device_id = ? WHERE user_id = ?', id, user.id)
      return world.api('POST', `/api/auth/devices/shop/${id}/unmark`, {})
    },
  }
  for (const [name, end] of Object.entries(endings)) {
    await check(`${name}: the page stops hearing the shop and must sign in`, async (t) => {
      const user = await person()
      user.role = (await world.first('SELECT role_id FROM users WHERE id = ?', user.id)).role_id
      const page = await open(user.username), neighbour = await open('admin')
      t.eq('the page is connected', [page.heard, page.closed], [['connected'], null])
      const answer = await end(user)
      t.eq(`the action worked ${answer.text.slice(0, 160)}`, answer.status, 200)
      t.eq('closed the normal way, so the page asks again', await closed(page), 1000)
      const again = await open(user.username)
      t.eq('asked again: sign in', await closed(again), 4001)
      if (name !== 'the shop device is unmarked') t.eq('the administrator goes on', neighbour.closed, null)
      const back = await open('admin')
      t.eq('and can always connect', [back.closed, back.heard[0]], [null, 'connected'])
      neighbour.end(); back.end()
    })
  }

  await check('changing your own password keeps this page: it asks again and is let in', async (t) => {
    const user = await person()
    const page = await open(user.username)
    const answer = await world.api('POST', `/api/users/${user.id}/change-password`, { currentPassword: adminPassword, newPassword }, { as: user.username })
    t.eq(`changed ${answer.text.slice(0, 160)}`, answer.status, 200)
    t.eq('closed', await closed(page), 1000)
    const again = await open(user.username)
    t.eq('let in', [again.closed, again.heard], [null, ['connected']])
    again.end()
  })

  await check('signing out on one device leaves the same account on another device alone', async (t) => {
    const user = await person()
    const here = await open(user.username)
    const token = world.tokens[user.username]
    await world.session(`${user.username}-other`, user.id)
    const there = await open(`${user.username}-other`)
    t.ok('two sign-ins', token !== world.tokens[`${user.username}-other`])
    await world.api('POST', '/api/auth/logout', {}, { as: user.username })
    t.eq('this device', await closed(here), 1000)
    t.eq('the other one', there.closed, null)
    there.end()
  })

  await check('whose connection it is cannot be chosen by the browser', async (t) => {
    const user = await person(), other = await person()
    const page = await open(user.username, {}, `?tag=user:${other.id}`)
    await world.api('POST', '/api/auth/devices/sessions/revoke-user', { userId: other.id })
    await wait(300)
    t.eq('the other person ending does not close it', page.closed, null)
    await world.api('POST', '/api/auth/devices/sessions/revoke-user', { userId: user.id })
    t.eq('their own does', await closed(page), 1000)
    const outside = await world.mf.dispatchFetch('http://localhost/end', { method: 'POST' })
    t.ok('nobody outside can end connections', outside.status !== 200, outside.status)
  })

  await check('a change in the shop still reaches every page', async (t) => {
    const first = await person(), second = await person()
    const pages = [await open(first.username), await open(second.username)]
    const answer = await world.api('POST', '/api/categories', { name: 'Live test' })
    t.ok('saved', answer.status < 300, [answer.status, answer.text.slice(0, 120)])
    await wait(400)
    for (const page of pages) { t.ok('heard', page.heard.includes('categories'), page.heard); page.end() }
  })

  finish('live connections end with the sign-in')
  await world.dispose()
}

main().catch((error) => { console.error(error); process.exit(1) })
