// In-memory Paystack used as the global fetch in tests. No real network.
// Supports initialize, verify, list and refund, plus injected failures (5xx, network error, hang).
import type { TransactionData } from "../src/paystack/types";

type Injected = number | "network" | "hang";
export type Call = { method: string; path: string; body: Record<string, unknown> | null; auth: string | null };

const CUSTOMER_ID = 4242;

export class FakePaystack {
  readonly txs = new Map<string, TransactionData>();
  readonly calls: Call[] = [];
  /** Failures served, in order, before normal handling resumes. */
  readonly inject: Injected[] = [];
  /** Same, but only for POST /refund (other calls are unaffected). */
  readonly injectRefund: Injected[] = [];
  readonly refunds: { id: number; transaction: string; status: string; amount: number }[] = [];
  /** Status Paystack gives a new refund. */
  refundStatus = "pending";
  private seq = 1;

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    const auth = new Headers(init?.headers).get("Authorization");
    this.calls.push({ method, path: url.pathname, body, auth });

    const isRefund = method === "POST" && url.pathname === "/refund";
    const failure = (isRefund ? this.injectRefund : this.inject).shift();
    if (failure === "network") throw new TypeError("fetch failed");
    if (failure === "hang") return hang(init?.signal);
    if (typeof failure === "number") return json(failure, { status: false, message: "Server error" });

    if (method === "POST" && url.pathname === "/transaction/initialize") return this.initialize(body!);
    if (isRefund) return this.refund(body!);
    const verify = /^\/transaction\/verify\/(.+)$/.exec(url.pathname);
    if (method === "GET" && verify) return this.verify(decodeURIComponent(verify[1]!));
    if (method === "GET" && url.pathname === "/transaction") return this.list(url.searchParams);
    return json(404, { status: false, message: "Not found" });
  };

  /** Customer completes payment for an existing reference. */
  pay(reference: string, at = "2026-10-22T10:00:00.000Z"): void {
    Object.assign(this.tx(reference), { status: "success", paid_at: at, channel: "card" });
  }

  setStatus(reference: string, status: string): void {
    this.tx(reference).status = status;
  }

  /** What Paystack shows once a refund has been processed. */
  reverse(reference: string): void {
    this.tx(reference).status = "reversed";
  }

  /** A second successful charge for the same invoice, under a different reference. */
  addExtraPayment(invoiceId: string, amountKobo: number, metadataAsString = false): string {
    const reference = `extra-${this.seq++}`;
    const metadata = metadataAsString ? JSON.stringify({ invoice_id: invoiceId }) : { invoice_id: invoiceId };
    this.txs.set(reference, makeTx(this.seq++, reference, amountKobo, metadata));
    this.pay(reference, "2026-10-22T10:05:00.000Z");
    return reference;
  }

  referenceFor(invoiceId: string): string {
    const call = this.calls.find((c) => c.path === "/transaction/initialize" && (c.body?.metadata as { invoice_id?: string })?.invoice_id === invoiceId);
    if (!call) throw new Error(`no initialize call for ${invoiceId}`);
    return String(call.body!.reference);
  }

  private initialize(body: Record<string, unknown>): Response {
    const reference = String(body.reference);
    if (this.txs.has(reference)) return json(400, { status: false, message: "Duplicate Transaction Reference" });
    this.txs.set(reference, makeTx(this.seq++, reference, Number(body.amount), body.metadata));
    return json(200, {
      status: true,
      message: "Authorization URL created",
      data: { authorization_url: `https://checkout.paystack.com/${reference}`, access_code: reference, reference },
    });
  }

  private refund(body: Record<string, unknown>): Response {
    const reference = String(body.transaction);
    const tx = this.txs.get(reference);
    if (!tx) return json(404, { status: false, message: "Transaction not found" });
    if (tx.status === "reversed" || this.refunds.some((r) => r.transaction === reference)) {
      return json(400, { status: false, message: "Transaction has been fully reversed" });
    }
    if (tx.status !== "success") return json(400, { status: false, message: "Cannot refund an unsuccessful transaction" });
    const refund = { id: 9000 + this.refunds.length + 1, transaction: reference, status: this.refundStatus, amount: Number(body.amount ?? tx.amount) };
    this.refunds.push(refund);
    return json(200, { status: true, message: "Refund has been queued for processing", data: refund });
  }

  private verify(reference: string): Response {
    const tx = this.txs.get(reference);
    if (!tx) return json(400, { status: false, message: "Transaction reference not found" });
    return json(200, { status: true, message: "Verification successful", data: tx });
  }

  private list(q: URLSearchParams): Response {
    const data = [...this.txs.values()].filter(
      (t) => String(t.customer.id) === q.get("customer") && (!q.get("status") || t.status === q.get("status")),
    );
    return json(200, { status: true, message: "Transactions retrieved", data });
  }

  private tx(reference: string): TransactionData {
    const tx = this.txs.get(reference);
    if (!tx) throw new Error(`unknown reference ${reference}`);
    return tx;
  }
}

function makeTx(id: number, reference: string, amount: number, metadata: unknown): TransactionData {
  // Paystack reports an initialized-but-unpaid transaction as "abandoned".
  return { id, reference, status: "abandoned", amount, currency: "NGN", paid_at: null, channel: null, metadata, customer: { id: CUSTOMER_ID } };
}

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function hang(signal?: AbortSignal | null): Promise<Response> {
  return new Promise((_, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason));
  });
}
