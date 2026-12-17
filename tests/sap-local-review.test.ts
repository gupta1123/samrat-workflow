import {
  recordedInvoiceEvidence,
  sameInvoiceDetails,
} from "../src/server/sap/recorded-invoice";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { CaseDoc } from "../src/types/pipeline";
import { verifyWeightCalculationInvariants as weights } from "../src/server/services/verification";
import { weightEquation } from "../src/lib/weight-calculation";
import {
  invoiceReviewLabel,
  getInvoiceNumberApprovalBlockReason,
} from "../src/lib/invoice-approval";
import { sapInvoiceDate } from "../src/server/sap/dates";
import {
  buildEWayBillValidityIssues as validity,
  parseEWayBillValidityDate,
} from "../src/lib/eway-bill-validity";
import { sapAmounts } from "../src/server/sap/invoice-money";
import { draftReview } from "../src/server/sap/receipt-invoice";
import { staleMatch } from "../src/server/sap/match-job";
const doc: CaseDoc = {
  id: "a",
  type: "Tax Invoice",
  title: "Invoice",
  pages: 1,
  sourceFileName: "test.pdf",
  sourcePageNumbers: [1],
  md: "Indian Railways",
  fields: { grossWeight: "0 MT", tareWeight: "0 MT", netWeight: "40 MT" },
};
test("Rail zero placeholders never suppress scale tickets or an actual disagreement", () => {
  assert.equal(weights([doc]).length, 0);
  assert.equal(weights([{ ...doc, md: "Road" }]).length, 1);
  assert.equal(weights([{ ...doc, type: "Weighment Slip" }]).length, 1);
  assert.equal(
    weights([{ ...doc, fields: { ...doc.fields, grossWeight: "35.000 MT" } }])
      .length,
    1,
  );
});
test("Only equal gross, tare and net equations merge across units", () => {
  const equation =
    "Gross Weight: 41 MT; Tare Weight: 2 MT; Printed Net Weight: 40 MT";
  assert.ok(weightEquation(equation));
  assert.equal(
    weightEquation(equation),
    weightEquation(equation.replace("41 MT", "41000 kg")),
  );
  assert.notEqual(
    weightEquation(equation),
    weightEquation(equation.replace("41 MT", "42 MT")),
  );
  assert.equal(weightEquation("Gross Weight: 41 MT"), null);
});
test("A visible invoice candidate still prevents approval", () => {
  const document = {
    clientDocumentId: "a",
    documentType: "Tax Invoice",
    extractedFields: { invoiceNumber: "INV/1" },
  };
  const detail = { case: {}, documents: [document] } as unknown as Parameters<
    typeof invoiceReviewLabel
  >[0];
  assert.equal(invoiceReviewLabel(detail), "INV/1 (unverified)");
  assert.ok(
    getInvoiceNumberApprovalBlockReason({
      invoiceNumber: null,
      documents: [
        { id: "a", documentType: "Tax Invoice", invoiceNumber: "INV/1" },
      ],
    }),
  );
});
test("Indian printed dates with short years and calendar validation", () => {
  for (const date of ["6-Nov-26", "06 November 2026", "6 Nov 26"])
    assert.equal(sapInvoiceDate(date), "2026-11-06");
  for (const date of ["31-Nov-26", "1-Octoberish-26", "29-Feb-25"])
    assert.equal(sapInvoiceDate(date), null);
  assert.equal(parseEWayBillValidityDate("6-OCT-26 11:59 PM"), "2026-10-06");
});
test("Only an explicit linked, unambiguous delivery within the bill dates clears late upload review", () => {
  const now = new Date("2026-12-01T04:00Z");
  const bill: CaseDoc = {
    ...doc,
    type: "E-Way Bill",
    fields: {
      eWayBillNumber: "123456789012",
      documentDate: "01-11-2026",
      validityDate: "6-Nov-26 11:59 PM",
    },
  };
  const lr: CaseDoc = {
    ...doc,
    id: "b",
    type: "Lorry Receipt",
    fields: { eWayBillNumber: "123456789012" },
    md: "Delivered on: 05-11-2026",
  };
  assert.equal(validity([bill, lr], now).length, 0);
  for (const other of [
    { ...lr, fields: {} },
    { ...lr, md: "Dispatch: 05-11-2026" },
    { ...lr, md: "Delivered on: 07-11-2026" },
    { ...lr, md: lr.md + "\nDelivered on: 02-11-2026" },
  ])
    assert.equal(validity([bill, other], now).length, 1);
});
test("SAP withholding is counted once and inconsistent amounts stay unresolved", () => {
  const saved = {
    DocCurrency: "INR",
    DocTotal: 52618,
    U_DCTL: 53525,
    WTAmount: 907,
    WithholdingTaxDataCollection: [{ WTAmount: 900 }, { WTAmount: 7 }],
  };
  assert.deepEqual(sapAmounts(saved), { gross: 53525, net: 52618, tds: 907 });
  assert.deepEqual(draftReview({}, saved, 53525), []);
  assert.equal(sapAmounts({ ...saved, WTAmount: 900 }), null);
  assert.equal(sapAmounts({ ...saved, U_DCTL: 53526 }), null);
  assert.ok(draftReview({}, { ...saved, U_DCTL: null }, 53525).length);
  assert.ok(draftReview({}, saved, 53525.01).length);
});
test("Only completed matches qualify for age-based refresh at 15 minutes", () => {
  const job = {
    status: "succeeded" as const,
    finished_at: "2026-11-01T00:00:00Z",
  };
  const now = Date.parse(job.finished_at) + 900000;
  assert.equal(staleMatch(job, now - 1), false);
  assert.equal(staleMatch(job, now), true);
  assert.equal(staleMatch({ ...job, status: "running" }, now), false);
  assert.equal(staleMatch({ ...job, status: "failed" }, now), false);
});

test("Closed and fully paid SAP records exclude reversals and never override mismatched invoice details", () => {
  const expected = {
    docNum: 1,
    docEntry: 8,
    cardCode: "A",
    invoiceReference: "ABC",
  };
  const doc = {
    DocNum: 1,
    DocEntry: 8,
    CardCode: "A",
    NumAtCard: "ABC",
    Cancelled: "tNO",
    DocCurrency: "INR",
    DocumentLines: [],
    DocTotal: 52618,
    PaidToDate: 52618,
    WTAmount: 907,
    U_DCTL: 53525,
    TaxDate: "2026-11-30",
    DocDate: "2026-12-03",
    DocumentStatus: "bost_Close",
  };
  const evidence = recordedInvoiceEvidence(doc, expected)!;
  assert.equal(evidence.settled, true);
  assert.equal(
    recordedInvoiceEvidence({ ...doc, PaidToDate: 20 }, expected)?.settled,
    undefined,
  );
  assert.equal(
    recordedInvoiceEvidence(
      { ...doc, CancelStatus: "csCancellation" },
      expected,
    ),
    null,
  );
  assert.equal(
    recordedInvoiceEvidence({ ...doc, Cancelled: "tYES" }, expected),
    null,
  );
  assert.equal(
    recordedInvoiceEvidence({ ...doc, CardCode: "B" }, expected),
    null,
  );
  const inv = {
    invoiceDate: doc.TaxDate,
    invoiceNumber: "ABC",
    currency: "INR",
    total: 53525,
  } as Parameters<typeof sameInvoiceDetails>[0];
  assert.equal(sameInvoiceDetails(inv, evidence), true);
  for (const change of [
    { invoiceDate: doc.DocDate },
    { total: 52618 },
    { currency: null },
    { invoiceNumber: "BCD" },
  ])
    assert.equal(sameInvoiceDetails({ ...inv, ...change }, evidence), false);
});
