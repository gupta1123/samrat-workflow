"use client";

import { useEffect, useState } from "react";
import type { DraftHeaderPreview } from "@/lib/sap-draft-fields";
import {
  fetchDraftHeaderPreview,
  type SapMatchResponse,
} from "@/lib/sap-match-client";
import { FREIGHT_KEY } from "@/lib/sap-match/freight";
import { FreightField, type FreightControl } from "./FreightField";
import { TransporterField, type TransporterControl } from "./TransporterField";

type Choice = { scope: string; value: string };
type Form = DraftHeaderPreview["materialForm"];
export type MaterialControls = {
  revision: string;
  freight: FreightControl;
  transporter: TransporterControl;
  form: { manual?: string; choose: (value?: string) => void };
};

// The two overrides are independent and only apply to the invoice being reviewed.
export function useMaterialDraftFields(
  caseId: string,
  data: SapMatchResponse | null,
  enabled: boolean,
  applyFreight: FreightControl["apply"],
): MaterialControls | undefined {
  const [editingFreight, setEditingFreight] = useState("");
  const [carrier, setCarrier] = useState<Choice>();
  const [form, setForm] = useState<Choice>();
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
  const revision = JSON.stringify([
    scope,
    data.result.checkedAt,
    data.matchJob?.finishedAt,
    data.state?.decisions?.[FREIGHT_KEY]?.at,
    plan.freightExpense,
    plan.bookedTaxable,
    plan.lines.map((l) => [l.baseEntry, l.baseLine, l.quantity]),
  ]);
  return {
    revision,
    freight: {
      editing: editingFreight === revision,
      edit: (value) => setEditingFreight(value ? revision : ""),
      apply: applyFreight,
    },
    transporter: {
      manual: carrier?.scope === scope ? carrier.value : undefined,
      choose: (value) => setCarrier(value ? { scope, value } : undefined),
    },
    form: {
      manual: form?.scope === scope ? form.value : undefined,
      choose: (value) => setForm(value ? { scope, value } : undefined),
    },
  };
}

function formName(option: Form["options"][number]) {
  const names: Record<string, string> = {
    ST: "Straight",
    BT: "Bent",
    CL: "Coil",
    BW: "Binding wire",
    N: "None",
  };
  return names[option.value] ?? option.label;
}

export function MaterialFormField({
  info,
  control,
  disabled,
}: {
  info: Form;
  control: MaterialControls["form"];
  disabled: boolean;
}) {
  const value = control.manual ?? info.selectedValue;
  const available = info.options.some((o) => o.value === value);
  const defaulted = info.defaulted;
  return (
    <div className="min-w-0 space-y-1.5 text-[11px] text-[#6b5d50]">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <span className="text-xs font-semibold text-[#3d3530]">
          Material Form
        </span>
        {available && (
          <span>
            {control.manual
              ? "Selected for this draft"
              : defaulted
                ? "Default"
                : info.source}
          </span>
        )}
      </div>
      <select
        aria-label="Material Form"
        disabled={disabled}
        value={available ? value : ""}
        onChange={(e) => control.choose(e.target.value)}
        className="h-8 w-full min-w-0 rounded-md border border-[#dfd7ca] bg-white px-2 text-[11px] text-[#111827] disabled:opacity-60"
      >
        {!available && (
          <option value="" disabled>
            Choose material form…
          </option>
        )}
        {info.options.map((o) => (
          <option key={o.value} value={o.value}>
            {formName(o)}
          </option>
        ))}
      </select>
      {!available ? (
        <p className="text-[#9a5a0a]">
          {control.manual
            ? "That form is no longer available. Choose another."
            : info.notice || "Choose the material form for this draft."}
        </p>
      ) : !control.manual && defaulted ? (
        <p>No form specified on the invoice.</p>
      ) : null}
      {control.manual && info.selectedValue && (
        <button
          type="button"
          className="text-[#6b4a33] underline"
          disabled={disabled}
          onClick={() => control.choose()}
        >
          {defaulted ? "Use default" : "Use invoice form"}
        </button>
      )}
    </div>
  );
}

// Use one cached preview for both fields and the confirmation.
export function MaterialDraftPreview({
  caseId,
  control,
  disabled,
  framed = true,
}: {
  caseId: string;
  control: MaterialControls;
  framed?: boolean;
  disabled: boolean;
}) {
  const [info, setInfo] = useState<DraftHeaderPreview>();
  const [failed, setFailed] = useState(false);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    setFailed(false);
    void fetchDraftHeaderPreview(caseId)
      .then((p) => {
        if (active) setInfo(p);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [caseId, attempt]);
  if (!info)
    return failed ? (
      <p role="alert" className="text-xs">
        Couldn’t load the transporter and material form.{" "}
        <button
          type="button"
          className="underline"
          onClick={() => retry((i) => i + 1)}
        >
          Retry
        </button>
      </p>
    ) : (
      <span role="status" className="text-xs">
        Loading transporter and material form…
      </span>
    );
  const fields = (
    <>
      <TransporterField
        control={control.transporter}
        info={info.transporter}
        disabled={disabled}
        framed={framed}
      />
      <MaterialFormField
        control={control.form}
        info={info.materialForm}
        disabled={disabled}
      />
      {info.freight && (
        <FreightField
          key={info.freight.revision}
          review={info.freight}
          control={control.freight}
          disabled={disabled}
        />
      )}
    </>
  );
  return framed ? (
    <div className="grid min-w-0 gap-x-5 gap-y-4 rounded-lg border border-[#e0d8cc] bg-white p-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,17rem),1fr))]">
      {fields}
    </div>
  ) : (
    fields
  );
}
