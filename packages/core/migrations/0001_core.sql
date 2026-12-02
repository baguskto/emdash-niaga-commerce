-- Niaga commerce core schema, prefix niaga_. Ported from FaRaQueen migrations 0001 to 0006 (Shopee-style catalogue,
-- reservations, vouchers, orders, shipping, returns, accounts, fees) with three changes: money carries a currency
-- column, times are UTC ISO-8601 text with the store time zone in niaga_settings, and buyer-facing strings are
-- translatable. Money is an integer in the currency's minor unit as the contracts define it (IDR exponent 0).
-- Every statement is re-runnable (IF NOT EXISTS), so a half-applied migration can simply run again.

-- ---------- Platform ----------

CREATE TABLE IF NOT EXISTS niaga_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,                         -- JSON
  updated_by TEXT,
  updated_at TEXT NOT NULL
);

-- Commerce roles on top of EmDash's role levels. An explicit row wins over the level mapping (lib roles.ts).
CREATE TABLE IF NOT EXISTS niaga_roles (
  email TEXT PRIMARY KEY,                      -- lower case, the EmDash / Cloudflare Access identity
  name TEXT,
  role TEXT NOT NULL DEFAULT 'staff' CHECK (role IN ('superadmin', 'owner', 'staff')),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  last_seen_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS niaga_audit_log (
  id INTEGER PRIMARY KEY,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  entity TEXT NOT NULL,
  entity_id TEXT,
  detail TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_niaga_audit_entity ON niaga_audit_log(entity, entity_id, created_at);

CREATE TABLE IF NOT EXISTS niaga_counters (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);

-- Every webhook delivery, keyed "<provider>:<event id>" so a replay is a no-op.
CREATE TABLE IF NOT EXISTS niaga_webhook_events (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('payment', 'shipping')),
  type TEXT,
  status TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'processed', 'ignored', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  result TEXT,
  raw TEXT,
  parsed TEXT,                                 -- JSON, the provider's normalised event(s)
  received_at TEXT NOT NULL,
  processed_at TEXT
);

-- Transactional outbox: written in the same D1 batch as the change it describes (contracts events.ts).
CREATE TABLE IF NOT EXISTS niaga_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,                     -- ULID
  type TEXT NOT NULL,
  actor TEXT NOT NULL,
  data TEXT NOT NULL,                          -- JSON
  occurred_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_niaga_events_type ON niaga_events(type, seq);

-- One cursor per subscriber: delivery is in seq order, at least once. The lease keeps two dispatchers apart.
CREATE TABLE IF NOT EXISTS niaga_event_cursors (
  subscriber TEXT PRIMARY KEY,
  last_seq INTEGER NOT NULL DEFAULT 0,
  lease_until TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Deliveries that failed: retried with backoff, then parked as failed and shown in the admin (FaRaQueen audit L6).
CREATE TABLE IF NOT EXISTS niaga_event_deliveries (
  event_id TEXT NOT NULL,
  subscriber TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('retry', 'failed', 'delivered')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (event_id, subscriber)
);
CREATE INDEX IF NOT EXISTS idx_niaga_deliveries_status ON niaga_event_deliveries(status, updated_at);

-- Sent notifications, keyed by the message idempotency key ("order.receipt:FQ-..."): a key is never sent twice.
CREATE TABLE IF NOT EXISTS niaga_notifications (
  id TEXT NOT NULL,
  channel TEXT NOT NULL,
  type TEXT NOT NULL,
  order_id INTEGER,
  recipient TEXT,
  status TEXT NOT NULL CHECK (status IN ('sending', 'sent', 'skipped', 'failed')),
  provider_message_id TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (id, channel)
);

-- ---------- Catalogue ----------

CREATE TABLE IF NOT EXISTS niaga_categories (
  id INTEGER PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  parent_id INTEGER REFERENCES niaga_categories(id),
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS niaga_category_translations (
  category_id INTEGER NOT NULL REFERENCES niaga_categories(id) ON DELETE CASCADE,
  locale TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  PRIMARY KEY (category_id, locale)
);

CREATE TABLE IF NOT EXISTS niaga_products (
  id INTEGER PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  category_id INTEGER REFERENCES niaga_categories(id),
  description TEXT,                            -- plain text or Portable Text JSON
  size_info TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'archived')),
  type TEXT NOT NULL DEFAULT 'variable' CHECK (type IN ('simple', 'variable')),
  base_price INTEGER NOT NULL CHECK (base_price >= 0),
  compare_at_price INTEGER,
  currency TEXT NOT NULL DEFAULT 'IDR',
  weight_grams INTEGER NOT NULL DEFAULT 250 CHECK (weight_grams >= 0),
  length_mm INTEGER,
  width_mm INTEGER,
  height_mm INTEGER,
  option1_name TEXT,                           -- e.g. Warna
  option2_name TEXT,                           -- e.g. Ukuran
  option3_name TEXT,
  external_source TEXT,                        -- 'shopee', 'tokopedia', ... (importer)
  external_id TEXT,
  external_url TEXT,
  external_title TEXT,                         -- original listing title, kept for SEO keywords and traceability
  sold_count INTEGER,                          -- imported marketplace snapshot, shown with an as-of note
  rating REAL,
  rating_count INTEGER,
  sort_rank INTEGER,
  seo_title TEXT,
  seo_description TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (external_source, external_id)
);
CREATE INDEX IF NOT EXISTS idx_niaga_products_listing ON niaga_products(status, category_id, sort_rank);

CREATE TABLE IF NOT EXISTS niaga_product_translations (
  product_id INTEGER NOT NULL REFERENCES niaga_products(id) ON DELETE CASCADE,
  locale TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  seo_title TEXT,
  seo_description TEXT,
  PRIMARY KEY (product_id, locale)
);

-- Option axes per product (Warna, Ukuran), ordered. The variant grid is generated from their values.
CREATE TABLE IF NOT EXISTS niaga_options (
  id INTEGER PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES niaga_products(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position BETWEEN 1 AND 3),
  name TEXT NOT NULL,
  UNIQUE (product_id, position)
);

CREATE TABLE IF NOT EXISTS niaga_option_values (
  id INTEGER PRIMARY KEY,
  option_id INTEGER NOT NULL REFERENCES niaga_options(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  value TEXT NOT NULL,
  swatch_media_id TEXT,                        -- EmDash media library id
  UNIQUE (option_id, value)
);

-- Product photos and videos live in the EmDash media library; this table only orders and labels them.
CREATE TABLE IF NOT EXISTS niaga_product_media (
  id INTEGER PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES niaga_products(id) ON DELETE CASCADE,
  media_id TEXT NOT NULL,                      -- EmDash media library id
  kind TEXT NOT NULL DEFAULT 'image' CHECK (kind IN ('image', 'video', 'swatch')),
  url TEXT,                                    -- public URL as EmDash reported it at attach time
  poster_media_id TEXT,                        -- video poster
  poster_url TEXT,
  width INTEGER,
  height INTEGER,
  alt TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  source_url TEXT,                             -- where the original came from (importer)
  created_at TEXT NOT NULL,
  UNIQUE (product_id, media_id)
);
CREATE INDEX IF NOT EXISTS idx_niaga_product_media ON niaga_product_media(product_id, kind, position);

CREATE TABLE IF NOT EXISTS niaga_variants (
  id INTEGER PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES niaga_products(id) ON DELETE CASCADE,
  sku TEXT UNIQUE NOT NULL,
  option1 TEXT,
  option2 TEXT,
  option3 TEXT,
  price INTEGER CHECK (price IS NULL OR price >= 0),  -- NULL = product base_price
  compare_at_price INTEGER,
  stock INTEGER NOT NULL DEFAULT 0,
  reserved INTEGER NOT NULL DEFAULT 0,
  low_stock_threshold INTEGER,                 -- NULL = store default
  backorder TEXT NOT NULL DEFAULT 'deny' CHECK (backorder IN ('deny')),
  weight_grams INTEGER,                        -- NULL = product weight
  media_id TEXT,                               -- EmDash media id of the variant photo
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'hidden')),
  position INTEGER NOT NULL DEFAULT 0,
  external_id TEXT,                            -- e.g. Shopee model id
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  -- Never oversell: a reservation that would exceed stock aborts the whole D1 batch it is in.
  CHECK (stock >= 0 AND reserved >= 0 AND reserved <= stock)
);
CREATE INDEX IF NOT EXISTS idx_niaga_variants_product ON niaga_variants(product_id, position);

CREATE TABLE IF NOT EXISTS niaga_stock_movements (
  id INTEGER PRIMARY KEY,
  variant_id INTEGER NOT NULL REFERENCES niaga_variants(id),
  delta INTEGER NOT NULL,
  reason TEXT NOT NULL,                        -- import|admin_edit|sale|return_received|resend|resend_cancelled|correction
  ref TEXT,
  actor TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_niaga_stock_movements ON niaga_stock_movements(variant_id, created_at);

-- Storefront search. Kept in step by catalog.ts (reindexProduct) rather than triggers, so imports stay fast.
CREATE VIRTUAL TABLE IF NOT EXISTS niaga_products_fts USING fts5(name, keywords, description, tokenize = 'unicode61 remove_diacritics 2');

-- ---------- Customers and accounts ----------

-- Guest customers are identified by phone (E.164, "+6281234567890"); accounts are optional (Google sign-in).
CREATE TABLE IF NOT EXISTS niaga_customers (
  id INTEGER PRIMARY KEY,
  phone TEXT UNIQUE NOT NULL,
  name TEXT,
  email TEXT,
  locale TEXT,
  consent TEXT,                                -- JSON {email: ["utility"], whatsapp: [...]}
  first_order_at TEXT,
  paid_orders_count INTEGER NOT NULL DEFAULT 0,
  source TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS niaga_addresses (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES niaga_customers(id),
  recipient TEXT NOT NULL,
  phone TEXT NOT NULL,
  line1 TEXT NOT NULL,
  area_id TEXT,
  area_label TEXT,
  postal_code TEXT,
  country TEXT NOT NULL DEFAULT 'ID',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS niaga_accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,        -- never reused after a deletion, so audit rows stay unambiguous
  email TEXT NOT NULL,                         -- verified email from the identity provider (lower case)
  name TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_login_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_niaga_accounts_email ON niaga_accounts(email);

-- One row per way of signing in. Google is keyed by its stable "sub", never by the email.
CREATE TABLE IF NOT EXISTS niaga_account_identities (
  provider TEXT NOT NULL CHECK (provider IN ('google')),
  subject TEXT NOT NULL,
  account_id INTEGER NOT NULL REFERENCES niaga_accounts(id) ON DELETE CASCADE,
  email TEXT,
  email_verified INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  PRIMARY KEY (provider, subject)
);
CREATE INDEX IF NOT EXISTS idx_niaga_identities_account ON niaga_account_identities(account_id);

-- The cookie holds a random token, the table only its SHA-256. Rotated daily, 90 days after the last rotation.
CREATE TABLE IF NOT EXISTS niaga_account_sessions (
  id TEXT PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES niaga_accounts(id) ON DELETE CASCADE,
  login_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_niaga_sessions_account ON niaga_account_sessions(account_id);
CREATE INDEX IF NOT EXISTS idx_niaga_sessions_expires ON niaga_account_sessions(expires_at);

-- Saved addresses, seeded from the account's orders. dedupe_key keeps an edited or removed address from coming back.
CREATE TABLE IF NOT EXISTS niaga_account_addresses (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES niaga_accounts(id) ON DELETE CASCADE,
  dedupe_key TEXT NOT NULL,
  recipient TEXT NOT NULL,
  phone TEXT NOT NULL,
  line1 TEXT NOT NULL,
  area_id TEXT,
  area_label TEXT NOT NULL,
  postal_code TEXT,
  country TEXT NOT NULL DEFAULT 'ID',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_used_at TEXT,
  deleted_at TEXT,
  UNIQUE (account_id, dedupe_key)
);

-- ---------- Cart ----------

CREATE TABLE IF NOT EXISTS niaga_carts (
  id TEXT PRIMARY KEY,
  account_id INTEGER REFERENCES niaga_accounts(id) ON DELETE SET NULL,
  voucher_code TEXT,
  currency TEXT NOT NULL DEFAULT 'IDR',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_niaga_carts_updated ON niaga_carts(updated_at);

CREATE TABLE IF NOT EXISTS niaga_cart_items (
  cart_id TEXT NOT NULL REFERENCES niaga_carts(id) ON DELETE CASCADE,
  variant_id INTEGER NOT NULL REFERENCES niaga_variants(id) ON DELETE CASCADE,
  qty INTEGER NOT NULL CHECK (qty > 0),
  added_at TEXT NOT NULL,
  PRIMARY KEY (cart_id, variant_id)
);

-- ---------- Vouchers ----------

CREATE TABLE IF NOT EXISTS niaga_voucher_batches (
  id INTEGER PRIMARY KEY,
  name TEXT UNIQUE NOT NULL,
  channel TEXT NOT NULL DEFAULT 'other',       -- card|instagram|tiktok|wa|reseller|other
  kind TEXT NOT NULL CHECK (kind IN ('percent', 'fixed', 'shipping')),
  value INTEGER NOT NULL CHECK (value > 0),    -- percent (1-100) or minor units
  currency TEXT NOT NULL DEFAULT 'IDR',
  max_discount INTEGER,
  min_spend INTEGER NOT NULL DEFAULT 0,
  first_order_only INTEGER NOT NULL DEFAULT 0,
  per_customer_limit INTEGER NOT NULL DEFAULT 1,
  uses_per_code INTEGER NOT NULL DEFAULT 1,    -- 1 = single-use card codes; larger for campaign codes
  quota INTEGER,                               -- max redemptions across the batch, NULL = unlimited
  category_id INTEGER REFERENCES niaga_categories(id),
  starts_at TEXT,
  ends_at TEXT,
  valid_days INTEGER,                          -- days a code stays valid after it is first opened
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'ended')),
  note TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS niaga_vouchers (
  id INTEGER PRIMARY KEY,
  batch_id INTEGER NOT NULL REFERENCES niaga_voucher_batches(id),
  code TEXT UNIQUE NOT NULL,
  status TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('issued', 'activated', 'redeemed', 'expired', 'void')),
  external_ref TEXT,
  activated_at TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_niaga_vouchers_batch ON niaga_vouchers(batch_id, status);

-- ---------- Orders ----------

CREATE TABLE IF NOT EXISTS niaga_orders (
  id INTEGER PRIMARY KEY,
  code TEXT UNIQUE NOT NULL,                   -- FQ-261128-7KQ2 (prefix from settings)
  access_token TEXT NOT NULL,
  customer_id INTEGER NOT NULL REFERENCES niaga_customers(id),
  customer_name TEXT NOT NULL,
  customer_phone TEXT NOT NULL,
  customer_email TEXT,
  locale TEXT NOT NULL DEFAULT 'id-ID',
  address_snapshot TEXT NOT NULL,              -- JSON {recipient, phone, line1, area_id, area_label, postal_code, country}
  status TEXT NOT NULL DEFAULT 'pending_payment' CHECK (status IN
    ('pending_payment', 'paid', 'packing', 'ready_to_ship', 'shipped', 'delivered', 'completed', 'cancelled', 'expired', 'problem')),
  payment_status TEXT NOT NULL DEFAULT 'unpaid' CHECK (payment_status IN ('unpaid', 'paid', 'expired', 'refunded', 'partially_refunded')),
  shipping_status TEXT NOT NULL DEFAULT 'none' CHECK (shipping_status IN
    ('none', 'booked', 'picked_up', 'in_transit', 'delivered', 'failed', 'returning', 'returned', 'cancelled')),
  currency TEXT NOT NULL DEFAULT 'IDR',
  subtotal INTEGER NOT NULL,
  discount INTEGER NOT NULL DEFAULT 0,
  shipping_fee INTEGER NOT NULL DEFAULT 0,
  shipping_discount INTEGER NOT NULL DEFAULT 0,
  tax INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL,
  weight_grams INTEGER NOT NULL DEFAULT 0,
  voucher_id INTEGER REFERENCES niaga_vouchers(id),
  voucher_code TEXT,
  payment_provider TEXT,
  shipping_provider TEXT,
  courier_code TEXT,
  courier_service TEXT,
  courier_label TEXT,
  courier_eta TEXT,                            -- JSON {min, max, unit}
  note TEXT,
  admin_note TEXT,
  source TEXT,
  utm TEXT,
  invoice_no TEXT UNIQUE,
  reservation_expires_at TEXT,
  account_id INTEGER REFERENCES niaga_accounts(id) ON DELETE SET NULL,
  account_link TEXT CHECK (account_link IN ('checkout', 'email', 'order_link')),
  account_linked_at TEXT,
  created_at TEXT NOT NULL,
  paid_at TEXT,
  packed_at TEXT,
  shipped_at TEXT,
  delivered_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_niaga_orders_status ON niaga_orders(status, created_at);
CREATE INDEX IF NOT EXISTS idx_niaga_orders_payment ON niaga_orders(payment_status, created_at);
CREATE INDEX IF NOT EXISTS idx_niaga_orders_shipping ON niaga_orders(shipping_status, created_at);
CREATE INDEX IF NOT EXISTS idx_niaga_orders_paid ON niaga_orders(paid_at);
CREATE INDEX IF NOT EXISTS idx_niaga_orders_customer ON niaga_orders(customer_id);
CREATE INDEX IF NOT EXISTS idx_niaga_orders_phone ON niaga_orders(customer_phone);
CREATE INDEX IF NOT EXISTS idx_niaga_orders_account ON niaga_orders(account_id, created_at);
CREATE INDEX IF NOT EXISTS idx_niaga_orders_email ON niaga_orders(lower(customer_email));

CREATE TABLE IF NOT EXISTS niaga_order_items (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES niaga_orders(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL,
  variant_id INTEGER NOT NULL,
  sku TEXT NOT NULL,
  name TEXT NOT NULL,
  option_label TEXT,
  unit_price INTEGER NOT NULL,
  qty INTEGER NOT NULL CHECK (qty > 0),
  weight_grams INTEGER NOT NULL DEFAULT 0,
  media_id TEXT,
  image_url TEXT
);
CREATE INDEX IF NOT EXISTS idx_niaga_order_items_order ON niaga_order_items(order_id);

-- Order timeline. `message` is rendered text in the store locale; `key` and `params` let the admin re-render it.
CREATE TABLE IF NOT EXISTS niaga_order_events (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES niaga_orders(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  message TEXT,
  key TEXT,
  params TEXT,
  actor TEXT NOT NULL DEFAULT 'system',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_niaga_order_events ON niaga_order_events(order_id, created_at);

-- Gapless invoice numbers per store-time-zone month live in niaga_counters ("invoice:2026-12").

-- Usage rows: one per order that used a voucher. reserved -> redeemed when paid, released when the order dies.
CREATE TABLE IF NOT EXISTS niaga_voucher_redemptions (
  id INTEGER PRIMARY KEY,
  voucher_id INTEGER NOT NULL REFERENCES niaga_vouchers(id),
  batch_id INTEGER NOT NULL REFERENCES niaga_voucher_batches(id),
  order_id INTEGER NOT NULL UNIQUE REFERENCES niaga_orders(id),
  customer_phone TEXT NOT NULL,
  amount INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('reserved', 'redeemed', 'released')),
  use_slot INTEGER,                            -- 1..uses_per_code while active, NULL once released
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (voucher_id, use_slot)                -- two checkouts cannot take the same use of a code
);
CREATE INDEX IF NOT EXISTS idx_niaga_redemptions_voucher ON niaga_voucher_redemptions(voucher_id, status);
CREATE INDEX IF NOT EXISTS idx_niaga_redemptions_batch ON niaga_voucher_redemptions(batch_id, status);
CREATE INDEX IF NOT EXISTS idx_niaga_redemptions_phone ON niaga_voucher_redemptions(customer_phone, status);

-- ---------- Payments ----------

CREATE TABLE IF NOT EXISTS niaga_payments (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES niaga_orders(id),
  provider TEXT NOT NULL,
  provider_invoice_id TEXT,
  provider_trx_id TEXT,
  link TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'paid', 'expired', 'refunded', 'failed')),
  method TEXT,                                 -- provider channel string ("QRIS", "VA_BCA")
  method_family TEXT,                          -- contracts PaymentMethodFamily
  currency TEXT NOT NULL DEFAULT 'IDR',
  amount INTEGER NOT NULL,
  fee INTEGER,                                 -- actual gateway fee, total; NULL while unknown
  fee_detail TEXT,                             -- JSON breakdown as the provider reported it
  fee_checked_at TEXT,
  expires_at TEXT,
  paid_at TEXT,
  last_checked_at TEXT,
  raw TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (provider, provider_invoice_id)
);
CREATE INDEX IF NOT EXISTS idx_niaga_payments_order ON niaga_payments(order_id);
CREATE INDEX IF NOT EXISTS idx_niaga_payments_trx ON niaga_payments(provider, provider_trx_id);

CREATE TABLE IF NOT EXISTS niaga_refunds (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES niaga_orders(id),
  payment_id INTEGER REFERENCES niaga_payments(id),
  return_id INTEGER,
  provider TEXT,
  via TEXT NOT NULL CHECK (via IN ('api', 'manual')),
  provider_refund_id TEXT,
  idempotency_key TEXT UNIQUE NOT NULL,
  currency TEXT NOT NULL DEFAULT 'IDR',
  amount INTEGER NOT NULL CHECK (amount > 0),
  status TEXT NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed')),
  reason TEXT,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_niaga_refunds_order ON niaga_refunds(order_id);

-- ---------- Shipping ----------

CREATE TABLE IF NOT EXISTS niaga_shipments (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES niaga_orders(id),
  kind TEXT NOT NULL DEFAULT 'outbound' CHECK (kind IN ('outbound', 'resend', 'return')),
  provider TEXT NOT NULL,
  claim_key TEXT NOT NULL,                     -- idempotency key sent to the carrier (order code, code-R2, ...)
  provider_shipment_id TEXT,
  courier_code TEXT,
  courier_service TEXT,
  waybill TEXT,
  tracking_url TEXT,
  status TEXT NOT NULL DEFAULT 'booking',      -- contracts ShipmentStatus, plus 'needs_check' (carrier refused a duplicate)
  provider_status TEXT,
  currency TEXT NOT NULL DEFAULT 'IDR',
  price INTEGER,
  label_data TEXT,                             -- JSON LabelData cached for the print station
  label_printed_at TEXT,
  label_print_count INTEGER NOT NULL DEFAULT 0,
  raw TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (provider, provider_shipment_id)
);
CREATE INDEX IF NOT EXISTS idx_niaga_shipments_order ON niaga_shipments(order_id);
CREATE INDEX IF NOT EXISTS idx_niaga_shipments_status ON niaga_shipments(status);

CREATE TABLE IF NOT EXISTS niaga_tracking_events (
  id INTEGER PRIMARY KEY,
  shipment_id INTEGER NOT NULL REFERENCES niaga_shipments(id),
  status TEXT NOT NULL,
  provider_status TEXT,
  note TEXT,
  happened_at TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'webhook',      -- webhook|poll|admin
  dedupe_key TEXT UNIQUE
);
CREATE INDEX IF NOT EXISTS idx_niaga_tracking_shipment ON niaga_tracking_events(shipment_id, happened_at);

CREATE TABLE IF NOT EXISTS niaga_returns (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES niaga_orders(id),
  shipment_id INTEGER REFERENCES niaga_shipments(id),
  kind TEXT NOT NULL CHECK (kind IN ('return', 'failed_delivery')),
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_transit', 'received', 'resolved', 'cancelled')),
  resolution TEXT CHECK (resolution IN ('resend', 'refund', 'exchange', 'store_credit', 'none')),
  refund_amount INTEGER,
  restocked INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_niaga_returns_status ON niaga_returns(status, created_at);

-- Rates per (provider, destination, weight, value, couriers), 6 hours, to save carrier calls.
CREATE TABLE IF NOT EXISTS niaga_rate_cache (
  key TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
