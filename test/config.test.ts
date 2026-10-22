import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config";
import app from "../src/index";
import { fakeDb, testEnv } from "./helpers";

describe("loadConfig", () => {
  it("parses a valid test environment", () => {
    expect(loadConfig(testEnv())).toMatchObject({ refundLimitNaira: 100000, businessName: "Adunni Events" });
  });

  it.each([
    ["live key", { PAYSTACK_SECRET_KEY: "sk_live_abc" }],
    ["missing key", { PAYSTACK_SECRET_KEY: undefined }],
    ["short tool key", { TOOL_API_KEY: "short" }],
    ["bad refund limit", { REFUND_LIMIT_NAIRA: "lots" }],
    ["empty business name", { BUSINESS_NAME: " " }],
  ])("rejects %s", (_label, overrides) => {
    expect(() => loadConfig(testEnv(overrides))).toThrow(ConfigError);
  });

  it("never puts the secret in the error message", () => {
    expect.assertions(1);
    try {
      loadConfig(testEnv({ PAYSTACK_SECRET_KEY: "sk_live_SECRET123" }));
    } catch (err) {
      expect((err as Error).message).not.toContain("SECRET123");
    }
  });
});

describe("app with bad config", () => {
  it("refuses every request with a live key, even /health", async () => {
    const res = await app.request("/health", {}, testEnv({ PAYSTACK_SECRET_KEY: "sk_live_abc" }));
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("sk_live");
  });

  it("reports 503 from /health when D1 is unreachable", async () => {
    const res = await app.request("/health", {}, testEnv({ DB: fakeDb({ fail: true }) }));
    expect(res.status).toBe(503);
  });
});
