import Bot from 'lucide-react/dist/esm/icons/bot.js'
import InfoHint from '../shared/InfoHint'
import { buildLogoImageStyle } from './logoImageStyle'
import ExternalLink from 'lucide-react/dist/esm/icons/external-link.js'
import Eye from 'lucide-react/dist/esm/icons/eye.js'
import Globe from 'lucide-react/dist/esm/icons/globe.js'
import Images from 'lucide-react/dist/esm/icons/images.js'
import PhoneCall from 'lucide-react/dist/esm/icons/phone-call.js'
import Plus from 'lucide-react/dist/esm/icons/plus.js'
import Search from 'lucide-react/dist/esm/icons/search.js'
import Send from 'lucide-react/dist/esm/icons/send.js'
import ShoppingBag from 'lucide-react/dist/esm/icons/shopping-bag.js'
import Sparkles from 'lucide-react/dist/esm/icons/sparkles.js'
import Upload from 'lucide-react/dist/esm/icons/upload.js'
import { Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { useApp, type AppContextCoreValue } from '../../app/AppContextCore.tsx'
import { ProductImg } from '../products/shared/primitives'
import AppSelect, { type AppSelectOption } from '../shared/AppSelect.tsx'
import { FacebookIcon, InstagramIcon, MessengerIcon } from '../shared/BrandIcons.tsx'
import ButtonGuidePopover from '../shared/ButtonGuidePopover'
import { CatalogPageProvider, useCatalogPageContext } from './CatalogPageContext'
import ImageField from './CatalogImageField'
import { SectionShell } from './catalogUi'
import DateEntryInput from '../shared/DateEntryInput.tsx'
import { PORTAL_ANNOUNCEMENT_MAX_LENGTH, portalAnnouncementIssues } from './portalAnnouncement.ts'
import { PRODUCT_CAUTION_SUGGESTED_TEXT, PRODUCT_NEED_MORE_DETAILS_SUGGESTED_TEXT } from './productDetailDefaultsText.ts'
import type { createInitialUploadState } from '../../utils/mediaUpload.ts'
import type { PrivateAiStatus } from './portalPrivateAi.ts'
import { lazyRetry } from '../../utils/lazyImport.ts'
import { createEditorText } from './editor/editorText.ts'
import { PORTAL_MAP_FRAME_REFERRER, PORTAL_MAP_FRAME_SANDBOX } from './portalEditorUtils.ts'
import EditorBar from './editor/EditorBar.tsx'
import {
  EDITOR_SECTIONS,
  SECTION_PICKER_ID,
  dirtySectionIds,
  editorFieldTarget,
  landingEditorSection,
  readStoredEditorSection,
  sectionTabId,
  writeStoredEditorSection,
  type EditorSection,
  type EditorSectionId,
} from './editor/editorSections.ts'
import { saveBarState, saveReviewRows, type SaveBlockedReason } from './editor/saveReview.ts'
import { useIsPageActive } from '../shared/pageActivity'
import { useConfirmDialog } from '../shared/useConfirmDialog'
import { useIsCompactViewport } from '../../utils/useViewport.ts'

const ManageAnnouncementStripModal = lazyRetry(() => import('./ManagePromotionsModal'), 'catalog-editor-announcement-strip-modal')
const ABOUT_IMAGE_DESCRIPTION_MAX_LENGTH = 200
const ABOUT_TITLE_MAX_LENGTH = 160
const ABOUT_TEXT_MAX_LENGTH = 4000
const ABOUT_BLOCKS_MAX = 30
const SAVED_FLASH_MS = 2000

type CatalogUploadState = ReturnType<typeof createInitialUploadState>
type DraftPrimitive = string | number | boolean | null | undefined
type DraftUpdateValue = string | number | boolean | null
type ColumnRange = readonly [min: number, max: number]
type EditorColumnLimits = { desktop: ColumnRange; phone: ColumnRange }

type CatalogEditorDraft = Record<string, DraftPrimitive> & {
  business_address?: string
  business_email?: string
  business_legal_name?: string
  business_registration_number?: string
  business_name?: string
  business_phone?: string
  customer_portal_about_content?: string
  customer_portal_about_image?: string | null
  customer_portal_about_image_alt?: string
  customer_portal_about_title?: string
  customer_portal_product_caution_default?: string
  customer_portal_product_need_more_details_default?: string
  customer_portal_address_link?: string
  customer_portal_ai_disclaimer?: string
  customer_portal_ai_intro?: string
  customer_portal_ai_prompt?: string
  customer_portal_ai_provider_id?: string | number
  customer_portal_ai_title?: string
  customer_portal_business_tagline?: string
  customer_portal_contact_messenger?: string
  customer_portal_contact_messenger_label?: string
  customer_portal_contact_telegram?: string
  customer_portal_contact_telegram_label?: string
  customer_portal_contact_instagram?: string
  customer_portal_contact_instagram_label?: string
  customer_portal_show_contact_instagram?: boolean
  customer_portal_contact_phone?: string
  customer_portal_contact_phone_label?: string
  customer_portal_contact_whatsapp?: string
  customer_portal_contact_whatsapp_label?: string
  customer_portal_cover_image?: string | null
  customer_portal_facebook?: string
  customer_portal_facebook_label?: string
  customer_portal_faq_title?: string
  customer_portal_favicon_image?: string | null
  customer_portal_google_maps_embed?: string
  customer_portal_grid_columns_auto?: boolean
  customer_portal_announcement_enabled?: boolean
  customer_portal_announcement_text_en?: string
  customer_portal_announcement_text_km?: string
  customer_portal_announcement_link?: string
  customer_portal_announcement_start?: string
  customer_portal_announcement_end?: string
  customer_portal_grid_columns_desktop?: string | number
  customer_portal_grid_columns_mobile?: string | number
  customer_portal_hero_gradient_end?: string
  customer_portal_hero_gradient_mid?: string
  customer_portal_hero_gradient_start?: string
  customer_portal_highlight_rank_limit?: string | number
  customer_portal_instagram?: string
  customer_portal_instagram_label?: string
  customer_portal_intro?: string
  customer_portal_language?: string
  customer_portal_logo_fit?: string
  customer_portal_logo_image?: string | null
  customer_portal_logo_position_x?: string | number
  customer_portal_logo_position_y?: string | number
  customer_portal_logo_size?: string | number
  customer_portal_logo_zoom?: string | number
  customer_portal_low_stock_threshold?: string | number
  customer_portal_out_of_stock_threshold?: string | number
  customer_portal_path?: string
  customer_portal_price_display?: string
  customer_portal_promotions_intro?: string
  customer_portal_promotions_title?: string
  customer_portal_public_url?: string
  customer_portal_refresh_seconds?: string | number
  customer_portal_stock_threshold_mode?: string
  customer_portal_submission_instructions?: string
  customer_portal_telegram?: string
  customer_portal_telegram_label?: string
  customer_portal_translations?: string
  customer_portal_website?: string
  customer_portal_website_label?: string
}

type CatalogProductOption = {
  id: number
  image?: string | null
  name?: string | null
  subtitle?: string | null
}

type CatalogPromoItem = {
  id: string
  body?: string
  ctaLabel?: string
  eyebrow?: string
  linkUrl?: string
  linkProductId?: string
  linkProductName?: string
  mediaUrl?: string | null
  subtitle?: string
  title?: string
}

type PromoLinkMode = 'none' | 'product' | 'url'

function promoLinkModeOf(item: CatalogPromoItem): PromoLinkMode {
  return item.linkProductId ? 'product' : (item.linkUrl ? 'url' : 'none')
}

function linkFieldsOutside(mode: PromoLinkMode): Partial<CatalogPromoItem> {
  return {
    ...(mode === 'url' ? {} : { linkUrl: '' }),
    ...(mode === 'product' ? {} : { linkProductId: '', linkProductName: '' }),
  }
}

type CatalogAboutBlock = {
  id: string
  body?: string
  mediaUrl?: string | null
  title?: string
  type?: string
}

type RefusedLink = { field: string; value: string }
// A refused Save that names its field: the bar opens the section holding it, focuses it and shows the sentence under it.
type SaveFailure = { field: string; message: string; id: number }

type CatalogFaqItem = {
  id: string
  answer?: string
  question?: string
}

type CatalogAiProvider = {
  default_model?: string | null
  id: string | number
  name?: string | null
  provider?: string | null
  provider_label?: string | null
}

function toAiProviderOptions(
  aiProviders: CatalogAiProvider[],
  autoLabel: string,
  noModelLabel: string,
): AppSelectOption[] {
  return [
    { value: '', label: autoLabel },
    ...aiProviders.map((provider) => ({
      value: String(provider.id),
      label: `${provider.name || provider.provider_label || provider.provider || provider.id} | ${provider.provider_label || provider.provider || 'Provider'} | ${provider.default_model || noModelLabel}`,
    })),
  ]
}



type CatalogPreviewConfig = {
  businessName?: string
  businessTagline?: string
}

type CatalogEditorSurfaceContext = {
  aboutBlocks: CatalogAboutBlock[]
  aboutImageRefused: boolean
  // The section asked for; '' until someone picks one. The surface resolves it against the sections this role can see.
  activeEditorSection: EditorSectionId | ''
  // Part 557 slice 8: the display tab bundles portal CONFIG (customer_portal)
  // and the POSTS editor (portal_posts); these gate the two halves so a
  // limited role only sees the part it can save.
  canEditConfig: boolean
  canEditPosts: boolean
  addAboutBlock: (type: string) => void
  addAiFaqStarterSet: () => void
  addFaqItem: () => void
  addFaqStarterSet: () => void
  addPromoItem: () => void
  aiProviders: CatalogAiProvider[]
  cancelPortalMediaUpload: (target: string) => void
  clearPortalMediaTarget: (target: string) => void
  copy: (key: string, fallback?: string, khmerFallback?: string) => string
  draftMapEmbedUrl: string
  dragAboutBlockId: string | null
  dragPromoItemId: string | null
  editorDirty: boolean
  editorDraft: CatalogEditorDraft
  editorLimits: EditorColumnLimits
  editorSaving: boolean
  editedKeys: ReadonlySet<string>
  editorSections: EditorSection[]
  refusedLink: RefusedLink | null
  faqItems: CatalogFaqItem[]
  generatedPublicUrl: string
  getAboutBlockLabel: (type?: string) => string
  getMediaUploadState: (target: string) => CatalogUploadState
  moveAboutBlockBefore: (dragId: string | null, targetId: string) => void
  movePromoItemBefore: (dragId: string | null, targetId: string) => void
  navigateTo: (page: string) => void
  normalizeHexColor: (value: DraftPrimitive, fallback: string) => string
  openFilePicker: (target: string, type: string, label: string) => void
  openPortalImage: (title: string, images: Array<string | null | undefined>, startIndex?: number) => void
  previewConfig: CatalogPreviewConfig
  // The assistant's prompt and provider: 'loaded' once the server answered.
  privateAiStatus: PrivateAiStatus
  products: unknown[]
  promoItems: CatalogPromoItem[]
  publicPortalUrl: string
  recommendedProductIds: number[]
  recommendedProductOptions: CatalogProductOption[]
  recommendedProductSearchInput: string
  recommendedProductSearchTerm: string
  removeAboutBlock: (id: string) => void
  removeFaqItem: (id: string) => void
  removePromoItem: (id: string) => void
  saveBlockedReason: SaveBlockedReason | null
  saveFailure: SaveFailure | null
  savePortalDraft: () => Promise<{ ok: boolean }>
  selectedRecommendedProductOptions: CatalogProductOption[]
  setActiveEditorSection: (section: EditorSectionId) => void
  setDraft: (key: string, value: DraftUpdateValue) => void
  setDragAboutBlockId: (id: string | null) => void
  setDragPromoItemId: (id: string | null) => void
  setRecommendedProductSearchInput: (value: string) => void
  setRecommendedProductSearchTerm: (value: string) => void
  toNumber: (value: DraftPrimitive, fallback?: number) => number
  toggleRecommendedProduct: (id: number) => void
  updateAboutBlock: (id: string, key: keyof CatalogAboutBlock, value: string) => void
  updateFaqItem: (id: string, key: keyof CatalogFaqItem, value: string) => void
  updatePromoItem: (id: string, key: keyof CatalogPromoItem, value: string) => void
  updatePromoItemFields: (id: string, fields: Partial<CatalogPromoItem>) => void
  uploadAboutBlockMedia: (id: string) => void
  uploadDraftImage: (target: string) => void
  uploadPromoItemMedia: (id: string) => void
}

type CatalogEditorSurfaceProps = {
  contextValue: unknown
}

// A stored count outside the range shows clamped and stays stored until edited; an empty field is an edit in progress.
function withinColumns(value: DraftPrimitive, [min, max]: ColumnRange): string {
  const typed = String(value ?? '').trim()
  const columns = Math.round(Number(typed))
  return typed && Number.isFinite(columns) ? String(Math.min(max, Math.max(min, columns))) : typed
}

// One role=alert line under a field a refused Save named.
function FieldAlert({ id, message }: { id: string; message: string }) {
  return message ? <p id={`${id}-error`} role="alert" className="mt-1 rounded-2xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{message}</p> : null
}

// The field itself, or for a picture (no text input when links are refused) the first control in its picker.
function focusEditorField(elementId: string) {
  const field = document.getElementById(elementId)
    ?? document.querySelector<HTMLElement>(`[data-testid="${elementId}-field"] :is(input, textarea, select, button)`)
  if (!field) return
  field.focus({ preventScroll: true })
  // Centre the field in the page scroller, below the sticky bar, and move nothing else: scrollIntoView also scrolls the app shell
  // around the scroller, which pushed the bar half out of the top of a phone's screen.
  const scroller = field.closest<HTMLElement>('.page-scroll')
  if (!scroller) {
    field.scrollIntoView({ block: 'center' })
    return
  }
  const barHeight = document.getElementById('portal-editor-bar')?.getBoundingClientRect().height ?? 0
  const room = scroller.getBoundingClientRect()
  const box = field.getBoundingClientRect()
  const target = barHeight + Math.max(0, (room.height - barHeight - box.height) / 2)
  scroller.scrollTop += box.top - room.top - target
}

// Density: a setting's title with its explanation folded into an InfoHint (i)
// instead of a paragraph of muted text under every field. Keeps the editor
// scannable -- the label is visible, the "why/how" is one tap away.
function HintLabel({ title, hint, className = 'text-sm font-medium text-slate-700 dark:text-slate-200' }: { title: string; hint: string; className?: string }) {
  return (
    <div className="flex items-center gap-1.5">
      <span className={className}>{title}</span>
      <InfoHint label={title} text={hint} />
    </div>
  )
}

// A textarea whose premade wording (productDetailDefaultsText.ts) is offered
// as the placeholder AND as a one-tap "Use suggested text" that writes it
// into the draft. The button shows only while the field is empty: once the
// owner has typed (or accepted) something, a tap must not overwrite it. The
// value still reaches settings through the normal Save path only.
function SuggestedTextField({ id, settingKey, label, suggestedText, applyLabel, value, setDraft }: {
  id: string
  settingKey: string
  label: string
  suggestedText: string
  applyLabel: string
  value: string
  setDraft: (key: string, value: DraftUpdateValue) => void
}) {
  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={id} className="block text-sm font-medium text-slate-700">{label}</label>
        {value.trim() ? null : (
          <button
            type="button"
            className="btn-secondary inline-flex items-center gap-1 px-2 py-1 text-xs"
            onClick={() => setDraft(settingKey, suggestedText)}
          >
            <Sparkles className="h-3.5 w-3.5" />
            {applyLabel}
          </button>
        )}
      </div>
      <textarea
        id={id}
        name={settingKey}
        className="input resize-none"
        rows={4}
        placeholder={suggestedText}
        value={value}
        onChange={(event) => setDraft(settingKey, event.target.value)}
      />
    </div>
  )
}

export default function CatalogEditorSurface({ contextValue }: CatalogEditorSurfaceProps) {
  return (
    <CatalogPageProvider value={contextValue}>
      <CatalogEditorSurfaceContent />
    </CatalogPageProvider>
  )
}

function CatalogEditorSurfaceContent() {
  const {
    aboutBlocks,
    aboutImageRefused,
    activeEditorSection: requestedSection,
    canEditConfig,
    canEditPosts,
    addAboutBlock,
    addAiFaqStarterSet,
    addFaqItem,
    addFaqStarterSet,
    addPromoItem,
    aiProviders,
    cancelPortalMediaUpload,
    clearPortalMediaTarget,
    copy,
    draftMapEmbedUrl,
    dragAboutBlockId,
    dragPromoItemId,
    editedKeys,
    editorDirty,
    editorDraft,
    editorLimits,
    editorSaving,
    editorSections,
    refusedLink,
    faqItems,
    generatedPublicUrl,
    getAboutBlockLabel,
    getMediaUploadState,
    moveAboutBlockBefore,
    movePromoItemBefore,
    navigateTo,
    normalizeHexColor,
    openFilePicker,
    openPortalImage,
    previewConfig,
    privateAiStatus,
    products,
    promoItems,
    publicPortalUrl,
    recommendedProductIds,
    recommendedProductOptions,
    recommendedProductSearchInput,
    recommendedProductSearchTerm,
    removeAboutBlock,
    removeFaqItem,
    removePromoItem,
    saveBlockedReason,
    saveFailure,
    savePortalDraft,
    selectedRecommendedProductOptions,
    setActiveEditorSection,
    setDraft,
    setDragAboutBlockId,
    setDragPromoItemId,
    setRecommendedProductSearchInput,
    setRecommendedProductSearchTerm,
    toNumber,
    toggleRecommendedProduct,
    updateAboutBlock,
    updateFaqItem,
    updatePromoItem,
    updatePromoItemFields,
    uploadAboutBlockMedia,
    uploadDraftImage,
    uploadPromoItemMedia,
  } = useCatalogPageContext<CatalogEditorSurfaceContext>()
  const { t, language, hasFeature } = useApp() as Pick<AppContextCoreValue, 't' | 'language' | 'hasFeature'>
  const assistantAllowed = hasFeature('ai')
  const ed = useMemo(() => createEditorText(t, language), [t, language])
  const announcementIssues = portalAnnouncementIssues({ link: editorDraft.customer_portal_announcement_link, start: editorDraft.customer_portal_announcement_start, end: editorDraft.customer_portal_announcement_end })
  const linkInvalid = ed('web_editor_link_invalid', 'Use a full https:// link or a picture from this site.', 'សូមប្រើតំណ https:// ពេញលេញ ឬរូបភាពពីគេហទំព័រនេះ។')
  const linkRefused = (field: string, value: unknown) => refusedLink?.field === field && refusedLink.value === String(value ?? '').trim()
  const aboutBlocksFull = aboutBlocks.length >= ABOUT_BLOCKS_MAX
  const [showAnnouncementStripModal, setShowAnnouncementStripModal] = useState(false)
  const [promoLinkModes, setPromoLinkModes] = useState<Record<string, PromoLinkMode>>({})
  useEffect(() => {
    if (!editorDirty) setPromoLinkModes({})
  }, [editorDirty])
  // Until the server's stored values arrive, the fields show nothing and are
  // locked, so nothing can be typed over a value the editor has not seen.
  const privateAiLocked = privateAiStatus !== 'loaded'
  const privateAiNotice = privateAiStatus === 'failed' ? copy('failed_to_load_data', 'Failed to load data') : copy('loading', 'Loading...')
  // The seller-identity fields the public site's legal pages print, named
  // in the words of their own inputs below so the owner never has to guess
  // which of the five is empty. This summary is the ONLY place the gap is
  // shown: the storefront renders no notice (owner, 2026-09-14).
  const missingSellerFieldLabels = [
    [editorDraft.business_legal_name, copy('portal_legal_editor_legal_name', 'Registered business name')],
    [editorDraft.business_registration_number, copy('portal_legal_editor_registration', 'Business registration number')],
    [editorDraft.business_address, ed('web_editor_address', 'Address', 'អាសយដ្ឋាន')],
    [editorDraft.business_phone, ed('web_editor_phone', 'Phone', 'ទូរស័ព្ទ')],
    [editorDraft.business_email, ed('web_editor_email', 'Email', 'អ៊ីមែល')],
  ].filter(([value]) => !String(value || '').trim()).map(([, label]) => label)
  const sellerIdentityGap = [editorDraft.business_legal_name, editorDraft.business_address, editorDraft.business_email].some((value) => !String(value || '').trim())

  const sectionLabel = (id: EditorSectionId) => {
    const section = EDITOR_SECTIONS.find((candidate) => candidate.id === id)
    return section ? ed(...section.label) : id
  }

  // ---- the bar: sections, the five save states, the review --------------------------------------------------------------
  const compact = useIsCompactViewport()
  const pageActive = useIsPageActive('catalog')
  const { askToConfirm, confirmDialog } = useConfirmDialog(t)
  const visibleSections = EDITOR_SECTIONS.filter((section) => editorSections.includes(section.id))
  const visibleIds = visibleSections.map((section) => section.id)
  // The editor opens on the section it was left on if this role can see it, else on the first one it can.
  const [storedSection] = useState(readStoredEditorSection)
  const activeEditorSection = visibleIds.find((id) => id === requestedSection) ?? landingEditorSection(storedSection, visibleIds)
  const selectSection = (id: EditorSectionId) => {
    setActiveEditorSection(id)
    writeStoredEditorSection(id)
  }
  const [savedFlash, setSavedFlash] = useState(false)
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => {
    if (savedTimer.current) clearTimeout(savedTimer.current)
  }, [])
  const flashSaved = () => {
    setSavedFlash(true)
    if (savedTimer.current) clearTimeout(savedTimer.current)
    savedTimer.current = setTimeout(() => setSavedFlash(false), SAVED_FLASH_MS)
  }
  const barState = saveBarState({ dirty: editorDirty, saving: editorSaving, blockedReason: saveBlockedReason, savedFlash })
  // The write runs the latest savePortalDraft (as the leave guard does), not the one from the render that opened the review.
  const savePortalDraftRef = useRef(savePortalDraft)
  savePortalDraftRef.current = savePortalDraft
  // Save (and Ctrl/Cmd+S) review first, then write. The leave guard's "Save & Leave" calls savePortalDraft directly and skips this.
  const requestSave = async () => {
    if (barState !== 'changed') return
    const rows = saveReviewRows(editedKeys, visibleIds)
    const confirmed = rows.length === 0 || await askToConfirm({
      title: ed('web_editor_review_title', 'Save these changes?', 'រក្សាទុកការផ្លាស់ប្ដូរទាំងនេះ?'),
      items: rows.map(({ id, count }) => ({
        label: sectionLabel(id),
        value: ed('web_editor_changes_count', 'Changes: {n}', 'ការផ្លាស់ប្ដូរ {n}').replace('{n}', String(count)),
      })),
      confirmLabel: ed('web_editor_save', 'Save', 'រក្សាទុក'),
    })
    if (!confirmed) return
    const result = await savePortalDraftRef.current()
    if (result.ok) flashSaved()
  }
  const requestSaveRef = useRef(requestSave)
  requestSaveRef.current = requestSave
  useEffect(() => {
    if (!pageActive) return undefined
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        void requestSaveRef.current()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [pageActive])

  // A refused Save: open the section holding the field, then (once it is on screen) focus the field.
  const [focusRequest, setFocusRequest] = useState<string | null>(null)
  useEffect(() => {
    if (!saveFailure) return
    const target = editorFieldTarget(saveFailure.field, { promo: promoItems.map((item) => item.id), about: aboutBlocks.map((block) => block.id) })
    if (!target) return
    setActiveEditorSection(target.section)
    setFocusRequest(target.elementId)
  }, [saveFailure])
  useEffect(() => {
    if (!focusRequest) return
    focusEditorField(focusRequest)
    setFocusRequest(null)
  }, [focusRequest])
  const failedField = (field: string) => (saveFailure?.field === field ? saveFailure.message : '')
  // Each section is a tab panel named by what opened it: its tab from 768 px, the picker button below.
  const panel = (id: EditorSectionId) => ({ role: 'tabpanel', 'aria-labelledby': compact ? SECTION_PICKER_ID : sectionTabId(id) }) as const

  return (
    <aside id="portal-editor-top" className="min-h-0 max-w-full space-y-4 overflow-x-clip pb-[calc(4.5rem+env(safe-area-inset-bottom))] md:pb-0">
      <EditorBar
        ed={ed}
        compact={compact}
        sections={visibleSections}
        activeSection={activeEditorSection}
        dirtySections={dirtySectionIds(editedKeys)}
        sellerMissing={missingSellerFieldLabels.length > 0}
        state={barState}
        blockedReason={saveBlockedReason}
        onSelectSection={selectSection}
        onSave={requestSave}
      />
      <SectionShell
        title={ed('web_editor_page_title', 'Website Editor', 'កម្មវិធីកែសម្រួលគេហទំព័រ')}
        subtitle={copy('studioHint', 'Edit the customer-facing website here. The public page remains read-only.')}
      >
        <div className="space-y-5 dark:[&_.border-slate-200]:border-slate-700 dark:[&_.border-slate-300]:border-slate-700 dark:[&_.bg-white]:bg-slate-950/80 dark:[&_.bg-slate-50]:bg-slate-900/60 dark:[&_.bg-slate-100]:bg-slate-800 dark:[&_.text-slate-900]:text-slate-100 dark:[&_.text-slate-700]:text-slate-200 dark:[&_.text-slate-600]:text-slate-300 dark:[&_.text-slate-500]:text-slate-400 dark:[&_.text-slate-400]:text-slate-500 dark:[&_.input]:border-slate-700 dark:[&_.input]:bg-slate-950 dark:[&_.input]:text-slate-100 dark:[&_.input]:placeholder:text-slate-500 dark:[&_video]:bg-slate-950">
          <div id="portal-section-shop" className={activeEditorSection === 'shop' ? 'grid min-w-0 gap-4 rounded-2xl border border-slate-200 bg-slate-50 p-4' : 'hidden'} {...panel('shop')}>
            <div data-testid="portal-business-identity-grid" className="grid min-w-0 gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="portal-business-name" className="block text-sm font-medium text-slate-700">{copy('businessName', 'Business name')}</label>
                <input id="portal-business-name" name="business_name" autoComplete="organization" className="input" value={editorDraft.business_name || ''} onChange={(event) => setDraft('business_name', event.target.value)} />
              </div>
              <div>
                <label htmlFor="portal-business-tagline" className="block text-sm font-medium text-slate-700">{copy('businessTagline', 'Short tagline')}</label>
                <input id="portal-business-tagline" name="customer_portal_business_tagline" autoComplete="off" className="input" value={editorDraft.customer_portal_business_tagline || ''} onChange={(event) => setDraft('customer_portal_business_tagline', event.target.value)} />
              </div>
            </div>
            <div>
              <label htmlFor="portal-intro" className="block text-sm font-medium text-slate-700">{copy('portalIntro', 'Website intro')}</label>
              <textarea id="portal-intro" name="customer_portal_intro" autoComplete="off" className="input resize-none" rows={3} value={editorDraft.customer_portal_intro || ''} onChange={(event) => setDraft('customer_portal_intro', event.target.value)} />
            </div>
            <div className="grid min-w-0 gap-4 2xl:grid-cols-2">
              <ImageField
                label={ed('web_editor_logo', 'Logo', 'រូបសញ្ញា')}
                value={editorDraft.customer_portal_logo_image}
                fieldId="portal-logo-image"
                onUpload={() => uploadDraftImage('customer_portal_logo_image')}
                onCancelUpload={() => cancelPortalMediaUpload('customer_portal_logo_image')}
                onChooseExisting={() => openFilePicker('customer_portal_logo_image', 'image', ed('web_editor_logo', 'Logo', 'រូបសញ្ញា'))}
                onChange={(value) => setDraft('customer_portal_logo_image', value)}
                onClear={() => clearPortalMediaTarget('customer_portal_logo_image')}
                onPreview={() => openPortalImage(ed('web_editor_logo', 'Logo', 'រូបសញ្ញា'), [editorDraft.customer_portal_logo_image])}
                uploadLabel={copy('uploadImage', 'Upload image')}
                chooseLabel={copy('openFiles', 'Files')}
                clearLabel={copy('clearImage', 'Clear')}
                previewLabel={copy('openGallery', 'Open image gallery')}
                hint={copy('portalImageUploadHint', 'Upload stores a short file path, so website settings stay clean.')}
                cancelLabel={copy('cancelUpload', 'Cancel upload')}
                uploadingLabel={copy('uploading', 'Uploading...')}
                uploadedQueuedLabel={copy('portalUploadQueued', 'Uploaded. Background optimization is running now.')}
                uploadedReadyLabel={copy('portalUploadReady', 'Uploaded and ready.')}
                uploadState={getMediaUploadState('customer_portal_logo_image')}
                error={linkRefused('customer_portal_logo_image', editorDraft.customer_portal_logo_image) ? linkInvalid : ''}
              />
              {/* The portal editor no longer sets a favicon / browser-tab
                  icon: that is DEFAULT app branding now, not per-portal (see
                  CatalogPage's removed favicon effect and the PWA fix). The
                  editor customizes only the in-page LOGO above. */}
              <div className="grid min-w-0 gap-4">
                <label className="flex items-center justify-between rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3" htmlFor="portal-show-logo">
                  <span className="text-sm font-medium text-slate-700">{copy('showLogo', 'Show logo')}</span>
                  <input id="portal-show-logo" name="customer_portal_show_logo" type="checkbox" checked={!!editorDraft.customer_portal_show_logo} onChange={(event) => setDraft('customer_portal_show_logo', event.target.checked)} />
                </label>
                <div data-testid="portal-logo-controls-grid" className="grid min-w-0 gap-3 rounded-2xl border border-slate-200 bg-slate-50 p-4 sm:grid-cols-2 xl:grid-cols-3">
                <label className="block">
                  <span className="text-sm font-medium text-slate-700">{copy('logoSize', 'Logo size')}</span>
                  <input
                    id="portal-logo-size"
                    name="customer_portal_logo_size"
                    className="mt-2 w-full accent-slate-950"
                    type="range"
                    min="48"
                    max="144"
                    step="4"
                    value={editorDraft.customer_portal_logo_size || '80'}
                    onChange={(event) => setDraft('customer_portal_logo_size', event.target.value)}
                  />
                  <span className="mt-1 block text-xs text-slate-500">{editorDraft.customer_portal_logo_size || '80'}px</span>
                </label>
                <label className="block">
                  <span className="text-sm font-medium text-slate-700">{copy('logoFit', 'Logo fit')}</span>
                  <AppSelect
                    id="portal-logo-fit"
                    name="customer_portal_logo_fit"
                    value={editorDraft.customer_portal_logo_fit || 'cover'}
                    onChange={(nextValue) => setDraft('customer_portal_logo_fit', nextValue)}
                    ariaLabel={copy('logoFit', 'Logo fit')}
                    className="mt-2 w-full"
                    buttonClassName="h-10 w-full"
                    menuClassName="min-w-[10rem]"
                    options={[
                      { value: 'contain', label: copy('fitContain', 'Fit inside') },
                      { value: 'cover', label: copy('fitCover', 'Fill frame') },
                    ]}
                  />
                </label>
                <label className="block">
                  <span className="text-sm font-medium text-slate-700">{copy('logoZoom', 'Logo zoom')}</span>
                  <input
                    id="portal-logo-zoom"
                    name="customer_portal_logo_zoom"
                    className="mt-2 w-full accent-slate-950"
                    type="range"
                    min="80"
                    max="180"
                    step="5"
                    value={editorDraft.customer_portal_logo_zoom || '100'}
                    onChange={(event) => setDraft('customer_portal_logo_zoom', event.target.value)}
                  />
                  <span className="mt-1 block text-xs text-slate-500">{editorDraft.customer_portal_logo_zoom || '100'}%</span>
                </label>
                <label className="block">
                  <span className="text-sm font-medium text-slate-700">{copy('logoPositionX', 'Horizontal position')}</span>
                  <input
                    id="portal-logo-position-x"
                    name="customer_portal_logo_position_x"
                    className="mt-2 w-full accent-slate-950"
                    type="range"
                    min="0"
                    max="100"
                    step="1"
                    value={editorDraft.customer_portal_logo_position_x || '50'}
                    onChange={(event) => setDraft('customer_portal_logo_position_x', event.target.value)}
                  />
                  <span className="mt-1 block text-xs text-slate-500">{editorDraft.customer_portal_logo_position_x || '50'}%</span>
                </label>
                <label className="block">
                  <span className="text-sm font-medium text-slate-700">{copy('logoPositionY', 'Vertical position')}</span>
                  <input
                    id="portal-logo-position-y"
                    name="customer_portal_logo_position_y"
                    className="mt-2 w-full accent-slate-950"
                    type="range"
                    min="0"
                    max="100"
                    step="1"
                    value={editorDraft.customer_portal_logo_position_y || '50'}
                    onChange={(event) => setDraft('customer_portal_logo_position_y', event.target.value)}
                  />
                  <span className="mt-1 block text-xs text-slate-500">{editorDraft.customer_portal_logo_position_y || '50'}%</span>
                </label>
                </div>
                {editorDraft.customer_portal_logo_image ? (
                  <div className="min-w-0 rounded-2xl border border-slate-200 bg-white p-4">
                    <div className="text-xs font-semibold uppercase tracking-[0.18em] text-slate-400">{copy('logoPreview', 'Logo preview')}</div>
                    <div
                      className="mt-3 rounded-[28px] p-4 text-white"
                      style={{
                        backgroundImage: `linear-gradient(135deg, ${normalizeHexColor(editorDraft.customer_portal_hero_gradient_start, '#0f172a')} 0%, ${normalizeHexColor(editorDraft.customer_portal_hero_gradient_mid, '#14532d')} 50%, ${normalizeHexColor(editorDraft.customer_portal_hero_gradient_end, '#ea580c')} 100%)`,
                      }}
                    >
                      <div className="flex items-center gap-4">
                        <div
                          className="flex items-center justify-center overflow-hidden rounded-full border border-white/25 bg-white shadow-lg"
                          style={{
                            height: `${Math.min(128, Math.max(48, toNumber(editorDraft.customer_portal_logo_size, 80)))}px`,
                            width: `${Math.min(128, Math.max(48, toNumber(editorDraft.customer_portal_logo_size, 80)))}px`,
                          }}
                        >
                          <img
                            src={editorDraft.customer_portal_logo_image}
                            alt={ed('web_editor_logo', 'Logo', 'រូបសញ្ញា')}
                            loading="lazy"
                            decoding="async"
                            className="h-full w-full"
                            style={buildLogoImageStyle({
                              fit: editorDraft.customer_portal_logo_fit,
                              zoom: editorDraft.customer_portal_logo_zoom,
                              positionX: editorDraft.customer_portal_logo_position_x,
                              positionY: editorDraft.customer_portal_logo_position_y,
                            })}
                          />
                        </div>
                        <div className="min-w-0">
                          <div className="truncate text-sm font-semibold">{editorDraft.business_name || previewConfig.businessName || ed('web_editor_shop_name', 'Shop name', 'ឈ្មោះហាង')}</div>
                          <div className="mt-1 text-xs text-white/80">{editorDraft.customer_portal_business_tagline || previewConfig.businessTagline}</div>
                        </div>
                      </div>
                    </div>
                  </div>
                ) : null}
              </div>

              <ImageField
                label={copy('coverImage', 'Cover image')}
                value={editorDraft.customer_portal_cover_image}
                fieldId="portal-cover-image"
                onUpload={() => uploadDraftImage('customer_portal_cover_image')}
                onCancelUpload={() => cancelPortalMediaUpload('customer_portal_cover_image')}
                onChooseExisting={() => openFilePicker('customer_portal_cover_image', 'image', copy('coverImage', 'Cover image'))}
                onChange={(value) => setDraft('customer_portal_cover_image', value)}
                onClear={() => clearPortalMediaTarget('customer_portal_cover_image')}
                onPreview={() => openPortalImage(copy('coverImage', 'Cover image'), [editorDraft.customer_portal_cover_image])}
                uploadLabel={copy('uploadImage', 'Upload image')}
                chooseLabel={copy('openFiles', 'Files')}
                clearLabel={copy('clearImage', 'Clear')}
                previewLabel={copy('openGallery', 'Open image gallery')}
                hint={copy('portalImageUploadHint', 'Upload stores a short file path, so website settings stay clean.')}
                cancelLabel={copy('cancelUpload', 'Cancel upload')}
                uploadingLabel={copy('uploading', 'Uploading...')}
                uploadedQueuedLabel={copy('portalUploadQueued', 'Uploaded. Background optimization is running now.')}
                uploadedReadyLabel={copy('portalUploadReady', 'Uploaded and ready.')}
                uploadState={getMediaUploadState('customer_portal_cover_image')}
                error={linkRefused('customer_portal_cover_image', editorDraft.customer_portal_cover_image) ? linkInvalid : ''}
              />
              {editorDraft.customer_portal_cover_image ? (
                <div className="xl:col-span-2 min-w-0 rounded-2xl border border-slate-200 bg-white p-4">
                  <div className="text-xs font-semibold uppercase tracking-[0.18em] text-slate-400">{ed('web_editor_cover_preview', 'Cover preview', 'មើលរូបភាពគម្របជាមុន')}</div>
                  {/* Mirrors the same gradient-overlay-over-cover-image compositing the
                      live hero banner uses (CatalogSecondaryTabs.tsx's bannerBackground),
                      so this card shows what the person will actually see on save instead
                      of only the raw uploaded file the ImageField's own preview/gallery
                      modal shows -- same gap the logo section already closed with its own
                      dedicated preview card above. */}
                  <div className="relative isolate mt-3 flex h-32 items-end overflow-hidden rounded-[28px] p-4 text-white">
                    <img
                      src={editorDraft.customer_portal_cover_image}
                      alt=""
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0 -z-20 h-full w-full object-cover"
                    />
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0 -z-10"
                      style={{
                        backgroundImage: `linear-gradient(135deg, ${normalizeHexColor(editorDraft.customer_portal_hero_gradient_start, '#0f172a')}cc 0%, ${normalizeHexColor(editorDraft.customer_portal_hero_gradient_mid, '#14532d')}b3 55%, ${normalizeHexColor(editorDraft.customer_portal_hero_gradient_end, '#ea580c')}cc 100%)`,
                      }}
                    />
                    <div className="relative min-w-0">
                      <div className="truncate text-sm font-semibold">{editorDraft.business_name || previewConfig.businessName || ed('web_editor_shop_name', 'Shop name', 'ឈ្មោះហាង')}</div>
                      <div className="mt-1 truncate text-xs text-white/80">{editorDraft.customer_portal_business_tagline || previewConfig.businessTagline}</div>
                    </div>
                  </div>
                </div>
              ) : null}
              <label className="xl:col-span-2 mt-1 flex items-center justify-between rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3" htmlFor="portal-show-cover">
                <span className="text-sm font-medium text-slate-700">{copy('showCover', 'Show cover image')}</span>
                <input id="portal-show-cover" name="customer_portal_show_cover" type="checkbox" checked={!!editorDraft.customer_portal_show_cover} onChange={(event) => setDraft('customer_portal_show_cover', event.target.checked)} />
              </label>
            </div>
            <div>
              <div className="mb-2 text-sm font-semibold text-slate-900">{copy('portalTheme', 'Website theme')}</div>
              <div className="grid gap-4 sm:grid-cols-3">
                <div>
                  <label htmlFor="portal-hero-gradient-start" className="block text-sm font-medium text-slate-700">{copy('heroGradientStart', 'Header color 1')}</label>
                  <input
                    id="portal-hero-gradient-start"
                    name="customer_portal_hero_gradient_start"
                    className="input h-11"
                    type="color"
                    value={normalizeHexColor(editorDraft.customer_portal_hero_gradient_start, '#0f172a')}
                    onChange={(event) => setDraft('customer_portal_hero_gradient_start', event.target.value)}
                  />
                </div>
                <div>
                  <label htmlFor="portal-hero-gradient-mid" className="block text-sm font-medium text-slate-700">{copy('heroGradientMid', 'Header color 2')}</label>
                  <input
                    id="portal-hero-gradient-mid"
                    name="customer_portal_hero_gradient_mid"
                    className="input h-11"
                    type="color"
                    value={normalizeHexColor(editorDraft.customer_portal_hero_gradient_mid, '#14532d')}
                    onChange={(event) => setDraft('customer_portal_hero_gradient_mid', event.target.value)}
                  />
                </div>
                <div>
                  <label htmlFor="portal-hero-gradient-end" className="block text-sm font-medium text-slate-700">{copy('heroGradientEnd', 'Header color 3')}</label>
                  <input
                    id="portal-hero-gradient-end"
                    name="customer_portal_hero_gradient_end"
                    className="input h-11"
                    type="color"
                    value={normalizeHexColor(editorDraft.customer_portal_hero_gradient_end, '#ea580c')}
                    onChange={(event) => setDraft('customer_portal_hero_gradient_end', event.target.value)}
                  />
                </div>
              </div>
            </div>
          </div>

          <div id="portal-section-contact" className={activeEditorSection === 'contact' ? 'grid min-w-0 gap-4 rounded-2xl border border-slate-200 bg-slate-50 p-4' : 'hidden'} {...panel('contact')}>
            <div className="grid min-w-0 gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="portal-business-phone" className="block text-sm font-medium text-slate-700">{ed('web_editor_phone', 'Phone', 'ទូរស័ព្ទ')}</label>
                <input id="portal-business-phone" name="business_phone" autoComplete="tel" className="input" value={editorDraft.business_phone || ''} onChange={(event) => setDraft('business_phone', event.target.value)} />
              </div>
              <div>
                <label htmlFor="portal-business-email" className="block text-sm font-medium text-slate-700">{ed('web_editor_email', 'Email', 'អ៊ីមែល')}</label>
                <input id="portal-business-email" name="business_email" autoComplete="email" className="input" value={editorDraft.business_email || ''} onChange={(event) => setDraft('business_email', event.target.value)} />
              </div>
            </div>

            <div className="grid min-w-0 gap-3 lg:grid-cols-2">
              <div>
                <label htmlFor="portal-business-address" className="block text-sm font-medium text-slate-700">{ed('web_editor_address', 'Address', 'អាសយដ្ឋាន')}</label>
                <textarea id="portal-business-address" name="business_address" autoComplete="street-address" className="input resize-none" rows={2} value={editorDraft.business_address || ''} onChange={(event) => setDraft('business_address', event.target.value)} />
              </div>
              <div>
                <div className="flex items-center gap-1.5">
                  <label htmlFor="portal-address-link" className="text-sm font-medium text-slate-700">{copy('addressLink', 'Address link')}</label>
                  <InfoHint label={copy('addressLink', 'Address link')} text={copy('addressLinkHint', 'Optional external map or directions link opened when customers tap the address.')} />
                </div>
                <input
                  id="portal-address-link"
                  name="customer_portal_address_link"
                  autoComplete="url"
                  className="input"
                  placeholder="https://maps.google.com/..."
                  value={editorDraft.customer_portal_address_link || ''}
                  onChange={(event) => setDraft('customer_portal_address_link', event.target.value)}
                />
              </div>
            </div>

            {/* N45: the registered identity an online seller must display
                (Cambodia Law on Electronic Commerce 2019) and that the
                privacy / terms / cookie templates interpolate. Same
                business_identity permission bucket as the fields above. */}
            <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
              <div className="flex items-center gap-1.5">
                <div className="text-sm font-semibold text-slate-800">{copy('portal_legal_editor_block', 'Legal & business details')}</div>
                <InfoHint label={copy('portal_legal_editor_block', 'Legal & business details')} text={copy('portal_legal_editor_hint', 'Shown in the storefront footer and filled into the privacy, terms and cookie pages. Leave a field blank to hide that line.')} />
              </div>
              {missingSellerFieldLabels.length ? (
                <p role="status" className="mt-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-5 text-amber-900">
                  {/* A hint, never a gate: nothing about the storefront is
                      paused or switched off while these are blank (owner,
                      2026-09-14). The copy says exactly that much. */}
                  {copy(
                    'portalPublicationReadinessWarning',
                    "These seller details are shown on the storefront's legal and contact pages, so complete them when you can.",
                  )}
                  {' '}
                  <span className="font-semibold">
                    {copy('portalPublicationMissingFields', 'Missing: {fields}').replace('{fields}', missingSellerFieldLabels.join(', '))}
                  </span>
                  {sellerIdentityGap ? (
                    <span data-testid="portal-seller-identity-warning" className="mt-1 block">
                      {copy(
                        'portalSellerIdentityWarning',
                        "The footer's seller details show the registered business name, the address and an e-mail. Fill in the ones left empty; without an e-mail, the line for concerns about site content shows your Telegram or phone instead.",
                      )}
                    </span>
                  ) : null}
                </p>
              ) : null}
              <div className="mt-3 grid min-w-0 gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="portal-business-legal-name" className="block text-sm font-medium text-slate-700">{copy('portal_legal_editor_legal_name', 'Registered business name')}</label>
                  <input id="portal-business-legal-name" name="business_legal_name" autoComplete="organization" className="input" value={editorDraft.business_legal_name || ''} onChange={(event) => setDraft('business_legal_name', event.target.value)} />
                  <div className="mt-1 text-[11px] text-slate-500">{copy('portal_legal_editor_legal_name_hint', 'The name the business is registered under, if it differs from the display name.')}</div>
                </div>
                <div>
                  <label htmlFor="portal-business-registration" className="block text-sm font-medium text-slate-700">{copy('portal_legal_editor_registration', 'Business registration number')}</label>
                  <input id="portal-business-registration" name="business_registration_number" autoComplete="off" className="input" value={editorDraft.business_registration_number || ''} onChange={(event) => setDraft('business_registration_number', event.target.value)} />
                  <div className="mt-1 text-[11px] text-slate-500">{copy('portal_legal_editor_registration_hint', 'Ministry of Commerce or tax registration number, if you have one.')}</div>
                </div>
              </div>
            </div>

            <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
              <div className="mb-3 text-sm font-semibold text-slate-900">{copy('contactVisibility', 'Contact visibility')}</div>
              <div className="grid gap-3 sm:grid-cols-3">
                <label className="flex items-center justify-between rounded-xl border border-slate-200 bg-white px-3 py-2" htmlFor="portal-show-phone">
                  <span className="text-sm text-slate-700">{copy('showPhone', 'Show phone')}</span>
                  <input id="portal-show-phone" name="customer_portal_show_phone" type="checkbox" checked={!!editorDraft.customer_portal_show_phone} onChange={(event) => setDraft('customer_portal_show_phone', event.target.checked)} />
                </label>
                <label className="flex items-center justify-between rounded-xl border border-slate-200 bg-white px-3 py-2" htmlFor="portal-show-email">
                  <span className="text-sm text-slate-700">{copy('showEmail', 'Show email')}</span>
                  <input id="portal-show-email" name="customer_portal_show_email" type="checkbox" checked={!!editorDraft.customer_portal_show_email} onChange={(event) => setDraft('customer_portal_show_email', event.target.checked)} />
                </label>
                <label className="flex items-center justify-between rounded-xl border border-slate-200 bg-white px-3 py-2" htmlFor="portal-show-address">
                  <span className="text-sm text-slate-700">{copy('showAddress', 'Show address')}</span>
                  <input id="portal-show-address" name="customer_portal_show_address" type="checkbox" checked={!!editorDraft.customer_portal_show_address} onChange={(event) => setDraft('customer_portal_show_address', event.target.checked)} />
                </label>
              </div>
            </div>

            <div data-testid="portal-social-links-grid" className="grid min-w-0 gap-3 sm:grid-cols-2 2xl:grid-cols-4">
              <div className="space-y-2">
                <label htmlFor="portal-website" className="flex items-center gap-1.5 text-sm font-medium text-slate-700"><Globe className="h-3.5 w-3.5 text-slate-500" />{ed('web_editor_website', 'Website', 'គេហទំព័រ')}</label>
                <input id="portal-website" name="customer_portal_website" autoComplete="url" className="input" value={editorDraft.customer_portal_website || ''} onChange={(event) => setDraft('customer_portal_website', event.target.value)} />
                <input id="portal-website-label" name="customer_portal_website_label" autoComplete="off" className="input" placeholder={copy('socialLabelPlaceholder', 'Optional label shown to customers')} value={editorDraft.customer_portal_website_label || ''} onChange={(event) => setDraft('customer_portal_website_label', event.target.value)} />
              </div>
              <div className="space-y-2">
                <label htmlFor="portal-facebook" className="flex items-center gap-1.5 text-sm font-medium text-slate-700"><FacebookIcon className="h-3.5 w-3.5 text-[#1877F2]" />{ed('web_editor_facebook', 'Facebook', 'Facebook')}</label>
                <input id="portal-facebook" name="customer_portal_facebook" autoComplete="url" className="input" value={editorDraft.customer_portal_facebook || ''} onChange={(event) => setDraft('customer_portal_facebook', event.target.value)} />
                <input id="portal-facebook-label" name="customer_portal_facebook_label" autoComplete="off" className="input" placeholder={copy('socialLabelPlaceholder', 'Optional label shown to customers')} value={editorDraft.customer_portal_facebook_label || ''} onChange={(event) => setDraft('customer_portal_facebook_label', event.target.value)} />
              </div>
              <div className="space-y-2">
                <label htmlFor="portal-instagram" className="flex items-center gap-1.5 text-sm font-medium text-slate-700"><InstagramIcon className="h-3.5 w-3.5 text-[#E1306C]" />{ed('web_editor_instagram', 'Instagram', 'Instagram')}</label>
                <input id="portal-instagram" name="customer_portal_instagram" autoComplete="url" className="input" value={editorDraft.customer_portal_instagram || ''} onChange={(event) => setDraft('customer_portal_instagram', event.target.value)} />
                <input id="portal-instagram-label" name="customer_portal_instagram_label" autoComplete="off" className="input" placeholder={copy('socialLabelPlaceholder', 'Optional label shown to customers')} value={editorDraft.customer_portal_instagram_label || ''} onChange={(event) => setDraft('customer_portal_instagram_label', event.target.value)} />
              </div>
              <div className="space-y-2">
                <label htmlFor="portal-telegram" className="flex items-center gap-1.5 text-sm font-medium text-slate-700"><Send className="h-3.5 w-3.5 text-[#26A5E4]" />{ed('web_editor_telegram', 'Telegram', 'Telegram')}</label>
                <input id="portal-telegram" name="customer_portal_telegram" autoComplete="url" className="input" value={editorDraft.customer_portal_telegram || ''} onChange={(event) => setDraft('customer_portal_telegram', event.target.value)} />
                <input id="portal-telegram-label" name="customer_portal_telegram_label" autoComplete="off" className="input" placeholder={copy('socialLabelPlaceholder', 'Optional label shown to customers')} value={editorDraft.customer_portal_telegram_label || ''} onChange={(event) => setDraft('customer_portal_telegram_label', event.target.value)} />
              </div>
            </div>

            <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
              <div className="mb-3 text-sm font-semibold text-slate-900">{copy('socialVisibility', 'Social visibility')}</div>
              <div className="grid min-w-0 gap-2 sm:grid-cols-2 2xl:grid-cols-4">
                <label className="flex items-center justify-between rounded-xl border border-slate-200 bg-white px-3 py-2" htmlFor="portal-show-website">
                  <span className="text-sm text-slate-700">{copy('showWebsite', 'Show website')}</span>
                  <input id="portal-show-website" name="customer_portal_show_website" type="checkbox" checked={!!editorDraft.customer_portal_show_website} onChange={(event) => setDraft('customer_portal_show_website', event.target.checked)} />
                </label>
                <label className="flex items-center justify-between rounded-xl border border-slate-200 bg-white px-3 py-2" htmlFor="portal-show-facebook">
                  <span className="text-sm text-slate-700">{copy('showFacebook', 'Show Facebook')}</span>
                  <input id="portal-show-facebook" name="customer_portal_show_facebook" type="checkbox" checked={!!editorDraft.customer_portal_show_facebook} onChange={(event) => setDraft('customer_portal_show_facebook', event.target.checked)} />
                </label>
                <label className="flex items-center justify-between rounded-xl border border-slate-200 bg-white px-3 py-2" htmlFor="portal-show-instagram">
                  <span className="text-sm text-slate-700">{copy('showInstagram', 'Show Instagram')}</span>
                  <input id="portal-show-instagram" name="customer_portal_show_instagram" type="checkbox" checked={!!editorDraft.customer_portal_show_instagram} onChange={(event) => setDraft('customer_portal_show_instagram', event.target.checked)} />
                </label>
                <label className="flex items-center justify-between rounded-xl border border-slate-200 bg-white px-3 py-2" htmlFor="portal-show-telegram">
                  <span className="text-sm text-slate-700">{copy('showTelegram', 'Show Telegram')}</span>
                  <input id="portal-show-telegram" name="customer_portal_show_telegram" type="checkbox" checked={!!editorDraft.customer_portal_show_telegram} onChange={(event) => setDraft('customer_portal_show_telegram', event.target.checked)} />
                </label>
              </div>
            </div>

            {/* "Contact us" floating button config -- the draft/save mapping and the
                FAB itself (PublicCatalogPage.tsx) already existed and are fully wired;
                this editor section was simply never built, so there was no way to
                populate customer_portal_contact_* / turn the show-contact-* toggles on,
                which is why the FAB never appeared even though the code path is correct. */}
            <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
              <div className="mb-3 flex min-w-0 items-center gap-2">
                <div className="text-sm font-semibold text-slate-900">{copy('contactChannels', 'Contact us button')}</div>
                <InfoHint
                  label={copy('contactChannels', 'Contact us button')}
                  text={copy('contactChannelsHint', 'A direct-message floating button shown on the storefront, separate from the social links above. Messenger/Telegram fall back to your Facebook/Telegram links above if left blank.')}
                />
                <ButtonGuidePopover
                  title={copy('contactChannelsGuideTitle', 'Contact us channels')}
                  triggerLabel={copy('contactChannelsGuideTitle', 'Contact us channels')}
                  entries={[
                    { icon: <MessengerIcon className="h-4 w-4" />, label: ed('web_editor_messenger', 'Messenger', 'Messenger'), description: copy('contactGuideMessenger', 'Username, @username, or full m.me / facebook.com link. Blank uses the Facebook link above.') },
                    { icon: <Send className="h-4 w-4" />, label: ed('web_editor_telegram', 'Telegram', 'Telegram'), description: copy('contactGuideTelegram', 'Username, @username, or full t.me link, including group/channel invites. Blank uses the Telegram link above.') },
                    { icon: <InstagramIcon className="h-4 w-4" />, label: ed('web_editor_instagram', 'Instagram', 'Instagram'), description: copy('contactGuideInstagram', 'Username, @username, or full instagram.com / ig.me link. Opens a direct message, not the profile. Blank uses the Instagram link above.') },
                    { icon: <PhoneCall className="h-4 w-4" />, label: ed('web_editor_call', 'Call', 'ហៅទូរស័ព្ទ'), description: copy('contactGuideCall', 'Phone number to dial. Blank uses your business phone.') },
                  ]}
                />
              </div>
              <div data-testid="portal-contact-channel-grid" className="grid min-w-0 gap-3 sm:grid-cols-2 2xl:grid-cols-3">
                <div className="space-y-2">
                  <label htmlFor="portal-contact-messenger" className="flex items-center gap-1.5 text-sm font-medium text-slate-700"><MessengerIcon className="h-3.5 w-3.5 text-amber-600" />{ed('web_editor_messenger', 'Messenger', 'Messenger')}</label>
                  <input id="portal-contact-messenger" name="customer_portal_contact_messenger" autoComplete="off" className="input" placeholder="username or m.me/username" value={editorDraft.customer_portal_contact_messenger || ''} onChange={(event) => setDraft('customer_portal_contact_messenger', event.target.value)} />
                  <input id="portal-contact-messenger-label" name="customer_portal_contact_messenger_label" autoComplete="off" className="input" placeholder={copy('socialLabelPlaceholder', 'Optional label shown to customers')} value={editorDraft.customer_portal_contact_messenger_label || ''} onChange={(event) => setDraft('customer_portal_contact_messenger_label', event.target.value)} />
                </div>
                <div className="space-y-2">
                  <label htmlFor="portal-contact-telegram" className="flex items-center gap-1.5 text-sm font-medium text-slate-700"><Send className="h-3.5 w-3.5 text-[#26A5E4]" />{ed('web_editor_telegram', 'Telegram', 'Telegram')}</label>
                  <input id="portal-contact-telegram" name="customer_portal_contact_telegram" autoComplete="off" className="input" placeholder="username or t.me/username" value={editorDraft.customer_portal_contact_telegram || ''} onChange={(event) => setDraft('customer_portal_contact_telegram', event.target.value)} />
                  <input id="portal-contact-telegram-label" name="customer_portal_contact_telegram_label" autoComplete="off" className="input" placeholder={copy('socialLabelPlaceholder', 'Optional label shown to customers')} value={editorDraft.customer_portal_contact_telegram_label || ''} onChange={(event) => setDraft('customer_portal_contact_telegram_label', event.target.value)} />
                </div>
                <div className="space-y-2">
                  <label htmlFor="portal-contact-instagram" className="flex items-center gap-1.5 text-sm font-medium text-slate-700"><InstagramIcon className="h-3.5 w-3.5 text-[#E1306C]" />{ed('web_editor_instagram', 'Instagram', 'Instagram')}</label>
                  <input id="portal-contact-instagram" name="customer_portal_contact_instagram" autoComplete="off" className="input" placeholder="username or instagram.com/username" value={editorDraft.customer_portal_contact_instagram || ''} onChange={(event) => setDraft('customer_portal_contact_instagram', event.target.value)} />
                  <input id="portal-contact-instagram-label" name="customer_portal_contact_instagram_label" autoComplete="off" className="input" placeholder={copy('socialLabelPlaceholder', 'Optional label shown to customers')} value={editorDraft.customer_portal_contact_instagram_label || ''} onChange={(event) => setDraft('customer_portal_contact_instagram_label', event.target.value)} />
                </div>
                <div className="space-y-2">
                  <label htmlFor="portal-contact-whatsapp" className="flex items-center gap-1.5 text-sm font-medium text-slate-700"><PhoneCall className="h-3.5 w-3.5 text-[#25D366]" />{copy('whatsapp', 'WhatsApp')}</label>
                  <input id="portal-contact-whatsapp" name="customer_portal_contact_whatsapp" autoComplete="off" className="input" placeholder="phone number or wa.me link" value={editorDraft.customer_portal_contact_whatsapp || ''} onChange={(event) => setDraft('customer_portal_contact_whatsapp', event.target.value)} />
                  <input id="portal-contact-whatsapp-label" name="customer_portal_contact_whatsapp_label" autoComplete="off" className="input" placeholder={copy('socialLabelPlaceholder', 'Optional label shown to customers')} value={editorDraft.customer_portal_contact_whatsapp_label || ''} onChange={(event) => setDraft('customer_portal_contact_whatsapp_label', event.target.value)} />
                </div>
                <div className="space-y-2">
                  <label htmlFor="portal-contact-phone" className="flex items-center gap-1.5 text-sm font-medium text-slate-700"><PhoneCall className="h-3.5 w-3.5 text-emerald-600" />{ed('web_editor_call', 'Call', 'ហៅទូរស័ព្ទ')}</label>
                  <input id="portal-contact-phone" name="customer_portal_contact_phone" autoComplete="off" className="input" placeholder="phone number" value={editorDraft.customer_portal_contact_phone || editorDraft.business_phone || ''} onChange={(event) => setDraft('customer_portal_contact_phone', event.target.value)} />
                  <input id="portal-contact-phone-label" name="customer_portal_contact_phone_label" autoComplete="off" className="input" placeholder={copy('socialLabelPlaceholder', 'Optional label shown to customers')} value={editorDraft.customer_portal_contact_phone_label || ''} onChange={(event) => setDraft('customer_portal_contact_phone_label', event.target.value)} />
                </div>
              </div>
              <div className="mt-3 grid min-w-0 gap-2 sm:grid-cols-2 2xl:grid-cols-5">
                <label className="flex items-center justify-between rounded-xl border border-slate-200 bg-white px-3 py-2" htmlFor="portal-show-contact-messenger">
                  <span className="text-sm text-slate-700">{copy('showContactMessenger', 'Show Messenger button')}</span>
                  <input id="portal-show-contact-messenger" name="customer_portal_show_contact_messenger" type="checkbox" checked={editorDraft.customer_portal_show_contact_messenger !== false} onChange={(event) => setDraft('customer_portal_show_contact_messenger', event.target.checked)} />
                </label>
                <label className="flex items-center justify-between rounded-xl border border-slate-200 bg-white px-3 py-2" htmlFor="portal-show-contact-telegram">
                  <span className="text-sm text-slate-700">{copy('showContactTelegram', 'Show Telegram button')}</span>
                  <input id="portal-show-contact-telegram" name="customer_portal_show_contact_telegram" type="checkbox" checked={editorDraft.customer_portal_show_contact_telegram !== false} onChange={(event) => setDraft('customer_portal_show_contact_telegram', event.target.checked)} />
                </label>
                <label className="flex items-center justify-between rounded-xl border border-slate-200 bg-white px-3 py-2" htmlFor="portal-show-contact-instagram">
                  <span className="text-sm text-slate-700">{copy('showContactInstagram', 'Show Instagram button')}</span>
                  <input id="portal-show-contact-instagram" name="customer_portal_show_contact_instagram" type="checkbox" checked={editorDraft.customer_portal_show_contact_instagram !== false} onChange={(event) => setDraft('customer_portal_show_contact_instagram', event.target.checked)} />
                </label>
                <label className="flex items-center justify-between rounded-xl border border-slate-200 bg-white px-3 py-2" htmlFor="portal-show-contact-whatsapp">
                  <span className="text-sm text-slate-700">{copy('showContactWhatsapp', 'Show WhatsApp button')}</span>
                  <input id="portal-show-contact-whatsapp" name="customer_portal_show_contact_whatsapp" type="checkbox" checked={!!editorDraft.customer_portal_show_contact_whatsapp} onChange={(event) => setDraft('customer_portal_show_contact_whatsapp', event.target.checked)} />
                </label>
                <label className="flex items-center justify-between rounded-xl border border-slate-200 bg-white px-3 py-2" htmlFor="portal-show-contact-phone">
                  <span className="text-sm text-slate-700">{copy('showContactPhone', 'Show Call button')}</span>
                  <input id="portal-show-contact-phone" name="customer_portal_show_contact_phone" type="checkbox" checked={!!editorDraft.customer_portal_show_contact_phone} onChange={(event) => setDraft('customer_portal_show_contact_phone', event.target.checked)} />
                </label>
              </div>
            </div>

            <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
              <div className="mb-3 flex items-center gap-1.5 text-sm font-semibold text-slate-900">{copy('mapEmbed', 'Google map embed URL')}<InfoHint label={copy('mapEmbed', 'Google map embed URL')} text={copy('mapEmbedHint', 'Paste a Google Maps link or embed URL. The website will show it as an interactive map card.')} /></div>
              <label htmlFor="portal-google-map-embed" className="sr-only">{copy('mapEmbed', 'Google map embed URL')}</label>
              <textarea
                id="portal-google-map-embed" aria-invalid={failedField('customer_portal_google_maps_embed') ? true : undefined} aria-describedby={failedField('customer_portal_google_maps_embed') ? 'portal-google-map-embed-error' : undefined}
                name="customer_portal_google_maps_embed"
                autoComplete="off"
                className="input resize-none"
                rows={4}
                value={editorDraft.customer_portal_google_maps_embed || ''}
                placeholder="<iframe src='https://www.google.com/maps/embed?...'></iframe>"
                onChange={(event) => setDraft('customer_portal_google_maps_embed', event.target.value)}
              />
              <FieldAlert id="portal-google-map-embed" message={failedField('customer_portal_google_maps_embed')} />
              <label className="mt-3 flex items-center justify-between rounded-xl border border-slate-200 bg-white px-3 py-2" htmlFor="portal-show-google-map">
                <span className="text-sm text-slate-700">{copy('showGoogleMap', 'Show Google map')}</span>
                <input id="portal-show-google-map" name="customer_portal_show_google_map" type="checkbox" checked={!!editorDraft.customer_portal_show_google_map} onChange={(event) => setDraft('customer_portal_show_google_map', event.target.checked)} />
              </label>
              {draftMapEmbedUrl ? (
                <div className="mt-3 overflow-hidden rounded-2xl border border-slate-200 bg-white">
                  <iframe title="portal-map-preview" src={draftMapEmbedUrl} className="h-48 w-full border-0" loading="lazy" referrerPolicy={PORTAL_MAP_FRAME_REFERRER} sandbox={PORTAL_MAP_FRAME_SANDBOX} />
                </div>
              ) : null}
            </div>
          </div>

          <div id="portal-section-products" className={activeEditorSection === 'products' ? 'grid min-w-0 gap-4 rounded-2xl border border-slate-200 bg-slate-50 p-4' : 'hidden'} {...panel('products')}>
            <div>
              {canEditConfig ? (
                <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">{copy('displayVisibilityGroup', 'Catalog & page visibility')}</div>
              ) : null}
              <div data-testid="portal-visibility-grid" className="grid min-w-0 gap-2 sm:grid-cols-2 xl:grid-cols-3">
                {/* Catalog/display config toggles (customer_portal). display:contents keeps them
                    as direct grid items when shown; hidden removes them for a posts-only role. */}
                <div className={canEditConfig ? 'contents' : 'hidden'}>
                <label className="flex min-h-11 min-w-0 items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-3 py-2.5">
                  <span className="text-sm font-medium text-slate-700">{copy('showCatalog', 'Show product catalog')}</span>
                  <input id="portal-show-catalog" aria-invalid={failedField('customer_portal_show_catalog') ? true : undefined} aria-describedby={failedField('customer_portal_show_catalog') ? 'portal-show-catalog-error' : undefined} name="customer_portal_show_catalog" type="checkbox" checked={!!editorDraft.customer_portal_show_catalog} onChange={(event) => setDraft('customer_portal_show_catalog', event.target.checked)} />
                </label>
                <FieldAlert id="portal-show-catalog" message={failedField('customer_portal_show_catalog')} />
                </div>
                <div className={canEditConfig ? 'contents' : 'hidden'}>
                  <label className="flex min-h-11 min-w-0 items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-3 py-2.5">
                    <span className="text-sm font-medium text-slate-700">{copy('showPrices', 'Show selling prices')}</span>
                    <input id="portal-show-prices" name="customer_portal_show_prices" type="checkbox" checked={!!editorDraft.customer_portal_show_prices} onChange={(event) => setDraft('customer_portal_show_prices', event.target.checked)} />
                  </label>
                  <label className="flex min-h-11 min-w-0 items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-3 py-2.5">
                    <span className="text-sm font-medium text-slate-700">{copy('showOutOfStockProducts', 'Show out-of-stock products')}</span>
                    <input id="portal-show-out-of-stock-products" name="customer_portal_show_out_of_stock_products" type="checkbox" checked={editorDraft.customer_portal_show_out_of_stock_products !== false} onChange={(event) => setDraft('customer_portal_show_out_of_stock_products', event.target.checked)} />
                  </label>
                  <label className="flex min-h-11 min-w-0 items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-3 py-2.5">
                    <div>
                      <HintLabel title={copy('showStockStatus', 'Show stock status')} hint={copy('showStockStatusHint', 'The In Stock / Low Stock / Out of Stock badge on each product, and the matching filter above the catalog. Turning this off hides both.')} />
                    </div>
                    <input id="portal-show-stock-status" name="customer_portal_show_stock_status" type="checkbox" checked={editorDraft.customer_portal_show_stock_status !== false} onChange={(event) => setDraft('customer_portal_show_stock_status', event.target.checked)} />
                  </label>
                  <label className="flex min-h-11 min-w-0 items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-3 py-2.5">
                    <span className="text-sm font-medium text-slate-700">{copy('showProductBrand', 'Show brand tags')}</span>
                    <input id="portal-show-product-brand" name="customer_portal_show_product_brand" type="checkbox" checked={editorDraft.customer_portal_show_product_brand !== false} onChange={(event) => setDraft('customer_portal_show_product_brand', event.target.checked)} />
                  </label>
                  <label className="flex min-h-11 min-w-0 items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-3 py-2.5">
                    <span className="text-sm font-medium text-slate-700">{copy('showProductCategory', 'Show category tags')}</span>
                    <input id="portal-show-product-category" name="customer_portal_show_product_category" type="checkbox" checked={editorDraft.customer_portal_show_product_category !== false} onChange={(event) => setDraft('customer_portal_show_product_category', event.target.checked)} />
                  </label>
                  <label className="flex min-h-11 min-w-0 items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-3 py-2.5">
                    <span className="text-sm font-medium text-slate-700">{copy('showProductDiscount', 'Show discount details')}</span>
                    <input id="portal-show-product-discount" name="customer_portal_show_product_discount" type="checkbox" checked={editorDraft.customer_portal_show_product_discount !== false} onChange={(event) => setDraft('customer_portal_show_product_discount', event.target.checked)} />
                  </label>
                </div>
              </div>
              <div className="mt-4 mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">{copy('displayLayoutGroup', 'Layout & pricing')}</div>
              <div data-testid="portal-layout-grid" className="grid min-w-0 gap-3 sm:grid-cols-2 xl:grid-cols-4">
                <div>
                  <label htmlFor="portal-price-display" className="block text-sm font-medium text-slate-700">{copy('priceDisplay', 'Price display')}</label>
                  <AppSelect
                    id="portal-price-display"
                    name="customer_portal_price_display"
                    value={editorDraft.customer_portal_price_display || 'USD'}
                    onChange={(nextValue) => setDraft('customer_portal_price_display', nextValue)}
                    ariaLabel={copy('priceDisplay', 'Price display')}
                    className="mt-1 w-full"
                    buttonClassName="h-10 w-full"
                    menuClassName="min-w-[8rem]"
                    options={[
                      { value: 'USD', label: 'USD' },
                      { value: 'KHR', label: 'KHR' },
                      { value: 'BOTH', label: copy('both', 'Both') },
                    ]}
                  />
                </div>
                <div>
                    <label htmlFor="portal-refresh-seconds" className="block text-sm font-medium text-slate-700">{copy('refreshSeconds', 'Public refresh interval (seconds)', 'ចន្លោះពេលស្រស់ថ្មីសាធារណៈ (វិនាទី)')}</label>
                  <input id="portal-refresh-seconds" name="customer_portal_refresh_seconds" className="input" type="number" min="5" max="120" step="1" value={editorDraft.customer_portal_refresh_seconds || '20'} onChange={(event) => setDraft('customer_portal_refresh_seconds', event.target.value)} />
                </div>
                <label htmlFor="portal-grid-auto" className="col-span-full flex min-h-11 min-w-0 items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-3 py-2.5">
                  <span className="min-w-0">
                    <span className="block text-sm font-medium text-slate-700">{copy('gridColumnsAuto', 'Automatic columns')}</span>
                    <span className="block text-xs text-slate-500">{copy('gridColumnsAutoHint', 'On: 2 on phones, 3 on tablets, then 4, 5 and 6 as the screen gets wider. Off: set the columns yourself.')}</span>
                  </span>
                  <input id="portal-grid-auto" name="customer_portal_grid_columns_auto" type="checkbox" checked={editorDraft.customer_portal_grid_columns_auto !== false} onChange={(event) => setDraft('customer_portal_grid_columns_auto', event.target.checked)} />
                </label>
                <div>
                  <label htmlFor="portal-grid-mobile" className="block text-sm font-medium text-slate-700">{copy('gridColumnsMobile', 'Mobile grid columns')}</label>
                  <input
                    id="portal-grid-mobile"
                    name="customer_portal_grid_columns_mobile"
                    className="input"
                    disabled={editorDraft.customer_portal_grid_columns_auto !== false}
                    type="number"
                    min={editorLimits.phone[0]}
                    max={editorLimits.phone[1]}
                    step="1"
                    value={withinColumns(editorDraft.customer_portal_grid_columns_mobile, editorLimits.phone)}
                    onChange={(event) => setDraft('customer_portal_grid_columns_mobile', withinColumns(event.target.value, editorLimits.phone))}
                  />
                </div>
                <div>
                  <label htmlFor="portal-grid-desktop" className="block text-sm font-medium text-slate-700">{copy('gridColumnsDesktop', 'Desktop grid columns')}</label>
                  <input
                    id="portal-grid-desktop"
                    name="customer_portal_grid_columns_desktop"
                    className="input"
                    disabled={editorDraft.customer_portal_grid_columns_auto !== false}
                    type="number"
                    min={editorLimits.desktop[0]}
                    max={editorLimits.desktop[1]}
                    step="1"
                    value={withinColumns(editorDraft.customer_portal_grid_columns_desktop, editorLimits.desktop)}
                    onChange={(event) => setDraft('customer_portal_grid_columns_desktop', withinColumns(event.target.value, editorLimits.desktop))}
                  />
                </div>
              </div>
            </div>

            <div className="rounded-2xl border border-slate-200 bg-white p-4">
              <div className="flex flex-col gap-1">
                <HintLabel className="text-sm font-semibold text-slate-900" title={copy('portalHighlights', 'Product highlights')} hint={copy('portalHighlightsHint', 'Use compact badges to call attention to trending, featured, or promotional items without overcrowding the product cards.')} />
              </div>
              <div data-testid="portal-highlight-grid" className="mt-3 grid min-w-0 gap-2 sm:grid-cols-2 xl:grid-cols-3">
                <label className="flex items-center justify-between rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3">
                  <span className="text-sm font-medium text-slate-700">{copy('showTopSellerBadge', 'Show top seller badges')}</span>
                  <input type="checkbox" checked={!!editorDraft.customer_portal_show_top_seller_badge} onChange={(event) => setDraft('customer_portal_show_top_seller_badge', event.target.checked)} />
                </label>
                <label className="flex items-center justify-between rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3">
                  <span className="text-sm font-medium text-slate-700">{copy('showTopProductBadge', 'Show top product badges')}</span>
                  <input type="checkbox" checked={!!editorDraft.customer_portal_show_top_product_badge} onChange={(event) => setDraft('customer_portal_show_top_product_badge', event.target.checked)} />
                </label>
                <label className="flex items-center justify-between rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3">
                  <span className="text-sm font-medium text-slate-700">{copy('showRecommendedBadge', 'Show recommended badges')}</span>
                  <input type="checkbox" checked={!!editorDraft.customer_portal_show_recommended_badge} onChange={(event) => setDraft('customer_portal_show_recommended_badge', event.target.checked)} />
                </label>
                <label className="flex items-center justify-between rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3">
                  <span className="text-sm font-medium text-slate-700">{copy('showPromotionBadge', 'Show promotion badges')}</span>
                  <input type="checkbox" checked={!!editorDraft.customer_portal_show_promotion_badge} onChange={(event) => setDraft('customer_portal_show_promotion_badge', event.target.checked)} />
                </label>
                <label className="flex min-h-11 items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5">
                  <span className="text-sm font-medium text-slate-700">{copy('showNewArrivalBadge', 'Show new arrival badges')}</span>
                  <input type="checkbox" checked={!!editorDraft.customer_portal_show_new_arrival_badge} onChange={(event) => setDraft('customer_portal_show_new_arrival_badge', event.target.checked)} />
                </label>
                <div className="min-w-0">
                  <label htmlFor="portal-highlight-rank-limit" className="block text-sm font-medium text-slate-700">{copy('highlightRankLimit', 'Ranking badge limit')}</label>
                  <input
                    id="portal-highlight-rank-limit"
                    name="customer_portal_highlight_rank_limit"
                    className="input"
                    type="number"
                    min="1"
                    max="10"
                    step="1"
                    value={editorDraft.customer_portal_highlight_rank_limit || '3'}
                    onChange={(event) => setDraft('customer_portal_highlight_rank_limit', event.target.value)}
                  />
                </div>
              </div>
              <div className="mt-4">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-1.5">
                    <div className="text-sm font-medium text-slate-700">{copy('recommendedProducts', 'Recommended products')}</div>
                    <InfoHint label={copy('recommendedProducts', 'Recommended products')} text={copy('recommendedProductsHint', 'Select store-picked products that should always receive a recommended badge on the website.')} />
                  </div>
                  <span className="text-xs font-semibold text-slate-500">{ed('web_editor_selected_count', '{n} selected', 'បានជ្រើស {n}').replace('{n}', String(recommendedProductIds.length))}</span>
                </div>
                {selectedRecommendedProductOptions.length ? (
                  <div className="mt-3 flex flex-wrap gap-2">
                    {selectedRecommendedProductOptions.map((product) => (
                      <button
                        key={product.id}
                        type="button"
                        className="inline-flex max-w-full items-center gap-2 rounded-full border border-violet-200 bg-violet-50 px-3 py-1.5 text-xs font-semibold text-violet-800 transition hover:border-violet-300 hover:bg-violet-100 dark:border-violet-700 dark:bg-violet-950/40 dark:text-violet-100"
                        onClick={() => toggleRecommendedProduct(product.id)}
                        title={`${copy('remove', 'Remove')} ${product.name}`}
                      >
                        <span className="detail-scroll-text">{product.name}</span>
                        <span aria-hidden="true">x</span>
                      </button>
                    ))}
                  </div>
                ) : null}
                {/* No grey band around the search pill any more ("double
                    cards" sweep, Aug 30 2026) -- the input carries its own
                    border and sits directly on the section. */}
                <form
                  className="mt-3 flex flex-col gap-2 sm:flex-row"
                  onSubmit={(event) => {
                    event.preventDefault()
                    setRecommendedProductSearchTerm(recommendedProductSearchInput.trim())
                  }}
                >
                  <label htmlFor="portal-recommended-product-search" className="sr-only">{ed('web_editor_search_products', 'Search products', 'ស្វែងរកផលិតផល')}</label>
                  <div className="flex min-w-0 flex-1 items-center gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2 dark:border-slate-600 dark:bg-slate-950">
                    <Search className="h-4 w-4 shrink-0 text-slate-400" />
                    <input
                      id="portal-recommended-product-search"
                      name="recommended_product_search"
                      className="min-w-0 flex-1 bg-transparent text-sm text-slate-700 outline-none placeholder:text-slate-400 dark:text-slate-100"
                      value={recommendedProductSearchInput}
                      onChange={(event) => setRecommendedProductSearchInput(event.target.value)}
                      placeholder={ed('web_editor_search_products', 'Search products', 'ស្វែងរកផលិតផល')}
                      autoComplete="off"
                    />
                  </div>
                  <button
                    type="submit"
                    className="btn-secondary inline-flex min-h-11 min-w-11 items-center justify-center"
                    aria-label={ed('web_editor_search_products', 'Search products', 'ស្វែងរកផលិតផល')}
                    title={ed('web_editor_search_products', 'Search products', 'ស្វែងរកផលិតផល')}
                  >
                    <Search className="h-4 w-4" aria-hidden="true" />
                  </button>
                </form>
                {recommendedProductSearchTerm.trim().length >= 2 ? (
                  recommendedProductOptions.length ? (
                    <div className="mt-3 grid max-h-72 gap-2 overflow-y-auto pr-1 sm:grid-cols-2">
                      {recommendedProductOptions.map((product) => {
                        const checked = recommendedProductIds.includes(product.id)
                        return (
                          <label key={product.id} className={`flex items-center gap-3 rounded-2xl border px-3 py-2 transition ${checked ? 'border-violet-300 bg-violet-50 dark:border-violet-700 dark:bg-violet-950/30' : 'border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-950/50'}`}>
                            <input type="checkbox" checked={checked} onChange={() => toggleRecommendedProduct(product.id)} />
                            <div className="h-11 w-11 overflow-hidden rounded-xl bg-slate-200 dark:bg-slate-800">
                              {product.image ? <ProductImg src={product.image} alt={product.name || ''} className="h-full w-full object-cover" /> : <div className="flex h-full w-full items-center justify-center text-slate-400"><ShoppingBag className="h-4 w-4" /></div>}
                            </div>
                            <div className="min-w-0">
                              <div className="detail-scroll-text text-sm font-medium text-slate-800 dark:text-slate-100">{product.name}</div>
                              <div className="detail-scroll-text text-xs text-slate-500 dark:text-slate-400">{product.subtitle || `#${product.id}`}</div>
                            </div>
                          </label>
                        )
                      })}
                    </div>
                  ) : (
                    <div className="mt-3 rounded-2xl border border-dashed border-slate-300 bg-slate-50 px-4 py-5 text-sm text-slate-500 dark:border-slate-700 dark:bg-slate-900/40 dark:text-slate-400">
                      {ed('web_editor_no_match', 'No match', 'រកមិនឃើញ')}
                    </div>
                  )
                ) : (
                  <div className="mt-3 rounded-2xl border border-dashed border-slate-300 bg-slate-50 px-4 py-5 text-sm text-slate-500 dark:border-slate-700 dark:bg-slate-900/40 dark:text-slate-400">
                    {products.length ? ed('web_editor_search_products', 'Search products', 'ស្វែងរកផលិតផល') : copy('noRecommendedProducts', 'No products loaded yet. Save products first, then come back here.')}
                  </div>
                )}
              </div>
              </div>

            <div className="rounded-2xl border border-slate-200 bg-white p-4">
              <HintLabel className="text-sm font-semibold text-slate-900" title={ed('web_editor_group_product_page', 'Product page', 'ទំព័រផលិតផល')} hint={ed('web_editor_product_page_hint', 'Shown on every product page. A product\'s own caution text wins.', 'បង្ហាញលើគ្រប់ទំព័រផលិតផល។ អត្ថបទប្រុងប្រយ័ត្នរបស់ផលិតផលផ្ទាល់ មានអាទិភាពជាង។')} />
              <div className="mt-3 grid min-w-0 gap-3 lg:grid-cols-2">
                <SuggestedTextField
                  id="portal-product-caution-default"
                  settingKey="customer_portal_product_caution_default"
                  label={ed('web_editor_caution', 'Caution', 'ការប្រុងប្រយ័ត្ន')}
                  suggestedText={PRODUCT_CAUTION_SUGGESTED_TEXT}
                  applyLabel={copy('productDefaultsUseSuggested', 'Use suggested text')}
                  value={editorDraft.customer_portal_product_caution_default || ''}
                  setDraft={setDraft}
                />
                <SuggestedTextField
                  id="portal-product-need-more-details-default"
                  settingKey="customer_portal_product_need_more_details_default"
                  label={ed('web_editor_more_details', 'Need more details', 'ត្រូវការព័ត៌មានបន្ថែម')}
                  suggestedText={PRODUCT_NEED_MORE_DETAILS_SUGGESTED_TEXT}
                  applyLabel={copy('productDefaultsUseSuggested', 'Use suggested text')}
                  value={editorDraft.customer_portal_product_need_more_details_default || ''}
                  setDraft={setDraft}
                />
              </div>
            </div>

            <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
              <HintLabel
                className="text-sm font-semibold text-slate-900"
                title={copy('portalCatalogSettings', 'Catalog settings')}
                hint={copy('stockThresholdHint', "Website-wide thresholds: the Low and Out levels below are the website's own; leave one empty to use the shop's low-stock setting. Shop thresholds: each product's own level, or the one number in Settings when the shop uses a single level.")}
              />
              <div className="mt-3 grid min-w-0 gap-3 sm:grid-cols-2 xl:grid-cols-3">
                <div>
                  <label htmlFor="portal-stock-threshold-mode" className="block text-sm font-medium text-slate-700">{copy('stockThresholdMode', 'Stock badge mode')}</label>
                  <AppSelect
                    id="portal-stock-threshold-mode"
                    name="customer_portal_stock_threshold_mode"
                    value={editorDraft.customer_portal_stock_threshold_mode || 'product'}
                    onChange={(nextValue) => setDraft('customer_portal_stock_threshold_mode', nextValue)}
                    ariaLabel={copy('stockThresholdMode', 'Stock badge mode')}
                    className="mt-1 w-full"
                    buttonClassName="h-10 w-full"
                    menuClassName="min-w-[16rem]"
                    options={[
                      { value: 'product', label: copy('stockThresholdModeProduct', "Use the shop's thresholds") },
                      { value: 'global', label: copy('stockThresholdModeGlobal', 'Use website-wide thresholds') },
                    ]}
                  />
                </div>
                {editorDraft.customer_portal_stock_threshold_mode === 'global' ? (
                  <>
                    <div>
                      <label htmlFor="portal-low-stock-threshold" className="block text-sm font-medium text-slate-700">{copy('lowStockThreshold', 'Low stock threshold')}</label>
                      <input id="portal-low-stock-threshold" name="customer_portal_low_stock_threshold" className="input" type="number" min="0" step="0.01" value={editorDraft.customer_portal_low_stock_threshold ?? ''} placeholder={copy('stockThresholdEmpty', 'Shop setting')} onChange={(event) => setDraft('customer_portal_low_stock_threshold', event.target.value)} />
                    </div>
                    <div>
                      <label htmlFor="portal-out-stock-threshold" className="block text-sm font-medium text-slate-700">{copy('outOfStockThreshold', 'Out of stock threshold')}</label>
                      <input id="portal-out-stock-threshold" name="customer_portal_out_of_stock_threshold" className="input" type="number" min="0" step="0.01" value={editorDraft.customer_portal_out_of_stock_threshold ?? ''} placeholder={copy('stockThresholdEmpty', 'Shop setting')} onChange={(event) => setDraft('customer_portal_out_of_stock_threshold', event.target.value)} />
                    </div>
                  </>
                ) : (
                  <p data-testid="portal-stock-threshold-product-note" className="text-xs leading-relaxed text-slate-500 sm:col-span-1 xl:col-span-2 sm:self-end sm:pb-2">{copy('stockThresholdProductNote', "The shop's thresholds are used. Choose website-wide thresholds to set the website's own levels.")}</p>
                )}
              </div>
            </div>

            {canEditConfig ? (
              <p className="text-xs text-slate-500">{copy('syncSpeedHint', 'Lower values refresh faster but create more requests. Internal preview still reacts to sync events immediately.')}</p>
            ) : null}
          </div>

          <div id="portal-section-posts" className={activeEditorSection === 'posts' ? 'grid min-w-0 gap-4 rounded-2xl border border-slate-200 bg-slate-50 p-4' : 'hidden'} {...panel('posts')}>
            <div className="grid gap-3">
              <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">{ed('web_editor_group_top_of_page', 'Top of page', 'ខាងលើទំព័រ')}</div>
              {canEditConfig ? (
                <div data-testid="portal-announcement-card" className="rounded-2xl border border-slate-200 bg-white p-4">
                  <div className="flex flex-col gap-1">
                    <HintLabel className="text-sm font-semibold text-slate-900" title={copy('announcementBar', 'Announcement bar')} hint={copy('announcementBarHint', 'One line above the page header, in English and Khmer. Visitors can close it; a new message or link shows it to everyone again.')} />
                  </div>
                  <label className="mt-3 flex items-center justify-between rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3" htmlFor="portal-announcement-enabled">
                    <span className="text-sm font-medium text-slate-700">{copy('announcementBarShow', 'Show the announcement bar')}</span>
                    <input id="portal-announcement-enabled" name="customer_portal_announcement_enabled" type="checkbox" checked={!!editorDraft.customer_portal_announcement_enabled} onChange={(event) => setDraft('customer_portal_announcement_enabled', event.target.checked)} />
                  </label>
                  <div className="mt-3 grid min-w-0 gap-3 md:grid-cols-2">
                    <div>
                      <label htmlFor="portal-announcement-text-en" className="block text-sm font-medium text-slate-700">{copy('announcementBarTextEn', 'Message (English)')}</label>
                      <input id="portal-announcement-text-en" name="customer_portal_announcement_text_en" className="input mt-1" autoComplete="off" maxLength={PORTAL_ANNOUNCEMENT_MAX_LENGTH} value={editorDraft.customer_portal_announcement_text_en || ''} onChange={(event) => setDraft('customer_portal_announcement_text_en', event.target.value)} />
                    </div>
                    <div>
                      <label htmlFor="portal-announcement-text-km" className="block text-sm font-medium text-slate-700">{copy('announcementBarTextKm', 'Message (Khmer)')}</label>
                      <input id="portal-announcement-text-km" name="customer_portal_announcement_text_km" lang="km" className="input mt-1" autoComplete="off" maxLength={PORTAL_ANNOUNCEMENT_MAX_LENGTH} value={editorDraft.customer_portal_announcement_text_km || ''} onChange={(event) => setDraft('customer_portal_announcement_text_km', event.target.value)} />
                    </div>
                  </div>
                  <div className="mt-3 grid min-w-0 gap-3 md:grid-cols-3">
                    <div>
                      <label htmlFor="portal-announcement-link" className="block text-sm font-medium text-slate-700">{copy('announcementBarLink', 'Link (optional)')}</label>
                      <input id="portal-announcement-link" name="customer_portal_announcement_link" type="url" inputMode="url" autoComplete="off" className="input mt-1" placeholder="https://" aria-invalid={announcementIssues.link || undefined} value={editorDraft.customer_portal_announcement_link || ''} onChange={(event) => setDraft('customer_portal_announcement_link', event.target.value)} />
                    </div>
                    <div>
                      <label htmlFor="portal-announcement-start" className="block text-sm font-medium text-slate-700">{copy('announcementBarStart', 'Show from (optional)')}</label>
                      <DateEntryInput id="portal-announcement-start" name="customer_portal_announcement_start" t={t} value={editorDraft.customer_portal_announcement_start || ''} onChange={(iso) => setDraft('customer_portal_announcement_start', iso)} />
                    </div>
                    <div>
                      <label htmlFor="portal-announcement-end" className="block text-sm font-medium text-slate-700">{copy('announcementBarEnd', 'Show until (optional)')}</label>
                      <DateEntryInput id="portal-announcement-end" name="customer_portal_announcement_end" t={t} value={editorDraft.customer_portal_announcement_end || ''} onChange={(iso) => setDraft('customer_portal_announcement_end', iso)} />
                    </div>
                  </div>
                  <p className="mt-2 text-xs text-slate-500">{copy('announcementBarDaysHint', 'Both days are included, in Cambodia time. The preview shows the message whatever the days say.')}</p>
                  {announcementIssues.link ? <p role="alert" data-testid="portal-announcement-link-issue" className="mt-1 text-xs font-medium text-rose-700">{copy('announcementBarLinkInvalid', 'The link must start with http:// or https:// and have no spaces.')}</p> : null}
                  {announcementIssues.range ? <p role="alert" data-testid="portal-announcement-range-issue" className="mt-1 text-xs font-medium text-rose-700">{copy('announcementBarRangeInvalid', 'The end day is before the start day.')}</p> : null}
                </div>
              ) : null}
              {/* Announcement strip (owner, 6 Oct 2026): the Worker admits posts & promos, portal config or Settings
                  (routes/promotions.ts requireWebsiteEditor), so the button shows for the same grants. */}
              {canEditConfig || canEditPosts ? (
                <div className="flex min-h-11 min-w-0 items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-3 py-2.5">
                  <div>
                    <HintLabel title={copy('announcementStrip', 'Announcement strip')} hint={copy('announcementStripHint', 'Small horizontally-scrolling cards at the very top of the page — separate from the Promotions and posts cards below')} />
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowAnnouncementStripModal(true)}
                    className="shrink-0 rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                  >
                    {copy('manage', 'Manage')}
                  </button>
                </div>
              ) : null}
            </div>

            {/* Promotions and posts editor (portal_posts) */}
            {canEditPosts ? (
            <div className="rounded-2xl border border-slate-200 bg-white p-4">
              <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                <div>
                  <HintLabel className="text-sm font-semibold text-slate-900" title={copy('promotionsEditor', 'Promotions and posts')} hint={copy('promotionsEditorHint', 'Add compact promo cards or store posts that appear before the product grid.')} />
                </div>
                <div className="flex items-center gap-3">
                  <label className="flex items-center gap-2 rounded-full border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-600">
                    <input
                      id="portal-show-promotions"
                      name="customer_portal_show_promotions"
                      type="checkbox"
                      checked={!!editorDraft.customer_portal_show_promotions}
                      onChange={(event) => setDraft('customer_portal_show_promotions', event.target.checked)}
                    />
                    {copy('showPromotions', 'Show promotions and posts')}
                  </label>
                  <button type="button" className="btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs sm:text-sm" onClick={addPromoItem}>
                    <Plus className="h-4 w-4" />
                    {copy('addPromotionCard', 'Add promotion card')}
                  </button>
                </div>
              </div>

              <div className="mt-4 grid gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="portal-promotions-title" className="block text-sm font-medium text-slate-700">{copy('promotionsTitle', 'Promotions title')}</label>
                  <input
                    id="portal-promotions-title"
                    name="customer_portal_promotions_title"
                    className="input"
                    value={editorDraft.customer_portal_promotions_title || ''}
                    onChange={(event) => setDraft('customer_portal_promotions_title', event.target.value)}
                  />
                </div>
                <div>
                  <label htmlFor="portal-promotions-intro" className="block text-sm font-medium text-slate-700">{copy('promotionsIntro', 'Promotions intro')}</label>
                  <input
                    id="portal-promotions-intro"
                    name="customer_portal_promotions_intro"
                    className="input"
                    value={editorDraft.customer_portal_promotions_intro || ''}
                    onChange={(event) => setDraft('customer_portal_promotions_intro', event.target.value)}
                  />
                </div>
              </div>

              <div className="mt-4 space-y-4">
                {promoItems.length ? promoItems.map((item, index) => {
                  const linkMode = promoLinkModes[item.id] ?? promoLinkModeOf(item)
                  const productList = products as Array<{ id?: unknown; name?: unknown }>
                  return (
                  <article
                    key={item.id}
                    draggable
                    onDragStart={() => setDragPromoItemId(item.id)}
                    onDragOver={(event) => event.preventDefault()}
                    onDrop={() => {
                      movePromoItemBefore(dragPromoItemId, item.id)
                      setDragPromoItemId(null)
                    }}
                    onDragEnd={() => setDragPromoItemId(null)}
                    className={`rounded-2xl border border-slate-200 bg-slate-50 p-4 ${dragPromoItemId === item.id ? 'opacity-60' : ''}`}
                  >
                    <div className="mb-3 flex items-center justify-between gap-3">
                      <div className="text-sm font-semibold text-slate-900">{item.title || copy('promotionCardTitle', 'Card title')}</div>
                      <button type="button" className="text-xs font-semibold text-rose-600 hover:text-rose-700" onClick={() => removePromoItem(item.id)}>
                        {copy('remove', 'Remove')}
                      </button>
                    </div>
                    <div className="grid gap-4 xl:grid-cols-[1.1fr,0.9fr]">
                      <div className="space-y-3">
                        <div className="grid gap-3 sm:grid-cols-2">
                          <div>
                            <label htmlFor={`portal-promo-eyebrow-${item.id}`} className="block text-sm font-medium text-slate-700">{copy('promotionEyebrow', 'Badge label')}</label>
                            <input id={`portal-promo-eyebrow-${item.id}`} className="input" value={item.eyebrow || ''} onChange={(event) => updatePromoItem(item.id, 'eyebrow', event.target.value)} />
                          </div>
                          <div>
                            <label htmlFor={`portal-promo-title-${item.id}`} className="block text-sm font-medium text-slate-700">{copy('promotionCardTitle', 'Card title')}</label>
                            <input id={`portal-promo-title-${item.id}`} className="input" value={item.title || ''} onChange={(event) => updatePromoItem(item.id, 'title', event.target.value)} />
                          </div>
                        </div>
                        <div>
                          <label htmlFor={`portal-promo-subtitle-${item.id}`} className="block text-sm font-medium text-slate-700">{copy('promotionCardSubtitle', 'Card subtitle')}</label>
                          <input id={`portal-promo-subtitle-${item.id}`} className="input" value={item.subtitle || ''} onChange={(event) => updatePromoItem(item.id, 'subtitle', event.target.value)} />
                        </div>
                        <div>
                          <label htmlFor={`portal-promo-body-${item.id}`} className="block text-sm font-medium text-slate-700">{copy('promotionCardBody', 'Card details')}</label>
                          <textarea id={`portal-promo-body-${item.id}`} className="input resize-none" rows={4} value={item.body || ''} onChange={(event) => updatePromoItem(item.id, 'body', event.target.value)} />
                        </div>
                        <div className="grid gap-3 sm:grid-cols-2">
                          <div>
                            <label htmlFor={`portal-promo-cta-${item.id}`} className="block text-sm font-medium text-slate-700">{copy('promotionCtaLabel', 'Button label')}</label>
                            <input id={`portal-promo-cta-${item.id}`} className="input" value={item.ctaLabel || ''} onChange={(event) => updatePromoItem(item.id, 'ctaLabel', event.target.value)} />
                          </div>
                          <div>
                            <label htmlFor={`portal-promo-link-type-${item.id}`} className="block text-sm font-medium text-slate-700">{copy('promotionLinksTo', 'Button links to')}</label>
                            <AppSelect
                              id={`portal-promo-link-type-${item.id}`}
                              value={linkMode}
                              buttonClassName="input h-auto w-full"
                              options={[
                                { value: 'none', label: copy('promotionLinkNone', 'No button') },
                                { value: 'product', label: copy('promotionLinkProduct', 'A product') },
                                { value: 'url', label: copy('promotionLinkUrl', 'A custom link') },
                              ]}
                              onChange={(nextValue) => {
                                const nextMode = nextValue as PromoLinkMode
                                setPromoLinkModes((current) => ({ ...current, [item.id]: nextMode }))
                                updatePromoItemFields(item.id, linkFieldsOutside(nextMode))
                              }}
                            />
                          </div>
                        </div>
                        <div className="grid gap-3 sm:grid-cols-2">
                          <div>
                            <label htmlFor={`portal-promo-product-${item.id}`} className="block text-sm font-medium text-slate-700">{copy('promotionProduct', 'Product')}</label>
                            <AppSelect
                              id={`portal-promo-product-${item.id}`}
                              value={item.linkProductId || ''}
                              buttonClassName="input h-auto w-full"
                              options={[
                                { value: '', label: copy('promotionSelectProduct', 'Select a product…') },
                                ...productList.map((product) => ({ value: String(product.id), label: String(product.name || '') })),
                              ]}
                              onChange={(nextId) => {
                                const match = productList.find((product) => String(product.id) === nextId)
                                updatePromoItemFields(item.id, { linkProductId: nextId, linkProductName: match ? String(match.name || '') : '' })
                              }}
                              disabled={linkMode !== 'product'}
                            />
                          </div>
                          <div>
                            <label htmlFor={`portal-promo-link-${item.id}`} className="block text-sm font-medium text-slate-700">{copy('promotionLink', 'Button link')}</label>
                            <input
                              id={`portal-promo-link-${item.id}`}
                              className="input"
                              value={item.linkUrl || ''}
                              onChange={(event) => updatePromoItem(item.id, 'linkUrl', event.target.value)}
                              placeholder="https://"
                              disabled={linkMode !== 'url'}
                              aria-invalid={linkRefused(`promo_items[${index}].linkUrl`, item.linkUrl)}
                              aria-describedby={linkRefused(`promo_items[${index}].linkUrl`, item.linkUrl) ? `portal-promo-link-${item.id}-error` : undefined}
                            />
                            {linkRefused(`promo_items[${index}].linkUrl`, item.linkUrl) ? (
                              <p id={`portal-promo-link-${item.id}-error`} role="alert" className="mt-1 rounded-2xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{linkInvalid}</p>
                            ) : null}
                          </div>
                        </div>
                      </div>
                      <div className="space-y-3">
                        <ImageField
                          label={copy('coverImage', 'Cover image')}
                          value={item.mediaUrl}
                          fieldId={`portal-promo-image-${item.id}`}
                          onUpload={() => uploadPromoItemMedia(item.id)}
                          onCancelUpload={() => cancelPortalMediaUpload(`promo:${item.id}`)}
                          onChooseExisting={() => openFilePicker(`promo:${item.id}`, 'image', copy('coverImage', 'Cover image'))}
                          onChange={(value) => updatePromoItem(item.id, 'mediaUrl', value)}
                          onClear={() => clearPortalMediaTarget(`promo:${item.id}`)}
                          onPreview={() => openPortalImage(item.title || copy('coverImage', 'Cover image'), [item.mediaUrl])}
                          error={linkRefused(`promo_items[${index}].mediaUrl`, item.mediaUrl) ? linkInvalid : ''}
                          uploadLabel={copy('uploadImage', 'Upload image')}
                          chooseLabel={copy('openFiles', 'Files')}
                          clearLabel={copy('clearImage', 'Clear')}
                          previewLabel={copy('openGallery', 'Open image gallery')}
                          hint={copy('portalImageUploadHint', 'Upload stores a short file path, so website settings stay clean.')}
                          cancelLabel={copy('cancelUpload', 'Cancel upload')}
                          uploadingLabel={copy('uploading', 'Uploading...')}
                          uploadedQueuedLabel={copy('portalUploadQueued', 'Uploaded. Background optimization is running now.')}
                          uploadedReadyLabel={copy('portalUploadReady', 'Uploaded and ready.')}
                          uploadState={getMediaUploadState(`promo:${item.id}`)}
                        />
                      </div>
                    </div>
                  </article>
                  )
                }) : (
                  <div className="rounded-2xl border border-dashed border-slate-300 bg-slate-50 px-4 py-5 text-sm text-slate-500 dark:border-slate-700 dark:bg-slate-900/40 dark:text-slate-400">
                    {copy('noPromotionCards', 'No promotion cards yet. Add one to feature discounts, events, or new arrivals.')}
                  </div>
                )}
              </div>
            </div>
            ) : null}
          </div>

          <div id="portal-section-about" className={activeEditorSection === 'about' ? 'grid min-w-0 gap-4 rounded-2xl border border-slate-200 bg-slate-50 p-4' : 'hidden'} {...panel('about')}>
            <label className="flex min-h-11 min-w-0 items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-3 py-2.5">
              <span className="text-sm font-medium text-slate-700">{copy('showAbout', 'Show about section')}</span>
              <input id="portal-show-about" name="customer_portal_show_about" type="checkbox" checked={!!editorDraft.customer_portal_show_about} onChange={(event) => setDraft('customer_portal_show_about', event.target.checked)} />
            </label>

            <div>
              <label htmlFor="portal-about-title" className="block text-sm font-medium text-slate-700">{ed('web_editor_title', 'Title', 'ចំណងជើង')}</label>
              <input
                id="portal-about-title"
                name="customer_portal_about_title"
                className="input"
                maxLength={ABOUT_TITLE_MAX_LENGTH}
                value={editorDraft.customer_portal_about_title || ''}
                onChange={(event) => setDraft('customer_portal_about_title', event.target.value)}
              />
            </div>

            <div className="grid min-w-0 gap-3">
              <ImageField
                label={copy('aboutImage', 'About picture')}
                value={editorDraft.customer_portal_about_image}
                fieldId="portal-about-image"
                allowLink={false}
                squarePreview
                infoHint={copy('aboutImageHint', 'Shown whole on the About page. Square pictures fit best.')}
                error={aboutImageRefused ? copy('aboutImageInvalid', 'The About picture must be a picture uploaded to this site. Upload it again.') : ''}
                onUpload={() => uploadDraftImage('customer_portal_about_image')}
                onCancelUpload={() => cancelPortalMediaUpload('customer_portal_about_image')}
                onChooseExisting={() => openFilePicker('customer_portal_about_image', 'image', copy('aboutImage', 'About picture'))}
                onClear={() => clearPortalMediaTarget('customer_portal_about_image')}
                onPreview={() => openPortalImage(copy('aboutImage', 'About picture'), [editorDraft.customer_portal_about_image])}
                uploadLabel={copy('uploadImage', 'Upload image')}
                chooseLabel={copy('openFiles', 'Files')}
                clearLabel={copy('clearImage', 'Clear')}
                previewLabel={copy('openGallery', 'Open image gallery')}
                cancelLabel={copy('cancelUpload', 'Cancel upload')}
                uploadingLabel={copy('uploading', 'Uploading...')}
                uploadedQueuedLabel={copy('portalUploadQueued', 'Uploaded. Background optimization is running now.')}
                uploadedReadyLabel={copy('portalUploadReady', 'Uploaded and ready.')}
                uploadState={getMediaUploadState('customer_portal_about_image')}
              />
              <div>
                <div className="flex items-center gap-1.5">
                  <label htmlFor="portal-about-image-alt" className="text-sm font-medium text-slate-700">{copy('aboutImageAlt', 'Picture description')}</label>
                  <InfoHint label={copy('aboutImageAlt', 'Picture description')} text={copy('aboutImageAltHint', 'Short words describing the picture, for people who cannot see it.')} />
                </div>
                <input
                  id="portal-about-image-alt"
                  name="customer_portal_about_image_alt"
                  className="input"
                  autoComplete="off"
                  maxLength={ABOUT_IMAGE_DESCRIPTION_MAX_LENGTH}
                  value={editorDraft.customer_portal_about_image_alt || ''}
                  onChange={(event) => setDraft('customer_portal_about_image_alt', event.target.value)}
                />
              </div>
            </div>

            <div>
              <div className="flex items-center gap-1.5">
                <label htmlFor="portal-about-content" className="text-sm font-medium text-slate-700">{copy('aboutContent', 'About content')}</label>
                <InfoHint label={copy('aboutContent', 'About content')} text={copy('aboutContentHint', 'Tell customers about your story, hours, policies, or services.')} />
              </div>
              <textarea
                id="portal-about-content"
                name="customer_portal_about_content"
                className="input resize-none"
                maxLength={ABOUT_TEXT_MAX_LENGTH}
                rows={4}
                value={editorDraft.customer_portal_about_content || ''}
                onChange={(event) => setDraft('customer_portal_about_content', event.target.value)}
              />
              <p className="mt-1 text-xs leading-5 text-slate-500">
                {copy('aboutNoTranslateHint', 'If a visitor translates this page with their browser, words in double square brackets stay exactly as written, for example [[{name}]].')
                  .replace('{name}', String(editorDraft.business_name || previewConfig.businessName || '').trim() || ed('web_editor_shop_name', 'Shop name', 'ឈ្មោះហាង'))}
              </p>
            </div>

            <div className="rounded-2xl border border-slate-200 bg-white p-4">
              <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                <div>
                  <HintLabel className="text-sm font-semibold text-slate-900" title={copy('aboutBlocks', 'About blocks')} hint={copy('aboutBlocksHint', 'Add text, image, and video sections, then move them into the order you want customers to see.')} />
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button type="button" className="btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs sm:text-sm disabled:cursor-not-allowed disabled:opacity-50" disabled={aboutBlocksFull} aria-describedby={aboutBlocksFull ? 'portal-about-blocks-max' : undefined} onClick={() => addAboutBlock('text')}>
                    <Plus className="h-4 w-4" />
                    {copy('addTextBlock', 'Text')}
                  </button>
                  <button type="button" className="btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs sm:text-sm disabled:cursor-not-allowed disabled:opacity-50" disabled={aboutBlocksFull} aria-describedby={aboutBlocksFull ? 'portal-about-blocks-max' : undefined} onClick={() => addAboutBlock('image')}>
                    <Images className="h-4 w-4" />
                    {copy('addImageBlock', 'Image')}
                  </button>
                  <button type="button" className="btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs sm:text-sm disabled:cursor-not-allowed disabled:opacity-50" disabled={aboutBlocksFull} aria-describedby={aboutBlocksFull ? 'portal-about-blocks-max' : undefined} onClick={() => addAboutBlock('video')}>
                    <Plus className="h-4 w-4" />
                    {copy('addVideoBlock', 'Video')}
                  </button>
                  {aboutBlocksFull ? (
                    <p id="portal-about-blocks-max" role="status" className="text-xs font-medium text-slate-500">{ed('web_editor_blocks_max', 'Up to 30 blocks.', 'រហូតដល់ ៣០ ប្លុក។')}</p>
                  ) : null}
                </div>
              </div>
              <div className="mt-4 space-y-4">
                {aboutBlocks.length ? aboutBlocks.map((block, index) => (
                  <article
                    key={block.id}
                    draggable
                    onDragStart={() => setDragAboutBlockId(block.id)}
                    onDragOver={(event) => event.preventDefault()}
                    onDrop={() => {
                      moveAboutBlockBefore(dragAboutBlockId, block.id)
                      setDragAboutBlockId(null)
                    }}
                    onDragEnd={() => setDragAboutBlockId(null)}
                    className={`rounded-2xl border border-slate-200 bg-slate-50 p-4 ${dragAboutBlockId === block.id ? 'opacity-60' : ''}`}
                  >
                    <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                      <div className="flex flex-wrap items-center gap-3 text-sm font-semibold text-slate-900">
                        <button type="button" className="cursor-grab rounded-xl border border-slate-200 bg-white px-2 py-1 text-xs text-slate-500" title={copy('dragToReorder', 'Drag to reorder')}>
                          ::
                        </button>
                        <span>
                          {getAboutBlockLabel(block.type)} #{index + 1}
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <button type="button" className="btn-secondary px-3 py-1 text-xs" onClick={() => removeAboutBlock(block.id)}>{copy('remove', 'Remove')}</button>
                      </div>
                    </div>
                    <div className="mt-4 grid gap-4 xl:grid-cols-[1.1fr,0.9fr]">
                      <div className="space-y-4">
                        <div>
                          <label htmlFor={`portal-about-block-title-${block.id}`} className="block text-sm font-medium text-slate-700">{copy('sectionTitle', 'Section title')}</label>
                          <input id={`portal-about-block-title-${block.id}`} className="input" maxLength={ABOUT_TITLE_MAX_LENGTH} value={block.title || ''} onChange={(event) => updateAboutBlock(block.id, 'title', event.target.value)} />
                        </div>
                        <div>
                          <label htmlFor={`portal-about-block-body-${block.id}`} className="block text-sm font-medium text-slate-700">{block.type === 'text' ? copy('textContent', 'Text content') : copy('captionDescription', 'Caption / description')}</label>
                          <textarea id={`portal-about-block-body-${block.id}`} className="input resize-none" rows={block.type === 'text' ? 5 : 3} maxLength={ABOUT_TEXT_MAX_LENGTH} value={block.body || ''} onChange={(event) => updateAboutBlock(block.id, 'body', event.target.value)} />
                        </div>
                      </div>
                      <div className="space-y-3">
                        {(() => {
                          const uploadKey = `about:${block.id}`
                          const blockUpload = getMediaUploadState(uploadKey)
                          const uploadLabel = block.type === 'video' ? copy('uploadVideo', 'Upload video') : copy('uploadImage', 'Upload image')
                          return (
                            <>
                        <label htmlFor={`portal-about-block-media-${block.id}`} className="block text-sm font-medium text-slate-700">{block.type === 'video' ? copy('videoUrl', 'Video URL') : copy('imageUrl', 'Image URL')}</label>
                        <input id={`portal-about-block-media-${block.id}`} className="input" value={block.mediaUrl || ''} placeholder={block.type === 'video' ? 'https://...' : 'https://... or upload below'} aria-invalid={linkRefused(`about_blocks[${index}].mediaUrl`, block.mediaUrl)} aria-describedby={linkRefused(`about_blocks[${index}].mediaUrl`, block.mediaUrl) ? `portal-about-block-media-${block.id}-error` : undefined} onChange={(event) => updateAboutBlock(block.id, 'mediaUrl', event.target.value)} />
                        {linkRefused(`about_blocks[${index}].mediaUrl`, block.mediaUrl) ? (
                          <p id={`portal-about-block-media-${block.id}-error`} role="alert" className="rounded-2xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{linkInvalid}</p>
                        ) : null}
                        <div className="flex flex-wrap gap-2">
                          <button type="button" className="btn-secondary text-sm" onClick={() => uploadAboutBlockMedia(block.id)} disabled={blockUpload.status === 'uploading'}>
                            <Upload className="mr-2 inline h-4 w-4" />
                            {blockUpload.status === 'uploading' ? copy('uploading', 'Uploading...') : uploadLabel}
                          </button>
                          {blockUpload.status === 'uploading' ? (
                            <button type="button" className="btn-secondary text-sm" onClick={() => cancelPortalMediaUpload(uploadKey)}>
                              {copy('cancelUpload', 'Cancel upload')}
                            </button>
                          ) : null}
                          <button type="button" className="btn-secondary text-sm" onClick={() => openFilePicker(`about:${block.id}`, block.type === 'video' ? 'video' : 'image', block.title || ed('web_editor_section_about', 'About', 'អំពី'))} disabled={blockUpload.status === 'uploading'}>
                            {copy('openFiles', 'Files')}
                          </button>
                          {block.mediaUrl && block.type !== 'video' ? (
                            <button type="button" className="btn-secondary text-sm" onClick={() => openPortalImage(block.title || ed('web_editor_section_about', 'About', 'អំពី'), [block.mediaUrl])} disabled={blockUpload.status === 'uploading'}>
                              <Eye className="mr-2 inline h-4 w-4" />
                              {copy('openGallery', 'Open image gallery')}
                            </button>
                          ) : null}
                          {block.mediaUrl ? (
                            <button type="button" className="btn-secondary text-sm" onClick={() => clearPortalMediaTarget(uploadKey)} disabled={blockUpload.status === 'uploading'}>
                              {copy('clearImage', 'Clear')}
                            </button>
                          ) : null}
                        </div>
                        {blockUpload.status === 'uploading' ? (
                          <div className="rounded-2xl border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-700">
                            <div className="flex items-center justify-between gap-3">
                              <span>{blockUpload.fileName || copy('uploading', 'Uploading...')}</span>
                              <span>{Number(blockUpload.progress || 0)}%</span>
                            </div>
                            <div className="mt-2 h-2 overflow-hidden rounded-full bg-blue-100">
                              <div className="h-full rounded-full bg-blue-600 transition-all" style={{ width: `${Math.max(6, Number(blockUpload.progress || 0))}%` }} />
                            </div>
                          </div>
                        ) : null}
                        {blockUpload.processingStatus && blockUpload.processingStatus !== 'idle' && blockUpload.status === 'uploaded' ? (
                          <div className="rounded-2xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-700">
                            {blockUpload.processingStatus === 'queued'
                              ? copy('portalUploadQueued', 'Uploaded. Background optimization is running now.')
                              : copy('portalUploadReady', 'Uploaded and ready.')}
                          </div>
                        ) : null}
                        {blockUpload.error ? (
                          <div className="rounded-2xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                            {blockUpload.error}
                          </div>
                        ) : null}
                        {block.mediaUrl ? (
                          <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white p-3">
                            {block.type === 'video' ? (
                              <video src={block.mediaUrl} controls preload="metadata" className="max-h-56 w-full rounded-2xl bg-white object-contain" />
                            ) : (
                              <button type="button" className="flex w-full items-center justify-center rounded-2xl bg-slate-50 p-3" onClick={() => openPortalImage(block.title || ed('web_editor_section_about', 'About', 'អំពី'), [block.mediaUrl])}>
                                <img src={block.mediaUrl} alt={block.title || ed('web_editor_section_about', 'About', 'អំពី')} className="max-h-56 max-w-full object-contain" />
                              </button>
                            )}
                          </div>
                        ) : null}
                            </>
                          )
                        })()}
                      </div>
                    </div>
                  </article>
                )) : (
                  <div className="rounded-2xl border border-dashed border-slate-300 bg-slate-50 p-6 text-sm text-slate-500">
                    {copy('aboutEmpty', 'Add your first About block to build a richer page with reorderable text, images, and video.')}
                  </div>
                )}
              </div>
            </div>
          </div>

          <div id="portal-section-faq" className={activeEditorSection === 'faq' ? 'grid min-w-0 gap-4 rounded-2xl border border-slate-200 bg-slate-50 p-4' : 'hidden'} {...panel('faq')}>
            <div className="rounded-2xl border border-slate-200 bg-white p-4">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div>
                  <div className="text-sm font-semibold text-slate-900">{copy('faqSettings', 'FAQ settings')}</div>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button type="button" className="btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs sm:text-sm" onClick={addFaqStarterSet}>
                    <Sparkles className="h-4 w-4" />
                    {copy('addStarterSet', 'Starter set')}
                  </button>
                  <button type="button" className="btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs sm:text-sm" onClick={addAiFaqStarterSet}>
                    <Bot className="h-4 w-4" />
                    {copy('addAiStarterSet', 'AI starter')}
                  </button>
                  <button type="button" className="btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs sm:text-sm" onClick={addFaqItem}>
                    <Plus className="h-4 w-4" />
                    {copy('addFaq', 'Add FAQ')}
                  </button>
                </div>
              </div>
              <div className="mt-3 grid min-w-0 gap-3 sm:grid-cols-[minmax(12rem,0.7fr)_minmax(0,1.3fr)]">
                <label className="flex min-h-11 items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 sm:self-end">
                  <span className="text-sm font-medium text-slate-700">{copy('faqEnabled', 'Show FAQ section')}</span>
                  <input type="checkbox" checked={!!editorDraft.customer_portal_show_faq} onChange={(event) => setDraft('customer_portal_show_faq', event.target.checked)} />
                </label>
                <div className="min-w-0">
                  <label htmlFor="portal-faq-title" className="block text-sm font-medium text-slate-700">{ed('web_editor_title', 'Title', 'ចំណងជើង')}</label>
                  <input id="portal-faq-title" className="input mt-1" value={editorDraft.customer_portal_faq_title || ''} onChange={(event) => setDraft('customer_portal_faq_title', event.target.value)} />
                </div>
                <div className="space-y-3 sm:col-span-2">
                  {faqItems.length ? faqItems.map((item, index) => (
                    <article key={item.id} className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
                      <div className="flex items-center justify-between gap-3">
                        <div className="text-sm font-semibold text-slate-900">#{index + 1}</div>
                        <button type="button" className="btn-secondary px-3 py-1 text-xs" onClick={() => removeFaqItem(item.id)}>{copy('remove', 'Remove')}</button>
                      </div>
                      <div className="mt-3 grid min-w-0 gap-3 lg:grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)]">
                        <div>
                          <label htmlFor={`portal-faq-question-${item.id}`} className="block text-sm font-medium text-slate-700">{copy('faqQuestion', 'Question')}</label>
                          <input id={`portal-faq-question-${item.id}`} className="input mt-1" value={item.question || ''} onChange={(event) => updateFaqItem(item.id, 'question', event.target.value)} />
                        </div>
                        <div>
                          <label htmlFor={`portal-faq-answer-${item.id}`} className="block text-sm font-medium text-slate-700">{copy('faqAnswer', 'Answer')}</label>
                          <textarea id={`portal-faq-answer-${item.id}`} className="input mt-1 resize-none" rows={3} value={item.answer || ''} onChange={(event) => updateFaqItem(item.id, 'answer', event.target.value)} />
                        </div>
                      </div>
                    </article>
                  )) : (
                    <div className="rounded-2xl border border-dashed border-slate-300 bg-slate-50 p-6 text-sm text-slate-500">
                      {ed('web_editor_no_questions', 'No questions yet', 'មិនទាន់មានសំណួរ')}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>

          <div id="portal-section-features" className={activeEditorSection === 'features' ? 'grid min-w-0 gap-4 rounded-2xl border border-slate-200 bg-slate-50 p-4' : 'hidden'} {...panel('features')}>
            {assistantAllowed ? (
            <div className="space-y-5" data-testid="portal-assistant-settings">
              <HintLabel
                className="text-sm font-semibold text-slate-900"
                title={copy('portalAssistantSettings', 'AI assistant settings', 'ការកំណត់ជំនួយការ AI')}
                hint={copy('portalAssistantHint', 'This customer-facing AI page suggests products from your live catalog and can include online references when the selected provider supports them.', 'ជំនួយការ AI សម្រាប់អតិថិជននេះនឹងណែនាំផលិតផលពីកាតាឡុកបច្ចុប្បន្ន ហើយអាចបន្ថែមប្រភពអនឡាញបាន បើ provider ដែលបានជ្រើសគាំទ្រ។')}
              />

              <label className="flex items-center justify-between rounded-2xl border border-slate-200 bg-white px-4 py-3">
                <span className="text-sm font-medium text-slate-700">{copy('assistantEnabled', 'Enable AI assistant')}</span>
                <input type="checkbox" checked={!!editorDraft.customer_portal_ai_enabled} onChange={(event) => setDraft('customer_portal_ai_enabled', event.target.checked)} />
              </label>

              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="portal-ai-title" className="block text-sm font-medium text-slate-700">{copy('assistantTitle', 'Assistant title')}</label>
                  <input id="portal-ai-title" className="input mt-1" value={editorDraft.customer_portal_ai_title || ''} onChange={(event) => setDraft('customer_portal_ai_title', event.target.value)} />
                </div>
                <div>
                  <label htmlFor="portal-ai-provider" className="block text-sm font-medium text-slate-700">{copy('assistantProvider', 'AI provider entry', 'AI provider')}</label>
                  <AppSelect
                    id="portal-ai-provider"
                    value={editorDraft.customer_portal_ai_provider_id || ''}
                    onChange={(nextValue) => setDraft('customer_portal_ai_provider_id', nextValue)}
                    ariaLabel={copy('assistantProvider', 'AI provider entry', 'AI provider')}
                    className="mt-1 w-full"
                    buttonClassName="h-10 w-full"
                    menuClassName="min-w-[18rem]"
                    disabled={privateAiLocked}
                    options={toAiProviderOptions(
                      aiProviders,
                      copy('assistantProviderAuto', 'Automatic (best available)', 'ស្វ័យប្រវត្តិ (ល្អបំផុតដែលមាន)'),
                      copy('noModel', 'No model'),
                    )}
                  />
                  {privateAiLocked ? <p className="mt-1 text-xs text-slate-500">{privateAiNotice}</p> : null}
                </div>
              </div>

              <div>
                <label htmlFor="portal-ai-intro" className="block text-sm font-medium text-slate-700">{copy('assistantIntro', 'Assistant intro')}</label>
                <textarea id="portal-ai-intro" className="input mt-1 resize-none" rows={3} value={editorDraft.customer_portal_ai_intro || ''} onChange={(event) => setDraft('customer_portal_ai_intro', event.target.value)} />
              </div>

              <div>
                <label htmlFor="portal-ai-disclaimer" className="block text-sm font-medium text-slate-700">{copy('assistantDisclaimer', 'Assistant disclaimer')}</label>
                <textarea id="portal-ai-disclaimer" className="input mt-1 resize-none" rows={3} value={editorDraft.customer_portal_ai_disclaimer || ''} onChange={(event) => setDraft('customer_portal_ai_disclaimer', event.target.value)} />
              </div>

              <div>
                <div className="flex items-center gap-1.5">
                  <label htmlFor="portal-ai-prompt" className="text-sm font-medium text-slate-700">{copy('assistantPrompt', 'Extra prompt instructions')}</label>
                  <InfoHint label={copy('assistantPrompt', 'Extra prompt instructions')} text={copy('assistantPromptHint', 'Optional store-specific rules, such as tone or what categories to prioritize.')} />
                </div>
                <textarea id="portal-ai-prompt" className="input mt-1 resize-none" rows={4} value={editorDraft.customer_portal_ai_prompt || ''} disabled={privateAiLocked} placeholder={privateAiLocked ? privateAiNotice : undefined} onChange={(event) => setDraft('customer_portal_ai_prompt', event.target.value)} />
              </div>

            </div>
            ) : null}

            <div>
              <div className="mb-2 flex items-center gap-2 text-sm font-semibold text-slate-900">
                <ExternalLink className="h-4 w-4" />
                {copy('customerUrl', 'Customer URL')}
                <InfoHint label={copy('customerUrl', 'Customer URL')} text={copy('customerUrlHint', 'Set a custom public path here, then publish that path through a separate customer-facing Funnel so the customer link is harder to guess from the admin side.')} />
              </div>
              <div className="break-all rounded-xl bg-white px-3 py-2 text-sm text-slate-700">{generatedPublicUrl}</div>
              <div data-testid="portal-publish-address-grid" className="mt-3 grid min-w-0 gap-3 lg:grid-cols-2">
                <div>
                <label htmlFor="portal-public-path" className="block text-sm font-medium text-slate-700">{copy('publicPathInput', 'Custom public path')}</label>
                <input
                  id="portal-public-path" aria-invalid={failedField('customer_portal_path') ? true : undefined} aria-describedby={failedField('customer_portal_path') ? 'portal-public-path-error' : undefined}
                  name="customer_portal_path"
                  className="input mt-1"
                  value={editorDraft.customer_portal_path || ''}
                  placeholder={copy('publicPathPlaceholder', '/your-customer-link')}
                  onChange={(event) => setDraft('customer_portal_path', event.target.value)}
                />
                <FieldAlert id="portal-public-path" message={failedField('customer_portal_path')} />
                </div>
                <div>
                  <div className="flex items-center gap-1.5">
                    <label htmlFor="portal-public-url" className="text-sm font-medium text-slate-700">{copy('publicUrlLabel', 'Public website URL')}</label>
                    <InfoHint label={copy('publicUrlLabel', 'Public website URL')} text={copy('publicUrlHint', 'Use a different public domain or Funnel URL here when you publish the website outside the admin link.')} />
                  </div>
                  <input
                    id="portal-public-url" aria-invalid={failedField('customer_portal_public_url') ? true : undefined} aria-describedby={failedField('customer_portal_public_url') ? 'portal-public-url-error' : undefined}
                    name="customer_portal_public_url"
                    className="input mt-1"
                    value={editorDraft.customer_portal_public_url || ''}
                    placeholder={copy('publicUrlPlaceholder', 'https://customers.example.com')}
                    onChange={(event) => setDraft('customer_portal_public_url', event.target.value)}
                  />
                  <FieldAlert id="portal-public-url" message={failedField('customer_portal_public_url')} />
                </div>
              </div>
              <label className="mt-3 flex min-h-11 items-center justify-between gap-4 rounded-xl border border-slate-200 bg-white px-3 py-2.5">
                <div>
                  <HintLabel
                    title={ed('web_editor_lang_switch', 'Show the English/Khmer switch', 'បង្ហាញប៊ូតុងប្ដូរភាសា អង់គ្លេស/ខ្មែរ')}
                    hint={ed('web_editor_lang_switch_hint', 'Only shows or hides the English/Khmer language switch on the website.', 'គ្រាន់តែបង្ហាញ ឬលាក់ប៊ូតុងប្ដូរភាសា អង់គ្លេស/ខ្មែរ នៅលើគេហទំព័រ។')}
                  />
                </div>
                <input id="portal-translate-widget-enabled" name="customer_portal_translate_widget_enabled" type="checkbox" checked={!!editorDraft.customer_portal_translate_widget_enabled} onChange={(event) => setDraft('customer_portal_translate_widget_enabled', event.target.checked)} />
              </label>
              <div className="mt-3 rounded-2xl border border-slate-200 bg-white p-4">
                <HintLabel
                  title={copy('translationOverrides', 'Dynamic content translations')}
                  hint={copy('translationOverridesHint', 'Optional JSON for About, FAQ, assistant, submission, social labels, and product description translations. Business name, short tagline, and website intro stay original.')}
                />
                <textarea
                  id="portal-translations-json" aria-invalid={failedField('customer_portal_translations') ? true : undefined} aria-describedby={failedField('customer_portal_translations') ? 'portal-translations-json-error' : undefined}
                  name="customer_portal_translations"
                  className="input mt-2 min-h-[140px] resize-y font-mono text-xs"
                  spellCheck={false}
                  value={editorDraft.customer_portal_translations || '{}'}
                  onChange={(event) => setDraft('customer_portal_translations', event.target.value)}
                />
                <FieldAlert id="portal-translations-json" message={failedField('customer_portal_translations')} />
                <details className="mt-2 text-xs text-slate-500">
                  <summary className="cursor-pointer font-semibold text-slate-600">{copy('translationOverridesExample', 'Example format')}</summary>
                  <pre className="mt-2 overflow-x-auto rounded-xl bg-slate-50 p-3 text-[11px] leading-5 text-slate-600">{`{
    "km": {
      "aboutTitle": "អំពីយើង",
      "promotionsTitle": "ការផ្ដល់ជូនពិសេស",
      "aboutBlocks": {
        "block-id": { "title": "ចំណងជើង", "body": "ខ្លឹមសារ" }
      },
      "promoItems": {
        "promo-id": { "title": "ចំណងជើងការផ្ដល់ជូន", "body": "ខ្លឹមសារការផ្ដល់ជូន", "ctaLabel": "មើលឥឡូវនេះ" }
      },
      "faqItems": {
        "faq-id": { "question": "សំណួរ", "answer": "ចម្លើយ" }
      },
      "products": {
        "123": { "description": "ការពិពណ៌នាផលិតផល" }
      }
    }
  }`}</pre>
                </details>
              </div>
              <a className="mt-3 inline-flex items-center gap-2 text-sm font-medium text-sky-700 hover:text-sky-800" href={publicPortalUrl} target="_blank" rel="noreferrer">
                <ExternalLink className="h-4 w-4" />
                {copy('openEmbeddedPreview', 'Open public preview')}
              </a>
            </div>

            <div>
              <label htmlFor="portal-language" className="block text-sm font-medium text-slate-700">{copy('websiteLanguage', 'Website language')}</label>
              <AppSelect
                id="portal-language"
                name="customer_portal_language"
                value={editorDraft.customer_portal_language || 'auto'}
                onChange={(nextValue) => setDraft('customer_portal_language', nextValue)}
                ariaLabel={copy('websiteLanguage', 'Website language')}
                className="mt-1 w-full"
                buttonClassName="h-10 w-full"
                menuClassName="min-w-[12rem]"
                options={[
                  { value: 'auto', label: ed('web_editor_lang_default', 'English (default)', 'អង់គ្លេស (លំនាំដើម)') },
                  { value: 'en', label: copy('english', 'English') },
                  { value: 'km', label: copy('khmer', 'Khmer') },
                ]}
              />
            </div>

            <div className="rounded-2xl border border-sky-200 bg-sky-50 p-4">
              <HintLabel
                className="text-sm font-semibold text-sky-900"
                title={copy('portalMembershipSettings', 'Membership settings')}
                hint={copy('pointsPageHint', 'Point earning rules, redemption values, customer point notes, and reward-point defaults are managed in Loyalty Points so the Website Editor can stay focused on customer-facing content.')}
              />
                <button type="button" className="btn-secondary mt-2 text-sm" onClick={() => navigateTo('loyalty_points')}>
                  {copy('openPointsPage', 'Open Loyalty Points', 'បើកទំព័រពិន្ទុស្មោះត្រង់')}
                </button>
            </div>

            <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
              <div className="text-sm font-semibold text-slate-900">{copy('portalSubmissionSettings', 'Submission settings')}</div>
              <div className="mt-4 grid gap-4">
                <label className="flex items-center justify-between rounded-2xl border border-slate-200 bg-white px-4 py-3">
                  <span className="text-sm font-medium text-slate-700">{copy('submissionFeature', 'Enable share submissions')}</span>
                  <input id="portal-submission-enabled" name="customer_portal_submission_enabled" type="checkbox" checked={!!editorDraft.customer_portal_submission_enabled} onChange={(event) => setDraft('customer_portal_submission_enabled', event.target.checked)} />
                </label>
                <div>
                  <div className="flex items-center gap-1.5">
                    <label htmlFor="portal-submission-instructions" className="text-sm font-medium text-slate-700">{copy('submissionInstructions', 'Submission instructions')}</label>
                    <InfoHint label={copy('submissionInstructions', 'Submission instructions')} text={copy('submissionInstructionsHint', 'Customers can only submit screenshots. Staff reviews and awards points inside Business OS.')} />
                  </div>
                  <textarea id="portal-submission-instructions" name="customer_portal_submission_instructions" autoComplete="off" className="input mt-1 resize-none" rows={4} value={editorDraft.customer_portal_submission_instructions || ''} onChange={(event) => setDraft('customer_portal_submission_instructions', event.target.value)} />
                </div>
              </div>
            </div>

            <div className="rounded-2xl border border-sky-200 bg-sky-50 p-4">
              <HintLabel
                className="text-sm font-semibold text-sky-900"
                title={copy('reviewQueue', 'Review queue')}
                hint={copy('reviewQueueMovedHint', 'Approving, rejecting, and awarding points for customer share submissions now happens in Loyalty Points, alongside the rest of the points rules.')}
              />
              <button type="button" className="btn-secondary mt-2 text-sm" onClick={() => navigateTo('loyalty_points')}>
                {copy('openPointsPage', 'Open Loyalty Points', 'បើកទំព័រពិន្ទុស្មោះត្រង់')}
              </button>
            </div>
          </div>
        </div>
      </SectionShell>
      {showAnnouncementStripModal && (
        <Suspense fallback={null}>
          <ManageAnnouncementStripModal
            onClose={() => setShowAnnouncementStripModal(false)}
            productOptions={(products as Array<{ id?: unknown; name?: unknown }>)
              .filter((p) => p.id != null && p.name != null)
              .map((p) => ({ id: Number(p.id), name: String(p.name) }))}
          />
        </Suspense>
      )}
      {confirmDialog}
    </aside>
  )
}
