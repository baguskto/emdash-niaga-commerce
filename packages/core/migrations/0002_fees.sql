-- Operator fee module (optional, off by default; FaRaQueen SUPERADMIN-FEE). A store operator bills the brand a fee
-- on the product value of every paid order plus the payment gateway fee, and owes the brand the rest. The tables
-- exist on every install so a paid order always records the rates it was paid under; only the admin pages are gated.

-- Fee rates, versioned. A new row starts at effective_from (never in the past, fee-store.ts), so it only applies to
-- payments after it; each paid order keeps the rates it was paid under in niaga_order_fees.
CREATE TABLE IF NOT EXISTS niaga_fee_rates (
  id INTEGER PRIMARY KEY,
  effective_from TEXT NOT NULL,                -- UTC instant
  operator_pct REAL NOT NULL CHECK (operator_pct >= 0 AND operator_pct <= 100),
  vat_enabled INTEGER NOT NULL DEFAULT 0 CHECK (vat_enabled IN (0, 1)),
  vat_pct REAL NOT NULL DEFAULT 11 CHECK (vat_pct >= 0 AND vat_pct <= 100),
  gateway_bearer TEXT NOT NULL DEFAULT 'brand' CHECK (gateway_bearer IN ('brand', 'operator')),
  gateway TEXT NOT NULL,                       -- JSON {qris|va|ewallet|card|other: {pct, flat}}, the estimate table
  note TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_niaga_fee_rates_effective ON niaga_fee_rates(effective_from);

-- Starting row: no operator fee, VAT off, the brand bears the gateway fee. Gateway estimates follow Mayar's published
-- invoice pricing (platform 1.5 % plus the channel fee, mayar.id/pricing, 30 Nov 2026). Change it on the Fees page.
INSERT INTO niaga_fee_rates (effective_from, operator_pct, vat_enabled, vat_pct, gateway_bearer, gateway, note, created_by, created_at)
  SELECT '2026-01-01T00:00:00.000Z', 0, 0, 11, 'brand',
    '{"qris":{"pct":2.2,"flat":0},"va":{"pct":1.5,"flat":4000},"ewallet":{"pct":3,"flat":0},"card":{"pct":4.1,"flat":2000},"other":{"pct":1.5,"flat":5000}}',
    'Starting rates: no operator fee, gateway fee borne by the brand.', 'migration', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE NOT EXISTS (SELECT 1 FROM niaga_fee_rates);

-- The rates each paid order was charged under. Written in the same batch that marks the order paid (orders.ts);
-- orders paid before a rate existed are filled in on first use (source 'backfill').
CREATE TABLE IF NOT EXISTS niaga_order_fees (
  order_id INTEGER PRIMARY KEY REFERENCES niaga_orders(id),
  rate_id INTEGER REFERENCES niaga_fee_rates(id),
  operator_pct REAL NOT NULL,
  vat_pct REAL NOT NULL,                       -- 0 when VAT was off
  gateway_bearer TEXT NOT NULL,
  gateway_method TEXT NOT NULL,                -- qris|va|ewallet|card|other
  gateway_pct REAL NOT NULL,
  gateway_flat INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('payment', 'backfill')),
  created_at TEXT NOT NULL
);

-- Fee statements. Lines, totals and the letterhead are a snapshot taken when the statement is issued; only the status
-- moves (draft -> sent -> paid, or void with a reason). A correction is a new statement with a new number.
CREATE TABLE IF NOT EXISTS niaga_fee_invoices (
  id INTEGER PRIMARY KEY,
  number TEXT UNIQUE NOT NULL,                 -- <prefix>-YYYYMM-NN, month of the period start (store time zone)
  issue_key TEXT UNIQUE NOT NULL,
  period_from TEXT NOT NULL,                   -- store-time-zone calendar days, inclusive
  period_to TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sent', 'paid', 'void')),
  settlement_mode TEXT NOT NULL CHECK (settlement_mode IN ('deduct', 'separate')),
  currency TEXT NOT NULL DEFAULT 'IDR',
  summary TEXT NOT NULL,                       -- JSON totals
  lines TEXT NOT NULL,                         -- JSON array of transaction lines
  letterhead TEXT NOT NULL,                    -- JSON operator identity and addressee
  notes TEXT,
  replaces_id INTEGER REFERENCES niaga_fee_invoices(id),
  void_reason TEXT,
  issued_by TEXT NOT NULL,
  issued_at TEXT NOT NULL,
  sent_at TEXT,
  paid_at TEXT,
  voided_at TEXT,
  voided_by TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_niaga_fee_invoices_period ON niaga_fee_invoices(period_from, period_to, status);

CREATE TRIGGER IF NOT EXISTS niaga_fee_invoices_no_delete BEFORE DELETE ON niaga_fee_invoices
BEGIN SELECT RAISE(ABORT, 'fee invoice is immutable'); END;

CREATE TRIGGER IF NOT EXISTS niaga_fee_invoices_snapshot_fixed BEFORE UPDATE OF number, issue_key, period_from, period_to,
  settlement_mode, currency, summary, lines, letterhead, notes, replaces_id, issued_by, issued_at ON niaga_fee_invoices
BEGIN SELECT RAISE(ABORT, 'fee invoice is immutable'); END;

CREATE TRIGGER IF NOT EXISTS niaga_fee_invoices_status_flow BEFORE UPDATE OF status ON niaga_fee_invoices
WHEN OLD.status = 'void'
  OR (NEW.status = 'void' AND length(trim(COALESCE(NEW.void_reason, ''))) < 5)
  OR (NEW.status = 'draft' AND OLD.status != 'draft')
  OR (NEW.status = 'sent' AND OLD.status NOT IN ('draft', 'sent'))
BEGIN SELECT RAISE(ABORT, 'fee invoice status change not allowed'); END;

CREATE TRIGGER IF NOT EXISTS niaga_fee_invoices_void_reason_fixed BEFORE UPDATE OF void_reason, voided_at, voided_by ON niaga_fee_invoices
WHEN OLD.status = 'void'
BEGIN SELECT RAISE(ABORT, 'fee invoice is immutable'); END;
