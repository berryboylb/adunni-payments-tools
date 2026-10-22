-- Initial schema. All money columns are integer kobo.
-- Timestamps are ISO-8601 UTC strings; due_date is YYYY-MM-DD.

CREATE TABLE invoices (
  id                 TEXT PRIMARY KEY,                -- INV-001
  customer_name      TEXT NOT NULL,
  customer_email     TEXT NOT NULL,
  amount_kobo        INTEGER NOT NULL CHECK (amount_kobo > 0),
  description        TEXT NOT NULL,
  due_date           TEXT NOT NULL,
  status             TEXT NOT NULL DEFAULT 'open' CHECK (status IN
                       ('open', 'paid', 'overdue', 'refunded_partial', 'cancelled', 'paid_after_cancel')),
  cancelled_at       TEXT,
  cancel_reason      TEXT,
  paystack_reference TEXT NOT NULL UNIQUE,            -- one reference per invoice
  payment_url        TEXT,
  created_at         TEXT NOT NULL,
  paid_at            TEXT
);

CREATE INDEX idx_invoices_status ON invoices (status);
CREATE INDEX idx_invoices_customer_name ON invoices (customer_name COLLATE NOCASE);

-- One row per successful Paystack transaction found for an invoice.
-- Two rows for one invoice = a duplicate payment.
CREATE TABLE payments (
  paystack_reference TEXT PRIMARY KEY,
  invoice_id         TEXT NOT NULL REFERENCES invoices (id),
  amount_kobo        INTEGER NOT NULL CHECK (amount_kobo >= 0),
  status             TEXT NOT NULL,
  paid_at            TEXT,
  channel            TEXT
);

CREATE INDEX idx_payments_invoice ON payments (invoice_id);

CREATE TABLE refunds (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id            TEXT NOT NULL REFERENCES invoices (id),
  transaction_reference TEXT NOT NULL UNIQUE,         -- idempotency: one refund per transaction
  amount_kobo           INTEGER NOT NULL CHECK (amount_kobo > 0),
  paystack_refund_id    TEXT,
  status                TEXT NOT NULL,                -- Paystack: pending | processing | needs-attention | failed | processed; ours: unconfirmed
  created_at            TEXT NOT NULL
);

CREATE INDEX idx_refunds_invoice ON refunds (invoice_id);

CREATE TABLE reminders (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id TEXT NOT NULL REFERENCES invoices (id),
  created_at TEXT NOT NULL
);

CREATE INDEX idx_reminders_invoice ON reminders (invoice_id);
