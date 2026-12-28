"use client";

import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api-client";
import type { SapMatchResponse } from "@/lib/sap-match-client";
import {
  seriesGroups,
  seriesScope,
  type InvoiceSeriesPreview,
  type SeriesOption,
} from "@/lib/invoice-series";
import { ShipFromField, type ShipFromControl } from "./ShipFromField";

type State = {
  key: string;
  preview?: InvoiceSeriesPreview;
  error?: string;
  options?: SeriesOption[];
  optionsFailed?: boolean;
};

// Look up the source separately so optional alternatives never hold up the normal draft flow.
export function useInvoiceSeries(
  caseId: string,
  data: SapMatchResponse | null,
  enabled: boolean,
) {
  const plan = enabled && data?.available ? data.result.payload : null;
  const scope = plan
    ? JSON.stringify([caseId, data?.sapEnv, seriesScope(plan)])
    : "";
  const [state, set] = useState<State | null>(null);
  const [manual, choose] = useState<{
    scope: string;
    revision: string;
    value: string;
  } | null>(null);
  const [request, refresh] = useState({ attempt: 0, review: "" });
  const key =
    scope &&
    JSON.stringify([
      scope,
      data?.available ? data.result.checkedAt : null,
      data?.matchJob?.finishedAt,
      request.attempt,
    ]);
  useEffect(() => {
    if (!key) return;
    const abort = new AbortController();
    const update = (part: Partial<State>) => {
      if (!abort.signal.aborted)
        set((old) => ({ ...(old?.key === key ? old : { key }), ...part }));
    };
    const get = async (query: string) => {
      const response = await apiFetch(
        "/api/cases/" +
          encodeURIComponent(caseId) +
          "/sap-match/draft?" +
          query +
          (request.attempt ? "&fresh=1" : ""),
        { cache: "no-store", signal: abort.signal },
      );
      const body = await response.json();
      if (!response.ok)
        throw new Error(response.status === 409 ? body.error : "");
      return body;
    };
    void get("seriesPreview=1")
      .then((body) => {
        if (!body.series?.revision || !body.series?.code) throw new Error();
        update({ preview: body.series });
      })
      .catch((error) =>
        update({
          error:
            error instanceof Error &&
            error.message.startsWith("These documents")
              ? error.message
              : "Couldn’t load the invoice series. Check the match and try again.",
        }),
      );
    void get("seriesOptions=1")
      .then((body) => {
        const options = body.options;
        if (!Array.isArray(options)) throw new Error();
        update({ options });
      })
      .catch(() => update({ optionsFailed: true }));
    return () => abort.abort();
  }, [caseId, key, request.attempt]);

  if (!scope) return null;
  const view = state?.key === key ? state : null;
  const preview = view?.preview;
  const automatic = preview ? String(preview.code) : "";
  const selected =
    manual?.scope === scope && manual.revision === preview?.revision
      ? manual.value
      : "";
  const manualValid =
    selected === automatic || view?.options?.some((o) => o.value === selected);
  const value = selected
    ? manualValid
      ? selected
      : ""
    : request.review === scope ||
        (manual?.scope === scope && manual.revision !== preview?.revision)
      ? ""
      : automatic;
  return {
    preview,
    error: view?.error,
    options: view?.options,
    optionsFailed: view?.optionsFailed,
    value,
    automatic,
    override: value && value !== automatic ? Number(value) : undefined,
    select: (value: string) => {
      if (preview) choose({ scope, revision: preview.revision, value });
    },
    reload: (rejected = false) => {
      if (rejected) choose(null);
      refresh((current) => ({
        attempt: current.attempt + 1,
        review: rejected ? scope : current.review,
      }));
    },
  };
}

export type SeriesControl = ReturnType<typeof useInvoiceSeries>;

export function InvoiceSeriesField({
  control,
  disabled,
  framed = true,
}: {
  framed?: boolean;
  control: NonNullable<SeriesControl>;
  disabled: boolean;
}) {
  const {
    preview,
    options,
    error,
    optionsFailed,
    automatic,
    value,
    select,
    reload,
  } = control;
  const retry = (
    <button
      type="button"
      disabled={disabled}
      className="font-medium underline"
      onClick={() => reload()}
    >
      Try again
    </button>
  );
  if (!preview)
    return (
      <div role="status" className="text-xs text-[#6b5d50]">
        {error ? (
          <>
            {error} {retry}
          </>
        ) : (
          "Loading invoice series…"
        )}
      </div>
    );
  const { preferred, other } = seriesGroups(preview, options ?? []);
  const option = (o: SeriesOption) => (
    <option key={o.value} value={o.value}>
      {o.label}
      {o.value === automatic ? " · SAP" : ""}
    </option>
  );
  const changed = value && value !== automatic;
  return (
    <div
      className={`min-w-0 space-y-1.5 text-xs text-[#3d3530] ${framed ? "rounded-lg border border-[#dfd7ca] bg-white p-3" : ""}`}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-1">
        <span className="font-semibold">Series</span>
        <span className="text-[11px] text-[#6b5d50]">{preview.source}</span>
      </div>
      <select
        aria-label="Series"
        disabled={disabled || !options?.length}
        value={value}
        onChange={(e) => select(e.target.value)}
        className="block w-full min-w-0 truncate rounded-md border border-[#d6caba] bg-white p-2 font-medium disabled:opacity-80"
      >
        {!value && (
          <option disabled value="">
            Choose a series…
          </option>
        )}
        {preferred.map(option)}
        {other.length > 0 && (
          <optgroup label="Other SAP series">{other.map(option)}</optgroup>
        )}
      </select>
      <div className="text-[11px] text-[#6b5d50]" role="status">
        {!value ? (
          <p className="text-amber-900">Check the series and choose again.</p>
        ) : changed ? (
          <p className="text-amber-900">
            Changed from {preview.name || automatic} for this draft only.
          </p>
        ) : (
          <p>
            From the matched{" "}
            {preview.source.startsWith("PO ") ? "purchase order" : "receipt"}
          </p>
        )}
        {optionsFailed ? (
          <p>Couldn’t load other choices. {retry}</p>
        ) : !options ? (
          <p>Loading other choices…</p>
        ) : !options.length ? (
          <p>No other choices available. {retry}</p>
        ) : null}
      </div>
    </div>
  );
}

export function DraftLocationFields({
  shipFrom,
  series,
  disabled = false,
  framed = true,
}: {
  framed?: boolean;
  shipFrom?: ShipFromControl;
  series?: SeriesControl;
  disabled?: boolean;
}) {
  if (!shipFrom && !series) return null;
  return (
    <div
      className={`grid min-w-0 ${framed ? "gap-2" : "gap-x-5 gap-y-4"} [grid-template-columns:repeat(auto-fit,minmax(min(100%,17rem),1fr))]`}
    >
      <ShipFromField
        control={shipFrom ?? null}
        disabled={disabled}
        framed={framed}
      />
      {series && (
        <InvoiceSeriesField
          control={series}
          disabled={disabled}
          framed={framed}
        />
      )}
    </div>
  );
}
