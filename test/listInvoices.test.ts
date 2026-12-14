import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { sqliteD1 } from "./d1";
import { FakePaystack } from "./fakePaystack";
import { callTool, TEST_TOOL_KEY, testEnv, type ToolBody } from "./helpers";

let paystack: FakePaystack;
let db: ReturnType<typeof sqliteD1>;
const env = () => testEnv({ DB: db });

async function invoice(name: string, amountNaira: number, due: string) {
  const { body } = await callTool(env(), "create_invoice", {
    customer_name: name,
    customer_email: "customer@example.com",
    amount_naira: amountNaira,
    description: "event rentals",
    due_date: due,
    owner_confirmed: true, // setup makes several invoices for one customer on purpose
  });
  return { id: body.invoice_id as string, ref: paystack.referenceFor(body.invoice_id) };
}

const list = (filter?: string) => callTool(env(), "list_invoices", filter ? { filter } : {});
const ids = (body: ToolBody) => (body.invoices as { invoice_id: string }[]).map((i) => i.invoice_id);
const verifyCalls = () => paystack.calls.filter((c) => c.path.startsWith("/transaction/verify/"));
const setStatus = (id: string, status: string) => db.raw.prepare("UPDATE invoices SET status = ? WHERE id = ?").run(status, id);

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

describe("list_invoices", () => {
  /** INV-001 overdue by 3 days, INV-002 open, INV-003 paid, INV-004 cancelled (as of Sun 25 Oct). */
  async function mixedBook() {
    const a = await invoice("Tunde Bakare", 85000, "2026-10-22");
    const b = await invoice("Chioma Obi", 40000, "2026-10-30");
    const c = await invoice("Emeka Eze", 120000, "2026-10-24");
    const d = await invoice("Bisi Ade", 15000, "2026-10-26");
    paystack.pay(c.ref);
    setStatus(d.id, "cancelled");
    vi.setSystemTime(new Date("2026-10-25T09:00:00Z"));
    return { a, b, c, d };
  }

  it("by default lists unpaid invoices, soonest due first, with days overdue and the total outstanding", async () => {
    await mixedBook();
    const { body } = await list();
    expect(body.ok).toBe(true);
    expect(body.invoices).toEqual([
      { invoice_id: "INV-001", customer_name: "Tunde Bakare", amount_naira: 85000, amount_formatted: "₦85,000", due_date: "2026-10-22",
        due_date_display: "Thu 22 Oct", status: "overdue", days_overdue: 3, unverified: false },
      { invoice_id: "INV-002", customer_name: "Chioma Obi", amount_naira: 40000, amount_formatted: "₦40,000", due_date: "2026-10-30",
        due_date_display: "Fri 30 Oct", status: "open", days_overdue: 0, unverified: false },
    ]);
    expect(body.total_outstanding).toEqual({ amount_naira: 125000, amount_formatted: "₦125,000" });
    expect(body.summary).toContain("₦125,000 is outstanding across 2 unpaid invoices, 1 of them overdue.");
  });

  it("checks with Paystack first, so a newly paid invoice moves to paid", async () => {
    const { a } = await mixedBook();
    paystack.pay(a.ref); // paid, but we haven't heard yet
    expect(ids((await list()).body)).toEqual(["INV-002"]);
    expect(ids((await list("paid")).body)).toEqual(["INV-001", "INV-003"]);
    expect(db.raw.prepare("SELECT status FROM invoices WHERE id = 'INV-001'").get()).toEqual({ status: "paid" });
  });

  it.each([
    ["overdue", ["INV-001"]],
    ["paid", ["INV-003"]],
    ["all", ["INV-001", "INV-003", "INV-004", "INV-002"]],
  ])("filter %s", async (filter, expected) => {
    await mixedBook();
    expect(ids((await list(filter)).body)).toEqual(expected);
  });

  it("only re-checks invoices not known to be paid", async () => {
    const { a, b, d } = await mixedBook();
    await list(); // learns that INV-003 is paid
    paystack.calls.length = 0;
    await list("all");
    expect(verifyCalls().map((c) => c.path).sort()).toEqual([a, b, d].map((x) => `/transaction/verify/${x.ref}`).sort());
  });

  it("flags a cancelled invoice that got paid, and shows it by default", async () => {
    const { d } = await mixedBook();
    paystack.pay(d.ref);
    const { body } = await list();
    expect(body.invoices.find((i: { invoice_id: string }) => i.invoice_id === d.id)).toMatchObject({ status: "paid_after_cancel" });
    expect(body.summary).toContain("INV-004 (Bisi Ade) was cancelled but Paystack shows it paid; ask Adunni whether to refund or reopen it.");
    expect(body.total_outstanding.amount_naira).toBe(125000); // not counted as owed
  });

  it("still answers when Paystack fails for one invoice, marking it unverified", async () => {
    const { b } = await mixedBook();
    const realFetch = paystack.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes(b.ref) ? Promise.reject(new TypeError("down")) : realFetch(input, init));
    const { body } = await list();
    expect(body.invoices.map((i: { unverified: boolean }) => i.unverified)).toEqual([false, true]);
    expect(body.summary).toContain("I couldn't check INV-002 with Paystack just now, so its status is from our records.");
  });

  it("runs at most 5 Paystack calls at once", async () => {
    for (let i = 0; i < 12; i++) await invoice(`Customer ${i}`, 1000, "2026-10-30");
    paystack.delayMs = 5;
    paystack.maxInFlight = 0;
    await list();
    expect(verifyCalls()).toHaveLength(12);
    expect(paystack.maxInFlight).toBe(5);
  });

  it("says so when there are no invoices", async () => {
    const { body } = await list();
    expect(body).toMatchObject({ ok: true, invoices: [], total_outstanding: { amount_naira: 0, amount_formatted: "₦0" } });
    expect(body.summary).toContain("No open invoices.");
  });

  it("accepts a call with no body at all", async () => {
    await mixedBook();
    const res = await app.request("/tools/list_invoices", { method: "POST", headers: { "X-Tool-Key": TEST_TOOL_KEY } }, env());
    expect(ids((await res.json()) as ToolBody)).toEqual(["INV-001", "INV-002"]);
  });

  it("rejects an unknown filter", async () => {
    expect((await list("unpaid")).body).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
  });
});
