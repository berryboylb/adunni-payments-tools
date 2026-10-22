// Reads the Worker environment once per request and turns it into a typed Config.
// Workers have no "startup" hook, so "refuse to start" means: every request fails
// with a 500 until the configuration is fixed. Secrets are never echoed in errors.

export type Env = {
  DB: D1Database;
  PAYSTACK_SECRET_KEY?: string;
  TOOL_API_KEY?: string;
  REFUND_LIMIT_NAIRA?: string;
  BUSINESS_NAME?: string;
};

export type Config = {
  paystackSecretKey: string;
  toolApiKey: string;
  refundLimitNaira: number;
  businessName: string;
};

/** Hono generics shared by every route and middleware. */
export type AppEnv = { Bindings: Env; Variables: { config: Config } };

export class ConfigError extends Error {
  override name = "ConfigError";
}

const MIN_TOOL_KEY_LENGTH = 16;

export function loadConfig(env: Env): Config {
  const paystackSecretKey = env.PAYSTACK_SECRET_KEY?.trim() ?? "";
  if (!paystackSecretKey) {
    throw new ConfigError("PAYSTACK_SECRET_KEY is not set");
  }
  if (!paystackSecretKey.startsWith("sk_test_")) {
    throw new ConfigError("PAYSTACK_SECRET_KEY must be a Paystack TEST key (sk_test_...)");
  }

  const toolApiKey = env.TOOL_API_KEY ?? "";
  if (toolApiKey.length < MIN_TOOL_KEY_LENGTH) {
    throw new ConfigError(`TOOL_API_KEY must be at least ${MIN_TOOL_KEY_LENGTH} characters`);
  }

  const refundLimitNaira = Number(env.REFUND_LIMIT_NAIRA);
  if (!Number.isSafeInteger(refundLimitNaira) || refundLimitNaira <= 0) {
    throw new ConfigError("REFUND_LIMIT_NAIRA must be a positive whole number");
  }

  const businessName = env.BUSINESS_NAME?.trim() ?? "";
  if (!businessName) {
    throw new ConfigError("BUSINESS_NAME is not set");
  }

  return { paystackSecretKey, toolApiKey, refundLimitNaira, businessName };
}
