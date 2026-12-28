import { readStoredLogisticsRows } from "@/lib/extracted-source-rows";
import { usableSapText, type SapTransportOption } from "./transport-fields";

type Document = { document_type?: unknown; extracted_fields?: unknown };
type Source = "invoice" | "LR";
type Result = { value: string; source: string; notice?: string };
const upper = (s: string) => s.trim().toUpperCase();
const compact = (s: string) => s.replace(/\s+/g, "");

// Compare whole carrier names. Do not search by fragments, supplier, vehicle or GRPO defaults.
function carrierName(raw: string, tata: boolean, printed: boolean) {
  let name = upper(raw)
    .normalize("NFKC")
    .replace(/^M\s*\/\s*S\.?\s+/, "");
  if (tata) {
    name = name.replace(/^TATA\s*[-–—]\s*/, "");
    // Tata prints a five-digit carrier reference after the name.
    if (printed) name = name.replace(/(?:,\s*|\s+)\d{5}\s*$/, "");
  }
  const words = name
    .replace(/[.,()\-–—]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  // Some printed names end at "PRIVATE LIMIT" at the right edge of the column.
  const suffix = words.match(/\s+((?:PRIVATE|PVT)\s+)?(LIMITED|LTD|LIMIT)$/);
  const legal =
    suffix && (suffix[2] !== "LIMIT" || (tata && printed && suffix[1]))
      ? suffix[1]
        ? "PRIVATE LIMITED"
        : "LIMITED"
      : "";
  const root = compact(legal ? words.slice(0, suffix!.index) : words);
  return { root, legal };
}

function matches(raw: string, allowed: SapTransportOption[], tata: boolean) {
  const name = carrierName(raw, tata, true);
  return allowed.filter((option) =>
    [option.value, option.label].some((label) => {
      if (!usableSapText(label) || !usableSapText(option.value)) return false;
      if (upper(label) === upper(raw)) return true;
      if (
        !name.root ||
        (label === option.value &&
          upper(option.label) !== upper(label) &&
          !label.includes(" "))
      )
        return false;
      const sap = carrierName(label, tata, false);
      if (
        sap.root.length < 8 ||
        (name.legal && sap.legal && name.legal !== sap.legal)
      )
        return false;
      // A repeated printed name must be two identical complete copies.
      return (
        name.root === sap.root ||
        (tata && sap.root.length >= 8 && name.root === sap.root.repeat(2))
      );
    }),
  );
}

export function resolveDraftTransporter(
  documents: Document[],
  invoiceNumber: string,
  allowed: SapTransportOption[],
  tata: boolean,
): Result {
  const evidence = new Map<string, Set<Source>>();
  const secondary = new Set<string>();
  const add = (raw: unknown, source: Source) => {
    if (!usableSapText(raw)) return;
    const name = raw.trim();
    const sources = evidence.get(name) ?? new Set<Source>();
    sources.add(source);
    evidence.set(name, sources);
  };
  // The caller already excludes unrelated documents and other invoices.
  for (const doc of documents) {
    const f = (doc.extracted_fields ?? {}) as Record<string, unknown>;
    const source =
      doc.document_type === "Lorry Receipt"
        ? "LR"
        : doc.document_type === "Invoice" || doc.document_type === "Tax Invoice"
          ? "invoice"
          : null;
    if (!source) {
      if (usableSapText(f.transporterName))
        secondary.add(upper(f.transporterName));
      continue;
    }
    const rows = readStoredLogisticsRows(f).filter(
      (row) => row.kind === "transport",
    );
    const belongs = (ref: unknown) =>
      !usableSapText(ref) || upper(ref) === upper(invoiceNumber);
    // A multi-invoice LR can have a different carrier on each row.
    const multi = rows.some((r) => !belongs(r.values.referenceInvoiceNumber));
    if (!multi) add(f.transporterName, source);
    for (const row of rows) {
      const ref = row.values.referenceInvoiceNumber;
      if (belongs(ref) && (!multi || usableSapText(ref)))
        add(row.values.transporterName, source);
    }
  }
  const review = (notice: string): Result => ({
    value: "",
    source: "Selection required",
    notice,
  });
  const values = new Set<string>(),
    sources = new Set<Source>();
  for (const [name, from] of evidence) {
    const hits = matches(name, allowed, tata);
    if (hits.length !== 1)
      return review(
        hits.length
          ? "More than one SAP transporter matches “" +
              name +
              "”. Choose the correct entry."
          : "Check the transporter “" +
              name +
              "” and choose the correct SAP entry.",
      );
    values.add(hits[0].value);
    for (const source of from) sources.add(source);
  }
  // Keep the existing exact-match fallback for supporting documents. A different
  // identified carrier is a conflict, even if a primary document had a match.
  for (const name of secondary) {
    const hits = evidence.size
      ? matches(name, allowed, tata)
      : allowed.filter(
          (o) =>
            usableSapText(o.value) &&
            (upper(o.value) === name || upper(o.label) === name),
        );
    if (hits.length === 1) values.add(hits[0].value);
    else if (!evidence.size || hits.length > 1)
      return review(
        "Check the transporter on the linked documents and choose the correct SAP entry.",
      );
  }
  if (values.size !== 1)
    return review(
      values.size
        ? "The linked documents name different transporters. Choose the correct one."
        : "No clear transporter on the invoice or LR. Choose one from SAP.",
    );
  const source =
    sources.size === 2
      ? "Invoice and LR"
      : sources.has("invoice")
        ? "Invoice"
        : sources.has("LR")
          ? "LR"
          : "Linked document";
  return { value: [...values][0], source };
}
