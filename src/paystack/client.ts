// Typed fetch wrapper for Paystack. 8s per attempt, one retry on network errors, timeouts
// and 5xx, never on 4xx. A per-request deadline keeps a whole tool call inside its time budget.
import { ToolError } from "../errors";
import { log } from "../log";
import type { InitializeData, PaystackEnvelope, RefundData, RefundListItem, TransactionData } from "./types";

export type PaystackClientOptions = {
  secretKey: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  retryDelayMs?: number;
  /** Epoch ms. No attempt starts, or runs, past this point. */
  deadline?: number;
};

type Attempt = { kind: "ok"; data: unknown } | { kind: "retryable" } | { kind: "rejected"; message: string; status: number };

const MAX_ATTEMPTS = 2;
const MIN_ATTEMPT_MS = 1000;
const UNAVAILABLE = "I couldn't reach Paystack just now, so I can't confirm anything; please try again in a minute.";

export class PaystackClient {
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly retryDelayMs: number;

  constructor(private readonly opts: PaystackClientOptions) {
    this.baseUrl = opts.baseUrl ?? "https://api.paystack.co";
    // Look fetch up at call time (not bound at construction) so tests can stub the global.
    this.fetchFn = opts.fetch ?? ((input, init) => fetch(input, init));
    this.timeoutMs = opts.timeoutMs ?? 8000;
    this.retryDelayMs = opts.retryDelayMs ?? 300;
  }

  initialize(input: { email: string; amountKobo: number; reference: string; invoiceId: string }): Promise<InitializeData> {
    return this.request("POST", "/transaction/initialize", {
      email: input.email,
      amount: input.amountKobo,
      currency: "NGN",
      reference: input.reference,
      metadata: { invoice_id: input.invoiceId },
    });
  }

  verify(reference: string): Promise<TransactionData> {
    return this.request("GET", `/transaction/verify/${encodeURIComponent(reference)}`);
  }

  /** Successful transactions for one Paystack customer (numeric id, not email) since `fromIso`. */
  listSuccessful(customerId: number, fromIso: string): Promise<TransactionData[]> {
    const q = new URLSearchParams({ customer: String(customerId), status: "success", from: fromIso, perPage: "100" });
    return this.request("GET", `/transaction?${q}`);
  }

  /** Full refund of one transaction (no amount sent). Never retried: a timed-out attempt may still have gone through. */
  refund(transactionReference: string): Promise<RefundData> {
    return this.request("POST", "/refund", { transaction: transactionReference }, { retry: false });
  }

  /**
   * One page of refunds created since `fromIso`. Paystack's List Refunds has no documented
   * transaction filter, so callers match on transaction_reference themselves.
   */
  listRefunds(fromIso: string, page: number, perPage: number): Promise<RefundListItem[]> {
    const q = new URLSearchParams({ from: fromIso, perPage: String(perPage), page: String(page) });
    return this.request("GET", `/refund?${q}`);
  }

  private async request<T>(method: string, path: string, body?: unknown, opts: { retry?: boolean } = {}): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const result = await this.attempt(method, path, body, attempt);
      if (result.kind === "ok") return result.data as T;
      if (result.kind === "rejected") {
        // 429 is a 4xx but means "busy", not "bad request": report unavailable, still no retry.
        if (result.status === 429) throw new ToolError("PAYSTACK_UNAVAILABLE", UNAVAILABLE);
        throw new ToolError("PAYSTACK_REJECTED", `Paystack refused the request: ${result.message}`);
      }
      if (opts.retry === false || attempt >= MAX_ATTEMPTS || this.remainingMs() < this.retryDelayMs + MIN_ATTEMPT_MS) {
        throw new ToolError("PAYSTACK_UNAVAILABLE", UNAVAILABLE);
      }
      await new Promise((r) => setTimeout(r, this.retryDelayMs));
    }
  }

  private async attempt(method: string, path: string, body: unknown, attempt: number): Promise<Attempt> {
    const op = `${method} ${path.split("?")[0]}`;
    const timeout = Math.min(this.timeoutMs, this.remainingMs());
    if (timeout < MIN_ATTEMPT_MS && this.opts.deadline !== undefined) {
      log("paystack_call", { op, attempt, outcome: "skipped_deadline" });
      return { kind: "retryable" };
    }
    const started = Date.now();
    let res: Response;
    try {
      res = await this.fetchFn(this.baseUrl + path, {
        method,
        headers: { Authorization: `Bearer ${this.opts.secretKey}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
      });
    } catch (err) {
      const outcome = err instanceof Error && err.name === "TimeoutError" ? "timeout" : "network_error";
      log("paystack_call", { op, attempt, outcome, ms: Date.now() - started });
      return { kind: "retryable" };
    }
    log("paystack_call", { op, attempt, status: res.status, ms: Date.now() - started });
    if (res.status >= 500) return { kind: "retryable" };

    const json = (await res.json().catch(() => null)) as PaystackEnvelope<unknown> | null;
    if (!res.ok || !json || json.status !== true) {
      return { kind: "rejected", status: res.status, message: json?.message ?? `HTTP ${res.status}` };
    }
    return { kind: "ok", data: json.data };
  }

  private remainingMs(): number {
    return this.opts.deadline === undefined ? Number.POSITIVE_INFINITY : this.opts.deadline - Date.now();
  }
}
