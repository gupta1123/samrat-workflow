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
import { DraftLocationFields, type SeriesControl } from "./InvoiceSeriesField";
import type { ShipFromControl } from "./ShipFromField";
import {
  MaterialFormField,
  type MaterialControls,
} from "./MaterialDraftFields";
import { TransporterField } from "./TransporterField";
import { draftFreightError } from "@/lib/sap-match/freight";
import { FreightField } from "./FreightField";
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
  series,
  materials,
  materialFieldsShown,
}: {
  caseId: string;
  shipFrom?: ShipFromControl;
  environment?: string;
  confirming?: boolean;
  approveFirst?: boolean;
  busy?: boolean;
  onConfirm?: (choices: DraftFieldChoices) => void;
  onCancel?: () => void;
  series?: SeriesControl;
  materials?: MaterialControls;
  materialFieldsShown?: boolean;
}) {
  const [preview, setPreview] = useState<DraftHeaderPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [choices, setChoices] = useState<DraftFieldChoices>({});
  const [fetching, setFetching] = useState(true);
  const [retryVersion, setRetryVersion] = useState(0);
  const initializedCase = useRef<string | null>(null);
  useEffect(() => {
    let active = true;
    setError(null);
    setFetching(true);
    if (initializedCase.current !== caseId) {
      setPreview(null);
      setChoices({});
    }
    fetchDraftHeaderPreview(caseId)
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
  }, [caseId, retryVersion]);
  const managed = materials && !preview?.service ? materials : undefined;
  const form = managed
    ? (managed.form.manual ?? preview?.materialForm.selectedValue)
    : choices.materialForm;
  const invalidForm =
    !!managed &&
    !!form &&
    !preview?.materialForm.options.some((o) => o.value === form);
  const carrier = managed
    ? (managed.transporter.manual ?? preview?.transporter.selectedValue)
    : choices.transporter;
  const invalidCarrier =
    !!managed &&
    !!carrier &&
    !preview?.transporter.options.some((o) => o.value === carrier);
  return (
    <div
      className={`text-[11px] text-[#3d3530] ${confirming ? "space-y-4" : "space-y-2"}`}
    >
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
          <div className={confirming ? "space-y-3" : "space-y-2"}>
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
            <DraftLocationFields
              shipFrom={shipFrom}
              series={series}
              disabled={busy}
              framed={false}
            />
          )}
          {confirming ? (
            <div className="grid gap-x-5 gap-y-4 sm:grid-cols-2">
              {(["transporter", "materialForm"] as const)
                .filter((key) => !preview.service || preview[key].required)
                .map((key) =>
                  key === "transporter" && managed ? (
                    <TransporterField
                      key={key}
                      control={managed.transporter}
                      info={preview.transporter}
                      disabled={busy || fetching}
                      framed={false}
                    />
                  ) : key === "materialForm" && managed ? (
                    <MaterialFormField
                      key={key}
                      control={managed.form}
                      info={preview.materialForm}
                      disabled={busy || fetching}
                    />
                  ) : (
                    <div key={key} className="min-w-0 space-y-1.5">
                      <span className="block text-xs font-semibold text-[#3d3530]">
                        {key === "transporter"
                          ? "Transporter"
                          : "Material Form"}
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
                          setChoices((current) => ({
                            ...current,
                            [key]: value,
                          }))
                        }
                      />
                    </div>
                  ),
                )}
            </div>
          ) : (
            <PostingFieldGrid
              fields={preview.fields.filter(
                (field) =>
                  !materialFieldsShown &&
                  ["U_MTRFORM", "U_TRSPRT"].includes(field.key),
              )}
            />
          )}
          {confirming && preview.freight && (
            <FreightField review={preview.freight} disabled />
          )}
          {!preview.service && (
            <div
              className={`rounded-lg border border-[#e0d8cc] bg-white p-3 ${confirming ? "grid gap-x-5 gap-y-3 sm:grid-cols-2" : "space-y-2"}`}
            >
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
          {Array.from(new Set(preview.warnings))
            .filter(
              (w) =>
                !(materialFieldsShown || managed) ||
                (w !== preview.transporter.notice &&
                  w !== preview.materialForm.notice),
            )
            .map((warning) => (
              <p key={warning} className="text-[#9a5a0a]">
                {warning}
              </p>
            ))}
        </>
      )}
      {confirming ? (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button
            size="sm"
            className="h-8 text-[11px]"
            disabled={
              busy ||
              fetching ||
              !preview ||
              !shipFrom?.preview ||
              !shipFrom.value ||
              !!error ||
              !series?.preview ||
              !series.value ||
              preview?.freight?.stale ||
              !!draftFreightError(preview?.freight) ||
              invalidCarrier ||
              invalidForm ||
              Boolean(
                preview &&
                !draftSelectionsComplete(preview, {
                  ...choices,
                  transporter: carrier,
                  materialForm: form,
                }),
              )
            }
            onClick={() =>
              onConfirm?.({
                ...choices,
                transporter: carrier,
                materialForm: form,
                materialFormAuto:
                  managed && !managed.form.manual && form ? true : undefined,
                transporterAuto:
                  managed && !managed.transporter.manual && carrier
                    ? true
                    : undefined,
                shipFrom: shipFrom?.value,
                shipFromRevision: shipFrom?.preview?.revision,
                freightRevision: preview?.freight?.revision,
                seriesRevision: series?.preview?.revision,
                numberingSeries: series?.override,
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
            className="h-8 text-[11px]"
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
