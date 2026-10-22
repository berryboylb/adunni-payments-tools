// The parts of Paystack's responses this service reads. Everything else is ignored.

export type PaystackEnvelope<T> = {
  status: boolean;
  message: string;
  data: T;
};

export type InitializeData = {
  authorization_url: string;
  access_code: string;
  reference: string;
};

/** Paystack transaction statuses we act on; others ("ongoing", "pending", ...) mean "not paid yet". */
export type TransactionStatus = "success" | "failed" | "abandoned" | (string & {});

export type TransactionData = {
  id: number;
  reference: string;
  status: TransactionStatus;
  amount: number; // kobo
  currency: string;
  paid_at: string | null;
  channel: string | null;
  /** An object when we set it, but Paystack can also return a JSON string or "". */
  metadata: unknown;
  customer: { id: number };
};

/** Paystack refund statuses; "processed" means the money has gone back to the customer. */
export type RefundStatus = "pending" | "processing" | "needs-attention" | "failed" | "processed" | (string & {});

export type RefundData = {
  id: number;
  status: RefundStatus;
  amount: number; // kobo
};

/** A refund as List Refunds returns it (Create Refund nests the transaction as an object instead). */
export type RefundListItem = RefundData & { transaction_reference: string };
