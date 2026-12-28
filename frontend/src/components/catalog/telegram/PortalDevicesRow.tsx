import { useEffect, useState } from 'react'
import { getPortalDevices, signOutOtherPortalDevices } from '../../../api/portalPublicTransport.ts'

type CopyFn = (key: string, fallback?: string, fallbackKm?: string) => string

// A row of the account summary: how many browsers are signed in to this account, and one button that signs the others out. The button
// is always there, whatever the count says or if it could not be read: it is the way to end a sign-in the customer does not know of.
export default function PortalDevicesRow({ copy }: { copy: CopyFn }) {
  const [count, setCount] = useState<number | null>(null)
  const [step, setStep] = useState<'idle' | 'busy' | 'done' | 'failed'>('idle')

  useEffect(() => {
    let gone = false
    getPortalDevices().then((answer) => { if (!gone) setCount(answer.count) }, () => {})
    return () => { gone = true }
  }, [])

  const signOutOthers = async () => {
    setStep('busy')
    try {
      await signOutOtherPortalDevices()
      setCount(1)
      setStep('done')
    } catch { setStep('failed') }
  }

  return (
    <div data-portal-devices-row="" className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2.5">
      <dt className="shrink-0 text-stone-600 dark:text-neutral-300">{copy('accountDevices', 'Devices', 'ឧបករណ៍')}</dt>
      <dd className="flex items-center gap-3 font-medium text-[#23201b] dark:text-neutral-100">
        <button type="button" onClick={() => { void signOutOthers() }} disabled={step === 'busy'} className="min-h-11 font-semibold underline underline-offset-2 disabled:opacity-60">
          {copy('devicesSignOutOthers', 'Sign out others', 'ចេញពីឧបករណ៍ផ្សេង')}
        </button>
        {count === null ? null : <span>{count}</span>}
      </dd>
      {step === 'done' ? <p role="status" className="w-full text-right text-xs text-stone-600 dark:text-neutral-300">{copy('devicesOthersOut', 'Other devices are signed out.', 'ឧបករណ៍ផ្សេងទៀតបានចេញពីគណនីហើយ។')}</p> : null}
      {step === 'failed' ? <p role="alert" className="w-full text-right text-xs text-rose-700 dark:text-rose-300">{copy('portalAccountGenericError', 'Something went wrong. Please try again.', 'មានបញ្ហា។ សូមព្យាយាមម្ដងទៀត។')}</p> : null}
    </div>
  )
}
