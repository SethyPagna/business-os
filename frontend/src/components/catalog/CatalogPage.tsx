import { Suspense, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ClipboardEvent, Dispatch, RefObject, SetStateAction } from 'react'
import { lazyRetry } from '../../utils/lazyImport.ts'
import { startVisibleInterval } from '../../utils/visibilityPolling.ts'
import { fuzzyTextMatches, matchesSearchTermGroups, sortBySearchRelevance } from '../../utils/searchMatch.ts'
import { fmtTime } from '../../utils/formatters.ts'
import { normalizePriceValue } from '../../utils/pricing.ts'
import { settingsSaveNormalisedKeys } from '../../utils/settingsSave.ts'
import { buildPortalContactEntries, buildPortalSocialFromConfig, portalContactFooterLinks, portalFooterAccounts } from './portalSocialLinks.ts'
import { SOCIAL_ACCOUNTS_KEY, type SocialAccount } from './portalSocialAccounts.ts'
import { ACCOUNT_PROBLEM_TEXT, accountField, accountsAfterSave, accountsSave, editorAccounts, isAccountField, isSocialAccountSetting, joinStoredAccounts, previewAccounts, publishedAccountsText, SOCIAL_ACCOUNTS_CHANGED } from './portalSocialAccountsDraft.ts'
import { canWriteSettingKey } from '../../utils/portalPermissions.ts'
import { registerDirtyWork } from '../../utils/dirtyWork.ts'
import Bot from 'lucide-react/dist/esm/icons/bot.js'
import HelpCircle from 'lucide-react/dist/esm/icons/help-circle.js'
import ShoppingBag from 'lucide-react/dist/esm/icons/shopping-bag.js'
import Store from 'lucide-react/dist/esm/icons/store.js'
import type { LucideIcon } from 'lucide-react'
import { useIsPageActive } from '../shared/pageActivity'
import { clampPage } from '../shared/PaginationControls'
import { isBrokenLocalizedString, useApp, useSync } from '../../app/AppContextCore.tsx'
import { withoutAssistantSettings } from '../../utils/productPlan.ts'
import {
  beginTrackedRequest,
  invalidateTrackedRequest,
  isTrackedRequestCurrent,
  withLoaderTimeout,
} from '../../utils/loaders.ts'
import { beginKeyedAction, beginSingleAction, finishKeyedAction, finishSingleAction } from '../../utils/actionGuards.ts'
import { pickFiles } from '../../utils/filePicker.ts'
import { SectionShell } from './catalogUi'
import CatalogPreviewSurface from './CatalogPreviewSurface'
import PortalFooter from './legal/LegalPages.tsx'
import { bootstrapPageSizeMatchesViewer, CATALOG_DEFAULT_PAGE_SIZE, normalizeCatalogPageSize, readStoredCatalogPageSize, writeStoredCatalogPageSize } from './catalogPagination'
import { DEFAULT_PORTAL_BROWSE_SORT, isDefaultPortalBrowse, isPortalPriceSort, portalBrowseParams, usePortalBrowse } from './portalBrowse.ts'
import {
  createAboutBlock,
  createPromoItem,
  normalizeAboutBlocks,
  normalizeGoogleMapsEmbed,
  normalizePromoItems,
  serializeAboutBlocks,
  serializePromoItems,
} from './portalEditorUtils.ts'
import { portalScrollBehavior } from './portalMotion.ts'
import { resolveProductNames } from './productDetailSections.ts'
import {
  clampToRange,
  getPortalProductGridClass,
  PORTAL_GRID_LIMITS,
  normalizeRecommendedProductIds,
  productMatchesPortalBranches,
  buildPortalPricePresentation,
  resolvePortalStockStatus,
  shouldShowStockStatus,
  type ColumnRange,
} from './portalCatalogDisplay.ts'
import type { ProductDetailViewState } from './ProductDetailFlyout'
import { buildProductSearchTerms } from '../products/helpers/productFilterHelpers.ts'
import { ADMIN_MAX_PRODUCT_GALLERY_IMAGES } from '../products/helpers/productGalleryHelpers.ts'
import { normalizePortalLanguage, PORTAL_COPY_LANGUAGE_OPTIONS, readStoredPortalLanguage, storePortalLanguage } from './portalLanguageOptions.ts'
import { portalAnnouncementIssues, resolvePortalAnnouncement } from './portalAnnouncement.ts'
import {
  normalizePortalTranslations,
  stringifyPortalTranslations,
} from './portalTranslationData.ts'
import {
  applyPrivateAiRead,
  createPrivateAiState,
  editPrivateAi,
  isPrivateAiKey,
  privateAiBlocksSave,
  privateAiFormValues,
  privateAiSaveChanges,
  settlePrivateAiSave,
} from './portalPrivateAi.ts'
import {
  changedElsewhere,
  discardEditorDraft,
  findUnsafeLink,
  isAboutImageRefusal,
  isEditedSetting,
  isLoadedValue,
  keepEditedValues,
  markEdited,
  overlayStaffSettings,
  unmarkEdited,
  readStaffSettings,
  replaceDraftValues,
  settleSavedEdits,
  siteUploadPath,
  type EditorDraft,
  type RefusedLink,
  type StaffSettings,
} from './portalEditorDraft.ts'
import { resolveCatalogAssetUrl } from './catalogAssetUrls'
import { FAQ_STARTER_TEXT, AI_FAQ_STARTER_TEXT } from './faqStarterText.ts'
// Type only: erased from the build. A run-time import would pull the lazy catalog-editor chunk (which imports this one) into this chunk's static closure.
import type { EditorSectionId } from './editor/editorSections.ts'
import { aggregateInitialOptions } from '../../utils/initials.ts'
import { PORTAL_DARK_SURFACE, PORTAL_LIGHT_SURFACE } from './portalContrast.ts'

const loadCatalogEditorSurface = () => import('./CatalogEditorSurface')
const loadCatalogProductsSection = () => import('./CatalogProductsSection')
const loadCatalogSecondaryTabs = () => import('./CatalogSecondaryTabs')
type PortalLanguagePacksModule = typeof import('./portalLanguagePacks.ts')
type PortalContentI18nModule = typeof import('./portalContentI18n.ts')
let portalLanguagePacksModulePromise: Promise<PortalLanguagePacksModule> | null = null
let portalContentI18nModulePromise: Promise<PortalContentI18nModule> | null = null
function loadPortalLanguagePacksModule(): Promise<PortalLanguagePacksModule> {
  if (!portalLanguagePacksModulePromise) {
    portalLanguagePacksModulePromise = import('./portalLanguagePacks.ts')
  }
  return portalLanguagePacksModulePromise
}
function loadPortalContentI18nModule(): Promise<PortalContentI18nModule> {
  if (!portalContentI18nModulePromise) {
    portalContentI18nModulePromise = import('./portalContentI18n.ts')
  }
  return portalContentI18nModulePromise
}

const CatalogEditorSurface = lazyRetry(loadCatalogEditorSurface, 'catalog-editor-surface')
const CatalogProductsSection = lazyRetry(loadCatalogProductsSection, 'catalog-products-section')
const CatalogSecondaryTabs = lazyRetry(loadCatalogSecondaryTabs, 'catalog-secondary-tabs')
const PortalPromotionsBanner = lazyRetry(() => import('./PortalPromotionsBanner'), 'catalog-page-promotions-banner')

const CATALOG_PORTAL_AI_STATUS_TIMEOUT_MS = 8000
const CATALOG_PORTAL_EDITOR_HELPERS_TIMEOUT_MS = 10000
const CATALOG_PORTAL_BOOTSTRAP_TIMEOUT_MS = 15000
const CATALOG_PORTAL_PRODUCT_SEARCH_TIMEOUT_MS = 12000
const CATALOG_PORTAL_AI_REQUEST_TIMEOUT_MS = 25000
const CATALOG_MEMBERSHIP_LOOKUP_TIMEOUT_MS = 12000
const CATALOG_PORTAL_SUBMISSION_TIMEOUT_MS = 12000
const CATALOG_SUBMISSION_MAX_SCREENSHOTS = 8
const CATALOG_IMAGE_READ_CONCURRENCY = 2
const PORTAL_CACHE_KEY = 'business-os-catalog-portal-cache'
const PORTAL_CACHE_PRODUCT_LIMIT = 80
const PORTAL_CACHE_MAX_AGE_MS = 1000 * 60 * 20
const WEBSITE_EDITOR_WORK_KEY = 'website-editor'
// The Worker still stores and publishes 1 phone column (the shop shows it as 2),
// so a stored 1 the owner did not change is sent back as 1.
const STORED_PHONE_COLUMNS: ColumnRange = [1, PORTAL_GRID_LIMITS.phone[1]]

type LegacyCatalogRecord = Record<string, any>
type CopyFunction = (key: string, fallback?: string, fallbackKm?: string) => string
type PortalSaveResult = { ok: true } | { ok: false; field?: string; messageKey?: string }
type CatalogProduct = LegacyCatalogRecord & {
  id: string | number
  name?: string
  brand?: string
  category?: string
  barcode?: string
  sku?: string
  image_path?: string
  image_gallery?: unknown[]
  // Server-computed availability (routes/portal.ts attachPortalStockStatus);
  // the raw quantity fields below only survive in legacy/local snapshots.
  stock_status?: string
  branch_availability?: Array<{ branch_id?: string | number | null; status?: string }>
  branch_stock?: Array<{ branch_id?: string | number | null; quantity?: string | number | null }>
  stock_quantity?: string | number | null
}
type PortalConfig = LegacyCatalogRecord & {
  aiEnabled?: boolean
  aiProviderId?: string | number | null
  addressLink?: string
  businessAddress?: string
  businessLegalName?: string
  businessRegistrationNumber?: string
  businessCover?: string
  businessEmail?: string
  businessFavicon?: string
  businessLogo?: string
  businessName?: string
  businessPhone?: string
  contactLinkLabels?: Record<string, string>
  contactLinks?: Record<string, string>
  exchangeRate?: string | number
  faqItems?: FaqItem[]
  gridColumnsAuto?: boolean
  announcementEnabled?: boolean
  announcementTextEn?: string
  announcementTextKm?: string
  announcementLink?: string
  announcementStart?: string
  announcementEnd?: string
  announcementVersion?: string
  gridColumnsDesktop?: string | number
  gridColumnsMobile?: string | number
  language?: string
  links?: Record<string, string>
  linkLabels?: Record<string, string>
  socialAccounts?: unknown
  lowStockThreshold?: string | number
  outOfStockThreshold?: string | number
  priceDisplay?: string
  productCautionDefault?: string
  productNeedMoreDetailsDefault?: string
  refreshSeconds?: string | number
  showAbout?: boolean
  showCatalog?: boolean
  showContactInstagram?: boolean
  showContactMessenger?: boolean
  showContactTelegram?: boolean
  showContactPhone?: boolean
  showContactWhatsapp?: boolean
  showCover?: boolean
  showEmail?: boolean
  showFacebook?: boolean
  showFaq?: boolean
  showGoogleMap?: boolean
  showInstagram?: boolean
  showMembership?: boolean
  showPhone?: boolean
  showPrices?: boolean
  showPromotions?: boolean
  showTelegram?: boolean
  showWebsite?: boolean
  stockThresholdMode?: string
  submissionEnabled?: boolean
  submissionRewardPoints?: string | number
  title?: string
  translateWidgetEnabled?: boolean
}
type PortalDraft = LegacyCatalogRecord
type FaqItem = { id: string; question: string; answer: string }
type PortalMediaBlock = LegacyCatalogRecord & { id?: unknown; type?: string; mediaUrl?: string }
type GalleryViewState = { open: boolean; title: string; items: string[]; index: number }
type PortalImageViewState = { open: boolean; title: string; images: string[]; index: number }
type FilePickerState = { open: boolean; target?: unknown; mediaType: string; title: string }
type SubmissionDraft = { platform: string; note: string; screenshots: string[] }
type PortalTab = { key: string; label: string; icon: LucideIcon }
// The sections this person can see, in the bar's order (editor/editorSections.ts holds what each one edits).
type EditorSection = EditorSectionId
type PortalInitialOption = ReturnType<typeof aggregateInitialOptions>[number]
type CatalogOption = { id: string | number; name: string }
type CatalogApi = LegacyCatalogRecord
type UploadStatus = 'idle' | 'uploading' | 'uploaded' | 'error' | 'cancelled'
type ProcessingStatus = 'idle' | 'uploading' | 'ready' | 'error' | 'cancelled' | string
type UploadState = {
  status: UploadStatus
  progress: number
  previewUrl: string
  error: string
  fileName: string
  publicPath: string
  processingStatus: ProcessingStatus
  mediaJobId: string
  cacheVersion: string
}
type UploadAction = {
  key?: unknown
  type?: unknown
  fileName?: unknown
  previewUrl?: unknown
  progress?: unknown
  publicPath?: unknown
  processingStatus?: unknown
  mediaJobId?: unknown
  cacheVersion?: unknown
  error?: unknown
}
type CatalogAppContext = {
  hasPermission: (permission: string) => boolean
  hasFeature: (key: string) => boolean
  navigateTo: (page: string) => void
  saveSettings: (settings: Record<string, unknown>, options?: unknown) => Promise<unknown> | unknown
  notify: (message: string, type?: string) => void
  theme?: string
  toggleTheme: () => void
  user?: LegacyCatalogRecord | null
  t: (key: string) => string
  language?: string
}
type CatalogSyncContext = { syncChannel?: { channel?: string; ownSettingsWrite?: boolean } | null }

function getCatalogApi(): CatalogApi {
  return (window as Window & { api?: CatalogApi }).api || {}
}

function getCatalogErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : String((error as LegacyCatalogRecord)?.message || fallback)
}

function createInitialUploadState(): UploadState {
  return {
    status: 'idle',
    progress: 0,
    previewUrl: '',
    error: '',
    fileName: '',
    publicPath: '',
    processingStatus: 'idle',
    mediaJobId: '',
    cacheVersion: '',
  }
}

function isTemporaryPreviewUrl(value: unknown): boolean {
  const raw = String(value || '').trim().toLowerCase()
  return raw.startsWith('blob:') || raw.startsWith('data:')
}

function sanitizePersistedMediaPath(value: unknown, fallback = ''): string {
  const raw = String(value || '').trim()
  if (!raw) return ''
  if (isTemporaryPreviewUrl(raw)) return String(fallback || '').trim()
  return raw
}

function buildCacheBustedMediaPath(path: unknown, version: unknown): string {
  const rawPath = resolveCatalogAssetUrl(path) || String(path || '').trim()
  const rawVersion = String(version || '').trim()
  if (!rawPath || !rawVersion) return rawPath
  if (isTemporaryPreviewUrl(rawPath)) return rawPath
  try {
    const parsed = new URL(rawPath, 'http://localhost')
    parsed.searchParams.set('v', rawVersion)
    if (/^https?:\/\//i.test(rawPath)) return parsed.toString()
    return `${parsed.pathname}${parsed.search}${parsed.hash}`
  } catch (_) {
    const withoutVersion = String(rawPath)
      .replace(/([?&])v=[^&#]*(&?)/, (_match, prefix, suffix) => (suffix ? prefix : ''))
      .replace(/[?&]$/, '')
    return `${withoutVersion}${withoutVersion.includes('?') ? '&' : '?'}v=${encodeURIComponent(rawVersion)}`
  }
}

function reduceUploadState(state: Record<string, UploadState> = {}, action: UploadAction = {}): Record<string, UploadState> {
  const key = String(action.key || '').trim()
  if (!key) return state
  const current = state[key] || { ...createInitialUploadState() }
  if (action.type === 'start') {
    return {
      ...state,
      [key]: {
        ...current,
        status: 'uploading',
        progress: 0,
        fileName: String(action.fileName || current.fileName || ''),
        previewUrl: String(action.previewUrl || ''),
        error: '',
        processingStatus: 'uploading',
      },
    }
  }
  if (action.type === 'progress') {
    return {
      ...state,
      [key]: {
        ...current,
        status: 'uploading',
        progress: Math.max(0, Math.min(100, Number(action.progress || 0))),
      },
    }
  }
  if (action.type === 'success') {
    return {
      ...state,
      [key]: {
        ...current,
        status: 'uploaded',
        progress: 100,
        error: '',
        publicPath: String(action.publicPath || current.publicPath || ''),
        processingStatus: String(action.processingStatus || current.processingStatus || 'ready'),
        mediaJobId: String(action.mediaJobId || current.mediaJobId || ''),
        cacheVersion: String(action.cacheVersion || current.cacheVersion || ''),
      },
    }
  }
  if (action.type === 'error') {
    return {
      ...state,
      [key]: {
        ...current,
        status: 'error',
        error: String(action.error || 'Upload failed'),
        processingStatus: 'error',
      },
    }
  }
  if (action.type === 'cancel') {
    return {
      ...state,
      [key]: {
        ...current,
        status: 'cancelled',
        processingStatus: 'cancelled',
      },
    }
  }
  return state
}

function normalizePortalInitialOptions(value: unknown): PortalInitialOption[] {
  if (!Array.isArray(value)) return []
  return aggregateInitialOptions(value.map((item) => (
    typeof item === 'string'
      ? { key: item, value: item, count: 1 }
      : item
  )))
}

function normalizeCatalogOptions(value: unknown): CatalogOption[] {
  if (!Array.isArray(value)) return []
  return value.map((item, index) => {
    if (typeof item === 'string') return { id: item || index, name: item }
    return {
      id: (item as LegacyCatalogRecord)?.id ?? index,
      name: String((item as LegacyCatalogRecord)?.name ?? item ?? ''),
    }
  }).filter((item) => item.name)
}

function normalizeBrandOptions(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map((item) => (typeof item === 'string' ? item : String((item as LegacyCatalogRecord)?.name ?? item ?? ''))).filter(Boolean)
}

function getAboutBlockLabel(type: unknown): string {
  if (type === 'image') return 'Image block'
  if (type === 'video') return 'Video block'
  return 'Text block'
}

function withAssetVersion(url: unknown, versionSeed: unknown): string {
  const raw = String(url || '').trim()
  if (!raw) return ''
  if (raw.startsWith('blob:') || raw.startsWith('data:')) return raw
  const seed = String(versionSeed || '').trim()
  if (!seed) return raw
  const separator = raw.includes('?') ? '&' : '?'
  return `${raw}${separator}v=${encodeURIComponent(seed)}`
}

function sectionForLinkField(field: string): EditorSectionId {
  if (field.startsWith('about_blocks[')) return 'about'
  if (field.startsWith('promo_items[')) return 'posts'
  return 'shop'
}

function sanitizePortalMediaValue(value: unknown, fallback = ''): string {
  return sanitizePersistedMediaPath(value, fallback)
}

/**
 * CatalogPage
 * Internal mode: Portal editor + live preview with settings persistence.
 * Public mode: Read-only customer portal catalog/membership experience.
 */
/** Resolve a portal-localized string from the shared language packs. */
function tt(
  lang: unknown,
  key: string,
  fallback: string,
  fallbackKm = fallback,
  languagePacksModule?: PortalLanguagePacksModule | null,
): string {
  const localized = languagePacksModule?.getPortalLanguageText(lang, key) || ''
  if (localized && !isBrokenLocalizedString(localized)) return localized
  if (lang === 'km' && fallbackKm && !isBrokenLocalizedString(fallbackKm)) return fallbackKm
  return fallback
}

/** Parse UI setting flags stored as boolean-like string values. */
function toBoolean(value: unknown, fallback = false): boolean {
  if (typeof value === 'boolean') return value
  if (value == null || value === '') return fallback
  return ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase())
}

/** Parse a finite numeric value or fall back. */
function toNumber(value: unknown, fallback: unknown = 0): number {
  const parsed = Number(value)
  const fallbackNumber = Number(fallback)
  return Number.isFinite(parsed) ? parsed : (Number.isFinite(fallbackNumber) ? fallbackNumber : 0)
}

/**
 * A Website Editor stock level as the text the Worker stores: a non-negative number, or '' when empty/invalid
 * (empty = the website uses the shop's low-stock setting; never a made-up default such as 10).
 */
function websiteStockLevel(value: unknown): string {
  const text = String(value ?? '').trim()
  if (text === '') return ''
  const parsed = Number(text)
  return Number.isFinite(parsed) && parsed >= 0 ? String(parsed) : ''
}

/** Restrict price display mode to supported options only. */
function normalizePriceDisplay(value: unknown): string {
  const raw = String(value || '').trim()
  return ['USD', 'KHR', 'BOTH'].includes(raw) ? raw : 'USD'
}

/** Normalize hex colors for customer portal theme controls. */
function normalizeHexColor(value: unknown, fallback: string): string {
  const raw = String(value || '').trim()
  return /^#[0-9a-fA-F]{6}$/.test(raw) ? raw.toLowerCase() : fallback
}

/** Keep optional outbound portal links to full http/https URLs only. */
function normalizeExternalUrl(value: unknown): string {
  const raw = String(value || '').trim()
  if (!raw) return ''
  const normalized = /^https?:\/\//i.test(raw)
    ? raw
    : (/^(www\.|[\w-]+(\.[\w-]+)+|maps\.app\.goo\.gl|goo\.gl\/maps)/i.test(raw) ? `https://${raw}` : '')
  if (!normalized) return ''
  try {
    const url = new URL(normalized)
    if (!/^https?:$/i.test(url.protocol)) return ''
    return url.toString().replace(/\/$/, '')
  } catch (_) {
    return ''
  }
}

function createFaqId(prefix = 'faq'): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

function normalizeFaqItems(input: unknown): FaqItem[] {
  if (!Array.isArray(input)) return []
  const usedIds = new Set()
  return input
    .map((item, index) => {
      const baseId = String(item?.id || `faq-${index + 1}`).trim() || `faq-${index + 1}`
      let nextId = baseId
      if (usedIds.has(nextId)) {
        nextId = `${baseId}-${index + 1}`
      }
      while (usedIds.has(nextId)) {
        nextId = createFaqId(baseId)
      }
      usedIds.add(nextId)
      return {
        id: nextId,
        question: String(item?.question || '').trim(),
        answer: String(item?.answer || '').trim(),
      }
    })
    .filter((item) => item.question && item.answer)
}

const FAQ_TRANSLATION_LOOKUP = new Map(
  [...FAQ_STARTER_TEXT, ...AI_FAQ_STARTER_TEXT].flatMap(([index, question, answer]) => [
    [question.trim().toLowerCase(), `starterFaq.${index}.question`],
    [answer.trim().toLowerCase(), `starterFaq.${index}.answer`],
  ]),
)

function translatedPortalText(t: ((key: string) => string) | null | undefined, key: string, fallback: string): string {
  const fullKey = 'portalEditor.' + key
  const value = typeof t === 'function' ? t(fullKey) : ''
  return value && value !== fullKey ? value : fallback
}

function translateConfiguredFaqText(t: ((key: string) => string) | null | undefined, value: unknown): string {
  const text = String(value || '').trim()
  if (!text) return ''
  const key = FAQ_TRANSLATION_LOOKUP.get(text.toLowerCase())
  return key ? translatedPortalText(t, key, text) : text
}

function localizeConfiguredFaqItems(items: unknown, t: ((key: string) => string) | null | undefined): FaqItem[] {
  return normalizeFaqItems(items).map((item) => ({
    ...item,
    question: translateConfiguredFaqText(t, item.question),
    answer: translateConfiguredFaqText(t, item.answer),
  }))
}

function buildFaqStarterItems(t: ((key: string) => string) | null | undefined): FaqItem[] {
  const seed = Date.now()
  return FAQ_STARTER_TEXT.map(([index, question, answer]) => ({
    id: `faq-${seed}-${index}`,
    question: translatedPortalText(t, `starterFaq.${index}.question`, question),
    answer: translatedPortalText(t, `starterFaq.${index}.answer`, answer),
  }))
}

function buildAiFaqStarterItems(t: ((key: string) => string) | null | undefined): FaqItem[] {
  const seed = Date.now()
  return AI_FAQ_STARTER_TEXT.map(([index, question, answer]) => ({
    id: `faq-ai-${seed}-${index}`,
    question: translatedPortalText(t, `starterFaq.${index}.question`, question),
    answer: translatedPortalText(t, `starterFaq.${index}.answer`, answer),
  }))
}

/** Read cached portal payload to reduce visible loading delays on hard reload. */
function readPortalCache(): LegacyCatalogRecord | null {
  if (typeof window === 'undefined') return null
  try {
    // Inside the guard, not above it: merely touching window.localStorage /
    // sessionStorage throws where site data is blocked (Safari private mode,
    // Chrome's "block all cookies"), and this runs in a useRef initializer
    // during the first render.
    const stores = [window.sessionStorage, window.localStorage].filter(Boolean)
    let raw = ''
    let sourceStore: Storage | null = null
    for (const store of stores) {
      raw = store.getItem(PORTAL_CACHE_KEY) || ''
      if (raw) {
        sourceStore = store
        break
      }
    }
    if (!raw) return null
    if (raw.length > 1_500_000) {
      for (const store of stores) store.removeItem(PORTAL_CACHE_KEY)
      return null
    }
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    const ageMs = Date.now() - Number(parsed.cachedAt || 0)
    if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > PORTAL_CACHE_MAX_AGE_MS) {
      sourceStore?.removeItem(PORTAL_CACHE_KEY)
      return null
    }
    if (Array.isArray(parsed.products) && parsed.products.length > PORTAL_CACHE_PRODUCT_LIMIT) {
      parsed.products = parsed.products.slice(0, PORTAL_CACHE_PRODUCT_LIMIT)
    }
    return parsed
  } catch (_) {
    return null
  }
}

/** Persist lightweight portal payload cache for fast first paint after refresh. */
function writePortalCache(payload: LegacyCatalogRecord): void {
  if (typeof window === 'undefined') return
  try {
    const lightweightPayload = {
      ...payload,
      products: Array.isArray(payload?.products) ? payload.products.slice(0, PORTAL_CACHE_PRODUCT_LIMIT) : [],
    }
    const serialized = JSON.stringify({
      cachedAt: Date.now(),
      ...lightweightPayload,
    })
    sessionStorage.setItem(PORTAL_CACHE_KEY, serialized)
    localStorage.setItem(PORTAL_CACHE_KEY, serialized)
  } catch (_) {}
}

/** Normalize customer portal path input into safe route format. */
function normalizePortalPath(value: unknown): string {
  const cleaned = String(value || '')
    .trim()
    .replace(/^https?:\/\/[^/]+/i, '')
    .replace(/[^a-zA-Z0-9/_-]/g, '-')
    .replace(/\/+/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')

  return cleaned ? `/${cleaned}` : '/'
}

/** Prevent customer portal path overlap with protected backend namespaces. */
function isReservedPortalPath(value: string): boolean {
  return value === '/health' || value.startsWith('/api') || value.startsWith('/uploads')
}

function getPortalTabs(config: PortalConfig, copy?: CopyFunction | null): PortalTab[] {
  const items = [
    config?.showAbout ? { key: 'about', label: copy?.('about', 'About') || 'About', icon: Store } : null,
    config?.showCatalog ? { key: 'products', label: copy?.('products', 'Products') || 'Products', icon: ShoppingBag } : null,
    config?.showFaq ? { key: 'faq', label: copy?.('faq', 'FAQ') || 'FAQ', icon: HelpCircle } : null,
    config?.aiEnabled ? { key: 'ai', label: config?.aiTitle || copy?.('portalAssistant', 'AI assistant') || 'AI assistant', icon: Bot } : null,
  ]
  return items.filter(Boolean) as PortalTab[]
}

function resolvePortalActiveTab(config: PortalConfig, copy?: CopyFunction | null, current = ''): string {
  const tabs = getPortalTabs(config, copy)
  const currentKey = String(current || '').trim()
  if (tabs.some((item) => item.key === currentKey)) return currentKey
  return tabs[0]?.key || 'about'
}

/** Convert runtime portal config into editable key/value draft payload. */
function buildDraft(config: PortalConfig): PortalDraft {
  return {
    business_name: config.businessName || '',
    business_phone: config.businessPhone || '',
    business_email: config.businessEmail || '',
    business_address: config.businessAddress || '',
    business_legal_name: config.businessLegalName || '',
    business_registration_number: config.businessRegistrationNumber || '',
    customer_portal_address_link: config.addressLink || '',
    customer_portal_business_tagline: config.businessTagline || '',
    customer_portal_google_maps_embed: config.googleMapsEmbed || '',
    customer_portal_show_google_map: !!config.showGoogleMap,
    customer_portal_logo_image: config.businessLogo || '',
    customer_portal_favicon_image: config.businessFavicon || '',
    customer_portal_logo_size: String(config.logoSize ?? 80),
    customer_portal_logo_fit: config.logoFit || 'cover',
    customer_portal_logo_zoom: String(config.logoZoom ?? 100),
    customer_portal_logo_position_x: String(config.logoPositionX ?? 50),
    customer_portal_logo_position_y: String(config.logoPositionY ?? 50),
    customer_portal_cover_image: config.businessCover || '',
    customer_portal_show_logo: !!config.showLogo,
    customer_portal_show_cover: !!config.showCover,
    customer_portal_show_phone: !!config.showPhone,
    customer_portal_show_email: !!config.showEmail,
    customer_portal_show_address: !!config.showAddress,
    // Prefill from the RAW stored override, not the RESOLVED publicUrl: prefilling
    // the resolved value (which folds in the BUSINESS_OS_PUBLIC_URL fallback) meant
    // every save froze that fallback into an explicit stored override, permanently
    // shadowing later env changes (the stale-publicUrl root cause). `??` keeps an
    // explicit blank override blank; the publicUrl fall-through only fires for an
    // older cached config that predates the publicUrlOverride field.
    customer_portal_public_url: (config.publicUrlOverride ?? config.publicUrl) || '',
    customer_portal_social_accounts: publishedAccountsText(config.socialAccounts),
    customer_portal_website: config.links?.website || '',
    customer_portal_facebook: config.links?.facebook || '',
    customer_portal_instagram: config.links?.instagram || '',
    customer_portal_telegram: config.links?.telegram || '',
    customer_portal_website_label: config.linkLabels?.website || 'Website',
    customer_portal_facebook_label: config.linkLabels?.facebook || 'Facebook',
    customer_portal_instagram_label: config.linkLabels?.instagram || 'Instagram',
    customer_portal_telegram_label: config.linkLabels?.telegram || 'Telegram',
    customer_portal_show_website: !!config.showWebsite,
    customer_portal_show_facebook: !!config.showFacebook,
    customer_portal_show_instagram: !!config.showInstagram,
    customer_portal_show_telegram: !!config.showTelegram,
    customer_portal_contact_messenger: config.contactLinks?.messenger || '',
    customer_portal_contact_telegram: config.contactLinks?.telegram || '',
    customer_portal_contact_whatsapp: config.contactLinks?.whatsapp || '',
    customer_portal_contact_phone: config.contactLinks?.phone || '',
    customer_portal_contact_instagram: config.contactLinks?.instagram || '',
    customer_portal_contact_messenger_label: config.contactLinkLabels?.messenger || 'Messenger',
    customer_portal_contact_telegram_label: config.contactLinkLabels?.telegram || 'Telegram',
    customer_portal_contact_whatsapp_label: config.contactLinkLabels?.whatsapp || 'WhatsApp',
    customer_portal_contact_phone_label: config.contactLinkLabels?.phone || '',
    customer_portal_contact_instagram_label: config.contactLinkLabels?.instagram || 'Instagram',
    customer_portal_show_contact_messenger: config.showContactMessenger !== false,
    customer_portal_show_contact_telegram: config.showContactTelegram !== false,
    customer_portal_show_contact_whatsapp: !!config.showContactWhatsapp,
    customer_portal_show_contact_phone: !!config.showContactPhone,
    customer_portal_show_contact_instagram: config.showContactInstagram !== false,
    customer_portal_title: config.businessName || config.title || '',
    customer_portal_title_size: String(config.titleSize ?? 40),
    customer_portal_intro: config.intro || '',
    customer_portal_ai_enabled: !!config.aiEnabled,
    customer_portal_ai_title: config.aiTitle || '',
    customer_portal_ai_intro: config.aiIntro || '',
    customer_portal_ai_disclaimer: config.aiDisclaimer || '',
    // The assistant's prompt and provider are not website config: the editor
    // keeps them in portalPrivateAi.ts state, read from the server's answer.
    customer_portal_show_faq: !!config.showFaq,
    customer_portal_faq_title: config.faqTitle || '',
    customer_portal_faq_items: JSON.stringify(Array.isArray(config.faqItems) ? config.faqItems : []),
    customer_portal_show_about: !!config.showAbout,
    customer_portal_about_title: config.aboutTitle || '',
    customer_portal_about_content: config.aboutContent || '',
    customer_portal_about_image: config.aboutImage || '',
    customer_portal_about_image_alt: config.aboutImageAlt || '',
    // Aug 24 request (Part 326 backlog item 3): a single Caution and a
    // single Need More Details block, set once here and shown on every
    // product's detail flyout -- not per-product, so these are plain
    // portal-wide settings keys, same shape as business_tagline/about_
    // content above, not a products-table column.
    customer_portal_product_caution_default: config.productCautionDefault || '',
    customer_portal_product_need_more_details_default: config.productNeedMoreDetailsDefault || '',
    customer_portal_about_blocks: serializeAboutBlocks(config.aboutBlocks || []),
    customer_portal_translations: stringifyPortalTranslations(config.translations || {}),
    customer_portal_hero_gradient_start: config.heroGradientStart || '#0f172a',
    customer_portal_hero_gradient_mid: config.heroGradientMid || '#14532d',
    customer_portal_hero_gradient_end: config.heroGradientEnd || '#ea580c',
    customer_portal_path: config.publicPath || '/customer-portal',
    customer_portal_language: config.languageSetting || 'auto',
    customer_portal_translate_widget_enabled: !!config.translateWidgetEnabled,
    customer_portal_show_catalog: !!config.showCatalog,
    // Membership history belongs to the authenticated Account profile only.
    customer_portal_show_membership: false,
    customer_portal_show_prices: !!config.showPrices,
    customer_portal_show_out_of_stock_products: !!config.showOutOfStockProducts,
    customer_portal_show_stock_status: config.showStockStatus !== false,
    customer_portal_show_product_brand: !!config.showProductBrand,
    customer_portal_show_product_category: !!config.showProductCategory,
    customer_portal_show_product_discount: !!config.showProductDiscount,
    customer_portal_price_display: config.priceDisplay || 'USD',
    customer_portal_show_top_seller_badge: !!config.showTopSellerBadge,
    customer_portal_show_top_product_badge: !!config.showTopProductBadge,
    customer_portal_show_recommended_badge: !!config.showRecommendedBadge,
    customer_portal_show_promotion_badge: !!config.showPromotionBadge,
    customer_portal_show_new_arrival_badge: !!config.showNewArrivalBadge,
    customer_portal_highlight_rank_limit: String(config.highlightRankLimit ?? 3),
    customer_portal_show_promotions: !!config.showPromotions,
    customer_portal_promotions_title: config.promotionsTitle || '',
    customer_portal_promotions_intro: config.promotionsIntro || '',
    customer_portal_promo_items: serializePromoItems(config.promoItems || []),
    customer_portal_recommended_product_ids: JSON.stringify(normalizeRecommendedProductIds(config.recommendedProductIds || [])),
    customer_portal_refresh_seconds: String(config.refreshSeconds ?? 20),
    customer_portal_stock_threshold_mode: config.stockThresholdMode || 'product',
    customer_portal_low_stock_threshold: String(config.lowStockThreshold ?? ''),
    customer_portal_out_of_stock_threshold: String(config.outOfStockThreshold ?? ''),
    customer_portal_grid_columns_auto: config.gridColumnsAuto !== false,
    customer_portal_announcement_enabled: !!config.announcementEnabled,
    customer_portal_announcement_text_en: config.announcementTextEn || '',
    customer_portal_announcement_text_km: config.announcementTextKm || '',
    customer_portal_announcement_link: config.announcementLink || '',
    customer_portal_announcement_start: config.announcementStart || '',
    customer_portal_announcement_end: config.announcementEnd || '',
    customer_portal_grid_columns_mobile: String(config.gridColumnsMobile ?? 1),
    customer_portal_grid_columns_desktop: String(config.gridColumnsDesktop ?? 4),
    customer_portal_points_basis: config.pointsBasis || 'usd',
    customer_portal_points_per_usd: String(config.pointsPerUsd ?? 1),
    customer_portal_points_per_khr: String(config.pointsPerKhr ?? 0),
    customer_portal_redeem_points: String(config.redeemPoints ?? 100),
    customer_portal_redeem_value_usd: String(config.redeemValueUsd ?? 1),
    customer_portal_redeem_value_khr: String(config.redeemValueKhr ?? 4100),
    customer_portal_show_point_value: !!config.showPointValue,
    customer_portal_membership_info_text: config.membershipInfoText || '',
    customer_portal_submission_enabled: !!config.submissionEnabled,
    customer_portal_submission_reward_points: String(config.submissionRewardPoints ?? 5),
    customer_portal_submission_instructions: config.submissionInstructions || '',
  }
}

/** Merge editor draft back into display config with clamping and defaults. */
function applyDraft(config: PortalConfig, draft: PortalDraft): PortalConfig {
  const languageSetting = draft.customer_portal_language || config.languageSetting || 'auto'
  const resolvedLanguage = languageSetting === 'auto'
    ? 'en'
    : languageSetting

  return {
    ...config,
    businessName: draft.business_name || config.businessName,
    businessPhone: draft.business_phone || '',
    businessEmail: draft.business_email || '',
    businessAddress: draft.business_address || '',
    businessLegalName: draft.business_legal_name || '',
    businessRegistrationNumber: draft.business_registration_number || '',
    addressLink: normalizeExternalUrl(draft.customer_portal_address_link || ''),
    businessTagline: draft.customer_portal_business_tagline || '',
    googleMapsEmbed: normalizeGoogleMapsEmbed(draft.customer_portal_google_maps_embed || config.googleMapsEmbed || ''),
    showGoogleMap: toBoolean(draft.customer_portal_show_google_map, config.showGoogleMap),
    businessLogo: draft.customer_portal_logo_image || '',
    businessFavicon: draft.customer_portal_favicon_image || '',
    logoSize: Math.min(144, Math.max(48, Math.round(toNumber(draft.customer_portal_logo_size, config.logoSize || 80)))),
    logoFit: draft.customer_portal_logo_fit === 'cover' ? 'cover' : 'contain',
    logoZoom: Math.min(180, Math.max(80, Math.round(toNumber(draft.customer_portal_logo_zoom, config.logoZoom || 100)))),
    logoPositionX: Math.min(100, Math.max(0, Math.round(toNumber(draft.customer_portal_logo_position_x, config.logoPositionX || 50)))),
    logoPositionY: Math.min(100, Math.max(0, Math.round(toNumber(draft.customer_portal_logo_position_y, config.logoPositionY || 50)))),
    businessCover: draft.customer_portal_cover_image || '',
    showLogo: toBoolean(draft.customer_portal_show_logo, config.showLogo),
    showCover: toBoolean(draft.customer_portal_show_cover, config.showCover),
    showPhone: toBoolean(draft.customer_portal_show_phone, config.showPhone),
    showEmail: toBoolean(draft.customer_portal_show_email, config.showEmail),
    showAddress: toBoolean(draft.customer_portal_show_address, config.showAddress),
    // Keep the raw override AND a resolved publicUrl in optimistic state: when the
    // override is cleared the resolved value falls back to the current (env-based)
    // publicUrl rather than going blank, mirroring the backend's fallback.
    publicUrlOverride: String(draft.customer_portal_public_url || '').trim(),
    publicUrl: String(draft.customer_portal_public_url || '').trim() || config.publicUrl || '',
    socialAccounts: previewAccounts(draft) ?? config.socialAccounts,
    links: {
      website: draft.customer_portal_website || '',
      facebook: draft.customer_portal_facebook || '',
      instagram: draft.customer_portal_instagram || '',
      telegram: draft.customer_portal_telegram || '',
    },
    linkLabels: {
      website: String(draft.customer_portal_website_label || config.linkLabels?.website || 'Website').trim() || 'Website',
      facebook: String(draft.customer_portal_facebook_label || config.linkLabels?.facebook || 'Facebook').trim() || 'Facebook',
      instagram: String(draft.customer_portal_instagram_label || config.linkLabels?.instagram || 'Instagram').trim() || 'Instagram',
      telegram: String(draft.customer_portal_telegram_label || config.linkLabels?.telegram || 'Telegram').trim() || 'Telegram',
    },
    showWebsite: toBoolean(draft.customer_portal_show_website, config.showWebsite),
    showFacebook: toBoolean(draft.customer_portal_show_facebook, config.showFacebook),
    showInstagram: toBoolean(draft.customer_portal_show_instagram, config.showInstagram),
    showTelegram: toBoolean(draft.customer_portal_show_telegram, config.showTelegram),
    contactLinks: {
      messenger: draft.customer_portal_contact_messenger || '',
      telegram: draft.customer_portal_contact_telegram || '',
      whatsapp: draft.customer_portal_contact_whatsapp || '',
      phone: draft.customer_portal_contact_phone || draft.business_phone || '',
      instagram: draft.customer_portal_contact_instagram || '',
    },
    contactLinkLabels: {
      messenger: String(draft.customer_portal_contact_messenger_label || config.contactLinkLabels?.messenger || 'Messenger').trim() || 'Messenger',
      telegram: String(draft.customer_portal_contact_telegram_label || config.contactLinkLabels?.telegram || 'Telegram').trim() || 'Telegram',
      whatsapp: String(draft.customer_portal_contact_whatsapp_label || config.contactLinkLabels?.whatsapp || 'WhatsApp').trim() || 'WhatsApp',
      phone: String(draft.customer_portal_contact_phone_label || config.contactLinkLabels?.phone || '').trim(),
      instagram: String(draft.customer_portal_contact_instagram_label || config.contactLinkLabels?.instagram || 'Instagram').trim() || 'Instagram',
    },
    showContactMessenger: toBoolean(draft.customer_portal_show_contact_messenger, config.showContactMessenger),
    showContactTelegram: toBoolean(draft.customer_portal_show_contact_telegram, config.showContactTelegram),
    showContactWhatsapp: toBoolean(draft.customer_portal_show_contact_whatsapp, config.showContactWhatsapp),
    showContactPhone: toBoolean(draft.customer_portal_show_contact_phone, config.showContactPhone),
    showContactInstagram: toBoolean(draft.customer_portal_show_contact_instagram, config.showContactInstagram !== false),
    title: draft.business_name || draft.customer_portal_title || config.businessName || config.title,
    titleSize: Math.min(64, Math.max(28, Math.round(toNumber(draft.customer_portal_title_size, config.titleSize || 40)))),
    intro: draft.customer_portal_intro || config.intro,
    aiEnabled: toBoolean(draft.customer_portal_ai_enabled, config.aiEnabled),
    aiTitle: String(draft.customer_portal_ai_title || config.aiTitle || 'Beauty Assistant').trim() || 'Beauty Assistant',
    aiIntro: String(draft.customer_portal_ai_intro || config.aiIntro || '').trim(),
    aiDisclaimer: String(draft.customer_portal_ai_disclaimer || config.aiDisclaimer || 'AI generated, for reference only.').trim() || 'AI generated, for reference only.',
    showFaq: toBoolean(draft.customer_portal_show_faq, config.showFaq),
    faqTitle: String(draft.customer_portal_faq_title || config.faqTitle || 'Frequently asked questions').trim() || 'Frequently asked questions',
    faqItems: (() => {
      try {
        const parsed = JSON.parse(draft.customer_portal_faq_items || JSON.stringify(config.faqItems || []))
        return normalizeFaqItems(parsed)
      } catch (_) {
        return normalizeFaqItems(config.faqItems)
      }
    })(),
    showAbout: toBoolean(draft.customer_portal_show_about, config.showAbout),
    aboutTitle: String(draft.customer_portal_about_title || config.aboutTitle || 'About us').trim() || 'About us',
    aboutContent: String(draft.customer_portal_about_content || config.aboutContent || '').trim(),
    aboutImage: String(draft.customer_portal_about_image || '').trim(),
    aboutImageAlt: String(draft.customer_portal_about_image_alt || '').trim(),
    productCautionDefault: String(draft.customer_portal_product_caution_default ?? config.productCautionDefault ?? '').trim(),
    productNeedMoreDetailsDefault: String(draft.customer_portal_product_need_more_details_default ?? config.productNeedMoreDetailsDefault ?? '').trim(),
    aboutBlocks: normalizeAboutBlocks(draft.customer_portal_about_blocks || config.aboutBlocks || []),
    translations: normalizePortalTranslations(draft.customer_portal_translations || config.translations || {}),
    heroGradientStart: normalizeHexColor(draft.customer_portal_hero_gradient_start, config.heroGradientStart || '#0f172a'),
    heroGradientMid: normalizeHexColor(draft.customer_portal_hero_gradient_mid, config.heroGradientMid || '#14532d'),
    heroGradientEnd: normalizeHexColor(draft.customer_portal_hero_gradient_end, config.heroGradientEnd || '#ea580c'),
    publicPath: normalizePortalPath(draft.customer_portal_path || config.publicPath || '/'),
    language: resolvedLanguage,
    languageSetting,
    translateWidgetEnabled: toBoolean(draft.customer_portal_translate_widget_enabled, config.translateWidgetEnabled),
    showCatalog: toBoolean(draft.customer_portal_show_catalog, config.showCatalog),
    showMembership: false,
    showPrices: toBoolean(draft.customer_portal_show_prices, config.showPrices),
    showOutOfStockProducts: toBoolean(draft.customer_portal_show_out_of_stock_products, config.showOutOfStockProducts ?? true),
    showStockStatus: toBoolean(draft.customer_portal_show_stock_status, config.showStockStatus ?? true),
    showProductBrand: toBoolean(draft.customer_portal_show_product_brand, config.showProductBrand ?? true),
    showProductCategory: toBoolean(draft.customer_portal_show_product_category, config.showProductCategory ?? true),
    showProductDiscount: toBoolean(draft.customer_portal_show_product_discount, config.showProductDiscount ?? true),
    priceDisplay: normalizePriceDisplay(draft.customer_portal_price_display || config.priceDisplay),
    showTopSellerBadge: toBoolean(draft.customer_portal_show_top_seller_badge, config.showTopSellerBadge ?? true),
    showTopProductBadge: toBoolean(draft.customer_portal_show_top_product_badge, config.showTopProductBadge ?? true),
    showRecommendedBadge: toBoolean(draft.customer_portal_show_recommended_badge, config.showRecommendedBadge ?? true),
    showPromotionBadge: toBoolean(draft.customer_portal_show_promotion_badge, config.showPromotionBadge ?? true),
    showNewArrivalBadge: toBoolean(draft.customer_portal_show_new_arrival_badge, config.showNewArrivalBadge ?? false),
    highlightRankLimit: Math.max(1, Math.min(10, Math.round(toNumber(draft.customer_portal_highlight_rank_limit, config.highlightRankLimit || 3)))),
    showPromotions: toBoolean(draft.customer_portal_show_promotions, config.showPromotions ?? true),
    promotionsTitle: String(draft.customer_portal_promotions_title || config.promotionsTitle || 'Featured offers').trim() || 'Featured offers',
    promotionsIntro: String(draft.customer_portal_promotions_intro || config.promotionsIntro || '').trim(),
    promoItems: normalizePromoItems(draft.customer_portal_promo_items || config.promoItems || []),
    recommendedProductIds: normalizeRecommendedProductIds(draft.customer_portal_recommended_product_ids || config.recommendedProductIds || []),
    refreshSeconds: Math.min(120, Math.max(5, Math.round(toNumber(draft.customer_portal_refresh_seconds, config.refreshSeconds)))),
    stockThresholdMode: draft.customer_portal_stock_threshold_mode === 'global' ? 'global' : 'product',
    lowStockThreshold: websiteStockLevel(draft.customer_portal_low_stock_threshold),
    outOfStockThreshold: websiteStockLevel(draft.customer_portal_out_of_stock_threshold),
    gridColumnsAuto: toBoolean(draft.customer_portal_grid_columns_auto, config.gridColumnsAuto !== false),
    announcementEnabled: toBoolean(draft.customer_portal_announcement_enabled, !!config.announcementEnabled),
    announcementTextEn: typeof draft.customer_portal_announcement_text_en === 'string' ? draft.customer_portal_announcement_text_en : config.announcementTextEn,
    announcementTextKm: typeof draft.customer_portal_announcement_text_km === 'string' ? draft.customer_portal_announcement_text_km : config.announcementTextKm,
    announcementLink: typeof draft.customer_portal_announcement_link === 'string' ? draft.customer_portal_announcement_link : config.announcementLink,
    announcementStart: typeof draft.customer_portal_announcement_start === 'string' ? draft.customer_portal_announcement_start : config.announcementStart,
    announcementEnd: typeof draft.customer_portal_announcement_end === 'string' ? draft.customer_portal_announcement_end : config.announcementEnd,
    gridColumnsMobile: clampToRange(Math.round(toNumber(draft.customer_portal_grid_columns_mobile, config.gridColumnsMobile || 1)), STORED_PHONE_COLUMNS),
    gridColumnsDesktop: clampToRange(Math.round(toNumber(draft.customer_portal_grid_columns_desktop, config.gridColumnsDesktop || 4)), PORTAL_GRID_LIMITS.desktop),
    pointsBasis: draft.customer_portal_points_basis === 'khr' ? 'khr' : 'usd',
    pointsPerUsd: toNumber(draft.customer_portal_points_per_usd, config.pointsPerUsd),
    pointsPerKhr: toNumber(draft.customer_portal_points_per_khr, config.pointsPerKhr),
    redeemPoints: Math.max(1, Math.floor(toNumber(draft.customer_portal_redeem_points, config.redeemPoints))),
    redeemValueUsd: Math.max(0, Math.round(toNumber(draft.customer_portal_redeem_value_usd, config.redeemValueUsd))),
    redeemValueKhr: (() => {
      const raw = Math.max(0, Math.round(toNumber(draft.customer_portal_redeem_value_khr, config.redeemValueKhr)))
      return raw === 0 ? 0 : Math.max(1000, Math.ceil(raw / 1000) * 1000)
    })(),
    showPointValue: toBoolean(draft.customer_portal_show_point_value, config.showPointValue),
    membershipInfoText: draft.customer_portal_membership_info_text || config.membershipInfoText,
    submissionEnabled: toBoolean(draft.customer_portal_submission_enabled, config.submissionEnabled),
    submissionRewardPoints: Math.max(0, Math.floor(toNumber(draft.customer_portal_submission_reward_points, config.submissionRewardPoints))),
    submissionInstructions: draft.customer_portal_submission_instructions || config.submissionInstructions,
  }
}

/** Build the full display gallery; only admins can write positions 4-5. */
function normalizeProductGallery(product: CatalogProduct | null | undefined): string[] {
  const source = Array.isArray(product?.image_gallery)
    ? product.image_gallery
    : (product?.image_path ? [product.image_path] : [])
  const unique: string[] = []
  const seen = new Set<string>()
  for (const item of source) {
    const value = String(item || '').trim()
    if (!value || seen.has(value)) continue
    seen.add(value)
    unique.push(value)
    if (unique.length >= ADMIN_MAX_PRODUCT_GALLERY_IMAGES) break
  }
  if (!unique.length && product?.image_path) unique.push(String(product.image_path))
  return unique
}

function buildRecommendedProductOption(product: CatalogProduct) {
  const id = Number(product?.id)
  return {
    id,
    name: String(product?.name || '').trim() || `#${id || ''}`,
    subtitle: [product?.brand, product?.category, product?.barcode].filter(Boolean).join(' - '),
    image: normalizeProductGallery(product)[0] || '',
  }
}

// Routed through fuzzyTextMatches (searchMatch.ts) instead of a plain
// `haystack.includes(token)` per-word check -- typo/joiner/word-order/
// diacritic tolerant, same fix as Products/Inventory/POS/portal.ts's own
// search (see that module's header comment for the full list of cases this
// covers). The length<2 guard is kept as-is (unrelated to the matching
// method -- avoids treating a single stray keystroke as a real search).
function productMatchesRecommendedSearch(product: CatalogProduct, searchTerm: unknown): boolean {
  const query = String(searchTerm || '').trim()
  if (query.length < 2) return false
  const haystack = [product?.name, product?.brand, product?.category, product?.barcode, product?.sku]
  return fuzzyTextMatches(haystack, query)
}

/** Format date/time strings robustly for public and editor views. */
function formatDateTime(value: unknown): string {
  if (!value) return '-'
  const raw = String(value)
  const date = new Date(raw.includes('T') ? raw : `${raw}Z`)
  // dd/mm/yyyy + 24-hour in Phnom Penh business time (day-first since Sep 4
  // 2026). A bare toLocaleString() rendered the VIEWER's locale and timezone,
  // which is the actual defect regardless of which order the app has chosen:
  // a wrong locale swaps day and month without failing. The app pins one
  // numeric format everywhere via fmtTime; this was one of the few strays.
  return Number.isNaN(date.getTime()) ? String(value) : fmtTime(raw)
}

/** Render product price text according to selected portal display mode. */
function formatPortalPrice(usd: unknown, khr: unknown, config: PortalConfig): string {
  // A selling price shown to a customer rounds UP, the way the till charges it (utils/pricing.ts priceText): a product stored at 2.161 is
  // $2.17 here and at the counter.
  const usdValue = normalizePriceValue(usd || 0)
  const exchangeRate = Number(config.exchangeRate || 4100)
  const khrValue = khr != null ? Number(khr || 0) : usdValue * exchangeRate
  const usdText = `$${usdValue.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
  const khrText = `${Math.round(khrValue).toLocaleString('en-US')}៛`
  const display = normalizePriceDisplay(config.priceDisplay)
  if (display === 'KHR') return khrText
  if (display === 'BOTH') return `${usdText} / ${khrText}`
  return usdText
}

function readImageFileAsDataUrl(file: Blob, errorMessage = 'Failed to read image'): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(new Error(errorMessage))
    reader.readAsDataURL(file)
  })
}

async function readImageFilesAsDataUrls(
  files: Iterable<File> | ArrayLike<File> | null | undefined,
  { limit = CATALOG_SUBMISSION_MAX_SCREENSHOTS, errorMessage = 'Failed to read image' } = {},
): Promise<string[]> {
  const selected = Array.from(files || [])
    .filter((file) => file && String(file.type || '').startsWith('image/'))
    .slice(0, Math.max(0, Number(limit) || 0))
  if (!selected.length) return []

  const results: string[] = new Array(selected.length)
  let nextIndex = 0
  const workers = Array.from({ length: Math.min(CATALOG_IMAGE_READ_CONCURRENCY, selected.length) }, async () => {
    while (nextIndex < selected.length) {
      const index = nextIndex
      nextIndex += 1
      results[index] = await readImageFileAsDataUrl(selected[index], errorMessage)
    }
  })
  await Promise.all(workers)
  return results.filter(Boolean)
}

/** Shared picker for several images, as data URLs. A cancelled picker settles with none; later ones go to `onLateImages`. */
async function pickMultipleImagesAsDataUrls(onLateImages?: (images: Promise<string[]>) => void): Promise<string[]> {
  const files = await pickFiles({
    accept: 'image/*',
    maxCount: CATALOG_SUBMISSION_MAX_SCREENSHOTS,
    onLateChange: onLateImages ? (late) => onLateImages(readImageFilesAsDataUrls(late)) : undefined,
  })
  return readImageFilesAsDataUrls(files)
}

/** Replace localized {token} placeholders with runtime values. */
function replaceVars(template: unknown, values: Record<string, unknown>): string {
  return String(template || '').replace(/\{(\w+)\}/g, (_match: string, key: string) => String(values?.[key] ?? ''))
}

const DEFAULT_CONFIG = {
  businessName: '',
  businessPhone: '',
  businessEmail: '',
  businessAddress: '',
  businessLegalName: '',
  businessRegistrationNumber: '',
  addressLink: '',
  businessTagline: '',
  googleMapsEmbed: '',
  businessLogo: '',
  businessFavicon: '',
  businessCover: '',
  publicUrl: '',
  title: '',
  intro: '',
  aboutTitle: '',
  aboutContent: '',
  aboutImage: '',
  aboutImageAlt: '',
  productCautionDefault: '',
  productNeedMoreDetailsDefault: '',
  aboutBlocks: [],
  faqTitle: '',
  faqItems: [],
  links: {
    website: '',
    facebook: '',
    instagram: '',
    telegram: '',
  },
  linkLabels: {
    website: 'Website',
    facebook: 'Facebook',
    instagram: 'Instagram',
    telegram: 'Telegram',
  },
  contactLinks: {
    messenger: '',
    telegram: '',
    whatsapp: '',
    phone: '',
    instagram: '',
  },
  contactLinkLabels: {
    messenger: 'Messenger',
    telegram: 'Telegram',
    whatsapp: 'WhatsApp',
    phone: '',
    instagram: 'Instagram',
  },
  translations: {},
  promoItems: [],
  recommendedProductIds: [],
  aiTitle: '',
  aiIntro: '',
  aiDisclaimer: '',
  aiProviderId: '',
  aiPrompt: '',
  publicPath: '/',
  languageSetting: 'auto',
  logoSize: 80,
  logoFit: 'cover',
  logoZoom: 100,
  logoPositionX: 50,
  logoPositionY: 50,
  titleSize: 40,
  heroGradientStart: '#0f172a',
  heroGradientMid: '#14532d',
  heroGradientEnd: '#ea580c',
  priceDisplay: 'USD',
  highlightRankLimit: 3,
  refreshSeconds: 20,
  stockThresholdMode: 'product',
  lowStockThreshold: '',
  outOfStockThreshold: '',
  gridColumnsAuto: true,
  announcementEnabled: false,
  announcementTextEn: '',
  announcementTextKm: '',
  announcementLink: '',
  announcementStart: '',
  announcementEnd: '',
  announcementVersion: '',
  gridColumnsMobile: 1,
  gridColumnsDesktop: 4,
  pointsBasis: 'usd',
  pointsPerUsd: 1,
  pointsPerKhr: 0,
  redeemPoints: 100,
  redeemValueUsd: 1,
  redeemValueKhr: 4100,
  submissionRewardPoints: 5,
  submissionInstructions: '',
  membershipInfoText: '',
  promotionsTitle: '',
  promotionsIntro: '',
  showLogo: true,
  showCover: true,
  showPhone: true,
  showEmail: true,
  showAddress: true,
  showWebsite: true,
  showFacebook: true,
  showInstagram: true,
  showTelegram: true,
  showContactMessenger: true,
  showContactTelegram: true,
  showContactWhatsapp: false,
  showContactPhone: false,
  showContactInstagram: true,
  showGoogleMap: true,
  showCatalog: true,
  showMembership: true,
  showFaq: true,
  showAbout: true,
  showPrices: true,
  showOutOfStockProducts: true,
  showStockStatus: true,
  showProductBrand: true,
  showProductCategory: true,
  showProductDiscount: true,
  showTopSellerBadge: true,
  showTopProductBadge: true,
  showRecommendedBadge: true,
  showPromotionBadge: true,
  showNewArrivalBadge: true,
  showPromotions: true,
  showPointValue: true,
  translateWidgetEnabled: true,
  submissionEnabled: true,
  aiEnabled: true,
}

/** Main portal page component: editor mode (staff) and public mode (customers). */
export default function CatalogPage({ publicView = false }: { publicView?: boolean }) {
  const { hasPermission, hasFeature, navigateTo, saveSettings, notify, theme, toggleTheme, user, t, language: appLanguage } = useApp() as CatalogAppContext
  const assistantAllowed = hasFeature('ai')
  const { syncChannel } = useSync() as CatalogSyncContext
  const editorPageActive = useIsPageActive('catalog')
  const isPageActive = publicView || editorPageActive
  const cachedPortalRef = useRef(readPortalCache())
  const cachedPortal = cachedPortalRef.current
  const [config, setConfig] = useState<PortalConfig>(() => ({
    ...DEFAULT_CONFIG,
    ...(cachedPortal?.config || {}),
  }))
  const [editorDraft, setEditorDraft] = useState<PortalDraft>(() => (
    publicView
      ? {}
      : buildDraft({
          ...DEFAULT_CONFIG,
          ...(cachedPortal?.config || {}),
        })
  ))
  const [editedKeys, setEditedKeys] = useState<ReadonlySet<string>>(() => new Set())
  const editedKeysRef = useRef<ReadonlySet<string>>(editedKeys)
  const editorDirty = editedKeys.size > 0
  const staffSettingsRef = useRef<StaffSettings | null>(null)
  // The accounts as they were before the first unsaved edit. Not staffSettingsRef: another device's save refreshes that one under an open draft,
  // and joining from it would take the other person's changes for my removals.
  const accountsOpenedRef = useRef<readonly SocialAccount[]>([])
  // The same for every other edited setting, by key.
  const openedValuesRef = useRef(new Map<string, unknown>())
  const editorBaselineLoadedRef = useRef(false)
  // A state copy of the ref, so the bar re-renders (and says why Save waits) when the settings read lands.
  const [editorBaselineLoaded, setEditorBaselineLoaded] = useState(false)
  const [refusedAboutImage, setRefusedAboutImage] = useState<string | null>(null)
  const [refusedLink, setRefusedLink] = useState<RefusedLink | null>(null)
  // The last refused Save that named a field: the editor opens its section, focuses it and says why (CatalogEditorSurface).
  const [saveFailure, setSaveFailure] = useState<{ field: string; message: string; id: number } | null>(null)
  const saveFailureCount = useRef(0)
  const [editorSaving, setEditorSaving] = useState(false)
  const [privateAi, setPrivateAi] = useState(createPrivateAiState)
  const editorFormRef = useRef<EditorDraft>({})
  useLayoutEffect(() => {
    editorFormRef.current = { ...editorDraft, ...privateAiFormValues(privateAi) }
  }, [editorDraft, privateAi])
  // Same viewer-owned page size as the standalone storefront
  // (PublicCatalogPage.tsx): the in-app public route and the editor preview
  // mount the same pager, so the 20/50/100 choice has to behave identically on
  // both -- including outranking the server's own page size, which is fixed at
  // 50 for every bootstrap payload.
  const viewerPageSizeRef = useRef(readStoredCatalogPageSize())
  // Whether the cached payload IS the page this viewer's size asks for; see
  // PublicCatalogPage.tsx for the full reasoning. Short version: that payload
  // is 50 product families ordered promoted/brand/name, the grid renders a
  // browse payload A-Z by name, so no prefix of it is page 1 at another size.
  // Seeding it anyway showed 50 cards under a pager that read "1 / total-over-
  // 20", so the grid waits on the corrective search instead.
  // View + Sort (PUBLIC-FILTER-MENU): the live storefront starts from the URL
  // and writes back to it; the editor preview keeps its own, URL-free choice.
  // The cached and bootstrap payloads are cut in the DEFAULT order, so a
  // non-default View/Sort must wait for its own search instead of seeding them.
  const { view: browseView, sort: browseSort, setView: setBrowseView, setSort: setBrowseSort } = usePortalBrowse(publicView)
  const browseRef = useRef({ view: browseView, sort: browseSort })
  browseRef.current = { view: browseView, sort: browseSort }
  const seedMatchesViewerPageSize = !cachedPortal
    || (bootstrapPageSizeMatchesViewer(cachedPortal.catalog?.pageSize, viewerPageSizeRef.current)
      && isDefaultPortalBrowse(browseView, browseSort))
  const [products, setProducts] = useState<CatalogProduct[]>(() => (
    seedMatchesViewerPageSize && Array.isArray(cachedPortal?.products) ? cachedPortal.products : []
  ))
  // Cleared by the first product payload cut at the viewer's size -- or by its
  // failure, so an error is never hidden behind skeletons that never stop.
  const [awaitingViewerSizedProducts, setAwaitingViewerSizedProducts] = useState(() => !seedMatchesViewerPageSize)
  const [portalProductTotal, setPortalProductTotal] = useState(() => Number(cachedPortal?.catalog?.total || cachedPortal?.products?.length || 0))
  const [portalProductPage, setPortalProductPage] = useState(() => Number(cachedPortal?.catalog?.page || 1) || 1)
  const [portalProductPageSize, setPortalProductPageSize] = useState(() => (
    viewerPageSizeRef.current || Number(cachedPortal?.catalog?.pageSize || CATALOG_DEFAULT_PAGE_SIZE) || CATALOG_DEFAULT_PAGE_SIZE
  ))
  const [portalProductInitial, setPortalProductInitial] = useState('all')
  // Same promo facet as PublicCatalogPage.tsx ('' | 'promoted' | 'rule:<id>')
  // so the preview's "only deals" toggle and campaign chips behave like the shop.
  const [promoFacet, setPromoFacet] = useState('')
  const [portalProductInitials, setPortalProductInitials] = useState<PortalInitialOption[]>(() => normalizePortalInitialOptions(cachedPortal?.catalog?.initials))
  const [portalProductRefreshing, setPortalProductRefreshing] = useState(false)
  const [portalConfigReady, setPortalConfigReady] = useState(() => !!cachedPortal?.config || !publicView)
  const [publicSecondaryTabsPrimed, setPublicSecondaryTabsPrimed] = useState(false)
  const [publicScrollButtonsVisible, setPublicScrollButtonsVisible] = useState(false)
  const [portalLanguagePacksModule, setPortalLanguagePacksModule] = useState<PortalLanguagePacksModule | null>(null)
  const [portalContentI18nModule, setPortalContentI18nModule] = useState<PortalContentI18nModule | null>(null)
  const [categories, setCategories] = useState<CatalogOption[]>(() => normalizeCatalogOptions(cachedPortal?.categories))
  const [brands, setBrands] = useState<string[]>(() => normalizeBrandOptions(cachedPortal?.brands))
  const [branches, setBranches] = useState<CatalogOption[]>(() => normalizeCatalogOptions(cachedPortal?.branches))
  const [activeTab, setActiveTab] = useState(() => resolvePortalActiveTab({
    ...DEFAULT_CONFIG,
    ...(cachedPortal?.config || {}),
  }, null, 'products'))
  const [search, setSearch] = useState('')
  const [categoryFilter, setCategoryFilter] = useState<string[]>([])
  const [brandFilter, setBrandFilter] = useState<string[]>([])
  const [branchFilter, setBranchFilter] = useState<string[]>([])
  const [stockFilter, setStockFilter] = useState<string[]>([])
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [membershipNumber, setMembershipNumber] = useState('')
  const [membershipData, setMembershipData] = useState<LegacyCatalogRecord | null>(null)
  const [membershipError, setMembershipError] = useState('')
  const [membershipLoading, setMembershipLoading] = useState(false)
  const [portalError, setPortalError] = useState('')
  const [loading, setLoading] = useState(() => !(cachedPortal?.config || cachedPortal?.products?.length))
  const [submissionDraft, setSubmissionDraft] = useState<SubmissionDraft>({ platform: '', note: '', screenshots: [] })
  const [submissionSaving, setSubmissionSaving] = useState(false)
  const [aiProviders, setAiProviders] = useState<LegacyCatalogRecord[]>([])
  const [chosenPortalLanguage, setChosenPortalLanguage] = useState(readStoredPortalLanguage)
  const [productGalleryView, setProductGalleryView] = useState<GalleryViewState>({ open: false, title: '', items: [], index: 0 })
  // Same gap as PublicCatalogPage.tsx's own openProductDetail fix this
  // session: the admin-side editor preview never wired the product-detail
  // flyout either, so it could never be checked from the editor's own
  // preview without switching to the live public page.
  const [productDetailView, setProductDetailView] = useState<ProductDetailViewState>({ open: false, product: null, gallery: [], status: 'in_stock', pricePresentation: null, showPrices: true })
  const [portalImageView, setPortalImageView] = useState<PortalImageViewState>({ open: false, title: '', images: [], index: 0 })
  const [filePicker, setFilePicker] = useState<FilePickerState>({ open: false, target: null, mediaType: 'image', title: 'Choose file' })
  // '' until someone picks a section: the surface lands on the stored one, else the first this role can see.
  const [activeEditorSection, setActiveEditorSection] = useState<EditorSectionId | ''>('')
  const [dragAboutBlockId, setDragAboutBlockId] = useState<string | null>(null)
  const [dragPromoItemId, setDragPromoItemId] = useState<string | null>(null)
  const [mediaUploadStates, setMediaUploadStates] = useState<Record<string, ReturnType<typeof createInitialUploadState>>>({})
  const [assistantQuestion, setAssistantQuestion] = useState('')
  const [assistantProfile, setAssistantProfile] = useState({
    brand: '',
    skinType: '',
    concerns: '',
    shoppingFor: '',
    goal: '',
  })
  const [assistantLoading, setAssistantLoading] = useState(false)
  const [assistantResponse, setAssistantResponse] = useState<LegacyCatalogRecord | null>(null)
  const [assistantError, setAssistantError] = useState('')
  const [assistantRequestPolicy, setAssistantRequestPolicy] = useState<LegacyCatalogRecord | null>(null)
  const [expandedFaqId, setExpandedFaqId] = useState<string | null>(null)
  const [recommendedProductSearchInput, setRecommendedProductSearchInput] = useState('')
  const [recommendedProductSearchTerm, setRecommendedProductSearchTerm] = useState('')
  const deferredSearch = useDeferredValue(search)
  const portalSearchTerms = useMemo(() => buildProductSearchTerms(deferredSearch), [deferredSearch])
  const portalSearchQuery = useMemo(() => portalSearchTerms.join(','), [portalSearchTerms])
  const loadRequestRef = useRef(0)
  const syncReloadTimerRef = useRef<number | null>(null)
  const previewSectionRef = useRef<HTMLDivElement | null>(null)
  const membershipLookupRequestRef = useRef(0)
  const submissionSavingRef = useRef(false)
  const assistantRequestRef = useRef(0)
  const assistantStatusRequestRef = useRef(0)
  const assistantStatusKeyRef = useRef('')
  const assistantInFlightRef = useRef(false)
  const portalBootstrapRequestRef = useRef(0)
  const portalProductsRequestRef = useRef(0)
  const privateAiReadRef = useRef(0)
  const skipNextBootstrappedProductSearchRef = useRef(false)
  const publicPortalNavRef = useRef<HTMLElement | null>(null)
  const mediaUploadControllersRef = useRef(new Map<string, AbortController>())
  const mediaUploadInFlightTargetsRef = useRef(new Set<string>())
  const lateMediaFilesRef = useRef(new Map<string, File>())
  const mediaUploadPreviewUrlsRef = useRef(new Map<string, string>())
  const mediaUploadOriginalValuesRef = useRef(new Map<string, string>())
  const aliveRef = useRef(true)

  // Part 557 slice 8: the storefront editor is broken into per-area write
  // grants. A grant is the specific key only (admin folds into hasPermission upstream), mirroring the backend.
  const canWritePortalArea = (permission: string) => !publicView && hasPermission(permission)
  const canEditConfig = canWritePortalArea('customer_portal')
  const canEditPosts = canWritePortalArea('portal_posts')
  const canEditFaq = canWritePortalArea('portal_faq')
  const canEditAbout = canWritePortalArea('portal_about')
  // The editor renders if the user can manage ANY portal area; each section +
  // the save below then self-gate on the specific area.
  const canEdit = canEditConfig || canEditPosts || canEditFaq || canEditAbout
  const previewConfig = useMemo(() => {
    const merged = canEdit ? applyDraft(config, editorDraft) : config
    return assistantAllowed ? merged : { ...merged, aiEnabled: false }
  }, [assistantAllowed, canEdit, config, editorDraft])
  useEffect(() => {
    setActiveTab((current) => resolvePortalActiveTab(previewConfig, null, current))
  }, [previewConfig])
  const recommendedProductIds = useMemo(
    () => normalizeRecommendedProductIds(
      (canEdit ? editorDraft.customer_portal_recommended_product_ids : null)
      || previewConfig.recommendedProductIds
      || []
    ),
    [canEdit, editorDraft.customer_portal_recommended_product_ids, previewConfig.recommendedProductIds]
  )
  const configuredPortalLanguage = normalizePortalLanguage(previewConfig.language) || 'en'
  const language = publicView && previewConfig.translateWidgetEnabled && chosenPortalLanguage
    ? chosenPortalLanguage
    : configuredPortalLanguage
  const editorLanguage = normalizePortalLanguage(appLanguage) || 'en'
  const activeCopyLanguage = publicView ? language : editorLanguage
  const shouldLoadFirstPartyPortalText = activeCopyLanguage !== 'en'
  const shouldLocalizePortalContent = publicView && language !== 'en'
  useEffect(() => {
    if (!shouldLoadFirstPartyPortalText) {
      setPortalLanguagePacksModule(null)
      return undefined
    }
    let cancelled = false
    void loadPortalLanguagePacksModule().then((module) => {
      if (!cancelled) setPortalLanguagePacksModule(module)
    }).catch(() => {
      if (!cancelled) setPortalLanguagePacksModule(null)
    })
    return () => {
      cancelled = true
    }
  }, [shouldLoadFirstPartyPortalText])
  useEffect(() => {
    if (!shouldLocalizePortalContent) {
      setPortalContentI18nModule(null)
      return undefined
    }
    let cancelled = false
    void loadPortalContentI18nModule().then((module) => {
      if (!cancelled) setPortalContentI18nModule(module)
    }).catch(() => {
      if (!cancelled) setPortalContentI18nModule(null)
    })
    return () => {
      cancelled = true
    }
  }, [shouldLocalizePortalContent])
  const copy: CopyFunction = (key, fallback, fallbackKm = fallback) => {
    const safeFallback = fallback || key
    const safeFallbackKm = fallbackKm || safeFallback
    const portalResource = portalLanguagePacksModule?.getPortalLanguageText(activeCopyLanguage, key) || ''
    if (portalResource) return portalResource
    if (publicView) return tt(activeCopyLanguage, key, safeFallback, safeFallbackKm, portalLanguagePacksModule)
    const global = typeof t === 'function' ? t(key) : ''
    if (global && global !== key && !isBrokenLocalizedString(global)) return global
    return tt(activeCopyLanguage, key, safeFallback, safeFallbackKm, portalLanguagePacksModule)
  }
  const displayConfig = useMemo<PortalConfig>(
    () => (
      shouldLocalizePortalContent && portalContentI18nModule
        ? portalContentI18nModule.localizePortalConfig(previewConfig, language)
        : previewConfig
    ) as PortalConfig,
    [language, portalContentI18nModule, previewConfig, shouldLocalizePortalContent]
  )
  // A price sort left over from a link, or from before the store hid its prices:
  // drop back to the default rather than order the grid by a hidden number.
  useEffect(() => {
    if (portalConfigReady && !displayConfig.showPrices && isPortalPriceSort(browseSort)) setBrowseSort(DEFAULT_PORTAL_BROWSE_SORT)
  }, [portalConfigReady, displayConfig.showPrices, browseSort, setBrowseSort])
  const displayProducts = useMemo<CatalogProduct[]>(
    () => (
      shouldLocalizePortalContent && portalContentI18nModule
        ? portalContentI18nModule.localizePortalProducts(products, language, previewConfig.translations)
        : products
    ) as CatalogProduct[],
    [language, portalContentI18nModule, previewConfig.translations, products, shouldLocalizePortalContent]
  )
  const portalBackground = theme === 'dark' ? PORTAL_DARK_SURFACE : PORTAL_LIGHT_SURFACE
  const darkMode = theme === 'dark'
  const resolveVisibleTab = (candidate: string, cfg: PortalConfig = previewConfig): string => {
    const visible = [
      cfg.showCatalog ? 'products' : null,
      cfg.showMembership ? 'membership' : null,
      cfg.showAbout ? 'about' : null,
      cfg.showFaq ? 'faq' : null,
      cfg.aiEnabled ? 'ai' : null,
    ].filter(Boolean) as string[]
    if (!visible.length) return 'products'
    return visible.includes(candidate) ? candidate : visible[0]
  }
  const generatedPublicUrl = typeof window !== 'undefined'
    ? `${window.location.origin}${previewConfig.publicPath || '/customer-portal'}`
    : (previewConfig.publicPath || '/customer-portal')
  const publicPortalUrl = String(previewConfig.publicUrl || '').trim() || generatedPublicUrl
  const logoVersionSeed = [
    previewConfig.businessLogo,
    previewConfig.logoSize,
    previewConfig.logoZoom,
    previewConfig.logoPositionX,
    previewConfig.logoPositionY,
    previewConfig.logoFit,
  ].join('|')
  const coverVersionSeed = [
    previewConfig.businessCover,
    previewConfig.heroGradientStart,
    previewConfig.heroGradientMid,
    previewConfig.heroGradientEnd,
  ].join('|')
  const versionedBusinessLogo = withAssetVersion(previewConfig.businessLogo, logoVersionSeed)
  const versionedBusinessCover = withAssetVersion(previewConfig.businessCover, coverVersionSeed)
  const aboutBlocks = useMemo(
    () => normalizeAboutBlocks((canEdit ? editorDraft.customer_portal_about_blocks : null) || previewConfig.aboutBlocks || [], { keepEmpty: true }),
    [canEdit, editorDraft.customer_portal_about_blocks, previewConfig.aboutBlocks]
  )
  const promoItems = useMemo(
    () => normalizePromoItems((canEdit ? editorDraft.customer_portal_promo_items : null) || previewConfig.promoItems || [], { keepEmpty: true }),
    [canEdit, editorDraft.customer_portal_promo_items, previewConfig.promoItems]
  )
  const getMediaUploadState = (key: string): UploadState => mediaUploadStates[key] || createInitialUploadState()
  const updateMediaUploadState = (key: string, action: UploadAction) => {
    setMediaUploadStates((current) => reduceUploadState(current, { ...(action || {}), key }))
  }
  const hasActiveMediaUpload = useMemo(
    () => Object.values(mediaUploadStates).some((state) => state?.status === 'uploading'),
    [mediaUploadStates],
  )
  // Why the bar's Save cannot run right now: an upload in flight, or the settings read the draft is built on has not landed.
  const saveBlockedReason: 'uploads' | 'loading' | null = hasActiveMediaUpload
    ? 'uploads'
    : (!editorBaselineLoaded || (canEditConfig && privateAiBlocksSave(privateAi)) ? 'loading' : null)
  const forgetMediaUploadState = (key: string) => {
    setMediaUploadStates((current) => {
      if (!Object.prototype.hasOwnProperty.call(current, key)) return current
      const next = { ...current }
      delete next[key]
      return next
    })
  }
  const faqItems = useMemo(() => {
    const raw = (canEdit ? editorDraft.customer_portal_faq_items : null) || JSON.stringify(previewConfig.faqItems || [])
    try {
      const parsed = JSON.parse(raw)
      return normalizeFaqItems(parsed)
    } catch (_) {
      return normalizeFaqItems(previewConfig.faqItems)
    }
  }, [canEdit, editorDraft.customer_portal_faq_items, previewConfig.faqItems])
  const assistantCategoryOptions = useMemo(() => {
    const names = categories.map((entry) => String(entry?.name || '').trim()).filter(Boolean)
    return Array.from(new Set([
      ...names,
      'Skincare',
      'Cosmetics',
      'Perfume',
      'Body care',
      'Hair care',
      'Cleanser',
      'Sunscreen',
    ])).sort((left, right) => left.localeCompare(right))
  }, [categories])

  useEffect(() => {
    setActiveTab((current) => resolveVisibleTab(current, previewConfig))
  }, [previewConfig.showCatalog, previewConfig.showMembership, previewConfig.showAbout, previewConfig.showFaq, previewConfig.aiEnabled])

  useEffect(() => {
    if (!publicView || !previewConfig.aiEnabled) {
      invalidateTrackedRequest(assistantRequestRef)
      invalidateTrackedRequest(assistantStatusRequestRef)
      assistantStatusKeyRef.current = ''
      assistantInFlightRef.current = false
      setAssistantLoading(false)
      setAssistantRequestPolicy(null)
      return
    }
    if (activeTab !== 'ai') return undefined

    const statusKey = String(previewConfig.aiProviderId || 'default')
    if (assistantStatusKeyRef.current === statusKey) return undefined
    assistantStatusKeyRef.current = statusKey
    const requestId = beginTrackedRequest(assistantStatusRequestRef)
    async function loadAssistantStatus() {
      try {
        const result = await withLoaderTimeout(
          () => getCatalogApi().getPortalAiStatus(),
          'Portal AI status',
          CATALOG_PORTAL_AI_STATUS_TIMEOUT_MS,
        )
        if (!aliveRef.current || !isTrackedRequestCurrent(assistantStatusRequestRef, requestId)) return
        setAssistantRequestPolicy(result?.requestPolicy || null)
      } catch {
        if (!aliveRef.current || !isTrackedRequestCurrent(assistantStatusRequestRef, requestId)) return
        assistantStatusKeyRef.current = ''
      }
    }
    loadAssistantStatus()

    return () => {
      invalidateTrackedRequest(assistantStatusRequestRef)
    }
  }, [activeTab, publicView, previewConfig.aiEnabled, previewConfig.aiProviderId])

  /** Open modal gallery for selected product image list. */
  function openProductGallery(product: CatalogProduct, startIndex = 0) {
    const items = normalizeProductGallery(product)
    if (!items.length) return
    const safeStart = Math.max(0, Math.min(startIndex, items.length - 1))
    setProductGalleryView({
      open: true,
      title: resolveProductNames(product || {}).heading || copy('products', 'Products'),
      items,
      index: safeStart,
    })
  }

  function changePageLanguage(next: string) {
    const nextLanguage = normalizePortalLanguage(next)
    if (!nextLanguage || !publicView || !previewConfig.translateWidgetEnabled) return
    storePortalLanguage(nextLanguage)
    setChosenPortalLanguage(nextLanguage)
  }

  function isPortalLoadCurrent(requestId: number) {
    return aliveRef.current && Number(loadRequestRef.current) === Number(requestId)
  }

  // The assistant's prompt and provider come only from the server's own
  // settings answer (portalPrivateAi.ts): the public website config never
  // carries them, and the app's settings map may be empty or device-only.
  // The same answer restores the stored values of every other editor key.
  async function loadPrivateAiSettings() {
    const readId = beginTrackedRequest(privateAiReadRef)
    let settings: unknown = null
    try {
      settings = await withLoaderTimeout(
        () => getCatalogApi().getSettings({ serverOnly: true }),
        'Portal AI settings',
        CATALOG_PORTAL_EDITOR_HELPERS_TIMEOUT_MS,
      )
    } catch {
      settings = null
    }
    if (!aliveRef.current || !isTrackedRequestCurrent(privateAiReadRef, readId)) return
    const staffSettings = readStaffSettings(settings)
    if (staffSettings) {
      // The first read replaces the website's stand-in values; that is no change by someone else.
      if (!staffSettingsRef.current) openedValuesRef.current.clear()
      staffSettingsRef.current = staffSettings
      setEditorDraft((current) => overlayStaffSettings(current, staffSettings, editedKeysRef.current))
      editorBaselineLoadedRef.current = true
      setEditorBaselineLoaded(true)
    }
    setPrivateAi((current) => applyPrivateAiRead(current, settings))
  }

  async function loadPortalEditorData(
    requestId: number,
    nextConfig: PortalConfig,
    nextMeta: LegacyCatalogRecord,
    nextProducts: CatalogProduct[],
  ) {
    try {
      // The provider list is behind its own grant (ai_providers); asking without it is a certain 403.
      if (hasPermission('ai_providers') && assistantAllowed) {
        const providers = await withLoaderTimeout(
          () => getCatalogApi().getAiProviders(),
          'Portal AI providers',
          CATALOG_PORTAL_EDITOR_HELPERS_TIMEOUT_MS,
        )
        if (!isPortalLoadCurrent(requestId)) return
        setAiProviders(Array.isArray(providers?.items) ? providers.items : [])
      }
    } catch {
      if (!isPortalLoadCurrent(requestId)) return
    }

    writePortalCache({
      config: nextConfig,
      ...nextMeta,
      products: nextProducts,
    })
  }

  async function refreshPortalView({ showSpinner = true, reportError = true } = {}) {
    if (!isPageActive) return
    const requestId = beginTrackedRequest(portalBootstrapRequestRef)
    try {
      const hasCachedData = !!(
        products.length
        || categories.length
        || brands.length
        || branches.length
        || cachedPortal
      )
      if (showSpinner && !hasCachedData && aliveRef.current && isTrackedRequestCurrent(portalBootstrapRequestRef, requestId)) {
        setLoading(true)
      }
      if (aliveRef.current && isTrackedRequestCurrent(portalBootstrapRequestRef, requestId) && reportError) {
        setPortalError('')
      }
      await withLoaderTimeout(() => loadPortal(), 'Website Editor', CATALOG_PORTAL_BOOTSTRAP_TIMEOUT_MS)
    } catch (error) {
      if (!aliveRef.current || !isTrackedRequestCurrent(portalBootstrapRequestRef, requestId) || !reportError) return
      setPortalError(getCatalogErrorMessage(error, 'Failed to load the website'))
    } finally {
      if (aliveRef.current && isTrackedRequestCurrent(portalBootstrapRequestRef, requestId)) {
        setLoading(false)
      }
    }
  }

  /** Fetch all portal data needed by current mode (public/editor). */
  async function loadPortal() {
    if (!isPageActive) return
    const requestId = beginTrackedRequest(loadRequestRef)
    if (publicView) {
      const bootstrapResult = await withLoaderTimeout(
        () => getCatalogApi().getPortalBootstrap(),
        'Portal bootstrap',
        CATALOG_PORTAL_BOOTSTRAP_TIMEOUT_MS,
      )
      if (!isPortalLoadCurrent(requestId) || !isTrackedRequestCurrent(loadRequestRef, requestId)) return

      const portalConfig = bootstrapResult?.config || null
      const meta = bootstrapResult?.meta || null
      const catalogPage = bootstrapResult?.catalog || null
      const portalProducts = catalogPage?.items || bootstrapResult?.products || null
      if (!portalConfig && !meta && !portalProducts) throw new Error('Failed to load the website')

      const nextConfig = { ...DEFAULT_CONFIG, ...(portalConfig || {}) }
      const nextMeta = {
        categories: normalizeCatalogOptions(meta?.categories),
        brands: normalizeBrandOptions(meta?.brands),
        branches: normalizeCatalogOptions(meta?.branches),
      }
      const nextProducts = Array.isArray(portalProducts) ? portalProducts : []

      skipNextBootstrappedProductSearchRef.current = bootstrapPageSizeMatchesViewer(catalogPage?.pageSize, viewerPageSizeRef.current)
        && isDefaultPortalBrowse(browseRef.current.view, browseRef.current.sort)
      // The very same question decides the grid seed: this payload is only the
      // grid's page when it was cut at the size the viewer actually browses at,
      // which is exactly when the follow-up search is skipped.
      const bootstrapMatchesViewer = skipNextBootstrappedProductSearchRef.current
      setConfig(nextConfig)
      setPortalConfigReady(true)
      setCategories(nextMeta.categories)
      setBrands(nextMeta.brands)
      setBranches(nextMeta.branches)
      if (bootstrapMatchesViewer) setProducts(nextProducts)
      // Only ever LOWERS the wait: this response and the corrective search
      // race each other, and a slow bootstrap must not drop skeletons back
      // over a grid the search has already filled at the viewer's size.
      setAwaitingViewerSizedProducts((waiting) => waiting && !bootstrapMatchesViewer)
      if (catalogPage && typeof catalogPage === 'object') {
        setPortalProductTotal(Number(catalogPage.total || nextProducts.length || 0))
        setPortalProductPage(Number(catalogPage.page || 1) || 1)
        if (!viewerPageSizeRef.current) setPortalProductPageSize(Number(catalogPage.pageSize || CATALOG_DEFAULT_PAGE_SIZE) || CATALOG_DEFAULT_PAGE_SIZE)
        setPortalProductInitials(normalizePortalInitialOptions(catalogPage.initials))
      }
      setActiveTab((current) => resolveVisibleTab(current, nextConfig))
      writePortalCache({
        config: nextConfig,
        ...nextMeta,
        products: nextProducts,
        catalog: catalogPage || null,
      })

      return
    }

    // Read beside the bootstrap, not after it, so a failed bootstrap never
    // leaves the assistant fields waiting.
    if (canEditConfig) void loadPrivateAiSettings()

    const bootstrapResult = await withLoaderTimeout(
      () => getCatalogApi().getPortalBootstrap(),
      'Portal bootstrap',
      CATALOG_PORTAL_BOOTSTRAP_TIMEOUT_MS,
    )
    if (!isPortalLoadCurrent(requestId) || !isTrackedRequestCurrent(loadRequestRef, requestId)) return

    const portalConfig = bootstrapResult?.config || null
    const meta = bootstrapResult?.meta || null
    const catalogPage = bootstrapResult?.catalog || null
    const portalProducts = catalogPage?.items || bootstrapResult?.products || null
    if (!portalConfig && !meta && !portalProducts) throw new Error('Failed to load the website')

    const nextConfig = { ...DEFAULT_CONFIG, ...(portalConfig || {}) }
    const nextMeta = {
      categories: normalizeCatalogOptions(meta?.categories),
      brands: normalizeBrandOptions(meta?.brands),
      branches: normalizeCatalogOptions(meta?.branches),
    }
    const nextProducts = Array.isArray(portalProducts) ? portalProducts : []

    // The editor preview mounts the same viewer-sized pager, so its grid is
    // seeded on the same rule (the search below always refills it).
    const bootstrapMatchesViewer = bootstrapPageSizeMatchesViewer(catalogPage?.pageSize, viewerPageSizeRef.current)
    setConfig(nextConfig)
    setPortalConfigReady(true)
    // Another device's save reaches the fields that are not edited here; the edited ones stay as typed.
    setEditorDraft((current) => keepEditedValues(overlayStaffSettings(buildDraft(nextConfig), staffSettingsRef.current), current, editedKeysRef.current))
    editorBaselineLoadedRef.current = true
    setEditorBaselineLoaded(true)
    setCategories(nextMeta.categories)
    setBrands(nextMeta.brands)
    setBranches(nextMeta.branches)
    if (bootstrapMatchesViewer) setProducts(nextProducts)
    setAwaitingViewerSizedProducts((waiting) => waiting && !bootstrapMatchesViewer)
    if (catalogPage && typeof catalogPage === 'object') {
      setPortalProductTotal(Number(catalogPage.total || nextProducts.length || 0))
      setPortalProductPage(Number(catalogPage.page || 1) || 1)
      if (!viewerPageSizeRef.current) setPortalProductPageSize(Number(catalogPage.pageSize || CATALOG_DEFAULT_PAGE_SIZE) || CATALOG_DEFAULT_PAGE_SIZE)
      setPortalProductInitials(normalizePortalInitialOptions(catalogPage.initials))
    }
    setActiveTab((current) => resolveVisibleTab(current, nextConfig))

    writePortalCache({
      config: nextConfig,
      ...nextMeta,
      products: nextProducts,
      catalog: catalogPage || null,
    })

    if (!canEdit) return
    void loadPortalEditorData(requestId, nextConfig, nextMeta, nextProducts)
  }

  useEffect(() => {
    aliveRef.current = true
    if (!isPageActive) {
      invalidateTrackedRequest(portalBootstrapRequestRef)
      invalidateTrackedRequest(portalProductsRequestRef)
      invalidateTrackedRequest(loadRequestRef)
      if (syncReloadTimerRef.current) {
        window.clearTimeout(syncReloadTimerRef.current)
        syncReloadTimerRef.current = null
      }
      setLoading(false)
      return () => {
        invalidateTrackedRequest(portalBootstrapRequestRef)
        invalidateTrackedRequest(portalProductsRequestRef)
        invalidateTrackedRequest(loadRequestRef)
      }
    }
    refreshPortalView()

    if (!publicView) {
      return () => {
        invalidateTrackedRequest(portalBootstrapRequestRef)
        invalidateTrackedRequest(portalProductsRequestRef)
        invalidateTrackedRequest(loadRequestRef)
      }
    }

    // Paused while the tab is hidden; one refresh on return if one came due.
    const stopAutoRefresh = startVisibleInterval(() => {
      refreshPortalView({ showSpinner: false }).catch(() => {})
    }, Math.max(5, Number(previewConfig.refreshSeconds || 20)) * 1000)

    return () => {
      invalidateTrackedRequest(portalBootstrapRequestRef)
      invalidateTrackedRequest(portalProductsRequestRef)
      invalidateTrackedRequest(loadRequestRef)
      stopAutoRefresh()
    }
  }, [isPageActive, publicView, previewConfig.refreshSeconds])

  useEffect(() => {
    setPortalProductPage(1)
  }, [brandFilter, branchFilter, browseSort, browseView, categoryFilter, portalProductInitial, portalSearchQuery, promoFacet, stockFilter])

  // The viewer's 20/50/100 choice from the pager -- identical to the
  // standalone storefront's handler, including the page-1 reset and the
  // per-browser persistence, so both public paths behave the same way.
  const changePortalProductPageSize = (nextSize: number) => {
    const size = normalizeCatalogPageSize(nextSize)
    viewerPageSizeRef.current = size
    writeStoredCatalogPageSize(size)
    setPortalProductPageSize(size)
    setPortalProductPage(1)
  }

  // A new View or Sort re-cuts the list: page 1 goes in the SAME update as the
  // change, so the search effect runs once, for the right page.
  const changeBrowseView: typeof setBrowseView = (view) => {
    setPortalProductPage(1)
    setBrowseView(view)
  }
  const changeBrowseSort: typeof setBrowseSort = (sort) => {
    setPortalProductPage(1)
    setBrowseSort(sort)
  }

  useEffect(() => {
    if (!isPageActive || !previewConfig.showCatalog || (publicView && !portalConfigReady)) return undefined
    if (publicView && skipNextBootstrappedProductSearchRef.current) {
      skipNextBootstrappedProductSearchRef.current = false
      return undefined
    }
    const requestId = beginTrackedRequest(portalProductsRequestRef)
    setPortalProductRefreshing(products.length > 0)

    const params = {
      page: portalProductPage,
      pageSize: portalProductPageSize,
      query: portalSearchQuery,
      brand: brandFilter.join(','),
      category: categoryFilter.join(','),
      branchId: branchFilter.join(','),
      // Ignored server-side too when the setting is off (see
      // buildPortalProductFilters), but dropping it here as well keeps a
      // stale selection from ever being sent in the first place.
      stockState: previewConfig.showStockStatus === false ? '' : stockFilter.join(','),
      promo: promoFacet,
      initial: portalProductInitial,
      // Empty for the default pair: an untouched page asks for the URL it always did.
      ...portalBrowseParams(browseView, browseSort),
    }

    withLoaderTimeout(
      () => getCatalogApi().searchPortalCatalogProducts(params),
      'Portal product search',
      CATALOG_PORTAL_PRODUCT_SEARCH_TIMEOUT_MS,
    )
      .then((result) => {
        if (!aliveRef.current || !isTrackedRequestCurrent(portalProductsRequestRef, requestId)) return
        const nextItems = Array.isArray(result?.items) ? result.items as CatalogProduct[] : []
        const nextTotal = Number(result?.total || 0)
        const responsePage = Number(result?.page || portalProductPage) || 1
        const responsePageSize = Number(result?.pageSize || portalProductPageSize) || portalProductPageSize
        // Same out-of-range-page gap as PublicCatalogPage.tsx: the server never
        // clamps an echoed page number to the real total, so if the catalog
        // shrank (product deleted, filter change) while this preview sat on a
        // later page, clamp and re-fetch instead of committing an empty page.
        const clampedPage = clampPage(responsePage, nextTotal, responsePageSize)
        if (clampedPage !== responsePage) {
          setPortalProductPage(clampedPage)
          return
        }
        setPortalError('')
        setProducts(nextItems)
        setAwaitingViewerSizedProducts(false)
        setPortalProductTotal(nextTotal)
        setPortalProductPage(responsePage)
        setPortalProductPageSize(responsePageSize)
        setPortalProductInitials(normalizePortalInitialOptions(result?.initials))
        const nextBrands = Array.isArray(result?.filters?.brands) ? normalizeBrandOptions(result.filters.brands) : brands
        const nextCategories = Array.isArray(result?.filters?.categories)
          ? result.filters.categories.map((name: string, index: number) => ({ id: `server-${index}-${name}`, name }))
          : categories
        if (Array.isArray(result?.filters?.brands)) setBrands(nextBrands)
        if (Array.isArray(result?.filters?.categories)) {
          setCategories(nextCategories)
        }
        writePortalCache({
          config: previewConfig,
          categories: nextCategories,
          brands: nextBrands,
          branches,
          products: nextItems,
          catalog: {
            page: responsePage,
            pageSize: responsePageSize,
            total: nextTotal,
            initials: normalizePortalInitialOptions(result?.initials).length ? normalizePortalInitialOptions(result?.initials) : portalProductInitials,
          },
        })
      })
      .catch((error) => {
        if (!aliveRef.current || !isTrackedRequestCurrent(portalProductsRequestRef, requestId)) return
        setAwaitingViewerSizedProducts(false)
        setPortalError(getCatalogErrorMessage(error, 'Portal product search failed'))
      })
      .finally(() => {
        if (!aliveRef.current || !isTrackedRequestCurrent(portalProductsRequestRef, requestId)) return
        setPortalProductRefreshing(false)
      })

    return () => {
      invalidateTrackedRequest(portalProductsRequestRef)
    }
  }, [
    brandFilter,
    branchFilter,
    browseSort,
    browseView,
    categoryFilter,
    isPageActive,
    portalProductInitial,
    portalProductPage,
    portalProductPageSize,
    portalSearchQuery,
    previewConfig.showCatalog,
    previewConfig.showStockStatus,
    portalConfigReady,
    stockFilter,
  ])

  useEffect(() => () => {
    aliveRef.current = false
    invalidateTrackedRequest(portalBootstrapRequestRef)
    invalidateTrackedRequest(portalProductsRequestRef)
    invalidateTrackedRequest(loadRequestRef)
    invalidateTrackedRequest(membershipLookupRequestRef)
    invalidateTrackedRequest(assistantRequestRef)
    invalidateTrackedRequest(assistantStatusRequestRef)
    mediaUploadControllersRef.current.forEach((controller) => controller?.abort?.())
    mediaUploadControllersRef.current.clear()
    mediaUploadPreviewUrlsRef.current.forEach((previewUrl) => {
      if (previewUrl && String(previewUrl).startsWith('blob:')) URL.revokeObjectURL(previewUrl)
    })
    mediaUploadPreviewUrlsRef.current.clear()
    mediaUploadOriginalValuesRef.current.clear()
  }, [])

  // Same save/restore shape as PublicCatalogPage's copy of this effect: the
  // cleanup used to REMOVE the marker unconditionally, so an admin mount of
  // this page (publicView false) stripped an attribute it never set, and a
  // StrictMode remount ran remove-after-set on a shell that may still need it.
  // Restoring the captured value makes both directions idempotent.
  useEffect(() => {
    if (typeof document === 'undefined') return undefined
    const html = document.documentElement
    const body = document.body
    const previousHtmlMarker = html.getAttribute('data-public-portal')
    const previousBodyMarker = body.getAttribute('data-public-portal')
    if (publicView) {
      body.setAttribute('data-public-portal', 'true')
      html.setAttribute('data-public-portal', 'true')
    } else {
      body.removeAttribute('data-public-portal')
      html.removeAttribute('data-public-portal')
    }
    return () => {
      if (previousHtmlMarker === null) html.removeAttribute('data-public-portal')
      else html.setAttribute('data-public-portal', previousHtmlMarker)
      if (previousBodyMarker === null) body.removeAttribute('data-public-portal')
      else body.setAttribute('data-public-portal', previousBodyMarker)
    }
  }, [publicView])

  useEffect(() => {
    // Public portal sets only its TAB TITLE to the business name (page
    // level). It no longer swaps the favicon: the browser-tab/PWA icon is
    // the DEFAULT app branding now, not per-portal-customizable (the portal
    // editor changes the in-page LOGO only), which also keeps the static
    // /favicon.ico + /manifest.json intact so the storefront stays
    // installable.
    if (!publicView || typeof document === 'undefined') return undefined
    const previousTitle = document.title
    const titleText = String(previewConfig.businessName || previewConfig.title || 'Leang Cosmetics').trim()
    document.title = titleText || 'Leang Cosmetics'
    return () => { document.title = previousTitle }
  }, [publicView, previewConfig.businessName, previewConfig.title])

  // The public portal used to swap <link rel="manifest"> to a per-portal
  // blob: URL built from the business favicon/logo. Chrome does NOT treat a
  // blob: manifest as installable, so the storefront lost its "Install app"
  // prompt entirely (reported on the public storefront). Removed: the
  // static, real /manifest.json is installable, and per the product
  // decision the PWA icon + favicon are DEFAULT app branding, not
  // per-portal-customizable (only the in-page LOGO is).


  useEffect(() => {
    if (!publicView || typeof window === 'undefined') return undefined
    let frameRequested = false

    const updateVisibility = () => {
      frameRequested = false
      const scrollTop = Math.max(window.scrollY || 0, document.documentElement?.scrollTop || 0, document.body?.scrollTop || 0)
      setPublicScrollButtonsVisible(scrollTop > 220)
    }

    const handleScroll = () => {
      if (frameRequested) return
      frameRequested = true
      window.requestAnimationFrame(updateVisibility)
    }

    updateVisibility()
    window.addEventListener('scroll', handleScroll, { passive: true })
    window.addEventListener('resize', handleScroll)
    return () => {
      window.removeEventListener('scroll', handleScroll)
      window.removeEventListener('resize', handleScroll)
    }
  }, [publicView])

  useEffect(() => {
    if (!isPageActive || !syncChannel) return undefined
    // The dispatch this editor's own Save makes: the editor already holds what it
    // saved (see savePortalDraft), so it does not re-read the whole website.
    if (syncChannel.ownSettingsWrite) return undefined
    if (!['products', 'settings', 'customers', 'sales', 'returns', 'branches', 'categories', 'inventory'].includes(String(syncChannel.channel || ''))) {
      return undefined
    }

    if (syncReloadTimerRef.current) window.clearTimeout(syncReloadTimerRef.current)
    syncReloadTimerRef.current = window.setTimeout(() => {
      refreshPortalView({ showSpinner: false }).catch(() => {})
    }, 180)

    return () => {
      if (syncReloadTimerRef.current) {
        window.clearTimeout(syncReloadTimerRef.current)
        syncReloadTimerRef.current = null
      }
    }
  }, [isPageActive, syncChannel])

  const filteredProducts = useMemo(() => {
    return displayProducts.filter((product) => {
      // Routed through matchesSearchTermGroups (searchMatch.ts) instead of a
      // plain `haystack.includes(term)` check -- typo/joiner/word-order/
      // diacritic tolerant, same fix as productMatchesRecommendedSearch
      // above and Products/Inventory/POS's own re-filters. portalSearchTerms
      // has no AND/OR toggle in this editor preview, so mode stays 'AND'
      // (unchanged behavior -- every term must match). Narrowed to
      // name/sku/barcode, matching PRODUCT_SEARCH_COLUMNS and
      // routes/portal.ts's own ftsMatch column list (cloudflare/src/lib/
      // searchMatch.ts) -- brand/category/description dropped: names
      // already carry the brand in this catalog, and the storefront's own
      // brand/category filter chips (categoryFilter/brandFilter below)
      // already cover exact lookup.
      const haystack = [product.name, product.sku, product.barcode]

      if (portalSearchTerms.length > 0 && !matchesSearchTermGroups(haystack, portalSearchTerms, 'AND')) return false
      if (categoryFilter.length && !categoryFilter.includes(product.category || '')) return false
      if (brandFilter.length && !brandFilter.includes(product.brand || '')) return false

      if (!productMatchesPortalBranches(product, branchFilter)) return false

      const statusBranch = branchFilter.length === 1 ? branchFilter[0] : 'all'
      const status = resolvePortalStockStatus(product, statusBranch)
      if (displayConfig.showStockStatus !== false && stockFilter.length && !stockFilter.includes(status)) return false
      if (!displayConfig.showOutOfStockProducts && status === 'out_of_stock') return false

      return true
    })
  }, [displayProducts, portalSearchTerms, categoryFilter, brandFilter, branchFilter, stockFilter, displayConfig])

  function toggleFilterValue(_values: string[], setter: Dispatch<SetStateAction<string[]>>, value: string) {
    setter((current) => (
      current.includes(value)
        ? current.filter((item) => item !== value)
        : [...current, value]
    ))
  }

  // Batch sibling of toggleFilterValue: applies one checked/unchecked state
  // to several values in a single update (selecting a whole "Main - Sub"
  // hierarchical category group from the portal's filter combobox in one
  // tap, same behavior as Products/Inventory/POS). See
  // components/shared/CategoryFilterOptions.tsx and PortalFilterCombobox's
  // onToggleGroup prop.
  function toggleFilterValues(_values: string[], setter: Dispatch<SetStateAction<string[]>>, batch: string[], checked: boolean) {
    setter((current) => {
      const wanted = new Set(batch)
      const kept = current.filter((item) => !wanted.has(item))
      return checked ? [...kept, ...batch] : kept
    })
  }

  function clearPortalFilters() {
    setCategoryFilter([])
    setBrandFilter([])
    setBranchFilter([])
    setStockFilter([])
    setPromoFacet('')
    setPortalProductInitial('all')
  }

  function replaceEditedKeys(next: ReadonlySet<string>) {
    editedKeysRef.current = next
    setEditedKeys(next)
  }

  function markDraftEdited(key: string) {
    const next = markEdited(editedKeysRef.current, key)
    if (next !== editedKeysRef.current) replaceEditedKeys(next)
  }

  function loadedValues(): EditorDraft {
    return { ...overlayStaffSettings(buildDraft(config), staffSettingsRef.current), ...privateAi.values }
  }

  function setDraft(key: string, value: unknown) {
    const loaded = loadedValues()
    if (key === SOCIAL_ACCOUNTS_KEY && !editedKeysRef.current.has(key)) accountsOpenedRef.current = editorAccounts(editorDraft).items
    if (key !== SOCIAL_ACCOUNTS_KEY && !openedValuesRef.current.has(key)) openedValuesRef.current.set(key, loaded[key])
    // Typed back to the loaded value: no change. Not during a Save, which is about to make another value the stored one.
    if (!editorSaving && isLoadedValue(key, value, loaded)) {
      openedValuesRef.current.delete(key)
      replaceEditedKeys(unmarkEdited(editedKeysRef.current, key))
    } else markDraftEdited(key)
    if (saveFailure?.field === key || (key === SOCIAL_ACCOUNTS_KEY && isAccountField(saveFailure?.field))) setSaveFailure(null)
    if (isPrivateAiKey(key)) {
      setPrivateAi((current) => editPrivateAi(current, key, value))
      return
    }
    setEditorDraft((current) => ({ ...current, [key]: value }))
  }

  function toggleRecommendedProduct(productId: unknown) {
    const id = Number(productId)
    if (!Number.isFinite(id) || id <= 0) return
    const nextIds = recommendedProductIds.includes(id)
      ? recommendedProductIds.filter((entry) => entry !== id)
      : [...recommendedProductIds, id]
    setDraft('customer_portal_recommended_product_ids', JSON.stringify(nextIds))
  }

  function openPortalImage(title: string, images: string[], index = 0) {
    const safeImages = Array.isArray(images) ? images.filter(Boolean) : []
    if (!safeImages.length) return
    setPortalImageView({
      open: true,
      title: title || copy('openGallery', 'Open image gallery'),
      images: safeImages,
      index: Math.max(0, Math.min(index, safeImages.length - 1)),
    })
  }

  function setAboutBlocksDraft(nextBlocks: PortalMediaBlock[]) {
    setDraft('customer_portal_about_blocks', serializeAboutBlocks(nextBlocks))
  }

  function setPromoItemsDraft(nextItems: PortalMediaBlock[]) {
    setDraft('customer_portal_promo_items', serializePromoItems(nextItems))
  }

  function getPortalMediaValue(target: unknown): string {
    const targetKey = String(target || '').trim()
    if (!targetKey) return ''
    if (targetKey.startsWith('about:')) {
      const blockId = targetKey.slice('about:'.length)
      return aboutBlocks.find((block) => block.id === blockId)?.mediaUrl || ''
    }
    if (targetKey.startsWith('promo:')) {
      const promoId = targetKey.slice('promo:'.length)
      return promoItems.find((item) => item.id === promoId)?.mediaUrl || ''
    }
    return editorDraft[targetKey] || ''
  }

  function setPortalMediaValue(target: unknown, value: string) {
    const targetKey = String(target || '').trim()
    if (!targetKey) return
    if (targetKey.startsWith('about:')) {
      updateAboutBlock(targetKey.slice('about:'.length), 'mediaUrl', value)
      return
    }
    if (targetKey.startsWith('promo:')) {
      updatePromoItem(targetKey.slice('promo:'.length), 'mediaUrl', value)
      return
    }
    setDraft(targetKey, value)
  }

  function clearPortalUploadPreview(target: string) {
    const previewUrl = mediaUploadPreviewUrlsRef.current.get(target)
    if (previewUrl && String(previewUrl).startsWith('blob:')) URL.revokeObjectURL(previewUrl)
    mediaUploadPreviewUrlsRef.current.delete(target)
  }

  function clearPortalMediaTarget(target: unknown) {
    const targetKey = String(target || '').trim()
    const controller = mediaUploadControllersRef.current.get(targetKey)
    controller?.abort?.()
    mediaUploadControllersRef.current.delete(targetKey)
    mediaUploadOriginalValuesRef.current.delete(targetKey)
    clearPortalUploadPreview(targetKey)
    setPortalMediaValue(targetKey, '')
    updateMediaUploadState(targetKey, { type: 'success', publicPath: '', processingStatus: 'idle' })
  }

  // A file that reaches the picker after its fallback released the target (Android camera) is uploaded here as `lateFile`.
  async function uploadPortalMedia(target: unknown, accept = 'image/*', lateFile?: File): Promise<string> {
    const targetKey = String(target || '').trim()
    if (!targetKey) return ''
    if (lateFile && !aliveRef.current) return ''
    if (!beginKeyedAction(mediaUploadInFlightTargetsRef, targetKey)) {
      if (lateFile) lateMediaFilesRef.current.set(targetKey, lateFile)
      return ''
    }
    try {
      const file = lateFile ?? (await pickFiles({ accept, onLateChange: ([late]) => { void uploadPortalMedia(targetKey, accept, late) } }))[0]
      if (!file) return ''

      const previousValue = getPortalMediaValue(targetKey)
      mediaUploadOriginalValuesRef.current.set(targetKey, previousValue)
      clearPortalUploadPreview(targetKey)

      const localPreview = URL.createObjectURL(file)
      mediaUploadPreviewUrlsRef.current.set(targetKey, localPreview)
      setPortalMediaValue(targetKey, localPreview)

      const controller = new AbortController()
      mediaUploadControllersRef.current.set(targetKey, controller)
      updateMediaUploadState(targetKey, {
        type: 'start',
        fileName: file.name,
        previewUrl: localPreview,
      })

      const uploaded = await getCatalogApi().uploadFileAsset({
        file,
        userId: user?.id,
        userName: user?.name,
        signal: controller.signal,
        onProgress: ({ percent }: { percent: number }) => updateMediaUploadState(targetKey, { type: 'progress', progress: percent }),
      })
      if (!uploaded?.public_path) throw new Error(uploaded?.error || 'Image upload failed')
      if (!aliveRef.current || controller.signal.aborted) return ''

      const nextPath = buildCacheBustedMediaPath(uploaded.public_path, uploaded.cache_version)
      setPortalMediaValue(targetKey, nextPath)
      updateMediaUploadState(targetKey, {
        type: 'success',
        publicPath: nextPath,
        processingStatus: uploaded.processing_status || 'ready',
        mediaJobId: uploaded.media_job_id || '',
        cacheVersion: uploaded.cache_version || '',
      })
      return nextPath
    } catch (error) {
      const errorMessage = getCatalogErrorMessage(error, 'Image upload failed')
      const cancelled = /cancelled|canceled|aborted/i.test(errorMessage)
      const restorable = mediaUploadOriginalValuesRef.current.has(targetKey)
      const previousValue = mediaUploadOriginalValuesRef.current.get(targetKey)
      if (aliveRef.current && restorable) {
        setPortalMediaValue(targetKey, previousValue || '')
        updateMediaUploadState(targetKey, cancelled ? { type: 'cancel' } : { type: 'error', error: errorMessage })
        if (!cancelled) notify(errorMessage, 'error')
      }
      return ''
    } finally {
      finishKeyedAction(mediaUploadInFlightTargetsRef, targetKey)
      mediaUploadControllersRef.current.delete(targetKey)
      mediaUploadOriginalValuesRef.current.delete(targetKey)
      const queued = lateMediaFilesRef.current.get(targetKey)
      if (queued) {
        lateMediaFilesRef.current.delete(targetKey)
        void uploadPortalMedia(targetKey, accept, queued)
      }
    }
  }

  function cancelPortalMediaUpload(target: unknown) {
    const targetKey = String(target || '').trim()
    const controller = mediaUploadControllersRef.current.get(targetKey)
    controller?.abort?.()
  }

  function updateAboutBlock(blockId: string, key: string, value: unknown) {
    setAboutBlocksDraft(aboutBlocks.map((block) => (
      block.id === blockId ? { ...block, [key]: value } : block
    )))
  }

  function updatePromoItemFields(itemId: string, fields: Record<string, unknown>) {
    setPromoItemsDraft(promoItems.map((item) => (
      item.id === itemId ? { ...item, ...fields } : item
    )))
  }

  function updatePromoItem(itemId: string, key: string, value: unknown) {
    updatePromoItemFields(itemId, { [key]: value })
  }

  function addAboutBlock(type: unknown) {
    setAboutBlocksDraft([...aboutBlocks, createAboutBlock(type)])
  }

  function addPromoItem() {
    setPromoItemsDraft([...promoItems, createPromoItem()])
  }

  function moveAboutBlockBefore(dragId: string, targetId: string) {
    if (!dragId || !targetId || dragId === targetId) return
    const nextBlocks = [...aboutBlocks]
    const dragIndex = nextBlocks.findIndex((block) => block.id === dragId)
    const targetIndex = nextBlocks.findIndex((block) => block.id === targetId)
    if (dragIndex < 0 || targetIndex < 0) return
    const [draggedBlock] = nextBlocks.splice(dragIndex, 1)
    const insertIndex = dragIndex < targetIndex ? targetIndex - 1 : targetIndex
    nextBlocks.splice(insertIndex, 0, draggedBlock)
    setAboutBlocksDraft(nextBlocks)
  }

  function removeAboutBlock(blockId: string) {
    const uploadKey = `about:${blockId}`
    const controller = mediaUploadControllersRef.current.get(uploadKey)
    controller?.abort?.()
    mediaUploadControllersRef.current.delete(uploadKey)
    mediaUploadOriginalValuesRef.current.delete(uploadKey)
    clearPortalUploadPreview(uploadKey)
    forgetMediaUploadState(uploadKey)
    setAboutBlocksDraft(aboutBlocks.filter((block) => block.id !== blockId))
  }

  function movePromoItemBefore(dragId: string, targetId: string) {
    if (!dragId || !targetId || dragId === targetId) return
    const nextItems = [...promoItems]
    const dragIndex = nextItems.findIndex((item) => item.id === dragId)
    const targetIndex = nextItems.findIndex((item) => item.id === targetId)
    if (dragIndex < 0 || targetIndex < 0) return
    const [draggedItem] = nextItems.splice(dragIndex, 1)
    const insertIndex = dragIndex < targetIndex ? targetIndex - 1 : targetIndex
    nextItems.splice(insertIndex, 0, draggedItem)
    setPromoItemsDraft(nextItems)
  }

  function removePromoItem(itemId: string) {
    const uploadKey = `promo:${itemId}`
    const controller = mediaUploadControllersRef.current.get(uploadKey)
    controller?.abort?.()
    mediaUploadControllersRef.current.delete(uploadKey)
    mediaUploadOriginalValuesRef.current.delete(uploadKey)
    clearPortalUploadPreview(uploadKey)
    forgetMediaUploadState(uploadKey)
    setPromoItemsDraft(promoItems.filter((item) => item.id !== itemId))
  }

  function setFaqDraft(nextItems: FaqItem[]) {
    setDraft('customer_portal_faq_items', JSON.stringify(nextItems))
  }

  function addFaqItem() {
    setFaqDraft([
      ...faqItems,
      {
        id: createFaqId(),
        question: '',
        answer: '',
      },
    ])
  }

  function mergeFaqStarterItems(starterItems: FaqItem[]) {
    if (!faqItems.length) {
      setFaqDraft(starterItems)
      return
    }
    const existingQuestions = new Set(faqItems.map((item) => String(item.question || '').trim().toLowerCase()).filter(Boolean))
    const merged = [
      ...faqItems,
      ...starterItems.filter((item) => !existingQuestions.has(String(item.question || '').trim().toLowerCase())),
    ].slice(0, 24)
    setFaqDraft(normalizeFaqItems(merged))
  }

  function addFaqStarterSet() {
    mergeFaqStarterItems(buildFaqStarterItems(t))
  }

  function addAiFaqStarterSet() {
    mergeFaqStarterItems(buildAiFaqStarterItems(t))
  }

  function updateFaqItem(itemId: string, key: keyof FaqItem, value: string) {
    setFaqDraft(faqItems.map((item) => (
      item.id === itemId ? { ...item, [key]: value } : item
    )))
  }

  function removeFaqItem(itemId: string) {
    setFaqDraft(faqItems.filter((item) => item.id !== itemId))
  }

  function clearAssistantState() {
    setAssistantQuestion('')
    setAssistantProfile({
      brand: '',
      skinType: '',
      concerns: '',
      shoppingFor: '',
      goal: '',
    })
    setAssistantResponse(null)
    setAssistantError('')
    setAssistantRequestPolicy(null)
  }

  async function uploadDraftImage(key: string) {
    await uploadPortalMedia(key, 'image/*')
  }

  async function uploadAboutBlockMedia(blockId: string) {
    const block = aboutBlocks.find((entry) => entry.id === blockId)
    const accept = block?.type === 'video' ? 'video/*' : 'image/*'
    await uploadPortalMedia(`about:${blockId}`, accept)
  }

  async function uploadPromoItemMedia(itemId: string) {
    await uploadPortalMedia(`promo:${itemId}`, 'image/*')
  }

  function openFilePicker(target: unknown, mediaType = 'image', title = copy('openGallery', 'Open image gallery')) {
    setFilePicker({ open: true, target, mediaType, title })
  }

  function handleFilePickerSelect(publicPath: unknown) {
    const selectedPath = String(publicPath || '')
    const target = filePicker.target
    if (!target) return
    const targetKey = String(target)
    if (
      targetKey === 'customer_portal_logo_image'
      || targetKey === 'customer_portal_favicon_image'
      || targetKey === 'customer_portal_cover_image'
      || targetKey === 'customer_portal_about_image'
    ) {
      clearPortalUploadPreview(targetKey)
      setDraft(targetKey, selectedPath)
      updateMediaUploadState(targetKey, { type: 'success', publicPath: selectedPath, processingStatus: 'ready' })
      return
    }
    if (targetKey.startsWith('about:')) {
      clearPortalUploadPreview(targetKey)
      updateAboutBlock(targetKey.slice('about:'.length), 'mediaUrl', selectedPath)
      updateMediaUploadState(targetKey, { type: 'success', publicPath: selectedPath, processingStatus: 'ready' })
      return
    }
    if (targetKey.startsWith('promo:')) {
      clearPortalUploadPreview(targetKey)
      updatePromoItem(targetKey.slice('promo:'.length), 'mediaUrl', selectedPath)
      updateMediaUploadState(targetKey, { type: 'success', publicPath: selectedPath, processingStatus: 'ready' })
    }
  }

  // The sentence is shown under the field by the editor; a picture shows its own (ImageField), so it is named for the focus alone.
  function nameFailedField(field: string, message = '') {
    saveFailureCount.current += 1
    setSaveFailure({ field, message, id: saveFailureCount.current })
  }

  function showAboutImageRefusal(refusedValue: string) {
    setRefusedAboutImage(refusedValue)
    setActiveEditorSection('about')
    nameFailedField('customer_portal_about_image')
    notify(copy('aboutImageInvalid', 'The About picture must be a picture uploaded to this site. Upload it again.'), 'error')
  }

  function refuseSave(messageKey: string, fallback: string, field?: string): PortalSaveResult {
    notify(copy(messageKey, fallback), 'error')
    if (field) nameFailedField(field, copy(messageKey, fallback))
    return { ok: false, messageKey, field }
  }

  // Another device saved another value for a setting edited here. Saving again replaces it; never without saying so first.
  const refuseReplacing = (key?: string): PortalSaveResult => refuseSave('portalSettingsConflict', 'Another device changed the same setting. Save again to keep yours.', key)

  // Nothing was saved: the list keeps both people's changes, still unsaved, and the person looks before saving again.
  function joinAccountsChangedElsewhere(storedList: unknown): PortalSaveResult {
    const joined = joinStoredAccounts(accountsOpenedRef.current, editorFormRef.current, storedList)
    accountsOpenedRef.current = joined.stored
    staffSettingsRef.current = { ...staffSettingsRef.current, ...joined.staff }
    setEditorDraft((current) => replaceDraftValues(current, joined.draft))
    return refuseSave('web_editor_accounts_joined', 'Another device changed the accounts too. Both changes are in the list. Check it, then save again.')
  }

  function discardPortalDraft() {
    const discarded = discardEditorDraft(buildDraft(config), staffSettingsRef.current, privateAi)
    for (const controller of mediaUploadControllersRef.current.values()) controller.abort()
    mediaUploadControllersRef.current.clear()
    mediaUploadOriginalValuesRef.current.clear()
    for (const target of [...mediaUploadPreviewUrlsRef.current.keys()]) clearPortalUploadPreview(target)
    setMediaUploadStates({})
    replaceEditedKeys(discarded.editedKeys)
    openedValuesRef.current.clear()
    setEditorDraft(discarded.draft)
    setPrivateAi(discarded.privateAi)
    setRefusedAboutImage(null)
    setRefusedLink(null)
    setSaveFailure(null)
  }

  async function savePortalDraft(): Promise<PortalSaveResult> {
    try {
      setSaveFailure(null)
      if (!editorBaselineLoadedRef.current) {
        return refuseSave('portalSettingsLoading', 'Wait for the website settings to finish loading before saving.')
      }
      if (hasActiveMediaUpload) {
        return refuseSave('portalUploadPending', 'Wait for media uploads to finish before saving the website.')
      }
      if (canEditConfig && privateAiBlocksSave(privateAi)) {
        return refuseSave('portalSettingsLoading', 'Wait for the website settings to finish loading before saving.')
      }
      const loaded = loadedValues()
      const replaced = changedElsewhere(editedKeysRef.current, openedValuesRef.current, loaded, { ...editorDraft, ...privateAiFormValues(privateAi) })
      if (replaced.length) {
        for (const key of replaced) openedValuesRef.current.set(key, loaded[key])
        return refuseReplacing(replaced[0])
      }
      const normalizedPath = normalizePortalPath(editorDraft.customer_portal_path || '/')
      if (isReservedPortalPath(normalizedPath)) {
        return refuseSave('invalidPublicPath', 'Choose a public path that does not use /api, /uploads, or /health.', 'customer_portal_path')
      }
      if (
        !editorDraft.customer_portal_show_catalog
        && !editorDraft.customer_portal_show_about
        && !editorDraft.customer_portal_show_faq
        && !(assistantAllowed && editorDraft.customer_portal_ai_enabled)
      ) {
        return refuseSave('portalVisibilityRequired', 'Enable at least one customer section before saving the website.', 'customer_portal_show_catalog')
      }

      const sanitizedRefreshSeconds = Math.min(120, Math.max(5, Math.floor(toNumber(editorDraft.customer_portal_refresh_seconds, 20))))
      // An empty website level stays empty (the website then uses the shop's low-stock setting); it is never filled in with a default.
      const sanitizedLowStockThreshold = websiteStockLevel(editorDraft.customer_portal_low_stock_threshold)
      const sanitizedOutOfStockThreshold = websiteStockLevel(editorDraft.customer_portal_out_of_stock_threshold)
      const sanitizedGridMobile = clampToRange(Math.round(toNumber(editorDraft.customer_portal_grid_columns_mobile, 1)), STORED_PHONE_COLUMNS)
      const sanitizedGridDesktop = clampToRange(Math.round(toNumber(editorDraft.customer_portal_grid_columns_desktop, 4)), PORTAL_GRID_LIMITS.desktop)
      const sanitizedHighlightRankLimit = Math.max(1, Math.min(10, Math.round(toNumber(editorDraft.customer_portal_highlight_rank_limit, 3))))
      const sanitizedLogoSize = Math.min(144, Math.max(48, Math.round(toNumber(editorDraft.customer_portal_logo_size, 80))))
      const sanitizedLogoZoom = Math.min(180, Math.max(80, Math.round(toNumber(editorDraft.customer_portal_logo_zoom, 100))))
      const sanitizedLogoPositionX = Math.min(100, Math.max(0, Math.round(toNumber(editorDraft.customer_portal_logo_position_x, 50))))
      const sanitizedLogoPositionY = Math.min(100, Math.max(0, Math.round(toNumber(editorDraft.customer_portal_logo_position_y, 50))))
      const sanitizedPublicUrl = String(editorDraft.customer_portal_public_url || '').trim()
      const sanitizedGoogleMapEmbed = normalizeGoogleMapsEmbed(editorDraft.customer_portal_google_maps_embed || '')
      if (sanitizedPublicUrl && !/^https?:\/\/.+/i.test(sanitizedPublicUrl)) {
        return refuseSave('publicUrlInvalid', 'Use a full https:// URL for the public website address, or leave it empty.', 'customer_portal_public_url')
      }
      if (editorDraft.customer_portal_google_maps_embed && !sanitizedGoogleMapEmbed) {
        return refuseSave('mapEmbedHint', 'Paste a Google Maps link or embed URL. The website will show it as an interactive map card.', 'customer_portal_google_maps_embed')
      }
      // The bar's link and days: the Worker refuses the same values, but only after the Save was sent. Only when this draft edited an
      // announcement key: a bad value that was already stored must not block an unrelated edit (a FAQ title) by someone who cannot see it.
      const announcementEdited = [...editedKeysRef.current].some((key) => key.startsWith('customer_portal_announcement_'))
      const announcementIssues = canEditConfig && announcementEdited ? portalAnnouncementIssues({
        link: editorDraft.customer_portal_announcement_link,
        start: editorDraft.customer_portal_announcement_start,
        end: editorDraft.customer_portal_announcement_end,
      }) : { link: false, range: false }
      if (announcementIssues.link) {
        return refuseSave('announcementBarLinkInvalid', 'The link must start with http:// or https:// and have no spaces.', 'customer_portal_announcement_link')
      }
      if (announcementIssues.range) {
        return refuseSave('announcementBarRangeInvalid', 'The end day is before the start day.', 'customer_portal_announcement_end')
      }
      const accountsChange = editedKeysRef.current.has(SOCIAL_ACCOUNTS_KEY) ? accountsSave(editorDraft) : null
      if (accountsChange && !accountsChange.ok) {
        const [messageKey, sentence] = ACCOUNT_PROBLEM_TEXT[accountsChange.problem]
        return refuseSave(messageKey, sentence, accountField(accountsChange.id))
      }
      let sanitizedTranslations = '{}'
      try {
        const rawTranslations = String(editorDraft.customer_portal_translations || '{}').trim() || '{}'
        const parsedTranslations = JSON.parse(rawTranslations)
        if (!parsedTranslations || typeof parsedTranslations !== 'object' || Array.isArray(parsedTranslations)) {
          throw new Error('Translation overrides must be a JSON object')
        }
        sanitizedTranslations = stringifyPortalTranslations(parsedTranslations)
      } catch (_) {
        return refuseSave('translationJsonInvalid', 'Translation overrides must be valid JSON.', 'customer_portal_translations')
      }
      const aboutImagePath = siteUploadPath(
        sanitizePortalMediaValue(editorDraft.customer_portal_about_image, config.aboutImage || ''),
        (path) => resolveCatalogAssetUrl(path),
      )
      if (aboutImagePath === null) {
        showAboutImageRefusal(String(editorDraft.customer_portal_about_image || ''))
        return { ok: false, field: 'customer_portal_about_image', messageKey: 'aboutImageInvalid' }
      }

      const sanitizedLogoImage = sanitizePortalMediaValue(editorDraft.customer_portal_logo_image, previewConfig.logoImage || '')
      const sanitizedFaviconImage = sanitizePortalMediaValue(editorDraft.customer_portal_favicon_image, previewConfig.faviconImage || '')
      const sanitizedCoverImage = sanitizePortalMediaValue(editorDraft.customer_portal_cover_image, previewConfig.businessCover || '')
      const previewAboutBlockMap = new Map<string, PortalMediaBlock>((previewConfig.aboutBlocks || []).map((block: PortalMediaBlock) => [String(block?.id || ''), block]))
      const sanitizedAboutBlocks = aboutBlocks.map((block: PortalMediaBlock) => ({
        ...block,
        mediaUrl: sanitizePortalMediaValue(
          block?.mediaUrl,
          previewAboutBlockMap.get(String(block?.id || ''))?.mediaUrl || '',
        ),
      }))
      const previewPromoItemMap = new Map<string, PortalMediaBlock>((previewConfig.promoItems || []).map((item: PortalMediaBlock) => [String(item?.id || ''), item]))
      const sanitizedPromoItems = promoItems.map((item: PortalMediaBlock) => ({
        ...item,
        mediaUrl: sanitizePortalMediaValue(
          item?.mediaUrl,
          previewPromoItemMap.get(String(item?.id || ''))?.mediaUrl || '',
        ),
        linkUrl: String(item?.linkUrl || '').trim(),
      }))
      const refusedLink = findUnsafeLink({ logo: sanitizedLogoImage, cover: sanitizedCoverImage, aboutBlocks: sanitizedAboutBlocks, promoItems: sanitizedPromoItems })
      if (refusedLink) {
        setRefusedLink(refusedLink)
        setActiveEditorSection(sectionForLinkField(refusedLink.field))
        return refuseSave('web_editor_link_invalid', 'Use a full https:// link or a picture from this site.', refusedLink.field)
      }

      setEditorSaving(true)
      const sentDraft: EditorDraft = { ...editorDraft, ...privateAiFormValues(privateAi) }
      // What the server held when this editor last read it: after a write conflict the transport sends again by itself only when nobody changed one
      // of these settings since (settingsTransport.ts, saveSettingsOnce).
      const baselineSettings = loaded
      // Per-area enforcement (Part 557 slice 8): only send keys THIS user may
      // write. A posts-only editor cannot persist FAQ/About/config even though
      // the draft object below is built whole; the backend independently
      // rejects any unauthorized key, and this keeps a limited save from
      // 403ing on an unrelated field it never touched.
      const fullSavePayload: Record<string, unknown> = {
        business_name: editorDraft.business_name || '',
        business_phone: editorDraft.business_phone || '',
        business_email: editorDraft.business_email || '',
        business_address: editorDraft.business_address || '',
        business_legal_name: editorDraft.business_legal_name || '',
        business_registration_number: editorDraft.business_registration_number || '',
        customer_portal_address_link: normalizeExternalUrl(editorDraft.customer_portal_address_link || ''),
        customer_portal_business_tagline: editorDraft.customer_portal_business_tagline || '',
        customer_portal_google_maps_embed: sanitizedGoogleMapEmbed,
        customer_portal_show_google_map: editorDraft.customer_portal_show_google_map ? 'true' : 'false',
        customer_portal_logo_image: sanitizedLogoImage,
        customer_portal_favicon_image: sanitizedFaviconImage,
        customer_portal_logo_size: String(sanitizedLogoSize),
        customer_portal_logo_fit: editorDraft.customer_portal_logo_fit === 'cover' ? 'cover' : 'contain',
        customer_portal_logo_zoom: String(sanitizedLogoZoom),
        customer_portal_logo_position_x: String(sanitizedLogoPositionX),
        customer_portal_logo_position_y: String(sanitizedLogoPositionY),
        customer_portal_cover_image: sanitizedCoverImage,
        customer_portal_show_logo: editorDraft.customer_portal_show_logo ? 'true' : 'false',
        customer_portal_show_cover: editorDraft.customer_portal_show_cover ? 'true' : 'false',
        customer_portal_show_phone: editorDraft.customer_portal_show_phone ? 'true' : 'false',
        customer_portal_show_email: editorDraft.customer_portal_show_email ? 'true' : 'false',
        customer_portal_show_address: editorDraft.customer_portal_show_address ? 'true' : 'false',
        customer_portal_public_url: sanitizedPublicUrl,
        ...accountsChange?.values,
        customer_portal_title: String(editorDraft.business_name || editorDraft.customer_portal_title || '').trim(),
        customer_portal_title_size: String(Math.min(64, Math.max(28, Math.round(toNumber(editorDraft.customer_portal_title_size, 40))))),
        customer_portal_intro: editorDraft.customer_portal_intro || '',
        customer_portal_ai_enabled: editorDraft.customer_portal_ai_enabled ? 'true' : 'false',
        customer_portal_ai_title: String(editorDraft.customer_portal_ai_title || '').trim(),
        customer_portal_ai_intro: String(editorDraft.customer_portal_ai_intro || '').trim(),
        customer_portal_ai_disclaimer: String(editorDraft.customer_portal_ai_disclaimer || '').trim(),
        customer_portal_show_faq: editorDraft.customer_portal_show_faq ? 'true' : 'false',
        customer_portal_faq_title: String(editorDraft.customer_portal_faq_title || '').trim(),
        customer_portal_faq_items: JSON.stringify(faqItems),
        customer_portal_show_about: editorDraft.customer_portal_show_about ? 'true' : 'false',
        customer_portal_about_title: String(editorDraft.customer_portal_about_title || '').trim(),
        customer_portal_about_content: String(editorDraft.customer_portal_about_content || '').trim(),
        customer_portal_about_image: aboutImagePath,
        customer_portal_about_image_alt: String(editorDraft.customer_portal_about_image_alt || '').trim(),
        customer_portal_product_caution_default: String(editorDraft.customer_portal_product_caution_default || '').trim(),
        customer_portal_product_need_more_details_default: String(editorDraft.customer_portal_product_need_more_details_default || '').trim(),
        customer_portal_about_blocks: serializeAboutBlocks(sanitizedAboutBlocks),
        customer_portal_translations: sanitizedTranslations,
        customer_portal_hero_gradient_start: normalizeHexColor(editorDraft.customer_portal_hero_gradient_start, '#0f172a'),
        customer_portal_hero_gradient_mid: normalizeHexColor(editorDraft.customer_portal_hero_gradient_mid, '#14532d'),
        customer_portal_hero_gradient_end: normalizeHexColor(editorDraft.customer_portal_hero_gradient_end, '#ea580c'),
        customer_portal_path: normalizedPath,
        customer_portal_language: editorDraft.customer_portal_language || 'auto',
        customer_portal_translate_widget_enabled: editorDraft.customer_portal_translate_widget_enabled ? 'true' : 'false',
    customer_portal_show_catalog: editorDraft.customer_portal_show_catalog ? 'true' : 'false',
    customer_portal_show_membership: 'false',
    customer_portal_show_prices: editorDraft.customer_portal_show_prices ? 'true' : 'false',
    customer_portal_show_out_of_stock_products: editorDraft.customer_portal_show_out_of_stock_products ? 'true' : 'false',
    customer_portal_show_stock_status: editorDraft.customer_portal_show_stock_status ? 'true' : 'false',
    customer_portal_show_product_brand: editorDraft.customer_portal_show_product_brand ? 'true' : 'false',
    customer_portal_show_product_category: editorDraft.customer_portal_show_product_category ? 'true' : 'false',
    customer_portal_show_product_discount: editorDraft.customer_portal_show_product_discount ? 'true' : 'false',
    customer_portal_price_display: editorDraft.customer_portal_price_display || 'USD',
        customer_portal_show_top_seller_badge: editorDraft.customer_portal_show_top_seller_badge ? 'true' : 'false',
        customer_portal_show_top_product_badge: editorDraft.customer_portal_show_top_product_badge ? 'true' : 'false',
        customer_portal_show_recommended_badge: editorDraft.customer_portal_show_recommended_badge ? 'true' : 'false',
        customer_portal_show_promotion_badge: editorDraft.customer_portal_show_promotion_badge ? 'true' : 'false',
        customer_portal_show_new_arrival_badge: editorDraft.customer_portal_show_new_arrival_badge ? 'true' : 'false',
        customer_portal_highlight_rank_limit: String(sanitizedHighlightRankLimit),
        customer_portal_show_promotions: editorDraft.customer_portal_show_promotions ? 'true' : 'false',
        customer_portal_promotions_title: String(editorDraft.customer_portal_promotions_title || '').trim(),
        customer_portal_promotions_intro: String(editorDraft.customer_portal_promotions_intro || '').trim(),
        customer_portal_promo_items: serializePromoItems(sanitizedPromoItems),
        customer_portal_recommended_product_ids: JSON.stringify(recommendedProductIds),
        customer_portal_refresh_seconds: String(sanitizedRefreshSeconds),
        customer_portal_stock_threshold_mode: editorDraft.customer_portal_stock_threshold_mode === 'global' ? 'global' : 'product',
        customer_portal_low_stock_threshold: sanitizedLowStockThreshold,
        customer_portal_out_of_stock_threshold: sanitizedOutOfStockThreshold,
        customer_portal_grid_columns_auto: editorDraft.customer_portal_grid_columns_auto === false ? 'false' : 'true',
        customer_portal_announcement_enabled: editorDraft.customer_portal_announcement_enabled ? 'true' : 'false',
        customer_portal_announcement_text_en: String(editorDraft.customer_portal_announcement_text_en || '').trim(),
        customer_portal_announcement_text_km: String(editorDraft.customer_portal_announcement_text_km || '').trim(),
        customer_portal_announcement_link: String(editorDraft.customer_portal_announcement_link || '').trim(),
        customer_portal_announcement_start: String(editorDraft.customer_portal_announcement_start || ''),
        customer_portal_announcement_end: String(editorDraft.customer_portal_announcement_end || ''),
        customer_portal_grid_columns_mobile: String(sanitizedGridMobile),
        customer_portal_grid_columns_desktop: String(sanitizedGridDesktop),
        customer_portal_submission_enabled: editorDraft.customer_portal_submission_enabled ? 'true' : 'false',
        customer_portal_submission_reward_points: String(Math.max(0, Math.floor(toNumber(editorDraft.customer_portal_submission_reward_points, previewConfig.submissionRewardPoints || 5)))),
        customer_portal_submission_instructions: editorDraft.customer_portal_submission_instructions || '',
      }
      // The assistant's prompt and provider ride only when the person changed
      // one after it loaded; a change to blank is named in clearKeys, since
      // the Worker otherwise keeps a blank for them as stored.
      const privateAiChanges = privateAiSaveChanges(privateAi)
      const savePayload = withoutAssistantSettings(Object.fromEntries(
        Object.entries({ ...fullSavePayload, ...privateAiChanges.updates }).filter(([key]) => canWriteSettingKey(key, hasPermission))
          .filter(([key]) => isEditedSetting(key, editedKeysRef.current)),
      ), assistantAllowed)
      const clearKeys = privateAiChanges.clearKeys.filter((key) => Object.prototype.hasOwnProperty.call(savePayload, key))
      const result = await saveSettings(savePayload, { baselineSettings, clearKeys }) as LegacyCatalogRecord
      if (result?.code === SOCIAL_ACCOUNTS_CHANGED) return joinAccountsChangedElsewhere(result.currentSettings?.[SOCIAL_ACCOUNTS_KEY])
      if (result?.conflict) {
        return refuseReplacing(Object.keys(savePayload).find((key) => String(result.currentSettings?.[key] ?? '') !== String(loaded[key] ?? '')))
      }
      // saveSettings does not throw on a failed write: it shows its own error
      // and answers { success: false }. Everything below marks the draft as
      // saved (posts and their order included), so a failed write stops here
      // and the edits stay unsaved for another try.
      if (isAboutImageRefusal(result)) showAboutImageRefusal(String(sentDraft.customer_portal_about_image || ''))
      if (result?.success === false) return { ok: false }
      // What this save sent is now the stored value; a read begun before it
      // landed would bring back the old one, so it is dropped.
      invalidateTrackedRequest(privateAiReadRef)
      setPrivateAi((current) => settlePrivateAiSave(current, savePayload))
      const savedAccounts = accountsChange
        ? accountsAfterSave(accountsChange.list, staffSettingsRef.current?.[SOCIAL_ACCOUNTS_KEY], sentDraft[SOCIAL_ACCOUNTS_KEY], editorFormRef.current)
        : null
      openedValuesRef.current.clear()
      if (accountsChange) accountsOpenedRef.current = accountsChange.list.items
      staffSettingsRef.current = { ...staffSettingsRef.current, ...savePayload, ...savedAccounts?.staff }
      setRefusedAboutImage(null)
      setRefusedLink(null)
      const stillEdited = settleSavedEdits(editedKeysRef.current, sentDraft, editorFormRef.current)
      replaceEditedKeys(stillEdited)
      const savedMediaValues = {
        customer_portal_logo_image: sanitizedLogoImage,
        customer_portal_favicon_image: sanitizedFaviconImage,
        customer_portal_cover_image: sanitizedCoverImage,
        customer_portal_about_image: aboutImagePath,
        customer_portal_about_blocks: serializeAboutBlocks(sanitizedAboutBlocks),
        customer_portal_promo_items: serializePromoItems(sanitizedPromoItems),
      }
      const settledMediaValues = Object.fromEntries(Object.entries(savedMediaValues).filter(([key]) => !stillEdited.has(key)))
      setEditorDraft((current) => replaceDraftValues(current, { ...settledMediaValues, ...savedAccounts?.draft }))
      setConfig((current) => applyDraft(current, replaceDraftValues(editorDraft, { ...savedMediaValues, ...savedAccounts?.saved })))
      // The website is re-read only when the Worker stored something other than
      // what was sent (it names those keys in the answer); otherwise the editor
      // already holds exactly what was saved and a read of the whole storefront
      // bootstrap -- invalidated by this very save -- buys nothing. The accounts
      // always come back with their new number, which savedAccounts already has.
      if (settingsSaveNormalisedKeys(result).filter((key) => !isSocialAccountSetting(key)).length) {
        await loadPortal().catch((error) => notify(getCatalogErrorMessage(error, 'Failed to load the website'), 'error'))
      }
      return { ok: true }
    } catch (error) {
      notify(getCatalogErrorMessage(error, 'Failed to save portal'), 'error')
      return { ok: false }
    } finally {
      setEditorSaving(false)
    }
  }

  async function askAssistant() {
    if (!previewConfig.aiEnabled) {
      notify(copy('assistantEnabled', 'Enable AI assistant'), 'error')
      return
    }
    if (!aiProviders.length && canEdit) {
      notify(copy('assistantNoProvider', 'Choose and test an AI provider in Library before enabling the website assistant.'), 'error')
      return
    }
    if (!assistantQuestion.trim() && !Object.values(assistantProfile).some(Boolean)) {
      notify('Add a question or at least one shopping preference first.', 'error')
      return
    }
    if (assistantInFlightRef.current) return

    const requestId = beginTrackedRequest(assistantRequestRef)
    assistantInFlightRef.current = true
    setAssistantLoading(true)
    setAssistantError('')
    try {
      const result = await withLoaderTimeout(
        () => getCatalogApi().askPortalAi({
          question: assistantQuestion.trim(),
          profile: assistantProfile,
        }),
        'Portal AI request',
        CATALOG_PORTAL_AI_REQUEST_TIMEOUT_MS,
      )
      if (!isTrackedRequestCurrent(assistantRequestRef, requestId)) return
      setAssistantResponse(result || null)
      setAssistantRequestPolicy(result?.requestPolicy || null)
    } catch (error) {
      if (!isTrackedRequestCurrent(assistantRequestRef, requestId)) return
      const message = getCatalogErrorMessage(error, 'Portal AI request failed')
      setAssistantError(message)
      notify(message, 'error')
    } finally {
      if (isTrackedRequestCurrent(assistantRequestRef, requestId)) {
        assistantInFlightRef.current = false
        setAssistantLoading(false)
      }
    }
  }

  async function refreshMembershipData(
    membershipNumberValue: unknown,
    {
      clearOnMissing = true,
      label = 'Catalog membership lookup',
      showLoading = true,
    } = {},
  ) {
    const value = String(membershipNumberValue || '').trim()
    if (!value) return null

    const requestId = beginTrackedRequest(membershipLookupRequestRef)
    if (showLoading) setMembershipLoading(true)
    setMembershipError('')

    try {
      const result = await withLoaderTimeout(
        () => getCatalogApi().lookupPortalMembership(value),
        label,
        CATALOG_MEMBERSHIP_LOOKUP_TIMEOUT_MS,
      )
      if (!isTrackedRequestCurrent(membershipLookupRequestRef, requestId)) return null
      if (!result) {
        if (clearOnMissing) {
          setMembershipData(null)
          setMembershipError(copy('membershipNotFound', 'Membership number not found.'))
        }
        return null
      }
      setMembershipData(result)
      return result
    } catch (error) {
      if (!isTrackedRequestCurrent(membershipLookupRequestRef, requestId)) return null
      setMembershipError(getCatalogErrorMessage(error, 'Lookup failed'))
      return null
    } finally {
      if (showLoading && isTrackedRequestCurrent(membershipLookupRequestRef, requestId)) {
        setMembershipLoading(false)
      }
    }
  }

  async function handleMembershipLookup() {
    const value = membershipNumber.trim()
    if (!value) {
      invalidateTrackedRequest(membershipLookupRequestRef)
      setMembershipLoading(false)
      setMembershipError(copy('membershipRequired', 'Please enter a membership number.'))
      setMembershipData(null)
      return
    }

    await refreshMembershipData(value, { label: 'Catalog membership lookup' })
  }

  async function addSubmissionImages(images: unknown) {
    const next = Array.isArray(images) ? images.filter(Boolean).map(String) : []
    if (!next.length) return
    if (!aliveRef.current) return
    setSubmissionDraft((current) => ({
      ...current,
      screenshots: [...current.screenshots, ...next].slice(0, CATALOG_SUBMISSION_MAX_SCREENSHOTS),
    }))
  }

  async function handleSubmissionPaste(event: ClipboardEvent<HTMLElement>) {
    const files = Array.from(event.clipboardData?.items || [])
      .map((item) => (item.kind === 'file' ? item.getAsFile() : null))
      .filter((file): file is File => Boolean(file))

    if (!files.length) return
    event.preventDefault()
    const remainingSlots = CATALOG_SUBMISSION_MAX_SCREENSHOTS - submissionDraft.screenshots.length
    if (remainingSlots <= 0) return
    const images = await readImageFilesAsDataUrls(files, {
      limit: remainingSlots,
      errorMessage: 'Failed to read pasted image',
    })
    await addSubmissionImages(images)
  }

  async function handleSubmitShareProof() {
    if (!previewConfig.submissionEnabled) {
      notify(copy('submissionDisabled', 'Share submissions are currently disabled.'), 'error')
      return
    }
    const membershipNumberValue = membershipData?.customer?.membership_number || membershipNumber.trim()
    if (!membershipNumberValue) {
      setMembershipError(copy('membershipRequired', 'Please enter a membership number.'))
      return
    }
    if (!submissionDraft.screenshots.length) {
      notify(copy('shareRequirement', 'Add at least one screenshot before submitting.'), 'error')
      return
    }

    if (!beginSingleAction(submissionSavingRef, { blocked: submissionSaving })) return

    try {
      setSubmissionSaving(true)
      await withLoaderTimeout(
        () => getCatalogApi().createPortalSubmission({
          membershipNumber: membershipNumberValue,
          platform: submissionDraft.platform,
          note: submissionDraft.note,
          screenshots: submissionDraft.screenshots,
        }),
        'Create portal submission',
        CATALOG_PORTAL_SUBMISSION_TIMEOUT_MS,
      )
      notify(copy('shareSubmitted', 'Submission sent for review.'), 'success')
      setSubmissionDraft({ platform: '', note: '', screenshots: [] })
      await refreshMembershipData(membershipNumberValue, {
        clearOnMissing: false,
        label: 'Catalog membership refresh after submission',
        showLoading: false,
      })
      if (canEdit) {
        await refreshPortalView({ showSpinner: false, reportError: false })
      }
    } catch (error) {
      notify(getCatalogErrorMessage(error, 'Submission failed'), 'error')
    } finally {
      finishSingleAction(submissionSavingRef)
      setSubmissionSaving(false)
    }
  }

  const shouldLoadMapEmbed = displayConfig.showGoogleMap && (!publicView || activeTab === 'about')
  const mapEmbedUrl = shouldLoadMapEmbed
    ? normalizeGoogleMapsEmbed(displayConfig.googleMapsEmbed || '')
    : ''

  const businessFacts = [
    { key: 'phone', enabled: displayConfig.showPhone, label: copy('phone', 'Phone'), value: displayConfig.businessPhone },
    { key: 'address', enabled: displayConfig.showAddress, label: copy('address', 'Address'), value: displayConfig.businessAddress, href: normalizeExternalUrl(displayConfig.addressLink) },
  ].filter((item) => item.enabled && item.value)
  const addressFact = businessFacts.find((item) => item.key === 'address')
  // Same builder as the live page, so the editor preview shows the same names, the same chat rows and the same account rows.
  const socialBuilt = buildPortalSocialFromConfig(displayConfig, activeCopyLanguage)
  const { chat: contactEntries, accounts: accountEntries, channels: contactChannels } = buildPortalContactEntries({
    social: socialBuilt.social,
    contact: socialBuilt.contact,
    ownerList: socialBuilt.ownerList,
    phone: businessFacts.find((item) => item.key === 'phone')?.value,
    shopName: displayConfig.businessName || displayConfig.title,
    language: activeCopyLanguage,
  })
  const socialLinks = portalContactFooterLinks(portalFooterAccounts(accountEntries, contactEntries, { tab: activeTab, listOpen: false }))

  const draftMapEmbedUrl = normalizeGoogleMapsEmbed(editorDraft.customer_portal_google_maps_embed || '')
  const redeemSummaryText = replaceVars(
    copy('redeemSummary', 'Minimum {points} points per unit. Available now: {units} unit(s).'),
    {
      points: membershipData?.points?.minimumRedeemPoints ?? displayConfig.redeemPoints,
      units: membershipData?.points?.redeemableUnits ?? 0,
    }
  )
  const savePortalDraftRef = useRef(savePortalDraft)
  savePortalDraftRef.current = savePortalDraft
  const discardPortalDraftRef = useRef(discardPortalDraft)
  discardPortalDraftRef.current = discardPortalDraft
  useEffect(() => {
    if (publicView || !canEdit) return undefined
    return registerDirtyWork({
      key: WEBSITE_EDITOR_WORK_KEY,
      pageId: 'catalog',
      label: t('studioTitle'),
      isDirty: () => editedKeysRef.current.size > 0,
      save: async () => (await savePortalDraftRef.current()).ok,
      discard: () => discardPortalDraftRef.current(),
    })
  }, [publicView, canEdit, editorDirty, t])

  const mobileGridColumns = clampToRange(Math.round(toNumber(displayConfig.gridColumnsMobile, 1)), STORED_PHONE_COLUMNS)
  const desktopGridColumns = clampToRange(Math.round(toNumber(displayConfig.gridColumnsDesktop, 4)), PORTAL_GRID_LIMITS.desktop)
  const compactTwoColumnMobile = mobileGridColumns === 2
  const productGridClass = getPortalProductGridClass({ ...displayConfig, gridColumnsMobile: mobileGridColumns, gridColumnsDesktop: desktopGridColumns })
  const compactCatalogCards = displayConfig.gridColumnsAuto !== false || desktopGridColumns >= 5 || (desktopGridColumns >= 4 && mobileGridColumns >= 2)
  const portalActiveFilterCount = categoryFilter.length + brandFilter.length + branchFilter.length + (previewConfig.showStockStatus === false ? 0 : stockFilter.length) + (portalProductInitial === 'all' ? 0 : 1) + (promoFacet ? 1 : 0)
  const selectedStockBranch = branchFilter.length === 1 ? branchFilter[0] : 'all'
  const recommendedProductById = useMemo(() => {
    const map = new Map<number, CatalogProduct>()
    for (const product of products || []) {
      const id = Number(product?.id)
      if (Number.isFinite(id) && id > 0) map.set(id, product)
    }
    return map
  }, [products])
  const selectedRecommendedProductOptions = useMemo(() => (
    recommendedProductIds
      .map((id) => recommendedProductById.get(Number(id)))
      .filter((product): product is CatalogProduct => Boolean(product))
      .map(buildRecommendedProductOption)
  ), [recommendedProductById, recommendedProductIds])
  const recommendedProductOptions = useMemo(() => {
    const term = recommendedProductSearchTerm.trim()
    if (term.length < 2) return []
    // A-Z stays the WITHIN-tier order, but it can no longer decide which
    // 30 rows survive: this list was sliced to 30 straight off the
    // alphabet, so a scanned or exactly-named product sitting past the
    // 30th match was not merely ranked low, it was cut from the picker
    // entirely. Ranking first (exact barcode, exact name, name prefix,
    // then the A-Z tail -- the same contract the server search applies)
    // and slicing after means the closest match is always in the list and
    // always at the top.
    return sortBySearchRelevance(
      (products || [])
        .filter((product) => productMatchesRecommendedSearch(product, term))
        .sort((a, b) => String(a?.name || '').localeCompare(String(b?.name || ''), 'km')),
      term,
    )
      .slice(0, 30)
      .map(buildRecommendedProductOption)
      .filter((product) => product.id > 0)
  }, [products, recommendedProductSearchTerm])

  const openProductDetail = (product: CatalogProduct) => {
    const status = resolvePortalStockStatus(product, selectedStockBranch)
    const gallery = normalizeProductGallery(product)
    const pricePresentation = displayConfig.showPrices
      ? buildPortalPricePresentation(product, displayConfig, formatPortalPrice)
      : null
    setProductDetailView({ open: true, product, gallery, status, pricePresentation, showPrices: !!displayConfig.showPrices, showStockStatus: shouldShowStockStatus({ showStockStatus: displayConfig.showStockStatus }) })
  }
  const closeProductDetailView = () => setProductDetailView((prev) => ({ ...prev, open: false }))
  // Preview twin of PublicCatalogPage.tsx's openProductById, and the SAME
  // three steps: the loaded page, then the by-id search, then a name search.
  // `products` is one server page (the search effect above replaces it on
  // every page/filter change), not the whole catalog -- so a promo card
  // pointing at a product on any other page used to fall straight through to
  // a name search while a visitor got the flyout. What the owner sees while
  // editing has to be what a visitor gets.
  //
  // A function declaration because the promotions banner above renders before
  // this point in the component body.
  function openProductById(productId: number, productName: string) {
    const loaded = products.find((product) => Number(product.id) === productId)
    if (loaded) {
      openProductDetail(loaded)
      return
    }
    withLoaderTimeout(
      () => getCatalogApi().searchPortalCatalogProducts({ productId, pageSize: 1 }),
      'Portal product lookup',
      CATALOG_PORTAL_PRODUCT_SEARCH_TIMEOUT_MS,
    )
      .then((result) => {
        if (!aliveRef.current) return
        // Same shaping as this preview's own product search above: the items
        // array as the endpoint returned it, no second grouping pass.
        const [product] = Array.isArray(result?.items) ? result.items as CatalogProduct[] : []
        if (product) openProductDetail(product)
        else setSearch(productName)
      })
      .catch(() => {
        if (aliveRef.current) setSearch(productName)
      })
  }

  const catalogTabProps = {
    copy,
    filteredProducts,
    serverPaged: true,
    productTotal: portalProductTotal,
    productPage: portalProductPage,
    productPageSize: portalProductPageSize,
    setProductPage: setPortalProductPage,
    setProductPageSize: changePortalProductPageSize,
    initialOptions: portalProductInitials,
    initialFilter: portalProductInitial,
    setInitialFilter: setPortalProductInitial,
    refreshingProducts: portalProductRefreshing,
    loadingProducts: (loading && publicView && !products.length) || awaitingViewerSizedProducts,
    categories,
    brands,
    branches,
    publicView,
    search,
    setSearch,
    filtersOpen,
    setFiltersOpen,
    portalActiveFilterCount,
    clearPortalFilters,
    categoryFilter,
    setCategoryFilter,
    brandFilter,
    setBrandFilter,
    branchFilter,
    setBranchFilter,
    stockFilter,
    setStockFilter,
    promoFacet,
    setPromoFacet,
    browseView,
    setBrowseView: changeBrowseView,
    browseSort,
    setBrowseSort: changeBrowseSort,
    toggleFilterValue,
    toggleFilterValues,
    previewConfig: displayConfig,
    portalError,
    onRetry: () => { void refreshPortalView() },
    productGridClass,
    compactTwoColumnMobile,
    compactCatalogCards,
    promotionItems: displayConfig.promoItems || [],
    promotionsTitle: displayConfig.promotionsTitle,
    promotionsIntro: displayConfig.promotionsIntro,
    selectedStockBranch,
    normalizeProductGallery,
    openProductGallery,
    openProductDetail,
    openProductById,
    openPortalImage,
    formatPortalPrice,
    replaceVars,
  }

  // The offers banner lives inside the products section (one place), not as a second render above it.
  const promotionsSection = activeTab === 'products' ? (
    <Suspense fallback={null}>
      <PortalPromotionsBanner copy={copy} onOpenImage={openPortalImage} onOpenProduct={openProductById} />
    </Suspense>
  ) : null

  function renderCatalogSection() {
    if (!displayConfig.showCatalog) return null
    const visible = activeTab === 'products'
    if (!visible) return null

    return (
      <div>
        <Suspense fallback={(
          <SectionShell title={copy('loadingPortal', 'Loading website...')}>
            <div className="text-sm text-slate-500">{copy('loading', 'Loading...')}</div>
          </SectionShell>
        )}>
          <CatalogProductsSection {...catalogTabProps} promotionsBanner={promotionsSection} />
        </Suspense>
      </div>
    )
  }

  const publicFaqItems = Array.isArray(displayConfig.faqItems)
    ? localizeConfiguredFaqItems(displayConfig.faqItems, t).filter((item) => item?.question && item?.answer)
    : []
  const questionCharLimit = Math.max(280, Math.min(1500, Number(assistantRequestPolicy?.questionMaxChars || 700) || 700))
  const handleUploadSubmissionImages = async () => {
    try {
      const images = await pickMultipleImagesAsDataUrls((late) => {
        late.then(addSubmissionImages).catch((error: unknown) => notify(getCatalogErrorMessage(error, 'Image upload failed'), 'error'))
      })
      await addSubmissionImages(images)
    } catch (error) {
      notify(getCatalogErrorMessage(error, 'Image upload failed'), 'error')
    }
  }
  const secondaryTabProps = {
    tab: activeTab,
    copy,
    previewConfig: displayConfig,
    formatDateTime,
    formatPortalPrice,
    membershipNumber,
    setMembershipNumber,
    handleMembershipLookup,
    membershipLoading,
    membershipError,
    membershipData,
    redeemSummaryText,
    submissionDraft,
    setSubmissionDraft,
    submissionSaving,
    handleSubmissionPaste,
    handleSubmitShareProof,
    handleUploadSubmissionImages,
    openPortalImage,
    mapEmbedUrl,
    addressFact,
    emailText: displayConfig.showEmail ? String(displayConfig.businessEmail || '') : '',
    contactEntries,
    accountEntries,
    versionedBusinessLogo,
    versionedBusinessCover,
    publicFaqItems,
    expandedFaqId,
    setExpandedFaqId,
    openProductById,
    catalogProducts: products,
    brands,
    assistantProfile,
    setAssistantProfile,
    assistantCategoryOptions,
    assistantQuestion,
    setAssistantQuestion,
    questionCharLimit,
    askAssistant,
    assistantLoading,
    clearAssistantState,
    replaceVars,
    assistantError,
    assistantResponse,
  }

  const handlePortalTabChange = (key: string) => {
    if (key !== 'products') {
      void loadCatalogSecondaryTabs()
      setPublicSecondaryTabsPrimed(true)
    }
    setActiveTab(key)
  }

  function renderSecondaryTabPanel(tab: string, visible: boolean) {
    return (
      <div
        key={tab}
        aria-hidden={visible ? undefined : 'true'}
        className={visible ? '' : 'pointer-events-none absolute left-0 top-0 h-0 w-full overflow-hidden opacity-0'}
      >
        <CatalogSecondaryTabs {...secondaryTabProps} tab={tab} />
      </div>
    )
  }

  function renderSecondaryTabFallback(tab: string | null) {
    const label = portalTabs.find((item) => item.key === tab)?.label
      || copy('loadingPortal', 'Loading website...')
    return (
      <section
        data-portal-secondary-loading="true"
        className="rounded-[24px] border border-slate-200 bg-white px-4 py-3 shadow-sm dark:border-slate-700 dark:bg-slate-900/80 sm:rounded-[28px] sm:px-5 sm:py-4"
        aria-live="polite"
      >
        <div className="flex items-center gap-3">
          <span className="h-2.5 w-2.5 shrink-0 animate-pulse rounded-full bg-blue-500" />
          <div className="min-w-0">
            <div className="truncate text-sm font-semibold text-slate-900 dark:text-slate-100">
              {label}
            </div>
            <div className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              {copy('loading', 'Loading...')}
            </div>
          </div>
        </div>
      </section>
    )
  }

  function renderSecondaryTabSection() {
    const activeSecondaryTab = (
      (activeTab === 'membership' && displayConfig.showMembership)
      || (activeTab === 'about' && displayConfig.showAbout)
      || (activeTab === 'faq' && displayConfig.showFaq)
      || (activeTab === 'ai' && displayConfig.aiEnabled)
    ) ? activeTab : null
    if (!activeSecondaryTab && !(publicView && publicSecondaryTabsPrimed)) return null

    return (
      <Suspense fallback={renderSecondaryTabFallback(activeSecondaryTab)}>
        {activeSecondaryTab ? renderSecondaryTabPanel(activeSecondaryTab, true) : null}
      </Suspense>
    )
  }

  const editorPanel = canEdit ? (() => {
    // Per-area section gating (Part 557 slice 8): a section shows only if the user can manage that area. Posts carries the
    // announcement bar (customer_portal) AND the promotion cards (portal_posts), so it opens for either grant and
    // CatalogEditorSurface hides the half the user can't edit. This is the same table as editor/editorSections.ts (a test pins
    // them equal), repeated because this file cannot import that module at run time.
    const sectionGates: Record<EditorSectionId, boolean> = {
      shop: canEditConfig,
      contact: canEditConfig,
      products: canEditConfig,
      posts: canEditConfig || canEditPosts,
      about: canEditAbout,
      faq: canEditFaq,
      features: canEditConfig,
    }
    const editorSections: EditorSection[] = (Object.keys(sectionGates) as EditorSectionId[]).filter((id) => sectionGates[id])
    const aboutImageRefused = refusedAboutImage !== null && String(editorDraft.customer_portal_about_image || '') === refusedAboutImage
    const editorContextValue = {
      editorLimits: PORTAL_GRID_LIMITS,
      aboutBlocks,
      activeEditorSection,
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
      editorDirty,
      editedKeys,
      aboutImageRefused,
      refusedLink,
      editorDraft: { ...editorDraft, ...privateAiFormValues(privateAi) },
      editorSaving,
      editorSections,
      faqItems,
      formatDateTime,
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
      privateAiStatus: privateAi.status,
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
    }

    return (
      <Suspense fallback={(
        <SectionShell title={copy('studioTitle', 'Website Editor')}>
          <div className="text-sm text-slate-500">{copy('loadingPortal', 'Loading website...')}</div>
        </SectionShell>
      )}>
        <CatalogEditorSurface contextValue={editorContextValue} />
      </Suspense>
    )
  })() : null

  if (loading && !publicView) {
    return (
    <div
      data-portal-root="true"
      // publicView: the DOCUMENT owns vertical scroll on the public route
      // (full reasoning in CatalogPreviewSurface.tsx). `overflow-visible` on
      // the class beside an inline `overflowY: 'auto'` is the contradiction
      // CSS resolves against us -- the visible axis computes to `auto` and
      // this shell becomes a two-axis scrollport that can never scroll.
      // !publicView is untouched: the admin editor keeps `.page-scroll`.
      className={`${publicView && darkMode ? 'dark ' : ''}${publicView ? 'min-h-screen w-full overflow-visible' : 'page-scroll flex-1 overflow-y-auto'}`}
      style={{
        ...(publicView ? { touchAction: 'pan-x pan-y pinch-zoom' } : {}),
        background: portalBackground,
      }}
    >
        <div className="mx-auto max-w-7xl px-4 py-10 sm:px-6 lg:px-8">
          <div className="rounded-[32px] border border-slate-200 bg-white p-10 text-center text-sm text-slate-500 shadow-sm dark:border-slate-700 dark:bg-slate-900/80 dark:text-slate-300">
            {copy('loadingPortal', 'Loading website...')}
          </div>
        </div>
      </div>
    )
  }

  const previewTitle = String(displayConfig.businessName || displayConfig.title || '').trim()
  const previewBusinessName = String(displayConfig.businessName || '').trim()
  const showBrandLabel = previewBusinessName && previewBusinessName.toLowerCase() !== previewTitle.toLowerCase()
  const portalTabs = getPortalTabs(displayConfig, copy)
  const scrollPublicPortal = (direction: 'top' | 'bottom') => {
    if (typeof window === 'undefined') return
    const top = direction === 'bottom'
      ? Math.max(document.documentElement?.scrollHeight || 0, document.body?.scrollHeight || 0)
      : 0
    window.scrollTo({ top, behavior: portalScrollBehavior() })
  }

  const previewSurface = (
    <Suspense
      fallback={(
        <div
          data-portal-root="true"
          // Same fix as CatalogPreviewSurface: this fallback is nested inside the
          // page's own .page-scroll wrapper (see the !publicView return below), so it
          // must not declare a second scroll container -- and on publicView the
          // document is the scroll owner, so it must not declare one there either.
          className={`${publicView && darkMode ? 'dark ' : ''}${publicView ? 'min-h-screen w-full overflow-visible' : 'w-full'}`}
          style={{
            ...(publicView ? { touchAction: 'pan-x pan-y pinch-zoom' } : {}),
            background: portalBackground,
          }}
        >
          <div className="mx-auto max-w-7xl px-4 py-10 sm:px-6 lg:px-8">
            <div className="rounded-[32px] border border-slate-200 bg-white p-10 text-center text-sm text-slate-500 shadow-sm dark:border-slate-700 dark:bg-slate-900/80 dark:text-slate-300">
              {copy('loadingPortal', 'Loading website...')}
            </div>
          </div>
        </div>
      )}
    >
      <CatalogPreviewSurface
        publicView={publicView}
        darkMode={darkMode}
        portalBackground={portalBackground}
        copy={copy}
        canEdit={canEdit}
        previewSectionRef={previewSectionRef as RefObject<HTMLDivElement>}
        onBackToEditor={() => document.getElementById('portal-editor-top')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
        displayConfig={displayConfig}
        versionedBusinessLogo={versionedBusinessLogo}
        showBrandLabel={showBrandLabel}
        previewTitle={previewTitle}
        portalTabs={portalTabs}
        activeTab={activeTab}
        setActiveTab={handlePortalTabChange}
        publicPortalNavRef={publicPortalNavRef as RefObject<HTMLElement>}
        contactChannels={contactChannels}
        catalogSection={renderCatalogSection()}
        secondaryTabSection={renderSecondaryTabSection()}
        footer={<PortalFooter copy={copy} businessName={displayConfig.businessName} legalName={displayConfig.businessLegalName} registrationNumber={displayConfig.businessRegistrationNumber} address={displayConfig.businessAddress} phone={displayConfig.businessPhone} email={displayConfig.businessEmail} socialLinks={socialLinks} />}
        productDetailView={productDetailView}
        closeProductDetailView={closeProductDetailView}
        productDetailShopName={displayConfig.businessName || displayConfig.title || ''}
        productDetailCautionDefault={displayConfig.productCautionDefault || ''}
        productDetailNeedMoreDetailsDefault={displayConfig.productNeedMoreDetailsDefault || ''}
        announcement={resolvePortalAnnouncement(displayConfig, language, '', { ignoreDays: true })}
        publicScrollButtonsVisible={publicScrollButtonsVisible}
        scrollPublicPortal={scrollPublicPortal}
        productGalleryView={productGalleryView}
        setProductGalleryView={setProductGalleryView}
        filePicker={filePicker}
        setFilePicker={setFilePicker}
        handleFilePickerSelect={handleFilePickerSelect}
        portalImageView={portalImageView}
        setPortalImageView={setPortalImageView}
        toggleTheme={toggleTheme}
        pageLanguage={language}
        languageOptions={PORTAL_COPY_LANGUAGE_OPTIONS}
        changePageLanguage={changePageLanguage}
      />
    </Suspense>
  )

  if (!publicView) {
    return (
      <div
        data-portal-root="true"
        className="page-scroll flex-1 overflow-y-auto"
        style={{ background: portalBackground }}
      >
        <div className="mx-auto max-w-7xl space-y-6 px-4 py-6 sm:px-6 lg:px-8">
          {canEdit ? editorPanel : null}
          {previewSurface}
        </div>
      </div>
    )
  }

  return (
    <>
      {canEdit ? editorPanel : null}
      {previewSurface}
    </>
  )
}
