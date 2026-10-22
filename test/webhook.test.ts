/// <reference types="node" />
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { sqliteD1 } from "./d1";
import { FakePaystack } from "./fakePaystack";
import { callTool, testEnv } from "./helpers";

const SECRET = testEnv().PAYSTACK_SECRET_KEY!;

let paystack: FakePaystack;
let db: ReturnType<typeof sqliteD1>;
const env = () => testEnv({ DB: db });

/** Signed the way Paystack does it, but with Node's crypto rather than the Worker's code. */
const sign = (body: string, secret = SECRET) => createHmac("sha512", secret).update(body).digest("hex");

async function deliver(payload: unknown, signature?: string | null) {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (signature !== null) headers["x-paystack-signature"] = signature ?? sign(body);
  const res = await app.request("/webhooks/paystack", { method: "POST", headers, body }, env());
  return { status: res.status, body: (await res.json()) as { ok: boolean } };
}

const charge = (reference: string, metadata: unknown = {}, amount = 1_500_000) => ({
  event: "charge.success",
  data: { id: 1, reference, status: "success", amount, currency: "NGN", paid_at: "2026-10-22T10:00:00.000Z", channel: "card", metadata, customer: { id: 4242 } },
});

async function invoice() {
  const { body } = await callTool(env(), "create_invoice", {
    customer_name: "Bisi Ade",
    customer_email: "bisi.ade@example.com",
    amount_naira: 15000,
    description: "chairs",
    due_date: "2026-10-26",
  });
  return { id: body.invoice_id as string, ref: paystack.referenceFor(body.invoice_id) };
}

const invoiceRow = (id: string) => db.raw.prepare("SELECT status, paid_at FROM invoices WHERE id = ?").get(id) as { status: string; paid_at: string | null };
const payments = () => db.raw.prepare("SELECT paystack_reference, invoice_id, amount_kobo FROM payments").all();
const refunds = () => db.raw.prepare("SELECT transaction_reference, paystack_refund_id, status FROM refunds").all();
const addRefund = (invoiceId: string, ref: string, status: string, refundId: string | null) =>
  db.raw.prepare("INSERT INTO refunds (invoice_id, transaction_reference, amount_kobo, paystack_refund_id, status, created_at) VALUES (?, ?, 1500000, ?, ?, 'now')")
    .run(invoiceId, ref, refundId, status);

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

describe("POST /webhooks/paystack: signature", () => {
  it.each([
    ["missing", null],
    ["wrong", "deadbeef"],
    ["made with another key", sign(JSON.stringify(charge("INV-001-x")), "sk_test_someone_else")],
  ])("rejects a %s signature with 401 and changes nothing", async (_label, signature) => {
    const { id, ref } = await invoice();
    const { status } = await deliver(charge(ref), signature);
    expect(status).toBe(401);
    expect(invoiceRow(id).status).toBe("open");
    expect(payments()).toEqual([]);
  });

  it("rejects a body changed after signing", async () => {
    const { ref } = await invoice();
    const signed = JSON.stringify(charge(ref));
    const tampered = signed.replace("1500000", "1");
    expect((await deliver(tampered, sign(signed))).status).toBe(401);
  });

  it("needs no X-Tool-Key", async () => {
    const { ref } = await invoice();
    expect((await deliver(charge(ref))).status).toBe(200);
  });

  it("400 for a signed body that isn't JSON", async () => {
    expect((await deliver("not json")).status).toBe(400);
  });
});

describe("POST /webhooks/paystack: charge.success", () => {
  it("records the payment and marks the invoice paid", async () => {
    const { id, ref } = await invoice();
    expect(await deliver(charge(ref))).toEqual({ status: 200, body: { ok: true } });
    expect(payments()).toEqual([{ paystack_reference: ref, invoice_id: id, amount_kobo: 1_500_000 }]);
    expect(invoiceRow(id)).toEqual({ status: "paid", paid_at: "2026-10-22T10:00:00.000Z" });
  });

  it("matches a second payment by metadata.invoice_id (object or JSON string)", async () => {
    const { id } = await invoice();
    await deliver(charge("extra-1", { invoice_id: id }));
    await deliver(charge("extra-2", JSON.stringify({ invoice_id: id })));
    expect(payments()).toHaveLength(2);
    expect(invoiceRow(id).status).toBe("paid");
  });

  it("marks a cancelled invoice paid_after_cancel", async () => {
    const { id, ref } = await invoice();
    await callTool(env(), "cancel_invoice", { invoice_id: id, reason: "Event postponed", owner_confirmed: true });
    await deliver(charge(ref));
    expect(invoiceRow(id).status).toBe("paid_after_cancel");
  });

  it("is safe to deliver twice", async () => {
    const { id, ref } = await invoice();
    await deliver(charge(ref));
    await deliver(charge(ref));
    expect(payments()).toHaveLength(1);
    expect(invoiceRow(id).status).toBe("paid");
  });

  it("acknowledges but ignores a payment for no invoice of ours", async () => {
    expect((await deliver(charge("someone-elses-ref"))).status).toBe(200);
    expect(payments()).toEqual([]);
  });

  it("acknowledges but ignores other events", async () => {
    const { id } = await invoice();
    expect((await deliver({ event: "transfer.success", data: { reference: "x" } })).status).toBe(200);
    expect(invoiceRow(id).status).toBe("open");
  });
});

describe("POST /webhooks/paystack: refund events", () => {
  const refundEvent = (type: string, ref: string, extra: Record<string, unknown> = {}) => ({
    event: type,
    data: { transaction_reference: ref, status: type.slice("refund.".length), amount: 1_500_000, ...extra },
  });

  it("refund.processed updates a pending refund", async () => {
    const { id } = await invoice();
    addRefund(id, "dup-1", "pending", "9001");
    await deliver(refundEvent("refund.processed", "dup-1"));
    expect(refunds()).toEqual([{ transaction_reference: "dup-1", paystack_refund_id: "9001", status: "processed" }]);
  });

  it("refund.failed is recorded too", async () => {
    const { id } = await invoice();
    addRefund(id, "dup-1", "processing", "9001");
    await deliver(refundEvent("refund.failed", "dup-1"));
    expect(refunds()).toMatchObject([{ status: "failed" }]);
  });

  it("settles an unconfirmed refund and fills in its id", async () => {
    const { id } = await invoice();
    addRefund(id, "dup-1", "unconfirmed", null);
    await deliver(refundEvent("refund.processed", "dup-1", { id: 9007 }));
    expect(refunds()).toEqual([{ transaction_reference: "dup-1", paystack_refund_id: "9007", status: "processed" }]);
  });

  it("a late refund.pending never overwrites processed", async () => {
    const { id } = await invoice();
    addRefund(id, "dup-1", "processed", "9001");
    await deliver(refundEvent("refund.pending", "dup-1"));
    expect(refunds()).toMatchObject([{ status: "processed" }]);
  });

  it("acknowledges a refund we don't know about", async () => {
    expect((await deliver(refundEvent("refund.processed", "nope"))).status).toBe(200);
    expect(refunds()).toEqual([]);
  });
});
