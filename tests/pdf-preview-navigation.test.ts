import assert from "node:assert/strict";
import { test } from "node:test";
import { getDocumentSourcePage, pdfPreviewPage } from "../src/lib/pdf-preview";

test("the first preview and the interactive viewer agree on the physical page", () => {
  assert.equal(
    getDocumentSourcePage({ sourceHint: "Pages 4-6", title: "Page 8" }),
    4,
  );
  assert.equal(
    getDocumentSourcePage({ sourceFileName: "Dispatch Page 3.pdf" }),
    3,
  );
  assert.equal(getDocumentSourcePage({ title: "Invoice" }), 1);
  assert.equal(getDocumentSourcePage(null), 1);
});

test("all six single-page documents keep their actual page in one PDF packet", () => {
  for (let start = 1; start <= 6; start++) {
    assert.equal(pdfPreviewPage(null, start, 6), start);
  }
});

test("a source whose page count has not loaded can open a later document", () => {
  assert.equal(pdfPreviewPage(null, 4, 0), 4);
  assert.equal(pdfPreviewPage(5, 4, 0), 5);
  assert.equal(pdfPreviewPage(null, 1, 0), 1);
});

test("manual navigation stays in the loaded source and resets to the newly selected document", () => {
  assert.equal(pdfPreviewPage(5, 2, 6), 5);
  assert.equal(pdfPreviewPage(null, 2, 6), 2);
  assert.equal(pdfPreviewPage(null, 4, 2), 2);
  assert.equal(pdfPreviewPage(0, 2, 6), 1);
});
