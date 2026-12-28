import assert from "node:assert/strict";
import { test } from "node:test";
import type { PlannedPayload } from "../src/lib/sap-match/types";
import { seriesGroups, seriesLabel } from "../src/lib/invoice-series";
import {
  checkSeriesRevision,
  previewInvoiceSeries,
} from "../src/server/sap/invoice-series";
import { openDocumentDraftFields } from "../src/server/sap/open-document-draft-fields";
import { draftReview } from "../src/server/sap/receipt-invoice";
import { sapDocumentSnapshot } from "../src/lib/sap-posting-preview";
const plan: PlannedPayload = {
  cardCode: "VENDOR",
  numAtCard: "INV1",
  docDate: "2026-12-23",
  taxDate: "2026-12-23",
  branchId: null,
  comments: "",
  lines: [
    {
      invoiceLineIndex: 0,
      itemCode: "X",
      quantity: 10,
      unitPrice: null,
      lineTotal: null,
      baseType: 20,
      baseEntry: 4,
      baseDocNum: 3068,
      baseLine: 0,
      warehouse: "TG-VWH",
    },
  ],
  freightExpense: null,
  freightExcluded: 0,
  bookedTaxable: 0,
  invoiceTaxable: 0,
  difference: 0,
};
const row = {
  DocEntry: 4,
  "Line Num": 0,
  "BP Code": "VENDOR",
  InvoiceSeries: "TGPIN26",
  InvoiceSeriesCode: 2017,
  AtcEntry: 55,
};
const rows = { grpos: [row], pos: [] };
const preview = previewInvoiceSeries(plan, rows);
const opts = [
  { value: "2013", label: "APPB26 — Branch Transfer" },
  { value: "2014", label: "APPIN26 — Andhra Pradesh" },
  { value: "2017", label: "TGPIN26 — Telangana" },
  { value: "2018", label: "TGSIN26 — Service" },
];
test("visible series uses exactly the draft's source rows and leaves attachments intact", () => {
  assert.equal(preview.name, "TGPIN26");
  assert.equal(preview.source, "GRPO 3068");
  assert.deepEqual(openDocumentDraftFields(plan, rows), {
    Series: preview.code,
    AttachmentEntry: 55,
  });
  assert.equal(preview.code, 2017);
  checkSeriesRevision(plan, preview.code, preview.revision);
});
test("TG purchase order in an AP warehouse uses the PO invoice series even with conflicting GRPO data", () => {
  const selected = {
    ...plan,
    lines: [
      {
        ...plan.lines[0],
        baseType: 22 as const,
        warehouse: "APM-RET",
        baseDocNum: 598,
      },
    ],
  };
  const data = {
    grpos: [{ ...row, InvoiceSeriesCode: 2014, InvoiceSeries: "APPIN26" }],
    pos: [{ ...row, "PO Line Num": 0, State: "AP", InvoiceSeriesCode: "2017" }],
  };
  const result = previewInvoiceSeries(selected, data);
  assert.equal(result.source, "PO 598");
  assert.equal(result.code, 2017);
  assert.equal(result.name, "TGPIN26");
});
test("series lookup rejects missing lines, ambiguous series and supplier mismatches", () => {
  for (const grpos of [
    [],
    [{ ...row, "BP Code": "OTHER" }],
    [{ ...row, "Line Num": 1 }],
    [row, { ...row, InvoiceSeriesCode: 2014 }],
    [{ ...row, InvoiceSeriesCode: 0 }],
  ]) {
    assert.throws(() => previewInvoiceSeries(plan, { grpos, pos: [] }));
  }
});
test("multi-receipt preview requires one common series", () => {
  const combined = {
    ...plan,
    lines: [
      ...plan.lines,
      { ...plan.lines[0], baseEntry: 5, baseDocNum: 3069 },
    ],
  };
  const next = { ...row, DocEntry: 5 };
  assert.equal(
    previewInvoiceSeries(combined, { grpos: [row, next], pos: [] }).source,
    "GRPO 3068, GRPO 3069",
  );
  assert.throws(
    () =>
      previewInvoiceSeries(combined, {
        grpos: [row, { ...next, InvoiceSeriesCode: 2014 }],
        pos: [],
      }),
    /different invoice series/,
  );
});
test("a changed source, supplier, date, series or base line requires fresh review", () => {
  for (const different of [
    { ...plan, docDate: "2027-04-01" },
    { ...plan, cardCode: "OTHER" },
    { ...plan, branchId: 2 },
    { ...plan, lines: [{ ...plan.lines[0], baseLine: 1 }] },
    { ...plan, numAtCard: "INV2" },
  ]) {
    assert.throws(
      () => checkSeriesRevision(different, 2017, preview.revision),
      /changed/,
    );
  }
  assert.throws(
    () => checkSeriesRevision(plan, 2014, preview.revision),
    /changed/,
  );
  assert.throws(() => checkSeriesRevision(plan, 2017, null), /changed/);
  checkSeriesRevision(plan, 2017, undefined);
});
test("only actual regular PIN options are abbreviated and the original codes stay intact", () => {
  const { preferred, other } = seriesGroups(preview, opts);
  assert.deepEqual(preferred, [
    { value: "2014", label: "AP – Andhra Pradesh · APPIN26" },
    { value: "2017", label: "TG – Telangana · TGPIN26" },
  ]);
  assert.deepEqual(other, [opts[0], opts[3]]);
  assert.equal(seriesLabel("TGPIN27"), "TG – Telangana · TGPIN27");
  assert.equal(seriesLabel("APSIN26"), "APSIN26");
});
test("missing alternatives never invent an AP or TG series, including for special invoices", () => {
  assert.deepEqual(seriesGroups(preview, []).preferred, [
    { value: "2017", label: "TG – Telangana · TGPIN26" },
  ]);
  const { preferred, other } = seriesGroups(
    { ...preview, code: 2018, name: "TGSIN26" },
    opts.slice(2),
  );
  assert.deepEqual(
    preferred.map((o) => o.value),
    ["2017", "2018"],
  );
  assert.deepEqual(other, []);
});
test("saved preview retains SAP series, and detects a missing or different series after save", () => {
  const submitted = { Series: 2014 };
  const saved = sapDocumentSnapshot({ Series: 2017, SeriesName: "TGPIN26" });
  assert.equal(saved.document.Series, 2017);
  assert.equal(saved.document.SeriesName, "TGPIN26");
  assert.deepEqual(draftReview(submitted, saved.document), ["invoice series"]);
  assert.deepEqual(draftReview(submitted, { DocEntry: 4 }), ["invoice series"]);
  assert.deepEqual(draftReview(submitted, {}), []);
  assert.deepEqual(draftReview(submitted, { Series: "2014" }), []);
  assert.deepEqual(draftReview(submitted, submitted), []);
  assert.deepEqual(draftReview({}, saved.document), []);
});
