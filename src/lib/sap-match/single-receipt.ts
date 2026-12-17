import { invoicePart, normalizeRef } from "./references";
import type {
  MatchInvoice,
  MatchContext,
  MatchState,
  SapReceiptLine,
} from "./types";

function unit(value: string | null | undefined) {
  const u = value?.trim().toUpperCase().replaceAll(".", "") ?? "";
  if (/^(TO|MT|MTS|TON|TONS|TONNE|TONNES|METRIC TONS?|METRIC TONNES?)$/.test(u))
    return "MT";
  if (/^KGS?$/.test(u)) return "KG";
  return ["", "MANUAL", "NA", "N/A", "-"].includes(u) ? "" : u;
}

// Compare whole descriptions, allowing common Tiscon wording and token order.
// Preserve grade, diameter, coatings and other distinguishing specifications.
function product(description: string) {
  const text = description
    .toUpperCase()
    .replace(/(\d+)\.0+\b/g, "$1")
    .replace(/(\d)\s*MM\b/g, "$1MM")
    .replace(/\bFE\s*(\d{3})\s*D\s*SD\b/g, "FE$1SD")
    .replace(/\bFE\s*(\d{3})\s*(SD|D)\b/g, "FE$1$2")
    .replace(/\bCOILS\b/g, "COIL")
    .replace(/[^A-Z0-9.]+/g, " ")
    .trim();
  if (!/\d/.test(text) || !/[A-Z]/.test(text)) return "";
  if (
    !/\bTISCON\b/.test(text) ||
    !/\b\d+MM\b/.test(text) ||
    !/\bFE\d{3}(SD|D)\b/.test(text)
  )
    return text;
  return text
    .replace(/\b(TATA|TMT|IS\s*1786|GRADE|DEFORMED BARS)\b/g, " ")
    .trim()
    .split(/\s+/)
    .sort()
    .join(" ");
}

function reference(value: string | null) {
  const id = value?.trim().toUpperCase() ?? "";
  return /^(?:0+|N\/?A|NONE|NULL|-+)$/.test(id) ? "" : id;
}

function references(invoice: MatchInvoice, receipt: SapReceiptLine) {
  return [
    [invoice.invoiceNumber, receipt.vendorRef],
    [invoice.eWayBill, receipt.eWayBill],
    [invoice.lorryReceipt, receipt.lorryReceipt],
  ]
    .map(([left, right]) => [reference(left), reference(right)])
    .filter(([left, right]) => left && right);
}

/** A case-only fallback for an unknown supplier product, never a saved item mapping. */
export function singleReceiptItem(
  invoice: MatchInvoice,
  context: MatchContext,
  state: MatchState,
): SapReceiptLine | null {
  const line = invoice.lines[0];
  if (
    invoice.lines.length !== 1 ||
    !context.vendor ||
    context.ambiguousVendors.length ||
    invoice.extractionIssue ||
    context.existingInvoice ||
    invoice.supplyNature === "services" ||
    invoice.supplyNature === "mixed" ||
    state.allocations[String(line.index)] ||
    !line.quantity ||
    line.quantity <= 0 ||
    !line.description ||
    !unit(line.unit) ||
    (context.receiptSearch &&
      context.receiptSearch.documentsRead >= context.receiptSearch.limit)
  )
    return null;

  // Count competing references before testing quantity or product. A split shipment
  // cannot become a unique match just because one part happens to fit.
  const matches = context.receipts.filter(
    (r) =>
      r.cardCode === context.vendor!.cardCode &&
      r.openQty > 0 &&
      (invoicePart(r.vendorRef, invoice.invoiceNumber) ||
        references(invoice, r).some(
          ([a, b]) => normalizeRef(a) && normalizeRef(a) === normalizeRef(b),
        )),
  );
  if (matches.length !== 1) return null;
  const receipt = matches[0];
  const item = context.items[receipt.itemCode];
  if (
    !receipt.singleOpenDocument ||
    !references(invoice, receipt).some(
      ([a, b]) => a === b && /[0-9]/.test(a),
    ) ||
    item?.inventory !== true ||
    receipt.quantity !== line.quantity ||
    receipt.openQty !== line.quantity ||
    unit(receipt.unit) !== unit(line.unit) ||
    (context.branch?.bplId != null &&
      context.branch.bplId !== receipt.branchId) ||
    references(invoice, receipt).some(([a, b]) => a !== b)
  )
    return null;
  if (
    receipt.vehicle &&
    invoice.vehicles.length &&
    !invoice.vehicles.some(
      (v) =>
        reference(v).replace(/\W/g, "") ===
        reference(receipt.vehicle).replace(/\W/g, ""),
    )
  )
    return null;
  const poNumbers = invoice.poReferences.filter((po) =>
    /^\d{5,}$/.test(po.trim()),
  );
  if (
    poNumbers.length &&
    receipt.poRefs.length &&
    !poNumbers.some((po) => receipt.poRefs.includes(po.trim()))
  )
    return null;
  const name = product(line.description);
  if (
    !name ||
    product(item.name) !== name ||
    (receipt.description && product(receipt.description) !== name)
  )
    return null;
  return receipt;
}
