"use client";

import { useState, type ReactNode } from "react";
import { Check, Loader2, X } from "lucide-react";

import { CaseConfirmDialog } from "@/components/cases/CaseConfirmDialog";
import { Button } from "@/components/ui/button";
import { updateCaseDecision } from "@/lib/case-persistence";

type Decision = "accepted" | "rejected";

/**
 * Approve or reject the case from the SAP step, so the reviewer does not have
 * to leave the page. The server still enforces every approval rule.
 */
export function CaseDecisionActions({
  caseId,
  blockedReason,
  disabled = false,
  onDecided,
  onSaving,
  bar = false,
  primary,
  link,
}: {
  caseId: string;
  /** Why approval is not possible yet, when the page already knows. */
  blockedReason?: string | null;
  disabled?: boolean;
  onSaving?: (saving: boolean) => void;
  /** One aligned row: the note on the left, the buttons on the right. */
  bar?: boolean;
  /** A stronger next step shown after Approve in the bar. */
  primary?: ReactNode;
  /** Shown beside the reason approval is blocked. */
  link?: ReactNode;
  onDecided: (decision: Decision) => void | Promise<void>;
}) {
  const [confirming, setConfirming] = useState<Decision | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function decide(decision: Decision) {
    if (saving || disabled || (decision === "accepted" && blockedReason))
      return;
    setSaving(true);
    onSaving?.(true);
    setError(null);
    try {
      await updateCaseDecision(caseId, decision);
      setConfirming(null);
      await onDecided(decision);
    } catch (failure) {
      setConfirming(null);
      setError(
        failure instanceof Error
          ? failure.message
          : `Could not ${decision === "accepted" ? "approve" : "reject"} the case.`,
      );
    } finally {
      setSaving(false);
      onSaving?.(false);
    }
  }

  const approveBlocked = Boolean(blockedReason);
  const approve = (
    <Button
      type="button"
      size="sm"
      variant={primary ? "outline" : "default"}
      className={`h-8 rounded-lg px-3 text-[11px] font-medium ${primary ? "border-[#b9d5c5] text-[#245a42] hover:bg-[#f1f8f4]" : "bg-[#2d6a4f] text-white hover:bg-[#245a42]"}`}
      disabled={disabled || saving || approveBlocked}
      onClick={() => setConfirming("accepted")}
    >
      {saving && confirming === "accepted" ? (
        <Loader2 className="h-3 w-3 animate-spin" />
      ) : (
        <Check className="h-3 w-3" strokeWidth={3} />
      )}
      Approve
    </Button>
  );
  const reject = (
    <Button
      type="button"
      size="sm"
      variant="outline"
      className="h-8 rounded-lg border-[#e5c3bd] px-3 text-[11px] font-medium text-[#b3261e] hover:bg-[#fdf6f5]"
      disabled={disabled || saving}
      onClick={() => setConfirming("rejected")}
    >
      <X className="h-3 w-3" strokeWidth={3} />
      Reject
    </Button>
  );
  return (
    <div
      className={
        bar
          ? "flex flex-wrap items-center justify-between gap-x-6 gap-y-3"
          : "space-y-2"
      }
    >
      <p
        className={`text-[#6b5d50] ${bar ? "min-w-0 flex-1 basis-72 text-xs leading-5" : "text-[11px]"}`}
      >
        Approve this case to create the A/P Invoice Draft.
        {blockedReason ? (
          <b className="ml-1 font-semibold text-[#8a5207]">{blockedReason}</b>
        ) : null}
        {link}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        {bar ? reject : approve}
        {bar ? approve : reject}
        {primary}
      </div>
      {error ? (
        <p
          role="alert"
          className="basis-full rounded-lg border border-[#f3c6c0] bg-[#fdf6f5] px-3 py-2 text-[11px] text-[#b3261e]"
        >
          {error}
        </p>
      ) : null}
      <CaseConfirmDialog
        open={confirming !== null}
        title={
          confirming === "rejected" ? "Reject this case?" : "Approve this case?"
        }
        description={
          confirming === "rejected"
            ? "Rejected cases are final and no A/P Invoice Draft can be created from them."
            : "Approved cases are final. You can then create the A/P Invoice Draft in SAP."
        }
        confirmLabel={
          confirming === "rejected" ? "Reject case" : "Approve case"
        }
        variant={confirming === "rejected" ? "danger" : "default"}
        loading={saving}
        onOpenChange={(open) => {
          if (!open && !saving) setConfirming(null);
        }}
        onConfirm={() => confirming && void decide(confirming)}
      />
    </div>
  );
}
