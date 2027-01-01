import { useId, useState } from 'react'
import type { ComponentType, ReactNode } from 'react'
import ArrowRight from 'lucide-react/dist/esm/icons/arrow-right.js'
import Check from 'lucide-react/dist/esm/icons/check.js'
import Globe from 'lucide-react/dist/esm/icons/globe.js'
import Heart from 'lucide-react/dist/esm/icons/heart.js'
import Menu from 'lucide-react/dist/esm/icons/menu.js'
import MessageCircle from 'lucide-react/dist/esm/icons/message-circle.js'
import MoreHorizontal from 'lucide-react/dist/esm/icons/more-horizontal.js'
import Moon from 'lucide-react/dist/esm/icons/moon.js'
import ShoppingBag from 'lucide-react/dist/esm/icons/shopping-bag.js'
import Sun from 'lucide-react/dist/esm/icons/sun.js'
import User from 'lucide-react/dist/esm/icons/user.js'
import { ProtectedText } from './legal/LegalPages.tsx'
import { legalCopy } from './legal/legalContent.ts'
import PortalContactMenu, { FocusReturnMenu } from './PortalContactMenu.tsx'
import { PORTAL_SOCIAL_ICONS, PortalAppGroup, PortalContactRows, PortalSocialText } from './PortalSocialRow.tsx'
import type { SocialPlatform } from '../../utils/socialHandles.ts'
import { PORTAL_PRIMARY_COLORS } from './portalButtons.ts'
import type { PortalLanguageOption } from './portalLanguageOptions.ts'
import { groupByPlatform, safeContactHref } from './portalSocialLinks.ts'
import type { PortalContactChannel, PortalContactEntry } from './portalSocialLinks.ts'

type CopyFn = (key: string, fallback?: string, fallbackKm?: string) => string
type IconComponent = ComponentType<{ className?: string; 'aria-hidden'?: boolean | 'true' }>

/**
 * The storefront's one floating control (owner, 21 Nov 2026), fixed bottom-right. From 1888 px up (WIDE_DOCK_FROM) there is room BESIDE the content
 * for a stack of round 48 px buttons, top to bottom: Language, Theme, Account, Shop (List and Saved), Contact (a 128 px pill). Below that, at every
 * width, ONE round 56 px button opens a compact menu with the same things as rows, so the dock never covers a control. Nothing else sits in the
 * header row. The arithmetic: the page container is 1680 px wide with 56 px of padding, so beside the content there are (viewport - 1680) / 2 + 56 px;
 * the stack needs its 16 px offset + 128 px + 16 px of air = 160 px, which is reached at 1888 px (tests/storefrontFooterClearance.test.ts holds it).
 *
 * The dock sits under every sheet and dialog (z-[55] against the sheets' 60 and the lightbox's 90) and goes away while one is open
 * (`hidden`). It is never rendered by the Website Editor preview, which scrolls inside the admin shell.
 */
const FOCUS = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#7a5c22] dark:focus-visible:outline-[#d6b56b]'
const ROUND = `relative inline-flex shrink-0 items-center justify-center rounded-full border border-stone-300 bg-white text-[#23201b] shadow-md transition hover:bg-stone-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100 dark:hover:bg-neutral-800 ${FOCUS}`
const ROUND_WIDE = `${ROUND} h-12 w-12`
const ROUND_SMALL = `${ROUND} h-14 w-14`
const CONTACT_BUTTON = `inline-flex h-12 w-32 shrink-0 items-center justify-center gap-2 rounded-full text-sm font-semibold shadow-md transition ${FOCUS} ${PORTAL_PRIMARY_COLORS}`
const COUNT_BADGE = 'notranslate absolute -right-1 -top-1 flex h-5 min-w-5 items-center justify-center rounded-full bg-rose-700 px-1 text-[11px] font-bold leading-none text-white'
const ROW = `flex min-h-11 w-full items-center gap-3 px-4 text-left text-sm text-[#23201b] transition hover:bg-[#f6ece0] dark:text-neutral-100 dark:hover:bg-neutral-700 ${FOCUS}`
const ROW_ICON = 'h-4 w-4 shrink-0 text-[#7a5c22] dark:text-amber-300'

export type PortalDockProps = {
  copy: CopyFn
  darkMode: boolean
  /** A sheet, dialog or lightbox is open: the dock steps out of the way. */
  hidden?: boolean
  contactEntries: readonly PortalContactEntry[]
  onOpenAccount?: () => void
  accountSignedIn?: boolean
  /** The signed-in name, shown as the Account row's value on a phone. */
  accountName?: string
  onOpenList?: () => void
  onOpenWishlist?: () => void
  listCount?: number
  wishlistCount?: number
  /** 'viewport' (the live page): fixed bottom-right. 'frame' (the Website Editor preview): pinned to the bottom-right of the preview frame, the phone button only. */
  placement?: 'viewport' | 'frame'
  /** Off when the shop has switched the language tools off. */
  languageEnabled: boolean
  languageOptions: readonly PortalLanguageOption[]
  /** The active row of the language menu: one of the six values. */
  activeLanguage: string
  changePageLanguage: (language: string) => void
  toggleTheme: () => void
}

/** The six languages, the active one checked, and one short note line under them. Used by the wide Language button and the phone menu. */
export function LanguageOptions({ copy, options, active, onPick }: { copy: CopyFn; options: readonly PortalLanguageOption[]; active: string; onPick: (value: string) => void }) {
  const labelId = useId()
  return (
    <div className="w-60 max-w-[85vw] py-1" role="group" aria-labelledby={labelId} data-portal-language-menu="">
      <span id={labelId} className="sr-only">{copy('publicTranslation', 'Language tools')}</span>
      {options.map((option) => {
        const isActive = active === option.value
        return (
          <button
            key={option.value}
            type="button"
            aria-current={isActive ? 'true' : undefined}
            className={`flex min-h-11 w-full items-center justify-between gap-3 px-4 text-left text-sm transition hover:bg-stone-100 dark:hover:bg-neutral-800 ${isActive ? 'font-semibold text-[#7a5c22] dark:text-amber-300' : 'text-[#23201b] dark:text-neutral-200'}`}
            onClick={() => onPick(option.value)}
          >
            {/* Each label stays in its own script: a page translator must never rewrite it. */}
            <span translate="no" className="notranslate">{option.label}</span>
            <span className="flex items-center gap-2">
              {option.google ? (
                <span translate="no" className="notranslate rounded border border-stone-300 px-1 text-[10px] font-medium uppercase leading-4 tracking-wide text-stone-500 dark:border-neutral-600 dark:text-neutral-400">Google</span>
              ) : null}
              {isActive ? <Check aria-hidden="true" className="h-4 w-4 shrink-0" /> : null}
            </span>
          </button>
        )
      })}
      {/* Which languages Google writes and which are the shop's own text: a notice, not a control. It is the policy pages' official-text notice,
          read through the same resolver, so the picker and the policies always say the same thing. */}
      <p data-portal-google-note="" className="mx-3 mt-1 border-t border-stone-200 px-1 pb-1 pt-2 text-xs leading-6 text-stone-600 dark:border-neutral-700 dark:text-neutral-300">
        <ProtectedText text={legalCopy(copy, 'portal_legal_official_notice')} />
      </p>
    </div>
  )
}

function MenuRow({ icon: Icon, label, value, onClick, popup }: { icon: IconComponent; label: string; value?: ReactNode; onClick: () => void; popup?: boolean }) {
  return (
    <button type="button" className={ROW} onClick={onClick} aria-haspopup={popup ? true : undefined}>
      <Icon aria-hidden="true" className={ROW_ICON} />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {value !== undefined && value !== '' ? <span className="max-w-[45%] shrink-0 truncate text-xs text-stone-600 dark:text-neutral-300">{value}</span> : null}
    </button>
  )
}

/** The phone menu: Contact, My List, Saved, Account, Language, Theme. Contact and Language swap the rows for their own list, with a Back row on top. */
export function DockMenuContent({ props, closeMenu }: { props: PortalDockProps; closeMenu: () => void }) {
  const { copy, darkMode, contactEntries, languageEnabled, languageOptions, activeLanguage, changePageLanguage, toggleTheme } = props
  const [view, setView] = useState<'rows' | 'contact' | 'language'>('rows')
  const labelId = useId()
  const run = (action?: () => void) => () => {
    closeMenu()
    action?.()
  }
  const count = (value: number | undefined) => (value && value > 0 ? <span translate="no" className="notranslate">{value}</span> : '')

  if (view !== 'rows') {
    return (
      <div data-portal-dock-menu-view={view}>
        <button type="button" className={ROW} onClick={() => setView('rows')}>
          {/* arrow-right turned round: arrow-left is pinned to the sign-in icon chunk, which the storefront must not load. */}
          <ArrowRight aria-hidden="true" className={`${ROW_ICON} rotate-180`} />
          <span>{copy('back', 'Go back', 'ត្រឡប់')}</span>
        </button>
        {view === 'contact'
          ? <PortalContactRows entries={contactEntries} copy={copy} onNavigate={closeMenu} className="w-72 max-w-[85vw] pb-1" />
          : <LanguageOptions copy={copy} options={languageOptions} active={activeLanguage} onPick={(value) => { changePageLanguage(value); closeMenu() }} />}
      </div>
    )
  }

  const activeOption = languageOptions.find((option) => option.value === activeLanguage)
  const themeWord = darkMode ? copy('themeDark', 'Dark', 'ងងឹត') : copy('themeLight', 'Light', 'ភ្លឺ')
  return (
    <div className="w-72 max-w-[85vw] py-1" role="group" aria-labelledby={labelId} data-portal-dock-menu="">
      <span id={labelId} className="sr-only">{copy('dockMenu', 'Menu', 'ម៉ឺនុយ')}</span>
      {contactEntries.length > 0 ? <MenuRow icon={MessageCircle} label={copy('contactButton', 'Contact', 'ទាក់ទង')} onClick={() => setView('contact')} popup /> : null}
      {props.onOpenList ? <MenuRow icon={ShoppingBag} label={copy('bucketTitle', 'My List')} value={count(props.listCount)} onClick={run(props.onOpenList)} /> : null}
      {props.onOpenWishlist ? <MenuRow icon={Heart} label={copy('saved', 'Saved')} value={count(props.wishlistCount)} onClick={run(props.onOpenWishlist)} /> : null}
      {props.onOpenAccount ? (
        <MenuRow
          icon={User}
          label={copy('account', 'Account')}
          value={props.accountSignedIn && props.accountName ? <span translate="no" className="notranslate">{props.accountName}</span> : ''}
          onClick={run(props.onOpenAccount)}
        />
      ) : null}
      {languageEnabled ? (
        <MenuRow
          icon={Globe}
          label={copy('dockLanguage', 'Language', 'ភាសា')}
          value={<span translate="no" className="notranslate">{activeOption?.label || ''}</span>}
          onClick={() => setView('language')}
          popup
        />
      ) : null}
      <MenuRow
        icon={darkMode ? Moon : Sun}
        label={copy('dockTheme', 'Theme', 'របៀប')}
        value={<span key={darkMode ? 'dark' : 'light'} translate="no" className="notranslate">{themeWord}</span>}
        onClick={run(toggleTheme)}
      />
    </div>
  )
}

export default function PortalDock(props: PortalDockProps) {
  const { copy, darkMode, hidden = false, contactEntries, onOpenAccount, accountSignedIn = false, onOpenList, listCount = 0, languageEnabled, languageOptions, activeLanguage, changePageLanguage, toggleTheme } = props
  const frame = props.placement === 'frame'
  if (hidden) return null

  const themeLabel = darkMode ? copy('switch_to_light_mode', 'Switch to light mode') : copy('switch_to_dark_mode', 'Switch to dark mode')

  const menuButton = (
    <div data-portal-dock-small="" className={`pointer-events-auto ${frame ? '' : 'min-[1888px]:hidden'}`}>
      <FocusReturnMenu
        align="right"
        trigger={(
          <button type="button" data-portal-dock-button="menu" className={ROUND_SMALL} aria-label={copy('dockMenu', 'Menu', 'ម៉ឺនុយ')}>
            <Menu aria-hidden="true" className="h-6 w-6" />
            {listCount > 0 ? <span translate="no" className={COUNT_BADGE}>{listCount}</span> : null}
          </button>
        )}
        content={({ closeMenu }) => <DockMenuContent props={props} closeMenu={closeMenu} />}
      />
    </div>
  )
  // The preview frame scrolls inside the admin shell, so there the dock is a zero-height sticky row at the end of the preview with the button
  // pinned to its bottom-right: it follows the frame's own scroll, never the admin window.
  if (frame) {
    return (
      <div data-portal-dock="frame" className="pointer-events-none sticky bottom-4 z-[55] h-0">
        <div className="absolute bottom-0 right-4">{menuButton}</div>
      </div>
    )
  }

  return (
    <div
      data-portal-dock=""
      className="pointer-events-none fixed bottom-[calc(1rem+env(safe-area-inset-bottom))] right-[calc(1rem+env(safe-area-inset-right))] z-[55] max-[767px]:bottom-[max(calc(1rem+env(safe-area-inset-bottom)),calc(var(--install-band-clearance,0px)+0.5rem))]"
    >
      {/* From 1888 px: the stack, beside the content. The Contact button is the only filled one. */}
      <div data-portal-dock-wide="" className="pointer-events-auto hidden flex-col items-end gap-2 min-[1888px]:flex">
        {languageEnabled ? (
          <FocusReturnMenu
            align="right"
            trigger={(
              <button type="button" data-portal-dock-button="language" className={ROUND_WIDE} aria-label={copy('publicTranslation', 'Language tools')}>
                <Globe aria-hidden="true" className="h-5 w-5" />
              </button>
            )}
            content={({ closeMenu }) => (
              <LanguageOptions copy={copy} options={languageOptions} active={activeLanguage} onPick={(value) => { changePageLanguage(value); closeMenu() }} />
            )}
          />
        ) : null}
        <button key={darkMode ? 'to-light' : 'to-dark'} type="button" data-portal-dock-button="theme" className={ROUND_WIDE} onClick={toggleTheme} aria-label={themeLabel}>
          {darkMode ? <Sun aria-hidden="true" className="h-5 w-5" /> : <Moon aria-hidden="true" className="h-5 w-5" />}
        </button>
        {onOpenAccount ? (
          <button type="button" data-portal-dock-button="account" className={`${ROUND_WIDE} ${accountSignedIn ? 'text-emerald-700 dark:text-emerald-300' : ''}`} onClick={onOpenAccount} aria-label={copy('account', 'Account')}>
            <User aria-hidden="true" className="h-5 w-5" />
          </button>
        ) : null}
        {onOpenList ? (
          <button type="button" data-portal-dock-button="shop" className={ROUND_WIDE} onClick={onOpenList} aria-label={copy('bucketTitle', 'My List')}>
            <ShoppingBag aria-hidden="true" className="h-5 w-5" />
            {listCount > 0 ? <span translate="no" className={COUNT_BADGE}>{listCount}</span> : null}
          </button>
        ) : null}
        {contactEntries.length > 0 ? (
          <PortalContactMenu
            entries={contactEntries}
            copy={copy}
            align="right"
            trigger={(
              <button type="button" data-portal-contact-trigger="" data-portal-dock-button="contact" className={CONTACT_BUTTON} aria-label={copy('contactUs', 'Contact us', 'ទាក់ទងយើង')}>
                <MessageCircle aria-hidden="true" className="h-5 w-5" />
                <span translate="no" className="notranslate">{copy('contactButton', 'Contact', 'ទាក់ទង')}</span>
              </button>
            )}
          />
        ) : null}
      </div>

      {/* Below 1888 px: one round button; the count of the list rides on it. */}
      {menuButton}
    </div>
  )
}

const HEADER_BUTTON = `relative inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-stone-300 bg-white text-[#23201b] transition hover:bg-stone-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100 dark:hover:bg-neutral-800 ${FOCUS}`
const PANEL_ACTION = `inline-flex min-h-11 items-center justify-center rounded-full border border-stone-300 px-4 text-sm font-semibold text-[#23201b] transition hover:bg-[#f6ece0] dark:border-neutral-600 dark:text-neutral-100 dark:hover:bg-neutral-700 ${FOCUS}`

const PANEL_GROUP = `flex min-h-[60px] items-center gap-3 px-4 py-2 text-sm text-[#23201b] transition hover:bg-[#f6ece0] dark:text-neutral-100 dark:hover:bg-neutral-700 ${FOCUS}`

/** The Contact panel: one line per platform (icon, the real account name), then its actions: visit the page, send a direct message (a phone only calls). */
export function ContactPanelContent({ channels, copy, onNavigate }: { channels: readonly PortalContactChannel[]; copy: CopyFn; onNavigate?: () => void }) {
  const visit = copy('contactVisitPage', 'Visit page', 'មើលទំព័រ')
  const message = copy('contactSendMessage', 'Message', 'ផ្ញើសារ')
  const call = copy('contactCall', 'Call us', 'ហៅមកយើង')
  const action = (href: string, text: string, channel: PortalContactChannel, kind: string) => {
    const safe = safeContactHref(href)
    if (!safe) return null
    const external = !safe.startsWith('tel:')
    const accountName = channel.platform === 'phone' ? channel.label : `${channel.platformName} ${channel.label}`
    return (
      <a
        href={safe}
        target={external ? '_blank' : undefined}
        rel={external ? 'noopener noreferrer' : undefined}
        onClick={onNavigate}
        className={PANEL_ACTION}
        data-portal-contact-action={kind}
      >
        {text}
        <span className="sr-only">{': '}<PortalSocialText text={accountName} latin={channel.latin} /></span>
      </a>
    )
  }
  const line = (channel: PortalContactChannel, withIcon: boolean) => {
    const Icon = PORTAL_SOCIAL_ICONS[channel.platform as SocialPlatform]
    return (
      <li key={channel.key} data-portal-contact-platform={channel.platform} className={`grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 py-2 ${withIcon ? 'px-4' : 'pr-4'}`}>
        <span className="flex min-h-11 min-w-0 items-center gap-3 text-sm text-[#23201b] dark:text-neutral-100">
          {withIcon ? <Icon className="h-4 w-4 shrink-0 text-[#9c7a3c] dark:text-amber-300" /> : null}
          <PortalSocialText text={channel.label} latin={channel.latin} />
        </span>
        <span className="flex shrink-0 items-center gap-2">
          {action(channel.pageHref, visit, channel, 'visit')}
          {action(channel.messageHref, channel.messageKind === 'call' ? call : message, channel, channel.messageKind === 'call' ? 'call' : 'message')}
        </span>
      </li>
    )
  }
  return (
    <ul className="w-96 max-w-[92vw] divide-y divide-stone-200 py-1 dark:divide-neutral-700" aria-label={copy('contactUs', 'Contact us', 'ទាក់ទងយើង')} data-portal-contact-panel="">
      {groupByPlatform(channels).map((group) => (group.length === 1 ? line(group[0], true) : (
        <li key={group[0].platform}>
          <PortalAppGroup platform={group[0].platform} platformName={group[0].platformName} count={group.length} rowClass={PANEL_GROUP}>
            {group.map((channel) => line(channel, false))}
          </PortalAppGroup>
        </li>
      )))}
    </ul>
  )
}

function MoreMenuContent({ props, closeMenu }: { props: PortalHeaderControlsProps; closeMenu: () => void }) {
  const { copy, darkMode, languageOptions, activeLanguage, changePageLanguage, toggleTheme } = props
  const [view, setView] = useState<'rows' | 'language'>('rows')
  const activeOption = languageOptions.find((option) => option.value === activeLanguage)
  if (view === 'language') {
    return (
      <div data-portal-dock-menu-view="language">
        <button type="button" className={ROW} onClick={() => setView('rows')}>
          <ArrowRight aria-hidden="true" className={`${ROW_ICON} rotate-180`} />
          <span>{copy('back', 'Go back', 'ត្រឡប់')}</span>
        </button>
        <LanguageOptions copy={copy} options={languageOptions} active={activeLanguage} onPick={(value) => { changePageLanguage(value); closeMenu() }} />
      </div>
    )
  }
  return (
    <div className="w-72 max-w-[85vw] py-1" data-portal-header-more-menu="">
      <MenuRow icon={Globe} label={copy('dockLanguage', 'Language', 'ភាសា')} value={<span translate="no" className="notranslate">{activeOption?.label || ''}</span>} onClick={() => setView('language')} popup />
      <MenuRow
        icon={darkMode ? Moon : Sun}
        label={copy('dockTheme', 'Theme', 'របៀប')}
        value={<span key={darkMode ? 'dark' : 'light'}>{darkMode ? copy('themeDark', 'Dark', 'ងងឹត') : copy('themeLight', 'Light', 'ភ្លឺ')}</span>}
        onClick={() => { closeMenu(); toggleTheme() }}
      />
    </div>
  )
}

export type PortalHeaderControlsProps = Pick<PortalDockProps, 'copy' | 'darkMode' | 'onOpenAccount' | 'accountSignedIn' | 'onOpenWishlist' | 'wishlistCount' | 'languageEnabled' | 'languageOptions' | 'activeLanguage' | 'changePageLanguage' | 'toggleTheme'> & {
  contactChannels: readonly PortalContactChannel[]
  /** False in the staff preview: Language and Theme there would act on the staff app, so they are not drawn. */
  siteControls?: boolean
}

/**
 * The controls beside the shop name (owner, 4 Dec 2026): Contact, Saved, Account, Language and Theme are in the top row from the first paint. All five
 * fit from 360 px; only a narrower phone puts Language and Theme behind ONE overflow button, so the name keeps its room.
 */
export function PortalHeaderControls(props: PortalHeaderControlsProps) {
  const { copy, darkMode, contactChannels, onOpenAccount, accountSignedIn = false, onOpenWishlist, wishlistCount = 0, languageEnabled, languageOptions, activeLanguage, changePageLanguage, toggleTheme, siteControls = true } = props
  const themeLabel = darkMode ? copy('switch_to_light_mode', 'Switch to light mode') : copy('switch_to_dark_mode', 'Switch to dark mode')
  const themeButton = (hiddenOnPhone: boolean) => (
    <button type="button" data-portal-header-button="theme" className={`${HEADER_BUTTON} ${hiddenOnPhone ? 'max-[359px]:hidden' : ''}`} onClick={toggleTheme}>
      {darkMode ? <Sun aria-hidden="true" className="h-5 w-5" /> : <Moon aria-hidden="true" className="h-5 w-5" />}
      <span key={darkMode ? 'to-light' : 'to-dark'} className="pointer-events-none absolute inset-0 overflow-hidden opacity-0">{themeLabel}</span>
    </button>
  )
  return (
    <div data-portal-header-controls="" className="flex shrink-0 items-center gap-0.5 sm:gap-2">
      {contactChannels.length > 0 ? (
        <FocusReturnMenu
          align="right"
          trigger={(
            <button type="button" data-portal-contact-trigger="" data-portal-header-button="contact" className={`${HEADER_BUTTON} sm:w-auto sm:gap-2 sm:px-4`} aria-label={copy('contactUs', 'Contact us', 'ទាក់ទងយើង')}>
              <MessageCircle aria-hidden="true" className="h-5 w-5" />
              <span translate="no" className="notranslate max-sm:hidden text-sm font-semibold">{copy('contactButton', 'Contact', 'ទាក់ទង')}</span>
            </button>
          )}
          content={({ closeMenu }) => <ContactPanelContent channels={contactChannels} copy={copy} onNavigate={closeMenu} />}
        />
      ) : null}
      {onOpenWishlist ? (
        <button type="button" data-portal-header-button="saved" className={HEADER_BUTTON} onClick={onOpenWishlist} aria-label={copy('saved', 'Saved')}>
          <Heart aria-hidden="true" className="h-5 w-5" />
          {wishlistCount > 0 ? <span translate="no" className={COUNT_BADGE}>{wishlistCount}</span> : null}
        </button>
      ) : null}
      {onOpenAccount ? (
        <button type="button" data-portal-header-button="account" className={`${HEADER_BUTTON} ${accountSignedIn ? 'text-emerald-700 dark:text-emerald-300' : ''}`} onClick={onOpenAccount} aria-label={copy('account', 'Account')}>
          <User aria-hidden="true" className="h-5 w-5" />
        </button>
      ) : null}
      {!siteControls ? null : languageEnabled ? (
        <>
          <span className="max-[359px]:hidden">
            <FocusReturnMenu
              align="right"
              trigger={(
                <button type="button" data-portal-header-button="language" className={HEADER_BUTTON} aria-label={copy('publicTranslation', 'Language tools')}>
                  <Globe aria-hidden="true" className="h-5 w-5" />
                </button>
              )}
              content={({ closeMenu }) => (
                <LanguageOptions copy={copy} options={languageOptions} active={activeLanguage} onPick={(value) => { changePageLanguage(value); closeMenu() }} />
              )}
            />
          </span>
          {themeButton(true)}
          <span className="min-[360px]:hidden">
            <FocusReturnMenu
              align="right"
              trigger={(
                <button type="button" data-portal-header-button="more" className={HEADER_BUTTON} aria-label={copy('headerMore', 'More', 'ច្រើនទៀត')}>
                  <MoreHorizontal aria-hidden="true" className="h-5 w-5" />
                </button>
              )}
              content={({ closeMenu }) => <MoreMenuContent props={props} closeMenu={closeMenu} />}
            />
          </span>
        </>
      ) : themeButton(false)}
    </div>
  )
}
