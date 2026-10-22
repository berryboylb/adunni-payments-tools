import { describe, expect, it } from "vitest";
import { formatNaira, koboToNaira, moneyView, nairaToKobo } from "../src/money";
import { sqliteD1 } from "./d1";

describe("nairaToKobo", () => {
  it("multiplies whole naira by 100", () => {
    expect(nairaToKobo(85000)).toBe(8_500_000);
    expect(nairaToKobo(1)).toBe(100);
    expect(nairaToKobo(0)).toBe(0);
  });

  it("rejects fractions, negatives and non-numbers", () => {
    expect(() => nairaToKobo(10.5)).toThrow(RangeError);
    expect(() => nairaToKobo(-1)).toThrow(RangeError);
    expect(() => nairaToKobo(Number.NaN)).toThrow(RangeError);
    expect(() => nairaToKobo(Number.MAX_SAFE_INTEGER)).toThrow(RangeError);
  });
});

describe("koboToNaira", () => {
  it("divides by 100", () => {
    expect(koboToNaira(8_500_000)).toBe(85000);
    expect(koboToNaira(50)).toBe(0.5);
  });

  it("rejects non-integer kobo", () => {
    expect(() => koboToNaira(1.5)).toThrow(RangeError);
    expect(() => koboToNaira(-100)).toThrow(RangeError);
  });
});

describe("formatNaira", () => {
  it.each([
    [0, "₦0"],
    [100, "₦1"],
    [99_900, "₦999"],
    [100_000, "₦1,000"],
    [8_500_000, "₦85,000"],
    [123_456_789_00, "₦123,456,789"],
    [8_500_050, "₦85,000.50"],
    [5, "₦0.05"],
  ])("formats %i kobo as %s", (kobo, expected) => {
    expect(formatNaira(kobo)).toBe(expected);
  });

  it("formats the largest safe kobo value exactly", () => {
    expect(formatNaira(Number.MAX_SAFE_INTEGER)).toBe("₦90,071,992,547,409.91");
  });

  it("rejects unsafe, fractional and negative kobo", () => {
    expect(() => formatNaira(Number.MAX_SAFE_INTEGER + 1)).toThrow(RangeError);
    expect(() => formatNaira(1.5)).toThrow(RangeError);
    expect(() => formatNaira(-1)).toThrow(RangeError);
    expect(() => formatNaira(Number.NaN)).toThrow(RangeError);
  });
});

describe("schema money checks", () => {
  it.each([
    ["invoices", "INSERT INTO invoices (id, customer_name, customer_email, amount_kobo, description, due_date, paystack_reference, created_at) VALUES ('INV-001', 'A', 'a@x.ng', ?, 'd', '2026-10-30', 'ref', 'now')"],
    ["payments", "INSERT INTO payments (paystack_reference, invoice_id, amount_kobo, status) VALUES ('ref', 'INV-001', ?, 'success')"],
    ["refunds", "INSERT INTO refunds (invoice_id, transaction_reference, amount_kobo, status, created_at) VALUES ('INV-001', 'ref', ?, 'pending', 'now')"],
  ])("%s rejects a zero or negative amount_kobo", (_table, sql) => {
    const db = sqliteD1();
    expect(() => db.raw.prepare(sql).run(0)).toThrow(/CHECK constraint failed/);
    expect(() => db.raw.prepare(sql).run(-100)).toThrow(/CHECK constraint failed/);
  });
});

describe("moneyView", () => {
  it("returns both naira and the formatted string", () => {
    expect(moneyView(8_500_000)).toEqual({ amount_naira: 85000, amount_formatted: "₦85,000" });
  });

  it("round-trips with nairaToKobo", () => {
    expect(moneyView(nairaToKobo(250000)).amount_naira).toBe(250000);
  });
});
