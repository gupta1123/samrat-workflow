import { draftSelectionsComplete } from "../src/lib/sap-draft-fields";
import { selectedWeights } from "../src/server/sap/kata-weights";
import { mapReceiptLines } from "../src/server/sap/match-mapping";
import type { PlannedPayload } from "../src/lib/sap-match/types";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildDraftHeaderFields,
  draftWeightTonnes,
  DRAFT_FIELD_NAMES,
} from "../src/server/sap/draft-fields";
import type { MatchInvoice } from "../src/lib/sap-match/types";

const metadata = DRAFT_FIELD_NAMES.map((Name) => ({
  Name,
  TableName: "OPCH",
  Type: Name === "TATAINVDT" ? "db_Date" : "db_Alpha",
  EditSize: 100,
  ValidValuesMD:
    Name === "TRSPRT"
      ? [{ Value: "JAYABHERI LOGISTICS", Description: "Jayabheri Logistics" }]
      : Name === "MTRFORM"
        ? [
            { Value: "ST", Description: "ST" },
            { Value: "BT", Description: "BENT" },
          ]
        : [],
}));
const invoice = {
  invoiceNumber: "00123-A",
  invoiceDate: "2026-09-29",
  lines: [
    { index: 0, quantity: 2.5, unit: "MT", rate: 1000 },
    { index: 1, quantity: 1.5, unit: "MT", rate: 1200 },
  ],
} as MatchInvoice;
const documents = [
  {
    document_type: "Tax Invoice",
    extracted_fields: {
      invoiceNumber: "00123-A",
      documentDate: "29 Sep 2026",
      netWeight: "4 MT",
      materialForm: "BENT",
      transporterName: "Jayabheri Logistics",
    },
  },
  {
    document_type: "Weighment Slip",
    extracted_fields: {
      referenceInvoiceNumber: "00123-A",
      weighbridgeName: "Samrat Irons Pvt Ltd",
      netWeight: "3980kg",
    },
  },
];
const build = (
  overrides: Partial<Parameters<typeof buildDraftHeaderFields>[0]> = {},
) =>
  buildDraftHeaderFields({
    invoice,
    documents,
    metadata,
    service: false,
    ...overrides,
  });

test("the seven confirmed fields use their own PDF sources and SAP data types", () => {
  const { values, preview } = build();
  assert.deepEqual(values, {
    U_TATAINV: "00123-A",
    U_TATAINVDT: "2026-09-29",
    U_TRSPRT: "JAYABHERI LOGISTICS",
    U_MTRFORM: "BT",
    U_TATKTW: "4",
    U_SAMKTW: "3.98",
    U_TOTQTY: "4",
  });
  assert.equal(
    preview.fields.find((field) => field.key === "U_SAMKTW")?.source,
    "Samrat slip",
  );
});

test("another invoice's carrier and weight cannot contaminate the draft", () => {
  const result = build({
    documents: [
      ...documents,
      {
        document_type: "Tax Invoice",
        extracted_fields: {
          invoiceNumber: "OTHER",
          documentDate: "2026-09-29",
          netWeight: "80 MT",
          transporterName: "OTHER TRANSPORT",
        },
      },
      {
        document_type: "Weighment Slip",
        extracted_fields: {
          referenceInvoiceNumber: "OTHER",
          netWeight: "80000kg",
        },
      },
      {
        document_type: "Weighment Slip",
        extracted_fields: { netWeight: "80000kg" },
      },
    ],
  });
  assert.equal(result.values.U_SAMKTW, "3.98");
  assert.equal(result.values.U_TATKTW, "4");
  assert.equal(result.values.U_TRSPRT, "JAYABHERI LOGISTICS");
});

test("missing weights stay blank, invalid carriers need an explicit valid SAP choice", () => {
  const missing = [
    {
      document_type: "Invoice",
      extracted_fields: {
        invoiceNumber: "00123-A",
        documentDate: "2026-09-29",
        transporterName: "Fictional Carrier",
      },
    },
  ];
  const result = build({ documents: missing });
  assert.equal(result.values.U_TATKTW, null);
  assert.equal(result.values.U_SAMKTW, null);
  assert.equal(result.preview.transporter.selectedValue, "");
  assert.equal(result.preview.materialForm.selectedValue, "ST");
  assert.match(result.preview.warnings[0], /Fictional Carrier/);
  assert.throws(
    () =>
      build({ documents: missing, choices: { transporter: "UNCONFIGURED" } }),
    /not allowed/,
  );
  const chosen = build({
    documents: missing,
    choices: { transporter: "JAYABHERI LOGISTICS", materialForm: "ST" },
  });
  assert.equal(chosen.values.U_TRSPRT, "JAYABHERI LOGISTICS");
  assert.equal(chosen.values.U_MTRFORM, "ST");
  assert.equal(
    chosen.preview.fields.find((field) => field.key === "U_TRSPRT")?.source,
    "Selected for this draft",
  );
});

test("weight units, conflicting weighments and mixed invoice units are not guessed", () => {
  assert.equal(draftWeightTonnes("41,470kg"), 41.47);
  assert.equal(draftWeightTonnes("41.47 MTS"), 41.47);
  assert.equal(draftWeightTonnes("41470"), null);
  assert.equal(draftWeightTonnes("5 lb"), null);
  const result = build({
    documents: [
      ...documents,
      {
        document_type: "Weighment Slip",
        extracted_fields: {
          referenceInvoiceNumber: "00123-A",
          weighbridgeName: "Samrat Irons Pvt Ltd",
          netWeight: "7 MT",
        },
      },
    ],
    invoice: {
      ...invoice,
      lines: [...invoice.lines, { ...invoice.lines[0], index: 2, unit: "PCS" }],
    },
  });
  assert.equal(result.values.U_SAMKTW, null);
  assert.equal(result.values.U_TOTQTY, null);
  assert.equal(result.preview.warnings.length, 2);
});

test("missing or duplicate metadata and conflicting invoice dates prevent draft preparation", () => {
  assert.throws(() => build({ metadata: metadata.slice(1) }), /one TATAINV/);
  assert.throws(
    () => build({ metadata: [...metadata, metadata[0]] }),
    /one TATAINV/,
  );
  assert.throws(
    () =>
      build({
        documents: [
          ...documents,
          {
            document_type: "Tax Invoice",
            extracted_fields: {
              invoiceNumber: "00123-A",
              documentDate: "2026-09-30",
            },
          },
        ],
      }),
    /date is missing or conflicting/,
  );
  assert.throws(
    () =>
      build({ metadata: metadata.map((field) => ({ ...field, EditSize: 2 })) }),
    /character limit/,
  );
});

test("material drafts use only named forms, then default to editable Straight", () => {
  const blank = [
    {
      document_type: "Invoice",
      extracted_fields: {
        invoiceNumber: invoice.invoiceNumber,
        documentDate: invoice.invoiceDate,
      },
    },
  ];
  const withDescription = (description: string) => ({
    ...invoice,
    lines: [{ ...invoice.lines[0], description }],
  });
  for (const description of ["TMT 6 mm", "IS 14268:2022 OILED", "8mm 10-12m"]) {
    const draft = build({
      documents: blank,
      invoice: withDescription(description),
    });
    assert.equal(draft.values.U_MTRFORM, "ST");
    assert.match(
      draft.preview.fields.find((f) => f.key === "U_MTRFORM")!.source,
      /Default/,
    );
  }
  assert.equal(
    build({ documents: blank, choices: { materialForm: "BT" } }).values
      .U_MTRFORM,
    "BT",
  );
  assert.equal(
    build({ documents: blank, service: true }).preview.materialForm
      .selectedValue,
    "",
  );
  assert.equal(
    build({ documents: blank, invoice: withDescription("8mm BENT") }).values
      .U_MTRFORM,
    "BT",
  );
  assert.equal(
    build({
      documents: blank,
      invoice: withDescription("8mm BENT"),
      choices: { materialForm: "ST" },
    }).values.U_MTRFORM,
    "ST",
  );
  assert.equal(
    build({ documents: blank, invoice: withDescription("8mm COIL") }).values
      .U_MTRFORM,
    null,
  );
  assert.equal(
    build({ invoice: withDescription("Straight") }).values.U_MTRFORM,
    null,
  );
  const choices = metadata.map((m) =>
    m.Name === "MTRFORM"
      ? { ...m, ValidValuesMD: [{ Value: "CL", Description: "COIL" }] }
      : m,
  );
  assert.equal(
    build({ metadata: choices, documents: blank }).values.U_MTRFORM,
    null,
  );
  assert.equal(
    build({
      metadata: choices,
      documents: blank,
      invoice: withDescription("FE500 D (Coils)"),
    }).values.U_MTRFORM,
    "CL",
  );
});

const receiptWeights = {
  supplier: 41.45,
  samrat: 41.4,
  multiple: false,
  partial: false,
  source: "GRPO 103945",
};
const weightDoc = (
  document_type: string,
  netWeight: string,
  extra: Record<string, string> = {},
) => ({
  document_type,
  extracted_fields: { ...extra, referenceInvoiceNumber: "00123-A", netWeight },
});
const dispatchPacket = [
  weightDoc("Tax Invoice", "41.450", {
    invoiceNumber: "00123-A",
    documentDate: "2026-09-29",
  }),
  weightDoc("Lorry Receipt", "41.450"),
  weightDoc("Weighment Slip", "41450", {
    weighbridgeName: "Beekay Steel Industries Limited",
  }),
];
test("dispatch slip never replaces the GRPO receiving weight, numeric evidence is cross-checked", () => {
  const { preview, values } = build({
    documents: dispatchPacket,
    receiptWeights,
  });
  assert.equal(values.U_TATKTW, "41.45");
  assert.equal(values.U_SAMKTW, "41.4");
  assert.equal(
    preview.fields.find((f) => f.key === "U_TATKTW")?.source,
    "Invoice + LR + GRPO 103945",
  );
  assert.equal(
    preview.fields.find((f) => f.key === "U_SAMKTW")?.source,
    "GRPO 103945",
  );
  assert.equal(preview.weightReview?.length, 0);
  assert.equal(values.U_TOTQTY, "4");
});
test("verified receipt slip uses units or independent evidence, unknown slips are not trusted", () => {
  const doc = weightDoc("Weighment Slip", "40170", {
    weighbridgeName: "SAMRAT IRONS PVT. LTD.",
  });
  const r = { ...receiptWeights, samrat: 40.17 };
  const verified = build({ documents: [documents[0], doc], receiptWeights: r });
  assert.equal(verified.values.U_SAMKTW, "40.17");
  assert.equal(
    verified.preview.fields.find((f) => f.key === "U_SAMKTW")?.source,
    "Samrat slip + GRPO 103945",
  );
  assert.equal(build({ documents: [documents[0], doc] }).values.U_SAMKTW, null);
  assert.equal(
    build({
      documents: [documents[0], weightDoc("Weighment Slip", "40,170 kg")],
    }).values.U_SAMKTW,
    null,
  );
  assert.equal(
    build({
      documents: [
        documents[0],
        weightDoc("Weighment Slip", "40170", {
          weightUnit: "kg",
          weighbridgeName: "Samrat Irons",
        }),
      ],
    }).values.U_SAMKTW,
    "40.17",
  );
  assert.equal(draftWeightTonnes("40.170 TO"), 40.17);
});
test("LR and receiving discrepancies require separate choices from verified values", () => {
  const packet = [
    documents[0],
    documents[1],
    weightDoc("Lorry Receipt", "4.100 MT"),
  ];
  const input = {
    documents: packet,
    receiptWeights: { ...receiptWeights, supplier: 4, samrat: 3.95 },
  };
  const pending = build(input);
  const choices = { materialForm: "ST", transporter: "JAYABHERI LOGISTICS" };
  assert.equal(pending.preview.weightReview?.length, 2);
  assert.equal(pending.values.U_TATKTW, null);
  assert.equal(pending.values.U_SAMKTW, null);
  assert.equal(draftSelectionsComplete(pending.preview, choices), false);
  assert.equal(
    draftSelectionsComplete(pending.preview, {
      ...choices,
      weights: { samrat: 8, supplier: 4 },
    }),
    false,
  );
  const chosen = { ...choices, weights: { samrat: 3.95, supplier: 4.1 } };
  assert.ok(draftSelectionsComplete(pending.preview, chosen));
  const resolved = build({ ...input, choices: chosen });
  assert.equal(resolved.values.U_TATKTW, "4.1");
  assert.equal(resolved.values.U_SAMKTW, "3.95");
  assert.equal(resolved.preview.weightRevision, pending.preview.weightRevision);
  assert.notEqual(
    build({ ...input, receiptWeights }).preview.weightRevision,
    pending.preview.weightRevision,
  );
});
test("selected GRPOs count once and incomplete receipt weights never become totals", () => {
  const docs = [1, 2, 3].map((id) => ({
    DocEntry: id,
    DocNum: 100 + id,
    CardCode: "V",
    U_TATKTW: "20.0",
    U_SAMKTW: id === 3 ? null : 19.99,
    DocumentLines: [0, 1].map((LineNum) => ({
      LineNum,
      ItemCode: "X",
      Quantity: 10,
      RemainingOpenQuantity: 10,
      LineStatus: "bost_Open",
    })),
  }));
  const rows = mapReceiptLines(docs, []);
  const plan = {
    cardCode: "V",
    lines: rows.slice(0, 4).map((r) => ({
      baseEntry: r.docEntry,
      baseDocNum: r.docNum,
      baseType: 20,
      baseLine: r.lineNum,
      itemCode: "X",
      quantity: 10,
    })),
  } as PlannedPayload;
  assert.deepEqual(selectedWeights(plan, rows), {
    supplier: 40,
    samrat: 39.98,
    source: "GRPO 101, 102",
    multiple: true,
    partial: false,
  });
  plan.lines[0].quantity = 5;
  assert.equal(selectedWeights(plan, rows)?.samrat, null);
  plan.lines[0].quantity = 10;
  plan.lines[0].baseEntry = plan.lines[1].baseEntry = 3;
  assert.equal(selectedWeights(plan, rows)?.samrat, null);
});

test("unlabelled disagreement needs review and cannot invent a weight", () => {
  const input = {
    documents: [documents[0], weightDoc("Lorry Receipt", "4100")],
  };
  const { preview, values } = build(input);
  assert.equal(values.U_TATKTW, null);
  assert.deepEqual(preview.weightReview?.[0].options, [
    { value: 4, source: "Invoice" },
  ]);
  assert.equal(
    build({ ...input, choices: { weights: { supplier: 4.1 } } }).values
      .U_TATKTW,
    null,
  );
  assert.equal(
    build({ ...input, choices: { weights: { supplier: 4 } } }).values.U_TATKTW,
    "4",
  );
});
test("a different truck cannot supply either weight", () => {
  const packet = [
    {
      ...documents[0],
      extracted_fields: {
        ...documents[0].extracted_fields,
        vehicleNumber: "AP04 1234",
      },
    },
    weightDoc("Lorry Receipt", "4100 kg", { vehicleNumber: "TG04 1234" }),
    weightDoc("Weighment Slip", "4100 kg", {
      vehicleNumber: "TG04 1234",
      weighbridgeName: "Samrat Irons",
    }),
  ];
  const { values, preview } = build({ documents: packet });
  assert.equal(values.U_TATKTW, "4");
  assert.equal(values.U_SAMKTW, null);
  assert.equal(
    preview.warnings.filter((w) => w.includes("different vehicle")).length,
    2,
  );
});
