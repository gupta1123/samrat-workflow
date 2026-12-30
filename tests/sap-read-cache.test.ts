import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { type TestContext } from "node:test";
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher } from "undici";
import { withSapServiceLayer } from "../src/server/sap/service-layer";
import {
  readSeriesOptions,
  warmInvoiceSeries,
} from "../src/server/sap/invoice-series";
import {
  clearSapReadCache,
  readSapCache,
  SAP_SERIES_CACHE_TTL_MS,
  sharedSapRead,
  writeSapCache,
} from "../src/server/sap/read-cache";
import {
  overlayLiveUploadsOnGrpoSnapshot,
  refreshOpenGrpoSnapshot,
} from "../src/server/sap/open-grpo-snapshot";
import { downloadPrivateDocument } from "../src/lib/file-transfer-client";
import {
  FILE_CHUNK_BYTES,
  FILE_DOWNLOAD_CHUNK_BYTES,
} from "../src/lib/file-transfer";

type StoredRow = {
  cache_key: string;
  sap_env: string;
  company: string;
  payload: unknown;
  fetched_at: string;
  expires_at: string;
};

function mockCacheDb(options?: { throwMissingTable?: boolean }) {
  const rows = new Map<string, StoredRow>();
  let selectCalls = 0;
  let upsertCalls = 0;
  const db = {
    from(table: string) {
      assert.equal(table, "sap_read_cache");
      return {
        select() {
          const filters: Record<string, string> = {};
          const chain = {
            eq(col: string, val: string) {
              filters[col] = val;
              return chain;
            },
            async maybeSingle() {
              selectCalls++;
              if (options?.throwMissingTable) {
                return {
                  data: null,
                  error: { code: "42P01", message: "relation does not exist" },
                };
              }
              const row = rows.get(filters.cache_key);
              if (
                !row ||
                row.sap_env !== filters.sap_env ||
                row.company !== filters.company
              ) {
                return { data: null, error: null };
              }
              return { data: row, error: null };
            },
          };
          return chain;
        },
        async upsert(row: StoredRow) {
          upsertCalls++;
          if (options?.throwMissingTable) {
            return {
              error: { code: "42P01", message: "relation does not exist" },
            };
          }
          rows.set(row.cache_key, row);
          return { error: null };
        },
      };
    },
  };
  return {
    db: db as unknown as Parameters<typeof readSapCache>[0],
    rows,
    counts: () => ({ selectCalls, upsertCalls }),
  };
}

function snapshotSap(t: TestContext) {
  const env = {
    SAP_SL_TEST_BASE_URL: "https://sap.example.test/b1s/v1",
    SAP_SL_TEST_COMPANY_DB: "SAMPLE",
    SAP_SL_TEST_USERNAME: "tester",
    SAP_SL_TEST_PASSWORD: "example",
    SAP_READ_CACHE_ENABLE_IN_TEST: "true",
    SAP_READ_CACHE_DISABLED: "false",
    QUOTAGUARDSTATIC_URL: "",
    STATIC_EGRESS_PROXY_URL: "",
  };
  const previous = Object.fromEntries(
    Object.keys(env).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, env);
  clearSapReadCache();
  const previousDispatcher = getGlobalDispatcher();
  const agent = new MockAgent();
  agent.disableNetConnect();
  setGlobalDispatcher(agent);
  t.after(async () => {
    setGlobalDispatcher(previousDispatcher);
    await agent.close();
    clearSapReadCache();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const sap = agent.get("https://sap.example.test");
  const state = { logins: 0, catalogFails: false, draftFails: false };
  sap
    .intercept({ path: "/b1s/v1/Login", method: "POST" })
    .reply(() => {
      state.logins++;
      return { statusCode: 200, data: JSON.stringify({ SessionId: "demo" }) };
    })
    .persist();
  sap
    .intercept({ path: "/b1s/v1/Logout", method: "POST" })
    .reply(200, {})
    .persist();
  sap
    .intercept({
      path: "/b1s/v1/SeriesService_GetDocumentSeries",
      method: "POST",
    })
    .reply(() => ({
      statusCode: state.catalogFails ? 503 : 200,
      data: JSON.stringify({
        value: [
          {
            Series: 1,
            Name: "TGPIN26",
            DocumentSubType: "GA",
            PeriodIndicator: "FY",
          },
        ],
      }),
    }))
    .persist();
  sap
    .intercept({ path: "/b1s/v1/CompanyService_GetPeriods", method: "POST" })
    .reply(200, { value: [{ AbsoluteEntry: 1 }] })
    .persist();
  sap
    .intercept({
      path: "/b1s/v1/CompanyService_GetFinancePeriods",
      method: "POST",
    })
    .reply(200, {
      value: [
        {
          PeriodIndicator: "FY",
          PostingDateFrom: "2026-04-01",
          PostingDateTo: "2027-03-31",
          PeriodStatus: "ltUnlocked",
        },
      ],
    })
    .persist();
  sap
    .intercept({ path: /\/PurchaseDeliveryNotes\?/, method: "GET" })
    .reply((opts) => {
      const skip = Number(
        new URL(opts.path, "https://sap.example.test").searchParams.get(
          "$skip",
        ),
      );
      return {
        statusCode: 200,
        data: JSON.stringify({
          value: skip
            ? []
            : [
                {
                  DocEntry: 5,
                  DocNum: 105,
                  CardCode: "BP",
                  NumAtCard: "INV",
                  DocumentLines: [],
                },
              ],
        }),
      };
    })
    .persist();
  sap
    .intercept({ path: /\/Drafts\?/, method: "GET" })
    .reply(() => ({
      statusCode: state.draftFails ? 503 : 200,
      data: JSON.stringify({ value: [] }),
    }))
    .persist();
  sap
    .intercept({ path: /\/UserFieldsMD\?/, method: "GET" })
    .reply(200, { value: [] })
    .persist();
  return state;
}

test("series warm-up renews early, shares catalog reads, and filters for each posting date", async (t) => {
  const sap = snapshotSap(t);
  const { db, rows } = mockCacheDb();
  const options = (date: string, fresh = false) =>
    readSeriesOptions(
      db,
      "test",
      "SAMPLE",
      date,
      { kind: "PO", docEntry: 2 },
      fresh,
    );
  await Promise.all([
    warmInvoiceSeries(db, "test"),
    warmInvoiceSeries(db, "test"),
  ]);
  assert.equal(sap.logins, 1);
  clearSapReadCache(); // A separate web process sees the worker's database entry.
  await warmInvoiceSeries(db, "test");
  assert.equal((await options("2026-12-30"))[0].value, "1");
  assert.deepEqual(await options("2027-04-01"), []);
  assert.equal(sap.logins, 1);
  const cached = rows.get("test:SAMPLE:series:ap-config:v1")!;
  cached.expires_at = new Date(Date.now() + 5 * 60_000).toISOString();
  cached.fetched_at = new Date(
    Date.parse(cached.expires_at) - SAP_SERIES_CACHE_TTL_MS,
  ).toISOString();
  clearSapReadCache();
  sap.catalogFails = true;
  await assert.rejects(warmInvoiceSeries(db, "test"));
  assert.equal((await options("2026-12-30"))[0].value, "1");
  assert.equal(rows.get(cached.cache_key), cached);
  sap.catalogFails = false;
  await warmInvoiceSeries(db, "test");
  assert.notEqual(rows.get(cached.cache_key), cached);
  assert.equal(sap.logins, 3);
  await options("2026-12-30", true);
  assert.equal(sap.logins, 4);
});

test("a failed shared write does not stop the worker publishing on its next run", async (t) => {
  const sap = snapshotSap(t);
  const missing = mockCacheDb({ throwMissingTable: true });
  await warmInvoiceSeries(missing.db, "test");
  const recovered = mockCacheDb();
  await warmInvoiceSeries(recovered.db, "test");
  assert.equal(recovered.rows.size, 1);
  assert.equal(sap.logins, 2);
});

test("a snapshot retries incomplete or temporarily failed reads once, without repeating a sign-in or permission error", async (t) => {
  const sap = snapshotSap(t);
  const calls: string[] = [];
  let denied = false;
  const readConnection = async (url: string | URL) => {
    const part = new URL(url).pathname.split("/").at(-1)!;
    calls.push(part);
    if (part === "Login") return Response.json({ SessionId: "mock" });
    if (part === "Logout") return Response.json({});
    if (part === "Drafts")
      return Response.json({}, { status: denied ? 403 : 200 });
    return Response.json({}, { status: 503 });
  };
  await withSapServiceLayer(
    async (client) => {
      const drafts = () =>
        client.listApDocumentsByVendorReferences(
          [{ cardCode: "BP", invoice: "INV" }],
          "draft",
        );
      const [rows, catalog] = await Promise.all([
        drafts(),
        client.getGstApSeriesCatalog(),
      ]);
      assert.deepEqual(rows, []);
      assert.equal(catalog.series.length, 1);
      assert.equal(catalog.periods.length, 1);
      denied = true;
      await assert.rejects(drafts(), /403/);
    },
    "test",
    { readConnection },
  );
  assert.equal(sap.logins, 0);
  assert.equal(calls.filter((c) => c === "Login").length, 1);
  assert.equal(calls.filter((c) => c === "Drafts").length, 2);
  assert.equal(calls.at(-1), "Logout");
});

test("series preview falls back to SAP after expiry even if the shared cache is down", async (t) => {
  const sap = snapshotSap(t);
  const { db } = mockCacheDb({ throwMissingTable: true });
  const query = () =>
    readSeriesOptions(
      db,
      "test",
      "SAMPLE",
      "2026-12-30",
      { kind: "GRPO", docEntry: 5 },
      false,
    );
  const [a, b] = await Promise.all([query(), query()]);
  assert.deepEqual(a, b);
  assert.equal(a.length, 1);
  assert.equal(sap.logins, 1);
  clearSapReadCache();
  await query();
  assert.equal(sap.logins, 2);
});

test("concurrent receipt refreshes share a live read, never cache a failed draft check and retry on demand", async (t) => {
  const sap = snapshotSap(t);
  const { db, rows } = mockCacheDb();
  const refresh = () => refreshOpenGrpoSnapshot(db, "test");
  const [a, b] = await Promise.all([refresh(), refresh()]);
  assert.equal(sap.logins, 1);
  assert.equal(a.records.length, 1);
  assert.deepEqual(a, b);
  const key = "test:SAMPLE:open-grpos:all:v1";
  const snapshot = rows.get(key);
  assert.ok(snapshot);
  sap.draftFails = true;
  await assert.rejects(refresh());
  assert.equal(rows.get(key), snapshot);
  sap.draftFails = false;
  await refresh();
  assert.equal(sap.logins, 3);
  assert.notEqual(rows.get(key), snapshot);
});

test("SAP requests in flight never cross companies, environments or sources", async () => {
  const join = sharedSapRead<number>();
  const scope = { company: "A", environment: "live" as const, key: "PO" };
  let calls = 0;
  const read = async () => ++calls;
  assert.deepEqual(
    await Promise.all([
      join(scope, read),
      join(scope, read),
      join({ ...scope, company: "B" }, read),
      join({ ...scope, environment: "test" }, read),
      join({ ...scope, key: "GRPO" }, read),
    ]),
    [1, 1, 2, 3, 4],
  );
  assert.equal(await join(scope, read), 5);
});

test("sap_read_cache serves L1 hits, falls back to Postgres L2, respects TTL, and isolates companies", async () => {
  const previous = process.env.SAP_READ_CACHE_ENABLE_IN_TEST;
  process.env.SAP_READ_CACHE_ENABLE_IN_TEST = "true";
  clearSapReadCache();
  try {
    const mock = mockCacheDb();
    const t0 = 1_700_000_000_000;
    await writeSapCache(mock.db, {
      key: "udf:OPCH:TATAINV",
      environment: "live",
      company: "SIPL_LIVE",
      payload: [{ Name: "TATAINV", TableName: "OPCH" }],
      ttlMs: 60_000,
      now: t0,
    });
    assert.equal(mock.counts().upsertCalls, 1);

    // L1 hit should not query Postgres.
    const l1 = await readSapCache<Array<{ Name: string }>>(mock.db, {
      key: "udf:OPCH:TATAINV",
      environment: "live",
      company: "SIPL_LIVE",
      now: t0 + 1_000,
    });
    assert.deepEqual(l1?.payload, [{ Name: "TATAINV", TableName: "OPCH" }]);
    assert.equal(mock.counts().selectCalls, 0);

    // Clearing L1 simulates another serverless instance reading from Postgres L2.
    clearSapReadCache();
    const l2 = await readSapCache<Array<{ Name: string }>>(mock.db, {
      key: "udf:OPCH:TATAINV",
      environment: "live",
      company: "SIPL_LIVE",
      now: t0 + 2_000,
    });
    assert.deepEqual(l2?.payload, [{ Name: "TATAINV", TableName: "OPCH" }]);
    assert.equal(mock.counts().selectCalls, 1);

    // Different environment/company must miss.
    const other = await readSapCache(mock.db, {
      key: "udf:OPCH:TATAINV",
      environment: "test",
      company: "TEST_SIPL",
      now: t0 + 2_000,
    });
    assert.equal(other, null);

    // Expired entry must miss.
    const expired = await readSapCache(mock.db, {
      key: "udf:OPCH:TATAINV",
      environment: "live",
      company: "SIPL_LIVE",
      now: t0 + 61_000,
    });
    assert.equal(expired, null);
    const preview = {
      key: "udf:OPCH:TATAINV",
      environment: "live" as const,
      company: "SIPL_LIVE",
      now: t0 + 61_000,
      staleForMs: 5_000,
    };
    assert.equal((await readSapCache(mock.db, preview))?.stale, true);
    assert.equal(
      await readSapCache(mock.db, { ...preview, staleForMs: 0 }),
      null,
    );
    assert.equal(
      await readSapCache(mock.db, { ...preview, now: t0 + 65_000 }),
      null,
    );
  } finally {
    clearSapReadCache();
    if (previous === undefined)
      delete process.env.SAP_READ_CACHE_ENABLE_IN_TEST;
    else process.env.SAP_READ_CACHE_ENABLE_IN_TEST = previous;
  }
});

test("sap_read_cache fails safe when table is not yet migrated", async () => {
  const previous = process.env.SAP_READ_CACHE_ENABLE_IN_TEST;
  process.env.SAP_READ_CACHE_ENABLE_IN_TEST = "true";
  clearSapReadCache();
  try {
    const mock = mockCacheDb({ throwMissingTable: true });
    const miss = await readSapCache(mock.db, {
      key: "open-grpos:all:v1",
      environment: "live",
      company: "SIPL_LIVE",
    });
    assert.equal(miss, null);
    await assert.doesNotReject(() =>
      writeSapCache(mock.db, {
        key: "open-grpos:all:v1",
        environment: "live",
        company: "SIPL_LIVE",
        payload: { ok: true },
        ttlMs: 30_000,
      }),
    );
  } finally {
    clearSapReadCache();
    if (previous === undefined)
      delete process.env.SAP_READ_CACHE_ENABLE_IN_TEST;
    else process.env.SAP_READ_CACHE_ENABLE_IN_TEST = previous;
  }
});

test("downloadPrivateDocument skips info=1 when valid preloaded metadata is supplied while still verifying sha256", async () => {
  const bytes = Buffer.from("%PDF-1.4\nhello world\n");
  const digest = createHash("sha256").update(bytes).digest("hex");
  const requestedPaths: string[] = [];
  const fetcher = async (path: string, init?: RequestInit) => {
    requestedPaths.push(path);
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("range"), `bytes=0-${bytes.length - 1}`);
    return new Response(bytes, {
      status: 206,
      headers: {
        "Content-Range": `bytes 0-${bytes.length - 1}/${bytes.length}`,
        "Content-Type": "application/pdf",
      },
    });
  };

  const blob = await downloadPrivateDocument(
    "/api/cases/11111111-1111-4111-8111-111111111111/files?fileId=22222222-2222-4222-8222-222222222222&content=1",
    undefined,
    { fetcher },
    {
      size: bytes.length,
      sha256: digest,
      mimeType: "application/pdf",
      chunkSize: FILE_CHUNK_BYTES,
      downloadChunkSize: FILE_DOWNLOAD_CHUNK_BYTES,
    },
  );

  assert.equal(requestedPaths.length, 1);
  assert.ok(!requestedPaths[0].includes("info=1"));
  assert.equal(
    Buffer.from(await blob.arrayBuffer()).toString(),
    bytes.toString(),
  );
});

test("overlayLiveUploadsOnGrpoSnapshot overlays live user upload states onto cached SAP receipts", () => {
  const result = overlayLiveUploadsOnGrpoSnapshot(
    {
      records: [],
      pdfs: {},
      drafts: {},
      automaticStatuses: { "100": "waiting", "200": "waiting" },
      fetchedAt: "2026-12-16T00:00:00.000Z",
      company: "SIPL_LIVE",
      environment: "live",
    },
    {
      "100": {
        caseId: "case-100",
        status: "completed",
        deleted: false,
        automatic: false,
        sapDraft: { status: "not_created" },
      },
      "200": {
        caseId: "case-200",
        status: "draft",
        deleted: true,
        automatic: true,
        sapDraft: { status: "not_created" },
      },
    },
  );

  assert.ok(result.uploads["100"]);
  assert.equal(result.uploads["200"], undefined);
  assert.equal(result.automaticStatuses["100"], undefined);
  assert.equal(result.automaticStatuses["200"], "waiting");
  assert.equal(result.nextCursor, null);
});
