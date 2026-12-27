import AppSelect from '../shared/AppSelect.tsx'
import type { ConfirmRequest } from '../shared/useConfirmDialog.tsx'

interface SessionIdleSettingProps {
  tr: (key: string, fallback: string) => string
  days: number
  choices: number[]
  disabled: boolean
  askToConfirm: (request: ConfirmRequest) => Promise<boolean>
  onSave: (days: number) => void
}

// One row on the Devices panel: how long a sign-in may go unused before it ends.
// The choices come from the Worker, which also decides who may change it.
export default function SessionIdleSetting({ tr, days, choices, disabled, askToConfirm, onSave }: SessionIdleSettingProps) {
  const label = tr('session_idle_label', 'End sign-ins not used for')
  const daysText = (count: number) => tr('session_idle_days_option', '{days} days').replace('{days}', String(count))
  const change = async (value: string) => {
    const next = Number(value)
    if (!choices.includes(next) || next === days) return
    const confirmed = await askToConfirm({
      title: tr('session_idle_confirm_title', 'Change when unused sign-ins end?'),
      message: tr('session_idle_confirm_message', 'A person whose sign-in ended signs in again. A device in use is not affected.'),
      items: [{ label, value: `${daysText(days)} → ${daysText(next)}` }],
    })
    if (confirmed) onSave(next)
  }
  return (
    <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-gray-200 px-3 py-2 dark:border-gray-700">
      <span className="text-sm text-gray-700 dark:text-gray-300">{label}</span>
      <AppSelect
        name="session_idle_days"
        value={days}
        options={choices.map((count) => ({ value: count, label: daysText(count) }))}
        onChange={(value) => { void change(value) }}
        ariaLabel={label}
        disabled={disabled}
        buttonClassName="h-9 text-sm"
      />
    </div>
  )
}
