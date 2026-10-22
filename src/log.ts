// Structured logs. Only pass safe fields: tool name, invoice id, Paystack reference,
// status codes, outcome codes and durations. Never emails, keys or raw Paystack bodies.

type LogField = string | number | boolean | null | undefined;

export function log(event: string, fields: Record<string, LogField> = {}): void {
  console.log(JSON.stringify({ event, ...fields }));
}
