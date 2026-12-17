import assert from "node:assert/strict";
import test from "node:test";
import {
  formatServerTiming,
  recordTiming,
  timeSpan,
  withServerTiming,
} from "../src/server/server-timing";

test("formatServerTiming formats durations, descriptions, and total cleanly", () => {
  const header = formatServerTiming(
    [
      { name: "auth", durMs: 1.24 },
      { name: "sap_cache", durMs: 4.56, desc: "L2" },
    ],
    12.34,
  );
  assert.equal(
    header,
    'auth;dur=1.2, sap_cache;dur=4.6;desc="L2", total;dur=12.3',
  );
});

test("withServerTiming collects nested async spans and attaches Server-Timing header", async () => {
  const response = await withServerTiming(async () => {
    await timeSpan("auth", async () => "user-1");
    await timeSpan(
      "sap_cache",
      async () => ({ hit: "L1" }),
      (r) => r.hit,
    );
    recordTiming("db", 7.5);
    return new Response("ok");
  });

  const header = response.headers.get("Server-Timing") ?? "";
  assert.match(header, /auth;dur=\d+\.\d/);
  assert.match(header, /sap_cache;dur=\d+\.\d;desc="L1"/);
  assert.match(header, /db;dur=7\.5/);
  assert.match(header, /total;dur=\d+\.\d/);
});

test("timeSpan and recordTiming are safe no-ops outside a request scope", async () => {
  recordTiming("orphan", 5);
  const value = await timeSpan("orphan_span", async () => 42);
  assert.equal(value, 42);
});
