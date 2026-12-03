import assert from "node:assert/strict";
import { test } from "node:test";
import type { CaseDoc } from "../src/types/pipeline";

process.env.OPENROUTER_API_KEY = "fixture-only-no-network";
// Exercise optional alternate-model routing without relying on a retired model.
process.env.OPENROUTER_REVIEW_FALLBACK_MODEL = "fixture/alternate-review-model";
const documents: CaseDoc[] = [
  {
    id: "invoice",
    type: "Tax Invoice",
    title: "Invoice",
    pages: 1,
    sourceFileName: "dispatch.pdf",
    sourcePageNumbers: [1],
    fields: {
      vendorName: "Aster Metals",
      buyerName: "Foundry Purchaser",
      referencePoNumber: "ORDER-27",
    },
    md: "Supplier Aster Metals. Buyer Foundry Purchaser. PO ORDER-27. Invoice number:",
  },
  {
    id: "eway",
    type: "E-Way Bill",
    title: "Transport",
    pages: 1,
    sourceFileName: "dispatch.pdf",
    sourcePageNumbers: [2],
    fields: {
      eWayBillNumber: "271948620583",
      referenceInvoiceNumber: "TAX INVOICE",
    },
    md: "Document Details: TAX INVOICE. E-Way Bill No: 271948620583",
  },
];
const pages = documents.map((_, index) => ({
  sourceFileName: "dispatch.pdf",
  pageNumber: index + 1,
  image: `data:image/png;base64,fixture${index}`,
}));

async function compact(document: CaseDoc) {
  const { sourceAuditContext } =
    await import("../src/server/processing/staged-review-contract");
  const context = sourceAuditContext(
    document,
    pages.filter((page) =>
      document.sourcePageNumbers!.includes(page.pageNumber),
    ),
  );
  return {
    sourceVerdict: "verified",
    supplyNature: {
      kind: "unknown",
      evidence: [] as Array<{ pageNumber: string; quote: string }>,
    },
    logisticsRows: [],
    fieldChecks: Object.fromEntries(
      context.fieldChecksInOrder.map((key) => [key, "supported"]),
    ),
    lineItemChecks: Object.fromEntries(
      context.lineItemChecksInOrder.map((key) => [key, "supported"]),
    ),
    tableCoverage: {
      status: document.lineItems?.length ? "complete" : "not_present",
      rows: (document.lineItems ?? []).map((item) => ({
        pageNumber: "p1",
        quote: Object.entries(item)
          .filter(([key]) => key !== "sourcePage")
          .map(([, value]) => String(value))
          .join(" "),
      })),
      evidence: {
        pageNumber: "p1",
        quote: document.md || "Source page inspected",
      },
    },
    references: Object.fromEntries(
      context.referencesToReview.map((field) => [
        field,
        {
          value:
            field === "referenceInvoiceNumber"
              ? null
              : String(document.fields[field]),
          sourceLabel:
            field === "referenceInvoiceNumber"
              ? "Document Details"
              : field === "referencePoNumber"
                ? "PO"
                : "E-Way Bill No",
          valueKind:
            field === "referenceInvoiceNumber" ? "document_type" : "reference",
          pageNumber: "p1",
          quote:
            field === "referenceInvoiceNumber"
              ? "Document Details: TAX INVOICE"
              : `${field === "referencePoNumber" ? "PO" : "E-Way Bill No"}: ${document.fields[field]}`,
        },
      ]),
    ),
    fieldChanges: context.fieldChecksInOrder.map((field) => ({
      field,
      value: String(document.fields[field as keyof CaseDoc["fields"]]),
      evidenceKind:
        context.fieldMeanings.find((meaning) => meaning.field === field)
          ?.evidenceKind ?? "printed",
      pageNumber: "p1",
      quote: `${field}: ${document.fields[field as keyof CaseDoc["fields"]]}`,
    })) as {
      field: string;
      value: string;
      evidenceKind?: "printed" | "visual_observation";
      pageNumber: string;
      quote: string;
    }[],
    removalEvidence: null,
    structureChange: document.lineItems?.length
      ? {
          lineItems: document.lineItems,
          evidence: {
            pageNumber: "p1",
            quote: document.md || "Source goods table",
          },
        }
      : null,
    reviewIssues: [],
    pageQuality: document.sourcePageNumbers!.map((_, index) => ({
      pageNumber: `p${index + 1}`,
      issues: [],
      approvalSafe: true,
      confidence: "high",
      reason: "The supplied page is legible.",
    })),
    reason: "Own-source values verified.",
  };
}

test("supply nature requires evidence on the document's own original page", async () => {
  const { parseCompactSourceAudit } =
    await import("../src/server/processing/staged-review-contract");
  const doc = { ...documents[0], md: "Monthly advisory services" };
  const raw = await compact(doc);
  raw.supplyNature = {
    kind: "services",
    evidence: [{ pageNumber: "p1", quote: "Monthly advisory services" }],
  };
  const result = parseCompactSourceAudit(JSON.stringify(raw), doc, [pages[0]]);
  assert.equal(result.document.supplyNature?.kind, "services");
  assert.equal(result.document.supplyNature?.evidence[0].sourcePage, 1);
  for (const evidence of [
    [],
    [{ pageNumber: "p999", quote: "Monthly advisory services" }],
  ]) {
    assert.throws(() =>
      parseCompactSourceAudit(
        JSON.stringify({
          ...raw,
          supplyNature: { kind: "services", evidence },
        }),
        doc,
        [pages[0]],
      ),
    );
  }
});

test("source review binds separate logistics applicability decisions to original pages", async () => {
  const { parseCompactSourceAudit, buildSourceAuditSchema } =
    await import("../src/server/processing/staged-review-contract");
  const doc = { ...documents[0], md: "Replacement component 1 NOS" };
  const raw = await compact(doc);
  const assessment = (status: string, pageNumber = "p1") => ({
    status,
    reason: "Count-based receipt does not use measured weight.",
    evidence: [{ pageNumber, quote: doc.md }],
  });
  const payload = {
    ...raw,
    supplyNature: {
      kind: "goods",
      evidence: [{ pageNumber: "p1", quote: doc.md }],
      logisticsRequirements: {
        transport: assessment("unknown"),
        weightProof: assessment("not_applicable"),
      },
    },
  };
  const result = parseCompactSourceAudit(JSON.stringify(payload), doc, [
    pages[0],
  ]);
  assert.equal(
    result.document.supplyNature?.logisticsRequirements?.weightProof.status,
    "not_applicable",
  );
  assert.equal(
    result.document.supplyNature?.logisticsRequirements?.weightProof.evidence[0]
      .sourcePage,
    1,
  );
  const schema = buildSourceAuditSchema(doc, [pages[0]]);
  assert.ok(
    schema.properties.supplyNature.required.includes("logisticsRequirements"),
  );
  for (const weightProof of [
    assessment("not_applicable", "p999"),
    { ...assessment("not_applicable"), evidence: [] },
    assessment("guess"),
  ]) {
    assert.throws(() =>
      parseCompactSourceAudit(
        JSON.stringify({
          ...payload,
          supplyNature: {
            ...payload.supplyNature,
            logisticsRequirements: {
              ...payload.supplyNature.logisticsRequirements,
              weightProof,
            },
          },
        }),
        doc,
        [pages[0]],
      ),
    );
  }
});

test("review retains every transport/weight row only with individual own-page cell evidence", async () => {
  const { parseCompactSourceAudit } =
    await import("../src/server/processing/staged-review-contract");
  const doc: CaseDoc = {
    ...documents[1],
    fields: {},
    md: "Part-B transport entries",
  };
  const raw = await compact(doc);
  const logisticsRows = [
    {
      kind: "transport",
      pageNumber: "p1",
      values: { vehicleNumber: "AP39VA1459" },
      evidence: { vehicleNumber: "Vehicle AP39VA1459" },
    },
    {
      kind: "transport",
      pageNumber: "p1",
      values: { vehicleNumber: "KA51AC5439" },
      evidence: { vehicleNumber: "Vehicle KA51AC5439" },
    },
    {
      kind: "weighment",
      pageNumber: "p1",
      values: { netWeight: "3.75", weightUnit: "kg" },
      evidence: {
        netWeight: "Net Weight 3.75 kg",
        weightUnit: "Net Weight 3.75 kg",
      },
    },
  ];
  const result = parseCompactSourceAudit(
    JSON.stringify({ ...raw, logisticsRows }),
    doc,
    [pages[1]],
  );
  assert.equal(result.document.logisticsRows?.length, 3);
  assert.equal(result.document.logisticsRows?.[0].sourcePage, 2);
  assert.equal(result.document.lineItems?.length ?? 0, 0);
  const cells = logisticsRows.map(({ values, evidence, ...row }) => ({
    ...row,
    cells: Object.entries(values).map(([field, value]) => ({
      field,
      value,
      quote: evidence[field as keyof typeof evidence],
    })),
  }));
  assert.deepEqual(
    parseCompactSourceAudit(
      JSON.stringify({ ...raw, logisticsRows: cells }),
      doc,
      [pages[1]],
    ).document.logisticsRows,
    result.document.logisticsRows,
  );
  for (const field of ["unknown", "vehicleNumber"]) {
    assert.throws(
      () =>
        parseCompactSourceAudit(
          JSON.stringify({
            ...raw,
            logisticsRows: [
              {
                ...cells[0],
                cells: [
                  ...cells[0].cells,
                  { field, value: "AP39VA1459", quote: "Vehicle AP39VA1459" },
                ],
              },
            ],
          }),
          doc,
          [pages[1]],
        ),
      /unique, known source fields/,
    );
  }
  assert.throws(
    () =>
      parseCompactSourceAudit(
        JSON.stringify({
          ...raw,
          logisticsRows: [
            {
              ...logisticsRows[0],
              evidence: { vehicleNumber: "Vehicle AP39VA9999" },
            },
          ],
        }),
        doc,
        [pages[1]],
      ),
    /not present in its own-page quote/,
  );
  assert.throws(
    () =>
      parseCompactSourceAudit(
        JSON.stringify({
          ...raw,
          logisticsRows: [{ ...logisticsRows[0], pageNumber: "p2" }],
        }),
        doc,
        [pages[1]],
      ),
    /pointer|page/i,
  );
});

test("paired commercial cells preserve digits and use their own row/header evidence", async () => {
  const { parseCompactSourceAudit } =
    await import("../src/server/processing/staged-review-contract");
  const doc: CaseDoc = {
    ...documents[0],
    fields: {},
    lineItems: [{ description: "Steel bars", quantity: "41", sourcePage: 1 }],
  };
  const raw = await compact(doc);
  const cells = [
    { field: "description", value: "Steel bars", quote: "Item: Steel bars" },
    { field: "quantity", value: "41.800", quote: "Quantity 41.800" },
    { field: "unit", value: "TO", quote: "Quantity (TO)" },
    { field: "rate", value: "58,308.00", quote: "Rate 58308.00" },
  ];
  const run = (entries: unknown[], pageNumber = "p1") =>
    parseCompactSourceAudit(
      JSON.stringify({
        ...raw,
        structureChange: {
          lineItems: [{ pageNumber, cells: entries }],
          evidence: { pageNumber: "p1", quote: "Steel bars goods table" },
        },
      }),
      doc,
      [pages[0]],
    );
  assert.deepEqual(run(cells).document.lineItems, [
    {
      description: "Steel bars",
      quantity: "41.800",
      unit: "TO",
      rate: "58,308.00",
      sourcePage: 1,
    },
  ]);
  assert.throws(() => run([...cells, cells[0]]), /unique, known fields/);
  assert.throws(() => run(cells, "p2"), /own-page pointer/);
  assert.throws(
    () =>
      run(
        cells.map((cell) =>
          cell.field === "quantity" ? { ...cell, value: "41" } : cell,
        ),
      ),
    /not proved/,
  );
});

test("explicit source absence replaces a guessed first-pass commercial table", async () => {
  const { parseCompactSourceAudit } =
    await import("../src/server/processing/staged-review-contract");
  const doc: CaseDoc = {
    ...documents[1],
    lineItems: [
      { description: "Guessed goods", quantity: "15", sourcePage: 2 },
    ],
  };
  const raw = await compact(doc);
  raw.tableCoverage = {
    status: "not_present",
    rows: [],
    evidence: {
      pageNumber: "p1",
      quote: "Transport entries only; no goods table appears on this page",
    },
  };
  raw.structureChange = null;
  const result = parseCompactSourceAudit(JSON.stringify(raw), doc, [pages[1]]);
  assert.deepEqual(result.document.lineItems, []);
  assert.equal(result.document.tableCoverage?.status, "not_present");
});

test("source reviewer is blind to proposed values and cannot verify fields without rereading them", async () => {
  const { sourceAuditContext, parseCompactSourceAudit } =
    await import("../src/server/processing/staged-review-contract");
  const context = sourceAuditContext(documents[0], [pages[0]]);
  assert.deepEqual(context.document.fields, {});
  assert.deepEqual(context.document.lineItems, []);
  const raw = await compact(documents[0]);
  raw.fieldChanges = [];
  assert.throws(
    () =>
      parseCompactSourceAudit(JSON.stringify(raw), documents[0], [pages[0]]),
    /omitted value-and-proof observations/,
  );
});

test("a document total cannot masquerade as a goods-row amount without that row's source proof", async () => {
  const { parseCompactSourceAudit } =
    await import("../src/server/processing/staged-review-contract");
  const doc: CaseDoc = {
    ...documents[0],
    lineItems: [
      {
        description: "Rod",
        quantity: "2",
        unit: "MT",
        rate: "50",
        taxableAmount: "118",
      },
    ],
  };
  const raw = await compact(doc);
  raw.tableCoverage.rows = [
    { pageNumber: "p1", quote: "Rod 2 MT Rate 50 Amount 100" },
  ];
  assert.throws(
    () => parseCompactSourceAudit(JSON.stringify(raw), doc, [pages[0]]),
    /taxableAmount.*not literally proved/,
  );
});
function packet() {
  return {
    packetGroups: [
      {
        label: "Aster Metals / ORDER-27",
        documentIds: ["d1", "d2"],
        relationship: "standard",
        primaryDocumentIds: [],
        contextDocumentIds: [],
        rationale: "Same purchase packet.",
        caseSummary: {
          counterpartySource: { docId: "d1", field: "vendorName" },
          poNumber: "ORDER-27",
          invoiceNumber: "",
          primaryReference: "ORDER-27",
          packetCategory: "Procurement packet",
        },
      },
    ],
    termsChecklist: [],
    sourceRecheckRequests: [] as { docId: string; reason: string }[],
    packetIssues: [],
    notes: [],
  };
}

test("reference repair hands a later page-quality defect to the audit repair", async (t) => {
  const { reviewExtractedDocumentsInStages } =
    await import("../src/server/processing/staged-review");
  const payloads = await Promise.all(documents.map(compact));
  const invalid = structuredClone(payloads[0]);
  invalid.references.referencePoNumber.quote = "No quoted order value";
  invalid.pageQuality[0].issues = ["rotated"] as never[];
  invalid.pageQuality[0].approvalSafe = false;
  let refs = 0;
  let audits = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const name = body.response_format.json_schema.name;
      const context = JSON.parse(body.messages[1].content[0].text);
      if (name === "source_document_review")
        return response(
          context.sourcePageNumbers[0] === 1 ? invalid : payloads[1],
        );
      if (name === "source_reference_repair") {
        refs++;
        return response({
          references: payloads[0].references,
        });
      }
      if (name === "source_audit_repair") {
        audits++;
        const properties = Object.keys(
          body.response_format.json_schema.schema.properties,
        );
        return response(
          Object.fromEntries(
            properties.map((key) => [
              key,
              (payloads[0] as unknown as Record<string, unknown>)[key],
            ]),
          ),
        );
      }
      if (name === "packet_reconciliation") return response(packet());
      return response({
        mismatchDecisions: context.requestedCandidates.map(
          (candidate: { mismatchId: string }) => ({
            mismatchId: candidate.mismatchId,
            status: "dismissed",
            primary: false,
            outlierDocumentIds: [],
            reason: "No printed difference.",
          }),
        ),
      });
    },
  );
  const result = await reviewExtractedDocumentsInStages(documents, {
    sourcePages: pages,
  });
  assert.equal(refs, 1);
  assert.equal(audits, 1);
  assert.equal(result.documents[0].tableCoverage?.status, "not_present");
  assert.equal(
    result.reviewIssues.some(
      (issue) => issue.field === "extractionVerification",
    ),
    false,
  );
});

for (const restoreReference of [false, true]) {
  test(`auxiliary reference isolation preserves source-based table recovery (${restoreReference ? "reference reverified" : "manual review"})`, async (t) => {
    const { reviewExtractedDocumentsInStages } =
      await import("../src/server/processing/staged-review");
    const invoice: CaseDoc = {
      ...documents[0],
      fields: {
        ...documents[0].fields,
        invoiceNumber: "INV-91",
        irnNumber: "UNVERIFIED-IRN",
      },
      lineItems: [
        {
          itemCode: "AL-10",
          description: "Alloy rod",
          quantity: "8",
          unit: "Pieces",
          rate: "45000",
          sourcePage: 1,
        },
        {
          itemCode: "AL-10",
          description: "Alloy rod",
          quantity: "21.75",
          unit: "MT",
          rate: "45000",
          sourcePage: 1,
        },
      ],
    };
    const invalid = await compact(invoice);
    invalid.references.irnNumber.quote = "IRN: unreadable";
    const scopedDoc = {
      ...invoice,
      fields: { ...documents[0].fields, invoiceNumber: "INV-91" },
    };
    const scoped = await compact(scopedDoc);
    if (restoreReference)
      scoped.references.irnNumber = {
        value: "PRINTED-IRN",
        sourceLabel: "IRN",
        valueKind: "reference",
        pageNumber: "p1",
        quote: "IRN: PRINTED-IRN",
      };
    const recovered = { ...invoice.lineItems![1], sourcePage: 1 };
    const quote =
      "Material AL-10 Alloy rod; Packages 8 pieces; Quantity 21.75 MT; Rate 45000 per MT";
    scoped.structureChange = {
      lineItems: [recovered],
      evidence: { pageNumber: "p1", quote },
    } as never;
    scoped.tableCoverage.rows = [{ pageNumber: "p1", quote }];
    scoped.tableCoverage.evidence = { pageNumber: "p1", quote };
    const other = await compact(documents[1]);
    let independentCalls = 0;
    t.mock.method(
      globalThis,
      "fetch",
      async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        const name = body.response_format.json_schema.name;
        const context = JSON.parse(body.messages[1].content[0].text);
        if (name === "source_document_review") {
          if (context.sourcePageNumbers[0] === 2) return response(other);
          if (!context.referencesToReview.includes("irnNumber")) {
            independentCalls++;
            return response(scoped);
          }
          return response(invalid);
        }
        if (name === "source_reference_repair")
          return response({
            references: invalid.references,
          });
        if (name === "packet_reconciliation") return response(packet());
        return response({
          mismatchDecisions: context.requestedCandidates.map(
            (candidate: { mismatchId: string }) => ({
              mismatchId: candidate.mismatchId,
              status: "dismissed",
              primary: false,
              outlierDocumentIds: [],
              reason: "No printed difference.",
            }),
          ),
        });
      },
    );
    const result = await reviewExtractedDocumentsInStages(
      [invoice, documents[1]],
      { sourcePages: pages },
    );
    assert.equal(independentCalls, 1);
    assert.equal(
      result.documents[0].fields.irnNumber,
      restoreReference ? "PRINTED-IRN" : undefined,
    );
    assert.equal(result.documents[0].fields.invoiceNumber, "INV-91");
    assert.deepEqual(result.documents[0].lineItems, [recovered]);
    assert.equal(result.documents[0].tableCoverage?.status, "complete");
    const { buildMatchInvoice } =
      await import("../src/server/sap/match-mapping");
    const { serializeFieldsWithLineItems } =
      await import("../src/server/line-items");
    const matched = buildMatchInvoice({
      caseInvoiceNumber: "INV-91",
      casePoNumber: "",
      documents: [
        {
          document_type: "Tax Invoice",
          extracted_fields: serializeFieldsWithLineItems(result.documents[0]),
        },
      ],
    });
    assert.equal(matched?.extractionIssue, undefined);
    assert.equal(matched?.lines.length, 1);
    assert.equal(matched?.lines[0].quantity, 21.75);
    if (!restoreReference) assert.equal(result.review.verdict, "needs_review");
    assert.equal(
      result.reviewIssues.some(
        (issue) =>
          issue.field === "extractionVerification" &&
          issue.analysis?.includes("irnNumber"),
      ),
      !restoreReference,
    );
  });
}

test("reference isolation rejects foreign-page proof and never substitutes an auxiliary identifier for an invoice", async () => {
  const { isolateUnverifiedSourceReferences } =
    await import("../src/server/processing/staged-review-contract");
  const document = {
    ...documents[0],
    fields: { ...documents[0].fields, invoiceNumber: "INV-99" },
  };
  const raw = await compact(document);
  raw.references.invoiceNumber.pageNumber = "p999";
  const isolated = isolateUnverifiedSourceReferences(
    JSON.stringify(raw),
    document,
    [pages[0]],
  );
  assert.deepEqual(isolated.quarantined, ["invoiceNumber"]);
  assert.equal(isolated.document.fields.invoiceNumber, undefined);
  assert.equal(isolated.document.fields.referencePoNumber, "ORDER-27");
  assert.equal(document.fields.invoiceNumber, "INV-99");
  const { buildMatchInvoice } = await import("../src/server/sap/match-mapping");
  assert.equal(
    buildMatchInvoice({
      caseInvoiceNumber: "INV-99",
      casePoNumber: "ORDER-27",
      documents: [
        {
          document_type: "Tax Invoice",
          extracted_fields: isolated.document.fields,
        },
      ],
    }),
    null,
  );
});

for (const repairSucceeds of [true, false]) {
  test(`invalid source findings are isolated from verified invoice rows (${repairSucceeds ? "repaired" : "manual review"})`, async (t) => {
    const { reviewExtractedDocumentsInStages } =
      await import("../src/server/processing/staged-review");
    const invoice: CaseDoc = {
      ...documents[0],
      fields: { ...documents[0].fields, supplierGstin: "ABCDE1234F1Z5" },
      lineItems: [
        {
          itemCode: "MAT-42",
          description: "Alloy rod",
          quantity: "12.5",
          unit: "MT",
          rate: "50000",
          sourcePage: 1,
        },
      ],
    };
    const sourceDocs = [invoice, documents[1]];
    const valid = await Promise.all(sourceDocs.map(compact));
    valid[0].fieldChanges = valid[0].fieldChanges.filter(
      (entry) => entry.field !== "supplierGstin",
    );
    valid[0].fieldChanges.push({
      field: "supplierGstin",
      value: "27ABCDE1234F1Z5",
      evidenceKind: "printed",
      pageNumber: "p1",
      quote: "Supplier GSTIN: 27ABCDE1234F1Z5",
    });
    const groundedFinding = {
      field: "vendorName",
      reason: "Verify the printed supplier identity",
      evidence: [
        {
          value: "Aster Metals",
          quote: "Supplier: Aster Metals",
          pageNumber: "p1",
        },
      ],
    };
    const badFinding = {
      field: "not-a-canonical-field",
      reason: "Unsupported proposal",
      evidence: [
        { value: "invented", quote: "different words", pageNumber: "p1" },
      ],
    };
    const invalid = {
      ...valid[0],
      reviewIssues: [groundedFinding, badFinding],
    };
    let repairs = 0;
    let fullAuditRepairs = 0;
    t.mock.method(
      globalThis,
      "fetch",
      async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        const name = body.response_format.json_schema.name;
        const context = JSON.parse(body.messages[1].content[0].text);
        if (name === "source_document_review")
          return response(
            context.sourcePageNumbers[0] === 1 ? invalid : valid[1],
          );
        if (name === "source_issues_repair") {
          repairs++;
          assert.deepEqual(
            Object.keys(body.response_format.json_schema.schema.properties),
            ["reviewIssues"],
          );
          return response({
            reviewIssues: repairSucceeds ? [] : [groundedFinding, badFinding],
          });
        }
        if (name === "source_audit_repair") fullAuditRepairs++;
        if (name === "packet_reconciliation") return response(packet());
        return response({
          mismatchDecisions: context.requestedCandidates.map(
            (candidate: { mismatchId: string }) => ({
              mismatchId: candidate.mismatchId,
              status: "dismissed",
              primary: false,
              outlierDocumentIds: [],
              reason: "No printed difference.",
            }),
          ),
        });
      },
    );
    const result = await reviewExtractedDocumentsInStages(sourceDocs, {
      sourcePages: pages,
    });
    assert.equal(repairs, repairSucceeds ? 1 : 2);
    assert.equal(fullAuditRepairs, 0);
    assert.deepEqual(result.documents[0].lineItems, invoice.lineItems);
    assert.equal(result.documents[0].tableCoverage?.status, "complete");
    assert.equal(result.documents[0].tableCoverage?.rows.length, 1);
    assert.equal(result.documents[0].fields.supplierGstin, "27ABCDE1234F1Z5");
    assert.equal(
      result.reviewIssues.some(
        (issue) => issue.field === "extractionVerification",
      ),
      !repairSucceeds,
    );
    if (!repairSucceeds) {
      assert.equal(
        result.reviewIssues.some(
          (issue) =>
            issue.field === "vendorName" &&
            issue.values[0].value === "Aster Metals",
        ),
        true,
      );
      assert.equal(result.review.verdict, "needs_review");
      assert.equal(result.review.documentAudits?.[0].status, "needs_review");
    }
  });
}

test("invalid finding pointers get their own validation category and cannot hide incomplete invoice coverage", async () => {
  const { parseCompactSourceAudit } =
    await import("../src/server/processing/staged-review-contract");
  const { SourceReviewValidationError } =
    await import("../src/server/processing/review-contract-error");
  const document: CaseDoc = {
    ...documents[0],
    lineItems: [{ description: "Rod", quantity: "1", sourcePage: 1 }],
  };
  const raw = await compact(document);
  const payload = {
    ...raw,
    reviewIssues: [
      {
        field: "vendorName",
        reason: "Review",
        evidence: [
          { value: "Aster", quote: "Aster Metals", pageNumber: "p999" },
        ],
      },
    ],
  };
  assert.throws(
    () =>
      parseCompactSourceAudit(JSON.stringify(payload), document, [pages[0]]),
    (error) =>
      error instanceof SourceReviewValidationError &&
      error.section === "review-issues",
  );
  payload.tableCoverage.rows = [];
  assert.throws(
    () =>
      parseCompactSourceAudit(JSON.stringify(payload), document, [pages[0]]),
    (error) =>
      error instanceof SourceReviewValidationError &&
      error.section === "source-audit",
  );
});
test("oversized packet reviews read all pages in bounded batches and resume completed evidence", async (t) => {
  const previousLimit = process.env.PACKET_REQUEST_MAX_BYTES;
  process.env.PACKET_REQUEST_MAX_BYTES = "4000000";
  t.after(() => {
    if (previousLimit === undefined)
      delete process.env.PACKET_REQUEST_MAX_BYTES;
    else process.env.PACKET_REQUEST_MAX_BYTES = previousLimit;
  });
  const { reviewExtractedDocumentsInStages } =
    await import("../src/server/processing/staged-review");
  const sourcePayloads = await Promise.all(documents.map(compact));
  const largePages = pages.map((page, index) => ({
    ...page,
    image: `data:image/png;base64,${String(index).repeat(1_600_000)}`,
  }));
  const store = memoryStore();
  let sources = 0;
  let evidenceCalls = 0;
  let failPacket = true;
  const seenPages: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      assert.ok(Buffer.byteLength(String(init?.body)) <= 4_000_000);
      const body = JSON.parse(String(init?.body));
      const name = body.response_format.json_schema.name;
      if (name === "packet_page_evidence") {
        evidenceCalls++;
        const text = body.messages[1].content[0].text;
        const pointer = text.slice("Page pointer ".length);
        seenPages.push(pointer);
        return response({
          pages: [
            {
              pointer,
              evidence: `Original ${pointer}: Supplier Aster Metals. PO ORDER-27. Invoice number blank.`,
              readable: true,
            },
          ],
        });
      }
      const context = JSON.parse(body.messages[1].content[0].text);
      if (name === "source_document_review") {
        sources++;
        return response(sourcePayloads[context.sourcePageNumbers[0] - 1]);
      }
      assert.equal(
        body.messages
          .flatMap((message: { content: unknown }) =>
            Array.isArray(message.content) ? message.content : [],
          )
          .filter((part: { type: string }) => part.type === "image_url").length,
        0,
      );
      if (name === "packet_reconciliation")
        return response(packet(), failPacket ? "length" : "stop");
      return response({
        mismatchDecisions: context.requestedCandidates.map(
          (candidate: { mismatchId: string }) => ({
            mismatchId: candidate.mismatchId,
            status: "dismissed",
            primary: false,
            outlierDocumentIds: [],
            reason: "No independent discrepancy.",
          }),
        ),
      });
    },
  );
  const run = () =>
    reviewExtractedDocumentsInStages(documents, {
      sourcePages: largePages,
      checkpoints: store,
    });
  const deferred = await run();
  assert.equal(deferred.review.verdict, "needs_review");
  failPacket = false;
  await run();
  assert.equal(sources, 2);
  assert.equal(evidenceCalls, 2);
  assert.deepEqual(seenPages.sort(), ["p1", "p2"]);
});

function memoryStore() {
  const values = new Map<string, string>();
  return {
    values,
    read: async (key: string) => values.get(key) ?? null,
    write: async (key: string, raw: string) => {
      values.set(key, raw);
    },
  };
}
function response(payload: unknown, finish_reason = "stop") {
  return Response.json({
    choices: [{ finish_reason, message: { content: JSON.stringify(payload) } }],
  });
}

test("read-only preparation starts after source verification without changing any AI request or reviewed result", async (t) => {
  const { reviewExtractedDocumentsInStages } =
    await import("../src/server/processing/staged-review");
  const payloads = await Promise.all(documents.map(compact));
  let requests: unknown[] = [];
  let holdSource = false;
  let sourceCalls = 0,
    packetCalls = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      requests.push(body);
      const name = body.response_format.json_schema.name;
      const context = JSON.parse(body.messages[1].content[0].text);
      if (name === "source_document_review") {
        sourceCalls++;
        const index = context.sourcePageNumbers[0] - 1;
        return response(
          holdSource && index === 1
            ? { ...payloads[index], sourceVerdict: "needs_review" }
            : payloads[index],
        );
      }
      if (name === "packet_reconciliation") {
        packetCalls++;
        return response(packet());
      }
      return response({
        mismatchDecisions: context.requestedCandidates.map(
          (candidate: { mismatchId: string }) => ({
            mismatchId: candidate.mismatchId,
            status: "dismissed",
            primary: false,
            outlierDocumentIds: [],
            reason: "No source-proved difference.",
          }),
        ),
      });
    },
  );
  const baseline = await reviewExtractedDocumentsInStages(documents, {
    sourcePages: pages,
  });
  const baselineRequests = requests;
  requests = [];
  sourceCalls = 0;
  packetCalls = 0;
  let observed = 0;
  let observation: unknown;
  const optimized = await reviewExtractedDocumentsInStages(documents, {
    sourcePages: pages,
    onSourcesReviewed: (verified) => {
      observed++;
      observation = {
        sourceCalls,
        packetCalls,
        removedReference: verified[1].fields.referenceInvoiceNumber,
      };
      verified[0].fields.vendorName = "Mutation must never reach AI";
      throw new Error("Speculative SAP read is unavailable");
    },
  });
  assert.equal(observed, 1);
  assert.deepEqual(observation, {
    sourceCalls: documents.length,
    packetCalls: 0,
    removedReference: undefined,
  });
  assert.deepEqual(requests, baselineRequests);
  assert.deepEqual(optimized.documents, baseline.documents);
  assert.deepEqual(optimized.authoritativeReview, baseline.authoritativeReview);
  assert.deepEqual(optimized.pageQuality, baseline.pageQuality);
  assert.deepEqual(optimized.reviewIssues, baseline.reviewIssues);
  holdSource = true;
  observed = 0;
  const held = await reviewExtractedDocumentsInStages(documents, {
    sourcePages: pages,
    onSourcesReviewed: () => {
      observed++;
    },
  });
  assert.equal(
    observed,
    0,
    "Unverified sources must never start SAP preparation",
  );
  assert.equal(held.review.verdict, "needs_review");
});

test("whole-packet review returns a validated invoice assembly without rewriting page observations", async (t) => {
  const { reviewExtractedDocumentsInStages } =
    await import("../src/server/processing/staged-review");
  const header: CaseDoc = {
    ...documents[0],
    fields: {
      invoiceNumber: "INV-42",
      vendorName: "Aster",
      supplierGstin: "29ABCDE1234F1Z5",
      currency: "INR",
    },
    md: "Invoice INV-42. Aster. Supplier GSTIN 29ABCDE1234F1Z5. Currency INR. Line Details are in Annexure.",
  };
  const annex: CaseDoc = {
    ...documents[1],
    type: "Invoice",
    fields: { invoiceNumber: "INV-42", currency: "INR" },
    lineItems: [
      {
        description: "Advisory",
        quantity: "1",
        unit: "EA",
        rate: "100",
        lineTotal: "100",
      },
    ],
    md: "Invoice INV-42. Advisory 1 EA 100 100. Currency INR.",
  };
  const docs = [header, annex];
  const payloads = await Promise.all(docs.map(compact));
  const packetResult = {
    ...packet(),
    packetGroups: [
      {
        ...packet().packetGroups[0],
        caseSummary: {
          counterpartySource: { docId: "d1", field: "vendorName" },
          invoiceNumber: "INV-42",
          poNumber: "",
          primaryReference: "INV-42",
          packetCategory: "services",
        },
      },
    ],
    invoiceAssemblies: [
      {
        invoiceNumber: "INV-42",
        fieldSources: Object.keys(header.fields).map((field) => ({
          field,
          docId: "d1",
        })),
        documents: [
          { docId: "d1", role: "header", duplicateOfDocId: null },
          { docId: "d2", role: "billing", duplicateOfDocId: null },
        ],
        reason: "The source cover and its annexure identify invoice INV-42.",
      },
    ],
  };
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const context = JSON.parse(body.messages[1].content[0].text);
      if (body.response_format.json_schema.name === "source_document_review")
        return response(payloads[context.sourcePageNumbers[0] - 1]);
      if (body.response_format.json_schema.name === "packet_reconciliation") {
        assert.ok(
          body.response_format.json_schema.schema.required.includes(
            "invoiceAssemblies",
          ),
        );
        return response(packetResult);
      }
      return response({
        mismatchDecisions: (context.requestedCandidates ?? []).map(
          (candidate: { mismatchId: string }) => ({
            mismatchId: candidate.mismatchId,
            status: "dismissed",
            primary: false,
            outlierDocumentIds: [],
            reason: "No source discrepancy.",
          }),
        ),
      });
    },
  );
  const result = await reviewExtractedDocumentsInStages(docs, {
    sourcePages: pages,
  });
  assert.equal(result.authoritativeReview.invoiceAssemblies?.length, 1);
  assert.deepEqual(
    result.authoritativeReview.invoiceAssemblies?.[0].documents.map(
      (member) => member.docId,
    ),
    docs.map((doc) => doc.id),
  );
  assert.equal(result.documents[0].lineItems?.length ?? 0, 0);
  assert.equal(result.documents[1].lineItems?.length, 1);
  assert.equal(result.documents[0].fields.supplierGstin, "29ABCDE1234F1Z5");
  assert.equal(result.documents[1].fields.supplierGstin, undefined);
});

test("an omitted invoice table routes to scoped audit recovery, not a blank successful result", async (t) => {
  const { reviewExtractedDocumentsInStages } =
    await import("../src/server/processing/staged-review");
  const payloads = await Promise.all(documents.map(compact));
  const missingTable = {
    ...payloads[0],
    tableCoverage: {
      status: "complete",
      rows: [{ pageNumber: "p1", quote: "Steel 12 Nos" }],
      evidence: { pageNumber: "p1", quote: "Goods: Steel 12 Nos" },
    },
  };
  let repairCalls = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const name = body.response_format.json_schema.name;
      const context = JSON.parse(body.messages[1].content[0].text);
      if (name === "source_document_review")
        return response(
          context.sourcePageNumbers[0] === 1 ? missingTable : payloads[1],
        );
      if (name === "source_audit_repair") {
        repairCalls++;
        assert.match(context.validationDefect, /extraction incomplete/);
        const recovered = {
          ...missingTable,
          structureChange: {
            lineItems: [
              {
                description: "Steel",
                quantity: "12",
                unit: "Nos",
                rawText: "Steel 12 Nos",
              },
            ],
            evidence: { pageNumber: "p1", quote: "Steel 12 Nos" },
          },
        };
        return response(
          Object.fromEntries(
            body.response_format.json_schema.schema.required.map(
              (key: string) => [key, recovered[key as keyof typeof recovered]],
            ),
          ),
        );
      }
      if (name === "packet_reconciliation") return response(packet());
      return response({
        mismatchDecisions: context.requestedCandidates.map(
          (candidate: { mismatchId: string }) => ({
            mismatchId: candidate.mismatchId,
            status: "dismissed",
            primary: false,
            outlierDocumentIds: [],
            reason: "No source-proved conflict",
          }),
        ),
      });
    },
  );
  const result = await reviewExtractedDocumentsInStages(documents, {
    sourcePages: pages,
  });
  assert.equal(repairCalls, 1);
  assert.equal(result.documents[0].lineItems?.[0].quantity, "12");
  assert.equal(result.documents[0].tableCoverage?.status, "complete");
});

test("compact own-source ledger removes a category without inventing a blank invoice number", async () => {
  const { parseCompactSourceAudit } =
    await import("../src/server/processing/staged-review-contract");
  const result = parseCompactSourceAudit(
    JSON.stringify(await compact(documents[1])),
    documents[1],
    [pages[1]],
  );
  assert.equal(result.document.fields.referenceInvoiceNumber, undefined);
  assert.equal(result.document.fields.eWayBillNumber, "271948620583");
  assert.equal(result.audit.status, "corrected");
  assert.equal(result.reviewIssues.length, 0);
  assert.equal(
    parseCompactSourceAudit(
      JSON.stringify(await compact(documents[0])),
      documents[0],
      [pages[0]],
    ).document.fields.invoiceNumber,
    undefined,
  );
});

test("a semantic non-reference verdict removes an echoed candidate value", async () => {
  const { parseCompactSourceAudit } =
    await import("../src/server/processing/staged-review-contract");
  const raw = await compact(documents[1]);
  raw.references.referenceInvoiceNumber = {
    ...raw.references.referenceInvoiceNumber,
    value: "TAX INVOICE",
    valueKind: "document_type",
  };
  const result = parseCompactSourceAudit(JSON.stringify(raw), documents[1], [
    pages[1],
  ]);
  assert.equal(result.document.fields.referenceInvoiceNumber, undefined);
  assert.equal(result.audit.status, "corrected");
});

test("a wrapped newly discovered reference is proved once without conflicting omission validation", async () => {
  const { parseCompactSourceAudit } =
    await import("../src/server/processing/staged-review-contract");
  const raw = await compact(documents[0]);
  raw.references.invoiceNumber = {
    value: "INV123456",
    sourceLabel: "Invoice No",
    valueKind: "reference",
    pageNumber: "p1",
    quote: "Invoice No: INV 123456",
  };
  const result = parseCompactSourceAudit(JSON.stringify(raw), documents[0], [
    pages[0],
  ]);
  assert.equal(result.document.fields.invoiceNumber, "INV123456");
  assert.ok(
    result.audit.referenceEvidence.some(
      ({ field, value }) => field === "invoiceNumber" && value === "INV123456",
    ),
  );
  assert.equal(
    result.audit.visibleOmittedFields.some(
      ({ field }) => field === "invoiceNumber",
    ),
    false,
  );
});

test("source tasks reject omitted checks, foreign pointers, foreign pages and empty proof", async () => {
  const { parseCompactSourceAudit } =
    await import("../src/server/processing/staged-review-contract");
  const raw = await compact(documents[0]);
  const run = (payload: unknown) =>
    parseCompactSourceAudit(JSON.stringify(payload), documents[0], [pages[0]]);
  assert.throws(() => run({ ...raw, fieldChecks: [] }), /exactly one verdict/);
  assert.throws(
    () =>
      run({
        ...raw,
        pageQuality: [{ ...raw.pageQuality[0], sourceFileName: "foreign.pdf" }],
      }),
    /external source pointers/,
  );
  assert.throws(
    () =>
      run({
        ...raw,
        references: {
          referencePoNumber: {
            ...raw.references.referencePoNumber,
            pageNumber: "p2",
          },
        },
      }),
    /page|source|evidence|proof/i,
  );
  assert.throws(
    () =>
      run({
        ...raw,
        references: {
          referencePoNumber: {
            ...raw.references.referencePoNumber,
            quote: "PO:",
          },
        },
      }),
    /quote|evidence|printed|proof/i,
  );
  assert.throws(() => run({ ...raw, unknown: [] }), /task contract/);
});

test("unsafe page remains a blocking source warning, never approval-safe", async () => {
  const { parseCompactSourceAudit } =
    await import("../src/server/processing/staged-review-contract");
  const raw = await compact(documents[0]);
  const warning = {
    ...raw.pageQuality[0],
    issues: ["faint"],
    approvalSafe: false,
    confidence: "low",
  };
  const result = parseCompactSourceAudit(
    JSON.stringify({
      ...raw,
      sourceVerdict: "needs_review",
      pageQuality: [warning],
    }),
    documents[0],
    [pages[0]],
  );
  assert.equal(result.audit.status, "needs_review");
  assert.equal(result.pageQuality[0].approvalSafe, false);
  assert.throws(
    () =>
      parseCompactSourceAudit(
        JSON.stringify({
          ...raw,
          pageQuality: [{ ...warning, approvalSafe: true }],
        }),
        documents[0],
        [pages[0]],
      ),
    /approval-safe/,
  );
});

test("one paired observation adds a missed buyer name and derives its correction audit", async () => {
  const { parseCompactSourceAudit, buildSourceAuditSchema } =
    await import("../src/server/processing/staged-review-contract");
  const document: CaseDoc = {
    ...documents[0],
    type: "Weighment Slip",
    fields: { vendorName: "Aster Metals" },
  };
  const raw = await compact(document);
  raw.fieldChanges.push({
    field: "buyerName",
    value: "Foundry Purchaser",
    pageNumber: "p1",
    quote: "Buyer Foundry Purchaser",
  });
  const result = parseCompactSourceAudit(JSON.stringify(raw), document, [
    pages[0],
  ]);
  assert.equal(result.document.fields.buyerName, "Foundry Purchaser");
  assert.equal(result.audit.status, "corrected");
  assert.deepEqual(result.audit.visibleOmittedFields, [
    { field: "buyerName", value: "Foundry Purchaser" },
  ]);
  assert.equal(
    result.audit.fieldEvidence?.find((entry) => entry.field === "buyerName")
      ?.evidence.quote,
    "Buyer Foundry Purchaser",
  );
  const schema = buildSourceAuditSchema(document, [pages[0]]);
  assert.equal(Object.hasOwn(schema.properties, "visibleOmittedFields"), false);
  assert.equal(Object.hasOwn(schema.properties, "correction"), false);
  const { parseValidatedPacketReconciliation } =
    await import("../src/server/processing/pipeline");
  assert.throws(
    () =>
      parseValidatedPacketReconciliation({
        raw: "{}",
        documents: [
          {
            ...result.document,
            fields: {
              ...result.document.fields,
              buyerName: "Changed after review",
            },
          },
        ],
        documentAudits: [result.audit],
        candidateMismatches: [],
        sourcePages: [pages[0]],
      }),
    /paired-field:buyerName/,
  );
});

test("paired changes reject blank, normalized, duplicate, foreign-page and conflicting proposals", async () => {
  const { parseCompactSourceAudit } =
    await import("../src/server/processing/staged-review-contract");
  const raw = await compact(documents[0]);
  const change = {
    field: "buyerName",
    value: "New Purchaser",
    pageNumber: "p1",
    quote: "Buyer New Purchaser",
  };
  const run = (changes: unknown[], extra = {}) =>
    parseCompactSourceAudit(
      JSON.stringify({
        ...raw,
        fieldChanges: [
          ...raw.fieldChanges.filter((entry) => entry.field !== "buyerName"),
          ...changes,
        ],
        ...extra,
      }),
      documents[0],
      [pages[0]],
    );
  assert.throws(() => run([{ ...change, value: "" }]), /printed field change/);
  assert.throws(
    () => run([{ ...change, value: null }]),
    /printed field change/,
  );
  assert.throws(
    () => run([{ ...change, quote: "Buyer: NEW PURCHASER" }]),
    /buyerName.*literally/,
  );
  assert.throws(
    () => run([{ ...change, pageNumber: "p2" }]),
    /own-page pointer/,
  );
  assert.throws(() => run([change, change]), /duplicate/);
  assert.throws(
    () => run([{ ...change, field: "invoiceNumber" }]),
    /printed field change/,
  );
  // A quoted printed correction outweighs a contradictory unsupported vote.
  const contradicted = run([change], {
    fieldChecks: { vendorName: "supported", buyerName: "unsupported" },
  });
  assert.equal(contradicted.document.fields.buyerName, change.value);
});

test("support votes audit the original table while a proved replacement is authoritative", async () => {
  const { parseCompactSourceAudit } =
    await import("../src/server/processing/staged-review-contract");
  const document: CaseDoc = {
    ...documents[0],
    lineItems: [{ description: "Steel", itemCode: "Steel" }],
  };
  const raw = await compact(document);
  const payload = {
    ...raw,
    fieldChecks: { vendorName: "supported", buyerName: "unsupported" },
    lineItemChecks: { description: "supported", itemCode: "unsupported" },
    fieldChanges: raw.fieldChanges.filter(
      (entry) => entry.field !== "buyerName",
    ),
    structureChange: {
      lineItems: [{ description: "Steel" }],
      evidence: { pageNumber: "p1", quote: "Steel" },
    },
    removalEvidence: { pageNumber: "p1", quote: "Supplier Aster Metals" },
  };
  const result = parseCompactSourceAudit(JSON.stringify(payload), document, [
    pages[0],
  ]);
  assert.equal(result.document.fields.buyerName, undefined);
  assert.equal(result.document.lineItems?.[0].itemCode, undefined);
  assert.equal(result.document.lineItems?.[0].description, "Steel");
  assert.equal(result.audit.status, "corrected");
  assert.throws(
    () =>
      parseCompactSourceAudit(
        JSON.stringify({ ...payload, removalEvidence: null }),
        document,
        [pages[0]],
      ),
    /require removalEvidence/,
  );
  const replaced = parseCompactSourceAudit(
    JSON.stringify({
      ...payload,
      lineItemChecks: {
        description: "unsupported",
        itemCode: "supported",
      },
      structureChange: {
        lineItems: [{ description: "Steel", itemCode: "Steel" }],
        evidence: {
          pageNumber: "p1",
          quote: "Steel Steel",
        },
      },
    }),
    document,
    [pages[0]],
  );
  assert.equal(replaced.document.lineItems?.[0].description, "Steel");
  assert.equal(replaced.document.lineItems?.[0].itemCode, "Steel");
  assert.deepEqual(replaced.audit.unsupportedLineItemProperties, []);
});

test("a proved no-op is verified, not an unsupported missing-field finding", async () => {
  const { parseCompactSourceAudit } =
    await import("../src/server/processing/staged-review-contract");
  const raw = await compact(documents[0]);
  raw.fieldChanges = raw.fieldChanges.filter(
    (entry) => entry.field !== "buyerName",
  );
  raw.fieldChanges.push({
    field: "buyerName",
    value: "Foundry Purchaser",
    pageNumber: "p1",
    quote: "Buyer Foundry Purchaser",
  });
  const result = parseCompactSourceAudit(JSON.stringify(raw), documents[0], [
    pages[0],
  ]);
  assert.equal(result.audit.status, "verified");
  assert.deepEqual(result.audit.visibleOmittedFields, []);
});

test("one reference dictionary accepts discovered fields but rejects duplicates, unknown fields and a second ledger", async () => {
  const { parseCompactSourceAudit, buildSourceReferenceRepairSchema } =
    await import("../src/server/processing/staged-review-contract");
  const raw = await compact(documents[0]);
  const found = {
    value: "INV-28",
    sourceLabel: "Invoice Number",
    valueKind: "reference",
    pageNumber: "p1",
    quote: "Invoice Number INV-28",
  };
  raw.references.invoiceNumber = found;
  const parse = (text: string) =>
    parseCompactSourceAudit(text, documents[0], [pages[0]]);
  assert.equal(
    parse(JSON.stringify(raw)).document.fields.invoiceNumber,
    "INV-28",
  );
  const duplicate = JSON.stringify(raw).replace(
    '"invoiceNumber":',
    `"invoiceNumber":${JSON.stringify(found)},"invoiceNumber":`,
  );
  assert.throws(
    () => parse(duplicate),
    /Repeated review field references.invoiceNumber/,
  );
  assert.throws(
    () =>
      parse(
        JSON.stringify({
          ...raw,
          references: { ...raw.references, inventedNumber: found },
        }),
      ),
    /known keyed/,
  );
  assert.throws(
    () => parse(JSON.stringify({ ...raw, newReferences: [] })),
    /task contract/,
  );
  assert.throws(
    () =>
      parse(JSON.stringify({ ...raw, references: { invoiceNumber: found } })),
    /omitted original fields/,
  );
  assert.throws(
    () =>
      parse(
        JSON.stringify({
          ...raw,
          references: {
            ...raw.references,
            panNumber: { ...found, sourceLabel: "PAN", quote: "PAN INV-28" },
          },
        }),
      ),
    /for this document type/,
  );
  const { sourceAuditContext } =
    await import("../src/server/processing/staged-review-contract");
  assert.ok(
    !sourceAuditContext(documents[0], [pages[0]]).allowedReferenceFields.some(
      ({ field }) => field === "panNumber",
    ),
  );
  assert.ok(
    sourceAuditContext({ ...documents[0], type: "PAN Card" }, [
      pages[0],
    ]).allowedReferenceFields.some(({ field }) => field === "panNumber"),
  );
  const schema = buildSourceReferenceRepairSchema(documents[0], [pages[0]]);
  assert.deepEqual(Object.keys(schema.properties), ["references"]);
  assert.deepEqual(schema.required, ["references"]);
});

test("owned page pointers bind an isolated source to original page six without numeric guessing", async () => {
  const { parseCompactSourceAudit } =
    await import("../src/server/processing/staged-review-contract");
  const document: CaseDoc = { ...documents[0], sourcePageNumbers: [6] };
  const source = { ...pages[0], pageNumber: 6 };
  const raw = await compact(documents[0]);
  const result = parseCompactSourceAudit(JSON.stringify(raw), document, [
    source,
  ]);
  assert.equal(result.audit.referenceEvidence[0].pageNumber, 6);
  assert.equal(result.pageQuality[0].pageNumber, 6);
  assert.throws(
    () =>
      parseCompactSourceAudit(
        JSON.stringify({
          ...raw,
          pageQuality: [{ ...raw.pageQuality[0], pageNumber: 6 }],
        }),
        document,
        [source],
      ),
    /own-page pointer/,
  );
});

test("visual evidence may correct declared visual observations but never printed quantities", async () => {
  const { parseCompactSourceAudit } =
    await import("../src/server/processing/staged-review-contract");
  const document: CaseDoc = {
    ...documents[0],
    fields: { ...documents[0].fields, hasAuthorizedSignature: "No" },
  };
  const raw = await compact(document);
  const visual = {
    field: "hasAuthorizedSignature",
    value: "Yes",
    evidenceKind: "visual_observation",
    pageNumber: "p1",
    quote: "Blue handwritten signature visible in the authorized-signature box",
  };
  const result = parseCompactSourceAudit(
    JSON.stringify({
      ...raw,
      fieldChanges: [
        ...raw.fieldChanges.filter(
          (entry) => entry.field !== "hasAuthorizedSignature",
        ),
        visual,
      ],
    }),
    document,
    [pages[0]],
  );
  assert.equal(result.document.fields.hasAuthorizedSignature, "Yes");
  assert.equal(
    result.audit.fieldEvidence?.find(
      (entry) => entry.field === "hasAuthorizedSignature",
    )?.evidenceKind,
    "visual_observation",
  );
  assert.deepEqual(result.audit.visibleOmittedFields, []);
  assert.throws(
    () =>
      parseCompactSourceAudit(
        JSON.stringify({
          ...raw,
          fieldChanges: [{ ...visual, field: "itemQuantity", value: "12 MT" }],
        }),
        document,
        [pages[0]],
      ),
    /requires printed evidence/,
  );
});

test("every visual presence field accepts source-image evidence", async () => {
  const { parseCompactSourceAudit } =
    await import("../src/server/processing/staged-review-contract");
  const visualFields = [
    "hasAuthorizedSignature",
    "hasVendorStamp",
    "hasStoreStamp",
    "hasStoreSignature",
    "hasGateStamp",
  ] as const;

  for (const field of visualFields) {
    const document: CaseDoc = {
      ...documents[0],
      fields: { ...documents[0].fields, [field]: "No" },
    };
    const raw = await compact(document);
    const result = parseCompactSourceAudit(
      JSON.stringify({
        ...raw,
        fieldChanges: [
          ...raw.fieldChanges.filter((entry) => entry.field !== field),
          {
            field,
            value: "Yes",
            evidenceKind: "visual_observation",
            pageNumber: "p1",
            quote: `${field} is visibly present on the source page`,
          },
        ],
      }),
      document,
      [pages[0]],
    );
    assert.equal(result.document.fields[field], "Yes");
    assert.equal(
      result.audit.fieldEvidence?.find((entry) => entry.field === field)
        ?.evidenceKind,
      "visual_observation",
    );
  }
});

test("named source decisions are order-independent and accepted row pages are request-owned", async () => {
  const { parseCompactSourceAudit } =
    await import("../src/server/processing/staged-review-contract");
  const document: CaseDoc = {
    ...documents[0],
    sourcePageNumbers: [6],
    lineItems: [{ description: "Steel", quantity: "12", sourcePage: 1 }],
  };
  const raw = await compact(document);
  const source = { ...pages[0], pageNumber: 6 };
  const result = parseCompactSourceAudit(
    JSON.stringify({
      ...raw,
      fieldChecks: { buyerName: "supported", vendorName: "supported" },
    }),
    document,
    [source],
  );
  assert.equal(result.document.lineItems?.[0].sourcePage, 6);
  assert.throws(
    () =>
      parseCompactSourceAudit(
        JSON.stringify({ ...raw, fieldChecks: { vendorName: "supported" } }),
        document,
        [source],
      ),
    /Required.*buyerName/,
  );
});

test("pointer aliases preserve literal field values and reject unknown document pointers", async () => {
  const { packetPointerAliases } =
    await import("../src/server/processing/staged-review");
  const aliases = packetPointerAliases(documents);
  const encoded = aliases.encode({
    docId: "invoice",
    sourceFileName: "dispatch.pdf",
    fields: { invoiceNumber: "d1" },
    quote: "d1",
  });
  assert.deepEqual(aliases.decode(encoded), {
    docId: "invoice",
    sourceFileName: "dispatch.pdf",
    fields: { invoiceNumber: "d1" },
    quote: "d1",
  });
  assert.throws(
    () => aliases.decode({ docId: "unknown" }),
    /Unknown review source pointer/,
  );
});

test("bounded review concurrency preserves order and settles in-flight work after a failure", async () => {
  const { mapReviewTasks } =
    await import("../src/server/processing/staged-review");
  let active = 0;
  let max = 0;
  assert.deepEqual(
    await mapReviewTasks([1, 2, 3, 4], 2, async (value) => {
      active++;
      max = Math.max(max, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      return value * 2;
    }),
    [2, 4, 6, 8],
  );
  assert.equal(max, 2);
  const finished: number[] = [];
  await assert.rejects(
    () =>
      mapReviewTasks([1, 2, 3], 2, async (value) => {
        if (value === 1) throw new Error("bad stage");
        await new Promise((resolve) => setTimeout(resolve, 5));
        finished.push(value);
      }),
    /bad stage/,
  );
  assert.deepEqual(finished, [2]);
  await assert.rejects(
    () => mapReviewTasks([], 0, async (value) => value),
    /positive integer/,
  );
});

test("checkpoint reuse always revalidates; invalid responses and failed stages are never cached", async () => {
  const { cachedReviewStage } =
    await import("../src/server/processing/review-checkpoints");
  const store = memoryStore();
  let runs = 0;
  const validate = (raw: string) => {
    const value = JSON.parse(raw);
    if (value !== "verified") throw new Error("bad source");
    return value as string;
  };
  const run = async () => {
    runs++;
    return { raw: '"verified"', result: "verified" };
  };
  const options = { key: "stage", store, validate, run };
  assert.equal((await cachedReviewStage(options)).reused, false);
  assert.equal((await cachedReviewStage(options)).reused, true);
  store.values.set("stage", '"invalid"');
  assert.equal((await cachedReviewStage(options)).reused, false);
  assert.equal(runs, 2);
  await assert.rejects(
    () =>
      cachedReviewStage({
        ...options,
        key: "failed",
        run: async () => {
          throw new Error("truncated");
        },
      }),
    /truncated/,
  );
  assert.equal(store.values.has("failed"), false);
});

test("checkpoint digests bind original content, fields, settings and contract, independent of object key order", async () => {
  const { reviewCheckpointKey } =
    await import("../src/server/processing/review-checkpoints");
  const {
    EXTRACTION_CHECKPOINT_CONTRACT_VERSION,
    STAGED_REVIEW_CONTRACT_VERSION,
  } = await import("../src/server/processing/checkpoint-contract");
  const input = {
    image: "original",
    field: "actual",
    model: "Pro",
    reasoning: "2048",
  };
  const key = reviewCheckpointKey("source", input);
  assert.equal(
    key,
    reviewCheckpointKey("source", {
      reasoning: "2048",
      model: "Pro",
      field: "actual",
      image: "original",
    }),
  );
  for (const field of Object.keys(input))
    assert.notEqual(
      key,
      reviewCheckpointKey("source", { ...input, [field]: "changed" }),
    );
  assert.notEqual(key, reviewCheckpointKey("packet", input));
  assert.notEqual(
    EXTRACTION_CHECKPOINT_CONTRACT_VERSION,
    STAGED_REVIEW_CONTRACT_VERSION,
  );
  assert.notEqual(
    reviewCheckpointKey("extraction", input),
    reviewCheckpointKey("source", input),
  );
});

test("a truncated packet response completes in review and a rerun resumes verified sources", async (t) => {
  const { reviewExtractedDocumentsInStages } =
    await import("../src/server/processing/staged-review");
  const { buildInvoiceNumberRequiredIssues } =
    await import("../src/lib/invoice-approval");
  const sourcePayloads = await Promise.all(documents.map(compact));
  const store = memoryStore();
  let failPacket = true;
  let sourceCalls = 0;
  let packetCalls = 0;
  const stages: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const name = body.response_format.json_schema.name;
      if (name === "source_document_review") {
        sourceCalls++;
        assert.equal(body.max_tokens, 8192);
        const context = JSON.parse(body.messages[1].content[0].text);
        return response(sourcePayloads[context.sourcePageNumbers[0] - 1]);
      }
      if (name === "packet_reconciliation") {
        packetCalls++;
        assert.equal(body.max_tokens, 8192);
        if (packetCalls === 2)
          assert.equal(body.model, "fixture/alternate-review-model");
        return response(packet(), failPacket ? "length" : "stop");
      }
      const context = JSON.parse(body.messages[1].content[0].text);
      assert.equal(body.max_tokens, 6144);
      return response({
        mismatchDecisions: context.requestedCandidates.map(
          (candidate: { mismatchId: string }) => ({
            mismatchId: candidate.mismatchId,
            status: "dismissed",
            primary: false,
            outlierDocumentIds: [],
            reason: "No source-proved difference.",
          }),
        ),
      });
    },
  );
  const run = () =>
    reviewExtractedDocumentsInStages(documents, {
      sourcePages: pages,
      checkpoints: store,
      onReviewStage: async (_progress, stage) => {
        stages.push(stage);
      },
    });
  const deferred = await run();
  assert.equal(sourceCalls, 2);
  assert.equal(packetCalls, 2);
  assert.equal(deferred.review.verdict, "needs_review");
  assert.equal(
    deferred.reviewIssues.some(
      (issue) => issue.id === "evidence-review-workflow-packet",
    ),
    true,
  );
  assert.equal(
    deferred.authoritativeReview.verificationGroups[0].label,
    "Packet requires review",
  );
  assert.equal(
    [...store.values.keys()].filter((key) => key.startsWith("source/")).length,
    2,
  );
  assert.equal(
    [...store.values.keys()].some((key) => key.startsWith("packet/")),
    false,
  );
  failPacket = false;
  const result = await run();
  assert.equal(sourceCalls, 2);
  assert.equal(packetCalls, 3);
  assert.equal(result.review.resumedCheckpointCount, 2);
  assert.equal(result.documents[1].fields.referenceInvoiceNumber, undefined);
  assert.equal(
    result.authoritativeReview.verificationGroups[0].caseSummary
      .counterpartyName,
    "Aster Metals",
  );
  const mandatory = buildInvoiceNumberRequiredIssues({
    invoiceNumber: "",
    documents: result.documents.map((document) => ({
      id: document.id,
      documentType: document.type,
      invoiceNumber: document.fields.invoiceNumber,
    })),
    verificationGroups: result.authoritativeReview.verificationGroups,
  });
  assert.equal(mandatory.length, 1);
  assert.ok(stages.some((stage) => stage.includes("2 of 2 documents")));
});

test("an incomplete source response fails over to the configured review model without weakening validation", async (t) => {
  const previousConcurrency = process.env.PACKET_SOURCE_REVIEW_CONCURRENCY;
  process.env.PACKET_SOURCE_REVIEW_CONCURRENCY = "1";
  t.after(() => {
    if (previousConcurrency === undefined) {
      delete process.env.PACKET_SOURCE_REVIEW_CONCURRENCY;
    } else {
      process.env.PACKET_SOURCE_REVIEW_CONCURRENCY = previousConcurrency;
    }
  });
  const { reviewExtractedDocumentsInStages } =
    await import("../src/server/processing/staged-review");
  const sourcePayloads = await Promise.all(documents.map(compact));
  const firstSourceModels: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const name = body.response_format.json_schema.name;
      const context = JSON.parse(body.messages[1].content[0].text);
      if (name === "source_document_review") {
        const index = context.sourcePageNumbers[0] - 1;
        if (index === 0) {
          firstSourceModels.push(body.model);
          if (firstSourceModels.length === 1) {
            return response({ incomplete: true }, "length");
          }
        }
        return response(sourcePayloads[index]);
      }
      if (name === "packet_reconciliation") return response(packet());
      return response({
        mismatchDecisions: context.requestedCandidates.map(
          (candidate: { mismatchId: string }) => ({
            mismatchId: candidate.mismatchId,
            status: "dismissed",
            primary: false,
            outlierDocumentIds: [],
            reason: "No source-proved difference.",
          }),
        ),
      });
    },
  );
  const result = await reviewExtractedDocumentsInStages(documents, {
    sourcePages: pages,
  });
  assert.deepEqual(firstSourceModels, [
    "google/gemini-3.8-flash",
    "fixture/alternate-review-model",
  ]);
  assert.equal(result.review.sourceReviewCount, 2);
  assert.equal(result.review.authoritative, true);
});

test("a transient primary review response fails over without replaying the same provider", async (t) => {
  const previousConcurrency = process.env.PACKET_SOURCE_REVIEW_CONCURRENCY;
  process.env.PACKET_SOURCE_REVIEW_CONCURRENCY = "1";
  t.after(() => {
    if (previousConcurrency === undefined) {
      delete process.env.PACKET_SOURCE_REVIEW_CONCURRENCY;
    } else {
      process.env.PACKET_SOURCE_REVIEW_CONCURRENCY = previousConcurrency;
    }
  });
  const { reviewExtractedDocumentsInStages } =
    await import("../src/server/processing/staged-review");
  const sourcePayloads = await Promise.all(documents.map(compact));
  const firstSourceModels: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const name = body.response_format.json_schema.name;
      const context = JSON.parse(body.messages[1].content[0].text);
      if (name === "source_document_review") {
        const index = context.sourcePageNumbers[0] - 1;
        if (index === 0) {
          firstSourceModels.push(body.model);
          if (firstSourceModels.length === 1)
            return Response.json(
              { error: { message: "temporary provider limit" } },
              { status: 429 },
            );
        }
        return response(sourcePayloads[index]);
      }
      if (name === "packet_reconciliation") return response(packet());
      return response({
        mismatchDecisions: context.requestedCandidates.map(
          (candidate: { mismatchId: string }) => ({
            mismatchId: candidate.mismatchId,
            status: "dismissed",
            primary: false,
            outlierDocumentIds: [],
            reason: "No source-proved difference.",
          }),
        ),
      });
    },
  );
  await reviewExtractedDocumentsInStages(documents, { sourcePages: pages });
  assert.deepEqual(firstSourceModels, [
    "google/gemini-3.8-flash",
    "fixture/alternate-review-model",
  ]);
});

test("a primary review network failure uses the independent fallback immediately", async (t) => {
  const previousConcurrency = process.env.PACKET_SOURCE_REVIEW_CONCURRENCY;
  process.env.PACKET_SOURCE_REVIEW_CONCURRENCY = "1";
  t.after(() => {
    if (previousConcurrency === undefined) {
      delete process.env.PACKET_SOURCE_REVIEW_CONCURRENCY;
    } else {
      process.env.PACKET_SOURCE_REVIEW_CONCURRENCY = previousConcurrency;
    }
  });
  const { reviewExtractedDocumentsInStages } =
    await import("../src/server/processing/staged-review");
  const sourcePayloads = await Promise.all(documents.map(compact));
  const firstSourceModels: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const name = body.response_format.json_schema.name;
      const context = JSON.parse(body.messages[1].content[0].text);
      if (name === "source_document_review") {
        const index = context.sourcePageNumbers[0] - 1;
        if (index === 0) {
          firstSourceModels.push(body.model);
          if (firstSourceModels.length === 1)
            throw new Error("simulated network reset");
        }
        return response(sourcePayloads[index]);
      }
      if (name === "packet_reconciliation") return response(packet());
      return response({
        mismatchDecisions: context.requestedCandidates.map(
          (candidate: { mismatchId: string }) => ({
            mismatchId: candidate.mismatchId,
            status: "dismissed",
            primary: false,
            outlierDocumentIds: [],
            reason: "No source-proved difference.",
          }),
        ),
      });
    },
  );
  await reviewExtractedDocumentsInStages(documents, { sourcePages: pages });
  assert.deepEqual(firstSourceModels, [
    "google/gemini-3.8-flash",
    "fixture/alternate-review-model",
  ]);
});

test("full staged review verifies all confirmed candidates through the root-cause contract", async (t) => {
  const { reviewExtractedDocumentsInStages } =
    await import("../src/server/processing/staged-review");
  const conflictingDocuments = documents.map((document, index) => ({
    ...structuredClone(document),
    fields: {
      ...document.fields,
      vehicleNumber: index === 0 ? "TRUCK-A" : "TRUCK-B",
    },
    md: `${document.md} Vehicle: ${index === 0 ? "TRUCK-A" : "TRUCK-B"}`,
  }));
  const sourcePayloads = await Promise.all(conflictingDocuments.map(compact));
  let rootCalls = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const name = body.response_format.json_schema.name;
      const context = JSON.parse(body.messages[1].content[0].text);
      if (name === "source_document_review") {
        return response(sourcePayloads[context.sourcePageNumbers[0] - 1]);
      }
      if (name === "packet_reconciliation") return response(packet());
      if (name === "packet_mismatch_decisions") {
        return response({
          mismatchDecisions: context.requestedCandidates.map(
            (candidate: { mismatchId: string }) => ({
              mismatchId: candidate.mismatchId,
              status: "confirmed",
              primary: true,
              outlierDocumentIds: [],
              reason: "The original pages contain different values.",
            }),
          ),
        });
      }
      assert.equal(name, "packet_mismatch_root_causes");
      rootCalls++;
      return response({
        rootIssues: context.confirmedCandidates.map(
          (candidate: { mismatchId: string }, index: number) => ({
            issueId: `root-${index + 1}`,
            kind: "field_discrepancy",
            primaryMismatchId: candidate.mismatchId,
            memberMismatchIds: [candidate.mismatchId],
            outlierDocumentIds: [],
            title: "Independent source discrepancy",
            reason:
              "The printed values differ and neither source is proved unrelated.",
          }),
        ),
        dismissedMismatchIds: [],
      });
    },
  );
  const result = await reviewExtractedDocumentsInStages(conflictingDocuments, {
    sourcePages: pages,
  });
  assert.equal(rootCalls, 1);
  assert.ok(result.authoritativeReview.mismatches.length > 0);
  assert.equal(
    result.review.confirmedMismatchCount,
    result.authoritativeReview.mismatches.length,
  );
  assert.ok(
    result.authoritativeReview.mismatches.every((issue) =>
      issue.analysis?.startsWith("Authoritative root-cause review:"),
    ),
  );
});

test("packet-discovered symptoms join confirmed candidates in one final root cause", async (t) => {
  const { reviewExtractedDocumentsInStages } =
    await import("../src/server/processing/staged-review");
  const conflictingDocuments = documents.map((document, index) => ({
    ...structuredClone(document),
    fields: { ...document.fields },
    md: `${document.md} Vehicle: ${index === 0 ? "TRUCK-A" : "TRUCK-B"}. Buyer: ${index === 0 ? "Buyer Alpha" : "Buyer Beta"}.`,
  }));
  const sourcePayloads = await Promise.all(conflictingDocuments.map(compact));
  let rootCandidateFields: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const name = body.response_format.json_schema.name;
      const context = JSON.parse(body.messages[1].content[0].text);
      if (name === "source_document_review") {
        return response(sourcePayloads[context.sourcePageNumbers[0] - 1]);
      }
      if (name === "packet_reconciliation") {
        return response({
          ...packet(),
          packetIssues: [
            {
              field: "vehicleNumber",
              reason:
                "The printed vehicle identities describe different shipments.",
              evidence: [
                {
                  docId: "d1",
                  value: "TRUCK-A",
                  sourceFileName: "f1",
                  pageNumber: 1,
                  quote: "Vehicle: TRUCK-A",
                },
                {
                  docId: "d2",
                  value: "TRUCK-B",
                  sourceFileName: "f1",
                  pageNumber: 2,
                  quote: "Vehicle: TRUCK-B",
                },
              ],
            },
            {
              field: "buyerName",
              reason:
                "The printed buyer identities describe different shipments.",
              evidence: [
                {
                  docId: "d1",
                  value: "Buyer Alpha",
                  sourceFileName: "f1",
                  pageNumber: 1,
                  quote: "Buyer: Buyer Alpha",
                },
                {
                  docId: "d2",
                  value: "Buyer Beta",
                  sourceFileName: "f1",
                  pageNumber: 2,
                  quote: "Buyer: Buyer Beta",
                },
              ],
            },
          ],
        });
      }
      if (name === "packet_mismatch_decisions") {
        return response({
          mismatchDecisions: context.requestedCandidates.map(
            (candidate: { mismatchId: string }) => ({
              mismatchId: candidate.mismatchId,
              status: "dismissed",
              primary: false,
              outlierDocumentIds: [],
              reason: "No additional independent discrepancy is established.",
            }),
          ),
        });
      }
      assert.equal(name, "packet_mismatch_root_causes");
      rootCandidateFields = context.confirmedCandidates.map(
        (candidate: { field: string }) => candidate.field,
      );
      return response({
        rootIssues: [
          {
            issueId: "root-unrelated-source",
            kind: "unrelated_document",
            primaryMismatchId: context.confirmedCandidates[0].mismatchId,
            memberMismatchIds: context.confirmedCandidates.map(
              (candidate: { mismatchId: string }) => candidate.mismatchId,
            ),
            outlierDocumentIds: ["d2"],
            title: "Unrelated source document",
            reason:
              "The second document carries a different vehicle and buyer.",
          },
        ],
        dismissedMismatchIds: [],
      });
    },
  );

  const result = await reviewExtractedDocumentsInStages(conflictingDocuments, {
    sourcePages: pages,
  });
  assert.ok(rootCandidateFields.includes("vehicleNumber"));
  assert.ok(rootCandidateFields.includes("buyerName"));
  assert.equal(result.authoritativeReview.mismatches.length, 1);
  assert.equal(result.reviewIssues.length, 0);
  assert.equal(
    result.authoritativeReview.mismatches[0].field,
    "unrelatedDocument",
  );
  assert.deepEqual(
    new Set(
      result.authoritativeReview.mismatches[0].values.map(
        (entry) => entry.evidenceField,
      ),
    ),
    new Set(["vehicleNumber", "buyerName"]),
  );
});

test("an ungrounded optional packet issue is discarded without erasing the verified packet group", async (t) => {
  const { reviewExtractedDocumentsInStages } =
    await import("../src/server/processing/staged-review");
  const sourcePayloads = await Promise.all(documents.map(compact));
  let packetCalls = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const name = body.response_format.json_schema.name;
      const context = JSON.parse(body.messages[1].content[0].text);
      if (name === "source_document_review") {
        return response(sourcePayloads[context.sourcePageNumbers[0] - 1]);
      }
      if (name === "packet_reconciliation") {
        packetCalls++;
        return response({
          ...packet(),
          packetIssues: [
            {
              field: "notAConfiguredField",
              reason: "This optional proposal is outside the field contract.",
              evidence: [
                {
                  docId: "d1",
                  value: "Aster Metals",
                  sourceFileName: "f1",
                  pageNumber: 1,
                  quote: "Supplier Aster Metals",
                },
              ],
            },
          ],
        });
      }
      if (name === "packet_mismatch_decisions") {
        return response({
          mismatchDecisions: context.requestedCandidates.map(
            (candidate: { mismatchId: string }) => ({
              mismatchId: candidate.mismatchId,
              status: "dismissed",
              primary: false,
              outlierDocumentIds: [],
              reason: "No source-proved difference.",
            }),
          ),
        });
      }
      throw new Error(`Unexpected review task: ${name}`);
    },
  );

  const result = await reviewExtractedDocumentsInStages(documents, {
    sourcePages: pages,
  });
  assert.equal(packetCalls, 1);
  assert.equal(
    result.authoritativeReview.verificationGroups[0].caseSummary.poNumber,
    "ORDER-27",
  );
  assert.equal(
    result.reviewIssues.some(
      (issue) => issue.id === "evidence-review-workflow-packet",
    ),
    false,
  );
  assert.ok(
    result.review.warnings.some((warning) =>
      warning.includes("without discarding the verified packet grouping"),
    ),
  );
});

test("an invalid reference proof is repaired from the original source page without rerunning extraction", async (t) => {
  const { reviewExtractedDocumentsInStages } =
    await import("../src/server/processing/staged-review");
  const sourcePayloads = await Promise.all(documents.map(compact));
  const invalid = structuredClone(sourcePayloads[0]);
  invalid.references.referencePoNumber.quote = "PO:";
  const sourceCalls = [0, 0];
  let repairCalls = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const name = body.response_format.json_schema.name;
      const context = JSON.parse(body.messages[1].content[0].text);
      if (name === "source_document_review") {
        const index = context.sourcePageNumbers[0] - 1;
        sourceCalls[index]++;
        return response(index === 0 ? invalid : sourcePayloads[index]);
      }
      if (name === "source_reference_repair") {
        repairCalls++;
        assert.deepEqual(context.referencesToReview, ["referencePoNumber"]);
        assert.equal(Object.hasOwn(context, "originalReferenceValues"), false);
        return response({
          references: sourcePayloads[0].references,
        });
      }
      if (name === "packet_reconciliation") return response(packet());
      return response({
        mismatchDecisions: context.requestedCandidates.map(
          (candidate: { mismatchId: string }) => ({
            mismatchId: candidate.mismatchId,
            status: "dismissed",
            primary: false,
            outlierDocumentIds: [],
            reason: "No source-proved difference.",
          }),
        ),
      });
    },
  );
  const result = await reviewExtractedDocumentsInStages(documents, {
    sourcePages: pages,
  });
  assert.deepEqual(sourceCalls, [1, 1]);
  assert.equal(repairCalls, 1);
  assert.equal(result.documents[0].fields.referencePoNumber, "ORDER-27");
  assert.equal(result.review.sourceReviewCount, 2);
});

test("a non-reference correction with normalized evidence is repaired without entering the reference contract", async (t) => {
  const previousConcurrency = process.env.PACKET_SOURCE_REVIEW_CONCURRENCY;
  process.env.PACKET_SOURCE_REVIEW_CONCURRENCY = "1";
  t.after(() => {
    if (previousConcurrency === undefined) {
      delete process.env.PACKET_SOURCE_REVIEW_CONCURRENCY;
    } else {
      process.env.PACKET_SOURCE_REVIEW_CONCURRENCY = previousConcurrency;
    }
  });
  const { reviewExtractedDocumentsInStages } =
    await import("../src/server/processing/staged-review");
  const payloads = await Promise.all(documents.map(compact));
  const invalid = structuredClone(payloads[0]);
  invalid.fieldChanges = [
    ...invalid.fieldChanges,
    {
      field: "igstRate",
      value: "18.00 %",
      evidenceKind: "printed",
      pageNumber: "p1",
      quote: "IGST @ 18%",
    },
  ];
  const models: string[] = [];
  let referenceRepairCalls = 0;
  let fieldRepairCalls = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const name = body.response_format.json_schema.name;
      const context = JSON.parse(body.messages[1].content[0].text);
      if (name === "source_reference_repair") referenceRepairCalls++;
      if (name === "source_document_review") {
        const index = context.sourcePageNumbers[0] - 1;
        if (index === 0) models.push(body.model);
        return response(index === 0 ? invalid : payloads[index]);
      }
      if (name === "source_field_changes_repair") {
        fieldRepairCalls++;
        assert.ok(context.observationFieldsToRetain.includes("igstRate"));
        assert.ok(context.fieldsToRead.includes("materialValue"));
        assert.equal(context.proposedFieldChanges, undefined);
        return response({
          fieldChanges: [
            ...payloads[0].fieldChanges,
            {
              field: "igstRate",
              value: "18%",
              evidenceKind: "printed",
              pageNumber: "p1",
              quote: "IGST @ 18%",
            },
          ],
        });
      }
      if (name === "packet_reconciliation") return response(packet());
      return response({
        mismatchDecisions: context.requestedCandidates.map(
          (candidate: { mismatchId: string }) => ({
            mismatchId: candidate.mismatchId,
            status: "dismissed",
            primary: false,
            outlierDocumentIds: [],
            reason: "No source-proved difference.",
          }),
        ),
      });
    },
  );
  const result = await reviewExtractedDocumentsInStages(documents, {
    sourcePages: pages,
  });
  assert.equal(models[0], "google/gemini-3.8-flash");
  assert.deepEqual(models, ["google/gemini-3.8-flash"]);
  assert.equal(referenceRepairCalls, 0);
  assert.equal(fieldRepairCalls, 1);
  assert.equal(result.documents[0].fields.igstRate, "18%");
});

test("an inconsistent source audit is repaired from its own page without fabricating removal evidence", async (t) => {
  const previousConcurrency = process.env.PACKET_SOURCE_REVIEW_CONCURRENCY;
  process.env.PACKET_SOURCE_REVIEW_CONCURRENCY = "1";
  t.after(() => {
    if (previousConcurrency === undefined) {
      delete process.env.PACKET_SOURCE_REVIEW_CONCURRENCY;
    } else {
      process.env.PACKET_SOURCE_REVIEW_CONCURRENCY = previousConcurrency;
    }
  });
  const { reviewExtractedDocumentsInStages } =
    await import("../src/server/processing/staged-review");
  const payloads = await Promise.all(documents.map(compact));
  const invalid = structuredClone(payloads[0]);
  const unsupportedField = Object.keys(invalid.fieldChecks)[0];
  assert.ok(unsupportedField);
  invalid.fieldChecks[unsupportedField] = "unsupported";
  invalid.fieldChanges = invalid.fieldChanges.filter(
    (entry) => entry.field !== unsupportedField,
  );
  invalid.removalEvidence = null;
  const sourceCalls = [0, 0];
  let auditRepairCalls = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const name = body.response_format.json_schema.name;
      const context = JSON.parse(body.messages[1].content[0].text);
      if (name === "source_document_review") {
        const index = context.sourcePageNumbers[0] - 1;
        sourceCalls[index]++;
        return response(index === 0 ? invalid : payloads[index]);
      }
      if (name === "source_audit_repair") {
        auditRepairCalls++;
        assert.equal(
          context.validationDefect.includes("removalEvidence"),
          true,
        );
        const validAudit = payloads[0] as unknown as Record<string, unknown>;
        return response(
          Object.fromEntries(
            [
              "fieldChanges",
              "supplyNature",
              "sourceVerdict",
              "fieldChecks",
              "lineItemChecks",
              "logisticsRows",
              "tableCoverage",
              "removalEvidence",
              "structureChange",
              "pageQuality",
              "reviewIssues",
              "reason",
            ].map((key) => [key, validAudit[key]]),
          ),
        );
      }
      if (name === "packet_reconciliation") return response(packet());
      return response({
        mismatchDecisions: context.requestedCandidates.map(
          (candidate: { mismatchId: string }) => ({
            mismatchId: candidate.mismatchId,
            status: "dismissed",
            primary: false,
            outlierDocumentIds: [],
            reason: "No source-proved difference.",
          }),
        ),
      });
    },
  );
  const result = await reviewExtractedDocumentsInStages(documents, {
    sourcePages: pages,
  });
  assert.deepEqual(sourceCalls, [1, 1]);
  assert.equal(auditRepairCalls, 1);
  assert.equal(
    result.documents[0].fields[unsupportedField as keyof CaseDoc["fields"]],
    documents[0].fields[unsupportedField as keyof CaseDoc["fields"]],
  );
});

test("an unrepairable source contract preserves extraction and completes with review blocked", async (t) => {
  const previousConcurrency = process.env.PACKET_SOURCE_REVIEW_CONCURRENCY;
  process.env.PACKET_SOURCE_REVIEW_CONCURRENCY = "1";
  t.after(() => {
    if (previousConcurrency === undefined) {
      delete process.env.PACKET_SOURCE_REVIEW_CONCURRENCY;
    } else {
      process.env.PACKET_SOURCE_REVIEW_CONCURRENCY = previousConcurrency;
    }
  });
  const { reviewExtractedDocumentsInStages } =
    await import("../src/server/processing/staged-review");
  const payloads = await Promise.all(documents.map(compact));
  const invalid = structuredClone(payloads[0]);
  const unsupportedField = Object.keys(invalid.fieldChecks)[0];
  assert.ok(unsupportedField);
  invalid.fieldChecks[unsupportedField] = "unsupported";
  invalid.fieldChanges = invalid.fieldChanges.filter(
    (entry) => entry.field !== unsupportedField,
  );
  invalid.removalEvidence = null;
  const invalidAudit = Object.fromEntries(
    [
      "fieldChanges",
      "sourceVerdict",
      "fieldChecks",
      "lineItemChecks",
      "logisticsRows",
      "tableCoverage",
      "removalEvidence",
      "structureChange",
      "pageQuality",
      "reviewIssues",
      "reason",
    ].map((key) => [key, (invalid as unknown as Record<string, unknown>)[key]]),
  );
  let auditRepairCalls = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const name = body.response_format.json_schema.name;
      const context = JSON.parse(body.messages[1].content[0].text);
      if (name === "source_document_review") {
        const index = context.sourcePageNumbers[0] - 1;
        return response(index === 0 ? invalid : payloads[index]);
      }
      if (name === "source_audit_repair") {
        auditRepairCalls++;
        return response(invalidAudit);
      }
      if (name === "packet_reconciliation") return response(packet());
      return response({
        mismatchDecisions: context.requestedCandidates.map(
          (candidate: { mismatchId: string }) => ({
            mismatchId: candidate.mismatchId,
            status: "dismissed",
            primary: false,
            outlierDocumentIds: [],
            reason: "No source-proved difference.",
          }),
        ),
      });
    },
  );
  const result = await reviewExtractedDocumentsInStages(documents, {
    sourcePages: pages,
  });
  assert.equal(auditRepairCalls, 2);
  assert.equal(result.review.verdict, "needs_review");
  assert.equal(result.review.documentAudits?.[0].status, "needs_review");
  assert.equal(
    result.documents[0].fields[unsupportedField as keyof CaseDoc["fields"]],
    documents[0].fields[unsupportedField as keyof CaseDoc["fields"]],
  );
  assert.equal(
    result.reviewIssues.some(
      (issue) => issue.field === "extractionVerification",
    ),
    true,
  );
});

test("unrepairable mismatch decisions complete with an approval-blocking workflow issue", async (t) => {
  const { reviewExtractedDocumentsInStages } =
    await import("../src/server/processing/staged-review");
  const payloads = await Promise.all(documents.map(compact));
  let decisionCalls = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const name = body.response_format.json_schema.name;
      const context = JSON.parse(body.messages[1].content[0].text);
      if (name === "source_document_review") {
        return response(payloads[context.sourcePageNumbers[0] - 1]);
      }
      if (name === "packet_reconciliation") return response(packet());
      if (name === "packet_mismatch_decisions") {
        decisionCalls++;
        return response({ mismatchDecisions: [] });
      }
      throw new Error(`Unexpected review operation ${name}`);
    },
  );
  const result = await reviewExtractedDocumentsInStages(documents, {
    sourcePages: pages,
  });
  assert.equal(decisionCalls, 2);
  assert.equal(result.review.verdict, "needs_review");
  assert.equal(
    result.reviewIssues.some(
      (issue) => issue.id === "evidence-review-workflow-decisions",
    ),
    true,
  );
  assert.equal(result.authoritativeReview.mismatches.length, 0);
});

test("unrepairable root-cause consolidation retains verified mismatches for review", async (t) => {
  const { reviewExtractedDocumentsInStages } =
    await import("../src/server/processing/staged-review");
  const payloads = await Promise.all(documents.map(compact));
  let rootCalls = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const name = body.response_format.json_schema.name;
      const context = JSON.parse(body.messages[1].content[0].text);
      if (name === "source_document_review") {
        return response(payloads[context.sourcePageNumbers[0] - 1]);
      }
      if (name === "packet_reconciliation") return response(packet());
      if (name === "packet_mismatch_decisions") {
        return response({
          mismatchDecisions: context.requestedCandidates.map(
            (candidate: { mismatchId: string }) => ({
              mismatchId: candidate.mismatchId,
              status: "confirmed",
              primary: false,
              outlierDocumentIds: [],
              reason: "The printed source values differ.",
            }),
          ),
        });
      }
      if (name === "packet_mismatch_root_causes") {
        rootCalls++;
        return response({});
      }
      throw new Error(`Unexpected review operation ${name}`);
    },
  );
  const result = await reviewExtractedDocumentsInStages(documents, {
    sourcePages: pages,
  });
  assert.equal(rootCalls, 2);
  assert.equal(result.review.verdict, "needs_review");
  assert.equal(
    result.reviewIssues.some(
      (issue) => issue.id === "evidence-review-workflow-root-causes",
    ),
    true,
  );
  assert.equal(result.authoritativeReview.mismatches.length > 0, true);
});

test("targeted packet contradiction rechecks only the affected source", async (t) => {
  const { reviewExtractedDocumentsInStages } =
    await import("../src/server/processing/staged-review");
  const payloads = await Promise.all(documents.map(compact));
  const calls = [0, 0];
  let packetCalls = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const name = body.response_format.json_schema.name;
      const context = JSON.parse(body.messages[1].content[0].text);
      if (name === "source_document_review") {
        const index = context.sourcePageNumbers[0] - 1;
        calls[index]++;
        return response(payloads[index]);
      }
      if (name === "packet_reconciliation") {
        packetCalls++;
        const payload = packet();
        if (packetCalls === 1)
          payload.sourceRecheckRequests = [
            { docId: "d2", reason: "Recheck the source category's label." },
          ];
        return response(payload);
      }
      return response({
        mismatchDecisions: context.requestedCandidates.map(
          (candidate: { mismatchId: string }) => ({
            mismatchId: candidate.mismatchId,
            status: "dismissed",
            primary: false,
            outlierDocumentIds: [],
            reason: "Equivalent source values.",
          }),
        ),
      });
    },
  );
  await reviewExtractedDocumentsInStages(documents, { sourcePages: pages });
  assert.deepEqual(calls, [1, 2]);
  assert.equal(packetCalls, 2);
});

for (const referenceRepairable of [true, false]) {
  test(`duplicate reference responses ${referenceRepairable ? "are repaired from their original page" : "stay blocked after bounded repair attempts"}`, async (t) => {
    const { reviewExtractedDocumentsInStages } =
      await import("../src/server/processing/staged-review");
    const doc = {
      ...documents[0],
      fields: { ...documents[0].fields, panNumber: "ABCDE1234F" },
    };
    const good = await compact(doc);
    good.references.panNumber = {
      value: "ABCDE1234F",
      sourceLabel: "PAN",
      valueKind: "reference",
      pageNumber: "p1",
      quote: "PAN: ABCDE1234F",
    };
    const wrong = JSON.stringify(good).replace(
      '"panNumber":',
      `"panNumber":${JSON.stringify({ ...good.references.panNumber, value: "CONFLICTING-PAN" })},"panNumber":`,
    );
    const other = await compact(documents[1]);
    let referenceRepairs = 0;
    t.mock.method(
      globalThis,
      "fetch",
      async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        const name = body.response_format.json_schema.name;
        const context = JSON.parse(body.messages[1].content[0].text);
        if (name === "source_document_review")
          return context.sourcePageNumbers[0] === 1
            ? Response.json({
                choices: [
                  { finish_reason: "stop", message: { content: wrong } },
                ],
              })
            : response(other);
        if (name === "source_reference_repair") {
          referenceRepairs++;
          if (referenceRepairable)
            return response({ references: good.references });
          const rejected = JSON.stringify({
            references: good.references,
          }).replace(
            '"panNumber":',
            `"panNumber":${JSON.stringify({ ...good.references.panNumber, value: "CONFLICTING-PAN" })},"panNumber":`,
          );
          return Response.json({
            choices: [
              { finish_reason: "stop", message: { content: rejected } },
            ],
          });
        }
        if (name === "packet_reconciliation") return response(packet());
        assert.notEqual(name, "source_audit_repair");
        return response({
          mismatchDecisions: context.requestedCandidates.map(
            (c: { mismatchId: string }) => ({
              mismatchId: c.mismatchId,
              status: "dismissed",
              primary: false,
              outlierDocumentIds: [],
              reason: "No source discrepancy.",
            }),
          ),
        });
      },
    );
    const result = await reviewExtractedDocumentsInStages([doc, documents[1]], {
      sourcePages: pages,
    });
    assert.equal(referenceRepairs, referenceRepairable ? 1 : 2);
    assert.equal(result.documents[0].fields.panNumber, "ABCDE1234F");
    if (referenceRepairable)
      assert.notEqual(result.review.documentAudits?.[0].status, "needs_review");
    else {
      assert.equal(result.review.documentAudits?.[0].status, "needs_review");
      assert.equal(result.documents[0].tableCoverage?.status, "unverified");
      assert.equal(
        result.pageQuality.find((page) => page.pageNumber === 1)?.approvalSafe,
        false,
      );
      assert.ok(
        result.reviewIssues.some(
          (issue) => issue.field === "extractionVerification",
        ),
      );
    }
  });
}

for (const repairable of [true, false]) {
  test(`conflicting invoice classifications ${repairable ? "are repaired from source" : "remain safely blocked when unresolved"}`, async (t) => {
    const { reviewExtractedDocumentsInStages } =
      await import("../src/server/processing/staged-review");
    const header: CaseDoc = {
      ...documents[0],
      fields: { invoiceNumber: "INV-42", vendorName: "Aster", currency: "INR" },
      md: "Programme overview. Line Details are in Annexure.",
    };
    const annex: CaseDoc = {
      ...documents[1],
      type: "Invoice",
      fields: { invoiceNumber: "INV-42", currency: "INR" },
      lineItems: [
        {
          description: "Steel bars",
          quantity: "1",
          unit: "MT",
          rate: "100",
          lineTotal: "100",
        },
      ],
      md: "Steel bars 1 MT 100 100",
    };
    const sources = await Promise.all([header, annex].map(compact));
    const sourceCalls = [0, 0];
    let packetCalls = 0;
    const plan = {
      invoiceNumber: "INV-42",
      fieldSources: Object.keys(header.fields).map((field) => ({
        field,
        docId: "d1",
      })),
      documents: [
        { docId: "d1", role: "header", duplicateOfDocId: null },
        { docId: "d2", role: "billing", duplicateOfDocId: null },
      ],
      reason: "Explicit cover and billed annexure for INV-42.",
    };
    t.mock.method(
      globalThis,
      "fetch",
      async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        const name = body.response_format.json_schema.name;
        const context = JSON.parse(body.messages[1].content[0].text);
        if (name === "source_document_review") {
          const index = context.sourcePageNumbers[0] - 1;
          sourceCalls[index]++;
          const kind =
            index === 1
              ? "goods"
              : context.recheckReason && repairable
                ? "unknown"
                : "services";
          return response({
            ...sources[index],
            supplyNature: {
              kind,
              evidence:
                kind === "unknown"
                  ? []
                  : [
                      {
                        pageNumber: "p1",
                        quote:
                          index === 0 ? "Programme overview" : "Steel bars",
                      },
                    ],
            },
          });
        }
        if (name === "packet_reconciliation") {
          packetCalls++;
          return response({
            ...packet(),
            invoiceAssemblies: [plan],
            packetGroups: [
              {
                ...packet().packetGroups[0],
                caseSummary: {
                  counterpartySource: { docId: "d1", field: "vendorName" },
                  invoiceNumber: "INV-42",
                  poNumber: "",
                  primaryReference: "INV-42",
                  packetCategory: "goods",
                },
              },
            ],
          });
        }
        return response({
          mismatchDecisions: context.requestedCandidates.map(
            (c: { mismatchId: string }) => ({
              mismatchId: c.mismatchId,
              status: "dismissed",
              primary: false,
              outlierDocumentIds: [],
              reason: "No source discrepancy.",
            }),
          ),
        });
      },
    );
    const result = await reviewExtractedDocumentsInStages([header, annex], {
      sourcePages: pages,
    });
    assert.deepEqual(sourceCalls, [2, 2]);
    assert.equal(packetCalls, 2);
    assert.equal(result.documents[1].supplyNature?.kind, "goods");
    assert.equal(
      result.authoritativeReview.invoiceAssemblies?.length,
      repairable ? 1 : 0,
    );
    assert.equal(
      result.reviewIssues.some(
        (issue) => issue.id === "evidence-review-workflow-packet",
      ),
      !repairable,
    );
    if (!repairable) assert.equal(result.review.verdict, "needs_review");
  });
}

for (const repairable of [true, false]) {
  test(`duplicate-copy row and GST conflicts ${repairable ? "recover from their own source pages" : "stay blocked after bounded source rechecks"}`, async (t) => {
    const { reviewExtractedDocumentsInStages } =
      await import("../src/server/processing/staged-review");
    const original: CaseDoc = {
      ...documents[0],
      fields: {
        invoiceNumber: "INV-42",
        vendorName: "Aster",
        supplierGstin: "29ABCDE1234F1Z5",
        currency: "INR",
      },
      lineItems: [
        {
          description: "Steel bars",
          quantity: "2",
          unit: "MT",
          rate: "100",
          lineTotal: "200",
          sourcePage: 1,
        },
      ],
      md: "Invoice INV-42. Supplier Aster GSTIN 29ABCDE1234F1Z5. Steel bars 2 MT 100 200 INR.",
    };
    const copy: CaseDoc = {
      ...original,
      id: documents[1].id,
      sourcePageNumbers: [2],
      fields: { ...original.fields, supplierGstin: "29ZZZZZ1234F1Z5" },
      lineItems: [{ ...original.lineItems![0], quantity: "3", sourcePage: 2 }],
    };
    const correctedCopy: CaseDoc = {
      ...copy,
      fields: { ...original.fields },
      lineItems: [{ ...original.lineItems![0], sourcePage: 2 }],
    };
    const audits = await Promise.all(
      [original, copy, correctedCopy].map(compact),
    );
    const calls = [0, 0];
    let packetCalls = 0;
    const checkpoints = new Map<string, string>();
    t.mock.method(
      globalThis,
      "fetch",
      async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        const name = body.response_format.json_schema.name;
        const context = JSON.parse(body.messages[1].content[0].text);
        if (name === "source_document_review") {
          const index = context.sourcePageNumbers[0] - 1;
          calls[index]++;
          if (context.recheckReason) {
            assert.match(context.recheckReason, /conflicting supplierGstin/);
            assert.match(
              context.recheckReason,
              /duplicate.*billing table exactly/,
            );
            const images = body.messages[1].content.filter(
              (v: { type: string }) => v.type === "image_url",
            );
            assert.equal(images.length, 1);
            assert.equal(images[0].image_url.url, pages[index].image);
          }
          return response(
            audits[
              index === 1 && context.recheckReason && repairable ? 2 : index
            ],
          );
        }
        if (name === "packet_reconciliation") {
          packetCalls++;
          return response({
            ...packet(),
            invoiceAssemblies: [
              {
                invoiceNumber: "INV-42",
                reason:
                  "Original and duplicate tax-invoice copy verified against their printed tables.",
                fieldSources: Object.keys(original.fields).map((field) => ({
                  field,
                  docId: "d1",
                })),
                documents: [
                  { docId: "d1", role: "billing", duplicateOfDocId: null },
                  { docId: "d2", role: "duplicate", duplicateOfDocId: "d1" },
                ],
              },
            ],
            packetGroups: [
              {
                ...packet().packetGroups[0],
                caseSummary: {
                  counterpartySource: { docId: "d1", field: "vendorName" },
                  invoiceNumber: "INV-42",
                  poNumber: "",
                  primaryReference: "INV-42",
                  packetCategory: "goods",
                },
              },
            ],
          });
        }
        return response({
          mismatchDecisions: context.requestedCandidates.map(
            (c: { mismatchId: string }) => ({
              mismatchId: c.mismatchId,
              status: "dismissed",
              primary: false,
              outlierDocumentIds: [],
              reason: "No source discrepancy.",
            }),
          ),
        });
      },
    );
    const result = await reviewExtractedDocumentsInStages([original, copy], {
      sourcePages: pages,
      checkpoints: {
        read: async (key) => checkpoints.get(key) ?? null,
        write: async (key, raw) => {
          checkpoints.set(key, raw);
        },
      },
    });
    assert.deepEqual(calls, [2, 2]);
    assert.equal(packetCalls, 2);
    assert.equal(
      result.authoritativeReview.invoiceAssemblies?.length,
      repairable ? 1 : 0,
    );
    assert.equal(
      result.reviewIssues.some(
        (issue) => issue.id === "evidence-review-workflow-packet",
      ),
      !repairable,
    );
    assert.equal(
      [...checkpoints.keys()].filter((key) => key.startsWith("packet/")).length,
      repairable ? 1 : 0,
    );
    assert.equal(
      result.documents[1].fields.supplierGstin,
      repairable ? "29ABCDE1234F1Z5" : "29ZZZZZ1234F1Z5",
    );
    assert.equal(
      result.documents[1].lineItems?.[0].quantity,
      repairable ? "2" : "3",
    );
    if (!repairable) assert.equal(result.review.verdict, "needs_review");
  });
}

test("corrupt extraction snapshots cannot bypass source-page provenance", async () => {
  const { loadOrExtractCase, parseExtractionCheckpoint } =
    await import("../src/server/processing/extraction-checkpoint");
  const snapshot = {
    documents,
    reviewPages: pages,
    mismatches: [],
    verificationGroups: [],
    summary: {},
    comparisonOptions: {},
    fieldConfiguration: {},
    analysisMode: "standard",
  };
  assert.equal(
    parseExtractionCheckpoint(JSON.stringify(snapshot)).documents.length,
    2,
  );
  assert.throws(
    () =>
      parseExtractionCheckpoint(
        JSON.stringify({ ...snapshot, reviewPages: [pages[0]] }),
      ),
    /missing/,
  );
  assert.throws(
    () =>
      parseExtractionCheckpoint(
        JSON.stringify({ ...snapshot, reviewPages: [pages[0], pages[0]] }),
      ),
    /Duplicate/,
  );
  assert.throws(
    () =>
      parseExtractionCheckpoint(JSON.stringify({ ...snapshot, documents: [] })),
    /structure/,
  );
  const store = memoryStore();
  const key = "extraction/test";
  const valid = parseExtractionCheckpoint(JSON.stringify(snapshot));
  const corrupt = { ...valid, reviewPages: valid.reviewPages.slice(0, 1) };
  await store.write(key, JSON.stringify(corrupt));
  await assert.rejects(
    () => loadOrExtractCase({ key, store, extract: async () => corrupt }),
    /missing/,
  );
  assert.equal(await store.read(key), JSON.stringify(corrupt));
  const fresh = await loadOrExtractCase({
    key,
    store,
    extract: async () => valid,
  });
  assert.equal(fresh.reused, false);
  const restored = await loadOrExtractCase({
    key,
    store,
    extract: async () => assert.fail("valid checkpoint should be reused"),
  });
  assert.equal(restored.reused, true);
  assert.deepEqual(restored.result, fresh.result);
});

test("26 proposals are partitioned without omissions and each bounded decision set must be complete", async () => {
  const { validateMismatchDecisionBatch } =
    await import("../src/server/processing/pipeline");
  const { buildMismatchReviewBatches } =
    await import("../src/server/processing/staged-review");
  const candidates = Array.from({ length: 26 }, (_, index) => ({
    id: `proposal-${index}`,
    field: "itemQuantity",
    values: [
      { docId: "invoice", value: "25" },
      { docId: "eway", value: "23" },
    ],
    analysis: "Untrusted quantity proposal; original sources decide.",
  }));
  const batches = buildMismatchReviewBatches(candidates, 12);
  assert.deepEqual(
    batches.map((batch) => batch.candidates.length),
    [12, 12, 2],
  );
  assert.deepEqual(
    batches.map((batch) => batch.offset),
    [0, 12, 24],
  );
  assert.deepEqual(
    batches.flatMap((batch) => batch.candidates),
    candidates,
  );
  for (const batch of batches) {
    const decisions = batch.candidates.map((_, index) => ({
      mismatchId: `mismatch-${index + 1}`,
      status: "dismissed",
      primary: false,
      outlierDocumentIds: [],
      reason: "No source-proved difference.",
    }));
    assert.equal(
      validateMismatchDecisionBatch(decisions, batch.candidates).dismissedCount,
      batch.candidates.length,
    );
    assert.throws(
      () => validateMismatchDecisionBatch(decisions.slice(1), batch.candidates),
      /every candidate/,
    );
  }
  assert.throws(
    () => buildMismatchReviewBatches(candidates, 0),
    /positive integer/,
  );
});

test("a run cannot cache a declared result when its raw response fails validation", async () => {
  const { cachedReviewStage } =
    await import("../src/server/processing/review-checkpoints");
  const store = memoryStore();
  await assert.rejects(() =>
    cachedReviewStage({
      key: "invalid-run",
      store,
      validate: (raw) => JSON.parse(raw),
      run: async () => ({ raw: "truncated-json", result: "claimed-verified" }),
    }),
  );
  assert.equal(store.values.size, 0);
});

for (const restoreDiscovery of [true, false]) {
  test(`reference repair ${restoreDiscovery ? "rechecks earlier discoveries instead of silently dropping them" : "stays unverified when a discovered reference is omitted by every retry"}`, async (t) => {
    const { reviewOneSource } =
      await import("../src/server/processing/staged-review");
    const doc: CaseDoc = {
      ...documents[0],
      fields: { vendorName: "Aster Metals", eWayBillNumber: "100200300400" },
    };
    const good = await compact(doc);
    good.references.irnNumber = {
      value: "PRINTED-IRN-45",
      sourceLabel: "IRN",
      valueKind: "reference",
      pageNumber: "p1",
      quote: "IRN: PRINTED-IRN-45",
    };
    const initial = {
      ...good,
      references: {
        ...good.references,
        eWayBillNumber: {
          ...good.references.eWayBillNumber,
          quote: "Way Bill No: unreadable",
        },
      },
    };
    let repairs = 0;
    t.mock.method(
      globalThis,
      "fetch",
      async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        const name = body.response_format.json_schema.name;
        if (name === "source_document_review") return response(initial);
        assert.equal(name, "source_reference_repair");
        const context = JSON.parse(body.messages[1].content[0].text);
        assert.ok(context.referencesToReview.includes("irnNumber"));
        repairs++;
        if (restoreDiscovery && repairs === 2)
          return response({ references: good.references });
        return response({
          references: { eWayBillNumber: good.references.eWayBillNumber },
        });
      },
    );
    const reviewed = await reviewOneSource({
      document: doc,
      pages: [pages[0]],
    });
    assert.equal(repairs, 2);
    if (restoreDiscovery) {
      assert.equal(reviewed.result.document.fields.irnNumber, "PRINTED-IRN-45");
      assert.notEqual(reviewed.result.audit.status, "needs_review");
    } else {
      assert.equal(reviewed.result.audit.status, "needs_review");
      assert.equal(
        reviewed.result.document.tableCoverage?.status,
        "unverified",
      );
    }
  });
}
