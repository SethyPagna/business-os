// Several accounts of one app on the website: the one link rule, the stored list, and what a visitor's page receives.
//
// Wrong implementations this file catches:
//   - the page's copy of the rule and the server's drift apart (the page accepts what the server refuses, or the reverse);
//   - a script link, another site's link or a link with a hidden sign-in name in it passes as "Facebook";
//   - an address people really paste (m.facebook.com, t.me/name, @name, a number with spaces) is refused or changes on a second save;
//   - a hidden account is sent to visitors;
//   - a page or a server from before the list shows nothing, or shows a hidden account;
//   - an account typed into the older fields while an older version ran again disappears.
//
// Run: node scripts/test-portal-social-accounts-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const portal = require('./harness/load_portal_route.cjs')

const REPO = path.join(__dirname, '..', '..')
const WORKER_COPY = path.join(REPO, 'cloudflare', 'src', 'lib', 'portalSocialAccounts.ts')
const PAGE_COPY = path.join(REPO, 'frontend', 'src', 'components', 'catalog', 'portalSocialAccounts.ts')
const read = (file) => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
const mod = { exports: {} }
new Function('exports', 'require', 'module', ts.transpileModule(read(WORKER_COPY), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(mod.exports, require, mod)
const accounts = mod.exports
const { cleanAccountLink, checkSocialAccounts, oldFieldsOf, withOldFieldAccounts, SOCIAL_ACCOUNTS_KEY } = accounts

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`PASS ${name}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL ${name}: ${String(error && error.message).split(/\r?\n/).slice(0, 6).join(' | ')}`)
  }
}

const publish = (settings) => portal.buildPublicPortalConfig(settings, { BUSINESS_OS_PUBLIC_URL: 'https://shop.example' })
const item = (id, use, app, link, extra = {}) => ({ id, use, app, name: '', link, ...extra })
const list = (items, rev = 1) => JSON.stringify({ rev, items })

check('the page and the server read one and the same rule', () => {
  assert.equal(read(PAGE_COPY), read(WORKER_COPY), 'copy cloudflare/src/lib/portalSocialAccounts.ts over the page\'s file (or the reverse)')
})

// what people paste -> the one link the website uses
const UNDERSTOOD = [
  ['page', 'facebook', 'leangcosmetics', 'https://www.facebook.com/leangcosmetics'],
  ['page', 'facebook', '@leang.cosmetics', 'https://www.facebook.com/leang.cosmetics'],
  ['page', 'facebook', 'facebook.com/leangcosmetics', 'https://www.facebook.com/leangcosmetics'],
  ['page', 'facebook', 'https://m.facebook.com/leangcosmetics?mibextid=ZbWKwL', 'https://www.facebook.com/leangcosmetics'],
  ['page', 'facebook', 'http://web.facebook.com/leangcosmetics/', 'https://www.facebook.com/leangcosmetics'],
  ['page', 'facebook', 'fb.com/leangcosmetics', 'https://www.facebook.com/leangcosmetics'],
  ['page', 'facebook', 'https://www.facebook.com/share/1EuXg47WiG/?mibextid=wwXIfr', 'https://www.facebook.com/share/1EuXg47WiG'],
  ['page', 'facebook', 'https://www.facebook.com/profile.php?id=100063512345678&ref=x', 'https://www.facebook.com/profile.php?id=100063512345678'],
  ['page', 'facebook', 'https://www.facebook.com/people/Leang-Shop/100063512345678', 'https://www.facebook.com/people/Leang-Shop/100063512345678'],
  ['page', 'facebook', '\u200Ehttps://facebook.com/leang\u200E ', 'https://www.facebook.com/leang'],
  ['page', 'instagram', '@leang.official', 'https://www.instagram.com/leang.official'],
  ['page', 'instagram', 'https://instagram.com/leang.official?igsh=MWx1', 'https://www.instagram.com/leang.official'],
  ['page', 'instagram', 'https://ig.me/m/leang.official', 'https://www.instagram.com/leang.official'],
  ['chat', 'instagram', 'instagram.com/leang.official/', 'https://ig.me/m/leang.official'],
  ['page', 'tiktok', '@leang_shop', 'https://www.tiktok.com/@leang_shop'],
  ['page', 'tiktok', 'leang_shop', 'https://www.tiktok.com/@leang_shop'],
  ['page', 'tiktok', 'https://www.tiktok.com/@leang_shop?_t=8abc&_r=1', 'https://www.tiktok.com/@leang_shop'],
  ['page', 'tiktok', 'https://vt.tiktok.com/ZSabc123/', 'https://vt.tiktok.com/ZSabc123'],
  ['page', 'telegram', 't.me/Leangcosmetic', 'https://t.me/Leangcosmetic'],
  ['page', 'telegram', '@Leangcosmetic', 'https://t.me/Leangcosmetic'],
  ['chat', 'telegram', 'https://t.me/Leangcosmetic?direct', 'https://t.me/Leangcosmetic?direct'],
  ['chat', 'telegram', 'https://telegram.me/Leangcosmetic?utm_source=x', 'https://t.me/Leangcosmetic'],
  ['page', 'telegram', 'https://t.me/s/leangnews', 'https://t.me/leangnews'],
  ['page', 'telegram', 'https://t.me/+AbCdEf12345', 'https://t.me/+AbCdEf12345'],
  ['page', 'telegram', 'https://t.me/joinchat/AbCdEf12345', 'https://t.me/joinchat/AbCdEf12345'],
  ['page', 'telegram', 'https://leangcosmetic.t.me', 'https://t.me/leangcosmetic'],
  ['chat', 'telegram', '+44 20 7946 0958', 'https://t.me/+442079460958'],
  ['chat', 'messenger', 'leanggirlactik', 'https://m.me/leanggirlactik'],
  ['chat', 'messenger', 'https://www.messenger.com/t/leanggirlactik', 'https://m.me/leanggirlactik'],
  ['chat', 'messenger', 'https://m.facebook.com/leanggirlactik', 'https://m.me/leanggirlactik'],
  ['chat', 'messenger', 'facebook.com/messages/t/100063512345678', 'https://m.me/100063512345678'],
  ['chat', 'whatsapp', '+855 12 345 678', 'https://wa.me/85512345678'],
  ['chat', 'whatsapp', '012-345-678', 'https://wa.me/85512345678'],
  ['chat', 'whatsapp', 'https://api.whatsapp.com/send?phone=85512345678&text=hi', 'https://wa.me/85512345678'],
  ['chat', 'whatsapp', 'wa.me/85512345678', 'https://wa.me/85512345678'],
  ['chat', 'whatsapp', 'https://wa.me/message/ABCDEF123456', 'https://wa.me/message/ABCDEF123456'],
  ['chat', 'whatsapp', 'https://chat.whatsapp.com/AbC123def', 'https://chat.whatsapp.com/AbC123def'],
  ['chat', 'whatsapp', 'https://www.whatsapp.com/channel/0029VaAbC123', 'https://whatsapp.com/channel/0029VaAbC123'],
  ['chat', 'whatsapp', 'https://wa.me/c/85512345678', 'https://wa.me/c/85512345678'],
  ['chat', 'whatsapp', 'https://api.whatsapp.com/message/AbC123', 'https://wa.me/message/AbC123'],
  ['chat', 'messenger', 'https://www.messenger.com/t/leang.official', 'https://m.me/leang.official'],
  ['chat', 'telegram', 'https://t.me/m/AbC_123', 'https://t.me/m/AbC_123'],
  ['page', 'instagram', 'https://www.instagram.com/_u/leang.official', 'https://www.instagram.com/leang.official'],
  ['chat', 'phone', '012 345 678', '012345678'],
  ['chat', 'phone', '012\u2013345\u2013678', '012345678'],
  // +44 20 7946 0958 is reserved for examples: nobody's phone.
  ['chat', 'phone', '\u202A+44 20 7946 0958\u202C', '+442079460958'],
  ['chat', 'phone', '(+44) 20-7946-0958', '+442079460958'],
  ['chat', 'phone', '+44 (0)20 7946 0958', '+442079460958'],
  ['chat', 'phone', '0044 20 7946 0958', '+442079460958'],
  ['chat', 'phone', 'tel:+442079460958', '+442079460958'],
  ['chat', 'phone', '\u17E0\u17E1\u17E2 \u17E3\u17E4\u17E5 \u17E6\u17E7\u17E8', '012345678'],
  ['page', 'website', 'leang.example', 'https://leang.example'],
  ['page', 'website', 'https://leang.example/shop?a=1', 'https://leang.example/shop?a=1'],
  ['page', 'website', '//leang.example/shop', 'https://leang.example/shop'],
  ['page', 'website', 'https://leang.example/shop///', 'https://leang.example/shop'],
]
check('the address shapes people paste are understood', () => {
  for (const [use, app, typed, link] of UNDERSTOOD) assert.deepEqual(cleanAccountLink(use, app, typed), { link }, `${use} ${app} ${JSON.stringify(typed)}`)
})
check('a number typed with its country code but no + is the same number', () => {
  assert.deepEqual(cleanAccountLink('chat', 'phone', '855 12 345 678'), cleanAccountLink('chat', 'phone', '+855 12 345 678'))
})
check('a cleaned link stays the same when it is cleaned again (a second save changes nothing)', () => {
  for (const [use, app, , link] of UNDERSTOOD) assert.deepEqual(cleanAccountLink(use, app, link), { link }, `${app} ${link}`)
})

const REFUSED = [
  ['page', 'facebook', 'javascript:alert(1)', 'link_https'],
  ['page', 'website', 'JaVaScRiPt:alert(1)', 'link_https'],
  ['page', 'website', 'java\tscript:alert(1)', 'link_app'],
  ['page', 'website', 'data:text/html,<script>alert(1)</script>', 'link_https'],
  ['page', 'website', 'vbscript:x', 'link_https'],
  ['page', 'website', 'file:///etc/passwd', 'link_https'],
  ['page', 'website', 'http://leang.example', 'link_https'],
  ['page', 'website', 'mailto:a@b.example', 'link_https'],
  ['page', 'website', 'https://user:pass@leang.example', 'link_app'],
  ['page', 'website', 'https://localhost/x', 'link_app'],
  ['page', 'website', 'leang', 'link_app'],
  ['page', 'facebook', 'https://facebook.com@evil.example/leang', 'link_app'],
  ['page', 'facebook', 'https://facebook.com.evil.example/leang', 'link_app'],
  ['page', 'facebook', 'https://evilfacebook.com/leang', 'link_app'],
  ['page', 'facebook', 'https://l.facebook.com/l.php?u=https%3A%2F%2Fevil.example', 'link_app'],
  ['page', 'facebook', 'https://t.me/leang', 'link_app'],
  ['page', 'facebook', 'Leang Cosmetics', 'link_app'],
  ['page', 'facebook', 'https://facebook.com/', 'link_missing'],
  ['page', 'facebook', 'https://www.facebook.com\\@evil.example', 'link_app'],
  ['page', 'telegram', 'https://t.me/proxy?server=evil.example', 'link_app'],
  ['page', 'telegram', 'tg://resolve?domain=leang', 'link_https'],
  ['page', 'instagram', 'https://instagram.com/reel/abc', 'link_app'],
  ['page', 'tiktok', 'https://www.tiktok.com/discover', 'link_app'],
  ['chat', 'messenger', 'https://www.facebook.com/share/1EuXg47WiG', 'link_app'],
  // System pages: cut down to their first word they would open a stranger's account, or the visitor's own.
  ['chat', 'messenger', 'https://business.facebook.com/latest/inbox/all?asset_id=1', 'link_app'],
  ['chat', 'messenger', 'https://www.facebook.com/messages/e2ee/t/100063512345678', 'link_app'],
  ['chat', 'messenger', 'https://www.messenger.com/e2ee/t/100063512345678', 'link_app'],
  ['chat', 'messenger', 'https://www.facebook.com/home.php', 'link_app'],
  ['chat', 'messenger', 'https://www.messenger.com/archived/t/100063512345678', 'link_app'],
  ['chat', 'messenger', 'https://www.messenger.com/new', 'link_app'],
  ['page', 'facebook', 'https://www.facebook.com/professional_dashboard/overview', 'link_app'],
  ['page', 'facebook', 'https://www.facebook.com/media/set/?set=a.1', 'link_app'],
  ['page', 'facebook', 'https://www.facebook.com/share', 'link_app'],
  ['page', 'instagram', 'https://www.instagram.com/your_activity/interactions', 'link_app'],
  ['page', 'telegram', 'https://t.me/call/AbCdEf', 'link_app'],
  ['page', 'facebook', 'https://www.facebook.com/photo/?fbid=100063512345678', 'link_app'],
  ['page', 'facebook', 'https://www.facebook.com/permalink.php?story_fbid=1&id=2', 'link_app'],
  ['page', 'facebook', 'https://m.facebook.com/story.php?story_fbid=1&id=2', 'link_app'],
  ['page', 'facebook', 'https://www.facebook.com/flx/warn/?u=https%3A%2F%2Fevil.example', 'link_app'],
  ['page', 'instagram', 'https://ig.me/j/AbCdEf12345', 'link_app'],
  ['page', 'instagram', 'https://www.instagram.com/s/aGlnaGxpZ2h0', 'link_app'],
  ['page', 'instagram', 'https://www.instagram.com/channel/AbCdEf', 'link_app'],
  ['chat', 'telegram', 'https://t.me/contact/1700000000:AbCdEf', 'link_app'],
  ['chat', 'whatsapp', 'https://www.whatsapp.com/download', 'link_app'],
  ['chat', 'whatsapp', 'leang', 'phone'],
  ['chat', 'phone', '012 345 678 / 098 765 432', 'phone'],
  ['chat', 'phone', '012 345 678 098 765 432', 'phone'],
  ['chat', 'phone', '12345', 'phone'],
  ['chat', 'phone', 'call me', 'phone'],
  ['chat', 'phone', '', 'link_missing'],
  ['page', 'facebook', '   ', 'link_missing'],
  ['page', 'facebook', null, 'link_missing'],
  ['page', 'facebook', { href: 'x' }, 'shape'],
  ['page', 'messenger', 'leang', 'shape'],
  ['page', 'website', `https://leang.example/${'a'.repeat(600)}`, 'link_long'],
]
check('script links, other sites, disguised addresses and two numbers in one box are refused with their reason', () => {
  for (const [use, app, typed, problem] of REFUSED) assert.deepEqual(cleanAccountLink(use, app, typed), { problem }, `${use} ${app} ${JSON.stringify(typed)}`)
})

check('whatever is typed, an accepted link is https on the app\'s own site, or a phone number', () => {
  const sites = { facebook: /^(www\.facebook\.com|fb\.me)$/, messenger: /^m\.me$/, instagram: /^(www\.instagram\.com|ig\.me)$/, tiktok: /^(www|vm|vt)\.tiktok\.com$/, telegram: /^t\.me$/, whatsapp: /^(wa\.me|(chat\.)?whatsapp\.com)$/ }
  const typed = [...UNDERSTOOD, ...REFUSED].map((row) => row[2])
  let kept = 0
  for (const [use, apps] of Object.entries(accounts.ACCOUNT_APPS)) for (const app of apps) for (const value of typed) {
    const { link } = cleanAccountLink(use, app, value)
    if (!link) continue
    kept += 1
    if (app === 'phone') { assert.match(link, /^\+?\d{6,15}$/); continue }
    const url = new URL(link)
    assert.equal(url.protocol, 'https:', link)
    assert.equal(url.username + url.password, '', link)
    if (sites[app]) assert.match(url.hostname, sites[app], `${app} ${JSON.stringify(value)} -> ${link}`)
  }
  assert.ok(kept > 100, `the control cases are accepted (${kept})`)
})

check('a list: many accounts of one app, names cleaned, nothing dropped or cut', () => {
  const sent = Array.from({ length: 12 }, (_, i) => item(`f${i}`, 'page', 'facebook', `leangshop${i}`, { name: ` @Branch  ${i} ` }))
  const result = checkSocialAccounts(sent)
  assert.equal(result.ok, true)
  assert.equal(result.items.length, 12)
  assert.deepEqual(result.items[3], { id: 'f3', use: 'page', app: 'facebook', name: 'Branch 3', link: 'https://www.facebook.com/leangshop3' })
  assert.equal(checkSocialAccounts([item('a', 'page', 'facebook', 'leang', { hidden: true })]).items[0].hidden, true)
  assert.deepEqual(checkSocialAccounts([]), { ok: true, items: [] }, 'showing no account at all is a choice')
})

check('a list is refused as a whole, naming the account and the reason', () => {
  const good = item('a', 'page', 'facebook', 'leang')
  const refusals = [
    [[good, item('b', 'page', 'telegram', 'javascript:1')], 'link_app', 1],
    [[good, item('b', 'page', 'facebook', 'https://m.facebook.com/LEANG')], 'twice', 1],
    [[item('p1', 'chat', 'phone', '012 345 678'), item('p2', 'chat', 'phone', '+855 12 345 678')], 'twice', 1],
    [[good, item('b', 'page', 'facebook', 'leang2', { name: 'x'.repeat(61) })], 'name_long', 1],
    [[good, item('a', 'page', 'facebook', 'leang2')], 'shape', 1],
    [[item('a b', 'page', 'facebook', 'leang')], 'shape', 0],
    [[item('a', 'page', 'myspace', 'leang')], 'shape', 0],
    [[item('a', 'constructor', 'facebook', 'leang')], 'shape', 0],
    [[null], 'shape', 0],
    ['x', 'shape', -1],
    [Array.from({ length: 41 }, (_, i) => item(`f${i}`, 'page', 'facebook', `leang${i}`)), 'too_many', -1],
  ]
  for (const [sent, problem, position] of refusals) assert.deepEqual(checkSocialAccounts(sent), { ok: false, problem, position })
  assert.equal(checkSocialAccounts([good, item('b', 'chat', 'messenger', 'leang')]).ok, true, 'the same name as a page and as a chat is two accounts')
  assert.equal(checkSocialAccounts([item('a', 'page', 'telegram', 'leangshop'), item('b', 'chat', 'telegram', 'leangshop')]).ok, true, 'one Telegram may be both')
})

const LIST = [
  item('w', 'page', 'facebook', 'https://www.facebook.com/leangwholesale', { name: 'Wholesale', hidden: true }),
  item('m', 'page', 'facebook', 'https://www.facebook.com/leang', { name: 'Main shop' }),
  item('n', 'page', 'facebook', 'https://www.facebook.com/leangnew', { name: 'New shop' }),
  item('t', 'page', 'tiktok', 'https://www.tiktok.com/@leang_shop'),
  item('c', 'chat', 'telegram', 'https://t.me/Leangcosmetic', { name: 'Orders' }),
  item('p', 'chat', 'phone', '+442079460958', { hidden: true }),
]

check('visitors receive the shown accounts in the owner\'s order, never a hidden one', () => {
  const settings = { [SOCIAL_ACCOUNTS_KEY]: list(LIST), ...oldFieldsOf(LIST) }
  const config = publish(settings)
  assert.deepEqual(config.socialAccounts.map((account) => account.id), ['m', 'n', 't', 'c'])
  assert.deepEqual(config.socialAccounts[0], { id: 'm', use: 'page', app: 'facebook', name: 'Main shop', link: 'https://www.facebook.com/leang' })
  assert.equal(JSON.stringify(config).includes('leangwholesale'), false, 'a hidden page is not in the public answer')
  assert.equal(JSON.stringify(config).includes('79460958'), false, 'nor is a hidden number, in the older fields either')
})

check('a page from before the list still shows the first shown account of each app', () => {
  const config = publish({ [SOCIAL_ACCOUNTS_KEY]: list(LIST), ...oldFieldsOf(LIST), business_phone: '' })
  assert.equal(config.links.facebook, 'https://www.facebook.com/leang')
  assert.equal(config.linkLabels.facebook, 'Main shop')
  assert.equal(config.showFacebook, true)
  assert.equal(config.contactLinks.telegram, 'https://t.me/Leangcosmetic')
  assert.deepEqual([config.links.instagram, config.showInstagram], ['', false])
  assert.equal(config.showContactMessenger, false, 'a removed chat does not come back from the Facebook page (the older page would derive it)')
  assert.equal(config.showContactPhone, false)
})

check('a server from before the list finds the same accounts in its own fields, the hidden one switched off', () => {
  const rows = oldFieldsOf(LIST)
  assert.equal(rows.customer_portal_facebook, 'https://www.facebook.com/leang')
  assert.deepEqual([rows.customer_portal_contact_phone, rows.customer_portal_show_contact_phone], ['+442079460958', 'false'])
  assert.equal(Object.keys(rows).length, 27, 'link, label and switch of the nine older accounts')
  assert.equal(oldFieldsOf([item('g', 'chat', 'whatsapp', 'https://wa.me/message/ABC123')]).customer_portal_contact_whatsapp, '', 'an old page would read other digits out of this link')
})

check('what was edited while the older version ran again counts: typed, replaced, renamed, hidden or emptied; nothing is removed', () => {
  const edited = (change) => withOldFieldAccounts(LIST, (key) => ({ ...oldFieldsOf(LIST), ...change })[key])
  const facebook = (accountsNow) => accountsNow.filter((account) => account.app === 'facebook').map((account) => `${account.name}${account.hidden ? ' (hidden)' : ''}`)
  assert.deepEqual(facebook(edited({ customer_portal_facebook: 'facebook.com/typedinbetween', customer_portal_facebook_label: 'In between' })), ['Wholesale (hidden)', 'In between', 'Main shop (hidden)', 'New shop'])
  assert.deepEqual(facebook(edited({ customer_portal_facebook_label: 'Renamed' })), ['Wholesale (hidden)', 'Renamed', 'New shop'])
  assert.deepEqual(facebook(edited({ customer_portal_show_facebook: 'false' })), ['Wholesale (hidden)', 'Main shop (hidden)', 'New shop'], 'hidden there stays hidden here')
  assert.deepEqual(facebook(edited({ customer_portal_facebook: '' })), ['Wholesale (hidden)', 'Main shop (hidden)', 'New shop'])
  assert.deepEqual(facebook(edited({ customer_portal_facebook: 'https://facebook.com/leangnew', customer_portal_facebook_label: 'New shop' })), ['Wholesale (hidden)', 'Main shop (hidden)', 'New shop'], 'an account that is already in the list is not added again')
  assert.deepEqual(edited({ customer_portal_instagram: '@leang', customer_portal_show_instagram: 'true' }).at(-1), { id: 'page-instagram-old', use: 'page', app: 'instagram', name: '', link: 'https://www.instagram.com/leang' })
  assert.deepEqual(facebook(edited({ customer_portal_facebook: 'http://not a link at all' })), ['Wholesale (hidden)', 'Main shop (hidden)', 'New shop'], 'a link that cannot be used: the old one was replaced all the same')
  assert.deepEqual(facebook(edited({ customer_portal_facebook: 'https://facebook.com/leangnew' })), ['Wholesale (hidden)', 'Main shop (hidden)', 'New shop'], 'only the link was typed: the account keeps its own name')
  const config = publish({ [SOCIAL_ACCOUNTS_KEY]: list(LIST), ...oldFieldsOf(LIST), customer_portal_show_facebook: 'false' })
  assert.equal(JSON.stringify(config).includes('Main shop'), false, 'the website hides it too')
  for (const items of [LIST, [], [LIST[0]], LIST.map((account) => ({ ...account, hidden: true })), [item('g', 'chat', 'whatsapp', 'https://wa.me/message/ABC123')]]) {
    assert.deepEqual(withOldFieldAccounts(items, (key) => oldFieldsOf(items)[key]), items, 'control: the rows a list wrote itself change nothing')
    assert.deepEqual(withOldFieldAccounts(items, () => undefined), items, 'nor do missing rows')
  }
})

check('the older fields of a list are fixed: a stored shop would read any other answer as an edit made in the older version', () => {
  const fields = oldFieldsOf([
    ...LIST, item('b', 'chat', 'telegram', 'https://t.me/m/AbC_123'), item('l', 'page', 'telegram', 'https://t.me/addlist/AbC'), item('g', 'chat', 'whatsapp', 'https://chat.whatsapp.com/AbC'),
    item('i', 'page', 'instagram', 'https://www.instagram.com/leang', { hidden: true }),
  ])
  assert.deepEqual(Object.fromEntries(Object.entries(fields).filter(([, value]) => value && value !== 'false')), {
    customer_portal_facebook: 'https://www.facebook.com/leang', customer_portal_facebook_label: 'Main shop', customer_portal_show_facebook: 'true',
    customer_portal_instagram: 'https://www.instagram.com/leang', customer_portal_instagram_label: 'Instagram',
    customer_portal_telegram_label: 'Telegram', customer_portal_website_label: 'Website',
    customer_portal_contact_phone: '+442079460958', customer_portal_contact_messenger_label: 'Messenger', customer_portal_contact_whatsapp_label: 'WhatsApp', customer_portal_contact_instagram_label: 'Instagram',
    customer_portal_contact_telegram: 'https://t.me/Leangcosmetic', customer_portal_contact_telegram_label: 'Orders', customer_portal_show_contact_telegram: 'true',
  }, 'no field holds a link an older page would cut or misread')
  assert.equal(Object.keys(fields).length, 27)
})

check('the Khmer name of an app that is switched off is not published either; beside a list no translated app name is', () => {
  const settings = {
    customer_portal_facebook: 'https://www.facebook.com/leang', customer_portal_show_facebook: 'false', customer_portal_telegram: 'https://t.me/leang',
    customer_portal_translations: JSON.stringify({ km: { faqTitle: 'សំណួរ', linkLabels: { facebook: 'SECRETKM', telegram: 'តេឡេក្រាម' } }, en: { linkLabels: { facebook: 'SECRETEN' } } }),
  }
  assert.deepEqual(publish(settings).translations, { km: { faqTitle: 'សំណួរ', linkLabels: { telegram: 'តេឡេក្រាម' } } })
  assert.deepEqual(publish({ ...settings, [SOCIAL_ACCOUNTS_KEY]: list(LIST) }).translations, { km: { faqTitle: 'សំណួរ' } }, 'the list has the owner\'s own names')
  assert.equal(publish({ ...settings, customer_portal_show_facebook: 'true' }).translations.km.linkLabels.facebook, 'SECRETKM', 'control: switched on it is published')
})

check('a link stored before the rule changed is published as the rule writes it, not dropped', () => {
  const config = publish({ [SOCIAL_ACCOUNTS_KEY]: list([item('w', 'page', 'website', 'https://leang.example/')]) })
  assert.deepEqual(config.socialAccounts.map((account) => account.link), ['https://leang.example'])
})

check('a shop that never saved a list receives exactly what it did before', () => {
  const settings = { customer_portal_facebook: 'https://www.facebook.com/share/1EuXg47WiG', customer_portal_telegram: '@leang', customer_portal_show_instagram: 'false', business_phone: '012 345 678' }
  const config = publish(settings)
  assert.equal('socialAccounts' in config, false)
  assert.deepEqual(config.links, { website: '', facebook: 'https://www.facebook.com/share/1EuXg47WiG', instagram: '', telegram: '@leang' })
  assert.equal(config.showInstagram, false)
  assert.equal(publish({ ...settings, customer_portal_show_contact_phone: 'true' }).contactLinks.phone, '012 345 678')
  assert.equal(config.contactLinkLabels.messenger, 'Messenger')
  for (const broken of ['', '{not json', '[]', '{"items":5}', 'null']) assert.equal('socialAccounts' in publish({ ...settings, [SOCIAL_ACCOUNTS_KEY]: broken }), false, `an unreadable list falls back to the older fields: ${broken}`)
})

check('a contact value switched off in the editor never leaves the server, with a list and without one', () => {
  const secret = {}
  for (const field of accounts.OLD_ACCOUNT_FIELDS) {
    secret[field.link] = field.app === 'phone' ? '0988776655' : `https://hidden.example/secret-${field.use}-${field.app}`
    secret[field.label] = `secret name ${field.use} ${field.app}`
  }
  const map = 'https://www.google.com/maps/embed?pb=secret-map'
  const settings = { ...secret, customer_portal_address_link: 'https://maps.example/secret-address', customer_portal_google_maps_embed: map }
  const switches = [...accounts.OLD_ACCOUNT_FIELDS.map((field) => field.show), 'customer_portal_show_address', 'customer_portal_show_google_map']
  const all = (value) => Object.fromEntries(switches.map((key) => [key, value]))
  for (const off of ['false', '0', 'off', '']) assert.doesNotMatch(JSON.stringify(publish({ ...settings, ...all(off) })), /secret|0988776655/, `switched off as ${JSON.stringify(off)}`)
  const shown = JSON.stringify(publish({ ...settings, ...all('true') }))
  assert.equal(shown.match(/secret-(?:page|chat)-/g).length, 8, 'control: switched on they are all there')
  for (const word of ['secret name chat phone', '0988776655', 'secret-address', 'secret-map']) assert.ok(shown.includes(word), word)
  const listed = publish({ ...settings, ...all('false'), [SOCIAL_ACCOUNTS_KEY]: list([item('x', 'page', 'facebook', 'https://www.facebook.com/secretpage', { name: 'secret name', hidden: true })]) })
  assert.doesNotMatch(JSON.stringify(listed), /secret|0988776655/)
  // The shop's own phone is the seller's identity in the footer and the legal pages, whatever the chat switch says; as a chat it is left out.
  const chatOff = publish({ business_phone: '012 345 678', customer_portal_show_contact_phone: 'false' })
  assert.deepEqual([chatOff.contactLinks.phone, chatOff.businessPhone], ['', '012 345 678'])
})

check('a script link stored before the server checked is not sent to visitors', () => {
  for (const link of ['javascript:alert(1)', ' JavaScript:alert(1)', 'java\nscript:alert(1)', 'data:text/html,x', 'vbscript:x']) {
    const config = publish({ customer_portal_facebook: link, customer_portal_contact_telegram: link })
    assert.deepEqual([config.links.facebook, config.contactLinks.telegram], ['', ''], JSON.stringify(link))
  }
  const stored = publish({ [SOCIAL_ACCOUNTS_KEY]: list([item('x', 'page', 'website', 'javascript:alert(1)'), item('y', 'page', 'website', 'https://leang.example')]) })
  assert.deepEqual(stored.socialAccounts.map((account) => account.id), ['y'])
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed) process.exit(1)
