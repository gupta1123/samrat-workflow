export function normalizeRef(value: unknown): string {
  return String(value ?? "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

/**
 * Stores add a part suffix when one invoice arrives on several trucks:
 * "2413387831-2" on a receipt is part 2 of invoice 2413387831.
 */
export function invoicePart(sapRef: unknown, invoiceNumber: unknown) {
  const match = String(sapRef ?? "")
    .trim()
    .match(/^(.*?)\s*[-/]\s*(\d{1,2})$/);
  const base = normalizeRef(invoiceNumber);
  return match && base && normalizeRef(match[1]) === base ? match[2] : null;
}
