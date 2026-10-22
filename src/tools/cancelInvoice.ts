import { createRoute, type OpenAPIHono, type z } from "@hono/zod-openapi";
import type { AppEnv } from "../config";
import { displayDate } from "../dates";
import { ToolError } from "../errors";
import * as repo from "../invoices/repo";
import { checkInvoice, requireInvoice, type Deps } from "../invoices/service";
import { log } from "../log";
import { formatNaira, moneyView } from "../money";
import { runTool } from "./runTool";
import { CancelInvoiceInput, CancelInvoiceOutput } from "./schemas";

const route = createRoute({
  method: "post",
  path: "/tools/cancel_invoice",
  operationId: "cancel_invoice",
  summary: "Cancel an unpaid invoice",
  description:
    "Use when Adunni wants to call off an invoice that hasn't been paid (job cancelled, wrong details, re-issuing). " +
    "Checks with Paystack first; a paid invoice can't be cancelled. Call with owner_confirmed false first: the reply says " +
    "exactly what to confirm with Adunni. Call again with owner_confirmed true only after she says yes. The invoice is " +
    "kept on record as cancelled, never deleted.",
  security: [{ ToolKey: [] }],
  request: { body: { required: true, content: { "application/json": { schema: CancelInvoiceInput } } } },
  responses: {
    200: { description: "ok:true with the cancelled invoice, or ok:false with an error.", content: { "application/json": { schema: CancelInvoiceOutput } } },
    401: { description: "Missing or wrong X-Tool-Key." },
  },
});

export function registerCancelInvoice(app: OpenAPIHono<AppEnv>): void {
  app.openapi(route, (c) => runTool(c, "cancel_invoice", (deps) => cancelInvoice(deps, c.req.valid("json"))));
}

export async function cancelInvoice(deps: Deps, input: z.infer<typeof CancelInvoiceInput>) {
  const stored = await requireInvoice(deps.db, input.invoice_id);
  const who = stored.customer_name;

  if (stored.status === "cancelled" || stored.status === "paid_after_cancel") {
    throw new ToolError("ALREADY_CANCELLED", `${stored.id} for ${who} was already cancelled${stored.cancelled_at ? ` on ${displayDate(stored.cancelled_at.slice(0, 10))}` : ""}.`);
  }

  // Ask Paystack, not our records: the customer may have paid since we last looked.
  let invoice;
  try {
    ({ invoice } = await checkInvoice(deps, stored, { findExtras: false }));
  } catch (err) {
    if (err instanceof ToolError && err.code === "PAYSTACK_UNAVAILABLE") {
      throw new ToolError("PAYSTACK_UNAVAILABLE",
        `I couldn't check with Paystack whether ${who} has paid ${stored.id}, so I haven't cancelled it; try again in a minute.`);
    }
    throw err;
  }
  if (invoice.status !== "open" && invoice.status !== "overdue") throw alreadyPaid(invoice);

  const amount = formatNaira(invoice.amount_kobo);
  if (!input.owner_confirmed) {
    throw new ToolError("NEEDS_APPROVAL",
      `Ask Adunni to confirm she wants to cancel ${invoice.id} for ${who} (${amount}, due ${displayDate(invoice.due_date)}), ` +
      `then call again with owner_confirmed true.`);
  }

  const cancelledAt = new Date().toISOString();
  if (!(await repo.cancelInvoice(deps.db, invoice.id, input.reason, cancelledAt))) {
    // Its status changed between the check and the update; report what it is now.
    const now = await requireInvoice(deps.db, invoice.id);
    if (now.status === "cancelled" || now.status === "paid_after_cancel") throw new ToolError("ALREADY_CANCELLED", `${now.id} was already cancelled.`);
    throw alreadyPaid(now);
  }
  log("invoice_cancelled", { invoice_id: invoice.id });

  return {
    invoice_id: invoice.id,
    customer_name: who,
    ...moneyView(invoice.amount_kobo),
    status: "cancelled",
    cancelled_at: cancelledAt,
    // Paystack links can't be revoked, so say so instead of implying the link is dead.
    message_for_owner:
      `${invoice.id} for ${who} (${amount}) is cancelled. Paystack can't switch off the payment link, so if ${who} ` +
      `pays it anyway I'll flag it and you can choose to refund or reopen it.`,
  };
}

function alreadyPaid(invoice: repo.InvoiceRow): ToolError {
  return new ToolError("ALREADY_PAID",
    `Paystack shows ${invoice.customer_name} has already paid ${invoice.id} (${formatNaira(invoice.amount_kobo)}), so it can't be ` +
    `cancelled; if Adunni wants the money returned, that is a refund, so hand it over to a person.`);
}
