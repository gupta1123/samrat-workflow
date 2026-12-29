import type { MatchInvoice, PlannedPayload } from "@/lib/sap-match/types";
import { receiptPurchase, tataReceipt } from "@/lib/sap-match/draft-policy";
import { withholdingPaise, sapAmounts } from "./invoice-money";
import { MatchDraftError } from "./match-draft";
import type { SapMatchDocument } from "./service-layer";

const paise = (n: number) => Math.round(n * 100);

// The Service Layer rounds INR drafts to whole rupees. Sending the payable
// alone can instead create a header discount and reduce GST. Only send the
// pair (payable, withholding) for a verified gross 194Q purchase.
export async function exactFreightTotals(
  plan: PlannedPayload,
  invoice: MatchInvoice,
  payload: Record<string, unknown>,
  bases: ReadonlyMap<string, SapMatchDocument>,
  readRule: () => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  const charges = payload.DocumentAdditionalExpenses;
  const lines = payload.DocumentLines;
  const target = typeof payload.U_DCTL === "number" ? paise(payload.U_DCTL) : 0;
  const taxable = paise(plan.bookedTaxable);
  const rate = invoice.taxRatePct;
  if (
    !tataReceipt(plan) ||
    payload.DocCurrency !== "INR" ||
    payload.DocTotal != null ||
    payload.WithholdingTaxDataCollection != null ||
    !Number.isSafeInteger(target) ||
    target <= 0 ||
    invoice.total == null ||
    target !== paise(invoice.total) ||
    target % 100 === 0 ||
    plan.freightExcluded !== 0 ||
    !(plan.freightExpense && plan.freightExpense > 0) ||
    !Array.isArray(charges) ||
    charges.length !== 1 ||
    charges[0]?.WTLiable !== "tYES" ||
    charges[0].LineTotal !== plan.freightExpense ||
    !Array.isArray(lines) ||
    !lines.length ||
    invoice.taxableTotal == null ||
    taxable !== paise(invoice.taxableTotal) ||
    invoice.taxTotal == null ||
    !Number.isFinite(invoice.taxTotal) ||
    (invoice.taxCharged !== "igst" && invoice.taxCharged !== "split") ||
    rate !== 18 ||
    !Number.isSafeInteger(taxable * rate)
  )
    return {};

  const code = invoice.taxCharged === "igst" ? "IGST@18" : "GST@18";
  if (charges[0].TaxCode !== code) return {};
  let subtotal = paise(plan.freightExpense);
  for (const line of lines) {
    const receipt = bases.get(`20:${line.BaseEntry}`);
    const row = receipt?.DocumentLines?.find(
      (r) => r.LineNum === line.BaseLine,
    );
    const amount = line.Quantity * line.UnitPrice;
    if (
      line.BaseType !== 20 ||
      receipt?.DocType !== "dDocument_Items" ||
      receipt.DiscountPercent !== 0 ||
      row?.DiscountPercent !== 0 ||
      row.WTLiable !== "tYES" ||
      row.TaxCode !== code ||
      row.TaxPercentagePerRow !== rate ||
      !Number.isFinite(amount) ||
      amount <= 0 ||
      // SAP rounds each line to paise. Avoid ambiguous half-paisa ties.
      Math.abs(amount * 100 - paise(amount)) >= 0.5 - 1e-6
    )
      return {};
    subtotal += paise(amount);
  }

  const vat = Math.round((taxable * rate) / 100);
  const adjustment = target - taxable - vat;
  if (
    subtotal !== taxable ||
    Math.abs(vat - paise(invoice.taxTotal)) > 1 ||
    Math.abs(adjustment) > 100 ||
    Math.abs(adjustment - paise(invoice.roundOffAmount ?? 0)) > 1
  )
    return {};

  // The gross tax base can include per-line rounding before invoice rounding.
  // Skip the override if that could move withholding across a rupee boundary.
  // 0.1% of a gross amount in paise, rounded to whole rupees.
  const withholding = Math.round(target / 100_000);
  const margin = lines.length + 1;
  if (
    withholding <= 0 ||
    [taxable + vat - margin, taxable + vat + margin].some(
      (base) => Math.round(base / 100_000) !== withholding,
    )
  )
    return {};

  // Keep the normal SAP-calculated path if the active rule is unavailable
  // or changes, including any threshold or non-standard deduction.
  const rule = await readRule().catch(() => null);
  if (
    rule?.WTCode !== "194Q" ||
    rule.Inactive !== "tNO" ||
    rule.Category !== "wtcc_Invoice" ||
    rule.BaseType !== "wtcbt_Gross" ||
    rule.BaseAmount !== 100 ||
    rule.Rate !== 0.1 ||
    rule.RoundingType !== "rt_CommercialValues" ||
    rule.IsProgressiveTax !== "tNO" ||
    rule.Threshold !== 0 ||
    rule.MinimumTaxableAmount !== 0 ||
    rule.TransactonThreshold !== 0 ||
    rule.Surcharge !== 0 ||
    rule.Concessional !== "tNO" ||
    typeof rule.EffectiveFrom !== "string" ||
    !/^\d{4}-\d{2}-\d{2}/.test(rule.EffectiveFrom) ||
    rule.EffectiveFrom.slice(0, 10) > plan.docDate
  )
    return {};

  return {
    Rounding: "tYES",
    RoundingDiffAmount: adjustment / 100,
    DocTotal: (target - withholding * 100) / 100,
    WithholdingTaxDataCollection: [{ WTCode: "194Q", WTAmount: withholding }],
  };
}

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

// The gross total can look right even if SAP has silently changed tax or
// applied a discount. Check the saved breakdown too for an explicit payable.
function freightBreakdownMatches(
  payload: Record<string, unknown>,
  saved: Record<string, unknown>,
) {
  if (
    typeof payload.DocTotal !== "number" ||
    !Array.isArray(payload.WithholdingTaxDataCollection)
  )
    return true;
  const charges = payload.DocumentAdditionalExpenses;
  const lines = payload.DocumentLines;
  const rows = saved.DocumentLines;
  if (
    !Array.isArray(lines) ||
    !Array.isArray(rows) ||
    rows.length !== lines.length ||
    !Array.isArray(charges) ||
    charges.length !== 1 ||
    typeof payload.U_DCTL !== "number" ||
    typeof payload.RoundingDiffAmount !== "number" ||
    !Array.isArray(saved.DocumentAdditionalExpenses) ||
    saved.DocumentAdditionalExpenses.length !== 1 ||
    saved.DocumentAdditionalExpenses[0]?.TaxCode !== charges[0].TaxCode
  )
    return false;
  let subtotal = paise(charges[0].LineTotal);
  for (const [i, line] of lines.entries()) {
    const row = rows[i];
    const amount = paise(line.Quantity * line.UnitPrice);
    if (
      row?.BaseType !== line.BaseType ||
      row.BaseEntry !== line.BaseEntry ||
      row.BaseLine !== line.BaseLine ||
      row.TaxCode !== charges[0].TaxCode ||
      row.DiscountPercent !== 0 ||
      typeof row.LineTotal !== "number" ||
      paise(row.LineTotal) !== amount
    )
      return false;
    subtotal += amount;
  }
  return (
    saved.DocTotal === payload.DocTotal &&
    withholdingPaise(saved) === withholdingPaise(payload) &&
    saved.TotalDiscount === 0 &&
    saved.DiscountPercent === 0 &&
    saved.Rounding === "tYES" &&
    saved.RoundingDiffAmount === payload.RoundingDiffAmount &&
    typeof saved.VatSum === "number" &&
    subtotal + paise(saved.VatSum) + paise(payload.RoundingDiffAmount) ===
      paise(payload.U_DCTL)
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
      paise(net + tds) !== paise(payload.U_DCTL) ||
      !freightBreakdownMatches(payload, saved)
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
