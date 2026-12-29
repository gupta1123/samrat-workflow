/** All amounts are INR, exclusive of GST unless identified as tax or total. */
export const FREIGHT_KEY = "freight.amount";
export type FreightReview = {
  revision: string;
  invoice: number | null;
  yard: number | null;
  draft: number;
  goods: number;
  taxable: number | null;
  tax: number | null;
  total: number | null;
  rounding: number | null;
  source: "invoice" | "manual" | "receipt";
  stale: boolean;
  restriction?: string;
};

export type FreightChange = {
  action: "freight";
  revision: string;
  source: "manual" | "receipt" | "reset";
  amount?: number;
};

export const paise = (value: number) => Math.round(value * 100);

export function parseFreight(raw: string): number | null {
  const text = raw.trim();
  if (
    !/^(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})+,\d{3})(?:\.\d{1,2})?$/.test(
      text,
    )
  )
    return null;
  const n = Number(text.replaceAll(",", ""));
  return Number.isSafeInteger(paise(n)) ? n : null;
}

// Stop before the combined approval + draft action if the existing server
// total check would reject the bill. Missing evidence is not proof of freight.
export function draftFreightError(review?: FreightReview) {
  if (
    !review ||
    review.restriction ||
    (review.tax == null && review.taxable == null) ||
    review.total == null
  )
    return null;
  return freightError(review, review.draft, false);
}

// A difference can be discount, tax, or rounding. Never turn it into freight.
// Corrections need independent invoice evidence, including the printed total.
export function freightError(
  review: FreightReview,
  value: unknown,
  correcting = true,
): string | null {
  if (review.restriction) return review.restriction;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    !Number.isSafeInteger(paise(value)) ||
    paise(value) / 100 !== value
  )
    return "Enter a non-negative amount with up to two decimal places.";
  if (
    review.total == null ||
    review.total <= 0 ||
    (review.taxable == null && review.tax == null)
  )
    return "Check the invoice subtotal, tax and total before changing freight.";
  const subtotal = paise(review.goods) + paise(value);
  if (
    review.taxable != null &&
    Math.abs(paise(review.taxable) - subtotal) > (correcting ? 1 : 100)
  )
    return "Goods plus freight must match the invoice subtotal before tax.";
  if (subtotal > paise(review.total) + 100)
    return "Goods plus freight exceed the invoice total.";
  if (review.tax != null) {
    const delta = paise(review.total) - subtotal - paise(review.tax);
    if (
      Math.abs(delta) > 100 ||
      (review.rounding != null && Math.abs(delta - paise(review.rounding)) > 1)
    )
      return "Goods, freight, GST and rounding must add up to the invoice total.";
  }
  return null;
}
