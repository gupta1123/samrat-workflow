"use client";

import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api-client";
import type { SapMatchResponse } from "@/lib/sap-match-client";
import type { ShipFromPreview } from "@/lib/sap-draft-fields";

// Share one selection between the review and its confirmation footer.
// Old saved matches predate address evidence and need a separate read.
export function useShipFrom(
  caseId: string,
  data: SapMatchResponse | null,
  enabled: boolean,
) {
  const match =
    enabled &&
    data?.available &&
    data.result.payload &&
    data.result.baseDocuments.length
      ? data
      : null;
  const key = match
    ? JSON.stringify([
        caseId,
        match.sapEnv,
        match.vendor?.cardCode,
        match.invoice.invoiceNumber,
        match.result.baseDocuments,
        match.result.checkedAt,
        match.matchJob?.finishedAt,
      ])
    : "";
  const current = match?.shipFrom;
  const [fallback, setFallback] = useState<{
    key: string;
    preview?: ShipFromPreview;
  } | null>(null);
  const [attempt, retry] = useState(0);
  const [manual, choose] = useState<{ scope: string; value: string } | null>(
    null,
  );
  useEffect(() => {
    if (!key || current) return;
    const controller = new AbortController();
    apiFetch(
      "/api/cases/" +
        encodeURIComponent(caseId) +
        "/sap-match/draft?shipFrom=1",
      { cache: "no-store", signal: controller.signal },
    )
      .then(async (res) => {
        const body = await res.json();
        if (!controller.signal.aborted)
          setFallback({ key, preview: res.ok ? body.shipFrom : undefined });
      })
      .catch(() => {
        if (!controller.signal.aborted) setFallback({ key });
      });
    return () => controller.abort();
  }, [caseId, key, current, attempt]);
  if (!key) return null;
  const cached = fallback?.key === key ? fallback : null;
  const preview = current ?? cached?.preview;
  const scope = JSON.stringify([caseId, match?.sapEnv, preview?.revision]);
  const value =
    manual?.scope === scope ? manual.value : (preview?.selectedValue ?? "");
  return {
    preview,
    value,
    error: !!cached && !preview,
    retry: () => {
      setFallback(null);
      retry((a) => a + 1);
    },
    select: (value: string) => choose({ scope, value }),
  };
}

export type ShipFromControl = ReturnType<typeof useShipFrom>;

export function ShipFromField({
  control,
  disabled = false,
  framed = true,
}: {
  control: ShipFromControl;
  framed?: boolean;
  disabled?: boolean;
}) {
  if (!control) return null;
  const { preview, value, select, retry, error } = control;
  if (!preview)
    return (
      <div role="status" className="text-xs text-[#6b5d50]">
        {error ? (
          <>
            Couldn’t load Ship From ID.{" "}
            <button
              type="button"
              className="font-medium underline"
              onClick={retry}
            >
              Try again
            </button>
          </>
        ) : (
          "Loading Ship From ID…"
        )}
      </div>
    );
  const selected = preview.options.find((o) => o.value === value);
  const differs = selected && preview.gstin && selected.gstin !== preview.gstin;
  const changed = value && value !== preview.original;
  return (
    <div
      className={`min-w-0 space-y-1.5 text-xs text-[#3d3530] ${framed ? "rounded-lg border border-[#dfd7ca] bg-white p-3" : ""}`}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-1">
        <span className="font-semibold">Ship From ID</span>
        <span className="text-[11px] text-[#6b5d50]">
          {preview.source}
          {preview.original && (changed || preview.reason)
            ? " · " + preview.original
            : ""}
        </span>
      </div>
      <select
        aria-label="Ship From ID"
        className="block w-full min-w-0 truncate rounded-md border border-[#d6caba] bg-white p-2 font-medium disabled:opacity-70"
        value={value}
        disabled={disabled || !preview.options.length}
        onChange={(e) => select(e.target.value)}
      >
        <option disabled value="">
          Choose supplier address…
        </option>
        {preview.options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.value}
            {o.gstin ? " · " + o.gstin : ""}
          </option>
        ))}
      </select>
      {preview.reason && !value && (
        <p className="text-amber-900">{preview.reason}</p>
      )}
      {differs ? (
        <p role="alert" className="text-amber-900">
          Invoice GSTIN {preview.gstin} · Selected address GSTIN{" "}
          {selected.gstin || "unavailable"}. Check the address before
          confirming.
        </p>
      ) : (
        <p className="text-[11px] text-[#6b5d50]">
          {selected && preview.gstin
            ? "Supplier GSTIN matches the invoice"
            : preview.gstin
              ? "Invoice GSTIN " + preview.gstin
              : "Invoice GSTIN unavailable"}
          {changed ? " · Your choice applies to this draft only." : ""}
        </p>
      )}
    </div>
  );
}
