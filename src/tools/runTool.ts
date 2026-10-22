// Shared plumbing for tool routes: build deps, time and log the call, and turn
// ToolErrors (including bad input) into HTTP 200 { ok:false, error } bodies.
import type { Hook } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { AppEnv } from "../config";
import { ToolError, toolErrorBody } from "../errors";
import type { Deps } from "../invoices/service";
import { log } from "../log";
import { PaystackClient } from "../paystack/client";

/** Whole-tool budget. Chord gives a chat turn 60s including the model's own time. */
const TOOL_BUDGET_MS = 18_000;

export function toolDeps(c: Context<AppEnv>): Deps {
  const config = c.get("config");
  const paystack = new PaystackClient({ secretKey: config.paystackSecretKey, deadline: Date.now() + TOOL_BUDGET_MS });
  return { db: c.env.DB, paystack, config };
}

export async function runTool<T extends object>(c: Context<AppEnv>, tool: string, fn: (deps: Deps) => Promise<T>) {
  const started = Date.now();
  try {
    const result = await fn(toolDeps(c));
    log("tool_call", { tool, outcome: "ok", ms: Date.now() - started });
    return c.json({ ok: true, ...result }, 200);
  } catch (err) {
    if (!(err instanceof ToolError)) throw err;
    log("tool_call", { tool, outcome: err.code, ms: Date.now() - started });
    return c.json(toolErrorBody(err), 200);
  }
}

/** Zod validation failures become VALIDATION results the model can read and fix. */
export const validationHook: Hook<unknown, AppEnv, string, unknown> = (result, c) => {
  if (result.success) return;
  const details = result.error.issues
    .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
    .join("; ");
  log("tool_call", { tool: c.req.path.replace("/tools/", ""), outcome: "VALIDATION" });
  return c.json(toolErrorBody(new ToolError("VALIDATION", `Some details are missing or wrong (${details}).`)), 200);
};
