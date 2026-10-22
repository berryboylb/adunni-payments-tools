import { createRoute, type OpenAPIHono, type z } from "@hono/zod-openapi";
import type { AppEnv } from "../config";
import { ToolError } from "../errors";
import * as repo from "../invoices/repo";
import { checkInvoice, metadataInvoiceId, requireInvoice, type CheckResult, type Deps } from "../invoices/service";
import { log } from "../log";
import { formatNaira, moneyView, nairaToKobo } from "../money";
import type { PaystackClient } from "../paystack/client";
import type { RefundData, TransactionData } from "../paystack/types";
import { runTool } from "./runTool";
import { RefundDuplicateInput, RefundDuplicateOutput } from "./schemas";

const UNCONFIRMED = "unconfirmed";
const UNCONFIRMED_MESSAGE = "I couldn't confirm the refund went through. I'll check before trying again.";
/** A reservation with no Paystack answer this old belongs to a call that died mid-way; treat it as unconfirmed. */
const STALE_RESERVATION_MS = 2 * 60 * 1000;
const REFUND_PAGE_SIZE = 100;
const MAX_REFUND_PAGES = 5;

const route = createRoute({
  method: "post",
  path: "/tools/refund_duplicate",
  operationId: "refund_duplicate",
  summary: "Refund a duplicate Paystack payment in full",
  description:
    "Use only when check_payment reports paid_twice and Adunni wants the extra payment returned. Give the invoice_id and the " +
    "transaction_reference of the payment to refund (from check_payment). Always refunds that payment's full amount. " +
    "Call with owner_confirmed false first: the reply says exactly what to confirm with Adunni. Call again with " +
    "owner_confirmed true only after she says yes. Safe to repeat: a payment is never refunded twice.",
  security: [{ ToolKey: [] }],
  request: { body: { required: true, content: { "application/json": { schema: RefundDuplicateInput } } } },
  responses: {
    200: { description: "ok:true with the refund, or ok:false with an error.", content: { "application/json": { schema: RefundDuplicateOutput } } },
    401: { description: "Missing or wrong X-Tool-Key." },
  },
});

export function registerRefundDuplicate(app: OpenAPIHono<AppEnv>): void {
  app.openapi(route, (c) => runTool(c, "refund_duplicate", (deps) => refundDuplicate(deps, c.req.valid("json"))));
}

export async function refundDuplicate(deps: Deps, input: z.infer<typeof RefundDuplicateInput>) {
  const invoice = await requireInvoice(deps.db, input.invoice_id);
  const ref = input.transaction_reference;
  const who = invoice.customer_name;

  // Idempotency comes first: after a refund Paystack shows the payment as reversed, so the
  // guards below would refuse a retry. A repeat call is answered from our record instead.
  const existing = await repo.getRefund(deps.db, ref);
  if (existing) {
    if (existing.invoice_id !== invoice.id) throw notThisInvoice(ref, invoice.id);
    // Adunni already approved this refund; we only need to find out whether it happened.
    if (isUnconfirmed(existing)) return resolveUnconfirmed(deps, existing, who);
    return alreadyRefunded(existing, who);
  }

  // Guard: Paystack itself (not our DB) says this reference is a successful payment for this invoice.
  const tx = await deps.paystack.verify(ref);
  if (tx.status !== "success" || !belongsTo(tx, invoice)) throw notThisInvoice(ref, invoice.id);
  const amountKobo = tx.amount;
  const amount = formatNaira(amountKobo);

  // Guard: Paystack confirms at least one OTHER payment that has not been refunded, so the customer stays paid.
  const check = await checkInvoice(deps, invoice, { findExtras: true });
  if (otherPayments(check, ref).length === 0) throw notADuplicate(check, ref);

  const limitKobo = nairaToKobo(deps.config.refundLimitNaira);
  if (amountKobo > limitKobo) {
    throw new ToolError("OVER_REFUND_LIMIT",
      `This refund of ${amount} is over the ${formatNaira(limitKobo)} limit for automatic refunds, so hand it over to a person.`);
  }

  if (!input.owner_confirmed) {
    throw new ToolError("NEEDS_APPROVAL",
      `Ask Adunni to confirm she wants to refund ${amount} to ${who} for the duplicate payment ${ref} on ${invoice.id}, ` +
      `then call again with owner_confirmed true.`);
  }

  // Only one call per payment can get past this insert (UNIQUE transaction_reference).
  const reserved = await repo.reserveRefund(deps.db, {
    invoice_id: invoice.id,
    transaction_reference: ref,
    amount_kobo: amountKobo,
    created_at: new Date().toISOString(),
  });
  if (!reserved) return alreadyRefunded((await repo.getRefund(deps.db, ref))!, who);

  // Re-check now our reservation is in place: if the other payment was refunded concurrently, stop.
  const remaining = await repo.listSuccessfulPayments(deps.db, invoice.id);
  if (!remaining.some((p) => check.confirmedReferences.has(p.paystack_reference))) {
    await repo.releaseRefund(deps.db, ref);
    throw notADuplicate(check, ref);
  }

  return submitRefund(deps, { invoiceId: invoice.id, ref, amountKobo, who });
}

type RefundJob = { invoiceId: string; ref: string; amountKobo: number; who: string };

/** POST /refund once. A 4xx means "no refund": release the row. No answer means "maybe": keep it as unconfirmed. */
async function submitRefund(deps: Deps, job: RefundJob) {
  let refund: RefundData;
  try {
    refund = await deps.paystack.refund(job.ref);
  } catch (err) {
    if (err instanceof ToolError && err.code === "PAYSTACK_REJECTED") {
      await repo.releaseRefund(deps.db, job.ref);
      throw err;
    }
    await repo.markRefundUnconfirmed(deps.db, job.ref);
    log("refund_unconfirmed", { invoice_id: job.invoiceId, reference: job.ref });
    if (err instanceof ToolError) throw new ToolError("PAYSTACK_UNAVAILABLE", UNCONFIRMED_MESSAGE);
    throw err;
  }
  return saveRefund(deps, job, refund);
}

/** A refund whose outcome we never heard: ask Paystack whether it exists before sending it again. */
async function resolveUnconfirmed(deps: Deps, row: repo.RefundRow, who: string) {
  const job = { invoiceId: row.invoice_id, ref: row.transaction_reference, amountKobo: row.amount_kobo, who };
  let found: RefundData | null | "unknown";
  try {
    found = await findPaystackRefund(deps.paystack, row.transaction_reference, row.created_at);
  } catch (err) {
    if (err instanceof ToolError) throw new ToolError("PAYSTACK_UNAVAILABLE", UNCONFIRMED_MESSAGE);
    throw err;
  }
  if (found === "unknown") throw new ToolError("PAYSTACK_UNAVAILABLE", UNCONFIRMED_MESSAGE);
  if (found) return saveRefund(deps, job, found);
  log("refund_retry", { invoice_id: row.invoice_id, reference: row.transaction_reference });
  return submitRefund(deps, job);
}

/**
 * Finds Paystack's refund of `ref`, if any. Returns "unknown" if it might be on a page we didn't read,
 * so a missing match never leads to a second refund by mistake.
 */
async function findPaystackRefund(paystack: PaystackClient, ref: string, reservedAt: string): Promise<RefundData | null | "unknown"> {
  // Start an hour before our reservation, in case our clock and Paystack's disagree.
  const from = new Date(Date.parse(reservedAt) - 60 * 60 * 1000).toISOString();
  for (let page = 1; page <= MAX_REFUND_PAGES; page++) {
    const items = await paystack.listRefunds(from, page, REFUND_PAGE_SIZE);
    const match = items.find((r) => r.transaction_reference === ref);
    if (match) return match;
    if (items.length < REFUND_PAGE_SIZE) return null;
  }
  return "unknown";
}

async function saveRefund(deps: Deps, job: RefundJob, refund: RefundData) {
  const refundId = String(refund.id);
  await repo.completeRefund(deps.db, job.ref, refundId, refund.status);
  log("refund_created", { invoice_id: job.invoiceId, reference: job.ref, refund_id: refundId, status: refund.status });
  return {
    refund_id: refundId,
    ...moneyView(job.amountKobo),
    status: refund.status,
    message_for_owner: statusMessage(refund.status, formatNaira(job.amountKobo), job.who, job.invoiceId),
  };
}

function isUnconfirmed(row: repo.RefundRow): boolean {
  if (row.status === UNCONFIRMED) return true;
  return row.paystack_refund_id === null && Date.now() - Date.parse(row.created_at) > STALE_RESERVATION_MS;
}

function belongsTo(tx: TransactionData, invoice: repo.InvoiceRow): boolean {
  return tx.reference === invoice.paystack_reference || metadataInvoiceId(tx.metadata) === invoice.id;
}

/** Payments Paystack confirmed in this call, other than the one to refund. */
function otherPayments(check: CheckResult, ref: string): repo.PaymentRow[] {
  return check.payments.filter((p) => p.paystack_reference !== ref && check.confirmedReferences.has(p.paystack_reference));
}

function notThisInvoice(ref: string, invoiceId: string): ToolError {
  return new ToolError("NOT_FOUND", `Paystack has no successful payment ${ref} for ${invoiceId}; use a reference from check_payment.`);
}

function notADuplicate(check: CheckResult, ref: string): ToolError {
  // If the search for other payments failed we don't know, so don't claim there is no duplicate.
  if (!check.duplicateCheckComplete) {
    return new ToolError("PAYSTACK_UNAVAILABLE", "I couldn't confirm the invoice's other payment with Paystack, so nothing was refunded; try again in a minute.");
  }
  return new ToolError("NOT_A_DUPLICATE",
    `${ref} is the only payment for ${check.invoice.id} that hasn't been refunded, so it is not a duplicate; nothing was refunded.`);
}

function alreadyRefunded(row: repo.RefundRow, who: string) {
  const amount = formatNaira(row.amount_kobo);
  const message = row.paystack_refund_id
    ? `Payment ${row.transaction_reference} on ${row.invoice_id} was already refunded (${amount} to ${who}, status ${row.status}); no new refund was made.`
    : `A refund of ${amount} for payment ${row.transaction_reference} on ${row.invoice_id} is already being started; no new refund was made.`;
  return { refund_id: row.paystack_refund_id, ...moneyView(row.amount_kobo), status: row.status, message_for_owner: message };
}

function statusMessage(status: string, amount: string, who: string, invoiceId: string): string {
  if (status === "processed") return `Paystack has refunded ${amount} to ${who} for the duplicate payment on ${invoiceId}.`;
  if (status === "pending" || status === "processing") {
    return `Paystack has accepted a refund of ${amount} to ${who} for the duplicate payment on ${invoiceId}; it is being processed.`;
  }
  if (status === "failed") return `Paystack could not refund ${amount} to ${who} for ${invoiceId}, so nothing was refunded; please hand this over to a person.`;
  return `Paystack says the ${amount} refund to ${who} for ${invoiceId} needs attention; please hand this over to a person to check the Paystack dashboard.`;
}
