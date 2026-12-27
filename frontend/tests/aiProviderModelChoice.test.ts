// Library > Providers: a provider that lists its models (Claude: Haiku or Sonnet) is chosen from a
// select, not typed. A saved model the list does not hold still shows and is kept.
//
// Run: node tests/aiProviderModelChoice.test.ts
import assert from 'node:assert/strict'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const SRC = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'src')
const bundle = buildSync({
  entryPoints: [path.join(SRC, 'components/files/FilesProvidersTab.tsx')],
  bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic', external: ['react', 'react-dom'], loader: { '.css': 'empty' }, write: false, logLevel: 'silent',
})
const module_ = { exports: {} as Record<string, unknown> }
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), module_, module_.exports)

const options = module_.exports.providerModelOptions as (meta: unknown, current: string) => Array<{ value: string; label: string }>
const Tab = module_.exports.default as React.ComponentType<Record<string, unknown>>
const claude = { label: 'Claude', defaultModel: 'claude-haiku-5-5', models: [{ id: 'claude-haiku-5-5', label: 'Haiku 5.5' }, { id: 'claude-sonnet-5-6', label: 'Sonnet 5.6' }] }

assert.deepEqual(options(claude, 'claude-sonnet-5-6'), [{ value: 'claude-haiku-5-5', label: 'Haiku 5.5' }, { value: 'claude-sonnet-5-6', label: 'Sonnet 5.6' }])
assert.deepEqual(options(claude, 'claude-haiku-4-5').at(-1), { value: 'claude-haiku-4-5', label: 'claude-haiku-4-5' })
assert.equal(options(claude, '').length, 2)

const render = (meta: unknown, model: string) => renderToStaticMarkup(React.createElement(Tab, {
  tr: (_key: string, fallback = '') => fallback,
  loadingProviders: false, providers: [], testingProviderId: null, deletingProviderId: null,
  providerForm: { id: 1, provider: 'anthropic', provider_type: 'chat', default_model: model },
  providerMeta: {}, providerOptions: [], selectedProviderMeta: meta, providerText: {}, isKhmer: false, savingProvider: false,
}))

const listed = render(claude, 'claude-sonnet-5-6')
assert.ok(listed.includes('Sonnet 5.6'), 'the saved model is shown by name')
assert.doesNotMatch(listed, /<input[^>]*id="provider-form-model"/, 'no free text field for Claude')
assert.ok(render(claude, 'claude-haiku-4-5').includes('claude-haiku-4-5'), 'a saved unknown model still shows')
assert.match(render({ label: 'Groq' }, 'groq/compound'), /<input[^>]*id="provider-form-model"/, 'other providers keep the text field')

console.log('PASS aiProviderModelChoice')
