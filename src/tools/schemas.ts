// Zod schemas for tool requests and responses. The descriptions here end up in openapi.json,
// which is what Chord's AI reads to decide what to send, so they are written for the model.
import { z } from "@hono/zod-openapi";
import { TOOL_ERROR_CODES } from "../errors";

const ErrorSchema = z
  .object({
    code: z.enum(TOOL_ERROR_CODES),
    message_for_agent: z.string().describe("One plain sentence to relay to the owner or act on."),
  })
  .describe("Present only when ok is false.");

/**
 * Every tool answers HTTP 200 with ok:true plus the fields below, or ok:false plus `error`.
 * Plain OpenAPI 3.0 (no oneOf), so success fields are marked optional in the document.
 */
export function toolResponse<T extends z.ZodRawShape>(shape: T) {
  return z
    .object({
      ok: z.boolean().describe("true if the tool succeeded; false means read `error`."),
      error: ErrorSchema.optional(),
    })
    .extend(z.object(shape).partial().shape);
}

const InvoiceId = z.string().min(1).max(20).describe('Invoice number, e.g. "INV-003".');

export const moneyFields = {
  amount_naira: z.number().describe("Amount in naira, e.g. 85000."),
  amount_formatted: z.string().describe('Amount for display, e.g. "₦85,000".'),
};

// ---- create_invoice ----

export const CreateInvoiceInput = z.object({
  customer_name: z.string().trim().min(2).max(100).describe("Customer's full name as Adunni gives it."),
  customer_email: z.email().max(200).describe("Customer's email; Paystack needs it for the payment page."),
  amount_naira: z.number().int().min(1).max(100_000_000).describe("Whole naira, no kobo, no commas. ₦85,000 -> 85000."),
  description: z.string().trim().min(2).max(200).describe('What the invoice is for, e.g. "Chairs and canopy for 24 Oct wedding".'),
  due_date: z.string().describe("Date payment is due, YYYY-MM-DD, today or later (Lagos time)."),
  owner_confirmed: z
    .boolean()
    .optional()
    .describe(
      "Leave out, or send false. Send true only after a NEEDS_APPROVAL reply, if Adunni said yes in this chat " +
        "to a second invoice for the same customer and amount.",
    ),
});

export const CreateInvoiceOutput = toolResponse({
  invoice_id: z.string(),
  customer_name: z.string(),
  ...moneyFields,
  due_date: z.string().describe("YYYY-MM-DD."),
  due_date_display: z.string().describe('e.g. "Fri 23 Oct".'),
  payment_url: z.string().describe("Paystack payment link for this invoice."),
  message_to_forward: z.string().describe("Ready-made message Adunni can copy to the customer."),
});

// ---- check_payment ----

export const CheckPaymentInput = z.object({
  invoice_id: InvoiceId.optional().describe('Invoice number, e.g. "INV-003". Give this or customer_name.'),
  customer_name: z.string().trim().min(2).max(100).optional().describe("Customer name or part of it, if the invoice number is unknown."),
});

export const PAYMENT_STATUSES = ["paid", "not_paid", "failed", "abandoned", "paid_twice"] as const;

export const CheckPaymentOutput = toolResponse({
  invoice_id: z.string(),
  customer_name: z.string(),
  ...moneyFields,
  due_date: z.string(),
  status: z
    .enum(PAYMENT_STATUSES)
    .describe("Confirmed by Paystack. paid_twice means more than one successful payment: a possible duplicate to refund."),
  invoice_status: z.string().describe("Stored invoice status: open, overdue, paid, cancelled, paid_after_cancel, refunded_partial."),
  payments: z
    .array(z.object({ reference: z.string(), ...moneyFields, paid_at: z.string().nullable() }))
    .describe("Successful Paystack payments for this invoice. The reference is needed for refund_duplicate."),
  summary: z.string().describe("Short plain-English summary to relay to Adunni."),
});

// ---- list_invoices ----

export const INVOICE_FILTERS = ["open", "overdue", "paid", "all"] as const;

export const ListInvoicesInput = z.object({
  filter: z
    .enum(INVOICE_FILTERS)
    .optional()
    .describe(
      "open (default): not paid yet, including overdue. overdue: past due and not paid. paid: paid invoices. " +
      "all: everything, including cancelled.",
    ),
});

export const ListInvoicesOutput = toolResponse({
  invoices: z
    .array(
      z.object({
        invoice_id: z.string(),
        customer_name: z.string(),
        ...moneyFields,
        due_date: z.string().describe("YYYY-MM-DD."),
        due_date_display: z.string().describe('e.g. "Fri 23 Oct".'),
        status: z.string().describe("open, overdue, paid, cancelled, paid_after_cancel or refunded_partial."),
        days_overdue: z.number().describe("Whole days past the due date; 0 unless status is overdue."),
        unverified: z.boolean().describe("true if Paystack couldn't be reached for this invoice just now, so its status is from our records."),
      }),
    )
    .describe("Soonest due first."),
  total_outstanding: z.object(moneyFields).describe("Sum of all open and overdue invoices, whatever the filter."),
  summary: z.string().describe("Short plain-English summary to relay to Adunni, including anything that needs her attention."),
});

// ---- draft_reminder ----

export const DraftReminderInput = z.object({ invoice_id: InvoiceId });

export const DraftReminderOutput = toolResponse({
  invoice_id: z.string(),
  customer_name: z.string(),
  ...moneyFields,
  due_date: z.string().describe("YYYY-MM-DD."),
  status: z.string().describe("open or overdue, as just confirmed with Paystack."),
  message_to_forward: z.string().describe("Reminder text for Adunni to copy and send to the customer herself. We never send it."),
  reminders_drafted_before: z.number().describe("How many reminders were drafted for this invoice before this one."),
});

// ---- cancel_invoice ----

export const CancelInvoiceInput = z.object({
  invoice_id: InvoiceId,
  reason: z.string().trim().min(2).max(200).describe('Why Adunni is cancelling, in her words, e.g. "Event postponed".'),
  owner_confirmed: z
    .boolean()
    .describe("true only if Adunni said yes to cancelling this exact invoice in this chat; otherwise false."),
});

export const CancelInvoiceOutput = toolResponse({
  invoice_id: z.string(),
  customer_name: z.string(),
  ...moneyFields,
  status: z.string().describe("cancelled."),
  cancelled_at: z.string().describe("ISO timestamp."),
  message_for_owner: z.string().describe("Plain sentences to relay to Adunni, including that the old link still works."),
});

// ---- refund_duplicate ----

export const RefundDuplicateInput = z.object({
  invoice_id: InvoiceId,
  transaction_reference: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe("Paystack reference of the duplicate payment to refund, taken from check_payment's payments list."),
  owner_confirmed: z
    .boolean()
    .describe("true only if Adunni said yes to this exact refund (amount and customer) in this chat; otherwise false."),
});

export const RefundDuplicateOutput = toolResponse({
  refund_id: z.string().nullable().describe("Paystack refund id; null while a refund for this payment is still being started."),
  ...moneyFields,
  status: z.string().describe("Paystack refund status: pending, processing, needs-attention, failed or processed."),
  message_for_owner: z.string().describe("Plain sentence to relay to Adunni."),
});
