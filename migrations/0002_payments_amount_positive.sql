-- payments.amount_kobo must be > 0, like invoices and refunds (0001 allowed 0).
-- SQLite can't change a CHECK in place, so the table is rebuilt and the rows copied.
-- A row with 0 kobo would make the copy fail; none can exist, since only successful
-- Paystack charges are recorded. Nothing references payments, so dropping it is safe.

CREATE TABLE payments_new (
  paystack_reference TEXT PRIMARY KEY,
  invoice_id         TEXT NOT NULL REFERENCES invoices (id),
  amount_kobo        INTEGER NOT NULL CHECK (amount_kobo > 0),
  status             TEXT NOT NULL,
  paid_at            TEXT,
  channel            TEXT
);

INSERT INTO payments_new (paystack_reference, invoice_id, amount_kobo, status, paid_at, channel)
  SELECT paystack_reference, invoice_id, amount_kobo, status, paid_at, channel FROM payments;

DROP TABLE payments;
ALTER TABLE payments_new RENAME TO payments;
CREATE INDEX idx_payments_invoice ON payments (invoice_id);
