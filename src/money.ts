// The only place that converts between naira and kobo.
// Storage and Paystack use kobo (integer). The agent sees naira plus a "₦85,000" string.

const KOBO_PER_NAIRA = 100;

/** Whole naira -> kobo. Rejects fractions, negatives and unsafe numbers. */
export function nairaToKobo(naira: number): number {
  if (!Number.isSafeInteger(naira) || naira < 0) {
    throw new RangeError(`naira must be a non-negative whole number, got ${naira}`);
  }
  const kobo = naira * KOBO_PER_NAIRA;
  if (!Number.isSafeInteger(kobo)) {
    throw new RangeError(`amount too large: ${naira}`);
  }
  return kobo;
}

/** Kobo -> naira. May be fractional (e.g. 50 kobo -> 0.5) if Paystack reports odd amounts. */
export function koboToNaira(kobo: number): number {
  assertKobo(kobo);
  return kobo / KOBO_PER_NAIRA;
}

/** Kobo -> "₦85,000" (or "₦85,000.50" when there are kobo). */
export function formatNaira(kobo: number): string {
  assertKobo(kobo);
  // Exact integer split; no floating-point division.
  const rest = kobo % KOBO_PER_NAIRA;
  const whole = (kobo - rest) / KOBO_PER_NAIRA;
  // Puts a comma before every group of 3 digits, counted from the right: 1500000 -> "1,500,000".
  const grouped = String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  // If there is kobo, padStart writes 5 kobo as "05", so 150005 kobo shows as "₦1,500.05", not "₦1,500.5".
  return rest === 0 ? `₦${grouped}` : `₦${grouped}.${String(rest).padStart(2, "0")}`;
}

/** The money shape every tool returns to the agent. */
export type MoneyView = { amount_naira: number; amount_formatted: string };

export function moneyView(kobo: number): MoneyView {
  return { amount_naira: koboToNaira(kobo), amount_formatted: formatNaira(kobo) };
}

function assertKobo(kobo: number): void {
  if (!Number.isSafeInteger(kobo) || kobo < 0) {
    throw new RangeError(`kobo must be a non-negative integer, got ${kobo}`);
  }
}
