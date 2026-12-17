import { isUnresolvedPricePrompt } from "@/lib/sap-match/engine";
import {
  readSapEnvironment,
  sapCaseEnvironment,
  sapCaseOrigin,
  type SapEnvironment,
} from "./config";
import { createHash } from "node:crypto";
import { ApiError, dbCheck } from "@/server/api/helpers";
import { verifyUploads } from "@/server/uploads";
import type { createSupabaseAdminClient } from "@/server/supabase/admin";
import type { GrpoUploadState } from "@/lib/grpo-import";
import type { SapInspectorRecord } from "@/lib/sap-inspector";

type Db = ReturnType<typeof createSupabaseAdminClient>;
export function importAssetId(
  user: string,
  company: string,
  entry: number,
  day: string,
  index: number,
  session = "",
) {
  const h = createHash("sha256")
    .update(
      JSON.stringify([
        "sap-grpo-pdf-v1",
        user,
        company,
        entry,
        day,
        index,
        session,
      ]),
    )
    .digest("hex")
    .slice(0, 32)
    .split("");
  h[12] = "5";
  h[16] = "8";
  const v = h.join("");
  return `${v.slice(0, 8)}-${v.slice(8, 12)}-${v.slice(12, 16)}-${v.slice(16, 20)}-${v.slice(20)}`;
}
export function importDay(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    throw new ApiError("Invalid import session.");
  const elapsed = Date.now() - Date.parse(value + "T00:00:00Z");
  if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed >= 2 * 86400000)
    throw new ApiError("Import session expired. Refresh and retry.", 409);
  return value;
}
export async function grpoUploadStates(
  db: Db,
  user: string,
  company: string,
  records: Pick<SapInspectorRecord, "docEntry">[],
  environment: SapEnvironment = readSapEnvironment(),
  includeSummary = false,
) {
  const entries = records
    .map((r) => r.docEntry)
    .filter((id): id is string => !!id);
  const states: Record<string, GrpoUploadState> = {};
  if (!entries.length) return states;

  type EventRow = {
    case_id: string;
    details: Record<string, unknown> | null;
  };
  type CaseRow = {
    id: string;
    status: string;
    deleted_at: string | null;
    created_at: string;
    sapOriginCreatedAt?: unknown;
  };
  type FileRow = { case_id: string; content_sha256: string | null };
  type PostingRow = {
    case_id: string;
    status: string;
    sap_docnum: string | null;
    draftSubmissionPending?: unknown;
    documentType?: unknown;
    docEntry?: unknown;
    draftDocEntry?: unknown;
    docNum?: unknown;
  };
  type JobRow = {
    case_id: string;
    updated_at: string;
    status: string;
    env?: string | null;
    available?: string | null;
    matchStatus?: string | null;
    method?: string | null;
    firstIssue?: string | null;
    card?: string | null;
    total?: string | null;
    currency?: string | null;
  };

  let eventRows: EventRow[] = [];
  let caseRows: CaseRow[] = [];
  let fileRows: FileRow[] = [];
  let postingRows: PostingRow[] | null = null;
  let postingsError: { message: string; code?: string } | null = null;
  let jobRows: JobRow[] | null = null;

  // Fast path: 1 round-trip via grpo_upload_state_bundle RPC when migrated.
  // Any RPC error (e.g. unapplied migration or test mock) falls back cleanly
  // to the 3-hop path, which still enforces strict dbCheck on real DB errors.
  let usedBundle = false;
  if (typeof db.rpc === "function") {
    const bundle = await db.rpc("grpo_upload_state_bundle", {
      p_user: user,
      p_company: company,
      p_environment: environment,
      p_entries: entries,
      p_include_summary: includeSummary,
    });
    if (
      !bundle.error &&
      bundle.data &&
      typeof bundle.data === "object" &&
      Array.isArray((bundle.data as { events?: unknown }).events)
    ) {
      const data = bundle.data as {
        events: EventRow[];
        cases: CaseRow[];
        files: FileRow[];
        postings: PostingRow[];
        jobs: JobRow[];
      };
      eventRows = data.events;
      caseRows = data.cases ?? [];
      fileRows = data.files ?? [];
      postingRows = data.postings ?? [];
      jobRows = includeSummary ? (data.jobs ?? []) : null;
      usedBundle = true;
    }
  }

  if (!usedBundle) {
    const events = await db
      .from("case_review_events")
      .select("case_id,details")
      .eq("owner_user_id", user)
      .eq("action", "sap_grpo_pdf_imported")
      .contains("details", { company, environment })
      .in("details->>docEntry", entries)
      .order("created_at", { ascending: false });
    dbCheck(events.error);
    if (!events.data?.length) return states;
    eventRows = events.data as EventRow[];
    const cases = await db
      .from("packet_cases")
      .select(
        "id,status,deleted_at,created_at,sapOriginCreatedAt:processing_meta->sapOriginCreatedAt",
      )
      .eq("owner_user_id", user)
      .in("id", [...new Set(eventRows.map((e) => e.case_id))]);
    dbCheck(cases.error);
    if (!cases.data?.length) return states;
    caseRows = cases.data as CaseRow[];
    // These queries are scoped to the same already owner-checked cases.
    const ids = caseRows.map((c) => c.id);
    const [files, postings, jobs] = await Promise.all([
      db
        .from("packet_case_files")
        .select("case_id,content_sha256")
        .in("case_id", ids),
      db
        .from("sap_postings")
        .select(
          "case_id,status,sap_docnum,draftSubmissionPending:payload->>draftSubmissionPending,documentType:payload->>documentType,docEntry:response->>DocEntry,draftDocEntry:response->>DraftDocEntry,docNum:response->>DocNum",
        )
        .eq("owner_user_id", user)
        .eq("kind", "AP")
        .eq("sap_env", environment)
        .in("case_id", ids),
      // Read just the saved match summary for the list, never the SAP evidence.
      includeSummary
        ? db
            .from("sap_match_jobs")
            .select(
              "case_id,updated_at,status,env:result->>sapEnv,available:result->>available,matchStatus:result->result->>status,method:result->result->>method,firstIssue:result->result->open->0->>id,card:result->result->payload->>cardCode,total:result->invoice->>total,currency:result->invoice->>currency",
            )
            .eq("owner_user_id", user)
            .in("case_id", ids)
        : null,
    ]);
    dbCheck(files.error);
    fileRows = (files.data ?? []) as FileRow[];
    postingsError = postings.error;
    postingRows = (postings.data ?? []) as PostingRow[];
    jobRows = (jobs?.data ?? null) as JobRow[] | null;
  }

  if (!eventRows.length || !caseRows.length) return states;
  const caseById = new Map(caseRows.map((c) => [c.id, c]));
  const hashesByCase = new Map<string, Set<string>>();
  for (const f of fileRows) {
    if (!f.content_sha256) continue;
    let set = hashesByCase.get(f.case_id);
    if (!set) {
      set = new Set();
      hashesByCase.set(f.case_id, set);
    }
    set.add(f.content_sha256);
  }
  for (const event of eventRows) {
    const c = caseById.get(event.case_id);
    const entry = String(event.details?.docEntry);
    const hashes = event.details?.sha256s;
    const stored = hashesByCase.get(event.case_id);
    if (
      !c ||
      !stored ||
      sapCaseEnvironment(sapCaseOrigin(c.created_at, c)) !== environment ||
      !Array.isArray(hashes) ||
      !hashes.length ||
      !hashes.every((h) => typeof h === "string" && stored.has(h))
    )
      continue;
    if (!states[entry] || (states[entry].deleted && !c.deleted_at))
      states[entry] = {
        caseId: c.id,
        status: c.status,
        deleted: !!c.deleted_at,
        ...(event.details?.automatic === true ? { automatic: true } : {}),
        sapDraft: { status: "unavailable" },
      };
  }
  const linked = Object.values(states);
  if (!linked.length) return states;
  // Missing posting data must never become a false "Not drafted" badge.
  if (postingsError) {
    console.error("Could not read SAP draft status for imported receipts");
    return states;
  }
  const positiveId = (value: unknown) => {
    const n =
      typeof value === "number" || typeof value === "string"
        ? Number(value)
        : NaN;
    return Number.isSafeInteger(n) && n > 0 ? String(n) : undefined;
  };
  const byCase = new Map(
    postingRows?.map((posting) => [posting.case_id, posting]),
  );
  const summaries = new Map(jobRows?.map((job) => [job.case_id, job]));
  // Only fetch open checks for old material reviews that could be price-only.
  // Keep large receipt and item candidate lists out of the normal list query.
  const oldReviews = linked
    .filter((state) => {
      const job = summaries.get(state.caseId);
      return (
        state.status === "accepted" &&
        !state.deleted &&
        job?.method === "3-way" &&
        job.matchStatus === "review" &&
        job.firstIssue?.startsWith("rate-") &&
        job.status === "succeeded" &&
        (job.env ?? "test") === environment &&
        job.available === "true"
      );
    })
    .map((state) => state.caseId);
  if (oldReviews.length) {
    const reviews = await db
      .from("sap_match_jobs")
      .select("case_id,updated_at,issues:result->result->open")
      .eq("owner_user_id", user)
      .eq("status", "succeeded")
      .in("case_id", oldReviews);
    for (const row of reviews.data ?? []) {
      const job = summaries.get(row.case_id);
      if (
        job &&
        job.updated_at === row.updated_at &&
        Array.isArray(row.issues) &&
        row.issues.length &&
        row.issues.every(isUnresolvedPricePrompt)
      ) {
        job.matchStatus = "ready";
      }
    }
  }
  for (const state of linked) {
    const job = summaries.get(state.caseId);
    if (job && ["queued", "running"].includes(job.status)) {
      state.match = { state: "working", amount: null, currency: null };
    } else if (job && (job.env ?? "test") === environment) {
      const valid = job.status === "succeeded" && job.available === "true";
      state.match = {
        state:
          valid && job.matchStatus === "ready" && job.card ? "ready" : "review",
        amount:
          valid && job.total && Number.isFinite(Number(job.total))
            ? Number(job.total)
            : null,
        currency: valid ? (job.currency ?? null) : null,
      };
    }
    const posting = byCase.get(state.caseId);
    if (posting?.draftSubmissionPending === "true") continue;
    if (!posting || ["failed", "blocked"].includes(posting.status)) {
      state.sapDraft = { status: "not_created" };
      continue;
    }
    const docEntry =
      positiveId(posting.draftDocEntry) ??
      positiveId(posting.docEntry) ??
      positiveId(posting.sap_docnum);
    if (!docEntry) continue;
    if (posting.status === "posted") {
      state.sapDraft = { status: "posted" };
    } else if (
      posting.status === "prepared" &&
      posting.documentType === "APInvoiceDraft"
    ) {
      state.sapDraft = {
        status: "created",
        docEntry,
        docNum: positiveId(posting.docNum),
      };
    }
  }
  return states;
}
export { storeImportedPdf as storeGrpoPdf } from "@/server/imported-pdf";
export async function attachGrpoPdfs(
  db: Db,
  user: string,
  ids: string[],
  source: {
    company: string;
    docEntry: number;
    docNum: number;
    environment?: SapEnvironment;
    automatic?: true;
  },
) {
  const environment = source.environment ?? readSapEnvironment();
  await verifyUploads(db, user, ids);
  const imported = await db
    .from("storage_assets")
    .select("content_sha256")
    .eq("owner_user_id", user)
    .in("id", ids);
  dbCheck(imported.error);
  const hashes = imported.data!.map((a) => a.content_sha256);
  const candidates = await db
    .from("packet_case_files")
    .select(
      "case_id,content_sha256,packet_cases!inner(owner_user_id,deleted_at,created_at,processing_meta)",
    )
    .eq("packet_cases.owner_user_id", user)
    .is("packet_cases.deleted_at", null)
    .in("content_sha256", hashes);
  dbCheck(candidates.error);
  const matchingFiles = (candidates.data ?? []).filter((file) => {
    const related: unknown = file.packet_cases;
    const joined = Array.isArray(related) ? related[0] : related;
    const row = joined as {
      created_at: unknown;
      processing_meta: unknown;
    } | null;
    if (!row) return false;
    return (
      sapCaseEnvironment(sapCaseOrigin(row.created_at, row.processing_meta)) ===
      environment
    );
  });
  // Exact byte matches also recognize a manually uploaded case containing extra documents.
  let caseId = [...new Set(matchingFiles.map((f) => f.case_id))].find((id) =>
    hashes.every((h) =>
      matchingFiles.some((f) => f.case_id === id && f.content_sha256 === h),
    ),
  );
  if (!caseId) {
    const attach = (allowDuplicate: boolean) =>
      db.rpc("attach_case_uploads", {
        p_user: user,
        p_upload_ids: ids,
        p_case_id: null,
        p_mode: "append",
        p_allow_duplicate: allowDuplicate,
      });
    let attached = await attach(false);
    dbCheck(attached.error);
    const duplicate = attached.data?.duplicateCase;
    if (duplicate && sapCaseEnvironment(duplicate.createdAt) !== environment) {
      // The same deterministic receipt batch is serialized by the existing RPC.
      attached = await attach(true);
      dbCheck(attached.error);
    }
    caseId = attached.data?.case?.id ?? attached.data?.duplicateCase?.id;
  }
  if (!caseId)
    throw new ApiError(
      "The PDFs were saved but the case could not be confirmed. Retry.",
      503,
    );
  const owned = await db
    .from("packet_cases")
    .select("id,status,deleted_at,created_at,processing_meta")
    .eq("id", caseId)
    .eq("owner_user_id", user)
    .maybeSingle();
  dbCheck(owned.error);
  if (!owned.data || owned.data.deleted_at)
    throw new ApiError(
      "This case is in Recycle Bin. Restore it before continuing.",
      409,
    );
  if (
    sapCaseEnvironment(
      sapCaseOrigin(owned.data.created_at, owned.data.processing_meta),
    ) !== environment
  )
    throw new ApiError(
      "This PDF belongs to a case from another SAP environment. Start a fresh import.",
      409,
    );
  const files = await db
    .from("packet_case_files")
    .select("content_sha256")
    .eq("case_id", caseId);
  dbCheck(files.error);
  if (!hashes.every((h) => files.data?.some((f) => f.content_sha256 === h)))
    throw new ApiError(
      "The imported PDFs are no longer attached to this case. Start a fresh import.",
      409,
    );
  const event = await db.from("case_review_events").insert({
    case_id: caseId,
    owner_user_id: user,
    action: "sap_grpo_pdf_imported",
    details: {
      ...source,
      environment,
      uploadIds: ids,
      sha256s: hashes,
    },
  });
  dbCheck(event.error);
  return { caseId, status: owned.data.status };
}
