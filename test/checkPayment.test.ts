import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sqliteD1 } from "./d1";
import { FakePaystack } from "./fakePaystack";
import { callTool, testEnv } from "./helpers";

let paystack: FakePaystack;
let db: ReturnType<typeof sqliteD1>;
const env = () => testEnv({ DB: db });

async function invoice(name = "Tunde Bakare", due = "2026-10-23") {
  const { body } = await callTool(env(), "create_invoice", {
    customer_name: name,
    customer_email: "customer@example.com",
    amount_naira: 85000,
    description: "event rentals",
    due_date: due,
    owner_confirmed: true, // setup makes several invoices for one customer on purpose
  });
  return { id: body.invoice_id as string, ref: paystack.referenceFor(body.invoice_id) };
}

const check = (input: object) => callTool(env(), "check_payment", input);
const statusOf = (id: string) => db.raw.prepare("SELECT status FROM invoices WHERE id = ?").get(id) as { status: string };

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

describe("check_payment", () => {
  it("reports abandoned for an unpaid link", async () => {
    const { id } = await invoice();
    const { body } = await check({ invoice_id: id });
    expect(body).toMatchObject({ ok: true, status: "abandoned", invoice_status: "open", payments: [] });
    expect(body.summary).toContain("₦85,000 is still owed, due Fri 23 Oct");
  });

  it("reports paid, records the payment and marks the invoice paid", async () => {
    const { id, ref } = await invoice();
    paystack.pay(ref);
    const { body } = await check({ invoice_id: id });
    expect(body).toMatchObject({ status: "paid", invoice_status: "paid", payments: [{ reference: ref, amount_formatted: "₦85,000" }] });
    expect(body.summary).toContain("Paystack confirms Tunde Bakare paid ₦85,000");
    expect(statusOf(id).status).toBe("paid");
  });

  it("reports failed", async () => {
    const { id, ref } = await invoice();
    paystack.setStatus(ref, "failed");
    expect((await check({ invoice_id: id })).body.status).toBe("failed");
  });

  it("reports not_paid for other in-progress statuses", async () => {
    const { id, ref } = await invoice();
    paystack.setStatus(ref, "ongoing");
    expect((await check({ invoice_id: id })).body.status).toBe("not_paid");
  });

  it("detects a duplicate payment (metadata as object or JSON string)", async () => {
    const { id, ref } = await invoice();
    paystack.pay(ref);
    const extra = paystack.addExtraPayment(id, 8_500_000, true);
    const { body } = await check({ invoice_id: id });
    expect(body.status).toBe("paid_twice");
    expect(body.payments.map((p: { reference: string }) => p.reference)).toEqual([ref, extra]);
    expect(body.summary).toContain("₦170,000 in total");
  });

  it("ignores other invoices' payments from the same customer", async () => {
    const a = await invoice();
    const b = await invoice("Chioma Obi");
    paystack.pay(a.ref);
    paystack.pay(b.ref);
    expect((await check({ invoice_id: a.id })).body.status).toBe("paid");
  });

  it("marks an unpaid invoice overdue after its due date", async () => {
    const { id } = await invoice();
    vi.setSystemTime(new Date("2026-10-25T09:00:00Z"));
    const { body } = await check({ invoice_id: id });
    expect(body.invoice_status).toBe("overdue");
    expect(body.summary).toContain("overdue");
  });

  it("flags a payment on a cancelled invoice as paid_after_cancel", async () => {
    const { id, ref } = await invoice();
    db.raw.prepare("UPDATE invoices SET status = 'cancelled' WHERE id = ?").run(id);
    paystack.pay(ref);
    const { body } = await check({ invoice_id: id });
    expect(body).toMatchObject({ status: "paid", invoice_status: "paid_after_cancel" });
    expect(body.summary).toContain("refund or reopen");
  });

  it("recovers from one 5xx on verify", async () => {
    const { id, ref } = await invoice();
    paystack.pay(ref);
    paystack.inject.push(503);
    expect((await check({ invoice_id: id })).body.status).toBe("paid");
  });

  it("returns PAYSTACK_UNAVAILABLE and changes nothing when verify keeps failing", async () => {
    const { id, ref } = await invoice();
    paystack.pay(ref);
    paystack.inject.push(500, "network");
    const { body } = await check({ invoice_id: id });
    expect(body).toMatchObject({ ok: false, error: { code: "PAYSTACK_UNAVAILABLE" } });
    expect(statusOf(id).status).toBe("open");
  });

  it("still answers when only the duplicate search fails, and says so", async () => {
    const { id, ref } = await invoice();
    paystack.pay(ref);
    const realFetch = paystack.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      new URL(String(input)).pathname === "/transaction" ? Promise.reject(new TypeError("down")) : realFetch(input, init));
    const { body } = await check({ invoice_id: id });
    expect(body.status).toBe("paid");
    expect(body.summary).toContain("couldn't check for a second payment");
  });

  it("finds an invoice by part of the customer name", async () => {
    const { id } = await invoice();
    expect((await check({ customer_name: "tunde" })).body.invoice_id).toBe(id);
  });

  it("lists the matches when a name is ambiguous", async () => {
    await invoice();
    await invoice();
    const { body } = await check({ customer_name: "Tunde" });
    expect(body).toMatchObject({ ok: false, error: { code: "AMBIGUOUS" } });
    expect(body.error!.message_for_agent).toContain("INV-001");
    expect(body.error!.message_for_agent).toContain("INV-002");
  });

  it("skips a cancelled invoice when matching by name", async () => {
    const cancelled = await invoice("Big Joe");
    db.raw.prepare("UPDATE invoices SET status = 'cancelled' WHERE id = ?").run(cancelled.id);
    const current = await invoice("Big Joe");
    const { body } = await check({ customer_name: "big joe" });
    expect(body).toMatchObject({ ok: true, invoice_id: current.id });
  });

  it("still finds a cancelled invoice when it is the only match", async () => {
    const { id } = await invoice("Big Joe");
    db.raw.prepare("UPDATE invoices SET status = 'cancelled' WHERE id = ?").run(id);
    expect((await check({ customer_name: "Big Joe" })).body).toMatchObject({ ok: true, invoice_id: id });
  });

  it("keeps a paid_after_cancel invoice in the name match", async () => {
    const flagged = await invoice("Bisi Ade");
    db.raw.prepare("UPDATE invoices SET status = 'paid_after_cancel' WHERE id = ?").run(flagged.id);
    await invoice("Bisi Ade");
    const { body } = await check({ customer_name: "Bisi" });
    expect(body).toMatchObject({ ok: false, error: { code: "AMBIGUOUS" } });
    expect(body.error!.message_for_agent).toContain(flagged.id);
  });

  it.each([
    [{ invoice_id: "INV-999" }, "NOT_FOUND"],
    [{ customer_name: "Nobody" }, "NOT_FOUND"],
    [{ invoice_id: "hello" }, "VALIDATION"],
    [{}, "VALIDATION"],
  ])("returns an error for %j", async (input, code) => {
    expect((await check(input)).body).toMatchObject({ ok: false, error: { code } });
  });

  it("accepts loose invoice ids like 'inv 1'", async () => {
    await invoice();
    expect((await check({ invoice_id: "inv 1" })).body.invoice_id).toBe("INV-001");
  });
});
