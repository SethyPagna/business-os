import { useState } from 'react'
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.js'
import { useApp as useAppFromContext } from '../../AppContext.tsx'
import { getFieldItems } from './constants'
import { receiptFlagOn } from '../../utils/receiptTemplateFlags.ts'

type ReceiptTemplate = Record<string, unknown>

type ReceiptFieldItem = {
  key: string
  label: string
  desc: string
  section: string
}

type ToggleProps = {
  label: string
  desc?: string
  value: boolean
  onChange: (value: boolean) => void
}

type AllFieldsPanelProps = {
  tpl: ReceiptTemplate
  setT: (key: string, value: boolean) => void
}

type AppTranslationContext = {
  t?: (key: string) => string
}

function Toggle({ label, desc, value, onChange }: ToggleProps) {
  return (
    <label className="flex cursor-pointer items-center gap-2 py-1.5" title={desc}>
      <div className="relative flex-shrink-0">
        <input type="checkbox" className="sr-only" checked={value} onChange={(event) => onChange(event.target.checked)} />
        <div className={`h-5 w-9 rounded-full transition-colors ${value ? 'bg-blue-600' : 'bg-gray-300 dark:bg-gray-600'}`} />
        <div className={`absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-white shadow transition-transform ${value ? 'translate-x-4' : ''}`} />
      </div>
      <div>
        <div className="text-sm font-medium text-gray-700 dark:text-gray-300">{label}</div>
      </div>
    </label>
  )
}

export default function AllFieldsPanel({ tpl, setT }: AllFieldsPanelProps) {
  const useApp = useAppFromContext as () => AppTranslationContext
  const { t } = useApp()
  const T = (key: string, fallback: string) => (typeof t === 'function' ? t(key) : fallback)
  const [search, setSearch] = useState('')
  const [expandedSections, setExpandedSections] = useState<Record<string, boolean>>({})
  const allFieldItems = getFieldItems(t ?? null) as ReceiptFieldItem[]

  const filtered = search.trim()
    ? allFieldItems.filter((field) => (
      field.label.toLowerCase().includes(search.toLowerCase())
      || field.desc.toLowerCase().includes(search.toLowerCase())
      || field.section.toLowerCase().includes(search.toLowerCase())
    ))
    : allFieldItems

  const bySection = filtered.reduce<Record<string, ReceiptFieldItem[]>>((accumulator, field) => {
    if (!accumulator[field.section]) accumulator[field.section] = []
    accumulator[field.section].push(field)
    return accumulator
  }, {})

  const toggleSection = (section: string) => setExpandedSections((current) => ({ ...current, [section]: !current[section] }))

  return (
    <div>
      <div className="mb-4">
        <label htmlFor="receipt-field-search" className="sr-only">
          {T('search_fields_placeholder', 'Search receipt fields')}
        </label>
        <input
          id="receipt-field-search"
          name="receipt_field_search"
          autoComplete="off"
          className="input text-sm"
          placeholder={T('search_fields_placeholder', 'Search receipt fields')}
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
      </div>

      <div className="space-y-3">
        {Object.entries(bySection).map(([section, fields]) => {
          const isOpen = search.trim() ? true : expandedSections[section] !== false
          return (
            <div key={section} className="card overflow-hidden">
              <button
                type="button"
                aria-expanded={isOpen}
                className="flex w-full items-center justify-between p-3 text-left transition-colors hover:bg-gray-50 dark:hover:bg-gray-700/50"
                onClick={() => toggleSection(section)}
              >
                <span className="text-sm font-semibold text-gray-800 dark:text-white">{section}</span>
                <span className="flex items-center gap-1 text-xs tabular-nums text-gray-500 dark:text-gray-400">
                  {fields.filter((field) => receiptFlagOn(tpl, field.key)).length} / {fields.length}
                  <ChevronDown className={`h-4 w-4 transition-transform ${isOpen ? 'rotate-180' : ''}`} aria-hidden="true" />
                </span>
              </button>
              {isOpen ? (
                <div className="grid grid-cols-1 gap-x-4 border-t border-gray-100 px-3 pb-2 sm:grid-cols-2 dark:border-gray-700">
                  {fields.map((field) => (
                    <Toggle
                      key={field.key}
                      label={field.label}
                      desc={field.desc}
                      value={receiptFlagOn(tpl, field.key)}
                      onChange={(value) => setT(field.key, value)}
                    />
                  ))}
                </div>
              ) : null}
            </div>
          )
        })}
      </div>
    </div>
  )
}
