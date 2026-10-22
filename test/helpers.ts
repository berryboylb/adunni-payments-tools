import type { Env } from "../src/config";
import app from "../src/index";

export const TEST_TOOL_KEY = "test-tool-key-0123456789abcdef";

/** Minimal D1 stand-in: enough for /health. Tool tests use sqliteD1() from ./d1. */
export function fakeDb(opts: { fail?: boolean } = {}): D1Database {
  const stmt = {
    first: async () => {
      if (opts.fail) throw new Error("D1 down");
      return { 1: 1 };
    },
  };
  return { prepare: () => stmt } as unknown as D1Database;
}

export function testEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: fakeDb(),
    PAYSTACK_SECRET_KEY: "sk_test_fake_key_for_tests",
    TOOL_API_KEY: TEST_TOOL_KEY,
    REFUND_LIMIT_NAIRA: "100000",
    BUSINESS_NAME: "Adunni Events",
    ...overrides,
  };
}

/** Loose view of a tool's JSON body; each test asserts the fields it cares about. */
export type ToolBody = { ok: boolean; error?: { code: string; message_for_agent: string } } & Record<string, any>;

/** POST a tool call through the real app (auth, validation, routing). */
export async function callTool(env: Env, tool: string, body: unknown, key: string = TEST_TOOL_KEY) {
  const res = await app.request(
    `/tools/${tool}`,
    { method: "POST", headers: { "Content-Type": "application/json", "X-Tool-Key": key }, body: JSON.stringify(body) },
    env,
  );
  return { status: res.status, body: (await res.json()) as ToolBody };
}
