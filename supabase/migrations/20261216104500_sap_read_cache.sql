begin;

-- Shared read-only cache for slow SAP metadata (OPCH UDF definitions, GST
-- numbering series) and inspector/unbilled-receipt snapshots. Service-role only;
-- user-specific upload/draft states are always overlaid live from Postgres.
create table if not exists public.sap_read_cache (
  cache_key text primary key,
  sap_env text not null check (sap_env in ('test', 'live')),
  company text not null,
  payload jsonb not null,
  fetched_at timestamptz not null default now(),
  expires_at timestamptz not null
);

create index if not exists sap_read_cache_expires
  on public.sap_read_cache(expires_at);

alter table public.sap_read_cache enable row level security;
revoke all on public.sap_read_cache from public, anon, authenticated;
grant all on public.sap_read_cache to service_role;

commit;
