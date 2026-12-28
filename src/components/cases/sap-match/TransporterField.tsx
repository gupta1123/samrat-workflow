"use client";

import { SearchSelect } from "@/components/ui/search-select";
import type { DraftHeaderPreview } from "@/lib/sap-draft-fields";

type Carrier = DraftHeaderPreview["transporter"];

export type TransporterControl = {
  manual?: string;
  choose: (value?: string) => void;
};

export function TransporterField({
  control,
  info,
  disabled,
  framed = true,
}: {
  control: TransporterControl;
  info: Carrier;
  framed?: boolean;
  disabled: boolean;
}) {
  const value = control.manual ?? info.selectedValue;
  const selected = info.options.some((o) => o.value === value);
  return (
    <div
      className={`min-w-0 text-[11px] ${framed ? "space-y-1" : "space-y-1.5"}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-1 text-[#6b5d50]">
        <span
          className={
            framed ? "font-medium" : "text-xs font-semibold text-[#3d3530]"
          }
        >
          Transporter
        </span>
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
