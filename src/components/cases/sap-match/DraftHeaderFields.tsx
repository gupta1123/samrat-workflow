"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2, Send } from "lucide-react";
import { Button } from "@/components/ui/button";
import { fetchDraftHeaderPreview } from "@/lib/sap-match-client";
import type {
  DraftFieldChoices,
  DraftHeaderPreview,
} from "@/lib/sap-draft-fields";
import { draftSelectionsComplete } from "@/lib/sap-draft-fields";
import { SearchSelect } from "@/components/ui/search-select";
import { ShipFromField, type ShipFromControl } from "./ShipFromField";
import { PostingFieldGrid } from "./PostingFieldGrid";

const formatWeight = (value: number) =>
  value.toLocaleString("en-IN", {
    minimumFractionDigits: 3,
    maximumFractionDigits: 6,
  }) + " MT";

/** Only fetch SAP field definitions when the user opens the posting review. */
export function DraftHeaderFields({
  caseId,
  shipFrom,
  environment = "test",
  confirming = false,
  approveFirst = false,
  busy = false,
  onConfirm,
  onCancel,
  numberingSeriesRetry = false,
}: {
  caseId: string;
  shipFrom?: ShipFromControl;
  environment?: string;
  confirming?: boolean;
  approveFirst?: boolean;
  busy?: boolean;
  onConfirm?: (choices: DraftFieldChoices) => void;
  onCancel?: () => void;
  numberingSeriesRetry?: boolean;
}) {
  const [preview, setPreview] = useState<DraftHeaderPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [choices, setChoices] = useState<DraftFieldChoices>({});
  const [showSeries, setShowSeries] = useState(numberingSeriesRetry);
  const [fetching, setFetching] = useState(true);
  const [retryVersion, setRetryVersion] = useState(0);
  const initializedCase = useRef<string | null>(null);
  useEffect(() => {
    if (numberingSeriesRetry) setShowSeries(true);
  }, [numberingSeriesRetry]);
  useEffect(() => {
    let active = true;
    setError(null);
    setFetching(true);
    if (initializedCase.current !== caseId) {
      setPreview(null);
      setChoices({});
    }
    fetchDraftHeaderPreview(caseId, showSeries)
      .then((value) => {
        if (!active) return;
        setPreview(value);
        setChoices((current) =>
          current.weightRevision === value.weightRevision
            ? current
            : {
                ...current,
                weightRevision: value.weightRevision,
                weights: undefined,
              },
        );
        if (initializedCase.current !== caseId) {
          setChoices({
            weightRevision: value.weightRevision,
            materialForm: value.materialForm.selectedValue,
            transporter: value.transporter.selectedValue,
          });
          initializedCase.current = caseId;
        }
      })
      .catch((error) => {
        if (active)
          setError(
            error instanceof Error
              ? error.message
              : "Could not load draft fields.",
          );
      })
      .finally(() => {
        if (active) setFetching(false);
      });
    return () => {
      active = false;
    };
  }, [caseId, showSeries, retryVersion]);
  return (
    <div className="space-y-2 text-[11px] text-[#3d3530]">
      {error ? (
        <p role="alert" className="text-[#b91c1c]">
          {error}{" "}
          <button
            type="button"
            disabled={busy || fetching}
            className="underline"
            onClick={() => setRetryVersion((value) => value + 1)}
          >
            Retry
          </button>
        </p>
      ) : null}
      {fetching && preview ? (
        <p role="status">Updating SAP draft fields…</p>
      ) : null}
      {!preview ? (
        <p className="flex items-center gap-1.5 text-[#8a7f72]">
          <Loader2 className="h-3 w-3 animate-spin" />
          Loading SAP draft fields…
        </p>
      ) : (
        <>
          <div className="space-y-2">
            {confirming ? (
              <PostingFieldGrid
                fields={preview.fields.filter((field) =>
                  ["U_TATAINV", "U_TATAINVDT", "NumAtCard", "TaxDate"].includes(
                    field.key,
                  ),
                )}
              />
            ) : null}
            <h3 className="text-[11px] font-semibold text-[#111827]">
              {preview.service
                ? "Matched directly to the PO"
                : "Transport & weights"}
            </h3>
            <PostingFieldGrid
              fields={preview.fields.filter(
                (field) =>
                  !["U_SAMKTW", "U_TATKTW"].includes(field.key) &&
                  ![
                    "U_TATAINV",
                    "U_TATAINVDT",
                    "U_TRSPRT",
                    "U_MTRFORM",
                    ...(confirming ? ["NumAtCard", "TaxDate"] : []),
                  ].includes(field.key),
              )}
            />
          </div>
          {confirming && (
            <ShipFromField control={shipFrom ?? null} disabled={busy} />
          )}
          {/* Choices are editable only in the explicit creation confirmation. */}
          {confirming ? (
            <div className="grid gap-2 sm:grid-cols-2">
              {(["transporter", "materialForm"] as const)
                .filter((key) => !preview.service || preview[key].required)
                .map((key) => (
                  <div key={key} className="space-y-1">
                    <span className="block text-[10px] font-medium text-[#6b5d50]">
                      {key === "transporter" ? "Transporter" : "Material Form"}
                    </span>
                    <SearchSelect
                      ariaLabel={
                        key === "transporter"
                          ? "Draft Transporter"
                          : "Draft Material Form"
                      }
                      disabled={busy}
                      options={preview[key].options}
                      value={choices[key] ?? ""}
                      placeholder="Search SAP…"
                      onChange={(value) =>
                        setChoices((current) => ({ ...current, [key]: value }))
                      }
                    />
                  </div>
                ))}
            </div>
          ) : (
            <PostingFieldGrid
              fields={preview.fields.filter((field) =>
                ["U_TRSPRT", "U_MTRFORM"].includes(field.key),
              )}
            />
          )}
          {!preview.service && (
            <div className="space-y-2 rounded-lg border border-[#e0d8cc] bg-white p-3">
              {(["supplier", "samrat"] as const).map((key) => {
                const field = preview.fields.find(
                  (f) =>
                    f.key === (key === "supplier" ? "U_TATKTW" : "U_SAMKTW"),
                );
                if (!field) return null;
                const review = preview.weightReview?.find((r) => r.key === key);
                const selected = review?.options.find(
                  (o) => o.value === choices.weights?.[key],
                );
                const value = selected?.value ?? field.value;
                return (
                  <div key={key}>
                    <div className="flex flex-wrap justify-between gap-x-2">
                      <span>{field.label.replace(" (MT)", "")}</span>
                      <strong className="tabular-nums">
                        {value == null
                          ? review
                            ? "Review required"
                            : "Not recorded"
                          : formatWeight(Number(value))}
                      </strong>
                    </div>
                    {!review && (
                      <div className="text-[#716354]">{field.source}</div>
                    )}
                    {review && (
                      <fieldset className="mt-1 rounded bg-amber-50 p-2 text-amber-950">
                        <legend className="font-medium">
                          {review.options.length === 1
                            ? "Check the original document and confirm this verified weight."
                            : confirming
                              ? "Weights differ. Choose the correct weight."
                              : "Weights differ. Review before confirming."}
                        </legend>
                        {review.options.map((o) => (
                          <label
                            key={o.value}
                            className="flex items-center gap-2 py-1"
                          >
                            {confirming && (
                              <input
                                type={
                                  review.options.length === 1
                                    ? "checkbox"
                                    : "radio"
                                }
                                name={key + "-weight-" + caseId}
                                disabled={busy || fetching}
                                checked={selected?.value === o.value}
                                onChange={() =>
                                  setChoices((prev) => ({
                                    ...prev,
                                    weights: {
                                      ...prev.weights,
                                      [key]:
                                        selected && review.options.length === 1
                                          ? undefined
                                          : o.value,
                                    },
                                  }))
                                }
                              />
                            )}
                            {o.source}{" "}
                            <span className="ml-auto tabular-nums">
                              {formatWeight(o.value)}
                            </span>
                          </label>
                        ))}
                      </fieldset>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          {Array.from(new Set(preview.warnings)).map((warning) => (
            <p key={warning} className="text-[#9a5a0a]">
              {warning}
            </p>
          ))}
          {confirming ? (
            showSeries ? (
              <div className="space-y-1 rounded-lg border border-[#e0d8cc] bg-[#faf8f4] p-3">
                <label
                  htmlFor={`series-${caseId}`}
                  className="block font-medium"
                >
                  SAP numbering series
                </label>
                <select
                  id={`series-${caseId}`}
                  disabled={busy}
                  className="w-full rounded-md border border-[#e0d8cc] bg-white p-2"
                  value={choices.numberingSeries ?? ""}
                  onChange={(event) =>
                    setChoices((current) => ({
                      ...current,
                      numberingSeries: event.target.value
                        ? Number(event.target.value)
                        : undefined,
                    }))
                  }
                >
                  <option value="">Choose a SAP series…</option>
                  {preview.numberingSeries?.options.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
                <p className="text-[#6b5d50]">
                  SAP series for posting date{" "}
                  {preview.numberingSeries?.postingDate}. No series is selected
                  automatically. SAP validates posting permissions and period
                  status when you confirm.
                </p>
                {!preview.numberingSeries?.options.length ? (
                  <p className="text-[#b91c1c]">
                    No available series returned for this date and branch.
                    Contact your SAP administrator.
                  </p>
                ) : null}
              </div>
            ) : (
              <button
                type="button"
                disabled={busy}
                className="text-[#6b4a33] underline"
                onClick={() => setShowSeries(true)}
              >
                Choose a different SAP numbering series
              </button>
            )
          ) : null}
        </>
      )}
      {confirming ? (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button
            size="sm"
            className="h-7 text-[11px]"
            disabled={
              busy ||
              fetching ||
              !preview ||
              !shipFrom?.preview ||
              !shipFrom.value ||
              !!error ||
              (showSeries && !choices.numberingSeries) ||
              Boolean(preview && !draftSelectionsComplete(preview, choices))
            }
            onClick={() =>
              onConfirm?.({
                ...choices,
                shipFrom: shipFrom?.value,
                shipFromRevision: shipFrom?.preview?.revision,
              })
            }
          >
            {busy ? (
              <Loader2 className="mr-1.5 h-3 w-3 animate-spin" />
            ) : (
              <Send className="mr-1.5 h-3 w-3" />
            )}
            {approveFirst ? "Confirm approval & draft" : "Confirm draft"}
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="h-7 text-[11px]"
            disabled={busy}
            onClick={onCancel}
          >
            Cancel
          </Button>
          <span className="text-[#8a7f72]">
            {approveFirst ? "Approval is final. " : ""}Creates a draft in SAP{" "}
            {environment === "live" ? "Production" : "Test"}.
          </span>
        </div>
      ) : null}
    </div>
  );
}
