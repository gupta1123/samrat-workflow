import { test } from "node:test";
import assert from "node:assert/strict";
import {
  receiptInvoiceFields,
  exactFreightTotals,
  draftReview,
} from "../src/server/sap/receipt-invoice";
import { draftAttachmentEntry } from "../src/server/sap/draft-attachments";
import type { PlannedPayload, MatchInvoice } from "../src/lib/sap-match/types";
import type { FormData } from "undici";
const day = "2026-12-10";
const plan = {
  cardCode: "TSPL003",
  docDate: day,
  taxDate: day,
  lines: [{ baseType: 20 }],
  bookedTaxable: 2115000,
  difference: 0,
  freightExcluded: 0,
} as PlannedPayload;
const invoice = {
  invoiceDate: day,
  total: 2495700,
  taxTotal: 380700,
} as MatchInvoice;
test("Tata due date and gross amount stay separate from the payable", () => {
  const fields = receiptInvoiceFields(plan, invoice, "INR");
  assert.deepEqual(fields, {
    DocDueDate: day,
    U_DCTL: 2495700,
    Rounding: "tNO",
  });
  const saved = {
    ...fields,
    DocDate: day,
    TaxDate: day,
    U_TATAINVDT: day,
    DocTotal: 2493204,
    WTAmount: 2496,
  };
  assert.deepEqual(draftReview(fields, saved), []);
  assert.deepEqual(
    draftReview(fields, { ...saved, DocDueDate: "2027-01-09", U_DCTL: 0 }),
    ["dates", "invoice total and tax"],
  );
  assert.deepEqual(draftReview(fields, { ...saved, DocTotal: 2493204.22 }), [
    "invoice total and tax",
  ]);
  assert.throws(() =>
    receiptInvoiceFields({ ...plan, docDate: "2027-01-09" }, invoice, "INR"),
  );
  assert.equal(
    receiptInvoiceFields({ ...plan, cardCode: "OTHER" }, invoice, "INR")
      .DocDueDate,
    undefined,
  );
  assert.deepEqual(
    receiptInvoiceFields(
      { ...plan, lines: [{ baseType: 22 }] } as PlannedPayload,
      invoice,
      "INR",
    ),
    {},
  );
});
test("paise-level rounding preserves decimals and rejects unrelated differences", () => {
  for (const delta of [-0.22, 0.21, -0.26, 0.01]) {
    const f = receiptInvoiceFields(
      plan,
      { ...invoice, total: 2495700 + delta },
      "INR",
    );
    assert.equal(f.RoundingDiffAmount, delta);
    assert.equal(f.U_DCTL, 2495700 + delta);
  }
  assert.throws(() =>
    receiptInvoiceFields(plan, { ...invoice, total: null }, "INR"),
  );
  assert.throws(() =>
    receiptInvoiceFields(plan, { ...invoice, total: 2495702 }, "INR"),
  );
  assert.throws(() =>
    receiptInvoiceFields(plan, { ...invoice, roundOffAmount: 0.68 }, "INR"),
  );
  assert.throws(() =>
    receiptInvoiceFields({ ...plan, difference: 8 }, invoice, "INR"),
  );
});
const freightPlan: PlannedPayload = {
  ...plan,
  lines: [{ ...plan.lines[0], baseEntry: 7, baseLine: 2 }],
  bookedTaxable: 2580907.05,
  freightExpense: 82354.35,
};
const freightInvoice: MatchInvoice = {
  ...invoice,
  total: 3045470.31,
  taxableTotal: freightPlan.bookedTaxable,
  taxTotal: 464563.26,
  taxRatePct: 18,
  taxCharged: "igst",
};
const rule = {
  WTCode: "194Q",
  Inactive: "tNO",
  Category: "wtcc_Invoice",
  BaseType: "wtcbt_Gross",
  BaseAmount: 100,
  Rate: 0.1,
  RoundingType: "rt_CommercialValues",
  IsProgressiveTax: "tNO",
  Threshold: 0,
  MinimumTaxableAmount: 0,
  TransactonThreshold: 0,
  Surcharge: 0,
  Concessional: "tNO",
  EffectiveFrom: "2021-07-01T00:00:00Z",
};
const charge = {
  TaxCode: "IGST@18",
  ExpenseCode: 1,
  LineTotal: 82354.35,
  WTLiable: "tYES",
};
const line = {
  BaseEntry: 7,
  BaseLine: 2,
  BaseType: 20,
  Quantity: 40.35,
  UnitPrice: 61922,
};
const requested = {
  DocCurrency: "INR",
  DocumentAdditionalExpenses: [charge],
  DocumentLines: [line],
  ...receiptInvoiceFields(freightPlan, freightInvoice, "INR"),
};
const source = {
  LineNum: 2,
  TaxCode: "IGST@18",
  TaxPercentagePerRow: 18,
  DiscountPercent: 0,
  WTLiable: "tYES",
};
function receipts(row = source) {
  return new Map([
    [
      "20:7",
      { DocType: "dDocument_Items", DiscountPercent: 0, DocumentLines: [row] },
    ],
  ]);
}
test("send Tata freight payable and verified withholding together, then check the entire saved breakdown", async () => {
  const totals = await exactFreightTotals(
    freightPlan,
    freightInvoice,
    requested,
    receipts(),
    async () => rule,
  );
  assert.deepEqual(totals, {
    DocTotal: 3042425.31,
    Rounding: "tYES",
    RoundingDiffAmount: -0.01,
    WithholdingTaxDataCollection: [{ WTCode: "194Q", WTAmount: 3045 }],
  });
  const payload = { ...requested, ...totals };
  const saved = {
    ...payload,
    DocDate: day,
    TaxDate: day,
    DocDueDate: day,
    U_TATAINVDT: day,
    WTAmount: 3045,
    WithholdingTaxDataCollection: [
      {
        WTCode: "194Q",
        WTAmount: 3045,
        BaseType: "G",
        Rate: 0.1,
        TaxableAmount: 3045470.32,
      },
    ],
    DocumentLines: [{ ...line, ...source, LineTotal: 2498552.7 }],
    VatSum: 464563.27,
    TotalDiscount: 0,
    DiscountPercent: 0,
  };
  assert.deepEqual(draftReview(payload, saved), []);
  for (const changed of [
    { DocTotal: 3042425 },
    { DocTotal: 3042425.32 },
    { RoundingDiffAmount: -0.31 },
    { VatSum: 464563.26 },
    { TotalDiscount: 0.01 },
    { DiscountPercent: 0.1 },
    { DocumentLines: [] },
    { DocumentLines: [{ ...saved.DocumentLines[0], LineTotal: 2498552.69 }] },
    { DocumentAdditionalExpenses: [{ ...charge, TaxCode: "GST@18" }] },
  ])
    assert.deepEqual(draftReview(payload, { ...saved, ...changed }), [
      "invoice total and tax",
    ]);
  assert.ok(
    draftReview(payload, { ...saved, WTAmount: 3042 }).includes(
      "withholding tax on freight",
    ),
  );
});
test("fractional invoices support explicit zero, positive and printed rounding and multiple rows", async () => {
  const TaxCode = "GST@18";
  for (const [taxTotal, total, roundOffAmount, adjustment] of [
    [464563.27, 3045470.32, 0, 0],
    [464563.28, 3045470.33, 0, 0.01],
    [464563.26, 3045470.38, 0.07, 0.06],
  ]) {
    const bill: MatchInvoice = {
      ...freightInvoice,
      taxCharged: "split",
      total,
      taxTotal,
      roundOffAmount,
    };
    const map = receipts({ ...source, TaxCode });
    map.get("20:7")!.DocumentLines.push({ ...source, LineNum: 3, TaxCode });
    const totals = await exactFreightTotals(
      {
        ...freightPlan,
        lines: [...freightPlan.lines, { ...freightPlan.lines[0], baseLine: 3 }],
      },
      bill,
      {
        ...requested,
        ...receiptInvoiceFields(freightPlan, bill, "INR"),
        DocumentLines: [
          { ...line, Quantity: 20.15 },
          { ...line, Quantity: 20.2, BaseLine: 3 },
        ],
        DocumentAdditionalExpenses: [{ ...charge, TaxCode }],
      },
      map,
      async () => rule,
    );
    assert.equal(totals.RoundingDiffAmount, adjustment);
    assert.equal(totals.DocTotal, total - 3045);
  }
});
test("accept rounded decimal line values but defer when rounding may change the withholding", async () => {
  async function amounts(
    quantity: number,
    price: number,
    freight: number,
    taxable: number,
    vat: number,
    total: number,
    adjustment: number,
  ) {
    const bill = {
      ...freightInvoice,
      total,
      taxableTotal: taxable,
      taxTotal: vat,
      roundOffAmount: adjustment,
    };
    const plan = {
      ...freightPlan,
      freightExpense: freight,
      bookedTaxable: taxable,
    };
    return exactFreightTotals(
      plan,
      bill,
      {
        ...requested,
        ...receiptInvoiceFields(plan, bill, "INR"),
        DocumentLines: [{ ...line, Quantity: quantity, UnitPrice: price }],
        DocumentAdditionalExpenses: [{ ...charge, LineTotal: freight }],
      },
      receipts(),
      async () => rule,
    );
  }
  const totals = await amounts(
    29.99,
    69020.71,
    87687,
    2157618.09,
    388371.26,
    2545989.33,
    -0.02,
  );
  assert.equal(totals.DocTotal, 2543443.33);
  assert.equal(totals.RoundingDiffAmount, -0.02);
  assert.deepEqual(totals.WithholdingTaxDataCollection, [
    { WTCode: "194Q", WTAmount: 2546 },
  ]);
  assert.deepEqual(
    await amounts(1, 2498577.85, 82354.35, 2580932.2, 464567.79, 3045499.99, 0),
    {},
  );
  assert.deepEqual(
    await amounts(
      1,
      2498552.695,
      82354.35,
      2580907.05,
      464563.26,
      3045470.31,
      0,
    ),
    {},
  );
});

test("keep SAP calculations unchanged without matching freight, tax, supplier, currency and receipt data", async () => {
  const never = async () => {
    throw new Error("unexpected rule read");
  };
  let calls = 0;
  const read = async () => {
    calls++;
    return rule;
  };
  for (const change of [
    { cardCode: "OTHER" },
    { freightExpense: null },
    { freightExcluded: 1 },
    { lines: [{ ...freightPlan.lines[0], baseType: 22 as const }] },
  ])
    assert.deepEqual(
      await exactFreightTotals(
        { ...freightPlan, ...change },
        freightInvoice,
        requested,
        receipts(),
        read,
      ),
      {},
    );
  for (const change of [
    { taxTotal: null },
    { taxRatePct: null },
    { taxableTotal: 2580907.04 },
    { taxTotal: 464563.25 },
    { taxCharged: "split" as const },
  ])
    assert.deepEqual(
      await exactFreightTotals(
        freightPlan,
        { ...freightInvoice, ...change },
        requested,
        receipts(),
        read,
      ),
      {},
    );
  for (const change of [
    { DocCurrency: "USD" },
    { U_DCTL: 3045470 },
    { DocTotal: 0 },
    { WithholdingTaxDataCollection: [] },
    { DocumentAdditionalExpenses: [{ ...charge, WTLiable: "tNO" }] },
    { DocumentAdditionalExpenses: [charge, charge] },
    { DocumentLines: [{ ...line, Quantity: 40.351 }] },
  ])
    assert.deepEqual(
      await exactFreightTotals(
        freightPlan,
        freightInvoice,
        { ...requested, ...change },
        receipts(),
        read,
      ),
      {},
    );
  for (const change of [
    { DiscountPercent: 1 },
    { TaxPercentagePerRow: 5 },
    { WTLiable: "tNO" },
    { TaxCode: "GST@18" },
    { LineNum: 1 },
  ])
    assert.deepEqual(
      await exactFreightTotals(
        freightPlan,
        freightInvoice,
        requested,
        receipts({ ...source, ...change }),
        read,
      ),
      {},
    );
  assert.equal(calls, 0);
  for (const change of [
    { Rate: 1 },
    { BaseType: "wtcbt_Net" },
    { Threshold: 1000 },
    { Inactive: "tYES" },
    { EffectiveFrom: "2027-01-01" },
  ])
    assert.deepEqual(
      await exactFreightTotals(
        freightPlan,
        freightInvoice,
        requested,
        receipts(),
        async () => ({ ...rule, ...change }),
      ),
      {},
    );
  assert.deepEqual(
    await exactFreightTotals(
      freightPlan,
      freightInvoice,
      requested,
      receipts(),
      never,
    ),
    {},
  );
});

function fixture() {
  const uploads: FormData[] = [];
  const client = {
    getAttachmentMetadata: async (id: number) => ({
      AbsoluteEntry: id,
      Attachments2_Lines: [{ FileName: "invoice", FileExtension: "pdf" }],
    }),
    readAttachmentFile: async (id: number) =>
      new Response("%PDF-" + (id === 3 ? 1 : id)),
    uploadDraftAttachments: async (form: FormData) => {
      uploads.push(form);
      return { AbsoluteEntry: 99, Attachments2_Lines: form.getAll("files") };
    },
  };
  return { client, uploads };
}
test("multiple GRPO attachments deduplicate by content and retain different files sharing a name", async () => {
  const { client, uploads } = fixture();
  assert.equal(await draftAttachmentEntry([], client), undefined);
  assert.equal(await draftAttachmentEntry([1, 1], client), 1);
  assert.equal(uploads.length, 0);
  assert.equal(await draftAttachmentEntry([1, 2, 3], client), 99);
  const files = uploads[0].getAll("files");
  assert.equal(files.length, 2);
  assert.deepEqual(
    await Promise.all(
      files.map((file) => (typeof file === "string" ? file : file.text())),
    ),
    ["%PDF-1", "%PDF-2"],
  );
  assert.deepEqual(
    draftReview({ AttachmentEntry: 99 }, { AttachmentEntry: 1 }),
    ["attachments"],
  );
});
test("missing or incomplete attachment transfers stop submission", async () => {
  const { client, uploads } = fixture();
  await assert.rejects(
    draftAttachmentEntry([1, 2], {
      ...client,
      readAttachmentFile: async () =>
        new Response("unavailable", { status: 404 }),
    }),
  );
  assert.equal(uploads.length, 0);
  await assert.rejects(
    draftAttachmentEntry([1, 2], {
      ...client,
      uploadDraftAttachments: async () => ({
        AbsoluteEntry: 99,
        Attachments2_Lines: [{}],
      }),
    }),
  );
});
