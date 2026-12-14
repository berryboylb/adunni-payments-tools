import { createRoute, type OpenAPIHono, type z } from "@hono/zod-openapi";
import type { AppEnv } from "../config";
import { displayDate, isIsoDate, lagosDate } from "../dates";
import { ToolError } from "../errors";
import * as repo from "../invoices/repo";
import type { Deps } from "../invoices/service";
import { log } from "../log";
import { formatNaira, moneyView, nairaToKobo } from "../money";
import { runTool } from "./runTool";
import { CreateInvoiceInput, CreateInvoiceOutput } from "./schemas";

const route = createRoute({
  method: "post",
  path: "/tools/create_invoice",
  operationId: "create_invoice",
  summary: "Create an invoice with a Paystack payment link",
  description:
    "Use when Adunni asks to bill or invoice a customer. Needs the customer's name and email, the amount in whole naira, " +
    "what it is for, and a due date. Returns the invoice number, a Paystack payment link and a ready message to forward. " +
    "Confirm the details with Adunni first if any are unclear; never guess an email or amount. " +
    "Only call it when Adunni asks to bill someone, never to answer a question about payment. " +
    "NEEDS_APPROVAL means the customer already has an invoice for this amount; ask Adunni before calling again.",
  security: [{ ToolKey: [] }],
  request: { body: { required: true, content: { "application/json": { schema: CreateInvoiceInput } } } },
  responses: {
    200: { description: "ok:true with the invoice, or ok:false with an error.", content: { "application/json": { schema: CreateInvoiceOutput } } },
    401: { description: "Missing or wrong X-Tool-Key." },
  },
});

export function registerCreateInvoice(app: OpenAPIHono<AppEnv>): void {
  app.openapi(route, (c) => runTool(c, "create_invoice", (deps) => createInvoice(deps, c.req.valid("json"))));
}

export async function createInvoice(deps: Deps, input: z.infer<typeof CreateInvoiceInput>) {
  const today = lagosDate();
  if (!isIsoDate(input.due_date)) {
    throw new ToolError("VALIDATION", `due_date must be a real date in YYYY-MM-DD form, got "${input.due_date}".`);
  }
  if (input.due_date < today) {
    throw new ToolError("VALIDATION", `The due date ${displayDate(input.due_date)} has passed; pick today (${displayDate(today)}) or later.`);
  }
  const amountKobo = nairaToKobo(input.amount_naira);
  if (!input.owner_confirmed) await refuseLikelyDuplicate(deps.db, input.customer_email, amountKobo);

  // Reserve the invoice number first so the id in Paystack's metadata always belongs to this row.
  const { id, reference } = await reserveInvoice(deps.db, { ...input, amount_kobo: amountKobo });

  let paymentUrl: string;
  try {
    const init = await deps.paystack.initialize({ email: input.customer_email, amountKobo, reference, invoiceId: id });
    paymentUrl = init.authorization_url;
  } catch (err) {
    await repo.deleteUnsentInvoice(deps.db, id); // no link was created, so nobody has seen this invoice
    throw err;
  }
  await repo.setPaymentUrl(deps.db, id, paymentUrl);
  log("invoice_created", { invoice_id: id, reference });

  const amount = formatNaira(amountKobo);
  const due = displayDate(input.due_date);
  return {
    invoice_id: id,
    customer_name: input.customer_name,
    ...moneyView(amountKobo),
    due_date: input.due_date,
    due_date_display: due,
    payment_url: paymentUrl,
    message_to_forward:
      `Hello ${input.customer_name}, here is your invoice ${id} from ${deps.config.businessName} for ${input.description}: ` +
      `${amount}, due ${due}. You can pay securely with Paystack here: ${paymentUrl}. Thank you!`,
  };
}

const DUPLICATE_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Stops a second bill for the same customer and amount within 24 hours, whoever repeats the call
 * (the model, a platform retry, or a repeated request). Paid invoices count too: a customer who
 * already paid must not get a second link. Adunni can still approve a second invoice.
 */
async function refuseLikelyDuplicate(db: D1Database, email: string, amountKobo: number): Promise<void> {
  const since = new Date(Date.now() - DUPLICATE_WINDOW_MS).toISOString();
  const similar = await repo.findSimilarInvoices(db, email, amountKobo, since);
  if (similar.length === 0) return;
  const list = similar
    .map((inv) => `${inv.id} for ${inv.customer_name}, ${formatNaira(inv.amount_kobo)}, due ${displayDate(inv.due_date)} (${inv.status})`)
    .join("; ");
  throw new ToolError(
    "NEEDS_APPROVAL",
    `This customer already has an invoice for this amount from the last 24 hours: ${list}. ` +
      `Those invoices and their links are real. No new invoice was made. Ask Adunni if she wants a second invoice; ` +
      `only if she says yes, call create_invoice again with owner_confirmed true.`,
  );
}

type Draft =z.infer<typeof CreateInvoiceInput> & { amount_kobo: number };

async function reserveInvoice(db: D1Database, d: Draft): Promise<{ id: string; reference: string }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const id = await repo.nextInvoiceId(db);
    // Random suffix: if a retry follows a failed Paystack call, it never collides with an old reference.
    const reference = `${id}-${randomHex(4)}`;
    const inserted = await repo.insertInvoice(db, {
      id,
      customer_name: d.customer_name,
      customer_email: d.customer_email,
      amount_kobo: d.amount_kobo,
      description: d.description,
      due_date: d.due_date,
      paystack_reference: reference,
      created_at: new Date().toISOString(),
    });
    if (inserted) return { id, reference };
  }
  throw new Error("could not reserve an invoice number");
}

function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}
