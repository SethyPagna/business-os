// The Claude provider (owner, 25 Dec 2026): request shape, reply parsing, short errors, masking,
// model list and failover. Drives the REAL aiGateway.ts, netSecurity.ts and portalAi.ts; fetch is a stub.
// Run: node scripts/test-ai-claude-provider-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

let failed = 0
async function check(name, fn) {
  try { await fn(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}`); console.error(error.message) }
}

let providerRows = []
const overrides = {
  './secretCrypto': { decryptSecret: async (value) => value, maskApiKey: (value) => (value ? `${value.slice(0, 2)}***` : '') },
  './db': { getDb: () => ({ prepare: () => ({ all: async () => providerRows }) }) },
  './businessDateWindow': { windowOpen: () => true },
  './rateLimit': { checkRateLimit: async () => ({ allowed: true }) },
}
const cache = new Map()
function load(rel) {
  if (cache.has(rel)) return cache.get(rel).exports
  const sourcePath = path.join(__dirname, '..', 'src', rel)
  const output = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }, fileName: sourcePath,
  }).outputText
  const mod = { exports: {} }
  cache.set(rel, mod)
  const localRequire = (request) => {
    if (Object.prototype.hasOwnProperty.call(overrides, request)) return overrides[request]
    if (!request.startsWith('.')) return require(request)
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), request))
    return load(resolved.endsWith('.ts') ? resolved : `${resolved}.ts`)
  }
  new Function('require', 'module', 'exports', output)(localRequire, mod, mod.exports)
  return mod.exports
}

const gateway = load('lib/aiGateway.ts')
const portalAi = load('lib/portalAi.ts')

const seen = []
let reply
const ok = (content, extra = {}) => () => new Response(JSON.stringify({ type: 'message', content, stop_reason: 'end_turn', ...extra }), { status: 200 })
const failure = (status, type, message = 'RAW upstream detail org_123') => () => new Response(JSON.stringify({ type: 'error', error: { type, message } }), { status })
globalThis.fetch = async (url, init = {}) => {
  seen.push({ url: String(url), headers: init.headers || {}, redirect: init.redirect, signal: init.signal, body: JSON.parse(init.body) })
  return reply(String(url))
}

const row = (extra = {}) => ({ id: 1, provider: 'anthropic', provider_type: 'chat', api_key_encrypted: 'test-key', default_model: 'claude-haiku-5-5', ...extra })
const messages = [{ role: 'system', content: 'Be careful.' }, { role: 'user', content: 'hi' }, { role: 'assistant', content: 'yes' }, { role: 'user', content: 'more' }]
const chat = (extra, options = {}) => { seen.length = 0; return gateway.callChatProvider(row(extra), messages, options, 'k') }

async function main() {
  await check('Claude is a chat provider, Haiku by default, offering exactly Haiku and Sonnet', () => {
    const meta = gateway.PROVIDER_META.anthropic
    assert.ok(meta, 'no anthropic entry')
    assert.equal(meta.label, 'Claude')
    assert.deepEqual(meta.supportedTypes, ['chat'])
    assert.equal(meta.defaultEndpoint, 'https://api.anthropic.com/v1/messages')
    assert.equal(meta.defaultModel, 'claude-haiku-5-5')
    assert.deepEqual(meta.models.map((model) => model.id), ['claude-haiku-5-5', 'claude-sonnet-5-6'])
    assert.equal(gateway.normalizeProviderPayload({ provider: 'anthropic', default_model: '' }).defaultModel, 'claude-haiku-5-5')
    assert.equal(gateway.normalizeProviderPayload({ provider: 'anthropic', default_model: 'claude-future-9' }).defaultModel, 'claude-future-9')
  })

  await check('request: endpoint, headers, system field, roles, no sampling parameters', async () => {
    reply = ok([{ type: 'text', text: 'OK' }])
    await chat({}, { maxCompletionTokens: 1600, temperature: 0.35 })
    const [sent] = seen
    assert.equal(sent.url, 'https://api.anthropic.com/v1/messages')
    assert.equal(sent.redirect, 'error')
    assert.ok(sent.signal, 'a timeout signal is set')
    assert.deepEqual(sent.headers, { 'content-type': 'application/json', 'x-api-key': 'test-key', 'anthropic-version': '2026-10-21' })
    assert.deepEqual(sent.body, {
      model: 'claude-haiku-5-5',
      max_tokens: 1600,
      system: 'Be careful.',
      messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'yes' }, { role: 'user', content: 'more' }],
      output_config: { effort: 'low' },
    })
  })

  await check('Sonnet sends low effort; an unknown saved model sends none; no request asks for another model or a beta', async () => {
    reply = ok([{ type: 'text', text: 'OK' }])
    await chat({ default_model: 'claude-sonnet-5-6' })
    assert.equal(seen[0].body.model, 'claude-sonnet-5-6')
    assert.equal('fallbacks' in seen[0].body, false)
    assert.equal('anthropic-beta' in seen[0].headers, false)
    assert.deepEqual(seen[0].body.output_config, { effort: 'low' })
    await chat({ default_model: 'claude-haiku-4-5' })
    assert.equal(seen[0].body.model, 'claude-haiku-4-5')
    assert.equal(seen[0].body.output_config, undefined)
    assert.equal(seen[0].body.fallbacks, undefined)
    assert.equal(seen[0].headers['anthropic-beta'], undefined)
  })

  await check('reply text is joined from the text blocks only', async () => {
    reply = ok([{ type: 'thinking', thinking: 'secret plan' }, { type: 'text', text: 'one' }, { type: 'text', text: 'two' }])
    assert.equal((await chat()).text, 'one\ntwo')
  })

  const cases = [
    ['401', failure(401, 'authentication_error'), 'Claude did not accept the API key. Enter the key again.'],
    ['402', failure(402, 'billing_error'), 'Claude has a billing problem. Check the account credit.'],
    ['404', failure(404, 'not_found_error'), 'Claude does not have this model. Choose another model.'],
    ['429', failure(429, 'rate_limit_error'), 'Claude is over its rate or spending limit. Try again later.'],
    ['529', failure(529, 'overloaded_error'), 'Claude is overloaded. Try again later.'],
    ['400', failure(400, 'invalid_request_error'), 'Claude request failed (400)'],
    ['timeout', () => { throw new DOMException('RAW upstream detail org_123', 'TimeoutError') }, 'Claude took too long to answer. Try again.'],
    ['network', () => { throw new TypeError('RAW upstream detail org_123') }, 'Claude could not be reached. Try again later.'],
    ['refusal', ok([], { stop_reason: 'refusal', stop_details: { explanation: 'RAW upstream detail org_123' } }), 'Claude declined to answer this.'],
    ['max_tokens', ok([{ type: 'text', text: 'cut' }], { stop_reason: 'max_tokens' }), 'Claude reached the answer length limit.'],
  ]
  for (const [name, respond, expected] of cases) {
    await check(`${name}: a short message without the provider's raw answer`, async () => {
      reply = respond
      await assert.rejects(() => chat(), (error) => {
        assert.equal(error.message, expected)
        return true
      })
    })
  }

  await check('Test provider sends one small request', async () => {
    reply = ok([{ type: 'text', text: 'OK' }])
    seen.length = 0
    assert.deepEqual(await gateway.testProviderConfig(row(), 'k'), { success: true, message: 'OK' })
    assert.equal(seen.length, 1)
    assert.equal(seen[0].body.max_tokens, 1024, 'thinking counts toward the limit: a good key must not fail the test for length')
    assert.equal(seen[0].body.system, undefined)
  })

  await check('the stored key is only ever returned masked', async () => {
    const out = await gateway.serializeProviderRow(row({ api_key_encrypted: 'test-key-abcdefgh' }), 'k')
    assert.equal(out.provider_label, 'Claude')
    assert.equal(out.has_key, true)
    assert.ok(!JSON.stringify(out).includes('test-key-abcdefgh'))
  })

  await check('a failing Claude hands the question to the next provider', async () => {
    providerRows = [row({ id: 11, priority: 1 }), row({ id: 12, provider: 'groq', default_model: 'g', priority: 2 })]
    reply = (url) => (url.includes('anthropic') ? failure(529, 'overloaded_error')() : new Response(JSON.stringify({ choices: [{ message: { content: '{"summary":"From Groq"}' } }] }), { status: 200 }))
    seen.length = 0
    const out = await portalAi.generatePortalAiResponse({}, {
      config: { businessName: 'Shop', aiProviderId: null, aiDisclaimer: 'd', aiPrompt: '', showPrices: false },
      profile: {}, question: 'cleanser', products: [{ id: 1, name: 'Cleanser', stock_quantity: 3, stock_status: 'in_stock' }],
    })
    assert.equal(out.summary, 'From Groq')
    assert.deepEqual(out.failovers.map((entry) => entry.error), ['Claude is overloaded. Try again later.'])
  })

  if (failed) { console.error(`\n${failed} check(s) failed`); process.exitCode = 1 } else console.log('\nAll Claude provider checks passed')
}
main()
