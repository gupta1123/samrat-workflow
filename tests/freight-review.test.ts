import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_MATCH_RULES,
  type MatchContext,
  type MatchState,
} from "@/lib/sap-match/types";
import { evaluateMatch } from "@/lib/sap-match/engine";
import { matchFixture } from "./sap-posted-fixture";
import { mapReceiptLines } from "@/server/sap/match-mapping";
import { buildMatchedDraftPayload } from "@/server/sap/match-draft";
import {
  receiptInvoiceFields,
  draftReview,
} from "@/server/sap/receipt-invoice";
import {
  draftFreightError,
  freightError,
  parseFreight,
} from "@/lib/sap-match/freight";
import {
  matchWithFreight,
  freightDecision,
  freightPreview,
  FREIGHT_KEY,
  confirmFreight,
} from "@/server/sap/freight-review";

const receipt = {
  DocEntry: 123,
  DocNum: 718,
  DocType: "dDocument_Items",
  DocCurrency: "INR",
  DocDate: "2026-06-19",
  CardCode: "TSPL001",
  Cancelled: "tNO",
  DocumentStatus: "bost_Open",
  BPL_IDAssignedToInvoice: 1,
  NumAtCard: matchFixture.invoice.invoiceNumber,
  U_FRT: 999,
  DocumentLines: [
    {
      ItemCode: "TTR027",
      LineNum: 0,
      Quantity: 2,
      RemainingOpenQuantity: 2,
      LineStatus: "bost_Open",
      WTLiable: "tYES",
      TaxCode: "IGST@18",
      BaseEntry: 274,
      BaseLine: 0,
      BaseType: 22,
      WarehouseCode: "HYD",
      Price: 100,
    },
  ],
  DocumentAdditionalExpenses: [
    { ExpenseCode: 2, LineTotal: 999 },
    { ExpenseCode: 1, LineTotal: 50 },
  ],
};
function inputs(freight = 0) {
  const invoice = {
    ...structuredClone(matchFixture.invoice),
    freightAmount: freight,
    vehicles: [],
    taxableTotal: 250,
    total: 295,
    taxTotal: 45,
  };
  const context: MatchContext = {
    vendor: matchFixture.vendor,
    branch: matchFixture.branch,
    ambiguousVendors: [],
    itemMap: { I01: "TTR027" },
    items: { TTR027: { name: "Steel bar", inventory: true } },
    receipts: mapReceiptLines([receipt], [], { freightCode: 1 }),
    poLines: [
      {
        kind: "PO",
        docEntry: 274,
        docNum: 274,
        lineNum: 0,
        date: "2026-06-01",
        cardCode: "TSPL001",
        itemCode: "TTR027",
        branchId: 1,
        warehouse: "HYD",
        poRefs: ["274"],
        quantity: 10,
        openQty: 10,
        price: 100,
        lineTotal: 1000,
        openAmount: 1000,
      },
    ],
    existingInvoice: null,
    today: "2026-06-20",
    closedBefore: null,
  };
  context.receipts[0].poRefs = ["274"];
  const state: MatchState = {
    decisions: { "vendor-link": { choice: "TSPL001", at: "earlier" } },
    allocations: {},
  };
  return { invoice, context, state, rules: { ...DEFAULT_MATCH_RULES } };
}
type Input = ReturnType<typeof inputs>;
const match = (input: Input) => ({ ...input, result: matchWithFreight(input) });
function preview(input: Input) {
  return freightPreview(match(input), input.context.receipts)!;
}
function change(input: Input, source: string, amount?: number) {
  const decision = freightDecision(match(input), input.context.receipts, {
    revision: preview(input).revision,
    source,
    amount,
  });
  if (decision) input.state.decisions[FREIGHT_KEY] = decision;
  else delete input.state.decisions[FREIGHT_KEY];
}

test("missing yard freight keeps invoice freight and ignores optional UDF and other charges", () => {
  const input = inputs(50);
  input.context.receipts = mapReceiptLines(
    [
      {
        ...receipt,
        DocumentAdditionalExpenses: receipt.DocumentAdditionalExpenses.slice(
          0,
          1,
        ),
      },
    ],
    [],
    { freightCode: 1 },
  );
  assert.equal(preview(input).yard, null);
  assert.equal(preview(input).draft, 50);
  assert.deepEqual(match(input).result, evaluateMatch(input));
  assert.throws(() => change(input, "receipt"));
});

test("explicitly use verified receipt freight, replace instead of adding, preserve GST, WTax, approvals and original extraction", () => {
  const input = inputs();
  const original = structuredClone(input);
  assert.equal(preview(input).yard, 50);
  assert.equal(preview(input).draft, 0);
  assert.ok(match(input).result.open.some((c) => c.id === "total"));
  change(input, "receipt", 12345);
  const m = match(input);
  assert.equal(
    m.result.status,
    "ready",
    JSON.stringify(m.result.open.map((c) => c.id)),
  );
  const plan = m.result.payload!;
  assert.equal(plan.bookedTaxable, 250);
  assert.equal(plan.difference, 0);
  assert.equal(plan.freightExpense, 50);
  assert.deepEqual(input.invoice, original.invoice);
  assert.deepEqual(
    input.state.decisions["vendor-link"],
    original.state.decisions["vendor-link"],
  );
  assert.deepEqual(input.context, original.context);
  const fields = receiptInvoiceFields(plan, input.invoice, "INR");
  assert.equal(fields.U_DCTL, 295);
  const { payload } = buildMatchedDraftPayload({
    caseId: "test",
    plan,
    bases: new Map([["20:123", receipt]]),
    freightExpenseCode: 1,
    supplier: {
      CardCode: receipt.CardCode,
      SubjectToWithholdingTax: "boYES",
      WTCode: "194Q",
    },
  });
  assert.deepEqual(payload.DocumentAdditionalExpenses, [
    { ExpenseCode: 1, LineTotal: 50, TaxCode: "IGST@18", WTLiable: "tYES" },
  ]);
  change(input, "reset");
  assert.deepEqual(input, original);
  assert.deepEqual(match(input).result, evaluateMatch(input));
});

test("manual correction replaces wrong freight, validates amounts independently, and cannot consume the same freight twice", () => {
  const input = inputs(25);
  for (const n of [0, -50, 100, 49.5, 49.999, Number.NaN, Infinity])
    assert.throws(() => change(input, "manual", n));
  assert.throws(() => change(input, "receipt"));
  change(input, "manual", 50);
  assert.equal(preview(input).source, "manual");
  assert.equal(preview(input).invoice, 25);
  assert.equal(match(input).result.payload?.bookedTaxable, 250);
  assert.throws(() => change(input, "manual", 100));
  const noCharge = inputs(50);
  Object.assign(noCharge.invoice, {
    total: 236,
    taxTotal: 36,
    taxableTotal: 200,
  });
  change(noCharge, "manual", 0);
  assert.equal(match(noCharge).result.payload?.freightExpense, null);
});

test("refresh, a changed receipt, or another reviewer invalidates a correction before SAP writes", () => {
  const input = inputs();
  const old = preview(input).revision;
  change(input, "manual", 50);
  const decision = input.state.decisions[FREIGHT_KEY];
  const reviewed = preview(input).revision;
  assert.doesNotThrow(() =>
    confirmFreight(match(input), input.context.receipts, reviewed, decision),
  );
  assert.throws(() =>
    confirmFreight(match(input), input.context.receipts, old, decision),
  );
  assert.throws(() =>
    confirmFreight(match(input), input.context.receipts, reviewed, undefined),
  );
  const prior = match(input);
  input.context.receipts[0].receiptFreight!.amount = 48;
  assert.throws(() =>
    confirmFreight(prior, input.context.receipts, reviewed, decision),
  );
  assert.equal(preview(input).stale, true);
  assert.equal(match(input).result.payload?.freightExpense, null);
  assert.throws(() =>
    freightDecision(match(input), input.context.receipts, {
      revision: old,
      source: "manual",
      amount: 50,
    }),
  );
});

test("one document expense across multiple rows, never the whole amount from partial or ambiguous receipts", () => {
  const input = inputs(50);
  const m = match(input);
  const rows = mapReceiptLines(
    [
      {
        ...receipt,
        DocumentLines: [0, 1].map((LineNum) => ({
          ...receipt.DocumentLines[0],
          Quantity: 1,
          RemainingOpenQuantity: 1,
          LineNum,
        })),
      },
    ],
    [],
    { freightCode: 1 },
  );
  const first = { ...m.result.payload!.lines[0], quantity: 1 };
  m.result.payload!.lines = [first, { ...first, baseLine: 1 }];
  assert.equal(freightPreview(m, rows)?.yard, 50);
  m.result.payload!.lines.pop();
  assert.equal(freightPreview(m, rows)?.yard, null);
  assert.ok(freightPreview(m, rows)?.restriction);
  const duplicate = mapReceiptLines(
    [
      {
        ...receipt,
        DocumentAdditionalExpenses: [
          ...receipt.DocumentAdditionalExpenses,
          { ExpenseCode: 1, LineTotal: 5 },
        ],
      },
    ],
    [],
    { freightCode: 1 },
  );
  assert.equal(freightPreview(match(input), duplicate)?.yard, null);
  assert.ok(freightPreview(match(input), duplicate)?.restriction);
});

test("no overrides on services, foreign currency, included or separately paid freight", () => {
  const input = inputs(50);
  const m = match(input);
  for (const policy of ["item", "separate"] as const)
    assert.equal(
      freightPreview(
        { ...m, rules: { ...m.rules, freightPolicy: policy } },
        input.context.receipts,
      ),
      undefined,
    );
  assert.equal(
    freightPreview(
      { ...m, result: { ...m.result, method: "2-way" } },
      input.context.receipts,
    ),
    undefined,
  );
  input.context.receipts[0].receiptFreight!.currency = "USD";
  assert.equal(preview(input), undefined);
});

test("amount entry accepts Indian grouping and paise and rejects malformed or unverified totals", () => {
  for (const v of [
    "",
    "-1",
    "1.234",
    "5e2",
    "2,0",
    "1,00,000..33",
    "0x10",
    "Infinity",
  ])
    assert.equal(parseFreight(v), null);
  assert.equal(parseFreight("1,23,456.78"), 123456.78);
  assert.equal(parseFreight("80,064.59"), 80064.59);
  const r = preview(inputs());
  assert.ok(freightError({ ...r, taxable: null, tax: null }, 50));
  assert.ok(freightError({ ...r, total: 302 }, 50));
  assert.ok(freightError({ ...r, total: 295.5, rounding: 0 }, 50));
  assert.equal(freightError({ ...r, total: 295.5, rounding: 0.5 }, 50), null);
});

test("a saved draft must contain exactly the corrected freight, including removal", () => {
  const expenses = [{ ExpenseCode: 1, LineTotal: 50 }];
  const saved = { DocumentAdditionalExpenses: expenses };
  const check = (rows: unknown[], amount = 50) =>
    draftReview({}, { ...saved, DocumentAdditionalExpenses: rows }, null, {
      code: 1,
      amount,
    });
  assert.deepEqual(check(expenses), []);
  assert.deepEqual(check([]), ["freight amount"]);
  assert.deepEqual(check([...expenses, ...expenses]), ["freight amount"]);
  assert.deepEqual(check(expenses, 0), ["freight amount"]);
  assert.deepEqual(check([], 0), []);
});

test("block combined approval for a known freight shortfall and clear it after correction", () => {
  const input = inputs();
  assert.ok(draftFreightError(preview(input)));
  change(input, "manual", 50);
  assert.equal(draftFreightError(preview(input)), null);
  assert.equal(draftFreightError(undefined), null);
});
