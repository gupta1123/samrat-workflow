export type KataReview = {
  key: "supplier" | "samrat";
  label: string;
  options: Array<{ value: number; source: string }>;
};
export type ShipFromOption = { value: string; gstin: string };
export type ShipFromEvidence = {
  vendor: string;
  options: ShipFromOption[];
  bases: Array<{
    kind: "GRPO" | "PO";
    docEntry: number;
    docNum: number;
    value: string;
  }>;
};
export type ShipFromPreview = {
  revision: string;
  options: ShipFromOption[];
  source: string;
  original: string;
  gstin: string;
  reason: string;
  selectedValue: string;
};
export type DraftFieldChoices = {
  freightRevision?: string;
  shipFrom?: string;
  shipFromRevision?: string;
  weightRevision?: string;
  weights?: Partial<Record<KataReview["key"], number>>;
  materialForm?: string;
  materialFormAuto?: boolean;
  transporter?: string;
  transporterAuto?: boolean;
  numberingSeries?: number;
  seriesRevision?: string;
};

export type DraftHeaderPreview = {
  freight?: import("./sap-match/freight").FreightReview;
  weightRevision?: string;
  weightReview?: KataReview[];
  numberingSeries?: {
    options: Array<{ value: string; label: string }>;
    postingDate: string;
  };
  service?: boolean;
  fields: Array<{
    key: string;
    label: string;
    value: string | number | null;
    source: string;
  }>;
  materialForm: {
    defaulted?: boolean;
    source?: string;
    notice?: string;
    required?: boolean;
    selectedValue: string;
    options: Array<{ value: string; label: string }>;
  };
  transporter: {
    source?: string;
    notice?: string;
    required?: boolean;
    selectedValue: string;
    options: Array<{ value: string; label: string }>;
  };
  warnings: string[];
};

export function draftSelectionsComplete(
  preview: DraftHeaderPreview,
  choices: DraftFieldChoices,
) {
  return (
    (preview.weightReview ?? []).every((r) =>
      r.options.some((o) => o.value === choices.weights?.[r.key]),
    ) &&
    (!(preview.materialForm.required ?? !preview.service) ||
      Boolean(choices.materialForm)) &&
    (!(preview.transporter.required ?? !preview.service) ||
      Boolean(choices.transporter))
  );
}
