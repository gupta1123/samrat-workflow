import { resolveDraftTransporter } from "./draft-transporter";
import { kataWeights, type ReceiptWeights } from "./kata-weights";
export { draftWeightTonnes } from "./kata-weights";
import type {
  DraftFieldChoices,
  DraftHeaderPreview,
} from "@/lib/sap-draft-fields";
import type { MatchInvoice } from "@/lib/sap-match/types";
import { sapInvoiceDate } from "./dates";

export const DRAFT_FIELD_NAMES = [
  "TATAINV",
  "TATAINVDT",
  "TRSPRT",
  "SAMKTW",
  "TATKTW",
  "TOTQTY",
  "MTRFORM",
];
type Document = {
  client_document_id?: unknown;
  document_type?: unknown;
  extracted_fields?: unknown;
};
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function text(value: unknown) {
  return typeof value === "string" || typeof value === "number"
    ? String(value).trim()
    : "";
}
function identity(value: unknown) {
  return text(value).toUpperCase();
}
function useful(value: unknown) {
  return !["", "-", "NA", "N/A", "NONE", "NULL"].includes(identity(value));
}
function unique(values: string[]) {
  return [
    ...new Map(
      values.filter(useful).map((value) => [identity(value), value]),
    ).values(),
  ];
}
function options(field: Record<string, unknown>) {
  const values =
    field.ValidValuesMD ?? field.ValidValues ?? field.ValidValuesCollection;
  return (Array.isArray(values) ? values : []).flatMap((value) => {
    const row = record(value);
    const code = text(row.Value);
    return code ? [{ value: code, label: text(row.Description) || code }] : [];
  });
}
function optionFor(value: string, values: ReturnType<typeof options>) {
  const matches = values.filter(
    (row) =>
      identity(row.value) === identity(value) ||
      identity(row.label) === identity(value),
  );
  return matches.length === 1 ? matches[0].value : "";
}
// Only explicit invoice wording counts. Product codes, lengths and SAP receipt
// labels do not override the client's Straight default.
const forms = [
  ["ST", "Straight", /\bstraight\b/i],
  ["BT", "Bent", /\bbent\b/i],
  ["CL", "Coil", /\bcoils?\b/i],
  ["BW", "Binding wire", /\bbinding[\s-]*wires?\b|\bB\.\s*W\b/i],
  ["CRS", "CRS", /\bCRS\b/i],
  ["LRPC", "LRPC", /\bL\.?R\.?P\.?C\b/i],
  ["CAB", "CAB", /\bC\.?A\.?B\b|\bcut[\s-]*(?:and|&)[\s-]*bend\b/i],
] as const;

function invoiceForms(
  raw: string[],
  invoice: MatchInvoice,
  allowed: ReturnType<typeof options>,
) {
  const candidates: string[] = [];
  const collect = (value: string, header: boolean) => {
    // Sometimes the product family lands in the form field.
    if (header && /^T\.?M\.?T\.?$/i.test(value)) return;
    const matches = forms.filter(
      ([code, , pattern]) =>
        (header && identity(value) === code) || pattern.test(value),
    );
    if (header && !matches.length)
      candidates.push(optionFor(value, allowed) || value);
    for (const [code, label] of matches) {
      candidates.push(
        optionFor(code, allowed) || optionFor(label, allowed) || label,
      );
    }
  };
  for (const value of raw) collect(value, true);
  for (const line of invoice.lines) collect(line.description ?? "", false);
  return unique(candidates);
}

/** The client's Kata weight fields are in MT. Never infer weight from invoice quantity. */
export function buildDraftHeaderFields(input: {
  invoice: MatchInvoice;
  documents: Document[];
  metadata: Record<string, unknown>[];
  choices?: DraftFieldChoices;
  service: boolean;
  tata?: boolean;
  receiptWeights?: ReceiptWeights;
}): {
  values: Record<string, string | number | null>;
  preview: DraftHeaderPreview;
} {
  const fields = new Map<string, Record<string, unknown>>(
    DRAFT_FIELD_NAMES.flatMap<[string, Record<string, unknown>]>((name) => {
      const matches = input.metadata.filter(
        (field) => field.Name === name && field.TableName === "OPCH",
      );
      if (matches.length !== 1 && !input.service)
        throw new Error(
          `SAP did not expose one ${name} field for the A/P Invoice Draft.`,
        );
      return matches.length === 1 ? [[name, matches[0]]] : [];
    }),
  );
  const invoiceDocuments = input.documents.filter((doc) =>
    ["Invoice", "Tax Invoice"].includes(text(doc.document_type)),
  );
  const primary = invoiceDocuments.filter(
    (doc) =>
      identity(record(doc.extracted_fields).invoiceNumber) ===
      identity(input.invoice.invoiceNumber),
  );
  if (!primary.length || !input.invoice.invoiceDate)
    throw new Error(
      "The scanned invoice number and document date are required before creating a draft.",
    );
  const invoiceNumbers = unique(
    invoiceDocuments.map((doc) =>
      text(record(doc.extracted_fields).invoiceNumber),
    ),
  );
  const linked = input.documents.filter((doc) => {
    const data = record(doc.extracted_fields);
    if (["Invoice", "Tax Invoice"].includes(text(doc.document_type)))
      return primary.includes(doc);
    const reference =
      text(data.referenceInvoiceNumber) || text(data.invoiceNumber);
    return reference
      ? identity(reference) === identity(input.invoice.invoiceNumber)
      : invoiceNumbers.length === 1;
  });
  const dateSource = input.invoice.fieldSources?.find(
    (source) => source.field === "documentDate",
  );
  const dateDocuments = dateSource
    ? invoiceDocuments.filter(
        (doc) => doc.client_document_id === dateSource.documentId,
      )
    : primary;
  const dates = unique(
    dateDocuments.map(
      (doc) => sapInvoiceDate(record(doc.extracted_fields).documentDate) ?? "",
    ),
  );
  if (dates.length !== 1 || dates[0] !== input.invoice.invoiceDate)
    throw new Error(
      "The invoice document date is missing or conflicting. Review it before creating a draft.",
    );
  const warnings: string[] = [];
  const values: Record<string, string | number | null> = {};
  const preview: DraftHeaderPreview["fields"] = [];
  const put = (
    name: string,
    label: string,
    value: string | number | null,
    source: string,
  ) => {
    if (value !== null) {
      const metadata = fields.get(name)!;
      const type = text(metadata.Type);
      let typed: string | number =
        type === "db_Alpha" || type === "db_Date" ? String(value) : value;
      if (["db_Numeric", "db_Float"].includes(type)) {
        if (!/^\d+(?:\.\d+)?$/.test(String(value)))
          throw new Error(`${label} is incompatible with SAP's numeric field.`);
        typed = Number(value);
        if (
          !Number.isFinite(typed) ||
          (type === "db_Numeric" && !Number.isSafeInteger(typed))
        )
          throw new Error(`${label} exceeds SAP's numeric field.`);
      }
      const size = Number(metadata.EditSize ?? metadata.Size);
      if (type === "db_Alpha" && size > 0 && String(typed).length > size)
        throw new Error(`${label} exceeds SAP's ${size}-character limit.`);
      values[`U_${name}`] = typed;
    } else values[`U_${name}`] = null; // Explicitly clear unavailable PDF values instead of copying GRPO UDFs.
    preview.push({
      key: `U_${name}`,
      label,
      value: values[`U_${name}`] ?? null,
      source,
    });
  };
  if (input.service) {
    preview.push(
      {
        key: "NumAtCard",
        label: "Supplier invoice number",
        value: input.invoice.invoiceNumber,
        source: "Scanned invoice",
      },
      {
        key: "TaxDate",
        label: "Supplier invoice date",
        value: input.invoice.invoiceDate,
        source: "Scanned invoice",
      },
    );
  }
  if (!input.service || fields.get("TATAINV")?.Mandatory === "tYES")
    put(
      "TATAINV",
      "Supplier invoice number",
      input.invoice.invoiceNumber,
      "Scanned invoice",
    );
  if (!input.service || fields.get("TATAINVDT")?.Mandatory === "tYES")
    put(
      "TATAINVDT",
      "Supplier invoice date",
      input.invoice.invoiceDate,
      "Scanned invoice",
    );

  const choose = (
    name: "TRSPRT" | "MTRFORM",
    raw: string[],
    selected: string | undefined,
    label: string,
  ) => {
    const metadata = fields.get(name);
    const required = !input.service || metadata?.Mandatory === "tYES";
    const allowed = metadata ? options(metadata) : [];
    if (!allowed.length && required)
      throw new Error(`SAP did not provide allowed ${label} choices.`);
    if (selected && !allowed.some((row) => row.value === selected))
      throw new Error(`The selected ${label} is not allowed by SAP.`);
    if (name === "TRSPRT" && !input.service) {
      const auto = resolveDraftTransporter(
        linked,
        input.invoice.invoiceNumber,
        allowed,
        !!input.tata,
      );
      if (
        input.choices?.transporterAuto &&
        (!auto.value || selected !== auto.value)
      )
        throw new Error(
          "The transporter details changed. Refresh the SAP match and review the transporter again.",
        );
      const manual = !!selected && !input.choices?.transporterAuto;
      const value = selected || auto.value;
      const source = manual ? "Selected for this draft" : auto.source;
      const notice = manual ? undefined : auto.notice;
      if (notice) warnings.push(notice);
      put(
        name,
        label,
        value || null,
        manual || !value ? source : "Scanned " + source,
      );
      return {
        selectedValue: value,
        options: allowed,
        required,
        source,
        notice,
      };
    }
    const mapped = raw.length === 1 ? optionFor(raw[0], allowed) : "";
    if (name === "MTRFORM" && !input.service) {
      const automatic = raw.length
        ? mapped
        : optionFor("ST", allowed) || optionFor("Straight", allowed);
      if (
        input.choices?.materialFormAuto &&
        (!automatic || selected !== automatic)
      )
        throw new Error(
          "The material form changed. Refresh the SAP match and review the material form again.",
        );
      const manual = !!selected && !input.choices?.materialFormAuto;
      const value = selected || automatic;
      const source = manual
        ? "Selected for this draft"
        : !value
          ? "Selection required"
          : raw.length
            ? "From invoice"
            : "Default · form not specified on invoice";
      const notice = value
        ? undefined
        : raw.length > 1
          ? "The invoice shows different material forms. Choose one for this draft."
          : raw.length
            ? "The invoice form doesn’t match the SAP list. Choose a material form."
            : "Straight is unavailable in SAP. Choose a material form.";
      if (notice) warnings.push(notice);
      put(name, label, value || null, source);
      return {
        selectedValue: value,
        options: allowed,
        required,
        source,
        notice,
        defaulted: !!value && !manual && !raw.length,
      };
    }
    if (raw.length && !mapped)
      warnings.push(
        `${label} from the PDF ${raw.join(", ")} needs a valid SAP selection.`,
      );
    const value = selected || mapped;
    if (metadata && (required || value))
      put(
        name,
        label,
        value || null,
        selected
          ? "Selected for this draft"
          : value
            ? "Scanned packet"
            : "Selection required",
      );
    return { selectedValue: value, options: allowed, required };
  };
  const transporter = choose(
    "TRSPRT",
    [],
    input.choices?.transporter,
    "Transporter",
  );
  const materialCandidates = unique(
    primary.flatMap((doc) => {
      const data = record(doc.extracted_fields);
      return [text(data.materialForm), text(data.materialType)];
    }),
  );
  const materialForm = choose(
    "MTRFORM",
    input.service
      ? materialCandidates
      : invoiceForms(
          materialCandidates,
          input.invoice,
          options(fields.get("MTRFORM")!),
        ),
    input.choices?.materialForm,
    "Material Form",
  );
  if (input.service) {
    for (const name of ["SAMKTW", "TATKTW", "TOTQTY"]) {
      if (fields.get(name)?.Mandatory === "tYES")
        throw new Error(
          `SAP requires ${name} for service invoices. Update the SAP field configuration; no weight or goods quantity will be invented.`,
        );
    }
    return {
      values,
      preview: {
        fields: preview,
        transporter,
        materialForm,
        service: true,
        warnings,
      } satisfies DraftHeaderPreview,
    };
  }

  const fieldsOf = (docs: Document[]) =>
    docs.map((doc) => record(doc.extracted_fields));
  const weights = kataWeights(
    fieldsOf(primary),
    fieldsOf(linked.filter((doc) => doc.document_type === "Weighment Slip")),
    fieldsOf(linked.filter((doc) => doc.document_type === "Lorry Receipt")),
    input.receiptWeights,
    input.choices ?? {},
    warnings,
  );
  put(
    "TATKTW",
    "Supplier Kata Weight (MT)",
    weights.supplier.value,
    weights.supplier.source,
  );
  put(
    "SAMKTW",
    "Samrat Kata Weight (MT)",
    weights.samrat.value,
    weights.samrat.source,
  );
  const units = unique(input.invoice.lines.map((line) => text(line.unit)));
  const quantities = input.invoice.lines.map((line) => line.quantity);
  const complete =
    units.length === 1 &&
    input.invoice.lines.every(
      (line) =>
        useful(line.unit) && line.quantity !== null && line.quantity > 0,
    );
  const total = complete
    ? Number(
        quantities
          .reduce<number>((sum, value) => sum + (value ?? 0), 0)
          .toFixed(6),
      )
    : null;
  if (!complete && !input.service)
    warnings.push(
      "Total invoice quantity cannot be summed because units or quantities are missing or mixed.",
    );
  put(
    "TOTQTY",
    `Total invoice quantity${units.length === 1 ? ` (${units[0]})` : ""}`,
    total,
    total === null ? "Not recorded in PDF" : "Scanned invoice lines",
  );
  return {
    values,
    preview: {
      fields: preview,
      transporter,
      materialForm,
      weightRevision: weights.revision,
      weightReview: weights.review,
      warnings,
    } satisfies DraftHeaderPreview,
  };
}
