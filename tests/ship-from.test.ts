import { test } from "node:test";
import assert from "node:assert/strict";
import {
  shipFromEvidence,
  shipFromPreview,
  confirmShipFrom,
} from "../src/server/sap/ship-from";
import { sapDocumentSnapshot } from "../src/lib/sap-posting-preview";
import { draftReview } from "../src/server/sap/receipt-invoice";
import { createMatchedDraft } from "../src/server/sap/match-draft";

const vendor = "S001";
const address = (AddressName: string, GSTIN: string) => ({
  AddressName,
  AddressType: "bo_ShipTo",
  GSTIN,
});
const supplier = {
  CardCode: vendor,
  CardName: "Steel",
  BPAddresses: [
    address("TG", "36ABC"),
    address("MP", "23ABC"),
    address("TG Yard", "36ABC"),
    { ...address("Office", "23ABC"), AddressType: "bo_BillTo" },
  ],
};
const receipt = {
  DocEntry: 15,
  DocNum: 3068,
  CardCode: vendor,
  ShipFrom: "MP",
  Cancelled: "tNO",
};
const second = { ...receipt, DocEntry: 16, DocNum: 3069 };
const first = { kind: "GRPO" as const, docEntry: 15, docNum: 3068 };
const other = { ...first, docEntry: 16, docNum: 3069 };
const evidence = shipFromEvidence(
  supplier,
  [receipt, second],
  [{ ...receipt, ShipFrom: "TG Yard" }],
);
const preview = shipFromPreview(evidence, vendor, "23ABC", [first])!;

test("uses the matched receipt and supplier address, ignoring bill-to and the vendor default", () => {
  assert.equal(preview.selectedValue, "MP");
  assert.equal(preview.source, "GRPO 3068");
  assert.deepEqual(
    preview.options.map((x) => x.value),
    ["MP", "TG", "TG Yard"],
  );
  assert.equal(confirmShipFrom(preview, "MP", preview.revision), "MP");
});
test("direct PO uses its own address even with a shared GSTIN and the same DocEntry as a GRPO", () => {
  const p = shipFromPreview(evidence, vendor, "36abc", [
    { ...first, kind: "PO" },
  ])!;
  assert.equal(p.source, "PO 3068");
  assert.equal(p.selectedValue, "TG Yard");
  assert.equal(confirmShipFrom(p, "TG", p.revision), "TG");
  assert.equal(p.selectedValue, "TG Yard");
});
test("different base addresses need review, equal ones agree, unrelated orders are ignored", () => {
  const original = [first, other];
  assert.equal(
    shipFromPreview(evidence, vendor, null, original)?.selectedValue,
    "MP",
  );
  const altered = shipFromEvidence(
    supplier,
    [receipt, { ...second, ShipFrom: "TG" }],
    [],
  );
  const p = shipFromPreview(altered, vendor, null, original)!;
  assert.equal(p.selectedValue, "");
  assert.match(p.reason, /different/);
  assert.throws(() => confirmShipFrom(p, "", p.revision));
  assert.equal(confirmShipFrom(p, "MP", p.revision), "MP");
});
test("a conflicting GSTIN or missing address never silently selects another location", () => {
  for (const value of ["Unknown", "", "TG"]) {
    const p = shipFromPreview(
      shipFromEvidence(supplier, [{ ...receipt, ShipFrom: value }], []),
      vendor,
      "23ABC",
      [first],
    )!;
    assert.equal(p.selectedValue, "");
    assert.ok(p.reason);
    assert.equal(confirmShipFrom(p, "MP", p.revision), "MP");
  }
});
test("one vendor only, exact base documents only, no guessing from other fields", () => {
  assert.equal(shipFromPreview(evidence, "other", null, [first]), undefined);
  assert.equal(
    shipFromPreview(evidence, vendor, null, [{ ...first, docNum: 99 }]),
    undefined,
  );
  assert.equal(shipFromPreview(evidence, vendor, null, []), undefined);
  for (const patch of [{ Cancelled: "tYES" }, { CardCode: "other" }])
    assert.equal(
      shipFromPreview(
        shipFromEvidence(supplier, [{ ...receipt, ...patch }], []),
        vendor,
        null,
        [first],
      ),
      undefined,
    );
  assert.throws(() => confirmShipFrom(undefined, "MP", ""));
  for (const choice of [undefined, 0, "Office", "TG-Yard", null, {}])
    assert.throws(() => confirmShipFrom(preview, choice, preview.revision));
});
test("a changed receipt, GSTIN or vendor address list invalidates the original selection", () => {
  const fresh = shipFromPreview(
    shipFromEvidence(supplier, [{ ...receipt, ShipFrom: "TG" }], []),
    vendor,
    "23ABC",
    [first],
  );
  const changed = shipFromPreview(evidence, vendor, "36ABC", [first]);
  const removed = shipFromPreview(
    shipFromEvidence(
      { ...supplier, BPAddresses: supplier.BPAddresses.slice(1) },
      [receipt],
      [],
    ),
    vendor,
    "23ABC",
    [first],
  );
  for (const p of [fresh, changed, removed])
    assert.throws(() => confirmShipFrom(p, "MP", preview.revision), /changed/);
});
test("JSONB object ordering and order of supplier addresses do not trigger a false stale selection", () => {
  const reordered = JSON.parse(JSON.stringify(evidence), (_key, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).reverse())
      : v,
  );
  assert.equal(
    shipFromPreview(reordered, vendor, "23ABC", [first])!.revision,
    preview.revision,
  );
  const reversed = shipFromEvidence(
    { ...supplier, BPAddresses: supplier.BPAddresses.slice().reverse() },
    [receipt],
    [],
  );
  assert.equal(
    shipFromPreview(reversed, vendor, "23ABC", [first])!.revision,
    preview.revision,
  );
});
test("duplicate and missing address IDs cannot be submitted", () => {
  for (const BPAddresses of [
    [],
    [address("MP", "23ABC"), address("MP", "25ABC")],
  ]) {
    const p = shipFromPreview(
      shipFromEvidence({ ...supplier, BPAddresses }, [receipt], []),
      vendor,
      null,
      [first],
    )!;
    assert.equal(p.options.length, 0);
    assert.throws(() => confirmShipFrom(p, "MP", p.revision));
  }
});
test("a draft retains an override without changing other fields, and saved address mismatches require review", async () => {
  const input = {
    ShipFrom: confirmShipFrom(preview, "TG Yard", preview.revision),
    CardCode: vendor,
    Series: 12,
    DocDate: "2026-12-23",
    DocumentLines: [{ BaseType: 20, BaseEntry: 15, BaseLine: 0 }],
  };
  const { created, submittedPayload } = await createMatchedDraft(
    {
      getAdminCurrencies: async () => ({
        LocalCurrency: "INR",
        SystemCurrency: "INR",
      }),
      getCurrencyRate: async () => 1,
      listApInvoicePostingDates: async () => [],
      resolveGstApInvoiceSeries: async () => null,
      createDraft: async (payload) => ({ DocEntry: 120, ...payload }),
    },
    {
      payload: input,
      currency: "INR",
      postingDate: input.DocDate,
      taxDate: input.DocDate,
      environment: "live",
      baseDocument: { ...receipt, DocDate: input.DocDate },
    },
  );
  assert.deepEqual(submittedPayload, input);
  assert.equal(sapDocumentSnapshot(created).document.ShipFrom, "TG Yard");
  assert.deepEqual(draftReview(submittedPayload, created), []);
  for (const saved of [{}, { ShipFrom: "TG" }])
    assert.deepEqual(draftReview(input, saved), ["Ship From ID"]);
  assert.deepEqual(draftReview({}, {}), []);
});
