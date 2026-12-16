import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  clearSapReadCache,
  readSapCache,
  writeSapCache,
} from "../src/server/sap/read-cache";
import { overlayLiveUploadsOnGrpoSnapshot } from "../src/server/sap/open-grpo-snapshot";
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
