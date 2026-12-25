import Sentences from '../shared/Sentences.tsx'
import RefreshCw from 'lucide-react/dist/esm/icons/refresh-cw.js'
import Save from 'lucide-react/dist/esm/icons/save.js'
import ShieldCheck from 'lucide-react/dist/esm/icons/shield-check.js'
import TestTube2 from 'lucide-react/dist/esm/icons/test-tube-2.js'
import Trash2 from 'lucide-react/dist/esm/icons/trash-2.js'
import type { Dispatch, SetStateAction } from 'react'
import AppSelect, { type AppSelectOption } from '../shared/AppSelect.tsx'

type TranslateFn = (key: string, fallbackEn?: string, fallbackKm?: string) => string

type ProviderStatusValue = 'ok' | 'error' | 'untested' | string

interface AiProvider {
  id: number | string
  name: string
  provider: string
  provider_label?: string
  provider_type?: string
  default_model?: string
  account_email?: string
  project_name?: string
  key_masked?: string
  priority?: number | string
  requests_per_minute?: number | string
  max_input_chars?: number | string
  timeout_ms?: number | string
  last_status?: ProviderStatusValue
  last_error?: string
  notes?: string
  updated_at?: string
}

interface ProviderMeta {
  label?: string
  supportedTypes?: string[]
  defaultModel?: string
  defaultEndpoint?: string
  defaultPriority?: number
  safeRequestsPerMinute?: number
  safeMaxInputChars?: number
  safeMaxCompletionTokens?: number
  safeTimeoutMs?: number
  safeCooldownSeconds?: number
  models?: Array<{ id: string; label: string }>
}

export function providerModelOptions(meta: ProviderMeta | null | undefined, current: string): AppSelectOption[] {
  const options = (meta?.models || []).map((model) => ({ value: model.id, label: model.label }))
  if (current && !options.some((option) => option.value === current)) options.push({ value: current, label: current })
  return options
}

function toProviderSelectOptions(providerOptions: Array<[string, ProviderMeta]> = []): AppSelectOption[] {
  return providerOptions.map(([key, meta]) => ({ value: key, label: meta.label || key }))
}

function toProviderTypeOptions(types: string[] = ['chat']): AppSelectOption[] {
  return types.map((type) => ({ value: type, label: type }))
}

type ProviderMetaMap = Record<string, ProviderMeta>
type ProviderOption = [string, ProviderMeta]

interface ProviderFormState {
  id: number | string | null
  provider: string
  provider_type: string
  name: string
  account_email: string
  project_name: string
  api_key: string
  default_model: string
  endpoint_override: string
  priority: number | string
  requests_per_minute: number | string
  max_input_chars: number | string
  max_completion_tokens: number | string
  timeout_ms: number | string
  cooldown_seconds: number | string
  supported_models_text: string
  notes: string
  enabled: boolean
  updated_at?: string
}

interface ProviderText {
  entryName: string
  type: string
  accountEmail: string
  projectWorkspace: string
  apiKey: string
  apiKeyHint: string
  defaultModel: string
  endpointOverride: string
  priority: string
  priorityHint: string
  rpm: string
  maxInput: string
  maxOutput: string
  timeout: string
  cooldown: string
  supportedModels: string
  notes: string
  enabled: string
  saving: string
  saveProvider: string
  addProvider: string
}

interface ProviderStatusProps {
  provider: AiProvider
}

interface FilesProvidersTabProps {
  tr: TranslateFn
  loadingProviders: boolean
  providers: AiProvider[]
  loadProviders: () => void
  testingProviderId: number | string | null
  deletingProviderId: number | string | null
  startEditProvider: (provider: AiProvider) => void
  testProvider: (providerId: AiProvider['id']) => void | Promise<void>
  removeProvider: (provider: AiProvider) => void | Promise<void>
  providerForm: ProviderFormState
  providerMeta: ProviderMetaMap | null | undefined
  providerOptions: ProviderOption[]
  selectedProviderMeta: ProviderMeta | null | undefined
  setProviderForm: Dispatch<SetStateAction<ProviderFormState>>
  providerText: ProviderText
  isKhmer: boolean
  startCreateProvider: () => void
  saveProvider: () => void | Promise<void>
  savingProvider: boolean
}

function ProviderStatus({ provider }: ProviderStatusProps) {
  const status = provider?.last_status || 'untested'
  if (status === 'ok') {
    return <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2.5 py-1 text-xs font-semibold text-emerald-700"><ShieldCheck className="h-3.5 w-3.5" /> Ready</span>
  }
  if (status === 'error') {
    return <span className="inline-flex items-center gap-1 rounded-full bg-rose-50 px-2.5 py-1 text-xs font-semibold text-rose-700">Needs attention</span>
  }
  return <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2.5 py-1 text-xs font-semibold text-slate-600">Untested</span>
}

export default function FilesProvidersTab({
  tr,
  loadingProviders,
  providers,
  loadProviders,
  testingProviderId,
  deletingProviderId,
  startEditProvider,
  testProvider,
  removeProvider,
  providerForm,
  providerMeta,
  providerOptions,
  selectedProviderMeta,
  setProviderForm,
  providerText,
  isKhmer,
  startCreateProvider,
  saveProvider,
  savingProvider,
}: FilesProvidersTabProps) {
  return (
    <div className="grid gap-4 xl:grid-cols-[1.2fr,0.8fr] 2xl:grid-cols-[1.3fr,0.7fr]">
      <section className="card p-4 sm:p-5">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-lg font-semibold text-slate-900 dark:text-white">{tr('library_ai_providers', 'AI Providers', 'AI Providers')}</h2>
            <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">{tr('ai_providers_hint', 'Store provider keys securely, keep them masked after save, and test each connection before using it on the website.', 'រក្សាទុកសោ provider ឲ្យមានសុវត្ថិភាព លាក់វាបន្ទាប់ពីរក្សាទុក ហើយសាកល្បងមុនប្រើនៅលើគេហទំព័រ។')}</p>
          </div>
          <button type="button" className="btn-secondary shrink-0 whitespace-nowrap text-sm" onClick={loadProviders}>
            <RefreshCw className="mr-2 inline h-4 w-4" />
            {tr('refresh', 'Refresh', 'ស្រស់ថ្មី')}
          </button>
        </div>

        <div className="mt-4 space-y-3">
          {loadingProviders ? <div className="rounded-2xl border border-dashed border-slate-200 px-4 py-8 text-center text-sm text-slate-400">{tr('loading_providers', 'Loading providers...', 'កំពុងផ្ទុក providers...')}</div> : null}
          {!loadingProviders && !providers.length ? <div className="rounded-2xl border border-dashed border-slate-200 px-4 py-8 text-center text-sm text-slate-500">{tr('no_ai_providers', 'No AI providers yet.', 'មិនទាន់មាន AI providers ទេ។')}</div> : null}
          {providers.map((provider) => (
            <article key={provider.id} className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
              <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="text-sm font-semibold text-slate-900">{provider.name}</div>
                    <ProviderStatus provider={provider} />
                    <span className="rounded-full bg-white px-2.5 py-1 text-xs font-medium text-slate-600">{provider.provider_label || provider.provider}</span>
                    <span className="rounded-full bg-white px-2.5 py-1 text-xs font-medium text-slate-600">{provider.default_model || 'No default model'}</span>
                  </div>
                  <div className="mt-2 text-xs text-slate-500">
                    {provider.account_email || 'No account email'}{provider.project_name ? ` · ${provider.project_name}` : ''}{provider.key_masked ? ` · ${provider.key_masked}` : ''}
                  </div>
                  <div className="mt-2 flex flex-wrap gap-2 text-[11px] text-slate-500">
                    <span className="rounded-full bg-white px-2.5 py-1">Priority {provider.priority}</span>
                    <span className="rounded-full bg-white px-2.5 py-1">{provider.requests_per_minute}/min</span>
                    <span className="rounded-full bg-white px-2.5 py-1">{provider.max_input_chars} chars</span>
                    <span className="rounded-full bg-white px-2.5 py-1">{provider.timeout_ms} ms timeout</span>
                  </div>
                  {provider.last_error ? <div className="ui-error-field mt-2"><Sentences text={provider.last_error} /></div> : null}
                  {provider.notes ? <div className="mt-2 text-sm text-slate-600">{provider.notes}</div> : null}
                </div>
                <div className="flex gap-2 overflow-x-auto pb-1">
                  <button type="button" className="btn-secondary shrink-0 whitespace-nowrap text-sm" onClick={() => startEditProvider(provider)}>
                    Edit
                  </button>
                  <button type="button" className="btn-secondary shrink-0 whitespace-nowrap text-sm" onClick={() => testProvider(provider.id)} disabled={testingProviderId != null}>
                    <TestTube2 className="mr-2 inline h-4 w-4" />
                    {testingProviderId === provider.id ? 'Testing...' : 'Test'}
                  </button>
                  <button type="button" className="btn-secondary shrink-0 whitespace-nowrap text-sm" onClick={() => removeProvider(provider)} disabled={deletingProviderId != null}>
                    <Trash2 className="mr-2 inline h-4 w-4" />
                    {deletingProviderId === provider.id ? 'Deleting...' : 'Delete'}
                  </button>
                </div>
              </div>
            </article>
          ))}
        </div>
      </section>

      <section className="card p-4 sm:p-5">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-slate-900">{providerForm.id ? 'Edit provider' : 'Add provider'}</h2>
            <p className="mt-1 text-sm text-slate-500">Only the API key is required for a new entry. Everything else helps you keep the accounts organized.</p>
          </div>
          <button type="button" className="btn-secondary shrink-0 whitespace-nowrap text-sm" onClick={startCreateProvider}>New</button>
        </div>

        <div className="mt-4 grid gap-4">
          <div>
            <label className="block text-sm font-medium text-slate-700">Provider</label>
            <AppSelect
              id="provider-form-provider"
              name="provider_form_provider"
              className="mt-1 w-full"
              buttonClassName="h-10 w-full rounded-xl text-sm"
              menuClassName="min-w-[14rem]"
              value={providerForm.provider}
              onChange={(nextProvider) => setProviderForm((current) => ({
                ...current,
                provider: nextProvider,
                provider_type: providerMeta?.[nextProvider]?.supportedTypes?.[0] || 'chat',
                default_model: providerMeta?.[nextProvider]?.defaultModel || '',
                priority: providerMeta?.[nextProvider]?.defaultPriority || 50,
                requests_per_minute: providerMeta?.[nextProvider]?.safeRequestsPerMinute || 10,
                max_input_chars: providerMeta?.[nextProvider]?.safeMaxInputChars || 1000,
                max_completion_tokens: providerMeta?.[nextProvider]?.safeMaxCompletionTokens || 1200,
                timeout_ms: providerMeta?.[nextProvider]?.safeTimeoutMs || 15000,
                cooldown_seconds: providerMeta?.[nextProvider]?.safeCooldownSeconds || 20,
              }))}
              ariaLabel="Provider"
              options={toProviderSelectOptions(providerOptions)}
            />
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="provider-form-name" className="block text-sm font-medium text-slate-700">{providerText.entryName}</label>
              <input id="provider-form-name" name="provider_form_name" className="input mt-1" value={providerForm.name} onChange={(event) => setProviderForm((current) => ({ ...current, name: event.target.value }))} placeholder={isKhmer ? 'គណនី Groq សំខាន់' : 'Groq main account'} />
            </div>
            <div>
              <label htmlFor="provider-form-type" className="block text-sm font-medium text-slate-700">{providerText.type}</label>
              <AppSelect
                id="provider-form-type"
                name="provider_form_type"
                className="mt-1 w-full"
                buttonClassName="h-10 w-full rounded-xl text-sm"
                menuClassName="min-w-[9rem]"
                value={providerForm.provider_type}
                onChange={(nextType) => setProviderForm((current) => ({ ...current, provider_type: nextType }))}
                ariaLabel={providerText.type}
                options={toProviderTypeOptions(selectedProviderMeta?.supportedTypes || ['chat'])}
              />
            </div>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="provider-form-email" className="block text-sm font-medium text-slate-700">{providerText.accountEmail}</label>
              <input id="provider-form-email" name="provider_form_email" className="input mt-1" value={providerForm.account_email} onChange={(event) => setProviderForm((current) => ({ ...current, account_email: event.target.value }))} />
            </div>
            <div>
              <label htmlFor="provider-form-project" className="block text-sm font-medium text-slate-700">{providerText.projectWorkspace}</label>
              <input id="provider-form-project" name="provider_form_project" className="input mt-1" value={providerForm.project_name} onChange={(event) => setProviderForm((current) => ({ ...current, project_name: event.target.value }))} />
            </div>
          </div>
          <div>
            <label htmlFor="provider-form-api-key" className="block text-sm font-medium text-slate-700">{providerText.apiKey}</label>
            <input id="provider-form-api-key" name="provider_form_api_key" className="input mt-1" value={providerForm.api_key} onChange={(event) => setProviderForm((current) => ({ ...current, api_key: event.target.value }))} placeholder={providerForm.id ? (isKhmer ? 'ទុកទទេ ដើម្បីរក្សាសោបច្ចុប្បន្ន' : 'Leave blank to keep the current key') : (isKhmer ? 'បិទភ្ជាប់សោ API' : 'Paste API key')} />
            <p className="mt-1 text-xs text-slate-500">{providerText.apiKeyHint}</p>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="provider-form-model" className="block text-sm font-medium text-slate-700">{providerText.defaultModel}</label>
              {selectedProviderMeta?.models ? (
                <AppSelect
                  id="provider-form-model"
                  name="provider_form_model"
                  className="mt-1 w-full"
                  buttonClassName="h-10 w-full rounded-xl text-sm"
                  value={providerForm.default_model || selectedProviderMeta.defaultModel || ''}
                  onChange={(nextModel) => setProviderForm((current) => ({ ...current, default_model: nextModel }))}
                  ariaLabel={providerText.defaultModel}
                  options={providerModelOptions(selectedProviderMeta, providerForm.default_model)}
                />
              ) : (
                <input id="provider-form-model" name="provider_form_model" className="input mt-1" value={providerForm.default_model} onChange={(event) => setProviderForm((current) => ({ ...current, default_model: event.target.value }))} placeholder={selectedProviderMeta?.defaultModel || ''} />
              )}
            </div>
            <div>
              <label htmlFor="provider-form-endpoint" className="block text-sm font-medium text-slate-700">{providerText.endpointOverride}</label>
              <input id="provider-form-endpoint" name="provider_form_endpoint" className="input mt-1" value={providerForm.endpoint_override} onChange={(event) => setProviderForm((current) => ({ ...current, endpoint_override: event.target.value }))} placeholder={selectedProviderMeta?.defaultEndpoint || ''} />
            </div>
          </div>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            <div>
              <label htmlFor="provider-form-priority" className="block text-sm font-medium text-slate-700">{providerText.priority}</label>
              <input id="provider-form-priority" name="provider_form_priority" className="input mt-1" type="number" min="1" max="999" value={providerForm.priority} onChange={(event) => setProviderForm((current) => ({ ...current, priority: event.target.value }))} />
              <p className="mt-1 text-xs text-slate-500">{providerText.priorityHint}</p>
            </div>
            <div>
              <label htmlFor="provider-form-rpm" className="block text-sm font-medium text-slate-700">{providerText.rpm}</label>
              <input id="provider-form-rpm" name="provider_form_requests_per_minute" className="input mt-1" type="number" min="1" max="120" value={providerForm.requests_per_minute} onChange={(event) => setProviderForm((current) => ({ ...current, requests_per_minute: event.target.value }))} />
            </div>
            <div>
              <label htmlFor="provider-form-max-input" className="block text-sm font-medium text-slate-700">{providerText.maxInput}</label>
              <input id="provider-form-max-input" name="provider_form_max_input_chars" className="input mt-1" type="number" min="200" max="4000" value={providerForm.max_input_chars} onChange={(event) => setProviderForm((current) => ({ ...current, max_input_chars: event.target.value }))} />
            </div>
            <div>
              <label htmlFor="provider-form-max-output" className="block text-sm font-medium text-slate-700">{providerText.maxOutput}</label>
              <input id="provider-form-max-output" name="provider_form_max_completion_tokens" className="input mt-1" type="number" min="128" max="8192" value={providerForm.max_completion_tokens} onChange={(event) => setProviderForm((current) => ({ ...current, max_completion_tokens: event.target.value }))} />
            </div>
            <div>
              <label htmlFor="provider-form-timeout" className="block text-sm font-medium text-slate-700">{providerText.timeout}</label>
              <input id="provider-form-timeout" name="provider_form_timeout_ms" className="input mt-1" type="number" min="3000" max="60000" step="500" value={providerForm.timeout_ms} onChange={(event) => setProviderForm((current) => ({ ...current, timeout_ms: event.target.value }))} />
            </div>
            <div>
              <label htmlFor="provider-form-cooldown" className="block text-sm font-medium text-slate-700">{providerText.cooldown}</label>
              <input id="provider-form-cooldown" name="provider_form_cooldown_seconds" className="input mt-1" type="number" min="5" max="300" value={providerForm.cooldown_seconds} onChange={(event) => setProviderForm((current) => ({ ...current, cooldown_seconds: event.target.value }))} />
            </div>
          </div>
          <div>
            <label htmlFor="provider-form-supported-models" className="block text-sm font-medium text-slate-700">{providerText.supportedModels}</label>
            <textarea id="provider-form-supported-models" name="provider_form_supported_models" className="input mt-1 resize-none" rows={4} value={providerForm.supported_models_text} onChange={(event) => setProviderForm((current) => ({ ...current, supported_models_text: event.target.value }))} placeholder={isKhmer ? 'មួយម៉ូដែលក្នុងមួយបន្ទាត់' : 'One model per line'} />
          </div>
          <div>
            <label htmlFor="provider-form-notes" className="block text-sm font-medium text-slate-700">{providerText.notes}</label>
            <textarea id="provider-form-notes" name="provider_form_notes" className="input mt-1 resize-none" rows={4} value={providerForm.notes} onChange={(event) => setProviderForm((current) => ({ ...current, notes: event.target.value }))} placeholder={isKhmer ? 'គោលបំណង ថវិកាប្រចាំខែ ឬពេលណាគួរប្រើ provider នេះ' : 'Purpose, monthly budget, or when to use this provider'} />
          </div>
          <label htmlFor="provider-form-enabled" className="flex items-center justify-between rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3">
            <span className="text-sm font-medium text-slate-700">{providerText.enabled}</span>
            <input id="provider-form-enabled" name="provider_form_enabled" type="checkbox" checked={providerForm.enabled} onChange={(event) => setProviderForm((current) => ({ ...current, enabled: event.target.checked }))} />
          </label>
          <button type="button" className="btn-primary text-sm" onClick={saveProvider} disabled={savingProvider}>
            <Save className="mr-2 inline h-4 w-4" />
            {savingProvider ? providerText.saving : (providerForm.id ? providerText.saveProvider : providerText.addProvider)}
          </button>
        </div>
      </section>
    </div>
  )
}
