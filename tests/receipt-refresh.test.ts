import assert from "node:assert/strict";
import test from "node:test";
import {
  createReceiptLoader,
  ReceiptAccessError,
  type OpenReceiptSnapshot,
} from "../src/lib/grpo-import-client";

function response(minute: number, needsRefresh = false) {
  return Response.json({
    fetchedAt: new Date(minute * 60_000).toISOString(),
    needsRefresh,
    nextCursor: null,
    records: [{ docEntry: String(minute) }],
    uploads: {},
    pdfs: {},
  });
}

function setup() {
  let owner = "one";
  const calls: string[] = [];
  const queue: Response[] = [];
  const shown: string[] = [];
  const loader = createReceiptLoader(
    async () => owner,
    async (path) => {
      calls.push(path);
      const next = queue.shift();
      assert.ok(next);
      return next;
    },
  );
  const show = (snapshot: OpenReceiptSnapshot) =>
    shown.push(snapshot.records[0].docEntry!);
  const load = (force = false) =>
    loader.load(
      new AbortController().signal,
      force,
      show,
      () => {},
      () => assert.fail("unexpected partial result"),
    );
  return {
    loader,
    calls,
    queue,
    shown,
    load,
    switchOwner: () => {
      owner = "two";
    },
  };
}

test("a sidebar read is shared, scoped to the current user, and invalidated by changes", async () => {
  const { loader, calls, queue, load, switchOwner, shown } = setup();
  queue.push(response(1), response(2), response(3));
  await Promise.all([loader.warm(), loader.warm()]);
  assert.equal((await load()).records[0].docEntry, "1");
  assert.equal(calls.length, 1);
  assert.match(calls[0], /warm=1/);
  loader.invalidate();
  assert.equal((await load()).records[0].docEntry, "2");
  switchOwner();
  await assert.rejects(load(), ReceiptAccessError);
  assert.equal((await load()).records[0].docEntry, "3");
  assert.deepEqual(shown, []);
});

test("expired saved receipts appear before the live refresh and retain the SAP timestamp", async () => {
  const { queue, calls, shown, load } = setup();
  queue.push(response(5, true), response(10));
  const updated = await load();
  assert.deepEqual(shown, ["5"]);
  assert.match(calls[1], /refresh=1/);
  assert.equal(updated.fetchedAt, new Date(600000).toISOString());
  assert.equal((await load()).records[0].docEntry, "10");
  assert.equal(calls.length, 2);
});

test("a refresh failure keeps the last complete list until retry, but access errors clear it", async () => {
  const { queue, calls, shown, load } = setup();
  queue.push(
    response(7),
    new Response(null, { status: 503 }),
    response(8),
    new Response(null, { status: 403 }),
    response(9),
  );
  await load();
  await assert.rejects(load(true));
  assert.match(calls[1], /refresh=1/);
  assert.equal((await load()).records[0].docEntry, "8");
  assert.deepEqual(shown, ["7"]);
  await assert.rejects(load(true), ReceiptAccessError);
  assert.equal((await load()).records[0].docEntry, "9");
  assert.deepEqual(shown, ["7"]);
});

test("a prefetch miss never substitutes an empty receipt list", async () => {
  const { queue, calls, load, loader } = setup();
  queue.push(new Response(null, { status: 204 }), response(4));
  await loader.warm();
  assert.equal((await load()).records[0].docEntry, "4");
  assert.equal(calls.length, 2);
  assert.doesNotMatch(calls[1], /warm=1/);
});
