# Product pages (draft)

Three static pages that describe the product to shop owners, in English and Khmer: `index.html` (introduction with a live demo), `pricing.html` (plans and prices) and `security.html`.
There is no build step, no framework and no network request except reading local `.json` files from the same folder.

- `plans.json` holds the plans, prices and the feature table. It is generated: edit `plans/definition.json` in the repository, then run `node ops/scripts/plans-build.mjs` (it also writes the copy the app uses). Never edit `plans.json` by hand.
- `site-info.json` holds the product name, tagline, contact, links, the shops list and the about slot. Page wording is in `site.js` (`STRINGS`).
- The demo is `demo.js` (stage, play engine, hints), `demo-core.js` (money and report maths), `demo-ui.js` (small helpers), `demo-sell.js` (POS, receipts and Receipt Settings), `demo-manage.js` (count, reports, customers), `demo-views.js` (dashboard, products, sales lists), `demo.css` and `demo-data.json` (sample products, customers, sales and every demo label with its source). It shows made-up data only and saves nothing. On a wide, tall window the stage is pinned and one side journey (Start, Try it with its five areas, Safety, Plans) follows the scroll; each area owns a stretch of scroll and the last cause (scroll or click) decides what the stage shows. On smaller windows the top pill and the area chips do the same job.
- To set a price: edit `price_month`, `price_year` or `setup_fee` of a plan in `plans/definition.json` (a positive number, in `currency`), then rebuild. While all are `null` the page shows "Ask for price".
- To show contact buttons: fill `contact.telegram` (a full link), `contact.phone` or `contact.email` in `site-info.json`. While all are `null` the contact section stays hidden.
- To list a shop that runs on the system: add `{ "name": {en, km}, "what": {en, km}, "url": "https://...", "picture": null }` to `shops` (a picture is a file name in `img/`). While the list is empty the section and its entry in the side rail do not appear. The link opens in a new tab.
- To show the Marketplace link (top bar, phone menu and footer): set `links.marketplace` in `site-info.json` to an `https` address. While it is an empty string no Marketplace link is drawn anywhere. It opens in the same tab.
- The product is named FlexOS (`product.name`). The deployed site is the static Worker `flexos`, at `https://flexos.<account subdomain>.workers.dev/` (see `.github/workflows/site-deploy.yml`, input `target: site`). The old Worker name `home` is kept as a script-free forwarding site from `ops/site-forward/` (`target: forward`).
- "Create shop" opens a small box that says online sign-up opens soon. It has no form and no address; replace the box when sign-up exists.
- To hide features that are not built yet: set `show_planned` to `false` in `plans/definition.json`, then rebuild.
- Preview: serve this folder with any static server (the pages read local `.json` files, so opening the file directly will not work).
- Check: `node site/tests/site.test.cjs` (plain Node, no install). Exit code 1 means a check failed.
