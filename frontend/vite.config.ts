import { defineConfig } from 'vite'
import type { IndexHtmlTransformContext, Plugin, UserConfig } from 'vite'
import type { OutputBundle, OutputChunk } from 'rollup'
import react from '@vitejs/plugin-react'
import autoprefixer from 'autoprefixer'
import { execSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import tailwindcss from 'tailwindcss'
import { neutralPrimitiveChunk } from './build/chunkBoundaries.ts'
import { PAGE_POLICY_MODE, declaredPolicy, headersWithPolicy, htmlWithPolicy, strictPolicy } from './build/pagePolicy.ts'

function readGitRevision(): string {
  if (process.env.BUSINESS_OS_BUILD_REVISION) return process.env.BUSINESS_OS_BUILD_REVISION
  try {
    return execSync('git rev-parse --short=12 HEAD', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return 'dev'
  }
}

const buildRevision = readGitRevision()
const buildHash = process.env.BUSINESS_OS_BUILD_HASH
  || createHash('sha256').update(`frontend:${buildRevision}:${Date.now()}`).digest('hex').slice(0, 16)
const publicRuntimeScripts = [
  'runtime-noise-guard.js',
  'theme-bootstrap.js',
]

/**
 * vite.config.ts
 *
 * KEY FIXES (Tailscale + cross-origin compatibility):
 *
 * 1. crossorigin removed from ALL asset tags (scripts + stylesheets).
 *    Vite adds crossorigin="anonymous" to <link rel="stylesheet"> and
 *    <script type="module"> when manualChunks is used. This forces CORS
 *    mode on all asset fetches, which fails on Tailscale Funnel (and some
 *    LAN proxies) because the tunnel proxy doesn't forward ACAO headers for
 *    sub-resources. The fixCrossorigin plugin below strips the attribute from
 *    the compiled index.html.
 *
 * 2. Public runtime guards are authored in TypeScript, emitted to public/*.js,
 *    and inlined into built HTML. They must run before vendor.js is parsed, but
 *    they are too small and too critical to spend separate cold-start requests.
 *
 * 3. Every JS/CSS chunk uses a content hash. This prevents Funnel/mobile
 *    browsers from combining a fresh entry bundle with an older cached shared
 *    chunk such as app-shared.js, which causes missing export boot failures.
 *
 * 4. assetsInlineLimit = 0 prevents base64-inlining of small assets, which
 *    can cause "data:..." URLs to be treated as cross-origin by strict browsers.
 */

function escapeInlineScript(source: string): string {
  return source
    .replace(/<\/script/gi, '<\\/script')
    .replace(/<!--/g, '<\\!--')
}

function inlinePublicRuntimeScripts(): Plugin {
  return {
    name: 'inline-public-runtime-scripts',
    transformIndexHtml(html: string, _ctx?: IndexHtmlTransformContext): string {
      let nextHtml = html
      for (const fileName of publicRuntimeScripts) {
        const scriptPath = path.join(__dirname, 'public', fileName)
        let source = ''
        try {
          source = readFileSync(scriptPath, 'utf8').trim()
        } catch {
          continue
        }
        if (!source) continue
        const inlineTag = `<script data-business-os-runtime="${fileName}">${escapeInlineScript(source)}</script>`
        nextHtml = nextHtml.replace(
          new RegExp(`<script\\s+src=["']/${fileName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["']\\s*>\\s*</script>`, 'i'),
          inlineTag,
        )
      }
      return nextHtml
    },
  }
}

function fixCrossorigin(): Plugin {
  return {
    name: 'fix-crossorigin',
    /**
     * Strip crossorigin from all link and script tags in the built HTML.
     * - <link rel="stylesheet" crossorigin>  → <link rel="stylesheet">
     * - <script type="module" crossorigin>   → <script type="module">
     * - <link rel="modulepreload" crossorigin> → <link rel="modulepreload">
     *
     * We keep crossorigin only on the Google Fonts preconnect tag (it's required
     * by the Fonts API spec) — that tag uses crossorigin without an = value so the
     * regex below (which only matches crossorigin=" or crossorigin ") won't touch it.
     */
    transformIndexHtml(html: string, _ctx?: IndexHtmlTransformContext): string {
      return html
        // Remove crossorigin="anonymous" and crossorigin="" from script/link tags
        .replace(/(<(?:link|script)[^>]*)\s+crossorigin(?:="[^"]*")?\s*/g, '$1 ')
        // Clean up any double spaces left by the replacement
        .replace(/ {2,}/g, ' ')
        // Fix self-closing tags that may now have a trailing space before />
        .replace(/ \/>/g, '/>')
    },
  }
}

function emitBuildManifest(): Plugin {
  return {
    name: 'business-os-build-manifest',
    generateBundle(_options, bundle) {
      const assetUrl = (fileName: string) => `/${fileName.replace(/\\/g, '/')}`
      // woff2 belongs here with the JS and CSS: the Khmer UI font is
      // self-hosted, and iOS falls back to a taller system Khmer face (every
      // line box is sized for this one) until the file is cached. Only woff2;
      // the .woff twins exist for browsers this app does not support.
      const buildAssetUrls = Object.values(bundle)
        .map((output) => assetUrl(output.fileName))
        .filter((fileName) => /\.(?:js|css|woff2)$/i.test(fileName))
        .sort()
      // A cached HTML document cannot boot until its lazy public root,
      // transitive static imports and extracted CSS are available too.
      const required = new Set<string>()
      const visitStartup = (fileName: string) => {
        const url = assetUrl(fileName)
        if (required.has(url)) return
        required.add(url)
        const chunk = bundle[fileName]
        if (!isBundleChunk(chunk)) return
        for (const dependency of chunk.imports) visitStartup(dependency)
        const metadata = (chunk as OutputChunk & { viteMetadata?: { importedCss?: Set<string> } }).viteMetadata
        for (const css of metadata?.importedCss ?? []) required.add(assetUrl(css))
      }
      for (const chunk of Object.values(bundle)) {
        if (isBundleChunk(chunk) && (chunk.isEntry || chunk.name === 'PublicCatalogRoot')) visitStartup(chunk.fileName)
      }
      const requiredUrls = [...required].sort()
      // Only the pack of the staff device's UI language is precached; the
      // service worker learns it at runtime (UI_LANGUAGE_URL in service-worker.ts).
      const languagePacks = Object.fromEntries(['en', 'km']
        .map((language) => [language, toRoutePreloadFiles(bundle, [`lang-${language}`])[0]])
        .filter(([, fileName]) => Boolean(fileName))
        .map(([language, fileName]) => [language, assetUrl(fileName as string)]))
      const languagePackUrls = new Set(Object.values(languagePacks))
      const adminEager = new Set([
        ...requiredUrls,
        ...toRoutePreloadFiles(bundle, adminEagerPrecacheChunkNames).map(assetUrl),
        ...buildAssetUrls.filter((url) => url.endsWith('.woff2')),
      ])
      const adminEagerUrls = buildAssetUrls.filter((url) => adminEager.has(url) && !languagePackUrls.has(url))
      this.emitFile({
        type: 'asset',
        fileName: 'business-os-build.json',
        source: JSON.stringify({
          revision: buildRevision,
          hash: buildHash,
          builtAt: new Date().toISOString(),
        }, null, 2),
      })
      this.emitFile({
        type: 'asset',
        fileName: 'business-os-precache.json',
        source: JSON.stringify({
          hash: buildHash,
          languagePacks,
          hosts: {
            // Staff host: shell at install, every other route in the background.
            admin: {
              required: requiredUrls,
              eager: adminEagerUrls,
              deferred: buildAssetUrls.filter((url) => !adminEager.has(url) && !languagePackUrls.has(url)),
            },
            // Storefront: only what its first paint needs; the rest on demand.
            shop: { required: requiredUrls, eager: requiredUrls, deferred: [] },
          },
        }, null, 2),
      })
    },
    writeBundle(options): void {
      const outDir = path.resolve(options.dir || 'dist')
      const serviceWorkerPath = path.join(outDir, 'sw.js')
      try {
        const source = readFileSync(serviceWorkerPath, 'utf8')
        if (!source.includes('__BUSINESS_OS_BUILD_HASH__')) return
        writeFileSync(
          serviceWorkerPath,
          source.replaceAll('__BUSINESS_OS_BUILD_HASH__', buildHash),
          'utf8',
        )
      } catch {
        // Ignore missing service worker output during non-standard builds.
      }
    },
  }
}

const routePreloadChunkNames = {
  // I6-2 (Sep 25 2026): no generic 'vendor' here. It is html2canvas and
  // qrcode, and no startup chunk imports it: Receipt, printReceipt and
  // settings-otp-modal import() it,
  // and nothing imports it statically -- yet it was preloaded at
  // fetchpriority=high on every admin cold load.
  //
  // I6-3: 'app-shared' (the /src/components/shared/ catch-all, 257 KB raw /
  // 76 KB gz) is a static import of AdminRoot and of PublicCatalogRoot, so
  // every admin page, the sign-in page and the storefront wait for it -- but
  // it was not preloaded, so the browser only discovered it after the root
  // chunk had downloaded and parsed: one extra round trip on every cold load.
  admin: [
    'AdminRoot',
    'vendor-react',
    'app-routing',
    'app-shell',
    'app-shared',
    // The "Restart now" bar: preloaded and installed with the shell, as when it rode app-shared.
    'app-update',
    'Sidebar',
    'shared-ui',
    'api-http-core',
    'api-http-state',
    'app-api',
    'app-auth',
    'app-bootstrap',
    'notes-widget',
  ],
  login: [
    'AdminRoot',
    'app-shared',
    'app-update',
    'auth-login',
    'app-auth',
    'app-bootstrap',
    'notes-widget',
  ],
  public: [
    'PublicCatalogRoot',
    'app-shell',
    'app-shared',
    'catalog-public-core',
    'catalog-public-utils',
    'catalog-public',
    'catalog-icons',
    'catalog-products',
    'route-sync-utils',
    'app-portal',
    'portal-tools',
  ],
  products: [
    'Products',
    'product-read-api',
    'product-shared',
    'productDisplayHelpers',
    'route-sync-utils',
    'settings-refresh',
    'app-api',
    'shared-ui',
  ],
  pos: [
    'POS',
    'product-read-api',
    'product-shared',
    'productDisplayHelpers',
    'route-sync-utils',
    'settings-refresh',
    'app-api',
    'shared-ui',
  ],
  inventory: [
    'Inventory',
    'inventory-api',
    'product-shared',
    'shared-ui',
  ],
  returns: [
    'Returns',
    'returns-read-api',
  ],
  users: [
    'Users',
    'user-admin-api',
    'user-permission-definitions',
  ],
  branches: [
    'Branches',
    'branch-api',
    'product-shared',
    'shared-page-header',
    'route-sync-utils',
    'api-local-cache',
    'shared-ui',
  ],
} satisfies Record<string, readonly string[]>

function isBundleChunk(value: unknown): value is OutputChunk {
  return Boolean(value && typeof value === 'object' && (value as OutputChunk).type === 'chunk')
}

function toRoutePreloadFiles(bundle: OutputBundle, names: readonly string[]): string[] {
  const wanted = new Set(names)
  const chunks = Object.values(bundle).filter(isBundleChunk)
  const files = new Set<string>()

  for (const chunk of chunks) {
    if (wanted.has(chunk.name)) files.add(chunk.fileName)
  }

  return Array.from(files).sort()
}

// P4-4b fix 5: the service worker used to precache all generated chunks
// (274 assets / 7.92 MB at the time this was measured) synchronously at
// install, so a new build saturated a cellular/iOS connection before the
// app shell could even finish activating. On the staff host only the shell
// (these route-preload lists) is installed eagerly; every other route is
// precached after activation (precacheDeferredAssets in service-worker.ts).
// Offline selling is cancelled, so POS, receipt printing and both language
// packs no longer justify an eager slot.
const adminEagerPrecacheChunkNames = [...new Set([
  ...routePreloadChunkNames.admin,
  ...routePreloadChunkNames.login,
])]

// I6-1: language pack chunk per UI language code. The route preload script
// preloads the device's stored non-English pack alongside the admin chunks,
// so the pack is already downloaded when index.tsx waits for it
// (primeStoredLanguagePack in AppContext.tsx) instead of being requested only
// after React's first commit. English is absent on purpose: CORE_ENGLISH_PACK
// covers its first paint and AppProvider loads the full pack at idle time.
const languagePackChunkNames = {
  km: 'lang-km',
} satisfies Record<string, string>

function buildRoutePreloadScript(preloads: Record<string, string[]>, languagePacks: Record<string, string>): string {
  return `<script data-business-os-route-preloads>${escapeInlineScript(`(function installBusinessOsRoutePreloads() {
  var preloads = ${JSON.stringify(preloads)};
  var languagePacks = ${JSON.stringify(languagePacks)};
  function normalizePath(value) {
    return String(value || '/')
      .split('?')[0]
      .split('#')[0]
      .replace(/\\/{2,}/g, '/')
      .replace(/\\/+$/g, '')
      .toLowerCase() || '/';
  }
  function isAdminAppPath(pathname) {
    if (pathname === '/') return true;
    var segment = pathname.split('/').filter(Boolean)[0] || '';
    return [
      'admin',
      'app',
      'login',
      'dashboard',
      'products',
      'product',
      'pos',
      'point-of-sale',
      'inventory',
      'sales',
      'returns',
      'branches',
      'contacts',
      'catalog',
      'loyalty-points',
      'loyalty',
      'users',
      'audit-log',
      'audit',
      'receipt-settings',
      'receipts',
      'backup',
      'backups',
      'settings',
      'files',
      'library',
      'server'
    ].indexOf(segment) !== -1;
  }
  function isLoginPath(pathname) {
    return pathname === '/login' || pathname.indexOf('/login/') === 0;
  }
  function isPublicCatalogPath(pathname) {
    // index.html's parser-time route bootstrap already knows that the root is the
    // storefront on the public hostname and the admin shell on admin.*.
    // Reuse that authoritative result so the public root never starts an
    // unnecessary /api/auth/bootstrap request (which returns an expected 401
    // for shoppers and used to leave a noisy console error).
    if (document.documentElement.getAttribute('data-business-os-initial-route') === 'public') return true;
    if (!pathname || pathname === '/' || pathname === '/health') return false;
    if (pathname.indexOf('/api/') === 0 || pathname.indexOf('/uploads/') === 0) return false;
    if (/\\.[a-z0-9]+$/i.test(pathname)) return false;
    return !isAdminAppPath(pathname);
  }
  function hasEmbeddedAuthBootstrap() {
    return !!document.getElementById('business-os-auth-bootstrap');
  }
  // Same key, same default and same trimming as readStoredUiLanguage in
  // AppContext.tsx: the language is a device-local setting.
  function storedUiLanguage() {
    try {
      var deviceSettings = JSON.parse(window.localStorage.getItem('businessos_device_settings') || '{}');
      return (deviceSettings && typeof deviceSettings === 'object' ? String(deviceSettings.language || '').trim() : '') || 'en';
    } catch (_) {
      return 'en';
    }
  }
  function routePreloadKey(pathname) {
    var segment = pathname.split('/').filter(Boolean)[0] || '';
    if (segment === 'product') return 'products';
    if (segment === 'point-of-sale') return 'pos';
    if (segment === 'branch') return 'branches';
    return segment;
  }
  var pathname = normalizePath(window.location && window.location.pathname);
  var routeKey = routePreloadKey(pathname);
  var signoutFenced = true;
  try { signoutFenced = !!window.localStorage.getItem('businessos_unresolved_signout_v1'); } catch (_) {}
  if (!signoutFenced && !isPublicCatalogPath(pathname) && !isLoginPath(pathname) && !hasEmbeddedAuthBootstrap() && typeof window.fetch === 'function' && !window.__businessOsAuthBootstrapPromise) {
    window.__businessOsAuthBootstrapStartedAt = Date.now();
    window.__businessOsAuthBootstrapPromise = window.fetch('/api/auth/bootstrap', {
      credentials: 'include',
      headers: {
        'Accept': 'application/json',
        'bypass-tunnel-reminder': 'true'
      },
      redirect: 'manual'
    }).then(function parseEarlyAuthBootstrap(response) {
      return response.text().then(function parseEarlyAuthBootstrapText(text) {
        var payload = null;
        try {
          payload = text ? JSON.parse(text) : null;
        } catch (_) {}
        if (!response.ok) {
          var error = new Error((payload && payload.error) || text || ('HTTP ' + response.status));
          error.status = response.status;
          error.code = payload && payload.code;
          error.reason = payload && payload.reason;
          throw error;
        }
        return payload;
      });
    });
  }
  // Observe early failure immediately, without replacing the promise: the
  // eventual bootstrap consumer must still receive its real rejection.
  if (window.__businessOsAuthBootstrapPromise) window.__businessOsAuthBootstrapPromise.catch(function observeEarlyBootstrapFailure() {});
  var files = isPublicCatalogPath(pathname)
    ? preloads.public
    : (isLoginPath(pathname) ? preloads.login : [].concat(preloads.admin || [], preloads[routeKey] || []));
  // The storefront has its own language packs; only the admin app and its
  // sign-in page render from src/lang.
  var languagePack = isPublicCatalogPath(pathname) ? '' : languagePacks[storedUiLanguage()];
  if (languagePack) files = files.concat([languagePack]);
  var seen = {};
  files.forEach(function preload(file) {
    var href = '/' + String(file || '').replace(/^\\/+/, '');
    if (seen[href]) return;
    seen[href] = true;
    if (!href || document.querySelector('link[rel="modulepreload"][href="' + href + '"]')) return;
    var link = document.createElement('link');
    link.rel = 'modulepreload';
    link.href = href;
    link.fetchPriority = 'high';
    link.setAttribute('fetchpriority', 'high');
    document.head.appendChild(link);
  });
}());`)}</script>`
}

function injectRouteAwareModulePreloads(): Plugin {
  return {
    name: 'business-os-route-aware-module-preloads',
    transformIndexHtml: {
      order: 'post',
      handler(html: string, ctx?: IndexHtmlTransformContext): string {
        const bundle = ctx?.bundle
        if (!bundle || html.includes('data-business-os-route-preloads')) return html
        const preloads = {
          ...Object.fromEntries(
            Object.entries(routePreloadChunkNames)
              .map(([key, names]) => [key, toRoutePreloadFiles(bundle, names)]),
          ),
        }
        const languagePacks = Object.fromEntries(
          Object.entries(languagePackChunkNames)
            .map(([language, chunkName]) => [language, toRoutePreloadFiles(bundle, [chunkName])[0]])
            .filter(([, file]) => Boolean(file)),
        )
        const script = buildRoutePreloadScript(preloads, languagePacks)
        return html.replace(/(\s*<script type="module")/, `\n    ${script}$1`)
      },
    },
  }
}

function deferRenderBlockingStylesheets(): Plugin {
  return {
    name: 'business-os-defer-render-blocking-stylesheets',
    transformIndexHtml: {
      order: 'post',
      handler(html: string): string {
        if (html.includes('data-business-os-async-style')) return html
        const asyncStyleHrefs: string[] = []
        const nextHtml = html.replace(
          /<link\s+rel="stylesheet"\s+href="([^"]*\/assets\/[^"]+\.css)"\s*>/g,
          (_match, href: string) => {
            asyncStyleHrefs.push(href)
            return [
              `<link rel="preload" as="style" href="${href}" data-business-os-style-preload>`,
              `<link rel="stylesheet" href="${href}" media="print" data-business-os-async-style>`,
            ].join('\n ')
          },
        )
        if (!asyncStyleHrefs.length) return nextHtml
        const noscriptLinks = asyncStyleHrefs
          .map((href) => `<link rel="stylesheet" href="${href}">`)
          .join('')
        const activationScript = `<script data-business-os-async-styles>${escapeInlineScript(`(function activateBusinessOsAsyncStyles() {
  function activate() {
    var links = document.querySelectorAll('link[data-business-os-async-style]');
    links.forEach(function activateStyle(link) {
      link.media = 'all';
    });
  }
  // rAF alone is NOT enough: requestAnimationFrame never fires while the
  // document is hidden (background-tab load, tab restore, prerender,
  // headless), so a page loaded hidden ran with media=print CSS -- every
  // positioning utility inert -- until its first visible frame. Measured
  // for real in the Part-400 sweep. activate() is idempotent, so belt and
  // braces: rAF for the fast path, an unconditional timeout so activation
  // can never be deferred indefinitely, and a visibilitychange kick for
  // the hidden-then-shown case.
  if (typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(activate);
  }
  window.setTimeout(activate, 150);
  document.addEventListener('visibilitychange', activate, { once: true });
}());`)}</script>`
        return nextHtml.replace('</head>', `\n ${activationScript}\n <noscript>${noscriptLinks}</noscript>\n </head>`)
      },
    },
  }
}

// Which code this build's own index.html may run (build/pagePolicy.ts). Last
// in the list, so it sees every inline script the plugins above put in.
function applyPagePolicy(): Plugin {
  const readHeaders = () => readFileSync(path.join(__dirname, 'public', '_headers'), 'utf8')
  return {
    name: 'business-os-page-policy',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html: string): string {
        return PAGE_POLICY_MODE === 'block' ? htmlWithPolicy(html, strictPolicy(declaredPolicy(readHeaders()), html)) : html
      },
    },
    writeBundle(options): void {
      const outDir = path.resolve(options.dir || 'dist')
      const policy = strictPolicy(declaredPolicy(readHeaders()), readFileSync(path.join(outDir, 'index.html'), 'utf8'))
      writeFileSync(path.join(outDir, '_headers'), headersWithPolicy(readHeaders(), policy, PAGE_POLICY_MODE), 'utf8')
    },
  }
}

const appShellIconNames = new Set([
  'arrow-down',
  'arrow-down-wide-narrow',
  'arrow-up',
  'badge-dollar-sign',
  'bell',
  'book-user',
  'boxes',
  'building-2',
  'clipboard-list',
  'database-backup',
  'folder-open',
  'languages',
  'layers',
  'list',
  'layout-dashboard',
  'log-out',
  'moon',
  'more-horizontal',
  'package',
  'receipt',
  'rotate-ccw',
  'rotate-cw',
  'tags',
  'server',
  'settings',
  'shopping-bag',
  'shopping-cart',
  'sun',
  'ticket',
  'users',
])

const authLoginIconNames = new Set([
  'arrow-left',
  'key-round',
  'loader-2',
  'lock-keyhole',
  'shield-check',
])

const publicCatalogIconNames = new Set([
  'arrow-down',
  'arrow-right',
  'arrow-up',
  'badge-check',
  'badge-percent',
  'bot',
  'chevron-down',
  'flame',
  'globe',
  'help-circle',
  'list-checks',
  'medal',
  'moon',
  'search',
  'shopping-bag',
  'sparkles',
  'store',
  'sun',
  'ticket',
  'trophy',
])

const routeSharedIconNames = new Set([
  'alert-circle',
  'alert-triangle',
  'arrow-down',
  'arrow-right',
  'arrow-up',
  'badge-check',
  'badge-dollar-sign',
  'badge-percent',
  'bell',
  'bot',
  // Imported by the storefront surface and by admin forms; unpinned, Rollup files the icon in catalog-public and app-shared then imports it back.
  'check',
  'check-circle-2',
  'chevron-down',
  'chevron-up',
  'eye',
  'eye-off',
  'external-link',
  'flame',
  'globe',
  'help-circle',
  'image-off',
  'images',
  'info',
  'languages',
  'mail',
  'map-pin',
  'medal',
  'moon',
  'phone',
  'plus',
  'rotate-ccw',
  'save',
  'search',
  'send',
  'settings-2',
  'shield-alert',
  'shopping-bag',
  'sliders-horizontal',
  'sparkles',
  'store',
  'sun',
  'ticket',
  'trash-2',
  'truck',
  'trophy',
  'undo-2',
  'upload',
  'warehouse',
  'x',
])

function manualChunks(id: string): string | undefined {
  // Keep the shared vendor graph stable while still letting route chunks stay
  // small enough that first-open admin pages do not drag the whole app shell
  // over the wire up front.
  const normalized = id.replace(/\\/g, '/')
  if (normalized.endsWith('/src/utils/costDisplay.ts')) return 'pricing-utils'
  const neutralChunk = neutralPrimitiveChunk(normalized)
  if (neutralChunk) return neutralChunk
  // Font CSS has no JavaScript exports. Assigning it to generic vendor emits
  // an entry-side effect import of unrelated media/export JavaScript as well.
  if (normalized.includes('/node_modules/@fontsource/') && normalized.endsWith('.css')) return undefined
  if (normalized.includes('/node_modules/lucide-react/dist/esm/icons/')) {
    const iconName = path.basename(normalized, '.js')
    if (routeSharedIconNames.has(iconName) || appShellIconNames.has(iconName)) return 'shared-ui'
    if (authLoginIconNames.has(iconName)) return 'auth-login'
    if (publicCatalogIconNames.has(iconName)) return 'catalog-icons'
    return undefined
  }
  if (!id.includes('node_modules')) {
    if (normalized.endsWith('/src/lang/en.json')) return 'lang-en'
    if (normalized.endsWith('/src/lang/km.json')) return 'lang-km'
    if (
      normalized.endsWith('/src/api/http.ts')
      || normalized.endsWith('/src/api/query.ts')
      || normalized.endsWith('/src/api/actorQuery.ts')
      || normalized.endsWith('/src/api/writeInvalidation.ts')
      // http.ts's after-mutation hook arms it, so it travels with http.ts (a chunk of its own or app-api-methods would be a cycle).
      || normalized.endsWith('/src/api/bellFreshness.ts')
    ) {
      return 'api-http-core'
    }
    if (normalized.endsWith('/src/api/httpState.ts') || normalized.endsWith('/src/utils/uploadUrlKernel.ts')) return 'api-http-state'
    // Loaded by http.ts on a refusal only (dynamic import) and statically by the redirect float: its own chunk, so the
    // storefront's catalog closure never carries the disabled-branch redirect or its Khmer restatement.
    if (normalized.endsWith('/src/api/branchRedirect.ts') || normalized.endsWith('/src/api/branchRefusalLanguage.ts')
      || normalized.endsWith('/src/components/shared/useBranchRedirectQueue.ts')) return 'branch-redirect'
    if (normalized.endsWith('/src/components/shared/BranchRedirectHost.tsx')) return 'branch-redirect-host'
    // The "Keep both" rulings behind the Duplicate tag (utils/productTwinDismissals.ts, the shell's loader and the transport that reads them): staff only. Left to the
    // generic components/shared/ and utils/ catch-alls they land in 'app-shared', which the storefront loads, and the transport imports the product write API, so the
    // public catalog closure would carry that admin transport (+9.9 KB) for a tag it never shows. Their own chunk is imported by the shell and the staff lists only.
    if (normalized.endsWith('/src/utils/productTwinDismissals.ts') || normalized.endsWith('/src/components/shared/twinDismissalsTransport.ts')
      || normalized.endsWith('/src/components/shared/useTwinDismissalsLoader.ts')) return 'twin-dismissals'
    // The "Restart now" bar and the restart behind it: only the signed-in app draws it. Left to the catch-alls they ride 'app-shared', which the
    // storefront loads. The staff imports stay static, so the bar arrives with the admin root and cannot fail to load on its own.
    // translationFallback.ts is the banner's (and other staff screens') fallback helper; unpinned, Rollup files it here anyway.
    if (normalized.endsWith('/src/utils/appUpdate.ts') || normalized.endsWith('/src/components/shared/AppUpdateBanner.tsx')
      || normalized.endsWith('/src/utils/translationFallback.ts')) return 'app-update'
    // The branch-rule refusal localizer (its message tables are large) is wanted by the operator screens only, never by the
    // storefront catalog closure that shares app-api-methods.
    if (normalized.endsWith('/src/api/branchRuleErrors.ts') || normalized.endsWith('/src/api/transferRunRefusal.ts')) return 'branch-rule-errors'
    // branchRoles.ts is imported by branchRedirect.ts and by shared UI: left alone, rollup parks it in 'branch-redirect', which the catalog
    // closure would then load through app-shared. Pin it with its other consumers.
    if (normalized.endsWith('/src/utils/branchRoles.ts')) return 'app-shared'
    // unresolvedSignout.ts / offlineQueueOwnership.ts (the sign-out fence
    // shared by HTTP and actor scope) are pinned to 'actor-read-scope' in
    // build/chunkBoundaries.ts, never to the broad method registry.
    if (normalized.endsWith('/src/utils/settingsRefresh.ts')) return 'settings-refresh'
    if (normalized.endsWith('/src/utils/searchTerms.ts')) return 'route-sync-utils'
    if (normalized.endsWith('/src/utils/recordFilters.ts')) return 'route-sync-utils'
    if (normalized.endsWith('/src/utils/loaders.ts')) return 'route-sync-utils'
    if (normalized.endsWith('/src/utils/actionHistory.ts')) return 'route-sync-utils'
    if (normalized.endsWith('/src/utils/historyHelpers.ts')) return 'route-sync-utils'
    if (normalized.endsWith('/src/utils/bulkOps.ts')) return 'route-sync-utils'
    if (normalized.endsWith('/src/utils/groupedRecords.ts')) return 'shared-ui'
    // The groups of the Conflicts tab, loaded by import() when it opens. In app-api-methods they would pull the search list into the storefront's first load; under a
    // name of their own Rollup files the helpers they share with other pages (productGrouping, productDetailRule) there too, and the chunks load each other in a circle.
    if (normalized.endsWith('/src/api/productConflictGroups.ts') || normalized.endsWith('/src/utils/productConflictGroups.ts')) return undefined
    if (normalized.endsWith('/src/api/methods.ts')) return 'app-api-methods'
    if (normalized.endsWith('/src/api/contactReadTransport.ts')) return 'contact-read-api'
    if (normalized.endsWith('/src/api/contactWriteTransport.ts')) return 'contact-write-api'
    if (normalized.endsWith('/src/api/contactsTransport.ts')) return 'contacts-api'
    if (normalized.endsWith('/src/api/auditLogTransport.ts')) return 'audit-log-api'
    if (
      normalized.endsWith('/src/api/fileTransport.ts')
    ) return 'file-api'
    if (normalized.endsWith('/src/api/multipartHeaders.ts')) return 'multipart-headers-api'
    if (normalized.endsWith('/src/api/aiTransport.ts')) return 'ai-api'
    if (normalized.endsWith('/src/api/salesTransport.ts')) return 'sales-read-api'
    if (normalized.endsWith('/src/api/saleWriteTransport.ts')) return 'sale-write-api'
    if (normalized.endsWith('/src/api/systemJobs.ts')) return 'system-jobs-api'
    if (
      normalized.endsWith('/src/api/notificationSummary.ts')
      // The bell's catch-up controller and the lifetime the summary answer notes: left to the catch-all they rode app-api-methods, which the storefront loads.
      || normalized.endsWith('/src/api/bellFollowUp.ts')
      || normalized.endsWith('/src/api/cooldownFallbacks.ts')
    ) return 'notification-api'
    if (normalized.endsWith('/src/api/productWriteTransport.ts')) return 'product-write-api'
    if (normalized.endsWith('/src/api/productImageUploadTransport.ts')) return 'product-image-upload-api'
    // The saved-transfer-run refusal/recovery helpers wrap branchTransport and
    // serve only the admin transfer surfaces (TransferModal, Inventory). Left
    // to the /src/api/ catch-all they land in app-api-methods, which the
    // public storefront loads, and drag branch-api in with them (U-transfer3:
    // +8 KB, past performanceBudgets' catalog-products budget).
    if (
      normalized.endsWith('/src/api/transferRunRecovery.ts')
      || normalized.endsWith('/src/api/transferRunRefusal.ts')
    ) return 'branch-api'
    if (normalized.endsWith('/src/api/branchTransport.ts')) return 'branch-api'
    if (normalized.endsWith('/src/api/inventoryTransport.ts')) return 'inventory-api'
    if (normalized.endsWith('/src/components/inventory/stockAnswerPatch.ts')) return 'inventory-stock-patch'
    if (normalized.endsWith('/src/components/inventory/inventoryExport.ts')) return 'inventory-export'
    if (normalized.endsWith('/src/api/inventoryWriteTransport.ts')) return 'inventory-write-api'
    // The count-session transport (sessions, submissions, the approval and per-line decisions) is imported by the Inventory page only; in the /src/api/ catch-all the per-line decision
    // transport added 168 bytes to app-api-methods and pushed the storefront catalog closure past its performanceBudgets ceiling (C2 review).
    if (normalized.endsWith('/src/api/inventoryChecksTransport.ts')) return 'inventory-checks-api'
    if (
      normalized.endsWith('/src/api/importJobsTransport.ts')
      || normalized.endsWith('/src/api/importTransport.ts')
    ) return 'import-jobs-api'
    if (normalized.endsWith('/src/api/userAdminTransport.ts')) return 'user-admin-api'
    // The device-approval admin transport (pending/approved lists, approve, replace, shop devices) is imported only by the Users > Devices panel; in the /src/api/ catch-all
    // it rode in app-api-methods, which the storefront loads, and cost the catalog-products closure about 580 bytes of admin-only code.
    if (normalized.endsWith('/src/api/deviceAdminTransport.ts')) return 'device-admin-api'
    // The shift transport (open, close, late close with its reason, the forgotten-shifts list, history, amend) is imported only by the POS shift gate and the shift screens; in the
    // /src/api/ catch-all it rode in app-api-methods, which the storefront loads, and the late-close lane's 562 bytes pushed the catalog-products closure past its ceiling.
    if (normalized.endsWith('/src/api/shiftTransport.ts')) return 'shift-api'
    if (normalized.endsWith('/src/api/userReadTransport.ts')) return 'user-read-api'
    if (normalized.endsWith('/src/api/driveSync.ts')) return 'drive-sync-api'
    if (normalized.endsWith('/src/api/dashboardTransport.ts')) return 'dashboard-api'
    if (normalized.includes('/src/components/dashboard/charts/')) return 'dashboard-charts'
    if (normalized.endsWith('/src/components/dashboard/dashboardExport.ts')) return 'dashboard-export'
    if (normalized.endsWith('/src/api/returnsReadTransport.ts')) return 'returns-read-api'
    if (normalized.endsWith('/src/api/returnsTransport.ts')) return 'returns-write-api'
    // The Expenses transport (list, report, export, label catalog) is imported by the Expenses page, the Expenses report and the Sales hub only.
    // Left to the /src/api/ catch-all it rode in app-api-methods, which the storefront catalog closure loads at boot, and 114 bytes of export
    // cursor code pushed catalog-products past its performanceBudgets ceiling (E1-F, gate 41667595202).
    if (normalized.endsWith('/src/api/feesTransport.ts')) return 'fees-api'
    // The 4xx predicate feesTransport.ts shares with the other mutation transports (directMutationRequest.ts re-exports it to Returns, EditReturnModal,
    // SaleDetailModal, CancelSaleModal and saleStatusRecovery). With no rule of its own Rollup moved it into fees-api after its first importer, and every
    // one of those pages then fetched the 11 KB Expenses transport for ten lines (E1-F delta review). It stays where it always was; only fees code is in fees-api.
    if (normalized.endsWith('/src/utils/directMutationRefusal.ts')) return 'app-api-methods'
    if (normalized.endsWith('/src/api/rfidTransport.ts')) return 'rfid-api'
    if (normalized.endsWith('/src/api/actionHistoryTransport.ts')) return 'action-history-api'
    if (normalized.endsWith('/src/api/pendingSyncTransport.ts')) return 'pending-sync-api'
    if (normalized.endsWith('/src/api/settingsTransport.ts')) return 'settings-api'
    if (normalized.endsWith('/src/api/requestIds.ts')) return 'request-ids'
    if (normalized.endsWith('/src/api/conflicts.ts')) return 'api-conflicts'
    // storagePolicy.ts is shared by localMirrors (here) and the notification /
    // drive-sync transports. Left unassigned, it lands in whichever manual
    // chunk Rollup reaches first, so an unrelated import change (F1, 27 Sep)
    // moved it into notification-api and pulled that chunk into every
    // api-local-cache consumer, the catalog closure included.
    if (
      normalized.endsWith('/src/api/localMirrors.ts')
      || normalized.endsWith('/src/api/lazyLocalDb.ts')
      || normalized.endsWith('/src/api/queryCache.ts')
      || normalized.endsWith('/src/platform/storage/storagePolicy.ts')
    ) {
      return 'api-local-cache'
    }
    if (normalized.endsWith('/src/api/lookupTransport.ts')) {
      return 'lookup-api'
    }
    if (
      normalized.endsWith('/src/api/productReadTransport.ts')
    ) {
      return 'product-read-api'
    }
    if (normalized.endsWith('/src/api/appBootstrapTransport.ts')) return 'app-bootstrap'
    if (normalized.endsWith('/src/app/AppContextCore.tsx')) return 'app-context-core'
    if (
      normalized.endsWith('/src/api/authTransport.ts')
      || normalized.endsWith('/src/AppContext.tsx')
      // The persistent device id with its IndexedDB copy: sign-in only, split out of deviceInfo.ts (which api-http-core carries) so the storefront never loads it.
      || normalized.endsWith('/src/utils/deviceIdentity.ts')
      // fmtUSD / fmtKHR's nearest-cent rounding and the export chunks' money text: signed-in app only, never the storefront boot path.
      || normalized.endsWith('/src/utils/displayMoney.ts')
    ) {
      return 'app-auth'
    }
    if (normalized.endsWith('/src/api/systemRuntime.ts')) return 'app-system'
    if (normalized.endsWith('/src/api/browserDialogs.ts')) return 'browser-dialogs'
    if (normalized.endsWith('/src/api/portalPublicTransport.ts')) return 'app-portal'
    if (
      normalized.endsWith('/src/api/portalTransport.ts')
      || normalized.endsWith('/src/api/portalHttp.ts')
    ) return 'portal-admin-api'
    if (normalized.endsWith('/src/app/pathRouting.ts')) return 'app-routing'
    if (normalized.endsWith('/src/api/localDb.ts')) return 'app-local-db'
    if (
      normalized.endsWith('/src/utils/csv.ts')
      || normalized.endsWith('/src/utils/csvTemplate.ts')
      || normalized.endsWith('/src/utils/csvImport.ts')
    ) {
      return 'csv-utils'
    }
    if (normalized.endsWith('/src/components/products/helpers/productExport.ts')) {
      return 'product-export'
    }
    if (normalized.endsWith('/src/utils/mediaUploadState.ts')) {
      return 'media-upload-state'
    }
    if (normalized.endsWith('/src/utils/formatters.ts')) {
      return 'shared-formatters'
    }
    if (normalized.endsWith('/src/utils/pricing.ts')) {
      return 'pricing-utils'
    }
    // lazyImport.ts (lazyRetry) has no manual-chunk rule of its own and is
    // imported by ~20 unrelated surfaces (catalog, sales, users, POS,
    // dashboard, inventory, etc). Left to Rollup's default chunking it gets
    // absorbed into whichever consumer Rollup bundles it with first rather
    // than getting its own small shared chunk -- observed as landing inside
    // 'catalog-public' (confirmed via a bundle-inspection build: app-shared's
    // ScanSearchButton.tsx imports it, and it was a module of the
    // catalog-public chunk), which creates an app-shared -> catalog-public
    // back-edge with no corresponding forward edge (the remaining leg of the
    // `catalog-public -> product-shared -> app-shared -> catalog-public`
    // cycle noted elsewhere in this file). Same fix as every other case here:
    // give the widely-shared module its own chunk so no single consumer's
    // chunk absorbs it.
    // The keyboard's height for a window: it already rode here, and the shopper's account sheet (catalog-public, which loads this chunk) asks for it too.
    if (normalized.endsWith('/src/utils/lazyImport.ts') || normalized.endsWith('/src/utils/useVisualViewportInset.ts')) {
      return 'lazy-import-utils'
    }
    if (normalized.includes('/src/components/auth/Login.tsx')) return 'auth-login'
    if (
      normalized.includes('/src/components/products/shared/')
      || normalized.includes('/src/components/products/helpers/productFilterHelpers.ts')
      || normalized.includes('/src/components/products/helpers/productGalleryHelpers.ts')
      || normalized.includes('/src/components/products/helpers/productSupplierOptions.ts')
      || normalized.includes('/src/utils/productBatches.ts')
      || normalized.endsWith('/src/utils/productGrouping.ts')
      || normalized.includes('/src/utils/color.ts')
    ) {
      return 'product-shared'
    }
    if (normalized.endsWith('/src/utils/actionGuards.ts')) return 'route-sync-utils'
    if (
      normalized.includes('/src/components/catalog/CatalogEditorSurface.tsx')
      || normalized.includes('/src/components/catalog/CatalogImageField.tsx')
      || normalized.includes('/src/components/catalog/CatalogPageContext.tsx')
      || normalized.includes('/src/components/catalog/editor/')
    ) {
      return 'catalog-editor'
    }
    if (
      normalized.includes('/src/components/catalog/catalogImages.tsx')
      || normalized.includes('/src/components/catalog/catalogUi.tsx')
      || normalized.includes('/src/components/catalog/catalogAssetUrls.ts')
      || normalized.includes('/src/components/catalog/portalCatalogDisplay.ts')
      // portalTillPrice.ts (the till's price of one piece) is imported by portalCatalogDisplay above and PortalPromoStrip (catalog-public-controls).
      || normalized.includes('/src/components/catalog/portalTillPrice.ts')
      || normalized.includes('/src/components/catalog/portalEditorUtils.ts')
      // portalNavSearchSlot.ts (the tab bar's search slot context) is lent by CatalogPreviewSurface and
      // consumed by CatalogProductsSection (catalog-products), so it lives in the shared core chunk.
      || normalized.includes('/src/components/catalog/portalNavSearchSlot.ts')
      // portalNoTranslate.ts (owner [[ ]] never-translate markers) is imported by
      // CatalogSecondaryTabs (catalog-secondary-tabs), which must not pull the
      // admin 'catalog' chunk (tests/chunkBoundaryPolicy.test.ts).
      || normalized.includes('/src/components/catalog/portalNoTranslate.ts')
      // portalFaqLayout.ts: same consumer, same reason.
      || normalized.includes('/src/components/catalog/portalFaqLayout.ts')
      // portalActiveFilters.ts (filter chips) is imported by
      // CatalogProductsSection (catalog-products); same reason.
      || normalized.includes('/src/components/catalog/portalActiveFilters.ts')
      // portalProductSurfaces.ts (the Products page's surface / field class recipes) is imported by
      // CatalogProductsSection and PortalBrowseRow (catalog-products), PortalFilterCombobox
      // (catalog-public-controls) and the detail sheet; left to the catch-all it lands in
      // the admin 'catalog' chunk and closes catalog-products -> catalog -> catalog-products.
      || normalized.includes('/src/components/catalog/portalProductSurfaces.ts')
      // portalBrowse.ts (View/Sort allowlists, URL state, group headers) is imported by
      // CatalogProductsSection (catalog-products), PublicCatalogPage (catalog-public) and
      // the admin CatalogPage (catalog), so it lives in the shared core chunk.
      || normalized.includes('/src/components/catalog/portalBrowse.ts')
      // portalMotion.ts (reduced-motion scroll behaviour) is imported by PublicCatalogPage,
      // PortalPromoStrip and the admin CatalogPage; same shared-core reason.
      || normalized.includes('/src/components/catalog/portalMotion.ts')
      // portalAnnouncement.ts and PortalAnnouncementStrip.tsx (the announcement bar) are imported by the storefront page and
      // its surface (catalog-public), the editor preview (catalog) and the editor surface (catalog-editor).
      || normalized.includes('/src/components/catalog/portalAnnouncement.ts')
      || normalized.includes('/src/components/catalog/PortalAnnouncementStrip.tsx')
      // PortalSocialRow.tsx (the one social icon map + header row) and
      // portalSocialLinks.ts (its builders) are imported by the storefront page and
      // its surface (catalog-public), the editor preview (catalog), About
      // (catalog-secondary-tabs) and the footer (catalog-legal), so they live here.
      || normalized.includes('/src/components/catalog/PortalSocialRow.tsx')
      || normalized.includes('/src/components/catalog/portalSocialLinks.ts')
      // aiProviderDisclosure.ts (the AI provider map) is read by the assistant tab
      // (catalog) and the privacy policy (catalog-legal); in either chunk it would
      // add a catalog <-> catalog-legal cycle.
      || normalized.includes('/src/components/catalog/legal/aiProviderDisclosure.ts')
      // BrandIcons.tsx lives under components/shared/ but is only ever imported by
      // PortalSocialRow (catalog-public-core), whose one icon map the footer, the
      // Contact menu, About and the Website Editor all use. Left to the generic
      // '/src/components/shared/' catch-all further down, it lands in 'app-shared' --
      // and since PublicCatalogPage (catalog-public) statically imports it, that
      // creates a catalog-public -> app-shared back-edge with no corresponding
      // forward edge, which is exactly the class of cycle this file's other
      // "keep it with its only consumers" comments already warn about (observed as
      // `catalog-public -> app-shared -> catalog-public` in a real build). Since
      // it's shared by several catalog chunks rather than one, put it in
      // 'catalog-public-core' -- the chunk this file already uses for exactly that
      // "shared by multiple catalog surfaces" case (catalogImages/catalogUi/etc.
      // above) -- instead of either individual consumer's chunk.
      || normalized.includes('/src/components/shared/BrandIcons.tsx')
    ) {
      return 'catalog-public-core'
    }
    if (
      normalized.includes('/src/components/catalog/PublicCatalogPage.tsx')
      || normalized.includes('/src/components/catalog/CatalogPreviewSurface.tsx')
      // portalBucket is only ever imported by PublicCatalogPage above. Left to the
      // generic '/src/components/catalog/' catch-all further down, it lands in the
      // 'catalog' chunk instead -- and since the admin-only CatalogPage imports
      // CatalogPreviewSurface (catalog-public, above), that creates the same class of
      // circular chunk dependency (catalog -> catalog-public -> catalog) that caused
      // the app-shared/shared-ui crash. Same fix: keep it with its only consumer.
      || normalized.includes('/src/components/catalog/portalBucket.ts')
      // portalProductGrouping is only ever imported by PublicCatalogPage above, same
      // reasoning as portalBucket.ts directly above: left to the generic catalog/
      // catch-all further down it creates the exact circular chunk dependency
      // (catalog -> catalog-public -> catalog) this comment block already warns about,
      // which is a TDZ ReferenceError ("Cannot access '<var>' before initialization")
      // that blanks the whole public portal on load. Keep it with its only consumer.
      || normalized.includes('/src/components/catalog/portalProductGrouping.ts')
      // publicFirstPaint.ts and the skeleton: only the storefront page and root import them;
      // catalog-public-core would put them in the catalog-products closure (performanceBudgets).
      || normalized.includes('/src/components/catalog/publicFirstPaint.ts')
      || normalized.includes('/src/components/catalog/PublicStorefrontSkeleton.tsx')
      // PublicCatalogRoot installs it before its first render and already
      // imports this chunk statically; the generic catch-all is the admin chunk.
      || normalized.includes('/src/components/catalog/portalTranslateDomGuard.ts')
      // The Contact menu, the account sheet, the Saved/List page and its picture memory are imported by the storefront page and its surface;
      // left to the catch-all they land in 'catalog' and make the same catalog -> catalog-public -> catalog cycle.
      || normalized.includes('/src/components/catalog/PortalContactMenu.tsx')
      // The bottom-right dock (Language, Theme, Account, Shop, Contact; one menu button on a phone) is mounted by the storefront surface only.
      || normalized.includes('/src/components/catalog/PortalDock.tsx')
      || normalized.includes('/src/components/catalog/PortalSheet.tsx')
      || normalized.includes('/src/components/catalog/PortalListPage.tsx')
      || normalized.includes('/src/components/catalog/portalListImages.ts')
    ) {
      return 'catalog-public'
    }
    if (
      normalized.includes('/src/components/catalog/CatalogProductsSection.tsx')
      // The View/Sort chip row has CatalogProductsSection as its only importer.
      || normalized.includes('/src/components/catalog/PortalBrowseRow.tsx')
      // Unpinned, Rollup files it with its first importer, the admin catalog chunk,
      // and catalog-products would statically pull catalog.
      || normalized.endsWith('/src/utils/safeLinkUrl.ts')
    ) {
      return 'catalog-products'
    }
    if (normalized.includes('/src/components/catalog/CatalogSecondaryTabs.tsx')) {
      return 'catalog-secondary-tabs'
    }
    if (normalized.includes('/src/utils/initials.ts')) return 'route-sync-utils'
    if (normalized.endsWith('/src/utils/scriptTypography.ts')) return 'route-sync-utils'
    if (
      normalized.includes('/src/components/catalog/portalLanguagePacks.ts')
      // portalLanguageOptions is a small option-list module imported by
      // portalLanguagePacks.ts itself as well as by catalog-public and catalog
      // consumers. Left to the generic catalog/ catch-all, it produced a 3-chunk
      // cycle at runtime: catalog -> catalog-public (CatalogPreviewSurface) ->
      // portal-language-packs (getPortalLanguageText) -> catalog
      // (portalLanguageOptions). Rollup/Vite's TDZ-safe eval order breaks on chunk
      // cycles, throwing "Cannot access '<var>' before initialization" the moment
      // any of those three chunks loads -- this was the observed public-portal
      // crash in portal-language-packs-*.js. Keeping the options module in the
      // same chunk as portalLanguagePacks (its only same-cluster dependency)
      // removes the back-edge into catalog and breaks the cycle.
      || normalized.includes('/src/components/catalog/portalLanguageOptions.ts')
    ) {
      return 'portal-language-packs'
    }
    if (normalized.includes('/src/components/catalog/portalContentI18n.ts')) {
      return 'portal-content-i18n'
    }
    // Google Translate loader: its own chunk, fetched only when a visitor picks Chinese, French or Spanish.
    if (normalized.includes('/src/components/catalog/portalTranslateController.ts')) return 'portal-translate'
    // Continue with Telegram: its own chunk, fetched only from the account sheet of a shop that has it on.
    if (normalized.includes('/src/components/catalog/telegram/')) return 'portal-telegram'
    if (
      normalized.includes('/src/components/catalog/portalSubmissionHelpers.ts')
      || normalized.includes('/src/components/catalog/portalAssistantHelpers.ts')
    ) {
      return 'portal-tools'
    }
    if (normalized.includes('/src/components/catalog/')) return 'catalog'
    if (normalized.includes('/src/components/utils-settings/ResetData.tsx')) return 'backup-reset-tools'
    // Only the repair panels inside ResetData import these. The '/src/api/'
    // fallback below would file them in app-api-methods, which the storefront
    // and every admin page load at boot.
    if (
      normalized.endsWith('/src/api/legacySubtotalRepairTransport.ts')
      || normalized.endsWith('/src/api/generalCustomerRepairTransport.ts')
      || normalized.endsWith('/src/api/generalCustomerMembershipRepairTransport.ts')
    ) return 'backup-reset-tools'
    if (normalized.includes('/src/components/utils-settings/OtpModal.tsx')) return 'settings-otp-modal'
    if (normalized.includes('/src/components/users/permissionDefinitions.ts')) return 'user-permission-definitions'
    if (normalized.includes('/src/components/users/UserProfileModal.tsx')) return 'user-profile-modal'
    if (normalized.includes('/src/components/users/UserDetailSheet.tsx')) return 'user-detail-sheet'
    if (normalized.includes('/src/components/users/PermissionEditor.tsx')) return 'user-permission-editor'
    if (normalized.includes('/src/components/branches/TransferModal.tsx')) return 'branch-transfer-modal'
    if (normalized.includes('/src/utils/mediaUpload.ts')) {
      return 'media-upload-utils'
    }
    if (
      normalized.includes('/src/components/shared/ImageGalleryLightbox')
      || normalized.endsWith('/src/components/shared/lightboxSwipe.ts')
    ) {
      return 'image-lightbox'
    }
    // Both roots load app-shell at boot, so the overlays lock scroll without a request of
    // their own; app-shared would put it in the catalog-products closure.
    if (normalized.endsWith('/src/components/shared/documentScrollLock.ts')) return 'app-shell'
    if (normalized.includes('/src/components/shared/AppSelect.tsx')) return 'shared-ui'
    if (normalized.includes('/src/components/shared/LazyPortalMenu.tsx')) return 'shared-ui'
    if (normalized.includes('/src/components/shared/pageActivity.ts')) return 'route-sync-utils'
    if (normalized.includes('/src/components/shared/PortalMenu.tsx')) return 'shared-portal-menu'
    if (normalized.includes('/src/components/files/FilePickerModal')) {
      return 'file-picker-modal'
    }
    // The tile the Files page and the picker share: its own chunk, so neither loads the other's.
    if (normalized.includes('/src/components/files/FileTile')) return 'file-tile'
    // StockQty is used by three staff screens that load without the detail modals: its own tiny chunk keeps it out of
    // product-detail (which would load up front for them) and out of app-shared (the storefront closure).
    if (normalized.includes('/src/components/inventory/StockQty.tsx')) return 'stock-qty'
    // Kind and Note, asked by the stock window and by the short confirms of several staff pages: out of app-shared for the same reason.
    if (normalized.endsWith('/src/components/inventory/StockKindNote.tsx') || normalized.endsWith('/src/components/inventory/useStockKindNoteDialog.tsx')
      || normalized.endsWith('/src/utils/stockKindNote.ts')) return 'stock-kind-note'
    // Without a place of their own these three join stock-kind-note or the window below, and app-shared, which needs them too, closes a cycle.
    // The first two are leaves that the storefront's phone field uses as well, and app-shared loads that chunk: so shared-ui, which loads neither.
    if (normalized.endsWith('/src/utils/imeComposition.ts') || normalized.endsWith('/src/utils/scannerWedge.ts')) return 'shared-ui'
    if (normalized.endsWith('/src/utils/pendingReviewTargets.ts')) return 'app-shared'
    // Manage reasons, loaded on open: it uses stock-kind-note, which uses app-shared, so in the catch-all below it would close a cycle.
    if (normalized.endsWith('/src/components/shared/StockReasonsManagerModal.tsx')) return 'stock-reasons-manager'
    if (
      normalized.includes('/src/components/products/surfaces/ProductDetailModal.tsx')
      || normalized.includes('/src/components/inventory/ProductDetailModal.tsx')
    ) {
      return 'product-detail'
    }
    // The branch choice and the pure helpers of the product windows: admin only, so never in app-shared (the storefront closure).
    if (
      normalized.endsWith('/src/components/shared/BranchPick.tsx')
      || normalized.endsWith('/src/utils/productBranchChoice.ts')
      || normalized.endsWith('/src/utils/stockRecords.ts')
      || normalized.endsWith('/src/utils/receivedDatesView.ts')
    ) {
      return 'product-windows'
    }
    if (normalized.includes('/src/components/shared/NotificationCenter.tsx')) return 'notification-center'
    // Only the bell imports the announcer (which items pop up, and the memory of what did). Under the catch-all it rode app-shared, which the storefront loads.
    if (normalized.endsWith('/src/components/shared/notificationAlerts.ts')) return 'notification-center'
    // The bell's words: only the bell imports them.
    if (normalized.endsWith('/src/components/shared/notificationCopy.ts')) return 'notification-center'
    if (normalized.endsWith('/src/components/shared/notificationKinds.ts')) return 'notification-center'
    if (normalized.includes('/src/components/shared/BackgroundImportTracker.tsx')) return 'background-import-tracker'
    // ImportReportModal is imported by both BackgroundImportTracker (its own
    // chunk, above) and Dashboard.tsx (the 'dashboard' route chunk) -- two
    // consumers in two different chunks, so it can't just follow "its only
    // consumer" because both route chunks need it. Left to the
    // generic '/src/components/shared/' catch-all further down, it lands in
    // 'app-shared' -- and since it statically imports importJobsTransport.ts
    // (routed to 'import-jobs-api', which itself imports publicAssetUrls.ts,
    // explicitly routed back to 'app-shared'), that closes an
    // `app-shared -> import-jobs-api -> app-shared` cycle (confirmed in a
    // real build's circular-chunk warnings). Giving it its own chunk breaks
    // the cycle the same way every other fix in this function does: keep the
    // back-edge-causing file out of the chunk it would otherwise create a
    // loop with.
    if (normalized.includes('/src/components/shared/ImportReportModal.tsx')) return 'import-report-modal'
    if (normalized.includes('/src/components/shared/WriteConflictModal.tsx')) return 'write-conflict-modal'
    // The Records float (sale records, return records, the per-record field
    // history) has consumers in many route chunks -- Sales, Returns, both
    // product detail panes, the three contact tabs -- and every one of them
    // loads it lazily, on open. Left to the generic '/src/components/shared/'
    // catch-all below it lands in 'app-shared', which IS statically in those
    // pages' closures, so the lazy imports would buy nothing and, worse,
    // EntityRecordsFloat's static import of auditLogTransport.ts ('audit-log-api')
    // would drag the audit transport into every page that touches app-shared
    // (measured: +1 chunk on the catalog-products closure, past the budget in
    // tests/performanceBudgets.test.ts). Its own chunk keeps it off the
    // startup path of every surface that merely offers the button.
    if (
      normalized.includes('/src/components/shared/RecordsFloat.tsx')
      || normalized.includes('/src/components/shared/EntityRecordsFloat.tsx')
      // The view-only details float is imported ONLY by RecordsFloat; left to
      // the catch-all it lands in 'app-shared' (~3 KB on the public catalog
      // closure, past tests/performanceBudgets.test.ts).
      || normalized.includes('/src/components/shared/RecordDetailFloat.tsx')
    ) {
      return 'records-float'
    }
    // useConfirmDialog is admin-only (every host is a back-office surface), but
    // the '/src/components/shared/' catch-all put it in 'app-shared', which the
    // public catalog loads: the catalog-products closure passed the budget in
    // tests/performanceBudgets.test.ts. Its own chunk keeps it off the storefront.
    if (normalized.includes('/src/components/shared/useConfirmDialog.tsx')) return 'confirm-dialog-hook'
    if (
      normalized.endsWith('/src/components/navigation/Sidebar.tsx')
      || normalized.endsWith('/src/components/shared/MinimizedWorkTray.tsx')
    ) return 'Sidebar'
    // The phone Draft chip body (drag, clamp, list) is requested by
    // MinimizedWorkTray only while a draft is parked on a phone. Left to the
    // catch-all below it lands in 'app-shared' and adds ~6 KB to the public
    // catalog closure (tests/performanceBudgets.test.ts).
    if (normalized.includes('/src/components/shared/DraftChipFloat.tsx')) return 'draft-chip-float'
    // The Resolve grid and modal are requested only by the two lazy Duplicates
    // tabs. Left to the catch-all they land in 'app-shared' and add ~9 KB to the
    // public catalog closure (tests/performanceBudgets.test.ts).
    if (
      normalized.includes('/src/components/shared/ResolveGrid.tsx')
      || normalized.includes('/src/components/shared/ResolveModal.tsx')
    ) {
      return 'resolve-grid'
    }
    // Staff only; the catch-all would ship Notes, and its icons, to the public catalog. App imports NotesProvider statically, so the admin and login preload lists name this chunk.
    if (normalized.endsWith('/src/components/shared/NotesWidget.tsx')) return 'notes-widget'
    if (normalized.includes('/src/components/shared/QuickPreferenceToggles.tsx')) return 'shared-ui'
    if (normalized.includes('/src/components/shared/PaginationControls.tsx')) return 'shared-ui'
    if (normalized.includes('/src/components/shared/FilterMenu.tsx')) return 'shared-ui'
    if (normalized.includes('/src/components/shared/SectionSwitcher.tsx')) return 'shared-ui'
    if (normalized.includes('/src/components/shared/PageHeader.tsx')) return 'shared-page-header'
    if (normalized.includes('/src/components/shared/Modal.tsx')) return 'shared-modal'
    if (
      normalized.endsWith('/src/api/websocket.ts')
      || normalized.endsWith('/src/api/syncRuntime.ts')
      || normalized.endsWith('/src/api/dashboardTransport.ts')
    ) {
      return 'app-api'
    }
    if (normalized.includes('/src/api/')) return 'app-api-methods'
    // The pop-up stack is drawn by App.tsx alone. Left to natural placement it follows App.tsx; under the app-shell catch-all it joined a chunk the storefront preloads.
    if (normalized.endsWith('/src/app/useToastStack.ts')) return undefined
    if (normalized.includes('/src/app/')) return 'app-shell'
    if (normalized.includes('/src/components/shared/')) return 'app-shared'
    return undefined
  }
  if (/[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return 'vendor-react'
  if (/[\\/]node_modules[\\/]dexie[\\/]/.test(id)) return 'vendor-dexie'
  if (/[\\/]node_modules[\\/]lucide-react[\\/]/.test(id)) return undefined
  // P9-perf (Sep 16 2026): xlsx (SheetJS) was falling into the generic
  // catch-all 'vendor' bucket alongside qrcode and html2canvas. All three
  // are dynamic-import()-only, but manualChunks groups by PHYSICAL file, not
  // by call site -- so a receipt print (utils/printReceipt.ts's
  // `import('html2canvas')` fallback render, hit on ordinary sale prints)
  // or a receipt QR code (components/receipt/ReceiptQrCodes.tsx's
  // `import('qrcode')`, hit on effectively every receipt) forced the browser
  // to fetch the WHOLE bundle -- xlsx included -- even though xlsx is only
  // needed by the Products/Dashboard/Inventory "Export to Excel" actions,
  // which are rare by comparison. Splitting xlsx into its own vendor chunk
  // means printing a receipt or rendering its QR code no longer downloads
  // xlsx. See tests/chunkBoundaryPolicy.test.ts for the measured split.
  if (/[\\/]node_modules[\\/]xlsx[\\/]/.test(id)) return 'vendor-xlsx'
  return 'vendor'
}

export default defineConfig({
  plugins: [react(), inlinePublicRuntimeScripts(), fixCrossorigin(), emitBuildManifest(), injectRouteAwareModulePreloads(), deferRenderBlockingStylesheets(), applyPagePolicy()],

  build: {
    outDir: 'dist',
    // Clean the output on each build. Stale-tab compatibility is handled by
    // the backend asset resolver, so the shipped build can stay lean.
    emptyOutDir: true,
    sourcemap: false,
    // Business OS injects route-aware modulepreloads after the final bundle is
    // known. Disable Vite's generic helper so the public portal does not import
    // the admin auth chunk just to run the preload wrapper.
    modulePreload: false,
    // Inline only files below 1 byte (effectively disables inlining)
    // Prevents base64 data: URLs for small images which confuse CSP/CORS
    assetsInlineLimit: 1,
    rollupOptions: {
      output: {
        manualChunks,
        // Hashed chunks keep the entry bundle and shared chunks in lockstep
        // after rebuilds. Stale tabs heal through lazy chunk reload handling.
        chunkFileNames: 'assets/[name]-[hash].js',
        entryFileNames: 'assets/[name]-[hash].js',
        assetFileNames(assetInfo): string {
          const name = String(assetInfo?.name || '')
          if (name.endsWith('.css')) return 'assets/[name]-[hash][extname]'
          return 'assets/[name]-[hash][extname]'
        },
      },
    },
  },

  // I6-1 (Sep 25 2026): the language packs (src/lang/*.json, the only JSON
  // the app itself imports) used to be emitted as ES modules with one named
  // export per key -- every key name written again as a `const` and again in
  // the export list, +151 KB raw per pack over its own JSON. Nothing imports
  // a named key; AppContext only ever reads `default`. stringify emits
  // `export default JSON.parse('...')` instead: the pack is its own JSON
  // text again, and JSON.parse is faster to parse than an object literal of
  // the same size. The chunks keep their names (lang-en / lang-km), so the
  // precache and the early head preload above still find them.
  json: {
    stringify: true,
  },

  css: {
    postcss: {
      plugins: [
        tailwindcss(),
        autoprefixer(),
      ],
    },
  },

  server: {
    port: 5173,
    proxy: {
      // Cloudflare-only now: `wrangler dev` (cloudflare/package.json "dev"
      // script) serves the Worker locally on its default port 8787 -- there
      // is no Node backend anymore. This used to point at localhost:4000
      // (the retired Node server's port) and would silently fail to proxy
      // anything in local dev, since nothing listens on 4000 now.
      '/api':     { target: 'http://localhost:8787', changeOrigin: true },
      '/uploads': { target: 'http://localhost:8787', changeOrigin: true },
      '/health':  { target: 'http://localhost:8787', changeOrigin: true },
      '/ws':      { target: 'ws://localhost:8787',   changeOrigin: true, ws: true },
    },
  },

  define: {
    __SERVER_URL__: JSON.stringify(process.env.VITE_SERVER_URL || ''),
    __FRONTEND_BUILD_HASH__: JSON.stringify(buildHash),
    __FRONTEND_BUILD_REVISION__: JSON.stringify(buildRevision),
  },
} satisfies UserConfig)
