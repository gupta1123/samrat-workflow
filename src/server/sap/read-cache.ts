import type { createSupabaseAdminClient } from "@/server/supabase/admin";
import { recordTiming } from "@/server/server-timing";
import type { SapEnvironment } from "./config";

type Db = ReturnType<typeof createSupabaseAdminClient>;

type CacheEntry<T> = {
  payload: T;
  fetchedAt: string;
  expiresAtMs: number;
};

const MAX_L1_ENTRIES = 64;
const l1Cache = new Map<string, CacheEntry<unknown>>();

export function sapReadCacheEnabled() {
  if (process.env.SAP_READ_CACHE_DISABLED === "true") return false;
  const runningTests =
    Boolean(process.env.NODE_TEST_CONTEXT) ||
    process.argv.includes("--test") ||
    process.execArgv.includes("--test");
  if (runningTests && process.env.SAP_READ_CACHE_ENABLE_IN_TEST !== "true") {
    return false;
  }
  return true;
}

export function clearSapReadCache() {
  l1Cache.clear();
}

function fullKey(environment: SapEnvironment, company: string, key: string) {
  return `${environment}:${company}:${key}`;
}

// Share only unfinished company-wide SAP reads. User-specific overlays and
// case-specific decisions must be applied by each caller after the read.
export function sharedSapRead<T>() {
  const pending = new Map<string, Promise<T>>();
  return (
    scope: { environment: SapEnvironment; company: string; key: string },
    load: () => Promise<T>,
  ): Promise<T> => {
    const key = fullKey(scope.environment, scope.company, scope.key);
    const existing = pending.get(key);
    if (existing) return existing;
    const task = Promise.resolve()
      .then(load)
      .finally(() => pending.delete(key));
    pending.set(key, task);
    return task;
  };
}

function readL1<T>(compositeKey: string, now: number): CacheEntry<T> | null {
  const entry = l1Cache.get(compositeKey);
  if (!entry) return null;
  if (entry.expiresAtMs <= now) {
    l1Cache.delete(compositeKey);
    return null;
  }
  l1Cache.delete(compositeKey);
  l1Cache.set(compositeKey, entry);
  return entry as CacheEntry<T>;
}

function writeL1<T>(compositeKey: string, entry: CacheEntry<T>) {
  l1Cache.delete(compositeKey);
  l1Cache.set(compositeKey, entry);
  while (l1Cache.size > MAX_L1_ENTRIES) {
    const oldest = l1Cache.keys().next().value;
    if (oldest === undefined) break;
    l1Cache.delete(oldest);
  }
}

/**
 * Fail-safe two-tier (in-memory L1 + Postgres L2) cache for read-only SAP data.
 * Never throws if the cache table is not yet migrated or temporarily unavailable.
 */
export async function readSapCache<T>(
  db: Db,
  params: {
    key: string;
    environment: SapEnvironment;
    company: string;
    now?: number;
    // Background renewal may require more remaining life than an interactive read.
    minRemainingMs?: number;
    // Only read-only views that explicitly revalidate may use expired data.
    staleForMs?: number;
  },
): Promise<{ payload: T; fetchedAt: string; stale?: true } | null> {
  if (!sapReadCacheEnabled()) return null;
  const startedAt = performance.now();
  const now = params.now ?? Date.now();
  const compositeKey = fullKey(params.environment, params.company, params.key);
  const memoryHit = readL1<T>(compositeKey, now);
  const validUntil = now + (params.minRemainingMs ?? 0);
  if (memoryHit && memoryHit.expiresAtMs > validUntil) {
    recordTiming("sap_cache", performance.now() - startedAt, "L1");
    return { payload: memoryHit.payload, fetchedAt: memoryHit.fetchedAt };
  }

  try {
    const result = await db
      .from("sap_read_cache")
      .select("payload, fetched_at, expires_at")
      .eq("cache_key", compositeKey)
      .eq("sap_env", params.environment)
      .eq("company", params.company)
      .maybeSingle();
    if (result.error || !result.data) {
      recordTiming("sap_cache", performance.now() - startedAt, "miss");
      return null;
    }
    const expiresAtMs = Date.parse(String(result.data.expires_at ?? ""));
    if (!Number.isFinite(expiresAtMs)) {
      recordTiming("sap_cache", performance.now() - startedAt, "miss");
      return null;
    }
    if (expiresAtMs <= now) {
      if (!params.staleForMs || now - expiresAtMs >= params.staleForMs) {
        recordTiming("sap_cache", performance.now() - startedAt, "expired");
        return null;
      }
      // Never promote an expired value to the normal in-memory cache.
      recordTiming("sap_cache", performance.now() - startedAt, "L2-stale");
      return {
        payload: result.data.payload as T,
        fetchedAt: result.data.fetched_at,
        stale: true,
      };
    }
    const fetchedAt = String(
      result.data.fetched_at ?? new Date(now).toISOString(),
    );
    const payload = result.data.payload as T;
    writeL1(compositeKey, { payload, fetchedAt, expiresAtMs });
    if (expiresAtMs <= validUntil) return null;
    recordTiming("sap_cache", performance.now() - startedAt, "L2");
    return { payload, fetchedAt };
  } catch {
    recordTiming("sap_cache", performance.now() - startedAt, "error");
    return null;
  }
}

export async function writeSapCache<T>(
  db: Db,
  params: {
    key: string;
    environment: SapEnvironment;
    company: string;
    payload: T;
    ttlMs: number;
    // The worker and the web process do not share memory.
    publishOnly?: boolean;
    fetchedAt?: string;
    now?: number;
  },
): Promise<void> {
  if (!sapReadCacheEnabled()) return;
  const now = params.now ?? Date.now();
  const fetchedAt = params.fetchedAt ?? new Date(now).toISOString();
  const expiresAtMs = now + Math.max(1_000, params.ttlMs);
  const compositeKey = fullKey(params.environment, params.company, params.key);
  if (!params.publishOnly)
    writeL1(compositeKey, {
      payload: params.payload,
      fetchedAt,
      expiresAtMs,
    });

  try {
    const result = await db.from("sap_read_cache").upsert(
      {
        cache_key: compositeKey,
        sap_env: params.environment,
        company: params.company,
        payload: params.payload as Record<string, unknown>,
        fetched_at: fetchedAt,
        expires_at: new Date(expiresAtMs).toISOString(),
      },
      { onConflict: "cache_key" },
    );
    if (params.publishOnly && !result.error)
      writeL1(compositeKey, {
        payload: params.payload,
        fetchedAt,
        expiresAtMs,
      });
  } catch {
    // Best-effort cache write; live read still succeeded.
  }
}

export const SAP_UDF_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
export const SAP_SERIES_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
export const SAP_OPEN_GRPO_CACHE_TTL_MS = 3 * 60 * 1000;
export const SAP_INSPECTOR_CACHE_TTL_MS = 2 * 60 * 1000;
