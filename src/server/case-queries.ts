import { createSupabaseAdminClient } from "./supabase/admin";
import { createSupabaseServerClient } from "./supabase/server";
import { dbCheck, mapCase, ownedCase, uuid } from "./api/helpers";
import { timeSpan } from "./server-timing";
import { resolvePacketIntelligence } from "@/lib/packet-intelligence";
import { readComparisonOptions } from "@/server/comparison";
import { readStoredLineItems, stripStoredLineItems } from "@/server/line-items";
import { readStoredLogisticsRows } from "@/lib/extracted-source-rows";
import { storedSupplyNature } from "@/lib/supply-nature";
import { groupDocumentsForVerification } from "@/server/services/verification";
import type { CaseDoc } from "@/types/pipeline";
import { caseFileContentUrl } from "@/server/case-files";
import {
  FILE_CHUNK_BYTES,
  FILE_DOWNLOAD_CHUNK_BYTES,
} from "@/lib/file-transfer";
import { getPersistedCaseIssueCount } from "@/lib/case-issues";
import { refreshEWayBillValidityIssues } from "@/server/eway-bill-validity";
import type { SavedCaseDetail, SavedCaseRecord } from "@/lib/case-persistence";

type Db = ReturnType<typeof createSupabaseAdminClient>;

const CASE_LIST_COLUMNS =
  "id,slug,display_name,buyer_name,po_number,invoice_number,status,risk_score,upload_count,document_count,mismatch_count,created_at,deleted_at,review_flow,supply_kind,receiverName:processing_meta->>receiverName,caseCategory:processing_meta->>caseCategory";

type CaseListRow = Parameters<typeof mapCase>[0] & {
  receiverName?: string;
  caseCategory?: string;
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function isMissingRpc(err: { code?: string; message?: string } | null) {
  return Boolean(
    err &&
      (err.code === "PGRST202" ||
        err.code === "42883" ||
        /could not find the function|does not exist|unsupported fixture rpc/i.test(
          err.message ?? "",
        )),
  );
}

/**
 * Verifies the current browser session on the server using local JWKS
 * validation (`getClaims`). Returns `null` safely if unauthenticated or
 * misconfigured so Server Components can gracefully fall back to client load.
 */
export async function getAuthenticatedServerUserId(): Promise<string | null> {
  try {
    const client = await createSupabaseServerClient();
    const { data, error } = await client.auth.getClaims();
    if (error) return null;
    const sub = data?.claims?.sub;
    return typeof sub === "string" &&
      sub.length > 0 &&
      data?.claims?.is_anonymous !== true
      ? sub
      : null;
  } catch {
    return null;
  }
}

export async function loadCasesPageData(
  db: Db,
  user: string,
  params: {
    summaryOnly?: boolean;
    limit?: number;
    page?: number;
    scope?: string | null;
    status?: string | null;
    q?: string | null;
    sort?: string | null;
  },
) {
  const summaryOnly = Boolean(params.summaryOnly);
  const limit = Math.min(500, Math.max(1, Math.floor(params.limit ?? 25)));
  const page = Math.min(100000, Math.max(1, Math.floor(params.page ?? 1)));

  let query = db
    .from("packet_cases")
    .select(summaryOnly ? CASE_LIST_COLUMNS : "*", { count: "exact" })
    .eq("owner_user_id", user);
  query =
    params.scope === "deleted"
      ? query.not("deleted_at", "is", null)
      : query.is("deleted_at", null);

  const statuses: Record<string, string[]> = {
    pending: ["draft"],
    in_review: ["processing", "completed"],
    completed: ["accepted"],
    failed: ["failed", "rejected"],
  };
  const statusList = statuses[params.status || ""];
  if (statusList) query = query.in("status", statusList);

  const text = (params.q || "")
    .trim()
    .slice(0, 120)
    .replace(/[,()%"\\]/g, " ");
  if (text) {
    query = query.or(
      `display_name.ilike.%${text}%,buyer_name.ilike.%${text}%,invoice_number.ilike.%${text}%,po_number.ilike.%${text}%`,
    );
  }

  const sort = params.sort;
  query = query
    .order(sort === "name" ? "display_name" : "created_at", {
      ascending: sort === "oldest" || sort === "name",
    })
    .order("id");

  const { data, error, count } = await timeSpan("db_cases", async () =>
    query
      .range((page - 1) * limit, page * limit - 1)
      .overrideTypes<CaseListRow[], { merge: false }>(),
  );
  dbCheck(error);
  const rows = data ?? [];
  const caseIds = rows.map((entry) => entry.id);

  const fallbackIds = summaryOnly
    ? rows
        .filter((row) => {
          const name = row.display_name?.trim();
          return (
            !name ||
            name === "Case" ||
            name === "New case" ||
            (!row.invoice_number && !row.po_number)
          );
        })
        .map((row) => row.id)
    : [];

  const loadMismatchCounts = async () => {
    if (!caseIds.length) return new Map<string, number>();
    const rpcResult = await db.rpc("case_mismatch_counts", {
      p_case_ids: caseIds,
    });
    if (!rpcResult.error && Array.isArray(rpcResult.data)) {
      const counts = new Map<string, number>();
      for (const item of rpcResult.data as Array<{
        case_id?: string;
        mismatch_count?: number | string;
      }>) {
        if (item.case_id) {
          counts.set(item.case_id, Number(item.mismatch_count ?? 0));
        }
      }
      return counts;
    }
    if (!isMissingRpc(rpcResult.error)) dbCheck(rpcResult.error);
    const fallback = await db
      .from("packet_mismatches")
      .select("case_id")
      .in("case_id", caseIds);
    dbCheck(fallback.error);
    const counts = new Map<string, number>();
    for (const issue of fallback.data ?? []) {
      counts.set(issue.case_id, (counts.get(issue.case_id) ?? 0) + 1);
    }
    return counts;
  };

  const [persistedIssueCounts, identityEvidence] = await timeSpan(
    "db_enrich",
    () =>
      Promise.all([
        loadMismatchCounts(),
        fallbackIds.length
          ? db
              .from("packet_cases")
              .select(
                "id,documentAudits:processing_meta->extractionReview->documentAudits,verificationGroups:processing_meta->verificationGroups",
              )
              .eq("owner_user_id", user)
              .in("id", fallbackIds)
          : { data: [], error: null },
      ]),
  );
  dbCheck(identityEvidence.error);

  const identityByCase = new Map(
    (identityEvidence.data ?? []).map((row) => [row.id, row]),
  );
  const totalPages = Math.max(1, Math.ceil((count || 0) / limit));

  return {
    cases: rows.map((entry) => {
      const identity = identityByCase.get(entry.id);
      const result = mapCase(
        summaryOnly
          ? {
              ...entry,
              processing_meta: {
                receiverName: entry.receiverName,
                caseCategory: entry.caseCategory,
                extractionReview: {
                  documentAudits: identity?.documentAudits,
                },
                verificationGroups: identity?.verificationGroups,
              },
            }
          : entry,
      );
      return {
        ...result,
        ...(summaryOnly
          ? {
              processingMeta: {
                receiverName: result.receiverName,
                caseCategory: result.category,
              },
            }
          : {}),
        mismatchCount: persistedIssueCounts.get(entry.id) ?? 0,
      };
    }) as SavedCaseRecord[],
    page,
    pageSize: limit,
    totalCount: count ?? rows.length,
    totalPages,
    hasMore: page < totalPages,
    nextCursor: null,
  };
}

export type ServerDashboardInitialData = {
  cases: SavedCaseRecord[];
  totalCases: number;
  counts: {
    total?: number;
    review?: number;
    processing?: number;
    accepted?: number;
    documents?: number;
    issues?: number;
    averageRisk?: number;
    dailyVolume?: Array<{ day: string; count: number }>;
  };
  analytics: {
    documents: number;
    issues: number;
    averageRisk: number;
    dailyVolume: Array<{ day: string; count: number }>;
  } | null;
};

export async function loadDashboardInitialDataServer(
  db: Db,
  user: string,
  days = 15,
  tz = "Asia/Kolkata",
): Promise<ServerDashboardInitialData> {
  const [recentPage, analyticsResult] = await Promise.all([
    loadCasesPageData(db, user, {
      scope: "active",
      summaryOnly: true,
      limit: 8,
      page: 1,
    }),
    db.rpc("dashboard_analytics", {
      p_user: user,
      p_days: days,
      p_tz: tz,
    }),
  ]);

  if (
    !analyticsResult.error &&
    analyticsResult.data &&
    Array.isArray(
      (analyticsResult.data as { dailyVolume?: unknown }).dailyVolume,
    )
  ) {
    const summary =
      analyticsResult.data as ServerDashboardInitialData["counts"];
    return {
      cases: recentPage.cases,
      totalCases:
        summary.total ?? recentPage.totalCount ?? recentPage.cases.length,
      counts: summary,
      analytics: {
        documents: Number(summary.documents ?? 0),
        issues: Number(summary.issues ?? 0),
        averageRisk: Number(summary.averageRisk ?? 0),
        dailyVolume: summary.dailyVolume ?? [],
      },
    };
  }

  // Graceful fallback before the 20261217160000 migration is applied.
  const [countsRes, fullPage] = await Promise.all([
    db.rpc("case_counts", { p_user: user }),
    (recentPage.totalCount ?? recentPage.cases.length) <=
    recentPage.cases.length
      ? Promise.resolve(recentPage)
      : loadCasesPageData(db, user, {
          scope: "active",
          summaryOnly: true,
          limit: 500,
          page: 1,
        }),
  ]);
  const counts = (countsRes.data ?? {}) as ServerDashboardInitialData["counts"];
  return {
    cases: fullPage.cases,
    totalCases: counts.total ?? fullPage.totalCount ?? fullPage.cases.length,
    counts,
    analytics: null,
  };
}

function splitShipmentIndex(
  processingMeta: unknown,
  caseId: string,
): Map<string, number> {
  const splitAnalysis = record(record(processingMeta).splitAnalysis);
  const groupCount = Number(splitAnalysis.groupCount);
  if (!Number.isFinite(groupCount) || groupCount < 2) return new Map();

  const indexes = new Map<string, number>();
  const currentIndex = Number(splitAnalysis.groupIndex);
  if (Number.isFinite(currentIndex) && currentIndex > 0) {
    indexes.set(caseId, currentIndex);
  }
  const siblings = splitAnalysis.siblingCases;
  if (Array.isArray(siblings)) {
    for (const sibling of siblings) {
      const entry = record(sibling);
      const id = String(entry.id ?? "").trim();
      const index = Number(entry.groupIndex);
      if (id && Number.isFinite(index) && index > 0) indexes.set(id, index);
    }
  }
  return indexes;
}

export async function loadCaseDetailServer(
  db: Db,
  user: string,
  id: string,
): Promise<SavedCaseDetail> {
  const row = await ownedCase(db, user, id);
  const caseUuid = uuid(id);
  const shipmentIndexes = splitShipmentIndex(row.processing_meta, id);
  const duplicateCasesPromise = row.upload_fingerprint
    ? db
        .from("packet_cases")
        .select("id, display_name, status, created_at")
        .eq("owner_user_id", user)
        .eq("upload_fingerprint", row.upload_fingerprint)
        .neq("id", id)
        .is("deleted_at", null)
        .order("created_at")
    : Promise.resolve({ data: [], error: null });
  const shipmentCasesPromise =
    shipmentIndexes.size > 1
      ? db
          .from("packet_cases")
          .select(
            "id, display_name, buyer_name, invoice_number, status, document_count, mismatch_count, processing_meta",
          )
          .eq("owner_user_id", user)
          .in("id", Array.from(shipmentIndexes.keys()))
          .is("deleted_at", null)
      : Promise.resolve({ data: [], error: null });

  const [
    files,
    documents,
    initialMismatches,
    duplicateCasesResult,
    shipmentCasesResult,
  ] = await timeSpan("db_case_data", () =>
    Promise.all([
      db
        .from("packet_case_files")
        .select(
          "id, original_name, storage_bucket, storage_path, mime_type, size_bytes, content_sha256, created_at",
        )
        .eq("case_id", caseUuid)
        .order("created_at"),
      db
        .from("packet_documents")
        .select(
          "id, client_document_id, source_file_name, source_hint, document_type, title, page_count, extracted_fields, markdown, created_at",
        )
        .eq("case_id", caseUuid)
        .order("created_at"),
      db
        .from("packet_mismatches")
        .select(
          "id, client_mismatch_id, field_name, values_json, analysis, fix_plan, resolution_status, resolved_at, created_at",
        )
        .eq("case_id", caseUuid)
        .order("created_at"),
      duplicateCasesPromise,
      shipmentCasesPromise,
    ]),
  );
  [
    files.error,
    documents.error,
    initialMismatches.error,
    duplicateCasesResult.error,
    shipmentCasesResult.error,
  ].forEach(dbCheck);

  const ewayUpdated = await timeSpan("eway_refresh", () =>
    refreshEWayBillValidityIssues(db, row, new Date(), documents.data ?? []),
  );
  const mismatches = ewayUpdated
    ? await db
        .from("packet_mismatches")
        .select(
          "id, client_mismatch_id, field_name, values_json, analysis, fix_plan, resolution_status, resolved_at, created_at",
        )
        .eq("case_id", caseUuid)
        .order("created_at")
    : initialMismatches;
  dbCheck(mismatches.error);

  const documentResults = documents.data!.map((d) => ({
    id: d.id,
    clientDocumentId: d.client_document_id,
    sourceFileName: d.source_file_name,
    sourceHint: d.source_hint,
    documentType: d.document_type,
    title: d.title,
    pageCount: d.page_count,
    extractedFields: stripStoredLineItems(d.extracted_fields),
    lineItems: readStoredLineItems(d.extracted_fields),
    logisticsRows: readStoredLogisticsRows(d.extracted_fields),
    supplyNature: storedSupplyNature(d.extracted_fields),
    markdown: d.markdown,
    createdAt: d.created_at,
  }));
  const mismatchResults = mismatches.data!.map((m) => ({
    id: m.id,
    clientMismatchId: m.client_mismatch_id,
    fieldName: m.field_name,
    values: Array.isArray(m.values_json) ? m.values_json : [],
    analysis: m.analysis,
    fixPlan: m.fix_plan,
    resolutionStatus: m.resolution_status as "pending" | "accepted" | "rejected",
    resolvedAt: m.resolved_at,
    createdAt: m.created_at,
  }));

  const processingMeta = record(row.processing_meta);
  const comparisonOptions = readComparisonOptions(
    processingMeta.comparisonOptions,
  );
  const caseDocuments: CaseDoc[] = documentResults.map((document) => ({
    id: document.clientDocumentId || document.id,
    type: document.documentType as CaseDoc["type"],
    supplyNature: document.supplyNature,
    title: document.title,
    pages: Math.max(1, document.pageCount || 1),
    fields: document.extractedFields as CaseDoc["fields"],
    lineItems: document.lineItems,
    logisticsRows: document.logisticsRows,
    md: document.markdown,
    sourceFileName: document.sourceFileName || undefined,
    sourceHint: document.sourceHint || undefined,
  }));
  const verificationGroups = caseDocuments.length
    ? groupDocumentsForVerification(caseDocuments, comparisonOptions).map(
        ({ group }) => group,
      )
    : [];

  const duplicateCases = (duplicateCasesResult.data ?? []).map((entry) => ({
    id: entry.id,
    displayName: entry.display_name,
    status: entry.status,
    createdAt: entry.created_at,
  }));
  const shipmentCases = (shipmentCasesResult.data ?? [])
    .map((entry) => ({
      id: entry.id,
      displayName: entry.display_name,
      buyerName: entry.buyer_name,
      invoiceNumber: entry.invoice_number,
      status: entry.status,
      documentCount: entry.document_count,
      mismatchCount: entry.mismatch_count,
      shipmentIndex: shipmentIndexes.get(entry.id) ?? Number.MAX_SAFE_INTEGER,
      isCurrent: entry.id === id,
    }))
    .sort((left, right) => left.shipmentIndex - right.shipmentIndex);

  const fileResults = files.data!.map((f) => ({
    id: f.id,
    originalName: f.original_name,
    storageBucket: f.storage_bucket,
    storagePath: f.storage_path,
    mimeType: f.mime_type,
    sizeBytes: f.size_bytes,
    sha256: f.content_sha256 ?? null,
    chunkSize: FILE_CHUNK_BYTES,
    downloadChunkSize: FILE_DOWNLOAD_CHUNK_BYTES,
    createdAt: f.created_at,
    signedUrl: caseFileContentUrl(id, f.id),
  }));
  const caseResult = {
    ...mapCase(row),
    mismatchCount: getPersistedCaseIssueCount(mismatchResults),
  };

  return {
    case: caseResult,
    files: fileResults,
    documents: documentResults,
    mismatches: mismatchResults,
    packetIntelligence: caseDocuments.length
      ? resolvePacketIntelligence({
          documents: documentResults,
          mismatches: mismatchResults,
          processingMeta: {
            ...processingMeta,
            ...(row.upload_fingerprint
              ? { uploadFingerprint: row.upload_fingerprint }
              : {}),
          },
          duplicateCases,
          verificationGroups,
        })
      : null,
    shipmentCases,
  };
}
