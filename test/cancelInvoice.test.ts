import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sqliteD1 } from "./d1";
import { FakePaystack } from "./fakePaystack";
import { callTool, testEnv } from "./helpers";

let paystack: FakePaystack;
let db: ReturnType<typeof sqliteD1>;
const env = () => testEnv({ DB: db });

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

const cancel = (invoice_id: string, owner_confirmed = true, reason = "Event postponed") =>
  callTool(env(), "cancel_invoice", { invoice_id, reason, owner_confirmed });
const row = (id: string) =>
  db.raw.prepare("SELECT status, cancelled_at, cancel_reason FROM invoices WHERE id = ?").get(id) as Record<string, string | null> | undefined;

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

describe("cancel_invoice", () => {
  it("cancels an unpaid invoice once confirmed, keeping the row and the reason", async () => {
    const { id } = await invoice();
    const { body } = await cancel(id);
    expect(body).toMatchObject({ ok: true, invoice_id: id, status: "cancelled", amount_formatted: "₦15,000", cancelled_at: "2026-10-22T09:00:00.000Z" });
    expect(body.message_for_owner).toContain("Paystack can't switch off the payment link");
    expect(row(id)).toEqual({ status: "cancelled", cancelled_at: "2026-10-22T09:00:00.000Z", cancel_reason: "Event postponed" });
  });

  it("can cancel an overdue invoice", async () => {
    const { id } = await invoice();
    vi.setSystemTime(new Date("2026-10-28T09:00:00Z"));
    expect((await cancel(id)).body).toMatchObject({ ok: true, status: "cancelled" });
  });

  it("NEEDS_APPROVAL without owner_confirmed, naming the invoice, customer, amount and due date", async () => {
    const { id } = await invoice();
    const { body } = await cancel(id, false);
    expect(body).toMatchObject({ ok: false, error: { code: "NEEDS_APPROVAL" } });
    expect(body.error!.message_for_agent).toContain("cancel INV-001 for Bisi Ade (₦15,000, due Mon 26 Oct)");
    expect(row(id)!.status).toBe("open");
  });

  it("ALREADY_CANCELLED without asking Paystack again", async () => {
    const { id } = await invoice();
    await cancel(id);
    const callsBefore = paystack.calls.length;
    const { body } = await cancel(id);
    expect(body).toMatchObject({ ok: false, error: { code: "ALREADY_CANCELLED" } });
    expect(body.error!.message_for_agent).toContain("already cancelled on Thu 22 Oct");
    expect(paystack.calls).toHaveLength(callsBefore);
  });

  it("ALREADY_PAID when Paystack shows it paid, even if our records don't know yet", async () => {
    const { id, ref } = await invoice();
    paystack.pay(ref);
    const { body } = await cancel(id);
    expect(body).toMatchObject({ ok: false, error: { code: "ALREADY_PAID" } });
    expect(body.error!.message_for_agent).toContain("that is a refund, so hand it over to a person");
    expect(row(id)!.status).toBe("paid");
  });

  it("checks payment before asking for approval", async () => {
    const { id, ref } = await invoice();
    paystack.pay(ref);
    expect((await cancel(id, false)).body).toMatchObject({ ok: false, error: { code: "ALREADY_PAID" } });
  });

  it("doesn't cancel when Paystack can't be reached", async () => {
    const { id } = await invoice();
    paystack.inject.push(500, 500);
    const { body } = await cancel(id);
    expect(body).toMatchObject({ ok: false, error: { code: "PAYSTACK_UNAVAILABLE" } });
    expect(body.error!.message_for_agent).toContain("I haven't cancelled it");
    expect(row(id)!.status).toBe("open");
  });

  it("a payment after cancelling shows up as paid_after_cancel", async () => {
    const { id, ref } = await invoice();
    await cancel(id);
    paystack.pay(ref); // the link still works
    const { body } = await callTool(env(), "check_payment", { invoice_id: id });
    expect(body).toMatchObject({ status: "paid", invoice_status: "paid_after_cancel" });
    expect(body.summary).toContain("refund or reopen");
    expect((await cancel(id)).body).toMatchObject({ ok: false, error: { code: "ALREADY_CANCELLED" } });
  });

  it.each([
    [{ invoice_id: "INV-404", reason: "x y", owner_confirmed: true }, "NOT_FOUND"],
    [{ invoice_id: "INV-001", owner_confirmed: true }, "VALIDATION"],
    [{ invoice_id: "INV-001", reason: "Event postponed" }, "VALIDATION"],
  ])("returns an error for %j", async (input, code) => {
    await invoice();
    expect((await callTool(env(), "cancel_invoice", input)).body).toMatchObject({ ok: false, error: { code } });
  });
});
