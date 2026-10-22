import { describe, expect, it } from "vitest";
import { safeEqual } from "../src/auth";
import app from "../src/index";
import { TEST_TOOL_KEY, testEnv } from "./helpers";

describe("safeEqual", () => {
  it("matches identical strings only", async () => {
    expect(await safeEqual("abc", "abc")).toBe(true);
    expect(await safeEqual("abc", "abd")).toBe(false);
    expect(await safeEqual("abc", "abcd")).toBe(false);
    expect(await safeEqual("", "abc")).toBe(false);
  });
});

describe("X-Tool-Key on /tools/*", () => {
  const call = (headers: Record<string, string>) =>
    app.request("/tools/anything", { method: "POST", headers }, testEnv());

  it("returns 401 when the header is missing", async () => {
    const res = await call({});
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ ok: false, error: { code: "UNAUTHORIZED" } });
  });

  it("returns 401 for a wrong key", async () => {
    const res = await call({ "X-Tool-Key": "wrong-key-wrong-key-wrong" });
    expect(res.status).toBe(401);
  });

  it("lets a correct key through (no tool route yet, so 404)", async () => {
    const res = await call({ "X-Tool-Key": TEST_TOOL_KEY });
    expect(res.status).toBe(404);
  });

  it("does not require the key for /health", async () => {
    const res = await app.request("/health", {}, testEnv());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, paystack_mode: "test", db: "ok" });
  });
});
