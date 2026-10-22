// In-memory Paystack used as the global fetch in tests. No real network.
// Supports initialize, verify, list, refund and list refunds, plus injected failures
// (5xx, network error, hang, and "lost": Paystack acts on the request but the reply never arrives).
import type { TransactionData } from "../src/paystack/types";

type Injected = number | "network" | "hang" | "lost";
export type Call = { method: string; path: string; body: Record<string, unknown> | null; auth: string | null };

const CUSTOMER_ID = 4242;

export class FakePaystack {
  readonly txs = new Map<string, TransactionData>();
  readonly calls: Call[] = [];
  /** Failures served, in order, before normal handling resumes. */
  readonly inject: Injected[] = [];
  /** Same, but only for POST /refund (other calls are unaffected). */
  readonly injectRefund: Injected[] = [];
  readonly refunds: { id: number; transaction_reference: string; status: string; amount: number; createdAt: string }[] = [];
  /** Status Paystack gives a new refund. */
  refundStatus = "pending";
  private seq = 1;

  /** Per-call latency, so tests can see how many calls overlap. */
  delayMs = 0;
  inFlight = 0;
  maxInFlight = 0;

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
      return await this.handle(input, init);
    } finally {
      this.inFlight--;
    }
  };

  private async handle(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    const auth = new Headers(init?.headers).get("Authorization");
    this.calls.push({ method, path: url.pathname, body, auth });

    const isRefund = method === "POST" && url.pathname === "/refund";
    const failure = (isRefund ? this.injectRefund : this.inject).shift();
    if (failure === "network") throw new TypeError("fetch failed");
    if (failure === "hang") return hang(init?.signal);
    if (failure === "lost") {
      if (isRefund) this.refund(body!);
      throw new TypeError("fetch failed");
    }
    if (typeof failure === "number") return json(failure, { status: false, message: "Server error" });

    if (method === "POST" && url.pathname === "/transaction/initialize") return this.initialize(body!);
    if (isRefund) return this.refund(body!);
    if (method === "GET" && url.pathname === "/refund") return this.listRefunds(url.searchParams);
    const verify = /^\/transaction\/verify\/(.+)$/.exec(url.pathname);
    if (method === "GET" && verify) return this.verify(decodeURIComponent(verify[1]!));
    if (method === "GET" && url.pathname === "/transaction") return this.list(url.searchParams);
    return json(404, { status: false, message: "Not found" });
  }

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
    if (tx.status === "reversed" || this.refunds.some((r) => r.transaction_reference === reference)) {
      return json(400, { status: false, message: "Transaction has been fully reversed" });
    }
    if (tx.status !== "success") return json(400, { status: false, message: "Cannot refund an unsuccessful transaction" });
    const refund = {
      id: 9000 + this.refunds.length + 1,
      transaction_reference: reference,
      status: this.refundStatus,
      amount: Number(body.amount ?? tx.amount),
      createdAt: new Date().toISOString(),
    };
    this.refunds.push(refund);
    const { id, status, amount } = refund;
    // Create Refund nests the transaction as an object; List Refunds gives transaction_reference.
    return json(200, { status: true, message: "Refund has been queued for processing", data: { id, status, amount, transaction: { id: tx.id, reference } } });
  }

  /** Unrelated refunds from other customers, to fill up List Refunds pages. */
  addOtherRefunds(n: number): void {
    for (let i = 0; i < n; i++) {
      this.refunds.push({ id: 5000 + i, transaction_reference: `other-${i}`, status: "processed", amount: 100, createdAt: new Date().toISOString() });
    }
  }

  private listRefunds(q: URLSearchParams): Response {
    const from = q.get("from") ?? "";
    const perPage = Number(q.get("perPage") ?? 50);
    const page = Number(q.get("page") ?? 1);
    const matching = this.refunds.filter((r) => r.createdAt >= from).reverse(); // newest first
    const data = matching.slice((page - 1) * perPage, page * perPage).map((r) => ({ ...r, transaction: 1 }));
    return json(200, { status: true, message: "Refunds retrieved", data });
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
