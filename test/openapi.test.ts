import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import app from "../src/index";
import { openApiDocument } from "../src/openapi";
import { testEnv } from "./helpers";

const TOOLS = ["create_invoice", "check_payment", "list_invoices", "draft_reminder", "refund_duplicate", "cancel_invoice"];

async function fetchDoc() {
  const res = await app.request("https://tools.example.workers.dev/openapi.json", {}, testEnv());
  return { status: res.status, doc: (await res.json()) as Record<string, any> };
}

describe("GET /openapi.json", () => {
  it("is served without X-Tool-Key as OpenAPI 3.0, pointing at the host that served it", async () => {
    const { status, doc } = await fetchDoc();
    expect(status).toBe(200);
    expect(doc.openapi).toBe("3.0.3");
    expect(doc.servers).toEqual([{ url: "https://tools.example.workers.dev" }]);
    expect(doc.components.securitySchemes.ToolKey).toMatchObject({ type: "apiKey", in: "header", name: "X-Tool-Key" });
  });

  it("has one operation per tool, named after it, with a summary and description, behind the key", async () => {
    const { doc } = await fetchDoc();
    const ops = Object.entries(doc.paths).flatMap(([path, methods]) => Object.values(methods as object).map((op) => ({ path, ...op })));
    expect(ops.map((o) => o.operationId).sort()).toEqual([...TOOLS].sort());
    for (const op of ops) {
      expect(op.path).toBe(`/tools/${op.operationId}`);
      expect(op.summary.length).toBeGreaterThan(10);
      expect(op.description.length).toBeGreaterThan(50);
      expect(op.security).toEqual([{ ToolKey: [] }]);
    }
  });

  it("uses plain schemas only (no oneOf/anyOf/allOf/$ref)", async () => {
    const { doc } = await fetchDoc();
    expect(JSON.stringify(doc)).not.toMatch(/"(oneOf|anyOf|allOf|\$ref|exclusiveMinimum|exclusiveMaximum)"/);
  });

  it("matches the committed openapi.json (run npm run openapi -- <url> after changing a tool)", () => {
    const committed = JSON.parse(readFileSync(new URL("../openapi.json", import.meta.url), "utf8"));
    const fresh = openApiDocument(app, committed.servers[0].url);
    expect(committed).toEqual(JSON.parse(JSON.stringify(fresh)));
  });
});
