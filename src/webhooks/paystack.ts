// POST /webhooks/paystack: Paystack's event notifications. A convenience only: every tool still asks
// Paystack directly, so nothing breaks if an event is late, lost, repeated or never configured.
// No X-Tool-Key here; the x-paystack-signature header (HMAC-SHA512 of the raw body) proves the sender.
import type { OpenAPIHono } from "@hono/zod-openapi";
import { safeEqual } from "../auth";
import type { AppEnv } from "../config";
import { lagosDate } from "../dates";
import * as repo from "../invoices/repo";
import { metadataInvoiceId, nextStatus, toPayment } from "../invoices/service";
import { log } from "../log";
import type { TransactionData } from "../paystack/types";

export const WEBHOOK_PATH = "/webhooks/paystack";

type PaystackEvent = { event?: unknown; data?: Record<string, unknown> };

export function registerPaystackWebhook(app: OpenAPIHono<AppEnv>): void {
  app.post(WEBHOOK_PATH, async (c) => {
    // The signature covers the exact bytes Paystack sent, so read the raw body before parsing it.
    const raw = await c.req.text();
    const signature = c.req.header("x-paystack-signature") ?? "";
    if (!(await validSignature(raw, signature, c.get("config").paystackSecretKey))) {
      log("paystack_webhook", { outcome: "bad_signature" });
      return c.json({ ok: false }, 401);
    }

    let event: PaystackEvent;
    try {
      event = JSON.parse(raw) as PaystackEvent;
    } catch {
      log("paystack_webhook", { outcome: "bad_json" });
      return c.json({ ok: false }, 400);
    }

    const type = typeof event.event === "string" ? event.event : "";
    const outcome = await handle(c.env.DB, type, event.data ?? {});
    log("paystack_webhook", { type, outcome });
    // 200 for anything signed, even events we ignore, so Paystack doesn't keep retrying them.
    return c.json({ ok: true }, 200);
  });
}

async function handle(db: D1Database, type: string, data: Record<string, unknown>): Promise<string> {
  if (type === "charge.success") return chargeSuccess(db, data as unknown as TransactionData);
  if (type.startsWith("refund.")) return refundUpdate(db, type, data);
  return "ignored";
}

/** Records the payment and moves the invoice to paid (or paid_after_cancel). Safe to repeat. */
async function chargeSuccess(db: D1Database, tx: TransactionData): Promise<string> {
  if (tx.status !== "success" || typeof tx.reference !== "string") return "ignored";
  const invoice = (await repo.getInvoiceByReference(db, tx.reference)) ?? (await invoiceFromMetadata(db, tx.metadata));
  if (!invoice) return "unknown_invoice";

  await repo.recordPayment(db, toPayment(invoice.id, tx));
  const status = nextStatus(invoice, true, lagosDate());
  await repo.updateInvoiceStatus(db, invoice.id, status, tx.paid_at);
  return status;
}

async function invoiceFromMetadata(db: D1Database, metadata: unknown): Promise<repo.InvoiceRow | null> {
  const id = metadataInvoiceId(metadata);
  return id ? repo.getInvoice(db, id) : null;
}

/** refund.pending / processing / needs-attention / failed / processed: update our refunds row, matched by transaction. */
async function refundUpdate(db: D1Database, type: string, data: Record<string, unknown>): Promise<string> {
  const ref = typeof data.transaction_reference === "string" ? data.transaction_reference : null;
  const status = typeof data.status === "string" ? data.status : type.slice("refund.".length);
  if (!ref || !status) return "ignored";
  const refundId = typeof data.id === "number" || typeof data.id === "string" ? String(data.id) : null;
  return (await repo.applyRefundStatus(db, ref, status, refundId)) ? `refund_${status}` : "unknown_refund";
}

async function validSignature(raw: string, signature: string, secret: string): Promise<boolean> {
  if (!signature) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(raw)));
  const expected = [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
  return safeEqual(signature.trim().toLowerCase(), expected);
}
