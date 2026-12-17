export type KataReview = {
  key: "supplier" | "samrat";
  label: string;
  options: Array<{ value: number; source: string }>;
};
export type DraftFieldChoices = {
  weightRevision?: string;
  weights?: Partial<Record<KataReview["key"], number>>;
  materialForm?: string;
  transporter?: string;
  numberingSeries?: number;
};

export type DraftHeaderPreview = {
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
    required?: boolean;
    selectedValue: string;
    options: Array<{ value: string; label: string }>;
  };
  transporter: {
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
