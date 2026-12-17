import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

const db = new PGlite();
const userA = "00000000-0000-4000-8000-000000000011";
const userB = "00000000-0000-4000-8000-000000000012";
const case1 = "10000000-0000-4000-8000-000000000011";
const case2 = "10000000-0000-4000-8000-000000000012";
const caseDeleted = "10000000-0000-4000-8000-000000000013";
const caseOtherUser = "10000000-0000-4000-8000-000000000014";

function readMigration(filename: string) {
  return readFileSync(
    new URL(`../supabase/migrations/${filename}`, import.meta.url),
    "utf8",
  );
}

before(async () => {
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create schema auth;
    create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    grant usage on schema auth to authenticated;
    grant execute on function auth.uid() to authenticated;
    create schema storage;
    create table storage.buckets(
      id text primary key,
      name text,
      public boolean,
      file_size_limit bigint,
      allowed_mime_types text[]
    );
  `);
  await db.exec(readMigration("20260831072011_samrat_case_review.sql"));
  await db.exec(readMigration("20260917000000_sap_postings.sql"));
  await db.exec(readMigration("20260930120000_background_sap_matching.sql"));
  await db.exec(
    readMigration("20261217160000_query_and_dashboard_performance.sql"),
  );

  await db.query("insert into auth.users(id) values ($1), ($2)", [
    userA,
    userB,
  ]);
  await db.query(
    `insert into public.packet_cases
      (id, owner_user_id, slug, display_name, status, risk_score, document_count, mismatch_count, deleted_at, created_at)
     values
      ($1, $5, 'case-1', 'Case 1', 'completed', 40, 3, 2, null, now()),
      ($2, $5, 'case-2', 'Case 2', 'accepted', 10, 2, 0, null, now() - interval '2 days'),
      ($3, $5, 'case-del', 'Deleted', 'completed', 90, 5, 4, now(), now()),
      ($4, $6, 'case-b', 'Other User', 'completed', 80, 9, 3, null, now())`,
    [case1, case2, caseDeleted, caseOtherUser, userA, userB],
  );
  await db.query(
    `insert into public.packet_mismatches (case_id, client_mismatch_id, field_name, values_json)
     values
      ($1, 'm-1', 'totalAmount', '[]'::jsonb),
      ($1, 'm-2', 'itemQuantity', '[]'::jsonb),
      ($2, 'm-3', 'totalAmount', '[]'::jsonb),
      ($3, 'm-4', 'totalAmount', '[]'::jsonb)`,
    [case1, caseDeleted, caseOtherUser],
  );
});

after(async () => {
  await db.close();
});

test("query performance migration creates expected indexes and restricts RPC grants to service_role", async () => {
  const indexes = await db.query<{ indexname: string }>(
    `select indexname from pg_indexes
     where schemaname = 'public'
       and indexname in (
         'case_review_events_grpo_import_lookup',
         'sap_postings_owner_env_kind_case',
         'sap_match_jobs_owner_case',
         'case_files_case_sha256'
       )`,
  );
  assert.equal(indexes.rows.length, 4);

  const perms = await db.query<{
    proname: string;
    anon_exec: boolean;
    auth_exec: boolean;
    service_exec: boolean;
  }>(
    `select
       p.proname,
       has_function_privilege('anon', p.oid, 'execute') as anon_exec,
       has_function_privilege('authenticated', p.oid, 'execute') as auth_exec,
       has_function_privilege('service_role', p.oid, 'execute') as service_exec
     from pg_proc p
     join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.proname in ('case_mismatch_counts', 'dashboard_analytics', 'grpo_upload_state_bundle')
     order by p.proname`,
  );
  assert.equal(perms.rows.length, 3);
  for (const row of perms.rows) {
    assert.equal(row.anon_exec, false);
    assert.equal(row.auth_exec, false);
    assert.equal(row.service_exec, true);
  }
});

test("case_mismatch_counts aggregates exact persisted mismatch counts per case", async () => {
  const res = await db.query<{
    case_id: string;
    mismatch_count: number | string;
  }>(
    "select case_id, mismatch_count from public.case_mismatch_counts($1::uuid[]) order by case_id",
    [[case1, case2]],
  );
  assert.deepEqual(
    res.rows.map((r) => ({
      case_id: r.case_id,
      mismatch_count: Number(r.mismatch_count),
    })),
    [{ case_id: case1, mismatch_count: 2 }],
  );
});

test("dashboard_analytics computes owner-scoped active totals, issues, average risk, and daily volume", async () => {
  const res = await db.query<{
    result: {
      total: number;
      review: number;
      processing: number;
      accepted: number;
      documents: number;
      issues: number;
      averageRisk: number;
      dailyVolume: Array<{ day: string; count: number }>;
    };
  }>(
    "select public.dashboard_analytics($1::uuid, 15, 'Asia/Kolkata') as result",
    [userA],
  );
  const analytics = res.rows[0].result;
  assert.equal(analytics.total, 2);
  assert.equal(analytics.review, 1);
  assert.equal(analytics.processing, 0);
  assert.equal(analytics.accepted, 1);
  assert.equal(analytics.documents, 5);
  assert.equal(analytics.issues, 2);
  assert.equal(analytics.averageRisk, 25);
  assert.equal(analytics.dailyVolume.length, 15);
  assert.equal(
    analytics.dailyVolume.reduce((sum, item) => sum + item.count, 0),
    2,
  );
});

test("dashboard_analytics falls back to UTC on invalid timezone input", async () => {
  const res = await db.query<{
    result: { total: number; dailyVolume: Array<{ day: string; count: number }> };
  }>(
    "select public.dashboard_analytics($1::uuid, 7, 'Invalid/Zone') as result",
    [userA],
  );
  assert.equal(res.rows[0].result.total, 2);
  assert.equal(res.rows[0].result.dailyVolume.length, 7);
});

test("grpo_upload_state_bundle returns events, cases, files, postings, and jobs in one RPC call", async () => {
  const sha = "a".repeat(64);
  await db.query(
    `insert into public.case_review_events (case_id, owner_user_id, action, details)
     values ($1, $2, 'sap_grpo_pdf_imported', $3::jsonb)`,
    [
      case1,
      userA,
      JSON.stringify({
        company: "TEST_DB",
        environment: "test",
        docEntry: "174368",
        sha256s: [sha],
      }),
    ],
  );
  const assetId = "20000000-0000-4000-8000-000000000011";
  await db.query(
    `insert into public.storage_assets (id, owner_user_id, storage_bucket, storage_path, original_name, mime_type, size_bytes, content_sha256)
     values ($1, $2, 'packet-files', 'p/inv.pdf', 'inv.pdf', 'application/pdf', 100, $3)`,
    [assetId, userA, sha],
  );
  await db.query(
    `insert into public.packet_case_files (case_id, storage_asset_id, original_name, storage_bucket, storage_path, size_bytes, content_sha256)
     values ($1, $2, 'inv.pdf', 'packet-files', 'p/inv.pdf', 100, $3)`,
    [case1, assetId, sha],
  );
  await db.query(
    `insert into public.sap_postings (case_id, owner_user_id, kind, sap_env, status, sap_docnum, payload, response)
     values ($1, $2, 'AP', 'test', 'prepared', '5501', '{"documentType":"APInvoiceDraft"}'::jsonb, '{"DraftDocEntry":"5501","DocNum":"99"}'::jsonb)`,
    [case1, userA],
  );

  const res = await db.query<{
    result: {
      events: Array<{ case_id: string }>;
      cases: Array<{ id: string }>;
      files: Array<{ case_id: string; content_sha256: string }>;
      postings: Array<{ case_id: string; draftDocEntry: string }>;
      jobs: unknown[];
    };
  }>(
    "select public.grpo_upload_state_bundle($1::uuid, 'TEST_DB', 'test', $2::text[], true) as result",
    [userA, ["174368", "999999"]],
  );
  const bundle = res.rows[0].result;
  assert.equal(bundle.events.length, 1);
  assert.equal(bundle.cases.length, 1);
  assert.equal(bundle.cases[0].id, case1);
  assert.equal(bundle.files.length, 1);
  assert.equal(bundle.files[0].content_sha256, sha);
  assert.equal(bundle.postings.length, 1);
  assert.equal(bundle.postings[0].draftDocEntry, "5501");
  assert.deepEqual(bundle.jobs, []);
});
