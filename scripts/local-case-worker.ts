import { runProductionInvoiceInbox } from "../src/server/ftp-inbox/worker";
import {
  readSapEnvironment,
  sapEnvironmentLabel,
} from "../src/server/sap/config";
import { processCaseJob } from "../src/server/process-job";
import { previewPaths } from "../src/server/pdf-page-preview";
import { processSapMatchJob } from "../src/server/sap/match-job";
import { refreshOpenGrpoSnapshot } from "../src/server/sap/open-grpo-snapshot";
import { warmInvoiceSeries } from "../src/server/sap/invoice-series";
import { createSupabaseAdminClient } from "../src/server/supabase/admin";
import {
  cleanupConsumedUploadParts,
  removeUploadParts,
} from "../src/server/upload-relay";

const IDLE_POLL_MS = 400;
const RECOVERY_INTERVAL_MS = 15 * 1000;
const CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
const SAP_CACHE_REFRESH_INTERVAL_MS = 120 * 1000;
let stopping = false;
let lastRecoveryAt = 0;
let lastCleanupAt = 0;
let lastSapCacheRefreshAt = 0;
let sapCacheRefreshInFlight = false;

function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function nextQueuedJob() {
  const db = createSupabaseAdminClient();
  const prioritizeManual = process.env.AUTOMATIC_INTAKE_ENABLED === "true";
  let query = db
    .from("packet_processing_jobs")
    .select("id,automatic:result->>automaticIntake")
    .eq("status", "queued")
    .lte("next_run_at", new Date().toISOString());
  if (prioritizeManual)
    query = query.order("result->>automaticIntake", {
      ascending: true,
      nullsFirst: true,
    });
  const { data, error } = await query
    .order("next_run_at", { ascending: true })
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();

  if (error) throw error;
  return typeof data?.id === "string"
    ? { id: data.id, automatic: prioritizeManual && data.automatic === "true" }
    : null;
}

async function nextQueuedSapMatchCaseId() {
  const db = createSupabaseAdminClient();
  const { data, error } = await db
    .from("sap_match_jobs")
    .select("case_id")
    .eq("status", "queued")
    .lte("next_run_at", new Date().toISOString())
    .order("next_run_at", { ascending: true })
    .order("requested_at", { ascending: true })
    .limit(1)
    .maybeSingle();

  if (error) throw error;
  return typeof data?.case_id === "string" ? data.case_id : null;
}

async function recoverStaleJobs() {
  const db = createSupabaseAdminClient();
  const [cases, sap] = await Promise.all([
    db.rpc("recover_stale_case_jobs"),
    db.rpc("recover_stale_sap_match_jobs"),
  ]);
  if (cases.error) throw cases.error;
  if (sap.error) throw sap.error;
  lastRecoveryAt = Date.now();
}

async function cleanupOrphanUploads() {
  const db = createSupabaseAdminClient();
  const { data, error } = await db.rpc("orphan_uploads");
  if (error) throw error;

  const assets = (data ?? []) as { id: string; storage_path: string }[];
  if (assets.length) {
    for (const asset of assets) await removeUploadParts(db, asset.storage_path);
    for (let i = 0; i < assets.length; i += 20) {
      const removed = await db.storage
        .from("packet-files")
        .remove(
          assets
            .slice(i, i + 20)
            .flatMap(({ storage_path }) => [
              storage_path,
              ...previewPaths(storage_path),
            ]),
        );
      if (removed.error) throw removed.error;
    }

    const deleted = await db
      .from("storage_assets")
      .delete()
      .in(
        "id",
        assets.map((asset) => asset.id),
      );
    if (deleted.error) throw deleted.error;
  }

  await cleanupConsumedUploadParts(db);
  lastCleanupAt = Date.now();
}

function warmSapReadCacheIfDue() {
  if (sapCacheRefreshInFlight) return;
  const now = Date.now();
  if (now - lastSapCacheRefreshAt < SAP_CACHE_REFRESH_INTERVAL_MS) return;
  lastSapCacheRefreshAt = now;
  sapCacheRefreshInFlight = true;
  const db = createSupabaseAdminClient({ fetchTimeoutMs: 15_000 });
  const environment = readSapEnvironment();
  void refreshOpenGrpoSnapshot(db, environment)
    .catch((error) => {
      const text = error instanceof Error ? error.message : String(error);
      if (!/Missing SAP_SL_|not configured/i.test(text)) {
        console.warn("[sap-cache] Background snapshot refresh failed:", text);
      }
    })
    .finally(() => {
      sapCacheRefreshInFlight = false;
      // Renew the shared catalog off the user path, without holding up
      // receipt refreshes, analysis jobs or the next maintenance cycle.
      if (!stopping)
        void warmInvoiceSeries(db, environment).catch(() => {
          console.warn(
            "[sap-cache] Series warm-up failed. Will retry next cycle.",
          );
        });
    });
}

async function runMaintenanceIfDue() {
  const now = Date.now();
  if (now - lastRecoveryAt >= RECOVERY_INTERVAL_MS) {
    await recoverStaleJobs();
  }
  if (now - lastCleanupAt >= CLEANUP_INTERVAL_MS) {
    await cleanupOrphanUploads();
  }
  warmSapReadCacheIfDue();
}

async function run() {
  console.log("Local case worker ready.");

  let currentEnvironment: ReturnType<typeof readSapEnvironment> | undefined;
  while (!stopping) {
    try {
      const environment = readSapEnvironment();
      if (environment !== currentEnvironment) {
        console.log(
          `[sap-match-worker] Active company: ${sapEnvironmentLabel(environment)}`,
        );
        currentEnvironment = environment;
      }
      await runMaintenanceIfDue();
      const job = await nextQueuedJob();
      const sapCaseId =
        !job || job.automatic ? await nextQueuedSapMatchCaseId() : null;
      if (job && !sapCaseId) {
        const jobId = job.id;
        const startedAt = Date.now();
        console.log(`[case-worker] processing ${jobId}`);
        const result = await processCaseJob(jobId);
        if (result?.skipped) {
          // Another worker may have claimed it, or the database's queue clock
          // may not yet consider it due. A skipped claim is not a completion.
          await wait(IDLE_POLL_MS);
          continue;
        }
        console.log(
          `[case-worker] completed ${jobId} in ${Date.now() - startedAt}ms`,
        );
        continue;
      }

      if (!sapCaseId) {
        await wait(IDLE_POLL_MS);
        continue;
      }
      const startedAt = Date.now();
      console.log(`[sap-match-worker] processing ${sapCaseId}`);
      const result = await processSapMatchJob(sapCaseId);
      if (result.skipped) {
        await wait(IDLE_POLL_MS);
        continue;
      }
      console.log(
        `[sap-match-worker] completed ${sapCaseId} in ${Date.now() - startedAt}ms`,
      );
    } catch (error) {
      console.error(
        "[case-worker] processing failed:",
        error instanceof Error ? error.message : error,
      );
      await wait(1000);
    }
  }
}

let inboxTimer: ReturnType<typeof setTimeout> | undefined;
let inboxFailure: string | undefined;
async function pollInvoiceInbox() {
  try {
    await runProductionInvoiceInbox();
    inboxFailure = undefined;
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : (error as { code?: string })?.code;
    if (message !== inboxFailure)
      console.warn("[invoice-inbox] Check failed:", message ?? "Unknown error");
    inboxFailure = message;
  } finally {
    if (!stopping) inboxTimer = setTimeout(pollInvoiceInbox, 5_000);
  }
}

function stop() {
  stopping = true;
  clearTimeout(inboxTimer);
}

process.on("SIGINT", stop);
process.on("SIGTERM", stop);
if (process.env.FTP_INBOX_ENABLED === "true") void pollInvoiceInbox();
void run().catch((error) => {
  console.error("Local case worker stopped:", error);
  process.exitCode = 1;
});
