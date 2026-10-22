import { createRoute, type OpenAPIHono, type z } from "@hono/zod-openapi";
import type { AppEnv } from "../config";
import { displayDate, lagosDate } from "../dates";
import { ToolError } from "../errors";
import * as repo from "../invoices/repo";
import { checkInvoice, requireInvoice, type Deps } from "../invoices/service";
import { log } from "../log";
import { formatNaira, moneyView } from "../money";
import { runTool } from "./runTool";
import { DraftReminderInput, DraftReminderOutput } from "./schemas";

const route = createRoute({
  method: "post",
  path: "/tools/draft_reminder",
  operationId: "draft_reminder",
  summary: "Draft a payment reminder for Adunni to forward",
  description:
    "Use when Adunni wants to remind a customer to pay an open or overdue invoice. Checks with Paystack that it is still " +
    "unpaid, then returns a short, polite message with the amount, due date and the invoice's existing payment link. " +
    "Nothing is sent: give Adunni the message to forward herself. Also says how many reminders were drafted before.",
  security: [{ ToolKey: [] }],
  request: { body: { required: true, content: { "application/json": { schema: DraftReminderInput } } } },
  responses: {
    200: { description: "ok:true with the message, or ok:false with an error.", content: { "application/json": { schema: DraftReminderOutput } } },
    401: { description: "Missing or wrong X-Tool-Key." },
  },
});

export function registerDraftReminder(app: OpenAPIHono<AppEnv>): void {
  app.openapi(route, (c) => runTool(c, "draft_reminder", (deps) => draftReminder(deps, c.req.valid("json"))));
}

export async function draftReminder(deps: Deps, input: z.infer<typeof DraftReminderInput>) {
  const stored = await requireInvoice(deps.db, input.invoice_id);

  // Confirm it is still unpaid: a reminder to someone who has just paid would embarrass Adunni.
  let invoice;
  try {
    ({ invoice } = await checkInvoice(deps, stored, { findExtras: false }));
  } catch (err) {
    if (err instanceof ToolError && err.code === "PAYSTACK_UNAVAILABLE") {
      throw new ToolError("PAYSTACK_UNAVAILABLE",
        `I couldn't check with Paystack whether ${stored.customer_name} has paid ${stored.id}, so I haven't drafted a reminder; try again in a minute.`);
    }
    throw err;
  }

  if (invoice.status === "cancelled") {
    throw new ToolError("ALREADY_CANCELLED", `${invoice.id} was cancelled, so there is nothing to remind ${invoice.customer_name} about.`);
  }
  if (invoice.status !== "open" && invoice.status !== "overdue") {
    throw new ToolError("ALREADY_PAID", `Paystack shows ${invoice.customer_name} has already paid ${invoice.id}, so no reminder is needed.`);
  }
  // Always the stored link: a new one would be a second way to pay the same invoice.
  if (!invoice.payment_url) throw new ToolError("NOT_FOUND", `${invoice.id} has no payment link, so I can't draft a reminder for it.`);

  const before = await repo.countReminders(deps.db, invoice.id);
  await repo.insertReminder(deps.db, invoice.id, new Date().toISOString());
  log("reminder_drafted", { invoice_id: invoice.id, before });

  return {
    invoice_id: invoice.id,
    customer_name: invoice.customer_name,
    ...moneyView(invoice.amount_kobo),
    due_date: invoice.due_date,
    status: invoice.status,
    message_to_forward: reminderText(invoice, invoice.payment_url, deps.config.businessName),
    reminders_drafted_before: before,
  };
}

const TITLES = /^(mr|mrs|ms|miss|dr|chief|alhaji|alhaja|pastor|engr|prof)\.?$/i;

/** "Tunde Bakare" -> "Tunde"; "Mrs Folake Adeyemi" -> "Mrs Adeyemi" (a title means keep it formal). */
export function greetingName(fullName: string): string {
  const words = fullName.trim().split(/\s+/);
  const first = words[0] ?? fullName;
  return TITLES.test(first) && words.length > 1 ? `${first} ${words[words.length - 1]}` : first;
}

function reminderText(invoice: repo.InvoiceRow, paymentUrl: string, businessName: string): string {
  const firstName = greetingName(invoice.customer_name);
  const amount = formatNaira(invoice.amount_kobo);
  const today = lagosDate();
  const what = `invoice ${invoice.id} from ${businessName} for ${invoice.description} (${amount})`;

  const when =
    invoice.due_date < today ? `was due on ${displayDate(invoice.due_date)}`
    : invoice.due_date === today ? "is due today"
    : `is due on ${displayDate(invoice.due_date)}`;
  const ask = invoice.due_date < today ? "Kindly make the payment when you can" : "You can pay";

  return `Good day ${firstName}, I hope you're keeping well. Just a gentle reminder that ${what} ${when}. ` +
    `${ask} securely with Paystack here: ${paymentUrl}. If you've already paid, please ignore this message. Thank you!`;
}
