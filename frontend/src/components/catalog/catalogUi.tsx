import { Fragment } from 'react'
import type { ComponentType, ReactNode } from 'react'
import { containsKhmerScript } from '../../utils/scriptTypography.ts'
import Sentences from '../shared/Sentences.tsx'

type StockStatus = 'out_of_stock' | 'low_stock' | 'in_stock' | string
type SummaryTone = 'blue' | 'dark' | 'green' | 'amber'
type SectionShellProps = {
  /** Omit (or pass a falsy value) to render the section with no heading --
   *  used where a chip/tab elsewhere already names the section, so a second
   *  "Products" heading right above the subtitle was pure repetition (owner,
   *  2026-09-18: "We already have products section so no need to say
   *  Products again"). The subtitle still prints on its own either way. */
  title?: ReactNode
  subtitle?: ReactNode
  action?: ReactNode
  children: ReactNode
}
type SummaryTileProps = {
  icon: ComponentType<{ className?: string }>
  label: ReactNode
  value: ReactNode
  tone?: SummaryTone
}
type StatusPillProps = {
  status: StockStatus
  copy: (key: string, fallback?: string) => ReactNode
}

function statusClass(status: StockStatus): string {
  if (status === 'out_of_stock') return 'text-rose-700 dark:text-rose-300'
  if (status === 'low_stock') return 'text-amber-700 dark:text-amber-300'
  return 'text-emerald-700 dark:text-emerald-300'
}

function statusDotClass(status: StockStatus): string {
  if (status === 'out_of_stock') return 'bg-rose-500'
  if (status === 'low_stock') return 'bg-amber-500'
  return 'bg-emerald-500'
}

/**
 * Props for a small label that is upper-cased and tracked in Latin. Khmer has
 * no case, tracking splits its clusters and 10px is unreadable, so Khmer text
 * gets 12px, normal case and no tracking instead.
 */
export function microLabelProps(
  text: unknown,
  className = '',
  latin = 'text-[10px] uppercase tracking-wide',
): { lang?: 'km'; className: string } {
  if (!containsKhmerScript(text)) return { className: [latin, className].filter(Boolean).join(' ') }
  return { lang: 'km', className: ['text-xs normal-case tracking-normal khmer-text', className].filter(Boolean).join(' ') }
}

/** Shared shell block for portal sections. */
export function SectionShell({ title, subtitle, action, children }: SectionShellProps) {
  return (
    <section className="py-5">
      <div className="mb-5 flex items-start justify-between gap-4">
        <div>
          {title ? <h2 className="text-lg font-semibold text-slate-900 dark:text-neutral-100">{title}</h2> : null}
          {subtitle ? <p className="mt-1 text-sm text-slate-500 dark:text-neutral-400"><Sentences text={subtitle} /></p> : null}
        </div>
        {action}
      </div>
      {children}
    </section>
  )
}

/** Summary metric tile used in top-level portal overview cards. */
export function SummaryTile({ icon: Icon, label, value, tone = 'dark' }: SummaryTileProps) {
  const tones = {
    blue: 'from-amber-500 to-amber-600 text-white dark:from-amber-500 dark:to-amber-600 dark:text-neutral-950',
    dark: 'from-slate-900 to-slate-700 text-white dark:from-neutral-800 dark:to-neutral-950 dark:border dark:border-amber-500/10',
    green: 'from-emerald-600 to-teal-600 text-white',
    amber: 'from-amber-500 to-orange-500 text-white',
  }

  return (
    <div className={`rounded-[24px] bg-gradient-to-br p-4 shadow-sm ${tones[tone]}`}>
      <div className="flex items-start justify-between gap-3">
        <div>
          <div {...microLabelProps(label, 'opacity-80', 'text-[11px] uppercase tracking-[0.18em]')}>{label}</div>
          <div className="mt-2 text-2xl font-semibold">{value}</div>
        </div>
        <div className="rounded-2xl bg-white/15 p-3">
          <Icon className="h-5 w-5" />
        </div>
      </div>
    </div>
  )
}

/** Stock status badge component for product and membership cards. */
export function StatusPill({ status, copy }: StatusPillProps) {
  // Real human fallbacks: the fallback used to be the copy KEY itself, so
  // any storefront without a configured copy override showed shoppers the
  // literal camelCase key ("lowStock") on every card badge.
  const [labelKey, fallback] = status === 'out_of_stock'
    ? ['outOfStock', 'Out of Stock']
    : status === 'low_stock'
      ? ['lowStock', 'Low Stock']
      : ['inStock', 'In Stock']

  const label = copy(labelKey, fallback)
  return (
    <span {...microLabelProps(label, `inline-flex items-center gap-1.5 rounded-full bg-white/95 px-2.5 py-1 font-semibold shadow-sm backdrop-blur dark:bg-neutral-900/90 ${statusClass(status)}`)}>
      <span className={`h-1.5 w-1.5 rounded-full ${statusDotClass(status)}`} aria-hidden="true" />
      {label}
    </span>
  )
}

// A sentence that quotes what the shopper typed: the term sits in its own span a page translator
// leaves alone, so the sentence around it is translated and the term stays exactly as typed. A
// template without the placeholder (a pack edit removed it) is shown as written.
export function withTypedTerm(template: string, placeholder: string, term: string): ReactNode {
  const parts = template.split(placeholder)
  if (parts.length < 2) return template
  return parts.map((part, index) => (
    <Fragment key={index}>
      {index > 0 ? <span translate="no" className="notranslate">{term}</span> : null}
      {part}
    </Fragment>
  ))
}
