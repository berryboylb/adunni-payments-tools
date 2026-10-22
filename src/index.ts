import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { requireToolKey } from "./auth";
import { ConfigError, loadConfig, type AppEnv } from "./config";
import { ToolError, toolErrorBody } from "./errors";
import { registerOpenApi } from "./openapi";
import { registerCancelInvoice } from "./tools/cancelInvoice";
import { registerCheckPayment } from "./tools/checkPayment";
import { registerCreateInvoice } from "./tools/createInvoice";
import { registerDraftReminder } from "./tools/draftReminder";
import { registerListInvoices } from "./tools/listInvoices";
import { registerRefundDuplicate } from "./tools/refundDuplicate";
import { validationHook } from "./tools/runTool";
import { registerPaystackWebhook } from "./webhooks/paystack";

const app = new OpenAPIHono<AppEnv>({ defaultHook: validationHook });

// Validate config on every request; a bad config (e.g. a live Paystack key) blocks everything.
app.use("*", async (c, next) => {
  try {
    c.set("config", loadConfig(c.env));
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(JSON.stringify({ event: "config_error", message: err.message }));
      return c.json({ ok: false, error: { code: "CONFIG", message: "Service is misconfigured." } }, 500);
    }
    throw err;
  }
  await next();
});

app.use("/tools/*", requireToolKey);

app.get("/health", async (c) => {
  let db: "ok" | "error" = "ok";
  try {
    await c.env.DB.prepare("SELECT 1").first();
  } catch {
    db = "error";
  }
  const body = { ok: db === "ok", service: `${c.get("config").businessName} payments tools`, paystack_mode: "test", db };
  return c.json(body, db === "ok" ? 200 : 503);
});

registerCreateInvoice(app);
registerCheckPayment(app);
registerRefundDuplicate(app);
registerListInvoices(app);
registerDraftReminder(app);
registerCancelInvoice(app);
registerOpenApi(app);
registerPaystackWebhook(app);

app.notFound((c) => c.json({ ok: false, error: { code: "NOT_FOUND", message: "No such route." } }, 404));

app.onError((err, c) => {
  // Malformed JSON on a tool call: tell the model, don't 500.
  if (err instanceof HTTPException && err.status === 400 && c.req.path.startsWith("/tools/")) {
    return c.json(toolErrorBody(new ToolError("VALIDATION", "The request body was not valid JSON.")), 200);
  }
  console.error(JSON.stringify({ event: "unhandled_error", path: c.req.path, name: err.name }));
  return c.json({ ok: false, error: { code: "INTERNAL", message: "Unexpected server error." } }, 500);
});

export default app;
