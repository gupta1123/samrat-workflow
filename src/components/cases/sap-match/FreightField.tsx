"use client";

import { useState } from "react";
import {
  freightError,
  draftFreightError,
  parseFreight,
  paise,
  type FreightChange,
  type FreightReview,
} from "@/lib/sap-match/freight";

export type FreightControl = {
  editing: boolean;
  edit: (value: boolean) => void;
  apply: (action: FreightChange) => void;
};
const money = (value: number) =>
  value.toLocaleString("en-IN", { style: "currency", currency: "INR" });

export function FreightField({
  review,
  control,
  disabled,
}: {
  review: FreightReview;
  control?: FreightControl;
  disabled: boolean;
}) {
  const [input, setInput] = useState("");
  const editing = control?.editing;
  const selected = review.source !== "invoice" && !review.stale;
  const parsed = parseFreight(input);
  const error = freightError(review, parsed);
  const useYard =
    !review.invoice &&
    review.yard != null &&
    review.yard !== review.draft &&
    !freightError(review, review.yard);
  const draftError = draftFreightError(review);
  const save = (source: FreightChange["source"]) => {
    control?.edit(false);
    control?.apply({
      action: "freight",
      source,
      revision: review.revision,
      ...(source === "manual" && parsed != null ? { amount: parsed } : {}),
    });
  };
  const link =
    "text-[11px] font-medium text-[#714326] underline underline-offset-2 disabled:opacity-50";
  const empty =
    !review.invoice &&
    !review.yard &&
    !review.draft &&
    !review.stale &&
    !selected &&
    !draftError;
  if (empty && !control) return null;
  return (
    <section
      aria-label="Freight before GST"
      className="col-span-full min-w-0 space-y-2 border-t border-[#ece6dc] pt-3 text-[11px] text-[#6b5d50]"
    >
      <div className="flex items-center justify-between gap-2">
        <h4 className="font-semibold text-xs text-[#3d3530]">
          Freight <span className="font-normal text-[#6b5d50]">before GST</span>
        </h4>
        {control && !editing && !review.restriction && (
          <button
            type="button"
            disabled={disabled}
            className={link}
            onClick={() => {
              setInput(review.draft ? review.draft.toFixed(2) : "");
              control.edit(true);
            }}
          >
            {review.draft ? "Edit freight" : "Add freight"}
          </button>
        )}
      </div>
      {!empty || editing ? (
        <dl className="grid grid-cols-3 gap-2 tabular-nums [&_dd]:break-words [&_dd]:text-[12px] [&_dd]:font-medium [&_dd]:text-[#302823]">
          <div>
            <dt>Invoice</dt>
            <dd>
              {review.invoice == null ? "Not found" : money(review.invoice)}
            </dd>
          </div>
          <div>
            <dt>Yard receipt</dt>
            <dd>
              {review.yard == null
                ? review.restriction
                  ? "Unavailable"
                  : "Not entered"
                : money(review.yard)}
            </dd>
          </div>
          <div>
            <dt>SAP draft</dt>
            <dd>{money(review.draft)}</dd>
          </div>
        </dl>
      ) : (
        <p>No separate freight on the invoice or receipt.</p>
      )}
      {review.stale ? (
        <p role="alert" className="text-amber-900">
          The match changed.{" "}
          {control
            ? "Check freight again or reset the correction."
            : "Cancel to review freight again."}
        </p>
      ) : selected ? (
        <p>
          Using{" "}
          {review.source === "receipt" ? "the yard amount" : "your correction"}{" "}
          for this case.
        </p>
      ) : null}
      {!editing &&
        review.invoice != null &&
        review.yard != null &&
        review.invoice !== review.yard &&
        !selected && (
          <p>The amounts differ. The draft uses the invoice amount.</p>
        )}
      {review.restriction && !empty && <p>{review.restriction}</p>}
      {!editing && draftError && (
        <p role="alert" className="text-amber-900">
          {draftError} {!control && "Cancel to review the invoice and freight."}
        </p>
      )}
      {control &&
        (editing ? (
          <div className="space-y-2 rounded-lg bg-[#faf8f4] p-3">
            <label className="block font-medium text-[#3d3530]">
              Freight on the bill before GST (₹)
              <input
                autoFocus
                type="text"
                inputMode="decimal"
                autoComplete="off"
                disabled={disabled}
                value={input}
                placeholder="0.00"
                maxLength={19}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.stopPropagation();
                    control.edit(false);
                  }
                  if (e.key === "Enter") {
                    e.preventDefault();
                    if (!disabled && !error) save("manual");
                  }
                }}
                className="mt-1 block h-9 w-full rounded-md border border-[#dfd7ca] bg-white px-3 text-sm tabular-nums"
              />
            </label>
            <div aria-live="polite">
              {parsed != null && (
                <p>
                  Goods + freight:{" "}
                  {money((paise(review.goods) + paise(parsed)) / 100)}
                  {review.taxable != null
                    ? " · Bill before GST: " + money(review.taxable)
                    : ""}
                </p>
              )}
              {error && input && <p className="mt-1 text-[#a32920]">{error}</p>}
            </div>
            <div className="flex gap-4">
              <button
                type="button"
                disabled={disabled || !!error}
                onClick={() => save("manual")}
                className="rounded-md bg-[#392518] px-3 py-2 font-medium text-white disabled:opacity-40"
              >
                Apply freight
              </button>
              <button
                type="button"
                disabled={disabled}
                onClick={() => control.edit(false)}
              >
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap gap-x-4 gap-y-1 empty:hidden">
            {useYard && (
              <button
                type="button"
                disabled={disabled}
                className={link}
                onClick={() => save("receipt")}
              >
                Use yard amount
              </button>
            )}
            {(selected || review.stale) && (
              <button
                type="button"
                disabled={disabled}
                className={link}
                onClick={() => save("reset")}
              >
                Reset to invoice
              </button>
            )}
          </div>
        ))}
    </section>
  );
}
