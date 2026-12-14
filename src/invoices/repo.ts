// All D1 SQL lives here. Plain statements, no ORM. Money columns are kobo.

export type InvoiceStatus = "open" | "paid" | "overdue" | "refunded_partial" | "cancelled" | "paid_after_cancel";

export type InvoiceRow = {
  id: string;
  customer_name: string;
  customer_email: string;
  amount_kobo: number;
  description: string;
  due_date: string;
  status: InvoiceStatus;
  cancelled_at: string | null;
  cancel_reason: string | null;
  paystack_reference: string;
  payment_url: string | null;
  created_at: string;
  paid_at: string | null;
};

export type NewInvoice = Pick<
  InvoiceRow,
  "id" | "customer_name" | "customer_email" | "amount_kobo" | "description" | "due_date" | "paystack_reference" | "created_at"
>;

export type PaymentRow = {
  paystack_reference: string;
  invoice_id: string;
  amount_kobo: number;
  status: string;
  paid_at: string | null;
  channel: string | null;
};

export function formatInvoiceId(n: number): string {
  return `INV-${String(n).padStart(3, "0")}`;
}

export async function nextInvoiceId(db: D1Database): Promise<string> {
  const row = await db.prepare("SELECT MAX(CAST(SUBSTR(id, 5) AS INTEGER)) AS n FROM invoices").first<{ n: number | null }>();
  return formatInvoiceId((row?.n ?? 0) + 1);
}

/** Returns false if the id (or reference) is already taken. */
export async function insertInvoice(db: D1Database, inv: NewInvoice): Promise<boolean> {
  const res = await db
    .prepare(
      `INSERT INTO invoices (id, customer_name, customer_email, amount_kobo, description, due_date, paystack_reference, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
    )
    .bind(inv.id, inv.customer_name, inv.customer_email, inv.amount_kobo, inv.description, inv.due_date, inv.paystack_reference, inv.created_at)
    .run();
  return res.meta.changes === 1;
}

export async function setPaymentUrl(db: D1Database, id: string, url: string): Promise<void> {
  await db.prepare("UPDATE invoices SET payment_url = ? WHERE id = ?").bind(url, id).run();
}

/** Removes a reserved invoice whose payment link was never created, so it was never shared. */
export async function deleteUnsentInvoice(db: D1Database, id: string): Promise<void> {
  await db.prepare("DELETE FROM invoices WHERE id = ? AND payment_url IS NULL").bind(id).run();
}

export async function getInvoice(db: D1Database, id: string): Promise<InvoiceRow | null> {
  return db.prepare("SELECT * FROM invoices WHERE id = ?").bind(id).first<InvoiceRow>();
}

export async function getInvoiceByReference(db: D1Database, paystackReference: string): Promise<InvoiceRow | null> {
  return db.prepare("SELECT * FROM invoices WHERE paystack_reference = ?").bind(paystackReference).first<InvoiceRow>();
}

/** Case-insensitive substring match on customer name, newest first. */
export async function findInvoicesByCustomerName(db: D1Database, name: string): Promise<InvoiceRow[]> {
  const pattern = `%${name.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
  const { results } = await db
    .prepare("SELECT * FROM invoices WHERE customer_name LIKE ? ESCAPE '\\' ORDER BY created_at DESC LIMIT 10")
    .bind(pattern)
    .all<InvoiceRow>();
  return results;
}

/** Invoices that are not cancelled, for the same email (any case) and amount, created at or after `since`. Newest first. */
export async function findSimilarInvoices(db: D1Database, email: string, amountKobo: number, since: string): Promise<InvoiceRow[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM invoices
       WHERE LOWER(customer_email) = LOWER(?) AND amount_kobo = ? AND status != 'cancelled' AND created_at >= ?
       ORDER BY created_at DESC LIMIT 5`,
    )
    .bind(email, amountKobo, since)
    .all<InvoiceRow>();
  return results;
}

/** Invoices with one of the given statuses (all invoices if none given), soonest due first. */
export async function listInvoices(db: D1Database, statuses?: readonly InvoiceStatus[]): Promise<InvoiceRow[]> {
  const where = statuses ? `WHERE status IN (${statuses.map(() => "?").join(", ")})` : "";
  const { results } = await db
    .prepare(`SELECT * FROM invoices ${where} ORDER BY due_date, id`)
    .bind(...(statuses ?? []))
    .all<InvoiceRow>();
  return results;
}

/** Sets status; paid_at is only filled the first time it is known. */
export async function updateInvoiceStatus(db: D1Database, id: string, status: InvoiceStatus, paidAt: string | null): Promise<void> {
  await db
    .prepare("UPDATE invoices SET status = ?, paid_at = COALESCE(paid_at, ?) WHERE id = ?")
    .bind(status, paidAt, id)
    .run();
}

/**
 * Marks an unpaid invoice cancelled; the row is kept. Returns false if it was no longer open/overdue
 * (e.g. a payment was recorded meanwhile), so a paid status is never overwritten.
 */
export async function cancelInvoice(db: D1Database, id: string, reason: string, cancelledAt: string): Promise<boolean> {
  const res = await db
    .prepare("UPDATE invoices SET status = 'cancelled', cancelled_at = ?, cancel_reason = ? WHERE id = ? AND status IN ('open', 'overdue')")
    .bind(cancelledAt, reason, id)
    .run();
  return res.meta.changes === 1;
}

/** Insert or refresh one Paystack transaction for an invoice. */
export async function recordPayment(db: D1Database, p: PaymentRow): Promise<void> {
  await db
    .prepare(
      `INSERT INTO payments (paystack_reference, invoice_id, amount_kobo, status, paid_at, channel)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (paystack_reference) DO UPDATE SET
         amount_kobo = excluded.amount_kobo, status = excluded.status,
         paid_at = excluded.paid_at, channel = excluded.channel`,
    )
    .bind(p.paystack_reference, p.invoice_id, p.amount_kobo, p.status, p.paid_at, p.channel)
    .run();
}

/** Successful payments that are still with Adunni: refunded (or being refunded) ones are left out. */
export async function listSuccessfulPayments(db: D1Database, invoiceId: string): Promise<PaymentRow[]> {
  const { results } = await db
    .prepare(
      `SELECT p.* FROM payments p
       WHERE p.invoice_id = ? AND p.status = 'success'
         AND NOT EXISTS (SELECT 1 FROM refunds r WHERE r.transaction_reference = p.paystack_reference AND r.status != 'failed')
       ORDER BY p.paid_at`,
    )
    .bind(invoiceId)
    .all<PaymentRow>();
  return results;
}

export async function countReminders(db: D1Database, invoiceId: string): Promise<number> {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM reminders WHERE invoice_id = ?").bind(invoiceId).first<{ n: number }>();
  return row?.n ?? 0;
}

export async function insertReminder(db: D1Database, invoiceId: string, createdAt: string): Promise<void> {
  await db.prepare("INSERT INTO reminders (invoice_id, created_at) VALUES (?, ?)").bind(invoiceId, createdAt).run();
}

export type RefundRow = {
  id: number;
  invoice_id: string;
  transaction_reference: string;
  amount_kobo: number;
  paystack_refund_id: string | null;
  status: string;
  created_at: string;
};

export async function getRefund(db: D1Database, transactionReference: string): Promise<RefundRow | null> {
  return db.prepare("SELECT * FROM refunds WHERE transaction_reference = ?").bind(transactionReference).first<RefundRow>();
}

/**
 * Claims the single refund allowed per transaction, before Paystack is called.
 * Returns false if a row already exists (the UNIQUE constraint decides, so two calls can't both win).
 */
export async function reserveRefund(
  db: D1Database,
  r: Pick<RefundRow, "invoice_id" | "transaction_reference" | "amount_kobo" | "created_at">,
): Promise<boolean> {
  const res = await db
    .prepare(
      `INSERT INTO refunds (invoice_id, transaction_reference, amount_kobo, status, created_at)
       VALUES (?, ?, ?, 'pending', ?) ON CONFLICT DO NOTHING`,
    )
    .bind(r.invoice_id, r.transaction_reference, r.amount_kobo, r.created_at)
    .run();
  return res.meta.changes === 1;
}

export async function completeRefund(db: D1Database, transactionReference: string, paystackRefundId: string, status: string): Promise<void> {
  await db
    .prepare("UPDATE refunds SET paystack_refund_id = ?, status = ? WHERE transaction_reference = ?")
    .bind(paystackRefundId, status, transactionReference)
    .run();
}

/** Marks a refund whose POST got no answer (timeout, network error, 5xx): it may or may not exist at Paystack. */
export async function markRefundUnconfirmed(db: D1Database, transactionReference: string): Promise<void> {
  await db
    .prepare("UPDATE refunds SET status = 'unconfirmed' WHERE transaction_reference = ? AND paystack_refund_id IS NULL")
    .bind(transactionReference)
    .run();
}

/**
 * Applies a refund status from Paystack (webhook). Fills in the refund id if we never heard it
 * (an "unconfirmed" row). A late non-final event never overwrites processed or failed.
 * Returns false if we have no refund for that transaction.
 */
export async function applyRefundStatus(
  db: D1Database,
  transactionReference: string,
  status: string,
  paystackRefundId: string | null,
): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE refunds SET status = ?, paystack_refund_id = COALESCE(paystack_refund_id, ?)
       WHERE transaction_reference = ? AND (? IN ('processed', 'failed') OR status NOT IN ('processed', 'failed'))`,
    )
    .bind(status, paystackRefundId, transactionReference, status)
    .run();
  if (res.meta.changes === 1) return true;
  return (await getRefund(db, transactionReference)) !== null;
}

/** Drops a reservation Paystack definitely rejected (4xx), so the refund can be asked for again. */
export async function releaseRefund(db: D1Database, transactionReference: string): Promise<void> {
  await db.prepare("DELETE FROM refunds WHERE transaction_reference = ? AND paystack_refund_id IS NULL").bind(transactionReference).run();
}
