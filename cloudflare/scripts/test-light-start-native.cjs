'use strict'
// The Worker as Cloudflare starts it (src/entry.ts), in the real runtime. Each case begins with a fresh copy, so that what it asks for is the
// first thing that copy does: a page, a live connection, a timed job, a queue message, an upload session, and many requests at once with the first
// one given up while the app is still being loaded.
//
// Run (from cloudflare/): node scripts/test-light-start-native.cjs
const { randomBytes } = require('node:crypto')
const { bootWorld, createReporter } = require('./harness/real_worker_world.cjs')

const PAGE = '<!doctype html><html lang="en"><head><title>Shop</title><link rel="manifest" href="/portal-manifest.json"><meta name="apple-mobile-web-app-title" content="Shop"></head><body><script>var kept = "/portal-manifest.json"</script></body></html>'
// As Workers Assets answers with not_found_handling = "single-page-application": the page for every path that is no file.
const pages = async (request) => (new URL(request.url).pathname === '/assets/here.js'
  ? new Response('export default 1', { headers: { 'content-type': 'text/javascript', 'cache-control': 'public, max-age=31536000, immutable' } })
  : new Response(PAGE, { headers: { 'content-type': 'text/html; charset=utf-8', etag: '"page"' } }))
const wait = (ms) => new Promise((done) => setTimeout(done, ms))

async function main() {
  const world = await bootWorld({ adminPassword: randomBytes(12).toString('base64url'), staticAssets: pages })
  const { check, finish } = createReporter()
  const ask = async (address, init = {}) => {
    const response = await world.mf.dispatchFetch(address, { redirect: 'manual', headers: { accept: 'text/html' }, ...init })
    return { status: response.status, header: (name) => response.headers.get(name), text: await response.text() }
  }
  const signedIn = (extra = {}) => ({ headers: { cookie: `bos_session=${world.tokens.admin}` }, ...extra })
  const SHOP = 'https://leangbeauty.com', STAFF = 'https://admin.leangbeauty.com'
  try {
    await check('a page is the first thing: the staff host carries the admin name and icon, the shop host its own', async (t) => {
      await world.fresh()
      const staff = await ask(`${STAFF}/login`)
      t.eq('status', staff.status, 200)
      t.ok('the admin manifest in the link, and the script left alone', staff.text.includes('href="/manifest.json"') && staff.text.includes('var kept = "/portal-manifest.json"'), staff.text)
      t.ok('revalidated, never kept', String(staff.header('cache-control')).includes('must-revalidate'), staff.header('cache-control'))
      const shop = await ask(`${SHOP}/`)
      t.eq('the shop page as it is', shop.text, PAGE)
      for (const one of [staff, shop]) t.eq('security headers', [one.header('x-content-type-options'), one.header('x-frame-options'), one.header('referrer-policy')], ['nosniff', 'SAMEORIGIN', 'strict-origin-when-cross-origin'])
    })
    await check('files, robots, sitemap, health, HEAD and a deleted build file', async (t) => {
      await world.fresh()
      const head = await ask(`${SHOP}/`, { method: 'HEAD' })
      t.eq('HEAD', [head.status, head.text], [200, ''])
      const file = await ask(`${SHOP}/assets/here.js`)
      t.eq('a file', [file.status, file.header('cache-control')], [200, 'public, max-age=31536000, immutable'])
      const gone = await ask(`${SHOP}/assets/gone.js`)
      t.eq('a deleted file', [gone.status, gone.header('cache-control')], [404, 'no-store'])
      t.ok('robots of the shop', (await ask(`${SHOP}/robots.txt`)).text.includes('Sitemap: https://leangbeauty.com/sitemap.xml'))
      t.eq('robots of the staff host', (await ask(`${STAFF}/robots.txt`)).text, 'User-agent: *\nDisallow: /\n')
      t.eq('sitemap', [(await ask(`${SHOP}/sitemap.xml`)).status, (await ask(`${STAFF}/sitemap.xml`)).status], [200, 404])
      t.eq('health', JSON.parse((await ask(`${SHOP}/health`)).text).status, 'ok')
    })
    await check('a live connection is the first thing: it opens, and hears a change', async (t) => {
      await world.fresh()
      const answer = await world.mf.dispatchFetch('http://localhost/ws', { headers: { upgrade: 'websocket', cookie: `bos_session=${world.tokens.admin}` } })
      t.eq('opened', answer.status, 101)
      const heard = []
      answer.webSocket.addEventListener('message', (event) => heard.push(JSON.parse(event.data)))
      answer.webSocket.accept()
      await wait(200)
      t.eq('greeted by the hub', heard.map((one) => one.type), ['connected'])
      t.eq('a write', (await world.api('POST', '/api/categories', { name: 'Synthetic category' })).status, 200)
      for (let i = 0; i < 60 && heard.length < 2; i += 1) await wait(50)
      t.ok('it is told of the write', heard.length > 1, heard)
      answer.webSocket.close(1000)
    })
    for (const cron of ['*/5 * * * *', '*/15 * * * *', '17 */3 * * *']) await check(`a timed job is the first thing: ${cron}`, async (t) => {
      await world.fresh()
      const before = await world.first("SELECT MAX(updated_at) at, COUNT(*) n FROM settings WHERE key LIKE 'cron%'")
      await wait(1100)
      const done = await (await world.mf.getWorker()).scheduled({ cron, scheduledTime: new Date() })
      t.eq('outcome', done.outcome, 'ok')
      const after = await world.first("SELECT MAX(updated_at) at, COUNT(*) n FROM settings WHERE key LIKE 'cron%'")
      if (cron !== '*/5 * * * *') t.ok('the visit wrote its place', JSON.stringify(after) !== JSON.stringify(before), { before, after })
    })
    for (const [queue, body] of [['business-os-import', { jobId: 'no-such-job', kind: 'analyze' }], ['business-os-media', { assetKey: 'uploads/none.jpg', kind: 'optimize-image' }], ['business-os-backup-assets', { kind: 'telegram-shift-report', key: 'shift-report:0:r1:close' }]]) {
      await check(`a queue message is the first thing: ${queue}`, async (t) => {
        await world.fresh()
        const done = await (await world.mf.getWorker()).queue(queue, [{ id: `message-${queue}`, timestamp: new Date(), body, attempts: 1 }])
        t.eq('outcome', done.outcome, 'ok')
        t.ok('the message is settled', done.ackAll || done.explicitAcks.length === 1 || done.retryMessages.length === 1, done)
      })
    }
    await check('an upload session (its own Durable Object) is the first thing', async (t) => {
      await world.fresh()
      const sessions = await world.mf.getDurableObjectNamespace('SYNC_UPLOADS')
      const answer = await sessions.get(sessions.idFromName('light-start')).fetch('https://session/none')
      await answer.arrayBuffer()
      t.ok('it answers', answer.status >= 200 && answer.status < 500, answer.status)
    })
    for (const givenUp of [0, 30, 120, 400]) await check(`12 requests at once on a fresh copy, the first given up after ${givenUp} ms: all answered`, async (t) => {
      await world.fresh()
      const base = await world.mf.ready
      const send = (address, signal) => fetch(new URL(address, base), signedIn({ signal })).then(async (response) => { await response.arrayBuffer(); return response.status }, (error) => (signal?.reason === 'given up' ? 'given up' : String(error)))
      const first = new AbortController()
      const lost = send('/api/sales?limit=5', first.signal)
      await wait(5)
      setTimeout(() => first.abort('given up'), givenUp)
      const others = ['/api/sales?limit=5', '/api/settings', '/robots.txt', '/api/products/search?q=a', '/health', '/api/auth/bootstrap']
      const answers = await Promise.all([...others, ...others].map((address) => Promise.race([send(address), wait(20000).then(() => 'no answer in 20 s')])))
      t.eq('the others', answers, Array(12).fill(200))
      t.ok('the first one', ['given up', 200].includes(await lost), await lost)
      t.eq('the next one', await send('/api/sales?limit=5'), 200)
    })
  } finally { await world.dispose() }
  finish('a fresh copy of the Worker')
}

main().catch((error) => { console.error(error); process.exit(1) })
