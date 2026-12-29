import { createHash } from "node:crypto";
import { evaluateMatch } from "@/lib/sap-match/engine";
import { receiptPurchase } from "@/lib/sap-match/draft-policy";
import {
  FREIGHT_KEY,
  freightError,
  paise,
  type FreightReview,
} from "@/lib/sap-match/freight";
import type {
  MatchContext,
  MatchDecision,
  MatchInvoice,
  MatchRules,
  MatchResult,
  MatchState,
  SapReceiptLine,
} from "@/lib/sap-match/types";
import { invoiceCurrencyMatchesSap } from "./currency";
import { selectedWeights } from "./kata-weights";

// The dot keeps this out of the generic decide/undo endpoint.
export { FREIGHT_KEY };
type Match = {
  invoice: MatchInvoice;
  result: MatchResult;
  rules: MatchRules;
  state: MatchState;
};
type Input = Omit<Match, "result"> & { context: MatchContext };
const revision = (parts: unknown[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");

export function separateFreight({ result, rules, invoice }: Match) {
  return (
    result.method === "3-way" &&
    !!result.payload &&
    receiptPurchase(result.payload) &&
    rules.freightPolicy === "expense" &&
    !result.payload.freightExcluded &&
    !result.existingInvoice &&
    invoiceCurrencyMatchesSap(invoice.currency, "INR", [
      invoice.vendorGstin,
      invoice.shipToGstin,
    ])
  );
}

// Count header expenses once per distinct GRPO. A partial receipt, an incomplete
// set of charges or an ambiguous expense never offers a one-click yard amount.
function evidence(match: Match, receipts: SapReceiptLine[]) {
  const { invoice, result, state } = match;
  const plan = result.payload;
  if (!plan || !separateFreight(match)) return;
  const entries = [...new Set(plan.lines.map((l) => l.baseEntry))].sort(
    (a, b) => a - b,
  );
  const headers = entries.map(
    (entry) =>
      receipts.find((r) => r.docEntry === entry && r.cardCode === plan.cardCode)
        ?.receiptFreight,
  );
  if (headers.some((h) => !h || h.currency !== "INR")) return;
  const fullReceipts = selectedWeights(plan, receipts)?.partial === false;
  const complete =
    invoice.lines.length > 0 &&
    invoice.lines.every((item) => {
      const booked = plan.lines
        .filter((line) => line.invoiceLineIndex === item.index)
        .reduce((n, l) => n + l.quantity, 0);
      return (
        item.quantity != null &&
        item.quantity > 0 &&
        Math.abs(item.quantity - booked) < 0.000001
      );
    });
  const yard =
    fullReceipts && headers.every((h) => h?.amount != null && !h.ambiguous)
      ? headers.reduce((sum, h) => sum + paise(h!.amount!), 0) / 100
      : null;
  const goods =
    (paise(plan.bookedTaxable) - paise(plan.freightExpense ?? 0)) / 100;
  const scope = revision([
    plan.cardCode,
    plan.numAtCard,
    invoice.invoiceDate,
    invoice.total,
    invoice.taxTotal,
    invoice.taxableTotal,
    invoice.roundOffAmount,
    invoice.freightAmount,
    goods,
    plan.lines.map((l) => [
      l.baseEntry,
      l.baseLine,
      l.invoiceLineIndex,
      l.itemCode,
      l.quantity,
      l.unitPrice,
    ]),
    headers.map((h) => [h!.code, h!.amount, h!.ambiguous]),
    fullReceipts,
    complete,
  ]);
  const saved = state.decisions[FREIGHT_KEY];
  const active =
    saved?.freight?.scope === scope &&
    (saved.choice === "manual" || saved.choice === "receipt");
  const review: FreightReview = {
    revision: revision([
      scope,
      saved?.at,
      saved?.choice,
      saved?.freight?.amount,
    ]),
    invoice: invoice.freightAmount > 0 ? invoice.freightAmount : null,
    yard,
    goods,
    draft: plan.freightExpense ?? 0,
    taxable: invoice.taxableTotal,
    tax: invoice.taxTotal,
    total: invoice.total,
    rounding: invoice.roundOffAmount ?? null,
    stale: !!saved && !active,
    source:
      active && saved.choice === "receipt"
        ? "receipt"
        : active
          ? "manual"
          : "invoice",
    restriction: !complete
      ? "Match the full invoice quantity before correcting freight."
      : !fullReceipts
        ? "Only part of the receipt is selected. Check freight in SAP."
        : headers.some((h) => h?.ambiguous)
          ? "Check the receipt’s freight entries in SAP."
          : undefined,
  };
  return { review, scope };
}

export function freightPreview(match: Match, receipts: SapReceiptLine[]) {
  return evidence(match, receipts)?.review;
}

export function freightDecision(
  match: Match,
  receipts: SapReceiptLine[],
  change: Record<string, unknown>,
): MatchDecision | null {
  const info = evidence(match, receipts);
  if (!info || info.review.revision !== change.revision)
    throw new Error(
      "The invoice or receipt changed. Refresh the SAP match and check freight again.",
    );
  const { scope, review } = info;
  if (change.source === "reset") return null;
  if (change.source !== "manual" && change.source !== "receipt")
    throw new Error("Choose a freight source.");
  if (change.source === "receipt" && review.invoice)
    throw new Error(
      "Check the freight printed on the invoice before making a manual correction.",
    );
  const amount = change.source === "receipt" ? review.yard : change.amount;
  const error = freightError(review, amount);
  if (error || typeof amount !== "number")
    throw new Error(error || "Check the freight amount.");
  return {
    choice: change.source,
    at: new Date().toISOString(),
    freight: { amount, scope },
  };
}

// Re-run all existing validations with just the confirmed expense replaced.
// The original extracted invoice stays unchanged for comparison and reset.
export function matchWithFreight(input: Input): MatchResult {
  const original = evaluateMatch(input);
  const saved = input.state.decisions[FREIGHT_KEY];
  if (!saved?.freight) return original;
  const review = freightPreview(
    { ...input, result: original },
    input.context.receipts,
  );
  const amount = saved.freight.amount;
  if (
    !review ||
    review.stale ||
    freightError(review, amount) ||
    (saved.choice === "receipt" && amount !== review.yard)
  )
    return original;
  return evaluateMatch({
    ...input,
    invoice: { ...input.invoice, freightAmount: amount },
  });
}

export function confirmFreight(
  match: Match,
  receipts: SapReceiptLine[],
  reviewed: unknown,
  current: MatchDecision | undefined,
) {
  const saved = match.state.decisions[FREIGHT_KEY];
  const review = freightPreview(match, receipts);
  if (
    saved?.at !== current?.at ||
    (reviewed !== undefined && review?.revision !== reviewed) ||
    (saved &&
      (!review ||
        review.stale ||
        reviewed !== review.revision ||
        saved.freight?.amount !== review.draft ||
        freightError(review, review.draft) ||
        (saved.choice === "receipt" && review.yard !== review.draft)))
  )
    throw new Error(
      "Freight changed. Refresh the SAP match and review the amount again.",
    );
  return review;
}
