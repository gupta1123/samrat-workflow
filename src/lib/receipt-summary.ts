import type {
  GrpoUploadState,
  GrpoAutomaticStatus,
  GrpoSapDraftState,
  GrpoPdfAvailability,
} from "./grpo-import";
import type { SapInspectorLine } from "./sap-inspector";

export const filters = {
  all: "All receipts",
  ready: "Ready for SAP",
  review: "Needs review",
  waiting: "Awaiting documents",
  working: "In progress",
  done: "Drafted / posted",
} as const;
export type ReceiptFilter = keyof typeof filters;
export function receiptStatus(
  upload?: GrpoUploadState,
  existing?: GrpoSapDraftState,
  auto?: GrpoAutomaticStatus,
  pdf?: GrpoPdfAvailability,
): { group: Exclude<ReceiptFilter, "all">; label: string } {
  const draft =
    [upload?.sapDraft, existing].find((d) => d?.status === "posted") ??
    [upload?.sapDraft, existing].find((d) => d?.status === "created");
  if (draft)
    return {
      group: "done",
      label: [
        draft.status === "posted" ? "Posted" : "Draft created",
        draft.docNum ?? draft.docEntry,
      ]
        .filter(Boolean)
        .join(" · "),
    };
  const review = (label: string) => ({ group: "review" as const, label });
  if (upload?.deleted) return review("In Recycle Bin");
  if (upload?.status === "processing")
    return { group: "working", label: "Analysing" };
  if (
    auto === "waiting" &&
    (!upload || ["failed", "draft"].includes(upload.status))
  )
    return { group: "working", label: "Analysis queued" };
  if (!upload) {
    if (auto === "missing_invoice_reference")
      return review("Missing invoice no.");
    if (auto === "case_exists") return review("Case already exists");
    if (auto === "unavailable") return review("Status unavailable");
    if (pdf?.status === "missing")
      return { group: "waiting", label: "Missing PDF" };
    return review(
      pdf?.status === "available" ? "PDF available" : "PDF status unknown",
    );
  }
  if (upload.status === "failed") return review("Analysis failed");
  if (upload.status === "draft") return review("Analysis pending");
  if (upload.status === "rejected") return review("Rejected");
  if (upload.sapDraft?.status !== "not_created")
    return review("Check draft status");
  if (upload.match?.state === "working")
    return { group: "working", label: "Matching in SAP" };
  if (upload.match?.state === "review") return review("Check SAP match");
  if (upload.status === "completed") return review("Pending approval");
  if (upload.status === "accepted" && upload.match?.state === "ready")
    return { group: "ready", label: filters.ready };
  return review("Check SAP status");
}

export function unitOf(line: Pick<SapInspectorLine, "raw">) {
  for (const v of [line.raw.UoMCode, line.raw.MeasureUnit]) {
    if (typeof v === "string" && v.trim() && !/^(manual|-1)$/i.test(v.trim()))
      return v.trim();
  }
  return "";
}
export function outstanding(
  lines: Pick<SapInspectorLine, "raw" | "openQuantity">[],
) {
  const open = lines.filter(
    (l) => l.openQuantity === null || (l.openQuantity ?? 0) > 0,
  );
  if (!open.length || open.some((l) => l.openQuantity == null)) return null;
  const unit = unitOf(open[0]);
  if (open.length > 1 && (!unit || open.some((l) => unitOf(l) !== unit)))
    return null;
  return {
    unit,
    value: open.reduce((sum, l) => sum + (l.openQuantity ?? 0), 0),
  };
}
