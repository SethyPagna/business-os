import Sentences from '../shared/Sentences.tsx'
import RefreshCw from 'lucide-react/dist/esm/icons/refresh-cw.js'
import Save from 'lucide-react/dist/esm/icons/save.js'
import ShieldCheck from 'lucide-react/dist/esm/icons/shield-check.js'
import TestTube2 from 'lucide-react/dist/esm/icons/test-tube-2.js'
import Trash2 from 'lucide-react/dist/esm/icons/trash-2.js'
import type { Dispatch, SetStateAction } from 'react'
import AppSelect, { type AppSelectOption } from '../shared/AppSelect.tsx'
import { INVALID_INPUT_CLASS, RequiredMark } from '../shared/fieldMarks.tsx'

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
  startCreateProvider: () => void
  saveProvider: () => void | Promise<void>
  savingProvider: boolean
  /** A needed field that was empty when Save was pressed; it stops being marked as soon as it is filled. */
  missing?: { name: boolean; apiKey: boolean }
}

function ProviderStatus({ provider, tr }: { provider: AiProvider; tr: TranslateFn }) {
  const status = provider?.last_status || 'untested'
  if (status === 'ok') {
    return <span className="inline-flex items-center gap-1 rounded-md bg-emerald-50 px-2 py-0.5 text-xs font-semibold text-emerald-700"><ShieldCheck className="h-3.5 w-3.5" /> {tr('files_status_ready', 'Ready', 'រួចរាល់')}</span>
  }
  if (status === 'error') {
    return <span className="inline-flex items-center gap-1 rounded-md bg-rose-50 px-2 py-0.5 text-xs font-semibold text-rose-700">{tr('files_status_error', 'Check it', 'ត្រូវពិនិត្យ')}</span>
  }
  return <span className="inline-flex items-center gap-1 rounded-md bg-slate-100 px-2 py-0.5 text-xs font-semibold text-slate-600">{tr('files_status_untested', 'Not tested', 'មិនទាន់សាក')}</span>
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
  startCreateProvider,
  saveProvider,
  savingProvider,
  missing = { name: false, apiKey: false },
}: FilesProvidersTabProps) {
  const counted = (text: string, count: unknown) => text.replace('{count}', String(count ?? '-'))
  return (
    <div className="grid gap-4 xl:grid-cols-[1.2fr,0.8fr] 2xl:grid-cols-[1.3fr,0.7fr]">
      <section className="card p-4 sm:p-5">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-lg font-semibold text-slate-900 dark:text-white">{tr('files_ai_keys', 'AI keys', 'កូនសោ AI')}</h2>
            <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">{tr('files_keys_hint', 'A saved key is shown hidden. Test it before use.', 'កូនសោដែលរក្សាទុកត្រូវបានលាក់។ សូមសាកមុនប្រើ។')}</p>
          </div>
          <button type="button" className="btn-secondary shrink-0 whitespace-nowrap text-sm" onClick={loadProviders}>
            <RefreshCw className="mr-2 inline h-4 w-4" />
            {tr('refresh', 'Refresh', 'ផ្ទុកឡើងវិញ')}
          </button>
        </div>

        <div className="mt-4 space-y-3">
          {loadingProviders ? <div className="rounded-2xl border border-dashed border-slate-200 px-4 py-8 text-center text-sm text-slate-400">{tr('loading', 'Loading...', 'កំពុងផ្ទុក...')}</div> : null}
          {!loadingProviders && !providers.length ? <div className="rounded-2xl border border-dashed border-slate-200 px-4 py-8 text-center text-sm text-slate-500">{tr('files_no_keys', 'No AI keys yet.', 'មិនទាន់មានកូនសោ AI ទេ។')}</div> : null}
          {providers.map((provider) => (
            <article key={provider.id} className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
              <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="text-sm font-semibold text-slate-900">{provider.name}</div>
                    <ProviderStatus provider={provider} tr={tr} />
                    <span className="rounded-md bg-white px-2 py-0.5 text-xs font-medium text-slate-600">{provider.provider_label || provider.provider}</span>
                    <span className="rounded-md bg-white px-2 py-0.5 text-xs font-medium text-slate-600">{provider.default_model || tr('files_no_model', 'No default model', 'គ្មានម៉ូឌែលលំនាំដើម')}</span>
                  </div>
                  <div className="mt-2 text-xs text-slate-500">
                    {provider.account_email || tr('files_no_email', 'No account email', 'គ្មានអ៊ីមែលគណនី')}{provider.project_name ? ` · ${provider.project_name}` : ''}{provider.key_masked ? ` · ${provider.key_masked}` : ''}
                  </div>
                  <div className="mt-2 flex flex-wrap gap-2 text-[11px] text-slate-500">
                    <span className="rounded-md bg-white px-2 py-0.5">{counted(tr('files_priority_n', 'Priority {count}', 'អាទិភាព {count}'), provider.priority)}</span>
                    <span className="rounded-md bg-white px-2 py-0.5">{counted(tr('files_per_minute_n', '{count} per minute', '{count} ក្នុងមួយនាទី'), provider.requests_per_minute)}</span>
                    <span className="rounded-md bg-white px-2 py-0.5">{counted(tr('files_characters_n', '{count} characters', '{count} តួអក្សរ'), provider.max_input_chars)}</span>
                    <span className="rounded-md bg-white px-2 py-0.5">{counted(tr('files_timeout_n', 'Wait {count} ms', 'រង់ចាំ {count} ms'), provider.timeout_ms)}</span>
                  </div>
                  {provider.last_error ? <div className="ui-error-field mt-2"><Sentences text={provider.last_error} /></div> : null}
                  {provider.notes ? <div className="mt-2 text-sm text-slate-600">{provider.notes}</div> : null}
                </div>
                <div className="flex gap-2 overflow-x-auto pb-1">
                  <button type="button" className="btn-secondary shrink-0 whitespace-nowrap text-sm" onClick={() => startEditProvider(provider)}>
                    {tr('edit', 'Edit', 'កែ')}
                  </button>
                  <button type="button" className="btn-secondary shrink-0 whitespace-nowrap text-sm" onClick={() => testProvider(provider.id)} disabled={testingProviderId != null}>
                    <TestTube2 className="mr-2 inline h-4 w-4" />
                    {testingProviderId === provider.id ? tr('files_testing', 'Testing...', 'កំពុងសាក...') : tr('files_test', 'Test', 'សាក')}
                  </button>
                  <button type="button" className="btn-secondary shrink-0 whitespace-nowrap text-sm" onClick={() => removeProvider(provider)} disabled={deletingProviderId != null}>
                    <Trash2 className="mr-2 inline h-4 w-4" />
                    {deletingProviderId === provider.id ? tr('deleting', 'Deleting...', 'កំពុងលុប...') : tr('delete', 'Delete', 'លុប')}
                  </button>
                </div>
              </div>
            </article>
          ))}
        </div>
      </section>

      <section className="card p-4 sm:p-5">
        <div className="flex items-start justify-between gap-3">
          <h2 className="text-lg font-semibold text-slate-900">{providerForm.id ? tr('files_edit_key', 'Edit key', 'កែកូនសោ') : tr('files_add_key', 'Add key', 'បន្ថែមកូនសោ')}</h2>
          <button type="button" className="btn-secondary shrink-0 whitespace-nowrap text-sm" onClick={startCreateProvider}>{tr('files_new_key', 'New', 'ថ្មី')}</button>
        </div>

        <div className="mt-4 grid gap-4">
          <div>
            <label className="block text-sm font-medium text-slate-700">{tr('files_provider', 'AI service', 'សេវា AI')}</label>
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
              ariaLabel={tr('files_provider', 'AI service', 'សេវា AI')}
              options={toProviderSelectOptions(providerOptions)}
            />
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="provider-form-name" className="block text-sm font-medium text-slate-700">{providerText.entryName}<RequiredMark /></label>
              <input id="provider-form-name" name="provider_form_name" className={`input mt-1 ${missing.name ? INVALID_INPUT_CLASS : ''}`} aria-required="true" aria-invalid={missing.name || undefined} value={providerForm.name} onChange={(event) => setProviderForm((current) => ({ ...current, name: event.target.value }))} placeholder={tr('files_name_example', 'Groq main account', 'គណនី Groq សំខាន់')} />
              {missing.name ? <p className="ui-error-field mt-1">{tr('files_need_name', 'Enter a name.', 'សូមវាយឈ្មោះ។')}</p> : null}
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
            <label htmlFor="provider-form-api-key" className="block text-sm font-medium text-slate-700">{providerText.apiKey}<RequiredMark show={!providerForm.id} /></label>
            <input id="provider-form-api-key" name="provider_form_api_key" className={`input mt-1 ${missing.apiKey ? INVALID_INPUT_CLASS : ''}`} aria-required={!providerForm.id || undefined} aria-invalid={missing.apiKey || undefined} value={providerForm.api_key} onChange={(event) => setProviderForm((current) => ({ ...current, api_key: event.target.value }))} placeholder={providerForm.id ? tr('files_keep_key', 'Leave blank to keep the current key', 'ទុកទទេ ដើម្បីរក្សាសោបច្ចុប្បន្ន') : tr('files_paste_key', 'Paste API key', 'បិទភ្ជាប់សោ API')} />
            {missing.apiKey ? <p className="ui-error-field mt-1">{tr('files_need_key', 'Enter the API key.', 'សូមបញ្ចូលកូនសោ API។')}</p> : null}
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
            <textarea id="provider-form-supported-models" name="provider_form_supported_models" className="input mt-1 resize-none" rows={4} value={providerForm.supported_models_text} onChange={(event) => setProviderForm((current) => ({ ...current, supported_models_text: event.target.value }))} placeholder={tr('files_one_model', 'One model per line', 'មួយម៉ូឌែលក្នុងមួយបន្ទាត់')} />
          </div>
          <div>
            <label htmlFor="provider-form-notes" className="block text-sm font-medium text-slate-700">{providerText.notes}</label>
            <textarea id="provider-form-notes" name="provider_form_notes" className="input mt-1 resize-none" rows={4} value={providerForm.notes} onChange={(event) => setProviderForm((current) => ({ ...current, notes: event.target.value }))} placeholder={tr('files_notes_example', 'Purpose, budget or when to use it', 'គោលបំណង ថវិកា ឬពេលណាគួរប្រើ')} />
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
