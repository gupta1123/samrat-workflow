import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveDraftTransporter } from "../src/server/sap/draft-transporter";
import {
  buildDraftHeaderFields,
  DRAFT_FIELD_NAMES,
} from "../src/server/sap/draft-fields";
import type { MatchInvoice } from "../src/lib/sap-match/types";

const options = [
  { value: "ONE", label: "Tata-One Point Supply Chain Solution" },
  { value: "JAY", label: "Tata-Jayakumari Logistics Private Limited" },
  { value: "CARR", label: "Other Road Lines" },
  { value: "BA1", label: "Sri Balaji Carriers" },
  { value: "BA2", label: "SRI BALAJI CARRIERS" },
  { value: "SUP", label: "Tata-Supersonic Logistics" },
];
const invoice = (name: string) => ({
  document_type: "Tax Invoice",
  extracted_fields: {
    invoiceNumber: "123",
    documentDate: "2026-12-23",
    transporterName: name,
  },
});
const lr = (name: string, ref = "123") => ({
  document_type: "Lorry Receipt",
  extracted_fields: { referenceInvoiceNumber: ref, transporterName: name },
});
const match = (
  docs: Parameters<typeof resolveDraftTransporter>[0],
  tata = true,
) => resolveDraftTransporter(docs, "123", options, tata);

test("matches complete Tata names and resolves the actual SAP value", () => {
  assert.deepEqual(match([invoice("One Point Supply Chain Solution, 23483")]), {
    value: "ONE",
    source: "Invoice",
  });
  assert.deepEqual(
    match([
      invoice("Jayakumari Logistics Pvt. Ltd., 23056"),
      lr("Jayakumari Logistics Pvt Ltd"),
    ]),
    { value: "JAY", source: "Invoice and LR" },
  );
  assert.equal(
    match([lr("SUPER SONIC LOGISTICS PRIVATE LIMIT, 17359")]).value,
    "SUP",
  );
  assert.equal(match([lr("Other Roadlines")], false).value, "CARR");
  assert.equal(
    match([invoice("One Point Supply Chain Solution, 23483")], false).value,
    "",
  );
  assert.equal(match([invoice("ONE")], false).value, "ONE");
});
test("cannot guess a partial, unknown or duplicate name, or missing carrier", () => {
  for (const name of [
    "One Point",
    "Jayakumar Logistics",
    "SRI BALAJI CARRIERS",
    "Other Road Lines, 777",
    "None",
    "",
    "Other Road Lines and Co",
    "Other Road Lines &",
    "One Point Supply Chain Solution, 23483, 12789",
  ]) {
    const m = match([invoice(name)]);
    assert.equal(m.value, "", name);
    assert.ok(m.notice);
  }
  assert.equal(
    resolveDraftTransporter(
      [invoice("Other Road Lines")],
      "123",
      [...options, { value: "T", label: "Tata-Other Road Lines" }],
      true,
    ).value,
    "",
  );
});
test("linked documents must agree, preserving older exact supporting matches", () => {
  const extra = {
    document_type: "E-Way Bill",
    extracted_fields: { transporterName: "Other Road Lines" },
  };
  assert.equal(match([extra]).value, "CARR");
  assert.equal(
    match([invoice("Jayakumari Logistics"), lr("Other Road Lines")]).value,
    "",
  );
  assert.equal(match([invoice("Jayakumari Logistics"), extra]).value, "");
  assert.equal(match([invoice("Other Road Lines"), lr("unknown")]).value, "");
  assert.equal(match([invoice(""), lr("Other Road Lines")]).source, "LR");
});
test("reads only valid transport rows for the selected invoice on a shared LR", () => {
  const row = (ref: string, name: string) => ({
    kind: "transport",
    sourcePage: 1,
    values: { referenceInvoiceNumber: ref, transporterName: name },
  });
  const other = row("456", "Other Road Lines");
  const doc = {
    document_type: "Lorry Receipt",
    extracted_fields: {
      transporterName: "Other Road Lines",
      __logisticsRows: [
        other,
        row("", "Other Road Lines"),
        { ...other, sourcePage: 0 },
        { ...other, kind: "weighment" },
        row("123", "Jayakumari Logistics"),
      ],
    },
  };
  assert.equal(match([doc]).value, "JAY");
  doc.extracted_fields.__logisticsRows.pop();
  assert.equal(match([doc]).value, "");
});

const build = (
  choices: Parameters<typeof buildDraftHeaderFields>[0]["choices"] = {},
  service = false,
) =>
  buildDraftHeaderFields({
    invoice: {
      invoiceNumber: "123",
      invoiceDate: "2026-12-23",
      lines: [{ index: 0, quantity: 1, unit: "MT", rate: 10 }],
    } as MatchInvoice,
    documents: [
      invoice("One Point Supply Chain Solution, 23483"),
      lr("Other Road Lines", "456"),
    ],
    metadata: DRAFT_FIELD_NAMES.map((Name) => ({
      Name,
      TableName: "OPCH",
      Type: Name === "TATAINVDT" ? "db_Date" : "db_Alpha",
      EditSize: 100,
      ValidValuesMD:
        Name === "TRSPRT"
          ? options.map((o) => ({ Value: o.value, Description: o.label }))
          : [{ Value: "ST", Description: "Straight" }],
    })),
    service,
    tata: true,
    choices,
  });
test("draft respects explicit changes, rejects stale suggestions and never uses an unrelated LR", () => {
  assert.equal(build().values.U_TRSPRT, "ONE");
  assert.equal(
    build({ transporter: "ONE", transporterAuto: true }).values.U_TRSPRT,
    "ONE",
  );
  assert.throws(
    () => build({ transporter: "CARR", transporterAuto: true }),
    /transporter details changed/,
  );
  assert.throws(() => build({ transporter: "X" }), /not allowed/);
  assert.equal(build({ transporter: "CARR" }).values.U_TRSPRT, "CARR");
  assert.equal(
    build({ transporter: "CARR" }).preview.transporter.source,
    "Selected for this draft",
  );
  assert.equal(build({}, true).values.U_TRSPRT, undefined);
});
