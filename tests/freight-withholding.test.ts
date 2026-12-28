import assert from "node:assert/strict";
import { test } from "node:test";
import { sapDocumentSnapshot } from "../src/lib/sap-posting-preview";
import { buildMatchedDraftPayload } from "../src/server/sap/match-draft";
import { draftReview } from "../src/server/sap/receipt-invoice";

type Input = Parameters<typeof buildMatchedDraftPayload>[0];
const charge = { ExpenseCode: 1, LineTotal: 80064.59, TaxCode: "IGST@18" };
const liable = { ...charge, WTLiable: "tYES" };
const gross = 2527794.34;
const tax = {
  WTCode: "194Q",
  BaseType: "G",
  Rate: 0.1,
  TaxableAmount: gross,
  WTAmount: 2528,
};
const saved = {
  U_DCTL: gross,
  DocTotal: 2525266.34,
  WTAmount: 2528,
  WithholdingTaxDataCollection: [tax],
  DocumentAdditionalExpenses: [liable],
};
const requested = { U_DCTL: gross, DocumentAdditionalExpenses: [liable] };

function example(cardCode = "TSPL003", baseType: 20 | 22 = 20): Input {
  return {
    caseId: "example",
    freightExpenseCode: 1,
    supplier: {
      CardCode: cardCode,
      WTCode: "194Q",
      SubjectToWithholdingTax: "boYES",
    },
    plan: {
      cardCode,
      numAtCard: "example",
      docDate: "2026-12-23",
      taxDate: "2026-12-23",
      branchId: 1,
      comments: "",
      freightExpense: charge.LineTotal,
      freightExcluded: 0,
      bookedTaxable: 2142198.59,
      invoiceTaxable: 2142198.59,
      difference: 0,
      lines: [
        {
          invoiceLineIndex: 0,
          itemCode: "STEEL",
          quantity: 29.886,
          unitPrice: 69000,
          lineTotal: null,
          baseType,
          baseEntry: 10,
          baseDocNum: 11,
          baseLine: 0,
          warehouse: null,
        },
      ],
    },
    bases: new Map([
      [
        `${baseType}:10`,
        {
          CardCode: cardCode,
          DocType: "dDocument_Items",
          DocCurrency: "INR",
          DocumentLines: [
            {
              LineNum: 0,
              ItemCode: "STEEL",
              WTLiable: "tYES",
              TaxCode: charge.TaxCode,
              RemainingOpenQuantity: 30,
              LineStatus: "bost_Open",
            },
          ],
        },
      ],
    ]),
  };
}

const charges = (input: Input) =>
  buildMatchedDraftPayload(input).payload.DocumentAdditionalExpenses;

test("eligible freight opts in without setting a tax amount, rate, or changing GST or goods", () => {
  const input = example();
  const baseline = buildMatchedDraftPayload({
    ...input,
    supplier: undefined,
  }).payload;
  assert.deepEqual(baseline.DocumentAdditionalExpenses, [charge]);
  assert.deepEqual(buildMatchedDraftPayload(input).payload, {
    ...baseline,
    DocumentAdditionalExpenses: [liable],
  });
  input.plan.freightExpense = null;
  assert.equal(charges(input), undefined);
  input.plan.freightExcluded = 80064.59;
  assert.equal(charges(input), undefined);
  input.plan.freightExpense = 0;
  assert.equal(charges(input), undefined);
});

test("supplier and selected receipt lines must support the verified purchase rule", () => {
  const input = example();
  const supplier = input.supplier!;
  for (const change of [
    { CardCode: "TSPL001" },
    { WTCode: null },
    { WTCode: "94C." },
    { WTCode: "94QI" },
    { SubjectToWithholdingTax: "boNO" },
    { SubjectToWithholdingTax: undefined },
  ]) {
    assert.deepEqual(
      charges({ ...input, supplier: { ...supplier, ...change } }),
      [charge],
    );
  }
  assert.deepEqual(charges(example("OTHER")), [charge]);
  assert.deepEqual(charges(example("TSPL001", 22)), [charge]);
  const receipt = input.bases.get("20:10")!;
  receipt.DocCurrency = "USD";
  assert.deepEqual(charges(input), [charge]);
  receipt.DocCurrency = "INR";
  const lines = receipt.DocumentLines!;
  lines.push({ ...lines[0], LineNum: 1, WTLiable: "tNO" });
  assert.deepEqual(charges(input), [liable]); // unselected line
  input.plan.lines.push({
    ...input.plan.lines[0],
    invoiceLineIndex: 1,
    baseLine: 1,
  });
  assert.deepEqual(charges(input), [charge]);
  delete lines[1].WTLiable;
  assert.deepEqual(charges(input), [charge]);
  lines[1].WTLiable = "tYES";
  assert.deepEqual(charges(input), [liable]);
});

test("check SAP's actual gross base and rounded withholding even when the payable balances", () => {
  assert.deepEqual(draftReview(requested, saved), []);
  assert.deepEqual(
    draftReview(requested, sapDocumentSnapshot(saved).document),
    [],
  );
  const excluded = {
    ...saved,
    DocTotal: 2525361.34,
    WTAmount: 2433,
    WithholdingTaxDataCollection: [
      { ...tax, TaxableAmount: 2433318.12, WTAmount: 2433 },
    ],
    DocumentAdditionalExpenses: [{ ...charge, WTLiable: "tNO" }],
  };
  assert.deepEqual(
    draftReview(
      { ...requested, DocumentAdditionalExpenses: [charge] },
      excluded,
    ),
    [],
  );
  for (const result of [
    excluded,
    { ...excluded, DocumentAdditionalExpenses: [liable] },
    { ...saved, DocumentAdditionalExpenses: [] },
    { ...saved, DocumentAdditionalExpenses: [charge] },
    { ...saved, DocumentAdditionalExpenses: [{ ...liable, ExpenseCode: 2 }] },
    { ...saved, DocumentAdditionalExpenses: [{ ...liable, LineTotal: 100 }] },
    { ...saved, WithholdingTaxDataCollection: [] },
    { ...saved, WithholdingTaxDataCollection: [{ ...tax, WTAmount: 2433 }] },
    { ...saved, WithholdingTaxDataCollection: [{ ...tax, Rate: 1 }] },
    { ...saved, WithholdingTaxDataCollection: [{ ...tax, BaseType: "N" }] },
    {
      ...saved,
      WTAmount: 2538,
      DocTotal: saved.DocTotal - 10,
      WithholdingTaxDataCollection: [tax, { WTCode: "other", WTAmount: 10 }],
    },
  ]) {
    assert.deepEqual(draftReview(requested, result), [
      "withholding tax on freight",
    ]);
  }
  assert.deepEqual(
    draftReview(requested, {
      ...saved,
      WithholdingTaxDataCollection: [{ ...tax, TaxableAmount: gross + 0.02 }],
    }),
    [],
  );
});
