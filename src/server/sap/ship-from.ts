import { createHash } from "node:crypto";
import type { ShipFromEvidence, ShipFromPreview } from "@/lib/sap-draft-fields";
import type { MatchResult } from "@/lib/sap-match/types";
import type { SapMatchDocument, SapSupplierRow } from "./service-layer";

const clean = (v: unknown) => (typeof v === "string" ? v.trim() : "");
type Base = MatchResult["baseDocuments"][number];

// Keep only the selected supplier's address IDs and GSTINs, never street or contact details.
export function shipFromEvidence(
  supplier: SapSupplierRow,
  receipts: SapMatchDocument[],
  orders: SapMatchDocument[],
): ShipFromEvidence {
  const options = (supplier.BPAddresses ?? [])
    .flatMap((a) => {
      const value = clean(a.AddressName);
      return a.AddressType === "bo_ShipTo" && value
        ? [{ value, gstin: clean(a.GSTIN).toUpperCase() }]
        : [];
    })
    .sort((a, b) => a.value.localeCompare(b.value));
  const documents = (kind: Base["kind"], rows: SapMatchDocument[]) =>
    rows.flatMap((d) => {
      if (
        d.CardCode !== supplier.CardCode ||
        !d.DocEntry ||
        !d.DocNum ||
        d.Cancelled === "tYES"
      )
        return [];
      return [
        {
          kind,
          docEntry: d.DocEntry,
          docNum: d.DocNum,
          value: clean(d.ShipFrom),
        },
      ];
    });
  return {
    vendor: supplier.CardCode,
    options,
    bases: [...documents("GRPO", receipts), ...documents("PO", orders)],
  };
}

export function shipFromPreview(
  evidence: ShipFromEvidence | undefined,
  vendor: string,
  invoiceGstin: string | null,
  bases: Base[],
): ShipFromPreview | undefined {
  if (!evidence || evidence.vendor !== vendor || !bases.length) return;
  const selected: ShipFromEvidence["bases"] = [];
  for (const base of bases) {
    const hits = evidence.bases.filter(
      (d) =>
        base.kind === d.kind &&
        base.docEntry === d.docEntry &&
        base.docNum === d.docNum,
    );
    if (hits.length !== 1) return;
    selected.push(hits[0]);
  }
  const counts = new Map<string, number>();
  for (const { value } of evidence.options)
    counts.set(value, (counts.get(value) ?? 0) + 1);
  const options = evidence.options.filter((a) => counts.get(a.value) === 1);
  const gstin = clean(invoiceGstin).toUpperCase();
  const source = selected.map((b) => b.kind + " " + b.docNum).join(", ");
  const ids = new Set(selected.map((b) => b.value));
  const original = ids.size === 1 ? selected[0].value : "";
  const option = options.find((o) => o.value === original);
  const reason = !options.length
    ? "No dispatch addresses are available for this supplier. Check the supplier record in SAP."
    : ids.size > 1
      ? "The selected documents have different dispatch addresses. Check the invoice and choose one."
      : !original
        ? "The selected document has no Ship From ID. Choose the address on the invoice."
        : !option
          ? "The address on the selected document is not available for this supplier. Check the invoice."
          : gstin && gstin !== option.gstin
            ? "The supplier GSTIN on the invoice could not be matched to this address. Check the invoice and choose the correct address."
            : "";
  // Postgres can reorder object keys. Compare only canonical values on the live re-read.
  const revision = createHash("sha256")
    .update(
      JSON.stringify([
        vendor,
        gstin,
        selected.map((b) => [b.kind, b.docEntry, b.docNum, b.value]),
        options.map((a) => [a.value, a.gstin]),
      ]),
    )
    .digest("hex");
  return {
    revision,
    options,
    gstin,
    source,
    original,
    reason,
    selectedValue: reason ? "" : original,
  };
}

export function confirmShipFrom(
  preview: ShipFromPreview | undefined,
  choice: unknown,
  revision: unknown,
) {
  if (!preview)
    throw new Error(
      "Could not confirm the supplier address. Refresh the SAP match.",
    );
  if (revision !== preview.revision)
    throw new Error(
      "The supplier or address details changed. Refresh the SAP match and review Ship From ID again.",
    );
  if (
    typeof choice !== "string" ||
    !preview.options.some((o) => o.value === choice)
  )
    throw new Error("Choose a Ship From ID from this supplier’s addresses.");
  return choice;
}
