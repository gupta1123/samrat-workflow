begin;

-- 1. Speed up Unbilled Receipts live upload/draft overlay (`grpoUploadStates`),
-- which runs on every /sap-inspector/open-grpos request even on SAP cache hits.
create index if not exists case_review_events_grpo_import_lookup
  on public.case_review_events (
    owner_user_id,
    (details->>'docEntry'),
    created_at desc
  )
  where action = 'sap_grpo_pdf_imported';

create index if not exists sap_postings_owner_env_kind_case
  on public.sap_postings (owner_user_id, sap_env, kind, case_id);

create index if not exists sap_match_jobs_owner_case
  on public.sap_match_jobs (owner_user_id, case_id);

create index if not exists case_files_case_sha256
  on public.packet_case_files (case_id, content_sha256);

-- 2. Speed up case directory substring search (`ILIKE '%term%'`) when pg_trgm
-- is available (enabled on Supabase Postgres).
do $$
begin
  create extension if not exists pg_trgm;
  execute 'create index if not exists cases_active_display_name_trgm on public.packet_cases using gin (display_name gin_trgm_ops) where deleted_at is null';
  execute 'create index if not exists cases_active_buyer_name_trgm on public.packet_cases using gin (buyer_name gin_trgm_ops) where deleted_at is null';
  execute 'create index if not exists cases_active_invoice_number_trgm on public.packet_cases using gin (invoice_number gin_trgm_ops) where deleted_at is null';
  execute 'create index if not exists cases_active_po_number_trgm on public.packet_cases using gin (po_number gin_trgm_ops) where deleted_at is null';
exception
  when others then
    -- Minimal test runtimes without pg_trgm still run the rest of the migration.
    null;
end $$;

-- 3. Aggregate persisted mismatch counts in SQL instead of transferring every
-- packet_mismatches row into Node.js for /api/cases.
create or replace function public.case_mismatch_counts(p_case_ids uuid[])
returns table (case_id uuid, mismatch_count bigint)
language sql
stable
set search_path = ''
as $$
  select m.case_id, count(*)::bigint as mismatch_count
  from public.packet_mismatches m
  where m.case_id = any(p_case_ids)
  group by m.case_id;
$$;

-- 4. Compute dashboard KPI totals and N-day daily volume in one SQL query so
-- the dashboard only needs to fetch the 8 most recent case cards.
create or replace function public.dashboard_analytics(
  p_user uuid,
  p_days integer default 15,
  p_tz text default 'Asia/Kolkata'
)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_days integer := greatest(1, least(coalesce(p_days, 15), 90));
  v_tz text := coalesce(nullif(btrim(p_tz), ''), 'Asia/Kolkata');
  v_today date;
  v_start date;
  v_counts jsonb;
  v_issues bigint;
  v_daily jsonb;
begin
  begin
    v_today := (now() at time zone v_tz)::date;
  exception
    when others then
      v_tz := 'UTC';
      v_today := (now() at time zone 'UTC')::date;
  end;
  v_start := v_today - (v_days - 1);

  select jsonb_build_object(
    'total', count(*),
    'review', count(*) filter (where status = 'completed'),
    'processing', count(*) filter (where status = 'processing'),
    'accepted', count(*) filter (where status = 'accepted'),
    'documents', coalesce(sum(document_count), 0),
    'averageRisk', coalesce(
      round(
        avg(risk_score) filter (where status in ('completed', 'accepted', 'rejected'))
      )::integer,
      0
    )
  )
  into v_counts
  from public.packet_cases
  where owner_user_id = p_user
    and deleted_at is null;

  select count(*)
  into v_issues
  from public.packet_mismatches m
  join public.packet_cases c on c.id = m.case_id
  where c.owner_user_id = p_user
    and c.deleted_at is null;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'day', to_char(d.day, 'YYYY-MM-DD'),
        'count', coalesce(v.cnt, 0)
      )
      order by d.day
    ),
    '[]'::jsonb
  )
  into v_daily
  from generate_series(v_start, v_today, interval '1 day') as d(day)
  left join (
    select (created_at at time zone v_tz)::date as day, count(*)::integer as cnt
    from public.packet_cases
    where owner_user_id = p_user
      and deleted_at is null
      and created_at >= (v_start::timestamp at time zone v_tz)
    group by 1
  ) v on v.day = d.day::date;

  return v_counts || jsonb_build_object(
    'issues', coalesce(v_issues, 0),
    'dailyVolume', v_daily
  );
end;
$$;

-- 5. Fetch Unbilled Receipts upload/draft/match state in ONE DB round-trip
-- instead of 3 sequential queries (case_review_events -> packet_cases ->
-- files/postings/jobs).
create or replace function public.grpo_upload_state_bundle(
  p_user uuid,
  p_company text,
  p_environment text,
  p_entries text[],
  p_include_summary boolean default false
)
returns jsonb
language sql
stable
set search_path = ''
as $$
  with matched_events as (
    select e.case_id, e.details, e.created_at
    from public.case_review_events e
    where e.owner_user_id = p_user
      and e.action = 'sap_grpo_pdf_imported'
      and e.details @> jsonb_build_object('company', p_company, 'environment', p_environment)
      and (e.details->>'docEntry') = any(p_entries)
    order by e.created_at desc
  ),
  matched_cases as (
    select
      c.id,
      c.status,
      c.deleted_at,
      c.created_at,
      c.processing_meta->'sapOriginCreatedAt' as "sapOriginCreatedAt"
    from public.packet_cases c
    where c.owner_user_id = p_user
      and c.id in (select distinct me.case_id from matched_events me)
  ),
  matched_files as (
    select f.case_id, f.content_sha256
    from public.packet_case_files f
    where f.case_id in (select mc.id from matched_cases mc)
  ),
  matched_postings as (
    select
      p.case_id,
      p.status,
      p.sap_docnum,
      p.payload->>'draftSubmissionPending' as "draftSubmissionPending",
      p.payload->>'documentType' as "documentType",
      p.response->>'DocEntry' as "docEntry",
      p.response->>'DraftDocEntry' as "draftDocEntry",
      p.response->>'DocNum' as "docNum"
    from public.sap_postings p
    where p.owner_user_id = p_user
      and p.kind = 'AP'
      and p.sap_env = p_environment
      and p.case_id in (select mc.id from matched_cases mc)
  ),
  matched_jobs as (
    select
      j.case_id,
      j.updated_at,
      j.status,
      j.result->>'sapEnv' as env,
      j.result->>'available' as available,
      j.result->'result'->>'status' as "matchStatus",
      j.result->'result'->>'method' as method,
      j.result->'result'->'open'->0->>'id' as "firstIssue",
      j.result->'result'->'payload'->>'cardCode' as card,
      j.result->'invoice'->>'total' as total,
      j.result->'invoice'->>'currency' as currency
    from public.sap_match_jobs j
    where p_include_summary
      and j.owner_user_id = p_user
      and j.case_id in (select mc.id from matched_cases mc)
  )
  select jsonb_build_object(
    'events', coalesce((select jsonb_agg(jsonb_build_object('case_id', case_id, 'details', details) order by created_at desc) from matched_events), '[]'::jsonb),
    'cases', coalesce((select jsonb_agg(to_jsonb(mc)) from matched_cases mc), '[]'::jsonb),
    'files', coalesce((select jsonb_agg(to_jsonb(mf)) from matched_files mf), '[]'::jsonb),
    'postings', coalesce((select jsonb_agg(to_jsonb(mp)) from matched_postings mp), '[]'::jsonb),
    'jobs', coalesce((select jsonb_agg(to_jsonb(mj)) from matched_jobs mj), '[]'::jsonb)
  );
$$;

do $$
declare
  f record;
begin
  for f in
    select p.oid::regprocedure as signature
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in ('case_mismatch_counts', 'dashboard_analytics', 'grpo_upload_state_bundle')
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f.signature);
    execute format('grant execute on function %s to service_role', f.signature);
  end loop;
end $$;

analyze public.packet_cases;
analyze public.packet_mismatches;
analyze public.case_review_events;
analyze public.sap_postings;
analyze public.sap_match_jobs;

commit;
