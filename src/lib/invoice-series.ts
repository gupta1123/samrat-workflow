import type { PlannedPayload } from "./sap-match/types";

export type InvoiceSeriesPreview = {
  code: number;
  name: string;
  revision: string;
  source: string;
};
export type SeriesOption = { value: string; label: string };

// Labels only. SAP provides the actual series ID and decides its availability.
export function seriesLabel(name: string) {
  const short = name.split(" — ")[0].trim();
  if (/^APPIN\d+$/i.test(short)) return "AP – Andhra Pradesh · " + short;
  if (/^TGPIN\d+$/i.test(short)) return "TG – Telangana · " + short;
  return name;
}

export function seriesGroups(
  preview: InvoiceSeriesPreview,
  options: SeriesOption[],
) {
  const automatic = String(preview.code);
  const available = new Map(options.map((o) => [o.value, o.label]));
  if (!available.has(automatic))
    available.set(automatic, preview.name || automatic);
  const preferred: SeriesOption[] = [],
    other: SeriesOption[] = [];
  for (const [value, name] of available) {
    const label = seriesLabel(name);
    const item = { value, label };
    if (label !== name || value === automatic) preferred.push(item);
    else other.push(item);
  }
  return { preferred, other };
}

// Changes of invoice, posting date or matched lines invalidate an earlier choice.
export function seriesScope(plan: PlannedPayload) {
  return JSON.stringify([
    plan.cardCode,
    plan.numAtCard,
    plan.docDate,
    plan.branchId,
    plan.lines.map((l) => [l.baseType, l.baseEntry, l.baseDocNum, l.baseLine]),
  ]);
}
