import { describe, expect, it } from "vitest";
import { ToolError } from "../src/errors";
import { PaystackClient } from "../src/paystack/client";
import { FakePaystack, json } from "./fakePaystack";

function setup(opts: { timeoutMs?: number; deadline?: number } = {}) {
  const fake = new FakePaystack();
  const client = new PaystackClient({ secretKey: "sk_test_x", fetch: fake.fetch, retryDelayMs: 0, timeoutMs: 50, ...opts });
  return { fake, client };
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(ToolError);
  return (err as ToolError).code;
}

const init = { email: "a@example.com", amountKobo: 8_500_000, reference: "INV-001-ab", invoiceId: "INV-001" };

describe("PaystackClient", () => {
  it("sends the bearer key and kobo amount, returns data", async () => {
    const { fake, client } = setup();
    const data = await client.initialize(init);
    expect(data.authorization_url).toContain("INV-001-ab");
    expect(fake.calls[0]).toMatchObject({ auth: "Bearer sk_test_x", body: { amount: 8_500_000, metadata: { invoice_id: "INV-001" } } });
  });

  it("verify returns each status as Paystack reports it", async () => {
    const { fake, client } = setup();
    await client.initialize(init);
    expect((await client.verify("INV-001-ab")).status).toBe("abandoned");
    fake.setStatus("INV-001-ab", "failed");
    expect((await client.verify("INV-001-ab")).status).toBe("failed");
    fake.pay("INV-001-ab");
    expect((await client.verify("INV-001-ab")).status).toBe("success");
  });

  it("retries once after a 5xx and succeeds", async () => {
    const { fake, client } = setup();
    fake.inject.push(502);
    await client.initialize(init);
    expect(fake.calls).toHaveLength(2);
  });

  it("retries once after a network error and succeeds", async () => {
    const { fake, client } = setup();
    fake.inject.push("network");
    await client.initialize(init);
    expect(fake.calls).toHaveLength(2);
  });

  it("gives up after two 5xx with PAYSTACK_UNAVAILABLE", async () => {
    const { fake, client } = setup();
    fake.inject.push(500, 503);
    expect(await codeOf(client.verify("x"))).toBe("PAYSTACK_UNAVAILABLE");
    expect(fake.calls).toHaveLength(2);
  });

  it("times out each attempt and reports PAYSTACK_UNAVAILABLE", async () => {
    const { fake, client } = setup({ timeoutMs: 20 });
    fake.inject.push("hang", "hang");
    expect(await codeOf(client.verify("x"))).toBe("PAYSTACK_UNAVAILABLE");
    expect(fake.calls).toHaveLength(2);
  });

  it("never retries a 4xx and reports PAYSTACK_REJECTED with Paystack's message", async () => {
    const { fake, client } = setup();
    const err = await client.verify("missing").catch((e: ToolError) => e);
    expect(err).toMatchObject({ code: "PAYSTACK_REJECTED" });
    expect((err as ToolError).messageForAgent).toContain("Transaction reference not found");
    expect(fake.calls).toHaveLength(1);
  });

  it("treats 429 as unavailable without retrying", async () => {
    const client = new PaystackClient({ secretKey: "sk_test_x", fetch: async () => json(429, { status: false, message: "Too many" }) });
    expect(await codeOf(client.verify("x"))).toBe("PAYSTACK_UNAVAILABLE");
  });

  it("rejects a 200 whose body says status:false", async () => {
    const client = new PaystackClient({ secretKey: "sk_test_x", fetch: async () => json(200, { status: false, message: "Invalid key" }) });
    expect(await codeOf(client.verify("x"))).toBe("PAYSTACK_REJECTED");
  });

  it("refund sends only the transaction (full refund) and is never retried", async () => {
    const { fake, client } = setup();
    fake.injectRefund.push(502);
    expect(await codeOf(client.refund("INV-001-ab"))).toBe("PAYSTACK_UNAVAILABLE");
    expect(fake.calls).toMatchObject([{ method: "POST", path: "/refund", body: { transaction: "INV-001-ab" } }]);
  });

  it("does not start a call once the deadline has passed", async () => {
    const { fake, client } = setup({ deadline: Date.now() - 1 });
    expect(await codeOf(client.verify("x"))).toBe("PAYSTACK_UNAVAILABLE");
    expect(fake.calls).toHaveLength(0);
  });
});
