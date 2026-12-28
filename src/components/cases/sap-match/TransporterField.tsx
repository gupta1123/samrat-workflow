"use client";

import { useEffect, useState } from "react";
import { SearchSelect } from "@/components/ui/search-select";
import type { DraftHeaderPreview } from "@/lib/sap-draft-fields";
import {
  fetchDraftHeaderPreview,
  type SapMatchResponse,
} from "@/lib/sap-match-client";

type Carrier = DraftHeaderPreview["transporter"];

export type TransporterControl = {
  revision: string;
  manual?: string;
  choose: (value?: string) => void;
};

// Keep a user's choice across preview, confirmation and Cancel, within this invoice only.
export function useDraftTransporter(
  caseId: string,
  data: SapMatchResponse | null,
  enabled: boolean,
): TransporterControl | undefined {
  const [choice, set] = useState<{ scope: string; value: string }>();
  if (
    !enabled ||
    !data?.available ||
    !data.result.payload ||
    data.result.method === "2-way"
  )
    return;
  const plan = data.result.payload;
  const scope = JSON.stringify([
    caseId,
    data.sapEnv,
    plan.cardCode,
    plan.numAtCard,
    plan.docDate,
  ]);
  return {
    revision: JSON.stringify([
      scope,
      data.result.checkedAt,
      data.matchJob?.finishedAt,
    ]),
    manual: choice?.scope === scope ? choice.value : undefined,
    choose: (value) => set(value ? { scope, value } : undefined),
  };
}

export function TransporterField({
  control,
  info,
  disabled,
}: {
  control: TransporterControl;
  info: Carrier;
  disabled: boolean;
}) {
  const value = control.manual ?? info.selectedValue;
  const selected = info.options.some((o) => o.value === value);
  return (
    <div className="min-w-0 space-y-1 text-[11px]">
      <div className="flex flex-wrap items-center justify-between gap-1 text-[#6b5d50]">
        <span className="font-medium">Transporter</span>
        {selected && (
          <span>
            {control.manual
              ? "Selected for this draft"
              : info.source
                ? "From " + info.source
                : "From documents"}
          </span>
        )}
      </div>
      <SearchSelect
        key={value}
        ariaLabel="Draft Transporter"
        options={info.options}
        value={value}
        onChange={control.choose}
        disabled={disabled}
        placeholder="Search SAP transporters…"
      />
      {!selected && (
        <p className="text-[#9a5a0a]">
          {control.manual
            ? "That transporter is no longer available. Choose another."
            : info.notice || "Choose the transporter for this draft."}
        </p>
      )}
      {control.manual && info.selectedValue && (
        <button
          type="button"
          className="text-[#6b4a33] underline"
          disabled={disabled}
          onClick={() => control.choose()}
        >
          Use document match
        </button>
      )}
    </div>
  );
}

// Uses the same cached request as the expanded draft details and confirmation.
export function TransporterPreview({
  caseId,
  control,
  disabled,
}: {
  caseId: string;
  control: TransporterControl;
  disabled: boolean;
}) {
  const [info, setInfo] = useState<Carrier>();
  const [failed, setFailed] = useState(false);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    setFailed(false);
    void fetchDraftHeaderPreview(caseId)
      .then((p) => {
        if (active) setInfo(p.transporter);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [caseId, attempt]);
  return (
    <div className="rounded-lg border border-[#e0d8cc] bg-white p-3 text-[11px]">
      {info ? (
        <TransporterField control={control} info={info} disabled={disabled} />
      ) : failed ? (
        <p role="alert">
          Couldn’t load the transporter.{" "}
          <button
            type="button"
            className="underline"
            onClick={() => retry((i) => i + 1)}
          >
            Retry
          </button>
        </p>
      ) : (
        <span role="status">Loading transporter…</span>
      )}
    </div>
  );
}
