// Business logic shared by tools: finding invoices, refreshing status from Paystack,
// and spotting extra successful payments (duplicates).
import type { Config } from "../config";
import { lagosDate } from "../dates";
import { ToolError } from "../errors";
import { log } from "../log";
import type { PaystackClient } from "../paystack/client";
import type { TransactionData } from "../paystack/types";
import * as repo from "./repo";
import type { InvoiceRow, InvoiceStatus, PaymentRow } from "./repo";

export type Deps = { db: D1Database; paystack: PaystackClient; config: Config };

/** Accepts "INV-003", "inv 3", "3" -> "INV-003". */
export function normalizeInvoiceId(raw: string): string | null {
  const m = /^\s*(?:inv[\s-]*)?0*(\d{1,6})\s*$/i.exec(raw);
  return m ? repo.formatInvoiceId(Number(m[1])) : null;
}

export async function requireInvoice(db: D1Database, rawId: string): Promise<InvoiceRow> {
  const id = normalizeInvoiceId(rawId);
  if (!id) throw new ToolError("VALIDATION", `"${rawId}" is not an invoice number; they look like INV-001.`);
  const invoice = await repo.getInvoice(db, id);
  if (!invoice) throw new ToolError("NOT_FOUND", `There is no invoice ${id}.`);
  return invoice;
}

/** Status the stored invoice should have, given whether any successful payment is known. */
export function nextStatus(inv: InvoiceRow, hasSuccess: boolean, today: string): InvoiceStatus {
  if (hasSuccess) {
    if (inv.status === "cancelled" || inv.status === "paid_after_cancel") return "paid_after_cancel";
    if (inv.status === "refunded_partial") return "refunded_partial";
    return "paid";
  }
  if (inv.status === "open" || inv.status === "overdue") return inv.due_date < today ? "overdue" : "open";
  return inv.status;
}

export type CheckResult = {
  invoice: InvoiceRow;
  transaction: TransactionData;
  payments: PaymentRow[];
  /** False if the search for extra payments could not run; the verify result still stands. */
  duplicateCheckComplete: boolean;
  /** References Paystack reported as successful during this call, as opposed to only remembered in D1. */
  confirmedReferences: Set<string>;
};

/**
 * Confirms an invoice with Paystack and saves what it finds. Never relies on the webhook.
 * With findExtras, also looks for other successful payments tagged with this invoice id.
 */
export async function checkInvoice(deps: Deps, inv: InvoiceRow, opts: { findExtras: boolean }): Promise<CheckResult> {
  const confirmedReferences = new Set<string>();
  const tx = await deps.paystack.verify(inv.paystack_reference);
  if (tx.status === "success") {
    await repo.recordPayment(deps.db, toPayment(inv.id, tx));
    confirmedReferences.add(tx.reference);
  }

  let duplicateCheckComplete = !opts.findExtras;
  if (opts.findExtras) duplicateCheckComplete = await recordExtraPayments(deps, inv, tx.customer.id, confirmedReferences);

  const payments = await repo.listSuccessfulPayments(deps.db, inv.id);
  const status = nextStatus(inv, payments.length > 0, lagosDate());
  const paidAt = payments[0]?.paid_at ?? null;
  let invoice = inv;
  if (status !== inv.status || (paidAt && !inv.paid_at)) {
    await repo.updateInvoiceStatus(deps.db, inv.id, status, paidAt);
    invoice = { ...inv, status, paid_at: inv.paid_at ?? paidAt };
    log("invoice_status", { invoice_id: inv.id, from: inv.status, to: status });
  }
  return { invoice, transaction: tx, payments, duplicateCheckComplete, confirmedReferences };
}

async function recordExtraPayments(deps: Deps, inv: InvoiceRow, customerId: number, confirmed: Set<string>): Promise<boolean> {
  try {
    const txs = await deps.paystack.listSuccessful(customerId, inv.created_at);
    for (const tx of txs) {
      if (tx.status === "success" && metadataInvoiceId(tx.metadata) === inv.id) {
        await repo.recordPayment(deps.db, toPayment(inv.id, tx));
        confirmed.add(tx.reference);
      }
    }
    return true;
  } catch (err) {
    if (!(err instanceof ToolError)) throw err;
    log("duplicate_check_skipped", { invoice_id: inv.id, code: err.code });
    return false;
  }
}

/** Reads metadata.invoice_id whether Paystack returns metadata as an object or a JSON string. */
export function metadataInvoiceId(metadata: unknown): string | null {
  let m = metadata;
  if (typeof m === "string") {
    try {
      m = JSON.parse(m);
    } catch {
      return null;
    }
  }
  if (m && typeof m === "object" && "invoice_id" in m) {
    const id = (m as { invoice_id: unknown }).invoice_id;
    return typeof id === "string" ? id : null;
  }
  return null;
}

export function toPayment(invoiceId: string, tx: TransactionData): PaymentRow {
  return {
    paystack_reference: tx.reference,
    invoice_id: invoiceId,
    amount_kobo: tx.amount,
    status: tx.status,
    paid_at: tx.paid_at,
    channel: tx.channel,
  };
}
