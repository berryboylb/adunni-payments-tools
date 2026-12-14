// One error type for tools. Business failures are returned as HTTP 200 with
// { ok: false, error: { code, message_for_agent } } so the model always gets a readable result.

export const TOOL_ERROR_CODES = [
  "VALIDATION",
  "NOT_FOUND",
  "AMBIGUOUS",
  "PAYSTACK_UNAVAILABLE",
  "PAYSTACK_REJECTED",
  "NOT_A_DUPLICATE",
  "NEEDS_APPROVAL",
  "OVER_REFUND_LIMIT",
  "ALREADY_PAID",
  "ALREADY_CANCELLED",
] as const;

export type ToolErrorCode = (typeof TOOL_ERROR_CODES)[number];

export class ToolError extends Error {
  override name = "ToolError";

  constructor(
    readonly code: ToolErrorCode,
    /** One plain sentence the agent can relay to Adunni or act on. */
    readonly messageForAgent: string,
  ) {
    super(`${code}: ${messageForAgent}`);
  }
}

export type ToolErrorBody = {
  ok: false;
  error: { code: ToolErrorCode; message_for_agent: string };
};

export function toolErrorBody(err: ToolError): ToolErrorBody {
  return { ok: false, error: { code: err.code, message_for_agent: err.messageForAgent } };
}

/** Body for the 401 returned by auth. Not a business error, so it has its own code. */
export const UNAUTHORIZED_BODY = {
  ok: false,
  error: { code: "UNAUTHORIZED", message_for_agent: "The tool service rejected the API key." },
} as const;
