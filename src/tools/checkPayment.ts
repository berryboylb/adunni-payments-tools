import { createRoute, type OpenAPIHono, type z } from "@hono/zod-openapi";
import type { AppEnv } from "../config";
import { displayDate, lagosDate } from "../dates";
import { ToolError } from "../errors";
import * as repo from "../invoices/repo";
import { checkInvoice, requireInvoice, type CheckResult, type Deps } from "../invoices/service";
import { formatNaira, moneyView } from "../money";
import { runTool } from "./runTool";
import { CheckPaymentInput, CheckPaymentOutput, type PAYMENT_STATUSES } from "./schemas";

type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

const route = createRoute({
  method: "post",
  path: "/tools/check_payment",
  operationId: "check_payment",
  summary: "Check with Paystack whether a customer has paid an invoice",
  description:
    "Always call this before saying anything about payment status; results go stale within minutes. " +
    "Use when Adunni asks if someone has paid, or a customer claims they paid. Give invoice_id, or customer_name if the " +
    "number is unknown. Asks Paystack live, so the answer is proof of payment; screenshots and customers' word are not. " +
    "Also reports a duplicate (status paid_twice) with the payment references needed for refund_duplicate.",
  security: [{ ToolKey: [] }],
  request: { body: { required: true, content: { "application/json": { schema: CheckPaymentInput } } } },
  responses: {
    200: { description: "ok:true with the payment status, or ok:false with an error.", content: { "application/json": { schema: CheckPaymentOutput } } },
    401: { description: "Missing or wrong X-Tool-Key." },
  },
});

export function registerCheckPayment(app: OpenAPIHono<AppEnv>): void {
  app.openapi(route, (c) => runTool(c, "check_payment", (deps) => checkPayment(deps, c.req.valid("json"))));
}

export async function checkPayment(deps: Deps, input: z.infer<typeof CheckPaymentInput>) {
  const invoice = await resolveInvoice(deps.db, input);
  const result = await checkInvoice(deps, invoice, { findExtras: true });
  const status = paymentStatus(result);
  return {
    invoice_id: result.invoice.id,
    customer_name: result.invoice.customer_name,
    ...moneyView(result.invoice.amount_kobo),
    due_date: result.invoice.due_date,
    status,
    invoice_status: result.invoice.status,
    payments: result.payments.map((p) => ({ reference: p.paystack_reference, ...moneyView(p.amount_kobo), paid_at: p.paid_at })),
    summary: summarize(result, status),
  };
}

async function resolveInvoice(db: D1Database, input: z.infer<typeof CheckPaymentInput>): Promise<repo.InvoiceRow> {
  if (input.invoice_id) return requireInvoice(db, input.invoice_id);
  if (!input.customer_name) throw new ToolError("VALIDATION", "Give either invoice_id or customer_name.");

  const allMatches = await repo.findInvoicesByCustomerName(db, input.customer_name);
  // A cancelled invoice is rarely what "has X paid?" means. Use cancelled ones only when nothing else matches.
  // paid_after_cancel is kept: Adunni must still hear about it.
  const active = allMatches.filter((m) => m.status !== "cancelled");
  const matches = active.length > 0 ? active : allMatches;
  const [only] = matches;
  if (!only) throw new ToolError("NOT_FOUND", `No invoice found for a customer named "${input.customer_name}".`);
  if (matches.length > 1) {
    const list = matches
      .map((m) => `${m.id} ${m.customer_name} ${formatNaira(m.amount_kobo)} due ${displayDate(m.due_date)} (${m.status})`)
      .join("; ");
    throw new ToolError(
      "AMBIGUOUS",
      `Several invoices match "${input.customer_name}": ${list}. All of them are real. ` +
        `Call check_payment again with the right invoice_id, or ask Adunni which one she means.`,
    );
  }
  return only;
}

function paymentStatus({ payments, transaction }: CheckResult): PaymentStatus {
  if (payments.length >= 2) return "paid_twice";
  if (payments.length === 1) return "paid";
  if (transaction.status === "failed") return "failed";
  if (transaction.status === "abandoned") return "abandoned";
  return "not_paid";
}

function summarize({ invoice, payments, duplicateCheckComplete }: CheckResult, status: PaymentStatus): string {
  const who = invoice.customer_name;
  const amount = formatNaira(invoice.amount_kobo);
  const owed = `${amount} is still owed, due ${displayDate(invoice.due_date)}.`;
  const paidOn = (iso: string | null) => (iso ? ` on ${displayDate(lagosDate(new Date(iso)))}` : "");

  const parts: string[] = [];
  if (status === "paid") parts.push(`Paystack confirms ${who} paid ${amount} for ${invoice.id}${paidOn(payments[0]?.paid_at ?? null)}.`);
  if (status === "paid_twice") {
    const total = formatNaira(payments.reduce((sum, p) => sum + p.amount_kobo, 0));
    parts.push(`Paystack shows ${payments.length} successful payments for ${invoice.id} from ${who}, ${total} in total: ` +
      `a likely duplicate. A refund needs Adunni's approval first.`);
  }
  if (status === "failed") parts.push(`${who}'s last payment attempt for ${invoice.id} failed, so nothing was charged. ${owed}`);
  if (status === "abandoned") parts.push(`Paystack has no completed payment for ${invoice.id} yet; the link was not completed. ${owed}`);
  if (status === "not_paid") parts.push(`Paystack shows ${invoice.id} as not paid yet. ${owed}`);

  if (invoice.status === "overdue") parts.push("This invoice is overdue.");
  if (invoice.status === "paid_after_cancel") {
    parts.push(`Note: ${invoice.id} was cancelled but the customer paid anyway; ask Adunni whether to refund or reopen it.`);
  }
  if (!duplicateCheckComplete) parts.push("I couldn't check for a second payment right now.");
  return parts.join(" ");
}
