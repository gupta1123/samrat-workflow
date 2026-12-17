import { test } from "node:test";
import assert from "node:assert/strict";
import {
  receiptInvoiceFields,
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
