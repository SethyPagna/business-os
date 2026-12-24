-- Requests for a shop, and the shops. Only the owner's approval makes a shop row from a request.
CREATE TABLE shop_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_key TEXT NOT NULL UNIQUE,
  -- SHA-256 of the cleaned values: tells a repeat from a different request with the same key.
  body_hash TEXT NOT NULL,
  reference TEXT NOT NULL UNIQUE,
  shop_name TEXT NOT NULL,
  address TEXT NOT NULL,
  contact_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  plan TEXT NOT NULL,
  language TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('requested', 'approved', 'refused')),
  revision INTEGER NOT NULL DEFAULT 1,
  -- The sender's network key, for the daily limit only.
  network TEXT NOT NULL,
  created_at TEXT NOT NULL,
  decided_at TEXT,
  decision_note TEXT,
  erased_at TEXT
);

CREATE UNIQUE INDEX shop_requests_waiting ON shop_requests (phone, address) WHERE state = 'requested';
CREATE INDEX shop_requests_state ON shop_requests (state, id);

CREATE TABLE shops (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  address TEXT NOT NULL UNIQUE,
  -- The address as it reads (shopRequestRules.addressKey), so no look-alike is given out.
  address_key TEXT NOT NULL UNIQUE,
  shop_name TEXT NOT NULL,
  plan TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('approved', 'creating', 'live', 'disabled')),
  -- Empty for a shop that existed before requests.
  request_id INTEGER UNIQUE,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  state_changed_at TEXT NOT NULL
);

INSERT INTO shops (address, address_key, shop_name, plan, state, request_id, created_at, state_changed_at)
VALUES ('bm', 'bm', 'BM Shop', 'ultra', 'live', NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
