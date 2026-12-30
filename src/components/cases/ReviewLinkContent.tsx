"use client";

import { Loader2 } from "lucide-react";
import { useLinkStatus } from "next/link";
import type { ReactNode } from "react";
import { fetchCaseDetailPreferCache } from "@/lib/case-persistence";

// Only on actual navigation. If the user has spent over a minute reading
// the PDF, the review page can share the refresh instead of starting later.
export function beginCaseReview(caseId: string, sap = false) {
  void fetchCaseDetailPreferCache(caseId).catch(() => {});
  if (sap) void import("./SapMatchPanel").catch(() => {});
}

// Subscribe only the clicked link to the transition. Next clears pending on
// completion or cancellation, including a return via browser history.
export function ReviewLinkContent({ children }: { children: ReactNode }) {
  const { pending } = useLinkStatus();
  return pending ? (
    <span
      data-review-pending=""
      role="status"
      className="inline-flex items-center gap-1.5"
    >
      <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
      Opening…
    </span>
  ) : (
    children
  );
}
