-- 0333: the stored sales day as rows (slice S2 of the F29 stored totals; lib/salesDailyRows.ts builds the rows, lib/salesDailyRowStore.ts writes them).
--
-- A stored day (sales_daily_totals.payload, migration 0308) stays the canonical kernel output and the object the reconcile compares. These five tables hold the SAME day as
-- rows SQL can add, so a report over many days is a SUM over the days' rows instead of reading every day's payload text. They are DERIVED: written only by the recompute cron,
-- in the same db.batch and under the same guard as the day's 0308 commit, and never by a request. Nothing existing is read for update; no reader uses them yet.
--
--   sales_day_money     one row per (day, branch): the 31 money keys as q = floor(value x 10^4), the eight counters, rows / legacy / psc, x = 1 when a money value has a remainder.
--   sales_day_group     one row per (dimension, day, branch, group key): sales count, the five sums as q, x, rk and ent (the rank sale id, a voided one offset by 2^40, and its entity id; no label is stored: MAX(rk) is the slot, its sale names the label).
--   sales_day_product   one row per (day, branch, product key): quantity, line sales and cost as q, units, missing costs, sales, x, first line (n0k, MIN) and last name (nlk, MAX).
--   sales_day_remainder the exact remainder in [0, 1) of every value that is not whole at 4 places: section 0 money, 1..4 groups, 5 products; rd / rn when rd fits 31 bits, else rx text.
--   sales_day_row       the finished period row of a day per branch and for all branches (branch_key -1).
-- Month roll-ups are a later slice. business_date '' is the bucket of sales with no readable created_at, exactly as in sales_daily_totals.
--
-- Rows are valid only beside a CLEAN sales_daily_totals row of the current epoch and kernel (state 0, no refusal): a day that is dirty, claimed, refused or of an old epoch
-- or kernel has rows that a reader must not use (lib/salesDailyRowStore.ts names the rule), and the recompute of a day replaces its rows with its payload.
--
-- The tables keep their rowid (no WITHOUT ROWID): backups and the d1 table census rely on it. LF-only. Derived data: not in backups (see test-backup-tables-completeness-pure.cjs).
-- Every integer column carries CHECK (typeof(col) = 'integer'), so the database itself refuses a text or a fraction in it (the tables are not STRICT: the export tooling is unproven with STRICT).
-- Cost at the production density (19 sales, 46 lines), rewritten only when the day is recomputed (delete, then insert), as D1 bills it (an index entry is a row written):
-- about 170 rows on a first write and about twice that on a recompute.
--
-- Five indexes, each read by a statement of lib/salesDailyRowStore.ts (the day's delete and the reconcile's read): sd_money_day, sd_group_day, sd_product_day, sd_rem_day,
-- sd_dayrow_day. The day row's key leads with business_date so a day is read and replaced by date alone and no second index is needed.
--
-- PRE:  none of the five tables or five indexes exists (CREATE TABLE aborts otherwise).
-- POST: the five tables and five indexes exist, empty. No existing table, trigger or row changes.
-- RECOVERY: DROP TABLE sales_day_row, sales_day_remainder, sales_day_product, sales_day_group, sales_day_money (their indexes go with them). Workers before this change never
--       name them; the new Worker writes them in the recompute commit, so roll the Worker back first, then drop the tables.
CREATE TABLE sales_day_money (
  id INTEGER PRIMARY KEY,
  business_date TEXT NOT NULL,
  branch_key INTEGER NOT NULL CHECK (typeof(branch_key) = 'integer'),
  m0 INTEGER NOT NULL CHECK (typeof(m0) = 'integer'),
  m1 INTEGER NOT NULL CHECK (typeof(m1) = 'integer'),
  m2 INTEGER NOT NULL CHECK (typeof(m2) = 'integer'),
  m3 INTEGER NOT NULL CHECK (typeof(m3) = 'integer'),
  m4 INTEGER NOT NULL CHECK (typeof(m4) = 'integer'),
  m5 INTEGER NOT NULL CHECK (typeof(m5) = 'integer'),
  m6 INTEGER NOT NULL CHECK (typeof(m6) = 'integer'),
  m7 INTEGER NOT NULL CHECK (typeof(m7) = 'integer'),
  m8 INTEGER NOT NULL CHECK (typeof(m8) = 'integer'),
  m9 INTEGER NOT NULL CHECK (typeof(m9) = 'integer'),
  m10 INTEGER NOT NULL CHECK (typeof(m10) = 'integer'),
  m11 INTEGER NOT NULL CHECK (typeof(m11) = 'integer'),
  m12 INTEGER NOT NULL CHECK (typeof(m12) = 'integer'),
  m13 INTEGER NOT NULL CHECK (typeof(m13) = 'integer'),
  m14 INTEGER NOT NULL CHECK (typeof(m14) = 'integer'),
  m15 INTEGER NOT NULL CHECK (typeof(m15) = 'integer'),
  m16 INTEGER NOT NULL CHECK (typeof(m16) = 'integer'),
  m17 INTEGER NOT NULL CHECK (typeof(m17) = 'integer'),
  m18 INTEGER NOT NULL CHECK (typeof(m18) = 'integer'),
  m19 INTEGER NOT NULL CHECK (typeof(m19) = 'integer'),
  m20 INTEGER NOT NULL CHECK (typeof(m20) = 'integer'),
  m21 INTEGER NOT NULL CHECK (typeof(m21) = 'integer'),
  m22 INTEGER NOT NULL CHECK (typeof(m22) = 'integer'),
  m23 INTEGER NOT NULL CHECK (typeof(m23) = 'integer'),
  m24 INTEGER NOT NULL CHECK (typeof(m24) = 'integer'),
  m25 INTEGER NOT NULL CHECK (typeof(m25) = 'integer'),
  m26 INTEGER NOT NULL CHECK (typeof(m26) = 'integer'),
  m27 INTEGER NOT NULL CHECK (typeof(m27) = 'integer'),
  m28 INTEGER NOT NULL CHECK (typeof(m28) = 'integer'),
  m29 INTEGER NOT NULL CHECK (typeof(m29) = 'integer'),
  m30 INTEGER NOT NULL CHECK (typeof(m30) = 'integer'),
  c0 INTEGER NOT NULL CHECK (typeof(c0) = 'integer'),
  c1 INTEGER NOT NULL CHECK (typeof(c1) = 'integer'),
  c2 INTEGER NOT NULL CHECK (typeof(c2) = 'integer'),
  c3 INTEGER NOT NULL CHECK (typeof(c3) = 'integer'),
  c4 INTEGER NOT NULL CHECK (typeof(c4) = 'integer'),
  c5 INTEGER NOT NULL CHECK (typeof(c5) = 'integer'),
  c6 INTEGER NOT NULL CHECK (typeof(c6) = 'integer'),
  c7 INTEGER NOT NULL CHECK (typeof(c7) = 'integer'),
  rows_n INTEGER NOT NULL CHECK (typeof(rows_n) = 'integer'),
  legacy_n INTEGER NOT NULL CHECK (typeof(legacy_n) = 'integer'),
  psc INTEGER NOT NULL CHECK (typeof(psc) = 'integer'),
  x INTEGER NOT NULL CHECK (typeof(x) = 'integer')
);

CREATE UNIQUE INDEX sd_money_day ON sales_day_money (business_date, branch_key);

CREATE TABLE sales_day_group (
  id INTEGER PRIMARY KEY,
  dim INTEGER NOT NULL CHECK (typeof(dim) = 'integer'),
  business_date TEXT NOT NULL,
  branch_key INTEGER NOT NULL CHECK (typeof(branch_key) = 'integer'),
  gkey TEXT NOT NULL,
  t INTEGER NOT NULL CHECK (typeof(t) = 'integer'),
  r INTEGER NOT NULL CHECK (typeof(r) = 'integer'),
  g INTEGER NOT NULL CHECK (typeof(g) = 'integer'),
  sd INTEGER NOT NULL CHECK (typeof(sd) = 'integer'),
  md INTEGER NOT NULL CHECK (typeof(md) = 'integer'),
  rf INTEGER NOT NULL CHECK (typeof(rf) = 'integer'),
  x INTEGER NOT NULL CHECK (typeof(x) = 'integer'),
  rk INTEGER NOT NULL CHECK (typeof(rk) = 'integer'),
  ent INTEGER CHECK (ent IS NULL OR typeof(ent) = 'integer')
);

CREATE UNIQUE INDEX sd_group_day ON sales_day_group (dim, business_date, branch_key, gkey);

CREATE TABLE sales_day_product (
  id INTEGER PRIMARY KEY,
  business_date TEXT NOT NULL,
  branch_key INTEGER NOT NULL CHECK (typeof(branch_key) = 'integer'),
  pkey TEXT NOT NULL,
  product_id INTEGER CHECK (product_id IS NULL OR typeof(product_id) = 'integer'),
  q INTEGER NOT NULL CHECK (typeof(q) = 'integer'),
  u INTEGER NOT NULL CHECK (typeof(u) = 'integer'),
  ls INTEGER NOT NULL CHECK (typeof(ls) = 'integer'),
  c INTEGER NOT NULL CHECK (typeof(c) = 'integer'),
  m INTEGER NOT NULL CHECK (typeof(m) = 'integer'),
  sc INTEGER NOT NULL CHECK (typeof(sc) = 'integer'),
  x INTEGER NOT NULL CHECK (typeof(x) = 'integer'),
  n0k TEXT NOT NULL,
  nlk TEXT
);

CREATE UNIQUE INDEX sd_product_day ON sales_day_product (business_date, branch_key, pkey);

CREATE TABLE sales_day_remainder (
  id INTEGER PRIMARY KEY,
  business_date TEXT NOT NULL,
  branch_key INTEGER NOT NULL CHECK (typeof(branch_key) = 'integer'),
  sect INTEGER NOT NULL CHECK (typeof(sect) = 'integer'),
  skey TEXT NOT NULL,
  field TEXT NOT NULL,
  rd INTEGER CHECK (rd IS NULL OR typeof(rd) = 'integer'),
  rn INTEGER CHECK (rn IS NULL OR typeof(rn) = 'integer'),
  rx TEXT
);

CREATE INDEX sd_rem_day ON sales_day_remainder (business_date);

CREATE TABLE sales_day_row (
  id INTEGER PRIMARY KEY,
  business_date TEXT NOT NULL,
  branch_key INTEGER NOT NULL CHECK (typeof(branch_key) = 'integer'),
  count REAL,
  tx_count REAL,
  revenue_usd REAL,
  gross_sales_usd REAL,
  refund_usd REAL,
  discount_usd REAL,
  item_discount_usd REAL,
  total_discount_usd REAL,
  tax_usd REAL,
  delivery_usd REAL,
  cost_usd REAL,
  profit_usd REAL,
  cancelled_tx_count REAL,
  cost_missing_snapshot_lines REAL,
  cost_known_lines REAL,
  cost_complete INTEGER CHECK (cost_complete IS NULL OR typeof(cost_complete) = 'integer')
);

CREATE UNIQUE INDEX sd_dayrow_day ON sales_day_row (business_date, branch_key);
