import { useId, useState } from 'react'
import type { ComponentType, ReactNode } from 'react'
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.js'
import Globe from 'lucide-react/dist/esm/icons/globe.js'
import PhoneCall from 'lucide-react/dist/esm/icons/phone-call.js'
import { FacebookIcon, InstagramIcon, MessengerIcon, TelegramIcon, TikTokIcon, WhatsAppIcon } from '../shared/BrandIcons.tsx'
import { getKhmerTextProps } from '../../utils/scriptTypography.ts'
import type { SocialPlatform } from '../../utils/socialHandles.ts'
import { PRODUCT_INSET_CLASS } from './portalProductSurfaces.ts'
import { groupByPlatform } from './portalSocialLinks.ts'
import type { PortalContactEntry } from './portalSocialLinks.ts'

type IconComponent = ComponentType<{ className?: string }>
type CopyFn = (key: string, fallback?: string, fallbackKm?: string) => string

// The brand marks for every platform a contact row or a footer link can show (the header's chip row and the floating chat buttons are gone).
export const PORTAL_SOCIAL_ICONS: Record<SocialPlatform, IconComponent> = {
  website: Globe,
  facebook: FacebookIcon,
  instagram: InstagramIcon,
  telegram: TelegramIcon,
  messenger: MessengerIcon,
  whatsapp: WhatsAppIcon,
  tiktok: TikTokIcon,
  phone: PhoneCall,
}

/** Account names, numbers and domains stay Latin and untranslated; an owner label may be Khmer. */
export function PortalSocialText({ text, latin, className = '' }: { text: string; latin: boolean; className?: string }) {
  const wrap = `${className} [overflow-wrap:anywhere]`.trim()
  if (latin) return <span translate="no" lang="en" dir="ltr" className={`notranslate ${wrap}`}>{text}</span>
  return <span translate="no" {...getKhmerTextProps(text, `notranslate ${wrap}`)}>{text}</span>
}

/** One inline contact row: the inset tone with its border, the band tone on hover. The About address row wears the same recipe. */
const ROW = 'flex min-h-11 items-center gap-3 px-4 py-2 text-sm text-[#23201b] transition hover:bg-[#f6ece0] dark:text-neutral-100 dark:hover:bg-neutral-700'
export const PORTAL_CONTACT_ROW_INLINE = `${ROW} rounded-xl ${PRODUCT_INSET_CLASS}`

/**
 * Several accounts of one app take one row: its icon, its name and how many. Pressing the row opens the list of names under it (`children`), so
 * the page keeps its size until a visitor asks. One account never comes here: its row opens the account at once.
 */
export function PortalAppGroup({ platform, platformName, count, rowClass, iconClass = 'h-4 w-4 shrink-0 text-[#9c7a3c] dark:text-amber-300', children }: { platform: SocialPlatform; platformName: string; count: number; rowClass: string; iconClass?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const listId = useId()
  const Icon = PORTAL_SOCIAL_ICONS[platform]
  return (
    <>
      <button type="button" className={`${rowClass} w-full text-left`} aria-expanded={open} aria-controls={listId} onClick={() => setOpen((now) => !now)} data-portal-app-group={platform}>
        <Icon className={iconClass} />
        <span translate="no" className="notranslate min-w-0 flex-1">{platformName} <span className="text-stone-600 dark:text-neutral-300">{count}</span></span>
        <ChevronDown aria-hidden="true" className={`h-4 w-4 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      <ul id={listId} hidden={!open} className="pl-7">{open ? children : null}</ul>
    </>
  )
}

/**
 * The rows themselves: one tappable 44 px row per app (brand icon, then the real account name or number; the platform word is only the
 * accessible name), several accounts of one app folded into one row. The Contact panel shows the chat entries (Phone, Messenger, Telegram, WhatsApp); About shows the account entries; the
 * List page, the FAQ and "Forgot password?" show the chat entries inline where a Contact button used to be (`inline`).
 */
export function PortalContactRows({ entries, copy, onNavigate, className = '', inline = false }: { entries: readonly PortalContactEntry[]; copy: CopyFn; onNavigate?: () => void; className?: string; inline?: boolean }) {
  if (!entries.length) return null
  const rowClass = inline ? PORTAL_CONTACT_ROW_INLINE : ROW
  const row = (entry: PortalContactEntry, inGroup: boolean) => {
    const Icon = PORTAL_SOCIAL_ICONS[entry.platform]
    const external = !/^(?:tel|mailto):/i.test(entry.href)
    return (
      <li key={entry.href}>
        <a
          href={entry.href}
          target={external ? '_blank' : undefined}
          rel={external ? 'noreferrer noopener' : undefined}
          onClick={onNavigate}
          aria-label={entry.accessibleName}
          data-portal-contact-platform={entry.platform}
          className={inGroup ? ROW : rowClass}
        >
          {inGroup ? null : <Icon className="h-4 w-4 shrink-0 text-[#9c7a3c] dark:text-amber-300" />}
          <PortalSocialText text={entry.label} latin={entry.latin} />
        </a>
      </li>
    )
  }
  return (
    <ul className={className} aria-label={copy('contactUs', 'Contact us', 'ទាក់ទងយើង')} data-portal-contact-menu={inline ? undefined : 'true'} data-portal-contact-inline={inline ? 'true' : undefined}>
      {groupByPlatform(entries).map((group) => (group.length === 1 ? row(group[0], false) : (
        <li key={group[0].platform}>
          <PortalAppGroup platform={group[0].platform} platformName={group[0].platformName} count={group.length} rowClass={rowClass}>
            {group.map((entry) => row(entry, true))}
          </PortalAppGroup>
        </li>
      )))}
    </ul>
  )
}
