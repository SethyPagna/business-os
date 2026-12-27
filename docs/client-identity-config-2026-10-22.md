# Shop identity from configuration

Written 22 Oct 2026 (6.0.956). Brought up to date 27 Dec 2026 for the first part ported to the main
line, the name and icons of the app document, the two install manifests and the offline copy.

One build serves every shop. Shop words and icons come from the deployment's wrangler `[vars]`, never
from code. A shop without a name shows the neutral `FlexOS`, never another shop's name, icon or
address. The first shop (Leang Cosmetics, its values in `cloudflare/wrangler.toml` and
`wrangler.free.toml`) is served what it was served before.

## The variables

| Var | Leang Cosmetics | Unset |
|---|---|---|
| `BUSINESS_OS_SHOP_NAME` | Leang Cosmetics | FlexOS |
| `BUSINESS_OS_SHOP_NAME_KM` | លាង កូស្មេធីក | the name |
| `BUSINESS_OS_SHOP_ALIAS` | Leang Beauty | none |
| `BUSINESS_OS_SHOP_CATEGORY` | beauty | general shop |
| `BUSINESS_OS_SHOP_ICON_PREFIX` | /leang-cosmetics- | the staff app's icons |
| `BUSINESS_OS_ADMIN_SHORT_NAME` | Leang Admin | "<name> Admin" |
| `BUSINESS_OS_MEMBERSHIP_PREFIX` | LC- | M- |
| `BUSINESS_OS_ORGANIZATION_NAME` (existing) | unchanged | FlexOS |
| `BUSINESS_OS_PUBLIC_URL` (existing) | unchanged | the request's own origin, no `www.` redirect |
| `BUSINESS_OS_ADMIN_URL` (existing) | unchanged | none |

Derived, never configured: the staff app is "<name> Admin"; the descriptions are "Browse <name>
products and contact the store." and "Till, stock and sales for <name> staff". A missing var is
neutral for that value only.

Never change `BUSINESS_OS_MEMBERSHIP_PREFIX` on a live deployment: existing numbers stop counting as
house numbers and the sequence starts again.

## How it flows

- `cloudflare/src/lib/clientIdentity.ts` resolves the identity from the settings (pure, no database, KV
  or network read) and builds both install manifests.
- `lib/documentIdentity.ts` rewrites every app document the Worker serves (streaming HTMLRewriter):
  staff identity on a staff host, the shop's elsewhere. It writes **tags only**: title, meta, link, the
  loading screen's two names and one `<meta name="business-os-identity">` tag holding the identity as
  JSON. It never adds or changes a script, so a content security policy can allow the start script by
  the fingerprint of the built text.
- `frontend/index.html` names no shop. Its start script reads the meta tag; with the tag missing, empty
  or broken it leaves the served tags as they are. `frontend/src/app/clientIdentity.ts` reads the same
  tag for the app's loading screens.
- The `www.` redirect is only "www." plus the host of this shop's `BUSINESS_OS_PUBLIC_URL`, with path,
  query and hash kept.
- The service worker caches the served page, and reads the shop's icon paths from its identity tag.
- `/manifest.json` and `/portal-manifest.json` are answered by the Worker.
- `lib/documentRoutes.ts` says which requests get the document. With `not_found_handling = "none"` an
  address that is no file reaches the Worker: a name with a file ending (`.php`, `.env`, `.map`, ...)
  is a plain 404 at once, also under a listed route such as `/admin/`; of the rest, a page request
  gets the document and anything else a 404. None of these reads the database.
- `/assets/*`: a miss is our own 404 with `no-store`, under either setting. The asset layer's own 404
  would carry the year-long cache header of that folder.
- The document step never stands between a visitor and the page: if it fails, the asset layer's answer
  goes out as produced. The asset layer's own redirect of `/index.html` is followed inside the Worker.
- The document's ETag carries the settings, so a browser never keeps a document written under other
  settings.

## Deploying

Code, assets and the `[assets]` settings travel together in one Worker version, so a deploy or a
version rollback moves all three at once.

- The new code works under either `not_found_handling` value.
- The old code does **not** work with `"none"`: page addresses and manifests would be answered 404.
  A partial `git revert` that restores the old code but keeps the new setting must not be deployed.
- The new code with the old `run_worker_first` list would serve the neutral static manifests. Both
  wrangler configs must carry `/manifest.json` and `/portal-manifest.json`.
- Every unknown address, bot probes included, now costs one Worker request (no database read). On
  the Free plan's 100,000 a day, a scan of 1,000 addresses is 1% of the day.

## A deployment still on the 6.0.956 line

Its page and service worker read the identity from a `<script id="business-os-identity">` block, which
this build does not write. Before such a deployment takes this build:

- It needs the staff-host rule (not ported yet) if its staff host does not start with `admin.`:
  without it the staff host is treated as the shop's and the staff API is refused there.
- Its config needs the vars above, both manifest routes in `run_worker_first` and
  `not_found_handling = "none"`.
- Storefront wording, the membership prefix in new numbers and per-deployment queue names are later
  parts; until they are ported it would read the first shop's words and prefix.

## Not ported yet

Staff sign-in and two-factor names (`routes/auth.ts`), the sign-in page, the install band, storefront
wording, the membership prefix where numbers are made, the staff host rule (`staffHost` is carried in
the identity and read by nothing), queue names and imports. Until then those still say what they said
before, on every deployment.

## Checks

- `cloudflare/scripts/test-client-identity-document-native.cjs`: the real Worker in Miniflare over the
  built frontend. First-shop values are written out literally for both configs and both hosts; without
  settings nothing names the first shop; a second, made-up shop; hostile names; fallbacks; unknown
  addresses. Needs `frontend/dist`.
- `cloudflare/scripts/test-client-identity-pure.cjs`, `test-admin-host-document-rewrite-pure.cjs`,
  `test-public-seo-pure.cjs`.
- Frontend: `clientIdentity`, `brandIcons`, `pwaIdentity`, `pwaIcons` and `swPrecachePerHost`, through
  `tests/firstShopIdentity.ts` (the first shop's settings through the Worker's real rules).
