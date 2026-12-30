import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  fetchComparisonGroups,
  invalidateComparisonGroupsCache,
} from "../src/lib/comparison-groups";
import {
  fetchCaseDetail,
  fetchCaseDetailPreferCache,
  invalidateCaseDetailCache,
} from "../src/lib/case-persistence";
import {
  fetchDraftHeaderPreview,
  fetchSapMatch,
  invalidateSapMatchCache,
} from "../src/lib/sap-match-client";

// Only the browser transport is mocked. Exercise the real client caches,
// including a response that arrives after a user decision invalidated it.
function delayedReads(t: TestContext) {
  const env = process.env;
  t.after(() => {
    process.env = env;
  });
  process.env = { ...env };
  process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:54329";
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = "local-test";
  const pending: Array<(data: unknown) => void> = [];
  t.mock.method(globalThis, "fetch", (url: string) => {
    assert.match(url, /^\/api\/(cases\/|settings\/comparison-groups$)/);
    return new Promise<Response>((resolve) =>
      pending.push((data) => resolve(Response.json(data))),
    );
  });
  return async (index: number, data: unknown) => {
    for (let n = 0; n < 20 && !pending[index]; n++)
      await new Promise<void>((resolve) => setImmediate(resolve));
    assert.ok(pending[index]);
    pending[index](data);
  };
}

test("a late case read cannot restore invalidated review data", async (t) => {
  const reply = delayedReads(t);
  const id = "test-case";
  const payload = (status: string) => ({
    case: { id, status },
    files: [],
    documents: [],
    mismatches: [],
  });
  const old = fetchCaseDetail(id);
  invalidateCaseDetailCache(id);
  const fresh = fetchCaseDetail(id);
  await reply(1, payload("accepted"));
  await fresh;
  await reply(0, payload("completed"));
  await old;
  assert.equal((await fetchCaseDetailPreferCache(id)).case.status, "accepted");
});

test("an older match cannot replace a forced refresh", async (t) => {
  const reply = delayedReads(t);
  const id = "test-match";
  const old = fetchSapMatch(id);
  const fresh = fetchSapMatch(id, true);
  await reply(1, { available: true, caseStatus: "accepted" });
  await fresh;
  await reply(0, { available: true, caseStatus: "completed" });
  await old;
  assert.equal((await fetchSapMatch(id)).caseStatus, "accepted");
});

test("an obsolete draft read cannot replace newer header choices", async (t) => {
  const reply = delayedReads(t);
  const id = "test-draft";
  const old = fetchDraftHeaderPreview(id, true);
  invalidateSapMatchCache(id);
  const fresh = fetchDraftHeaderPreview(id, true);
  await reply(1, { preview: { value: "fresh" } });
  await fresh;
  await reply(0, { preview: { value: "old" } });
  await old;
  assert.deepEqual(await fetchDraftHeaderPreview(id, true), { value: "fresh" });
});

test("a late settings read cannot restore an old comparison group", async (t) => {
  const reply = delayedReads(t);
  const old = fetchComparisonGroups();
  invalidateComparisonGroupsCache();
  const fresh = fetchComparisonGroups();
  await reply(1, { groups: [{ label: "Current", fields: ["subtotal"] }] });
  await fresh;
  await reply(0, { groups: [{ label: "Previous", fields: ["subtotal"] }] });
  await old;
  assert.equal((await fetchComparisonGroups())[0].label, "Current");
});
