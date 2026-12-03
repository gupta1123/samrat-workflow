import assert from "node:assert/strict";
import { test } from "node:test";
import type { CaseDoc } from "../src/types/pipeline";

process.env.OPENROUTER_API_KEY = "fixture-only-no-network";
process.env.OPENROUTER_MODEL = "google/gemini-3.8-flash";
process.env.OPENROUTER_QUALITY_MODEL = "google/gemini-3.8-flash";
process.env.OPENROUTER_REVIEW_MODEL = "google/gemini-3.8-flash";
process.env.OPENROUTER_REVIEW_FALLBACK_MODEL = "google/gemini-3.8-flash";
const document: CaseDoc = {
  id: "slip",
  type: "Weighment Slip",
  title: "Weighment Slip",
  pages: 1,
  sourceFileName: "packet.pdf",
  sourcePageNumbers: [1],
  fields: {},
  md: "Weighment slip",
};
const pages = [
  {
    sourceFileName: "packet.pdf",
    pageNumber: 1,
    image: "data:image/png;base64,fixture",
  },
];
const verified = {
  sourceVerdict: "verified",
  supplyNature: { kind: "unknown", evidence: [] },
  fieldChecks: {},
  lineItemChecks: {},
  references: {},
  logisticsRows: [],
  tableCoverage: {
    status: "not_present",
    rows: [],
    evidence: {
      pageNumber: "p1",
      quote: "Weighment slip without a commercial goods table",
    },
  },
  fieldChanges: [],
  removalEvidence: {
    pageNumber: "p1",
    quote: "No reference or commercial goods fields",
  },
  structureChange: null,
  pageQuality: [
    {
      pageNumber: "p1",
      issues: [],
      approvalSafe: true,
      confidence: "high",
      reason: "Clear original page",
    },
  ],
  reviewIssues: [],
  reason: "Original page checked",
};
for (const firstFailure of ["503", "429", "network"]) {
  test(`a transient ${firstFailure} gets one bounded 3.8 retry when the alternate is the same model`, async (t) => {
    let calls = 0;
    t.mock.method(
      globalThis,
      "fetch",
      async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        assert.equal(body.model, "google/gemini-3.8-flash");
        calls++;
        if (calls === 1) {
          if (firstFailure === "network") throw new TypeError("fetch failed");
          return Response.json(
            { error: { message: "Temporary provider issue" } },
            { status: Number(firstFailure) },
          );
        }
        return Response.json({
          choices: [
            {
              finish_reason: "stop",
              message: { content: JSON.stringify(verified) },
            },
          ],
        });
      },
    );
    const { reviewOneSource } =
      await import("../src/server/processing/staged-review");
    const result = await reviewOneSource({ document, pages });
    assert.equal(calls, 2);
    assert.equal(result.result.audit.status, "verified");
    assert.equal(result.result.pageQuality[0].approvalSafe, true);
  });
}
test("a continued provider outage stops after two calls and never returns a verified source", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return Response.json(
      { error: { message: "Still unavailable" } },
      { status: 503 },
    );
  });
  const { reviewOneSource } =
    await import("../src/server/processing/staged-review");
  await assert.rejects(
    reviewOneSource({ document, pages }),
    /Still unavailable/,
  );
  assert.equal(calls, 2);
});
test("a permanent provider rejection is not replayed as a transient failure", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return Response.json(
      { error: { message: "Invalid request schema" } },
      { status: 400 },
    );
  });
  const { reviewOneSource } =
    await import("../src/server/processing/staged-review");
  await assert.rejects(
    reviewOneSource({ document, pages }),
    /Invalid request schema/,
  );
  assert.equal(calls, 1);
});
