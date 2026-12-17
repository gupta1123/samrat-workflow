import type { PlannedPayload } from "./types";

export function receiptPurchase(plan: Pick<PlannedPayload, "lines">) {
  return (
    plan.lines.length > 0 && plan.lines.every((line) => line.baseType === 20)
  );
}
export function tataReceipt(plan: Pick<PlannedPayload, "lines" | "cardCode">) {
  return receiptPurchase(plan) && /^TSPL\d+$/i.test(plan.cardCode);
}
