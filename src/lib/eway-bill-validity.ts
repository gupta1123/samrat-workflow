import type { CaseDoc, Mismatch } from "@/types/pipeline";

export const EWAY_BILL_VALIDITY_FIELD = "eWayBillValidity";

export function indiaCalendarDate(now: Date): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const part = (type: string) =>
    parts.find((entry) => entry.type === type)!.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function digits(value: string) {
  return (
    value.length > 0 &&
    Array.from(value).every((char) => char >= "0" && char <= "9")
  );
}

function calendarDate(year: string, month: string, day: string): string | null {
  if (year.length !== 4 || ![year, month, day].every(digits)) return null;
  const y = Number(year),
    m = Number(month),
    d = Number(day);
  if (y < 1000 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (
    date.getUTCFullYear() !== y ||
    date.getUTCMonth() !== m - 1 ||
    date.getUTCDate() !== d
  )
    return null;
  return `${year}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

// Explicit date grammar, not locale-dependent Date.parse or inferred dates.
// ISO YYYY-MM-DD; Indian DD/MM/YYYY, DD.MM.YYYY, DD-MM-YYYY;
// DD Mon YYYY / DD-Month-YYYY. Printed time is irrelevant to a date-only check.
export function parseEWayBillValidityDate(value: string): string | null {
  const text = value
    .trim()
    .replace(
      /^(\d{1,2}-[a-z]+-)(\d{2})(?=\s|$)/i,
      (_, prefix, year) => prefix + "20" + year,
    );
  const words = text.split(" ").filter(Boolean);
  const first = words[0] ?? "";
  const isoDate = first.replace(/^(\d{4}-\d{1,2}-\d{1,2})T.*$/, "$1");
  for (const separator of ["/", ".", "-"]) {
    const parts = isoDate.split(separator);
    if (parts.length !== 3) continue;
    const [a, b, c] = parts;
    if (a.length === 4 && separator === "-") return calendarDate(a, b, c);
    if (digits(b)) return calendarDate(c, b, a);
    return calendarDate(c, monthNumber(b), a);
  }
  if (words.length >= 3)
    return calendarDate(words[2], monthNumber(words[1]), words[0]);
  return null;
}

function monthNumber(value: string): string {
  if (/^sep$/i.test(value)) return "9";
  for (let month = 1; month <= 12; month++) {
    const date = new Date(Date.UTC(2000, month - 1, 1));
    for (const style of ["short", "long"] as const) {
      const name = new Intl.DateTimeFormat("en-GB", {
        month: style,
        timeZone: "UTC",
      }).format(date);
      if (name.toLowerCase() === value.toLowerCase()) return String(month);
    }
  }
  return "";
}

// Dispatch, invoice and scale dates cannot establish arrival.
function deliveryFor(bill: CaseDoc, documents: CaseDoc[], today: string) {
  const key = (v?: string) => v?.replace(/\s/g, "");
  const id = key(bill.fields.eWayBillNumber);
  if (!id || !/^\d{12}$/.test(id)) return null;
  const dates = new Set<string>();
  for (const doc of documents) {
    if (
      !["Lorry Receipt", "Delivery Note", "Receipt"].includes(doc.type) ||
      key(doc.fields.eWayBillNumber) !== id
    )
      continue;
    for (const match of (doc.md || "").matchAll(
      /^\s*(?:delivered on|goods received on|actual delivery date)\s*[:\-]?\s*(\d{1,2}[./-](?:[a-z]+|\d{1,2})[./-]\d{4})\s*$/gim,
    )) {
      const date = parseEWayBillValidityDate(match[1]);
      if (!date || date > today) return null;
      dates.add(date);
    }
  }
  return dates.size === 1 ? [...dates][0] : null;
}
export function buildEWayBillValidityIssues(
  documents: CaseDoc[],
  now = new Date(),
): Mismatch[] {
  const today = indiaCalendarDate(now);
  return documents.flatMap((doc): Mismatch[] => {
    if (doc.type !== "E-Way Bill") return [];
    const printed = doc.fields.validityDate?.trim() ?? "";
    const expiry = parseEWayBillValidityDate(printed);
    const delivered = deliveryFor(doc, documents, today);
    const issued = parseEWayBillValidityDate(doc.fields.documentDate ?? "");
    if (
      expiry &&
      delivered &&
      issued &&
      issued <= delivered &&
      delivered <= expiry
    )
      return [];
    if (
      expiry &&
      expiry >= today &&
      !(delivered && issued && delivered < issued)
    )
      return [];
    const description = expiry
      ? (delivered
          ? "Check the recorded delivery on " +
            delivered +
            " against the bill dates."
          : "The bill has expired, but the delivery date is unconfirmed.") +
        " Valid until " +
        printed +
        ". Checked on " +
        today +
        " in India."
      : `E-Way Bill expiry could not be checked: the printed Valid Upto date is ${printed ? "not a supported, unambiguous calendar date" : "missing or unreadable"}. It has not been assumed expired.`;
    return [
      {
        // Today's date is intentionally excluded: reopening must not reset a decision.
        id: `eway-validity:${doc.id}:${expiry ?? encodeURIComponent(printed)}`,
        field: EWAY_BILL_VALIDITY_FIELD,
        values: [
          {
            docId: doc.id,
            value: printed || "Valid Upto date missing or unreadable",
            evidenceField: "validityDate",
            sourceFileName: doc.sourceFileName,
            pageNumber: doc.sourcePageNumbers?.[0],
          },
        ],
        analysis: description,
        fixPlan:
          "Review the e-way bill validity. Accept this issue to acknowledge the warning and continue, or reject it to mark it as disputed. Upload a corrected document and reanalyse if needed.",
      },
    ];
  });
}
