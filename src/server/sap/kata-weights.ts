import { createHash } from "node:crypto";
import type { PlannedPayload, SapReceiptLine } from "@/lib/sap-match/types";
import type { DraftFieldChoices, KataReview } from "@/lib/sap-draft-fields";

type Fields = Record<string, unknown>;
const text = (v: unknown) =>
  typeof v === "string" || typeof v === "number" ? String(v).trim() : "";
const round = (n: number) => Number(n.toFixed(6));
const numberPattern = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/;
function positive(v: unknown) {
  const s = text(v);
  if (!numberPattern.test(s)) return null;
  const n = Number(s.replaceAll(",", ""));
  return Number.isFinite(n) && n > 0 ? n : null;
}
export function draftWeightTonnes(value: unknown) {
  const m = text(value).match(
    /^([\d,.]+)\s*(KG|KGS|KILOGRAMS?|TO|MT|MTS|TONS?|TONNES?)$/i,
  );
  const n = m && positive(m[1]);
  return n && m ? round(/^K/i.test(m[2]) ? n / 1000 : n) : null;
}
export type ReceiptWeights = {
  supplier: number | null;
  samrat: number | null;
  source: string;
  multiple: boolean;
  partial: boolean;
};
// Header weights belong to a complete receipt. Count a multi-line GRPO only once.
export function selectedWeights(
  plan: PlannedPayload,
  receipts: SapReceiptLine[],
): ReceiptWeights | undefined {
  const lines = plan.lines.filter((l) => l.baseType === 20);
  if (!lines.length) return;
  const entries = [...new Set(lines.map((l) => l.baseEntry))].sort(
    (a, b) => a - b,
  );
  const groups = entries.map((id) => {
    const rows = receipts.filter(
      (r) => r.docEntry === id && r.cardCode === plan.cardCode,
    );
    const selected = lines.filter((l) => l.baseEntry === id);
    const header = rows[0]?.kata;
    if (
      !header ||
      rows.length !== header.lineCount ||
      !rows.every((r) => {
        const booked = selected
          .filter((l) => l.baseLine === r.lineNum && l.itemCode === r.itemCode)
          .reduce((s, l) => s + l.quantity, 0);
        return booked > 0 && round(booked) === round(r.quantity);
      })
    )
      return null;
    return header;
  });
  const sum = (key: "supplier" | "samrat") =>
    groups.every((g) => positive(g?.[key]) !== null)
      ? round(groups.reduce((s, g) => s + Number(positive(g?.[key])), 0))
      : null;
  return {
    supplier: sum("supplier"),
    samrat: sum("samrat"),
    source:
      "GRPO " +
      entries
        .map((id) => lines.find((l) => l.baseEntry === id)!.baseDocNum)
        .join(", "),
    multiple: entries.length > 1,
    partial: groups.includes(null),
  };
}

function labelled(f: Fields) {
  const explicit = draftWeightTonnes(f.netWeight);
  if (explicit !== null) return explicit;
  const unit = text(f.netWeightUnit) || text(f.weightUnit);
  return unit ? draftWeightTonnes(text(f.netWeight) + " " + unit) : null;
}
function read(f: Fields, anchors: number[]) {
  const explicit = labelled(f);
  if (explicit !== null) return explicit;
  if (text(f.netWeightUnit) || text(f.weightUnit)) return null;
  const n = positive(f.netWeight);
  if (!n) return null;
  // No magnitude guesses. Only one interpretation may agree with independent evidence.
  const options = [round(n), round(n / 1000)].filter((v) =>
    anchors.includes(v),
  );
  return options.length === 1 ? options[0] : null;
}
export function kataWeights(
  primary: Fields[],
  slips: Fields[],
  lrs: Fields[],
  grpo: ReceiptWeights | undefined,
  choices: DraftFieldChoices,
  warnings: string[],
) {
  const review: KataReview[] = [];
  const receiving: Fields[] = [];
  let ignored = 0;
  let dispatch = 0;
  const normalize = (value: unknown) =>
    text(value)
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "");
  const vehicles = primary
    .map((f) => normalize(f.vehicleNumber))
    .filter(Boolean);
  const vendors = primary
    .map((f) => normalize(f.vendorName || f.supplierName))
    .filter(Boolean);
  for (const slip of slips) {
    const name = text(slip.weighbridgeName)
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, " ")
      .trim();
    const vehicle = normalize(slip.vehicleNumber);
    if (vehicle && vehicles.length && !vehicles.includes(vehicle)) {
      warnings.push(
        "A weighment slip has a different vehicle number and was excluded.",
      );
      continue;
    }
    if (
      name &&
      (vendors.includes(normalize(name)) ||
        /^BEEKAY STEEL INDUSTRIES\b/.test(name))
    ) {
      dispatch++;
      continue;
    }
    if (
      /^SAMRAT IRONS? (?:PVT|PRIVATE) (?:LTD|LIMITED)\b/.test(name) ||
      /^SAMRAT IRONS?$/.test(name)
    )
      receiving.push(slip);
    else if (text(slip.netWeight)) ignored++;
  }
  if (dispatch)
    warnings.push("Supplier dispatch slip excluded from Samrat Kata.");
  if (ignored)
    warnings.push(
      "A slip could not be verified as a Samrat receiving slip. Its weight was excluded from Samrat Kata.",
    );
  if (grpo?.partial)
    warnings.push(
      "The full GRPO weight cannot be used for a partial or incomplete receipt.",
    );
  function resolve(
    key: KataReview["key"],
    groups: [string, Fields[]][],
    base: number | null,
  ) {
    let unverified = false;
    const options = new Map<number, string[]>();
    const add = (value: number, source: string) => {
      const sources = options.get(value) ?? [];
      if (!sources.includes(source)) sources.push(source);
      options.set(value, sources);
    };
    const anchors = groups
      .filter(
        ([source, rows]) =>
          source === "Invoice" || (!grpo?.multiple && rows.length === 1),
      )
      .flatMap(([, rows]) => rows.map(labelled))
      .filter((v): v is number => v !== null);
    if (base) anchors.push(base);
    const label = key === "supplier" ? "Supplier" : "Samrat";
    for (const [source, rows] of groups) {
      const raw = rows.filter((f) => text(f.netWeight));
      if (!raw.length) continue;
      if (
        source !== "Invoice" &&
        (grpo?.multiple ||
          raw.length > 1 ||
          (grpo?.partial && key === "samrat"))
      ) {
        warnings.push(
          `Check ${source} weights separately. Individual weights cannot be treated as the entire delivery.`,
        );
        continue;
      }
      for (const f of raw) {
        const n = read(f, anchors);
        if (n !== null) add(n, source);
        else {
          unverified = true;
          warnings.push(
            `${label} Kata · ${source} weight “${text(f.netWeight)}” has no verified unit. Check the original document.`,
          );
        }
      }
    }
    if (base && grpo) add(base, grpo.source);
    const candidates = [...options].map(([value, sources]) => ({
      value,
      source: sources.join(" + "),
    }));
    if (candidates.length > 1 || (unverified && candidates.length === 1))
      review.push({ key, label: label + " Kata Weight", options: candidates });
    const chosen =
      candidates.length === 1 && !unverified
        ? candidates[0]
        : candidates.find((c) => c.value === choices.weights?.[key]);
    return {
      value: chosen?.value ?? null,
      source:
        chosen?.source ??
        (candidates.length ? "Review required" : "No verified weight"),
    };
  }
  const linkedLrs = lrs.filter((lr) => {
    const vehicle = normalize(lr.vehicleNumber);
    if (!vehicle || !vehicles.length || vehicles.includes(vehicle)) return true;
    warnings.push(
      "An LR with a different vehicle number was excluded from Supplier Kata.",
    );
    return false;
  });
  const supplier = resolve(
    "supplier",
    [
      ["Invoice", primary],
      ["LR", linkedLrs],
    ],
    grpo?.supplier ?? null,
  );
  const samrat = resolve(
    "samrat",
    [["Samrat slip", receiving]],
    grpo?.samrat ?? null,
  );
  const revision = createHash("sha256")
    .update(
      JSON.stringify([
        primary.map((f) => [f.netWeight, f.vehicleNumber]),
        slips.map((f) => [f.weighbridgeName, f.netWeight]),
        lrs.map((f) => [f.netWeight, f.vehicleNumber]),
        grpo,
        review,
        review.some((r) => r.key === "supplier") ? null : supplier,
        review.some((r) => r.key === "samrat") ? null : samrat,
      ]),
    )
    .digest("hex");
  return { supplier, samrat, review, revision };
}
