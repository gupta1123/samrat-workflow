"use client";

import { Loader2 } from "lucide-react";
import { useEffect, useState } from "react";

import { apiFetch } from "@/lib/api-client";
import type { SapMatchResponse } from "@/lib/sap-match-client";
import {
  findPostedApInvoice,
  needsSapMatchPolling,
  pollSapMatch,
} from "@/lib/sap-match-progress";
import { matchTimestamp, truthfulChecks } from "@/lib/sap-match/evidence";
import { reviewModel, visibleChecks } from "@/lib/sap-match/review-model";
import { sapMatchPresentation } from "@/lib/sap-match/terminology";
import { CheckBlock } from "./sap-match/CheckBlock";
import {
  CandidateEvidence,
  ItemMatchingEvidence,
  SupplierEvidence,
} from "./sap-match/MatchingEvidence";
import { RecordedInvoiceReview } from "./sap-match/RecordedInvoiceReview";
import { ReviewHeader } from "./sap-match/ReviewHeader";
import { SavedPostingPreview } from "./sap-match/SavedPostingPreview";
import { WhatGoesToSap } from "./sap-match/WhatGoesToSap";
import { inr, qty } from "./sap-match/format";

const readOnly = () => {};

export default function SapQuickView({ caseId }: { caseId: string }) {
  const [data, setData] = useState<SapMatchResponse | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let stopPolling: (() => void) | undefined;
    const fail = () => {
      if (!controller.signal.aborted) setFailed(true);
    };
    async function read() {
      const response = await apiFetch(
        `/api/cases/${encodeURIComponent(caseId)}/sap-match?preview=1`,
        { cache: "no-store", signal: controller.signal },
      );
      if (!response.ok) throw new Error("Preview unavailable");
      const value: SapMatchResponse = await response.json();
      if (controller.signal.aborted) return null;
      setData(value);
      return value;
    }
    setFailed(false);
    setData(null);
    void read()
      .then((value) => {
        if (!controller.signal.aborted && needsSapMatchPolling(value)) {
          stopPolling = pollSapMatch(read, fail);
        }
      })
      .catch(fail);
    return () => {
      controller.abort();
      stopPolling?.();
    };
  }, [caseId, attempt]);

  if (failed || (data && !data.available && data.sapError && !data.matchJob)) {
    return (
      <div
        role="alert"
        className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800"
      >
        We couldn’t load the SAP details right now.
        <button
          type="button"
          className="ml-2 font-medium underline"
          onClick={() => setAttempt((n) => n + 1)}
        >
          Try again
        </button>
      </div>
    );
  }
  if (!data || needsSapMatchPolling(data)) {
    return (
      <p
        role="status"
        className="flex items-center gap-2 text-sm text-[#6b5d50]"
      >
        <Loader2 className="size-4 animate-spin" />
        {data ? "Matching with SAP…" : "Loading SAP details…"}
      </p>
    );
  }
  return <Details data={data} caseId={caseId} />;
}

function Details({ data, caseId }: { data: SapMatchResponse; caseId: string }) {
  const posted = findPostedApInvoice(data.postings, data.sapEnv);
  const saved = posted ? data.postedDetails : data.draftDetails;
  const draft = data.postings.find(
    (entry) =>
      entry.kind === "AP" &&
      entry.sap_env === data.sapEnv &&
      entry.status === "prepared" &&
      entry.sap_docnum,
  );
  const match = saved?.match ?? (data.available ? data : null);
  const savedTitle = posted
    ? `Posted as A/P Invoice ${posted.sap_docnum}`
    : draft
      ? `Draft ${draft.sap_docnum} saved in SAP`
      : null;
  const savedPreview = saved && (
    <div className="rounded-xl border border-[#e0d8cc] bg-white pt-3">
      <SavedPostingPreview
        caseId={caseId}
        details={saved}
        posted={Boolean(posted)}
      />
    </div>
  );
  if (!match) {
    const message =
      data.caseStatus === "processing"
        ? "Analysis is still in progress."
        : data.caseStatus === "failed"
          ? "Analysis failed. View the case for details."
          : data.caseStatus === "draft"
            ? "SAP details will appear after analysis."
            : data.matchJob?.status === "failed" ||
                data.matchJob?.status === "cancelled"
              ? "Matching didn’t finish. Open SAP Draft to review this case."
              : !data.available
                ? data.reason
                : null;
    return (
      <div className="space-y-4">
        <p
          role="status"
          className="rounded-xl border border-[#e0d8cc] bg-white p-4 text-sm"
        >
          {savedTitle || message || "No SAP match is available yet."}
        </p>
        {savedPreview}
      </div>
    );
  }

  const { invoice, vendor } = match;
  const result = sapMatchPresentation(
    { ...match.result, checks: truthfulChecks(match.result) },
    [
      invoice.vendorName ?? "",
      vendor?.cardName ?? "",
      ...invoice.lines.map((line) => line.description ?? ""),
    ],
  );
  if (!saved && result.existingInvoice?.kind === "invoice") {
    return (
      <RecordedInvoiceReview
        readOnly
        invoice={invoice}
        vendor={vendor}
        result={result}
        env={data.sapEnv}
        busy={false}
        error={null}
        onRefresh={readOnly}
        onChoose={readOnly}
        onUndo={readOnly}
      />
    );
  }
  const review = reviewModel(result, { approved: data.postable, invoice });
  const passed = result.checks.filter(
    (check) => check.sev === "pass" && !check.open && !check.decision,
  );
  return (
    <div className="space-y-4">
      <ReviewHeader
        title={savedTitle ?? review.title}
        tone={saved ? "ok" : review.tone}
        env={data.sapEnv}
        invoice={invoice}
        vendor={vendor}
        result={result}
        checkedAt={result.checkedAt ?? data.matchJob?.finishedAt}
        savedLabel={
          saved ? `Comparison saved ${matchTimestamp(saved.recordedAt)}` : null
        }
        unchecked={result.checks.filter(
          (check) => check.sev === "unchecked" && check.lineIndex === null,
        )}
        busy={false}
        extras={{
          supplier: (
            <SupplierEvidence
              invoice={invoice}
              vendor={vendor}
              result={result}
            />
          ),
          item: result.lines.map((line) => (
            <ItemMatchingEvidence
              key={line.index}
              invoice={invoice}
              line={line}
              bare
            />
          )),
        }}
      />
      {saved ? (
        <p className="text-xs text-[#6b5d50]">
          The comparison shows quantities at the time of submission.
        </p>
      ) : data.caseStatus === "rejected" ? (
        <p className="text-sm text-rose-800">This case was rejected.</p>
      ) : review.blockedReason && !review.terminal ? (
        <p className="text-sm text-[#79512b]">{review.blockedReason}</p>
      ) : null}
      {visibleChecks(result)
        .filter((check) => !saved || check.decision)
        .map((check) => (
          <CheckBlock
            key={check.id}
            check={check}
            locked
            busy={false}
            onChoose={readOnly}
            onUndo={readOnly}
          />
        ))}
      {result.lines.length > 0 && (
        <section className="divide-y divide-[#eee8de] rounded-xl border border-[#e0d8cc] bg-white text-xs">
          <h3 className="px-4 py-3 font-semibold">
            Invoice lines{" "}
            {invoice.servicePeriod && (
              <span className="font-normal text-[#6b5d50]">
                {" "}
                · {invoice.servicePeriod}
              </span>
            )}
          </h3>
          {result.lines.map((line) => {
            const source = invoice.lines.find(
              (row) => row.index === line.index,
            );
            const allocated = line.candidates.filter(
              (candidate) => candidate.allocated > 0,
            );
            return (
              <div
                key={line.index}
                className="grid gap-2 px-4 py-3 sm:grid-cols-2"
              >
                <div>
                  <p className="font-medium">
                    {line.index + 1}.{" "}
                    {source?.description ||
                      line.itemName ||
                      line.itemCode ||
                      "Invoice line"}
                  </p>
                  <p className="mt-1 text-[#6b5d50]">
                    {qty(line.invoiceQty)} {source?.unit} ×{" "}
                    {inr(line.invoiceRate)} · {inr(line.invoiceAmount)}
                  </p>
                </div>
                <div className="min-w-0 space-y-1">
                  {line.itemCode && (
                    <p className="font-medium">
                      {line.itemCode} · {line.itemName}
                    </p>
                  )}
                  {line.po?.docNum != null && (
                    <p>
                      PO {line.po.docNum} · {qty(line.po.qty)} ×{" "}
                      {inr(line.po.rate)}
                    </p>
                  )}
                  {!allocated.length && (
                    <p className="text-[#8a5207]">No allocation yet</p>
                  )}
                  {allocated.map((base) => (
                    <details key={base.key}>
                      <summary className="cursor-pointer font-medium text-[#24583e]">
                        {base.kind} {base.docNum} · Line {base.lineNum + 1} ·{" "}
                        {qty(base.allocated)} allocated
                      </summary>
                      {base.poEvidence?.lineRemarks && (
                        <p className="my-1">{base.poEvidence.lineRemarks}</p>
                      )}
                      <CandidateEvidence
                        invoice={invoice}
                        candidate={base}
                        compact
                      />
                    </details>
                  ))}
                </div>
              </div>
            );
          })}
        </section>
      )}
      {savedPreview ?? (
        <WhatGoesToSap
          caseId={caseId}
          result={result}
          invoice={invoice}
          lines={result.lines}
          vendorLabel={
            vendor
              ? `${vendor.cardName} (${vendor.cardCode})`
              : (invoice.vendorName ?? "Supplier")
          }
        />
      )}
      {passed.length > 0 && (
        <details className="text-xs text-[#6b4a33]">
          <summary className="cursor-pointer font-medium">
            Checks passed ({passed.length})
          </summary>
          <ul className="mt-2 list-inside list-disc space-y-1">
            {passed.map((check) => (
              <li key={check.id}>{check.title}</li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
