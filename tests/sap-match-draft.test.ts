import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildMatchedDraftPayload,
  createMatchedDraft,
  MatchDraftError,
} from "../src/server/sap/match-draft";
import type {
  MatchInvoiceLine,
  PlannedPayload,
} from "../src/lib/sap-match/types";
import { openDocumentDraftFields } from "../src/server/sap/open-document-draft-fields";

const receipt = (entry: number, open = 40) => ({
  DocEntry: entry,
  DocNum: entry - 8000,
  CardCode: "V-TATA01",
  DocCurrency: "INR",
  DocDate: "2026-06-13",
  DocumentLines: [
    {
      LineNum: 0,
      LineStatus: "bost_Open",
      RemainingOpenQuantity: open,
      TaxCode: "IGST@18",
      Price: 59000,
    },
  ],
});

function plan(overrides: Partial<PlannedPayload> = {}): PlannedPayload {
  return {
    cardCode: "V-TATA01",
    numAtCard: "1444100215",
    docDate: "2026-06-24",
    taxDate: "2026-06-24",
    branchId: 1,
    comments: "Invoice 1444100215",
    lines: [
      {
        invoiceLineIndex: 0,
        itemCode: "X",
        quantity: 30.1,
        unitPrice: null,
        lineTotal: null,
        baseType: 20,
        baseEntry: 8431,
        baseLine: 0,
        baseDocNum: 431,
        warehouse: null,
      },
      {
        invoiceLineIndex: 0,
        itemCode: "X",
        quantity: 22.3,
        unitPrice: 59000,
        lineTotal: null,
        baseType: 20,
        baseEntry: 8433,
        baseLine: 0,
        baseDocNum: 433,
        warehouse: null,
      },
    ],
    freightExpense: 125760,
    freightExcluded: 0,
    bookedTaxable: 0,
    invoiceTaxable: 0,
    difference: 0,
    ...overrides,
  };
}

const bases = () =>
  new Map<string, ReturnType<typeof receipt>>([
    ["20:8431", receipt(8431)],
    ["20:8433", receipt(8433)],
  ]);

test("a multi-receipt match becomes one draft with a base link per receipt", () => {
  const { payload, currency } = buildMatchedDraftPayload({
    caseId: "case-1",
    plan: plan(),
    bases: bases(),
    freightExpenseCode: 3,
  });
  assert.equal(currency, "INR");
  assert.equal(payload.DocType, "dDocument_Items");
  assert.equal(payload.NumAtCard, "1444100215");
  assert.equal(payload.Comments, "Samrat case case-1 AP invoice draft");
  assert.deepEqual(payload.DocumentLines, [
    {
      BaseType: 20,
      BaseEntry: 8431,
      BaseLine: 0,
      Quantity: 30.1,
      UnitPrice: 59000,
    },
    {
      BaseType: 20,
      BaseEntry: 8433,
      BaseLine: 0,
      Quantity: 22.3,
      UnitPrice: 59000,
    },
  ]);
  assert.deepEqual(payload.DocumentAdditionalExpenses, [
    { ExpenseCode: 3, LineTotal: 125760, TaxCode: "IGST@18" },
  ]);
});

test("the draft is refused when a receipt no longer has the quantity open", () => {
  const changed = bases();
  changed.set("20:8431", receipt(8431, 10));
  assert.throws(
    () =>
      buildMatchedDraftPayload({
        caseId: "c",
        plan: plan(),
        bases: changed,
        freightExpenseCode: 3,
      }),
    /no longer has 30.1 open/,
  );
});

test("the same GRPO line cannot be over-allocated across invoice lines", () => {
  const first = plan().lines[0];
  assert.throws(
    () =>
      buildMatchedDraftPayload({
        caseId: "c",
        plan: plan({
          freightExpense: null,
          lines: [
            { ...first, quantity: 25, invoiceLineIndex: 0 },
            { ...first, quantity: 20, invoiceLineIndex: 1 },
          ],
        }),
        bases: bases(),
        freightExpenseCode: null,
      }),
    /no longer has 45 open across the selected invoice lines/,
  );
});

function repeatedReceiptRows(
  rows: Array<{
    quantity: number;
    rate: number;
    amount: number;
    decimals?: number;
  }>,
) {
  const invoiceLines: MatchInvoiceLine[] = rows.map((row, index) => ({
    index,
    vendorItemCode: "SOURCE",
    description: "Source item",
    hsnSac: null,
    quantity: row.quantity,
    unit: "MT",
    rate: row.rate,
    amount: row.amount,
    amountDecimals: row.decimals,
  }));
  const p = plan({
    freightExpense: null,
    lines: rows.map((row, index) => ({
      ...plan().lines[0],
      invoiceLineIndex: index,
      quantity: row.quantity,
      unitPrice: row.rate,
    })),
  });
  return { plan: p, invoiceLines };
}

test("repeated source rows become one SAP base line using an existing printed price and unchanged net amounts", () => {
  const source = repeatedReceiptRows([
    { quantity: 0.406, rate: 66558.99, amount: 27022.95, decimals: 2 },
    { quantity: 10.144, rate: 66559, amount: 675174.5, decimals: 2 },
  ]);
  const before = JSON.stringify(source);
  const { payload, sourceLineGroups } = buildMatchedDraftPayload({
    caseId: "c",
    ...source,
    bases: bases(),
    freightExpenseCode: null,
  });
  assert.deepEqual(payload.DocumentLines, [
    {
      BaseType: 20,
      BaseEntry: 8431,
      BaseLine: 0,
      Quantity: 10.55,
      UnitPrice: 66559,
    },
  ]);
  assert.deepEqual(sourceLineGroups, [
    {
      draftLineIndex: 0,
      invoiceLineIndexes: [0, 1],
      baseType: 20,
      baseEntry: 8431,
      baseLine: 0,
    },
  ]);
  assert.equal(
    JSON.stringify(source),
    before,
    "Retain both original quantities, rates and source amounts",
  );
  assert.equal(
    Math.round(10.55 * 66559 * 100),
    Math.round((27022.95 + 675174.5) * 100),
  );
});

test("equal-price repeated rows consolidate without losing the source-to-draft mapping", () => {
  const source = repeatedReceiptRows([
    { quantity: 1, rate: 100, amount: 100, decimals: 2 },
    { quantity: 2, rate: 100, amount: 200, decimals: 2 },
  ]);
  const { payload } = buildMatchedDraftPayload({
    caseId: "c",
    ...source,
    bases: bases(),
    freightExpenseCode: null,
  });
  assert.deepEqual(payload.DocumentLines, [
    { BaseType: 20, BaseEntry: 8431, BaseLine: 0, Quantity: 3, UnitPrice: 100 },
  ]);
});

test("different prices, missing source precision and inconsistent printed amounts cannot be averaged into a draft", () => {
  for (const source of [
    repeatedReceiptRows([
      { quantity: 1, rate: 100, amount: 100, decimals: 2 },
      { quantity: 1, rate: 200, amount: 200, decimals: 2 },
    ]),
    repeatedReceiptRows([
      { quantity: 1, rate: 100, amount: 100 },
      { quantity: 1, rate: 100, amount: 100 },
    ]),
    repeatedReceiptRows([
      { quantity: 1, rate: 100, amount: 101, decimals: 2 },
      { quantity: 1, rate: 100, amount: 100, decimals: 2 },
    ]),
  ])
    assert.throws(
      () =>
        buildMatchedDraftPayload({
          caseId: "c",
          ...source,
          bases: bases(),
          freightExpenseCode: null,
        }),
      MatchDraftError,
    );
});

test("consolidation cannot change the sum through per-row rounding or choose an ambiguous printed rate", () => {
  for (const rows of [
    [
      { quantity: 0.001, rate: 5, amount: 0.01, decimals: 2 },
      { quantity: 0.001, rate: 5, amount: 0.01, decimals: 2 },
    ],
    [
      { quantity: 0.001, rate: 10, amount: 0.01, decimals: 2 },
      { quantity: 0.001, rate: 10.01, amount: 0.01, decimals: 2 },
    ],
  ])
    assert.throws(
      () =>
        buildMatchedDraftPayload({
          caseId: "c",
          ...repeatedReceiptRows(rows),
          bases: bases(),
          freightExpenseCode: null,
        }),
      MatchDraftError,
    );
});

test("the same displayed receipt number does not merge different SAP entries", () => {
  const source = repeatedReceiptRows([
    { quantity: 1, rate: 100, amount: 100, decimals: 2 },
    { quantity: 2, rate: 200, amount: 400, decimals: 2 },
  ]);
  source.plan.lines[1].baseEntry = 8433;
  source.plan.lines[1].baseDocNum = 431;
  const sameNumbers = bases();
  sameNumbers.get("20:8433")!.DocNum = 431;
  const { payload } = buildMatchedDraftPayload({
    caseId: "c",
    ...source,
    bases: sameNumbers,
    freightExpenseCode: null,
  });
  assert.equal((payload.DocumentLines as unknown[]).length, 2);
});

test("repeated service PO rows combine their verified value without inventing quantities or prices", () => {
  const p = plan({
    freightExpense: null,
    lines: [100, 200].map((amount, index) => ({
      ...plan().lines[0],
      invoiceLineIndex: index,
      baseType: 22 as const,
      baseEntry: 71091,
      baseDocNum: 91,
      documentType: "dDocument_Service" as const,
      quantity: 1,
      unitPrice: null,
      lineTotal: amount,
    })),
  });
  const b = new Map([
    [
      "22:71091",
      {
        DocEntry: 71091,
        DocNum: 91,
        CardCode: "V-TATA01",
        DocCurrency: "INR",
        DocType: "dDocument_Service",
        DocumentLines: [
          {
            LineNum: 0,
            LineStatus: "bost_Open",
            OpenAmount: 1000,
            AccountCode: "EXP-SERVICE",
          },
        ],
      },
    ],
  ]);
  const { payload } = buildMatchedDraftPayload({
    caseId: "c",
    plan: p,
    bases: b,
    freightExpenseCode: null,
    localCurrency: "INR",
  });
  assert.deepEqual(payload.DocumentLines, [
    {
      BaseType: 22,
      BaseEntry: 71091,
      BaseLine: 0,
      LineTotal: 300,
      AccountCode: "EXP-SERVICE",
    },
  ]);
});

test("an explicit scanned unit price is sent even when the plan has no override", () => {
  const { payload } = buildMatchedDraftPayload({
    caseId: "c",
    plan: plan({ freightExpense: null, lines: [plan().lines[0]] }),
    bases: bases(),
    freightExpenseCode: null,
    invoiceRates: [58999.9999],
  });
  assert.deepEqual(payload.DocumentLines, [
    {
      BaseType: 20,
      BaseEntry: 8431,
      BaseLine: 0,
      Quantity: 30.1,
      UnitPrice: 58999.9999,
    },
  ]);
});

test("a freight charge needs the configured SAP expense code", () => {
  assert.throws(
    () =>
      buildMatchedDraftPayload({
        caseId: "c",
        plan: plan(),
        bases: bases(),
        freightExpenseCode: null,
      }),
    /SAP_FREIGHT_EXPENSE_CODE/,
  );
  const withoutFreight = buildMatchedDraftPayload({
    caseId: "c",
    plan: plan({ freightExpense: null }),
    bases: bases(),
    freightExpenseCode: null,
  });
  assert.equal(withoutFreight.payload.DocumentAdditionalExpenses, undefined);
});

test("documents of another vendor or mixed currencies are refused", () => {
  const foreign = bases();
  foreign.set("20:8433", { ...receipt(8433), CardCode: "V-OTHER" });
  assert.throws(
    () =>
      buildMatchedDraftPayload({
        caseId: "c",
        plan: plan(),
        bases: foreign,
        freightExpenseCode: 3,
      }),
    /different vendor/,
  );
  const mixed = bases();
  mixed.set("20:8433", { ...receipt(8433), DocCurrency: "USD" });
  assert.throws(
    () =>
      buildMatchedDraftPayload({
        caseId: "c",
        plan: plan(),
        bases: mixed,
        freightExpenseCode: 3,
      }),
    /different currencies/,
  );
});

test("service lines need a service-type PO and use the billed value", () => {
  const service = plan({
    freightExpense: null,
    lines: [
      {
        invoiceLineIndex: 0,
        itemCode: "SRV",
        quantity: 1,
        unitPrice: null,
        lineTotal: 38500,
        baseType: 22,
        baseEntry: 71091,
        baseLine: 0,
        baseDocNum: 91,
        warehouse: null,
      },
    ],
  });
  const po = (docType: string) =>
    new Map([
      [
        "22:71091",
        {
          DocEntry: 71091,
          DocNum: 91,
          CardCode: "V-TATA01",
          DocCurrency: "INR",
          DocType: docType,
          DocumentLines: [
            {
              LineNum: 0,
              LineStatus: "bost_Open",
              OpenAmount: 50000,
              AccountCode: "EXP-SERVICE",
            },
          ],
        },
      ],
    ]);
  const { payload } = buildMatchedDraftPayload({
    caseId: "c",
    plan: service,
    bases: po("dDocument_Service"),
    localCurrency: "INR",
    freightExpenseCode: null,
  });
  assert.equal(payload.DocType, "dDocument_Service");
  assert.deepEqual(payload.DocumentLines, [
    {
      BaseType: 22,
      BaseEntry: 71091,
      BaseLine: 0,
      LineTotal: 38500,
      AccountCode: "EXP-SERVICE",
    },
  ]);
  assert.throws(
    () =>
      buildMatchedDraftPayload({
        caseId: "c",
        plan: service,
        bases: po("dDocument_Items"),
        freightExpenseCode: null,
      }),
    /by item/,
  );
});

function fakeClient(
  options: { missingRateOn?: string[]; seriesError?: boolean } = {},
) {
  const calls: Array<Record<string, unknown>> = [];
  return {
    calls,
    client: {
      getAdminCurrencies: async () => ({
        LocalCurrency: "INR",
        SystemCurrency: "USD",
      }),
      getCurrencyRate: async (_currency: string, date: string) => {
        if (options.missingRateOn?.includes(date))
          throw new Error("Please update the exchange rate");
        return 83;
      },
      listApInvoicePostingDates: async () => ["2026-06-20", "2026-06-05"],
      resolveGstApInvoiceSeries: async () => 77,
      createDraft: async (payload: Record<string, unknown>) => {
        calls.push(payload);
        if (options.seriesError && payload.Series === undefined)
          throw new Error("10000521 define the numbering series");
        return { DocEntry: 237650, DocNum: 12 };
      },
    },
  };
}

const base = { DocDate: "2026-06-13", Series: 5, BPL_IDAssignedToInvoice: 1 };

test("an explicit SAP series is re-read and applied without altering dates or attachments", async () => {
  const { client, calls } = fakeClient();
  const reads: unknown[] = [];
  const selectedClient = {
    ...client,
    listGstApInvoiceSeries: async (date: string, branch?: number | null) => {
      reads.push([date, branch]);
      return [{ value: "88", label: "Configured service series" }];
    },
  };
  const result = await createMatchedDraft(selectedClient, {
    payload: { Series: 2017, AttachmentEntry: 123 },
    currency: "INR",
    postingDate: "2026-06-24",
    taxDate: "2026-06-24",
    baseDocument: base,
    numberingSeries: 88,
  });
  assert.equal(result.series, 88);
  assert.deepEqual(reads, [["2026-06-24", 1]]);
  assert.equal(calls[0].Series, 88);
  assert.equal(calls[0].AttachmentEntry, 123);
  assert.equal(result.postingDate, "2026-06-24");
});

test("tampered, unavailable and stale series cannot reach a SAP create call", async () => {
  const { client, calls } = fakeClient();
  for (const numberingSeries of [-1, 1.5, 88]) {
    await assert.rejects(
      createMatchedDraft(
        { ...client, listGstApInvoiceSeries: async () => [] },
        {
          payload: { Series: 2017 },
          currency: "INR",
          postingDate: "2026-06-24",
          taxDate: "2026-06-24",
          baseDocument: base,
          numberingSeries,
        },
      ),
      MatchDraftError,
    );
  }
  assert.equal(calls.length, 0);
});

test("a rejected explicit series exposes the retry choice and never substitutes another series", async () => {
  const { client, calls } = fakeClient();
  await assert.rejects(
    createMatchedDraft(
      {
        ...client,
        listGstApInvoiceSeries: async () => [
          { value: "88", label: "SAP series" },
        ],
        createDraft: async (payload) => {
          calls.push(payload);
          throw Error("10000521 define the numbering series");
        },
      },
      {
        payload: { Series: 2017 },
        currency: "INR",
        postingDate: "2026-06-24",
        taxDate: "2026-06-24",
        baseDocument: base,
        numberingSeries: 88,
      },
    ),
    (error) =>
      error instanceof MatchDraftError && error.numberingSeriesRequired,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].Series, 88);
});

test("an explicit series choice prevents the legacy automatic posting-date fallback", async () => {
  const { client, calls } = fakeClient({ missingRateOn: ["2026-06-24"] });
  await assert.rejects(
    createMatchedDraft(client, {
      payload: {},
      currency: "INR",
      postingDate: "2026-06-24",
      taxDate: "2026-06-24",
      baseDocument: base,
      numberingSeries: 88,
    }),
    /posting date was not changed/,
  );
  assert.equal(calls.length, 0);
});

const openRows = () =>
  plan().lines.map((line) => ({
    DocEntry: line.baseEntry,
    "Line Num": line.baseLine,
    "BP Code": plan().cardCode,
    InvoiceSeriesCode: 2014,
    AtcEntry: 240149,
  }));

test("draft series and attachment come from exact selected Open GRPO lines", () => {
  assert.deepEqual(
    openDocumentDraftFields(plan(), { grpos: openRows(), pos: [] }),
    {
      Series: 2014,
      AttachmentEntry: 240149,
    },
  );
});

test("no attachment is fabricated when selected documents have none", () => {
  assert.deepEqual(
    openDocumentDraftFields(plan(), {
      grpos: openRows().map((row) => ({ ...row, AtcEntry: null })),
      pos: [],
    }),
    { Series: 2014 },
  );
});

test("different GRPO attachment groups do not block a combined draft or pick one group", () => {
  const rows = openRows();
  rows[1].AtcEntry += 1;
  const groups = new Map<number, number>();
  const fields = openDocumentDraftFields(
    plan(),
    { grpos: rows, pos: [] },
    groups,
  );
  assert.deepEqual(
    [...groups],
    [
      [8431, 240149],
      [8433, 240150],
    ],
  );
  assert.deepEqual(fields, { Series: 2014 });
  const { payload } = buildMatchedDraftPayload({
    caseId: "combined",
    plan: plan(),
    bases: bases(),
    freightExpenseCode: 1,
  });
  Object.assign(payload, fields);
  assert.equal(payload.AttachmentEntry, undefined);
  assert.deepEqual(
    (payload.DocumentLines as Array<{ BaseEntry: number }>).map(
      (line) => line.BaseEntry,
    ),
    [8431, 8433],
  );
  assert.equal(rows[0].AtcEntry, 240149);
  assert.equal(rows[1].AtcEntry, 240150);
});

test("conflicting multi-GRPO invoice series still prevent a draft", () => {
  const rows = openRows();
  rows[1].InvoiceSeriesCode += 1;
  assert.throws(
    () => openDocumentDraftFields(plan(), { grpos: rows, pos: [] }),
    /different invoice series/,
  );
});

test("missing rows, wrong supplier, wrong line and invalid series prevent a draft", () => {
  for (const rows of [
    [],
    openRows().map((row) => ({ ...row, "BP Code": "OTHER" })),
    openRows().map((row) => ({ ...row, "Line Num": 9 })),
    openRows().map((row) => ({ ...row, InvoiceSeriesCode: null })),
    openRows().map((row) => ({ ...row, AtcEntry: "invalid" })),
  ]) {
    assert.throws(
      () => openDocumentDraftFields(plan(), { grpos: rows, pos: [] }),
      MatchDraftError,
    );
  }
});

test("PO-based draft uses the Open PO line keys rather than GRPO rows", () => {
  const selected = plan({ lines: [{ ...plan().lines[0], baseType: 22 }] });
  assert.deepEqual(
    openDocumentDraftFields(selected, {
      grpos: [],
      pos: [
        {
          DocEntry: selected.lines[0].baseEntry,
          "PO Line Num": 0,
          "BP Code": selected.cardCode,
          InvoiceSeriesCode: "2017",
          AtcEntry: "238646",
        },
      ],
    }),
    { Series: 2017, AttachmentEntry: 238646 },
  );
});

test("endpoint series and attachment are sent in the first creation request", async () => {
  const { client, calls } = fakeClient();
  const result = await createMatchedDraft(client, {
    payload: { Series: 2014, AttachmentEntry: 240149 },
    currency: "INR",
    postingDate: "2026-06-24",
    taxDate: "2026-06-24",
    baseDocument: base,
  });
  assert.equal(result.series, 2014);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].Series, 2014);
  assert.equal(calls[0].AttachmentEntry, 240149);
});

test("a rejected endpoint series is not replaced by the old numbering fallback", async () => {
  const { client, calls } = fakeClient();
  client.createDraft = async (payload) => {
    calls.push(payload);
    throw new Error("10000521 define the numbering series");
  };
  await assert.rejects(
    createMatchedDraft(client, {
      payload: { Series: 2014 },
      currency: "INR",
      postingDate: "2026-06-24",
      taxDate: "2026-06-24",
      baseDocument: base,
    }),
    /no alternative series was substituted/,
  );
  assert.equal(calls.length, 1);
});

test("the draft is created on the requested posting date when rates exist", async () => {
  const { client, calls } = fakeClient();
  const result = await createMatchedDraft(client, {
    payload: { DocDate: "2026-06-24" },
    currency: "INR",
    postingDate: "2026-06-24",
    taxDate: "2026-06-24",
    baseDocument: base,
  });
  assert.equal(result.postingDate, "2026-06-24");
  assert.equal(result.usedHistoricalPostingDate, false);
  assert.equal(calls.length, 1);
});

test("a missing exchange rate falls back to an earlier posting date, keeping the tax date", async () => {
  const { client, calls } = fakeClient({ missingRateOn: ["2026-06-24"] });
  const result = await createMatchedDraft(client, {
    payload: { DocDate: "2026-06-24", TaxDate: "2026-06-24" },
    currency: "INR",
    postingDate: "2026-06-24",
    taxDate: "2026-06-24",
    baseDocument: base,
  });
  assert.equal(result.usedHistoricalPostingDate, true);
  assert.equal(result.postingDate, "2026-06-20");
  assert.equal(calls[0].DocDate, "2026-06-20");
  assert.equal(calls[0].TaxDate, "2026-06-24");
});

test("Production requires the exchange rate for the exact posting date", async () => {
  const { client, calls } = fakeClient({ missingRateOn: ["2026-06-24"] });
  await assert.rejects(
    createMatchedDraft(client, {
      payload: { DocDate: "2026-06-24", TaxDate: "2026-06-24" },
      currency: "INR",
      postingDate: "2026-06-24",
      taxDate: "2026-06-24",
      baseDocument: base,
      environment: "live",
    }),
    /posting date was not changed/,
  );
  assert.equal(calls.length, 0);
});

test("no fallback is used when booking on a date other than the invoice date", async () => {
  const { client } = fakeClient({ missingRateOn: ["2026-09-28"] });
  await assert.rejects(
    createMatchedDraft(client, {
      payload: {},
      currency: "INR",
      postingDate: "2026-09-28",
      taxDate: "2026-06-24",
      baseDocument: base,
    }),
    MatchDraftError,
  );
});

test("a missing numbering series retries with an existing GST series", async () => {
  const { client, calls } = fakeClient({ seriesError: true });
  const result = await createMatchedDraft(client, {
    payload: {},
    currency: "INR",
    postingDate: "2026-06-24",
    taxDate: "2026-06-24",
    baseDocument: base,
  });
  assert.equal(result.series, 77);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].Series, 77);
});
