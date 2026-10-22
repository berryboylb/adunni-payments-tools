import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sqliteD1 } from "./d1";
import { FakePaystack } from "./fakePaystack";
import { greetingName } from "../src/tools/draftReminder";
import { callTool, testEnv } from "./helpers";

let paystack: FakePaystack;
let db: ReturnType<typeof sqliteD1>;
const env = () => testEnv({ DB: db });

async function invoice(due = "2026-10-23") {
  const { body } = await callTool(env(), "create_invoice", {
    customer_name: "Tunde Bakare",
    customer_email: "customer@example.com",
    amount_naira: 85000,
    description: "chairs and canopy",
    due_date: due,
  });
  return { id: body.invoice_id as string, ref: paystack.referenceFor(body.invoice_id), url: body.payment_url as string };
}

const draft = (invoice_id: string) => callTool(env(), "draft_reminder", { invoice_id });
const reminderCount = () => (db.raw.prepare("SELECT COUNT(*) AS n FROM reminders").get() as { n: number }).n;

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

describe("draft_reminder", () => {
  it("drafts a warm reminder with the amount, due date and the stored payment link", async () => {
    const { id, url } = await invoice();
    const { body } = await draft(id);
    expect(body).toMatchObject({ ok: true, invoice_id: id, status: "open", amount_formatted: "₦85,000", reminders_drafted_before: 0 });
    expect(body.message_to_forward).toBe(
      "Good day Tunde, I hope you're keeping well. Just a gentle reminder that invoice INV-001 from Adunni Events for " +
      "chairs and canopy (₦85,000) is due on Fri 23 Oct. You can pay securely with Paystack here: " +
      `${url}. If you've already paid, please ignore this message. Thank you!`,
    );
    expect(reminderCount()).toBe(1);
  });

  it("never creates a new payment link", async () => {
    const { id } = await invoice();
    await draft(id);
    expect(paystack.calls.filter((c) => c.path === "/transaction/initialize")).toHaveLength(1);
  });

  it("counts reminders drafted before", async () => {
    const { id } = await invoice();
    await draft(id);
    await draft(id);
    expect((await draft(id)).body.reminders_drafted_before).toBe(2);
  });

  it("says 'due today' on the due date", async () => {
    const { id } = await invoice("2026-10-22");
    expect((await draft(id)).body.message_to_forward).toContain("is due today. You can pay");
  });

  it("words an overdue reminder differently", async () => {
    const { id } = await invoice();
    vi.setSystemTime(new Date("2026-10-26T09:00:00Z"));
    const { body } = await draft(id);
    expect(body.status).toBe("overdue");
    expect(body.message_to_forward).toContain("was due on Fri 23 Oct. Kindly make the payment when you can");
  });

  it("ALREADY_PAID when Paystack shows it paid, even if our records don't know yet", async () => {
    const { id, ref } = await invoice();
    paystack.pay(ref);
    expect((await draft(id)).body).toMatchObject({ ok: false, error: { code: "ALREADY_PAID" } });
    expect(reminderCount()).toBe(0);
  });

  it("ALREADY_CANCELLED for a cancelled invoice", async () => {
    const { id } = await invoice();
    db.raw.prepare("UPDATE invoices SET status = 'cancelled' WHERE id = ?").run(id);
    expect((await draft(id)).body).toMatchObject({ ok: false, error: { code: "ALREADY_CANCELLED" } });
  });

  it("ALREADY_PAID for a cancelled invoice the customer paid anyway", async () => {
    const { id, ref } = await invoice();
    db.raw.prepare("UPDATE invoices SET status = 'cancelled' WHERE id = ?").run(id);
    paystack.pay(ref);
    expect((await draft(id)).body).toMatchObject({ ok: false, error: { code: "ALREADY_PAID" } });
  });

  it("drafts nothing when Paystack can't be reached", async () => {
    const { id } = await invoice();
    paystack.inject.push(500, 500);
    const { body } = await draft(id);
    expect(body).toMatchObject({ ok: false, error: { code: "PAYSTACK_UNAVAILABLE" } });
    expect(body.error!.message_for_agent).toContain("I haven't drafted a reminder");
    expect(reminderCount()).toBe(0);
  });

  it.each([
    ["Tunde Bakare", "Tunde"],
    ["Mrs Folake Adeyemi", "Mrs Adeyemi"],
    ["Dr. Ngozi Okonjo", "Dr. Okonjo"],
    ["Chief", "Chief"],
  ])("greets %s as %s", (name, expected) => {
    expect(greetingName(name)).toBe(expected);
  });

  it("NOT_FOUND for an unknown invoice", async () => {
    expect((await draft("INV-404")).body).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
  });
});
