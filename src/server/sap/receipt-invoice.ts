import type { MatchInvoice, PlannedPayload } from "@/lib/sap-match/types";
import { receiptPurchase, tataReceipt } from "@/lib/sap-match/draft-policy";
import { withholdingPaise, sapAmounts } from "./invoice-money";
import { MatchDraftError } from "./match-draft";

const paise = (n: number) => Math.round(n * 100);
export function receiptInvoiceFields(
  plan: PlannedPayload,
  invoice: MatchInvoice,
  currency: string,
): Record<string, unknown> {
  if (!receiptPurchase(plan)) return {};
  const fields: Record<string, unknown> = {};
  if (tataReceipt(plan)) {
    if (
      !invoice.invoiceDate ||
      invoice.invoiceDate !== plan.taxDate ||
      plan.docDate !== invoice.invoiceDate
    )
      throw new MatchDraftError(
        "Check the posting period and use the Tata invoice date before creating this draft.",
      );
    fields.DocDueDate = plan.docDate;
  }
  // U_DCTL is the printed gross INR amount, independent of SAP's net payable.
  if (currency !== "INR" || plan.freightExcluded > 0) return fields;
  const total = invoice.total;
  if (total == null || !Number.isFinite(total) || total <= 0)
    throw new MatchDraftError(
      "Check the invoice total on the original document before creating the draft.",
    );
  if (plan.difference != null && Math.abs(plan.difference) > 1)
    throw new MatchDraftError(
      "The amount before tax differs by more than ₹1. Check the items before creating the draft.",
    );
  const target = paise(total);
  const delta =
    invoice.taxTotal == null
      ? null
      : target - paise(plan.bookedTaxable) - paise(invoice.taxTotal);
  const printed =
    invoice.roundOffAmount == null ? null : paise(invoice.roundOffAmount);
  if (
    (delta !== null && Math.abs(delta) > 100) ||
    (printed !== null && Math.abs(printed) > 100) ||
    (printed !== null && delta !== null && Math.abs(printed - delta) > 1) ||
    target < paise(plan.bookedTaxable) - 100
  )
    throw new MatchDraftError(
      "The invoice amount does not add up. Check the items, tax and rounding before creating the draft.",
    );
  const adjustment = delta ?? printed ?? 0;
  return {
    ...fields,
    U_DCTL: target / 100,
    Rounding: adjustment ? "tYES" : "tNO",
    ...(adjustment ? { RoundingDiffAmount: adjustment / 100 } : {}),
  };
}

// Net payable plus withholding can balance even if SAP omitted freight from
// the tax base. Verify the saved charge and the gross 194Q row independently.
function freightWithholdingMatches(
  payload: Record<string, unknown>,
  saved: Record<string, unknown>,
) {
  const charges = payload.DocumentAdditionalExpenses;
  const requested =
    Array.isArray(charges) && charges.find((row) => row?.WTLiable === "tYES");
  if (!requested) return true;

  const expenses = saved.DocumentAdditionalExpenses;
  const taxes = saved.WithholdingTaxDataCollection;
  if (!Array.isArray(expenses) || !Array.isArray(taxes)) return false;
  const freight = expenses.filter(
    (row) => row?.ExpenseCode === requested.ExpenseCode,
  );
  const rows = taxes.filter((row) => row?.WTCode === "194Q");
  const tax = rows[0];
  return (
    freight.length === 1 &&
    freight[0].WTLiable === "tYES" &&
    typeof freight[0].LineTotal === "number" &&
    paise(freight[0].LineTotal) === paise(requested.LineTotal) &&
    rows.length === 1 &&
    tax.BaseType === "G" &&
    tax.Rate === 0.1 &&
    typeof payload.U_DCTL === "number" &&
    typeof tax.TaxableAmount === "number" &&
    // SAP can apply the invoice round-off after calculating the gross base.
    Math.abs(paise(tax.TaxableAmount) - paise(payload.U_DCTL)) <= 100 &&
    tax.WTAmount === Math.round((tax.TaxableAmount * tax.Rate) / 100) &&
    withholdingPaise(saved) === paise(tax.WTAmount)
  );
}

// A successful create must always be recorded, even when SAP calculated a different amount.
export function draftReview(
  payload: Record<string, unknown>,
  saved: Record<string, unknown>,
  expectedPoTotal?: number | null,
  correctedFreight?: { code: number; amount: number },
) {
  const issues: string[] = [];
  if (correctedFreight) {
    const expenses = saved.DocumentAdditionalExpenses;
    const charges = Array.isArray(expenses)
      ? expenses.filter((row) => row?.ExpenseCode === correctedFreight.code)
      : null;
    if (
      !charges ||
      charges.length > 1 ||
      (charges.length === 0
        ? correctedFreight.amount !== 0
        : typeof charges[0].LineTotal !== "number" ||
          paise(charges[0].LineTotal) !== paise(correctedFreight.amount))
    )
      issues.push("freight amount");
  }
  // Check a returned series, or flag a saved SAP document that lacks one.
  // A partial reply with neither a document ID nor a series is not a comparison.
  if (
    typeof payload.Series === "number" &&
    (saved.DocEntry != null || saved.Series != null) &&
    payload.Series !== Number(saved.Series)
  )
    issues.push("invoice series");
  if (payload.ShipFrom && payload.ShipFrom !== saved.ShipFrom)
    issues.push("Ship From ID");
  if (!freightWithholdingMatches(payload, saved))
    issues.push("withholding tax on freight");
  if (
    payload.DocDueDate &&
    ["DocDate", "TaxDate", "DocDueDate", "U_TATAINVDT"].some(
      (key) => String(saved[key]).slice(0, 10) !== payload.DocDueDate,
    )
  )
    issues.push("dates");
  if (expectedPoTotal != null) {
    const amounts = sapAmounts(saved);
    if (
      !amounts ||
      saved.DocCurrency !== "INR" ||
      paise(amounts.gross) !== paise(expectedPoTotal) ||
      (amounts.tds > 0 &&
        (!saved.U_DCTL ||
          paise(Number(saved.U_DCTL)) !== paise(expectedPoTotal)))
    )
      issues.push("invoice total and tax");
  } else if (typeof payload.U_DCTL === "number") {
    const net = saved.DocTotal;
    const rows = saved.WithholdingTaxDataCollection;
    const tds =
      typeof saved.WTAmount === "number"
        ? saved.WTAmount
        : Array.isArray(rows) &&
            rows.every((row) => typeof row.WTAmount === "number")
          ? rows.reduce((n, row) => n + row.WTAmount, 0)
          : null;
    if (
      typeof net !== "number" ||
      typeof tds !== "number" ||
      typeof saved.U_DCTL !== "number" ||
      paise(saved.U_DCTL) !== paise(payload.U_DCTL) ||
      paise(net + tds) !== paise(payload.U_DCTL)
    )
      issues.push("invoice total and tax");
  }
  if (
    payload.AttachmentEntry &&
    saved.AttachmentEntry !== payload.AttachmentEntry
  )
    issues.push("attachments");
  return issues;
}

// Only the PO-based INR path uses these checks. SAP determines withholding.
// Never infer a deduction from a difference and never alter an existing draft.
export function poInvoiceFields(
  plan: PlannedPayload,
  invoice: MatchInvoice,
  currency: string,
  payload: Record<string, unknown>,
) {
  if (!poTotalApplies(plan, currency)) return {};
  const { total, taxTotal, roundOffAmount } = invoice;
  if (
    total == null ||
    !Number.isFinite(total) ||
    total <= 0 ||
    !Number.isFinite(plan.bookedTaxable) ||
    (taxTotal != null && (!Number.isFinite(taxTotal) || taxTotal < 0)) ||
    (roundOffAmount != null && !Number.isFinite(roundOffAmount))
  )
    throw new MatchDraftError(
      "Check the printed invoice total, tax and rounding.",
    );
  const delta =
    taxTotal == null
      ? null
      : paise(total) - paise(plan.bookedTaxable) - paise(taxTotal);
  const printed = roundOffAmount == null ? null : paise(roundOffAmount);
  if (
    Math.abs(plan.difference ?? 0) > 1 ||
    paise(total) < paise(plan.bookedTaxable) - 100 ||
    Math.abs(delta ?? 0) > 100 ||
    Math.abs(printed ?? 0) > 100 ||
    (delta != null && printed != null && Math.abs(delta - printed) > 1)
  )
    throw new MatchDraftError(
      "The PO items, tax and rounding do not add up to the invoice total. Check the original bill.",
    );
  const adjustment = delta ?? printed;
  const tds = withholdingPaise(payload);
  if (tds == null)
    throw new MatchDraftError(
      "Check the withholding amount before creating the draft.",
    );
  return {
    ...(tds > 0 ? { U_DCTL: paise(total) / 100 } : {}),
    ...(adjustment == null
      ? {}
      : adjustment
        ? { Rounding: "tYES", RoundingDiffAmount: adjustment / 100 }
        : { Rounding: "tNO" }),
  };
}

export function poTotalApplies(plan: PlannedPayload, currency: string) {
  return (
    currency === "INR" &&
    !plan.freightExcluded &&
    plan.lines.length > 0 &&
    plan.lines.every((line) => line.baseType === 22)
  );
}
