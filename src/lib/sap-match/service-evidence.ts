import type { MatchInvoice, MatchInvoiceLine, SapPoLine } from "./types";

const months = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");
// Ignore ambiguous ranges, order dates, and standalone months.
export function serviceMonth(value?: string | null) {
  const text = value?.trim();
  if (!text || /\b(?:to|through|until)\b|\b(?:dated|date)\b/i.test(text))
    return null;
  const found = [
    ...text.matchAll(
      /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b\s*[-'’/]?\s*(20\d{2}|\d{2})\b/gi,
    ),
  ];
  if (
    found.length !== 1 ||
    /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b.*\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/i.test(
      text,
    )
  )
    return null;
  const [all, name, year] = found[0];
  const prefix = text.slice(0, found[0].index);
  if (
    /\d[-/ ]$/.test(prefix) ||
    /^[-/]\d/.test(text.slice((found[0].index ?? 0) + all.length))
  )
    return null;
  return (
    "20" +
    year.slice(-2) +
    "-" +
    String(months.indexOf(name.toLowerCase().slice(0, 3)) + 1).padStart(2, "0")
  );
}
function words(text?: string | null) {
  return new Set(
    (text?.toLowerCase().match(/[a-z]{3,}/g) ?? [])
      .map((w) => w.replace(/s$/, ""))
      .filter(
        (w) =>
          ![
            "the",
            "for",
            "and",
            "charge",
            "service",
            "bill",
            "month",
            "from",
            "per",
            "with",
            "invoice",
            "yard",
          ].includes(w) && !months.includes(w.slice(0, 3)),
      ),
  );
}
// A suggestion is only a prompt to inspect the source PO. Never assign it.
export function suggestedPo(line: MatchInvoiceLine, rows: SapPoLine[]) {
  const terms = words(line.description);
  const matches = rows.filter((row) =>
    [row.lineRemarks, row.description].some((s) => {
      const shared = [...words(s)].filter((w) => terms.has(w));
      return shared.length >= 2;
    }),
  );
  return matches.length === 1 ? matches[0] : undefined;
}

export function serviceDifferences(
  invoice: MatchInvoice,
  line: MatchInvoiceLine,
  po: SapPoLine,
) {
  const differences: { kind: string; title: string }[] = [];
  const reimburse = /re-?imbursement|reimbursed/i.test(line.description ?? "");
  const printed =
    serviceMonth(line.description) ??
    (reimburse ? null : serviceMonth(invoice.servicePeriod));
  const ordered =
    serviceMonth(po.lineRemarks) ??
    serviceMonth(po.description) ??
    (reimburse ? null : serviceMonth(po.headerRemarks));
  if (printed && ordered && printed !== ordered)
    differences.push({
      kind: "period",
      title: "Service month differs · invoice " + printed + " · PO " + ordered,
    });
  const code = po.taxCode?.trim().match(/^(I?GST)\s*@\s*(\d+(?:\.\d+)?)%?$/i);
  if (code) {
    const type = line.taxKind ?? invoice.taxCharged;
    const rate =
      line.gstPercent ??
      (invoice.lines.length === 1 ? invoice.taxRatePct : null);
    const expected = code[1].toUpperCase() === "IGST" ? "igst" : "split";
    const rateDiff =
      rate != null &&
      Number.isFinite(rate) &&
      Math.abs(Number(code[2]) - rate) > 0.001;
    if ((type && type !== "unknown" && expected !== type) || rateDiff) {
      differences.push({
        kind: "tax",
        title:
          "GST differs · invoice " +
          (type === "igst"
            ? "IGST"
            : type === "split"
              ? "CGST + SGST"
              : "GST") +
          (rate == null ? "" : " " + rate + "%") +
          " · PO " +
          po.taxCode,
      });
    }
  }
  return differences;
}
