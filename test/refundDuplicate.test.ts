import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sqliteD1 } from "./d1";
import { FakePaystack } from "./fakePaystack";
import { callTool, testEnv } from "./helpers";

let paystack: FakePaystack;
let db: ReturnType<typeof sqliteD1>;
const env = () => testEnv({ DB: db });

async function invoice(name = "Tunde Bakare", amountNaira = 85000) {
  const { body } = await callTool(env(), "create_invoice", {
    customer_name: name,
    customer_email: "customer@example.com",
    amount_naira: amountNaira,
    description: "event rentals",
    due_date: "2026-10-23",
  });
  return { id: body.invoice_id as string, ref: paystack.referenceFor(body.invoice_id) };
}

/** An invoice the customer paid twice: the link (ref) plus a second charge (extra). */
async function paidTwice(amountNaira = 85000) {
  const inv = await invoice("Tunde Bakare", amountNaira);
  paystack.pay(inv.ref);
  return { ...inv, extra: paystack.addExtraPayment(inv.id, amountNaira * 100) };
}

const refund = (invoice_id: string, transaction_reference: string, owner_confirmed = true) =>
  callTool(env(), "refund_duplicate", { invoice_id, transaction_reference, owner_confirmed });
const refundCalls = () => paystack.calls.filter((c) => c.path === "/refund");
const refundRows = () => db.raw.prepare("SELECT * FROM refunds").all() as Record<string, unknown>[];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-22T09:00:00Z"));
  paystack = new FakePaystack();
  vi.stubGlobal("fetch", paystack.fetch);
  db = sqliteD1();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("refund_duplicate", () => {
  it("refunds the full duplicate amount once the owner has confirmed", async () => {
    const { id, extra } = await paidTwice();
    const { body } = await refund(id, extra);
    expect(body).toMatchObject({ ok: true, refund_id: "9001", amount_naira: 85000, amount_formatted: "₦85,000", status: "pending" });
    expect(body.message_for_owner).toContain("₦85,000 to Tunde Bakare");
    expect(refundCalls().map((c) => c.body)).toEqual([{ transaction: extra }]); // no amount = full refund
    expect(refundRows()).toMatchObject([{ invoice_id: id, transaction_reference: extra, amount_kobo: 8_500_000, paystack_refund_id: "9001", status: "pending" }]);
  });

  it("can refund either payment, as long as one stays", async () => {
    const { id, ref } = await paidTwice();
    expect((await refund(id, ref)).body).toMatchObject({ ok: true, status: "pending" });
  });

  it("leaves check_payment showing a single payment afterwards", async () => {
    const { id, extra } = await paidTwice();
    await refund(id, extra);
    expect((await callTool(env(), "check_payment", { invoice_id: id })).body).toMatchObject({ status: "paid", invoice_status: "paid" });
  });

  it("refuses to refund the last remaining payment", async () => {
    const { id, ref, extra } = await paidTwice();
    await refund(id, extra);
    expect((await refund(id, ref)).body).toMatchObject({ ok: false, error: { code: "NOT_A_DUPLICATE" } });
    expect(refundCalls()).toHaveLength(1);
  });

  it("never lets two concurrent calls refund both payments", async () => {
    const { id, ref, extra } = await paidTwice();
    const results = await Promise.all([refund(id, extra), refund(id, ref)]);
    expect(results.filter((r) => r.body.ok).length).toBeLessThanOrEqual(1);
    expect(refundCalls().length).toBeLessThanOrEqual(1);
  });

  describe("guards", () => {
    it("NOT_FOUND for an unknown invoice, without calling Paystack", async () => {
      expect((await refund("INV-999", "anything")).body).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
      expect(paystack.calls).toHaveLength(0);
    });

    it("NOT_FOUND for a reference that paid a different invoice", async () => {
      const { id } = await paidTwice();
      const other = await invoice("Chioma Obi");
      paystack.pay(other.ref);
      expect((await refund(id, other.ref)).body).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    });

    it("NOT_FOUND for a reference that was never paid", async () => {
      const { id, ref } = await invoice();
      expect((await refund(id, ref)).body).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    });

    it("PAYSTACK_REJECTED for a reference Paystack doesn't know", async () => {
      const { id } = await paidTwice();
      const { body } = await refund(id, "made-up-ref");
      expect(body).toMatchObject({ ok: false, error: { code: "PAYSTACK_REJECTED" } });
      expect(body.error!.message_for_agent).toContain("Transaction reference not found");
    });

    it("NOT_A_DUPLICATE when there is only one payment", async () => {
      const { id, ref } = await invoice();
      paystack.pay(ref);
      expect((await refund(id, ref)).body).toMatchObject({ ok: false, error: { code: "NOT_A_DUPLICATE" } });
      expect(refundCalls()).toHaveLength(0);
    });

    it("does not count a payment that only our DB remembers", async () => {
      const { id, ref } = await invoice();
      paystack.pay(ref);
      db.raw.prepare("INSERT INTO payments (paystack_reference, invoice_id, amount_kobo, status) VALUES ('ghost', ?, 8500000, 'success')").run(id);
      expect((await refund(id, ref)).body).toMatchObject({ ok: false, error: { code: "NOT_A_DUPLICATE" } });
    });

    it("PAYSTACK_UNAVAILABLE, not NOT_A_DUPLICATE, when the other payment can't be checked", async () => {
      const { id, ref } = await paidTwice();
      const realFetch = paystack.fetch;
      vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
        new URL(String(input)).pathname === "/transaction" ? Promise.reject(new TypeError("down")) : realFetch(input, init));
      expect((await refund(id, ref)).body).toMatchObject({ ok: false, error: { code: "PAYSTACK_UNAVAILABLE" } });
      expect(refundCalls()).toHaveLength(0);
    });

    it("OVER_REFUND_LIMIT above the limit, telling the agent to hand over", async () => {
      const { id, extra } = await paidTwice(150000);
      const { body } = await refund(id, extra);
      expect(body).toMatchObject({ ok: false, error: { code: "OVER_REFUND_LIMIT" } });
      expect(body.error!.message_for_agent).toContain("over the ₦100,000 limit");
      expect(body.error!.message_for_agent).toContain("hand it over to a person");
      expect(refundCalls()).toHaveLength(0);
    });

    it("allows a refund of exactly the limit", async () => {
      const { id, extra } = await paidTwice(100000);
      expect((await refund(id, extra)).body).toMatchObject({ ok: true, amount_formatted: "₦100,000" });
    });

    it("NEEDS_APPROVAL without owner_confirmed, naming amount and customer", async () => {
      const { id, extra } = await paidTwice();
      const { body } = await refund(id, extra, false);
      expect(body).toMatchObject({ ok: false, error: { code: "NEEDS_APPROVAL" } });
      expect(body.error!.message_for_agent).toContain("refund ₦85,000 to Tunde Bakare");
      expect(refundCalls()).toHaveLength(0);
      expect(refundRows()).toHaveLength(0);
    });

    it("VALIDATION when owner_confirmed is missing", async () => {
      const { id, extra } = await paidTwice();
      const { body } = await callTool(env(), "refund_duplicate", { invoice_id: id, transaction_reference: extra });
      expect(body).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
    });
  });

  describe("idempotency", () => {
    it("returns the existing refund instead of refunding twice", async () => {
      const { id, extra } = await paidTwice();
      const first = await refund(id, extra);
      const second = await refund(id, extra);
      expect(second.body).toMatchObject({ ok: true, refund_id: first.body.refund_id, status: "pending" });
      expect(second.body.message_for_owner).toContain("already refunded");
      expect(refundCalls()).toHaveLength(1);
    });

    it("still answers from the record once Paystack shows the payment reversed", async () => {
      const { id, extra } = await paidTwice();
      await refund(id, extra);
      paystack.reverse(extra);
      expect((await refund(id, extra, false)).body).toMatchObject({ ok: true, refund_id: "9001" });
    });
  });

  describe("Paystack failures", () => {
    it("PAYSTACK_UNAVAILABLE on a 5xx, with no automatic retry and no record kept", async () => {
      const { id, extra } = await paidTwice();
      paystack.injectRefund.push(500);
      const { body } = await refund(id, extra);
      expect(body).toMatchObject({ ok: false, error: { code: "PAYSTACK_UNAVAILABLE" } });
      expect(body.error!.message_for_agent).toContain("check the Paystack dashboard");
      expect(refundCalls()).toHaveLength(1);
      expect(refundRows()).toHaveLength(0);
      expect((await refund(id, extra)).body).toMatchObject({ ok: true }); // a later try works
    });

    it("PAYSTACK_REJECTED when Paystack refuses, with no record kept", async () => {
      const { id, extra } = await paidTwice();
      paystack.injectRefund.push(400);
      expect((await refund(id, extra)).body).toMatchObject({ ok: false, error: { code: "PAYSTACK_REJECTED" } });
      expect(refundRows()).toHaveLength(0);
    });

    it("PAYSTACK_UNAVAILABLE when verify fails, before anything is refunded", async () => {
      const { id, extra } = await paidTwice();
      paystack.inject.push(500, 500);
      expect((await refund(id, extra)).body).toMatchObject({ ok: false, error: { code: "PAYSTACK_UNAVAILABLE" } });
      expect(refundCalls()).toHaveLength(0);
    });

    it("records a refund Paystack reports as failed and says to hand over", async () => {
      const { id, extra } = await paidTwice();
      paystack.refundStatus = "failed";
      const { body } = await refund(id, extra);
      expect(body).toMatchObject({ ok: true, status: "failed" });
      expect(body.message_for_owner).toContain("nothing was refunded");
      expect(body.message_for_owner).toContain("hand this over to a person");
      expect(refundRows()).toMatchObject([{ status: "failed" }]);
    });
  });
});
