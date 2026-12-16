import test from "node:test";
import assert from "node:assert/strict";
import { outstanding, receiptStatus } from "../src/lib/receipt-summary";
import type { GrpoUploadState } from "../src/lib/grpo-import";
test("only approved, matched receipts without drafts are ready", () => {
  const upload: GrpoUploadState = {
    caseId: "one",
    status: "accepted",
    deleted: false,
    sapDraft: { status: "not_created" },
    match: { state: "ready", amount: 200, currency: "INR" },
  };
  assert.equal(receiptStatus(upload).group, "ready");
  for (const change of [
    { status: "completed" },
    { deleted: true },
    { match: undefined },
    { sapDraft: undefined },
    { status: "failed" },
  ])
    assert.equal(receiptStatus({ ...upload, ...change }).group, "review");
  assert.equal(receiptStatus(upload, { status: "posted" }).group, "done");
  assert.equal(receiptStatus(undefined, undefined, "waiting").group, "working");
  assert.equal(
    receiptStatus(undefined, undefined, undefined, { status: "missing" }).group,
    "waiting",
  );
});
test("only sum confirmed like units and exclude closed lines", () => {
  const line = (openQuantity: number | null, MeasureUnit?: string) => ({
    openQuantity,
    raw: { UoMCode: "Manual", MeasureUnit },
  });
  assert.deepEqual(outstanding([line(1, "MT"), line(3, "MT"), line(0, "kg")]), {
    unit: "MT",
    value: 4,
  });
  assert.equal(outstanding([line(1), line(1)]), null);
  assert.equal(outstanding([line(1, "kg"), line(1, "MT")]), null);
  assert.equal(outstanding([line(1, "MT"), line(null, "MT")]), null);
});
