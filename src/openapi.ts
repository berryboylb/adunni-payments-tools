// The OpenAPI 3.0 document Chord imports as "Custom tools (API)". Each tool route is one
// operation (operationId = tool name); their summaries and descriptions are what Chord's AI reads.
import type { OpenAPIHono } from "@hono/zod-openapi";
import { TOOL_KEY_HEADER } from "./auth";
import type { AppEnv } from "./config";

export const OPENAPI_PATH = "/openapi.json";

export function registerOpenApi(app: OpenAPIHono<AppEnv>): void {
  app.openAPIRegistry.registerComponent("securitySchemes", "ToolKey", {
    type: "apiKey",
    in: "header",
    name: TOOL_KEY_HEADER,
    description: "Shared secret; must match the Worker's TOOL_API_KEY.",
  });
  // No auth: the document holds no secrets. The server URL is whatever host served it.
  app.get(OPENAPI_PATH, (c) => c.json(openApiDocument(app, new URL(c.req.url).origin)));
}

export function openApiDocument(app: OpenAPIHono<AppEnv>, serverUrl: string) {
  return app.getOpenAPIDocument({
    openapi: "3.0.3",
    info: {
      title: "Adunni Events payments tools",
      version: "0.1.0",
      description:
        "Invoices and Paystack payments for Adunni Events. Every tool answers HTTP 200 with ok:true and its fields, or " +
        "ok:false with error.code and error.message_for_agent. Paystack is the only proof of payment.",
    },
    servers: [{ url: serverUrl }],
  });
}
