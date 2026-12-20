# Product pages (draft)

Two static pages that describe the product to shop owners, in English and Khmer: `index.html` (introduction) and `pricing.html` (plans and prices).
There is no build step, no framework and no network request except reading `plans.json` from the same folder.

- `plans.json` is the single source for the product name, tagline, contact, plans, prices and the feature table. Page wording is in `site.js` (`STRINGS`).
- To set a price: edit `price_month`, `price_year` or `setup_fee` of a plan in `plans.json` (a positive number, in `currency`). While all are `null` the page shows "Ask for price".
- To show contact buttons: fill `contact.telegram` (a full link), `contact.phone` or `contact.email`. While all are `null` the contact section stays hidden.
- To hide features that are not built yet: set `show_planned` to `false`.
- Preview: serve this folder with any static server (the pages read `plans.json`, so opening the file directly will not work), any web server pointed at `site/`.
- Check: `node site/tests/site.test.cjs` (plain Node, no install). Exit code 1 means a check failed.
