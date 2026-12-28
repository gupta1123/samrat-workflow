import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildDraftHeaderFields,
  DRAFT_FIELD_NAMES,
} from "../src/server/sap/draft-fields";
import {
  draftSelectionsComplete,
  type DraftFieldChoices,
} from "../src/lib/sap-draft-fields";
import type { MatchInvoice } from "../src/lib/sap-match/types";

const allowed = [
  ["ST", "ST"],
  ["CL", "COIL"],
  ["BW", "B.W"],
  ["BT", "BENT"],
  ["CAB", "CAB"],
  ["LRPC", "LRPC"],
  ["CRS", "CRS"],
  ["N", "NONE"],
];
const build = (
  items: string[],
  header = "",
  choices: DraftFieldChoices = {},
  service = false,
  options = allowed,
) => {
  const invoice = {
    invoiceNumber: "ABC123",
    invoiceDate: "2026-12-22",
    lines: items.map((description, index) => ({
      description,
      index,
      quantity: 1,
      unit: "MT",
      rate: 1,
    })),
  } as MatchInvoice;
  const docs = [
    {
      document_type: "Invoice",
      extracted_fields: {
        invoiceNumber: invoice.invoiceNumber,
        documentDate: invoice.invoiceDate,
        materialForm: header,
        transporterName: "Carriers",
      },
    },
    {
      document_type: "Lorry Receipt",
      extracted_fields: {
        referenceInvoiceNumber: invoice.invoiceNumber,
        materialForm: "Bent",
      },
    },
    {
      document_type: "Tax Invoice",
      extracted_fields: { invoiceNumber: "OTHER", materialForm: "Coil" },
    },
  ];
  const metadata = DRAFT_FIELD_NAMES.map((Name) => ({
    Name,
    TableName: "OPCH",
    Type: Name === "TATAINVDT" ? "db_Date" : "db_Alpha",
    EditSize: 100,
    ValidValuesMD:
      Name === "MTRFORM"
        ? options.map(([Value, Description]) => ({ Value, Description }))
        : [{ Value: "Carriers", Description: "Carriers" }],
  }));
  return buildDraftHeaderFields({
    invoice,
    documents: docs,
    choices,
    metadata,
    service,
  });
};

test("missing form and TMT product labels default to editable Straight only for materials", () => {
  for (const header of ["", "N/A", "TMT", "T.M.T."]) {
    const d = build(
      [
        "TISCON-TMT IS1786 FE550D SD 16 mm",
        "12.90MM-1860MPA-P (IS14268:2022)-OILED",
      ],
      header,
    );
    assert.equal(d.values.U_MTRFORM, "ST");
    assert.equal(d.preview.materialForm.defaulted, true);
    assert.equal(d.preview.materialForm.selectedValue, "ST");
  }
  assert.equal(build(["BENT"], "", {}, true).values.U_MTRFORM, undefined);
  assert.equal(
    build(["Plain"], "", {}, false, [["N", "NONE"]]).values.U_MTRFORM,
    null,
  );
});
test("named forms from the current invoice are returned as SAP codes", () => {
  for (const [desc, code] of [
    ["(BENT) 8 mm", "BT"],
    ["Cut and Bend", "CAB"],
    ["CUT & BEND", "CAB"],
    ["C.A.B.", "CAB"],
    ["LRPC strand", "LRPC"],
    ["L.R.P.C.", "LRPC"],
    ["Binding Wire TW20", "BW"],
    ["B.W.", "BW"],
    ["Straight", "ST"],
    ["Coils 16 mm", "CL"],
    ["CRS#", "CRS"],
  ]) {
    const d = build(["Plain", desc, desc], "TMT");
    assert.equal(d.values.U_MTRFORM, code, desc);
    assert.equal(d.preview.materialForm.defaulted, false);
    assert.equal(d.preview.materialForm.source, "From invoice");
  }
  assert.equal(build(["Plain"], "CL").values.U_MTRFORM, "CL");
  assert.equal(build(["Plain"], "B.W").values.U_MTRFORM, "BW");
});
test("conflicts, unknown forms and unavailable options require review", () => {
  for (const d of [
    build(["Bent", "Coil"]),
    build(["Coil"], "Bent"),
    build(["Plain"], "unrecognised"),
    build(["Coil"], "", {}, false, [["ST", "ST"]]),
  ]) {
    assert.equal(d.values.U_MTRFORM, null);
    assert.ok(d.preview.materialForm.notice);
    assert.equal(
      draftSelectionsComplete(d.preview, { transporter: "Carriers" }),
      false,
    );
  }
  const chosen = build(["Bent", "Coil"], "", { materialForm: "CL" });
  assert.equal(chosen.values.U_MTRFORM, "CL");
  assert.equal(chosen.preview.materialForm.notice, undefined);
});
test("confirmation validates auto selections again and retains manual choices", () => {
  assert.throws(
    () => build(["Bent"], "", { materialForm: "ST", materialFormAuto: true }),
    /material form changed/i,
  );
  assert.throws(
    () =>
      build(["Bent", "Coil"], "", {
        materialForm: "BT",
        materialFormAuto: true,
      }),
    /material form changed/i,
  );
  assert.throws(
    () => build(["Bent"], "", { materialForm: "INVALID" }),
    /not allowed/,
  );
  assert.equal(
    build(["Bent"], "", { materialForm: "BT", materialFormAuto: true }).values
      .U_MTRFORM,
    "BT",
  );
  const manual = build(["Plain"], "", {
    materialForm: "LRPC",
    transporter: "Carriers",
    transporterAuto: true,
  });
  assert.equal(manual.values.U_MTRFORM, "LRPC");
  assert.equal(manual.preview.materialForm.source, "Selected for this draft");
  assert.equal(manual.values.U_TRSPRT, "Carriers");
});
