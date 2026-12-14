import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sqliteD1 } from "./d1";
import { FakePaystack } from "./fakePaystack";
import { callTool, testEnv } from "./helpers";

const valid = {
  customer_name: "Tunde Bakare",
  customer_email: "tunde@example.com",
  amount_naira: 85000,
  description: "chairs and canopy for Sat wedding",
  due_date: "2026-10-23",
};

let paystack: FakePaystack;
let db: ReturnType<typeof sqliteD1>;
const env = () => testEnv({ DB: db });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-22T09:00:00Z")); // Thu 22 Oct, 10:00 in Lagos
  paystack = new FakePaystack();
  vi.stubGlobal("fetch", paystack.fetch);
  db = sqliteD1();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("create_invoice", () => {
  it("creates INV-001 with a Paystack link, stored in kobo", async () => {
    const { status, body } = await callTool(env(), "create_invoice", valid);
    expect(status).toBe(200);
    expect(body).toMatchObject({
      ok: true,
      invoice_id: "INV-001",
      amount_naira: 85000,
      amount_formatted: "₦85,000",
      due_date_display: "Fri 23 Oct",
    });
    expect(body.payment_url).toMatch(/^https:\/\/checkout\.paystack\.com\//);
    expect(body.message_to_forward).toContain("₦85,000, due Fri 23 Oct");
    expect(body.message_to_forward).toContain(body.payment_url);

    expect(paystack.calls[0]!.body).toMatchObject({ email: "tunde@example.com", amount: 8_500_000, metadata: { invoice_id: "INV-001" } });
    const row = db.raw.prepare("SELECT amount_kobo, status, payment_url FROM invoices WHERE id = 'INV-001'").get();
    expect(row).toMatchObject({ amount_kobo: 8_500_000, status: "open", payment_url: body.payment_url });
  });

  it("numbers invoices in sequence with a unique Paystack reference each", async () => {
    await callTool(env(), "create_invoice", valid);
    const second = await callTool(env(), "create_invoice", { ...valid, amount_naira: 40000 });
    expect(second.body.invoice_id).toBe("INV-002");
    expect(paystack.referenceFor("INV-001")).not.toBe(paystack.referenceFor("INV-002"));
  });

  describe("duplicate guard", () => {
    const invoiceCount = () => (db.raw.prepare("SELECT COUNT(*) AS n FROM invoices").get() as { n: number }).n;

    it("refuses a second invoice for the same email and amount, without calling Paystack", async () => {
      await callTool(env(), "create_invoice", valid);
      const { body } = await callTool(env(), "create_invoice", { ...valid, customer_email: "TUNDE@example.com", description: "chairs" });
      expect(body).toMatchObject({ ok: false, error: { code: "NEEDS_APPROVAL" } });
      expect(body.error!.message_for_agent).toContain("INV-001");
      expect(body.error!.message_for_agent).toContain("are real");
      expect(paystack.calls).toHaveLength(1);
      expect(invoiceCount()).toBe(1);
    });

    it("refuses when the earlier invoice is already paid", async () => {
      await callTool(env(), "create_invoice", valid);
      db.raw.prepare("UPDATE invoices SET status = 'paid' WHERE id = 'INV-001'").run();
      const { body } = await callTool(env(), "create_invoice", valid);
      expect(body).toMatchObject({ ok: false, error: { code: "NEEDS_APPROVAL" } });
      expect(body.error!.message_for_agent).toContain("(paid)");
    });

    it("creates the second invoice once Adunni approves", async () => {
      await callTool(env(), "create_invoice", valid);
      const { body } = await callTool(env(), "create_invoice", { ...valid, owner_confirmed: true });
      expect(body).toMatchObject({ ok: true, invoice_id: "INV-002" });
    });

    it("ignores a cancelled invoice", async () => {
      await callTool(env(), "create_invoice", valid);
      db.raw.prepare("UPDATE invoices SET status = 'cancelled' WHERE id = 'INV-001'").run();
      expect((await callTool(env(), "create_invoice", valid)).body).toMatchObject({ ok: true, invoice_id: "INV-002" });
    });

    it("ignores an invoice older than 24 hours", async () => {
      await callTool(env(), "create_invoice", valid);
      vi.setSystemTime(new Date("2026-10-23T09:00:01Z"));
      const { body } = await callTool(env(), "create_invoice", { ...valid, due_date: "2026-10-30" });
      expect(body).toMatchObject({ ok: true, invoice_id: "INV-002" });
    });
  });

  it.each([
    ["bad email", { customer_email: "not-an-email" }],
    ["zero amount", { amount_naira: 0 }],
    ["kobo in amount", { amount_naira: 850.5 }],
    ["missing name", { customer_name: undefined }],
    ["impossible date", { due_date: "2026-02-30" }],
    ["past due date", { due_date: "2026-10-21" }],
  ])("returns VALIDATION (HTTP 200) for %s, without calling Paystack", async (_label, patch) => {
    const { status, body } = await callTool(env(), "create_invoice", { ...valid, ...patch });
    expect(status).toBe(200);
    expect(body).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
    expect(body.error!.message_for_agent).toBeTruthy();
    expect(paystack.calls).toHaveLength(0);
  });

  it("accepts a due date of today", async () => {
    const { body } = await callTool(env(), "create_invoice", { ...valid, due_date: "2026-10-22" });
    expect(body.ok).toBe(true);
  });

  it("recovers from one Paystack 5xx", async () => {
    paystack.inject.push(500);
    const { body } = await callTool(env(), "create_invoice", valid);
    expect(body.ok).toBe(true);
    expect(paystack.calls).toHaveLength(2);
  });

  it("returns PAYSTACK_UNAVAILABLE and leaves no half-made invoice when Paystack is down", async () => {
    paystack.inject.push(500, 500);
    const { body } = await callTool(env(), "create_invoice", valid);
    expect(body).toMatchObject({ ok: false, error: { code: "PAYSTACK_UNAVAILABLE" } });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM invoices").get()).toMatchObject({ n: 0 });

    const retry = await callTool(env(), "create_invoice", valid);
    expect(retry.body.invoice_id).toBe("INV-001");
  });

  it("returns 401 for a wrong key", async () => {
    const { status } = await callTool(env(), "create_invoice", valid, "wrong-key-wrong-key-wrong");
    expect(status).toBe(401);
  });
});
