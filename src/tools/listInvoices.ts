import { createRoute, type OpenAPIHono, type z } from "@hono/zod-openapi";
import { mapWithLimit } from "../concurrency";
import type { AppEnv } from "../config";
import { daysBetween, displayDate, lagosDate } from "../dates";
import { ToolError } from "../errors";
import * as repo from "../invoices/repo";
import type { InvoiceRow, InvoiceStatus } from "../invoices/repo";
import { checkInvoice, type Deps } from "../invoices/service";
import { log } from "../log";
import { formatNaira, moneyView } from "../money";
import { runTool } from "./runTool";
import { ListInvoicesInput, ListInvoicesOutput, type INVOICE_FILTERS } from "./schemas";

type Filter = (typeof INVOICE_FILTERS)[number];

/** Parallel Paystack calls. The client's tool-wide deadline keeps the whole call inside the budget. */
const MAX_PARALLEL = 5;
const MAX_LISTED = 50;

/** Invoices not known to be paid: Paystack may have news for them. Cancelled ones too, since their link still works. */
const REFRESH: readonly InvoiceStatus[] = ["open", "overdue", "cancelled"];
const UNPAID: readonly InvoiceStatus[] = ["open", "overdue"];

/** paid_after_cancel needs Adunni's decision, so it is shown alongside the unpaid ones as well as the paid. */
const FILTERS: Record<Filter, readonly InvoiceStatus[] | null> = {
  open: ["open", "overdue", "paid_after_cancel"],
  overdue: ["overdue"],
  paid: ["paid", "refunded_partial", "paid_after_cancel"],
  all: null,
};

const route = createRoute({
  method: "post",
  path: "/tools/list_invoices",
  operationId: "list_invoices",
  summary: "List invoices, freshly checked with Paystack",
  description:
    "Use when Adunni asks who owes her, what is outstanding or overdue, or for a list of invoices. filter defaults to open " +
    "(not paid yet). Unpaid invoices are re-checked with Paystack first, so statuses are current; any that couldn't be " +
    "checked are marked unverified. Also returns the total outstanding.",
  security: [{ ToolKey: [] }],
  request: { body: { required: false, content: { "application/json": { schema: ListInvoicesInput } } } },
  responses: {
    200: { description: "ok:true with the invoices, or ok:false with an error.", content: { "application/json": { schema: ListInvoicesOutput } } },
    401: { description: "Missing or wrong X-Tool-Key." },
  },
});

export function registerListInvoices(app: OpenAPIHono<AppEnv>): void {
  app.openapi(route, (c) => runTool(c, "list_invoices", (deps) => listInvoices(deps, c.req.valid("json") ?? {})));
}

export async function listInvoices(deps: Deps, input: z.infer<typeof ListInvoicesInput>) {
  const filter = input.filter ?? "open";

  // Ask Paystack about every invoice that might have been paid since we last looked.
  const toRefresh = await repo.listInvoices(deps.db, REFRESH);
  const unverified = new Set<string>();
  await mapWithLimit(toRefresh, MAX_PARALLEL, async (inv) => {
    try {
      await checkInvoice(deps, inv, { findExtras: false });
    } catch (err) {
      if (!(err instanceof ToolError)) throw err;
      unverified.add(inv.id);
    }
  });
  if (unverified.size > 0) log("list_invoices_unverified", { count: unverified.size });

  // Re-read: checkInvoice saved any new statuses.
  const all = await repo.listInvoices(deps.db);
  const statuses = FILTERS[filter];
  const matching = statuses ? all.filter((inv) => statuses.includes(inv.status)) : all;
  const listed = matching.slice(0, MAX_LISTED);
  const outstandingKobo = all.filter((inv) => UNPAID.includes(inv.status)).reduce((sum, inv) => sum + inv.amount_kobo, 0);
  const today = lagosDate();

  return {
    invoices: listed.map((inv) => ({
      invoice_id: inv.id,
      customer_name: inv.customer_name,
      ...moneyView(inv.amount_kobo),
      due_date: inv.due_date,
      due_date_display: displayDate(inv.due_date),
      status: inv.status,
      days_overdue: inv.status === "overdue" ? Math.max(0, daysBetween(inv.due_date, today)) : 0,
      unverified: unverified.has(inv.id),
    })),
    total_outstanding: moneyView(outstandingKobo),
    summary: summarize({ filter, all, matching, listed, unverified, outstandingKobo }),
  };
}

type SummaryInput = {
  filter: Filter;
  all: InvoiceRow[];
  matching: InvoiceRow[];
  listed: InvoiceRow[];
  unverified: Set<string>;
  outstandingKobo: number;
};

function summarize({ filter, all, matching, listed, unverified, outstandingKobo }: SummaryInput): string {
  const unpaid = all.filter((inv) => UNPAID.includes(inv.status));
  const overdue = all.filter((inv) => inv.status === "overdue");
  const parts: string[] = [];

  parts.push(matching.length === 0 ? `No ${filter === "all" ? "" : `${filter} `}invoices.` : `${matching.length} ${filter === "all" ? "" : `${filter} `}invoice${matching.length === 1 ? "" : "s"}.`);
  parts.push(`${formatNaira(outstandingKobo)} is outstanding across ${unpaid.length} unpaid invoice${unpaid.length === 1 ? "" : "s"}` +
    (overdue.length > 0 ? `, ${overdue.length} of them overdue.` : "."));
  for (const inv of all.filter((i) => i.status === "paid_after_cancel")) {
    parts.push(`${inv.id} (${inv.customer_name}) was cancelled but Paystack shows it paid; ask Adunni whether to refund or reopen it.`);
  }
  if (listed.length < matching.length) parts.push(`Showing the first ${listed.length}.`);
  if (unverified.size > 0) {
    parts.push(`I couldn't check ${[...unverified].join(", ")} with Paystack just now, so ${unverified.size === 1 ? "its status is" : "their statuses are"} from our records.`);
  }
  return parts.join(" ");
}
