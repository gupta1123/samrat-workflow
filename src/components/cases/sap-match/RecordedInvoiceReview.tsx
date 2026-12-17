"use client";

import { Check, RefreshCw, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { matchTimestamp } from "@/lib/sap-match/evidence";
import type {
  MatchCheck,
  MatchInvoice,
  MatchResult,
} from "@/lib/sap-match/types";
import { CheckBlock } from "./CheckBlock";
import { SupplierEvidence } from "./MatchingEvidence";
import { formatDate, qty } from "./format";

const money = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 2 });
function amount(value: number | null, currency: string | null) {
  return value === null
    ? "—"
    : `${currency ?? ""} ${money.format(value)}`.trim();
}

/** Independent invoice and SAP lists: their row counts/grouping can differ.
 * There is deliberately no per-product match claim or item-link action here.
 */
export function RecordedInvoiceReview({
  invoice,
  vendor,
  result,
  env,
  busy,
  error,
  onRefresh,
  onChoose,
  onUndo,
  postedByApp = false,
  readOnly = false,
}: {
  invoice: MatchInvoice;
  vendor: { cardCode: string; cardName: string } | null;
  result: MatchResult;
  env: string;
  busy: boolean;
  error: string | null;
  onRefresh: () => void;
  onChoose: (check: MatchCheck, choice: string, reason: string) => void;
  onUndo: (check: MatchCheck) => void;
  /** True when this app created the A/P invoice; false when SAP already had it. */
  postedByApp?: boolean;
  readOnly?: boolean;
}) {
  const recorded = result.existingInvoice!;
  const evidence = recorded.evidence;
  const duplicate = result.checks.find((check) => check.id === "dup");
  const closed = result.status === "closed";
  const uncertain = recorded.comparison === "possible";
  const sameTotal =
    evidence?.total != null &&
    invoice.total != null &&
    invoice.currency &&
    invoice.currency === evidence.currency
      ? Math.round(evidence.total * 100) === Math.round(invoice.total * 100)
      : null;
  const facts: Array<{ label: string; ok: boolean | null; text: string }> = [
    {
      label: "Supplier",
      ok: evidence && vendor ? evidence.cardCode === vendor.cardCode : null,
      text: vendor ? `${vendor.cardName} (${vendor.cardCode})` : "Not matched",
    },
    {
      label: "Total",
      ok: sameTotal,
      text:
        evidence?.total != null
          ? sameTotal
            ? amount(evidence.total, evidence.currency)
            : `SAP ${amount(evidence.total, evidence.currency)} · invoice ${amount(invoice.total, invoice.currency)}`
          : "SAP total unavailable",
    },
    {
      label: "Posted on",
      ok: null,
      text: evidence?.docDate ? formatDate(evidence.docDate) : "Not available",
    },
  ];
  return (
    <div className="space-y-4 px-4 py-3">
      <header className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-[16px] font-semibold text-[#111827]">
            {uncertain
              ? "Possible duplicate in SAP"
              : closed
                ? "Closed, already in SAP"
                : "Already in SAP"}
          </h2>
          <div className="flex items-center gap-3 text-[10px] text-[#8a7f72]">
            <span className="rounded-full bg-[#fdf1dc] px-2 py-1 font-semibold uppercase text-[#8a5207]">
              SAP {env}
            </span>
            <span>Checked {matchTimestamp(result.checkedAt)}</span>
            {!readOnly && (
              <Button
                size="sm"
                variant="outline"
                className="h-7 px-2.5 text-[11px]"
                disabled={busy}
                onClick={onRefresh}
              >
                <RefreshCw className="h-3 w-3" /> Re-check
              </Button>
            )}
          </div>
        </div>
        <p className="text-[12px] leading-5 text-[#3d3530]">
          <b>A/P Invoice {recorded.docNum}</b> ·{" "}
          {postedByApp ? "posted from this app" : "not posted from this app"}
        </p>
        {evidence?.withholding ? (
          <p className="text-sm">
            Before TDS {amount(evidence.total, evidence.currency)} · TDS{" "}
            {amount(evidence.withholding, evidence.currency)} · After TDS{" "}
            {amount(evidence.netPayable ?? null, evidence.currency)}
          </p>
        ) : null}
        {evidence?.settled && (
          <p className="text-sm font-medium">
            SAP shows A/P invoice {recorded.docNum} as settled.
          </p>
        )}
        {uncertain && (
          <p className="text-sm text-amber-900">
            Check the supplier reference, currency and totals. Invoice date{" "}
            {invoice.invoiceDate || "unknown"} · SAP supplier invoice date{" "}
            {evidence?.invoiceDate || "unknown"}. Draft creation is blocked.
          </p>
        )}
        <ul className="grid gap-1.5 sm:grid-cols-3">
          {facts.map((fact) => (
            <li
              key={fact.label}
              className="flex items-start gap-2 rounded-lg border border-[#ede7de] bg-white px-3 py-2 text-[11px] text-[#3d3530]"
            >
              <span
                aria-hidden="true"
                className={`mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full ${fact.ok === true ? "bg-[#e9f4ee] text-[#2c6a4f]" : fact.ok === false ? "bg-[#fdecea] text-[#b91c1c]" : "bg-[#f0ece4] text-[#8a7f72]"}`}
              >
                {fact.ok === true ? (
                  <Check className="h-3 w-3" />
                ) : fact.ok === false ? (
                  <X className="h-3 w-3" />
                ) : (
                  "·"
                )}
              </span>
              <span className="min-w-0">
                <span className="block text-[10px] uppercase tracking-wide text-[#8a7f72]">
                  {fact.label}
                </span>
                <span className="break-words">{fact.text}</span>
              </span>
            </li>
          ))}
        </ul>
        <details className="text-[11px] text-[#6b5d50]">
          <summary className="cursor-pointer font-medium">
            Supplier identification
          </summary>
          <div className="mt-2">
            <SupplierEvidence
              invoice={invoice}
              vendor={vendor}
              result={result}
            />
          </div>
        </details>
      </header>

      {error ? (
        <p
          role="alert"
          className="rounded-lg border border-[#fecaca] bg-[#fef2f2] px-3 py-2 text-[11px] text-[#b91c1c]"
        >
          {error}
        </p>
      ) : null}
      {!uncertain &&
      !readOnly &&
      duplicate &&
      !duplicate.decision &&
      !closed ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#e0d8cc] bg-[#faf8f4] px-4 py-3">
          <div className="min-w-0">
            <p className="text-[12px] font-semibold text-[#111827]">
              Nothing more to post
            </p>
            <p className="text-[11px] text-[#6b5d50]">
              Nothing is sent to SAP; documents stay on file.
            </p>
          </div>
          <Button
            size="sm"
            disabled={busy}
            onClick={() => onChoose(duplicate, "close", "")}
          >
            Close, already in SAP
          </Button>
        </div>
      ) : duplicate ? (
        <CheckBlock
          check={duplicate}
          locked={readOnly}
          busy={busy}
          onChoose={(choice, reason) => onChoose(duplicate, choice, reason)}
          onUndo={() => onUndo(duplicate)}
        />
      ) : null}

      <section className="overflow-hidden rounded-xl border border-[#e0d8cc] bg-white">
        <div className="space-y-1 border-b border-[#ede7de] px-4 py-3">
          <h3 className="text-[13px] font-semibold text-[#111827]">
            How SAP recorded it
          </h3>
          <p className="text-[11px] leading-5 text-[#6b5d50]">
            SAP keeps its own accounting description, so names can differ from
            the invoice.
          </p>
        </div>
        <div className="grid divide-y divide-[#ede7de] lg:grid-cols-2 lg:divide-x lg:divide-y-0">
          <div className="min-w-0 p-4">
            <h4 className="text-[12px] font-semibold text-[#111827]">
              Invoice
            </h4>
            <p className="mt-1 text-[11px] text-[#8a7f72]">
              {invoice.lines.length}{" "}
              {invoice.lines.length === 1 ? "line" : "lines"}
            </p>
            <ol className="mt-3 divide-y divide-[#ede7de]">
              {invoice.lines.map((line) => (
                <li key={line.index} className="space-y-1 py-3 first:pt-0">
                  <p className="break-words text-[12px] font-medium text-[#3d3530]">
                    {line.description ?? "Description not recorded"}
                  </p>
                  {line.vendorItemCode ? (
                    <p className="break-words text-[11px] text-[#6b5d50]">
                      Code:{" "}
                      <span className="font-mono">{line.vendorItemCode}</span>
                    </p>
                  ) : null}
                  <p className="text-[11px] text-[#6b5d50]">
                    Quantity: {qty(line.quantity)} {line.unit ?? ""} · Before
                    tax: {amount(line.amount, invoice.currency)}
                  </p>
                </li>
              ))}
            </ol>
            {invoice.source?.fileName ? (
              <p className="mt-3 break-words text-[10px] text-[#8a7f72]">
                Source: {invoice.source.fileName}
              </p>
            ) : null}
          </div>
          <div className="min-w-0 p-4">
            <h4 className="text-[12px] font-semibold text-[#111827]">
              A/P Invoice {recorded.docNum}
            </h4>
            <p className="mt-1 text-[11px] text-[#8a7f72]">
              {evidence
                ? `${evidence.lines.length} ${evidence.lines.length === 1 ? "line" : "lines"}`
                : ""}
            </p>
            {evidence?.lines.length ? (
              <>
                <ol className="mt-3 divide-y divide-[#ede7de]">
                  {evidence.lines.map((line, index) => (
                    <li
                      key={`${line.lineNum}-${index}`}
                      className="space-y-1 py-3 first:pt-0"
                    >
                      <p className="break-words text-[12px] font-medium text-[#3d3530]">
                        {line.description ?? "Description not recorded"}
                      </p>
                      <p className="break-words text-[11px] text-[#6b5d50]">
                        Code:{" "}
                        <span className="font-mono">
                          {line.itemCode ?? "No item code — account-based line"}
                        </span>
                      </p>
                      <p className="text-[11px] text-[#6b5d50]">
                        Quantity: {qty(line.quantity)} · Before tax:{" "}
                        {amount(line.lineTotal, evidence.currency)}
                      </p>
                      <p
                        className={`inline-flex rounded-full px-2 py-0.5 text-[10px] font-medium ${line.base ? "bg-[#e9f4ee] text-[#2c6a4f]" : "bg-[#f0ece4] text-[#6b5d50]"}`}
                      >
                        {line.base
                          ? `Posted against ${line.base.kind} ${line.base.docNum ?? `(SAP entry ${line.base.docEntry})`}${line.base.lineNum !== null ? ` · line ${line.base.lineNum + 1}` : ""}`
                          : "Posted without a PO or GRPO link"}
                      </p>
                      {line.accountCode ? (
                        <p className="text-[10px] text-[#8a7f72]">
                          SAP account: {line.accountCode}
                        </p>
                      ) : null}
                    </li>
                  ))}
                </ol>
              </>
            ) : (
              <p className="mt-3 rounded-lg bg-[#f8f5ef] p-3 text-[11px] leading-5 text-[#6b5d50]">
                SAP confirms this invoice already exists, but its item details
                are unavailable. Re-check to try again. Duplicate protection
                remains active.
              </p>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
