// X-Tool-Key check for /tools/*. Chord sends the shared secret in this header.
import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "./config";
import { UNAUTHORIZED_BODY } from "./errors";

export const TOOL_KEY_HEADER = "X-Tool-Key";

export const requireToolKey: MiddlewareHandler<AppEnv> = async (c, next) => {
  const provided = c.req.header(TOOL_KEY_HEADER) ?? "";
  const expected = c.get("config").toolApiKey;
  if (!(await safeEqual(provided, expected))) {
    return c.json(UNAUTHORIZED_BODY, 401);
  }
  await next();
};

/**
 * Constant-time string comparison. Both sides are hashed first so the loop always
 * runs over 32 bytes: no early exit and no leak of the expected key's length.
 */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([sha256(a), sha256(b)]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) {
    diff |= ha[i]! ^ hb[i]!;
  }
  return diff === 0;
}

async function sha256(s: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return new Uint8Array(digest);
}
