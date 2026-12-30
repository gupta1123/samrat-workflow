import type { createSupabaseAdminClient } from "@/server/supabase/admin";
import type { SapInspectorRecord } from "@/lib/sap-inspector";
import { normalizeSapInspectorRecords } from "@/lib/sap-inspector";
import { grpoPageRows } from "@/lib/sap-grpo-inspector";
import type {
  GrpoAutomaticStatus,
  GrpoPdfAvailability,
  GrpoSapDraftState,
  GrpoUploadState,
} from "@/lib/grpo-import";
import { productionAutomaticIntake } from "@/server/automatic-intake";
import {
  automaticGrpoCandidate,
  readAutomaticGrpoImportHistory,
} from "./automatic-grpo";
import {
  readSapEnvironment,
  readSapServiceConnection,
  type SapEnvironment,
} from "./config";
import {
  grpoExistingApDocuments,
  grpoVendorInvoiceReference,
} from "./grpo-drafts";
import { grpoPdfAvailability } from "./grpo-pdf-availability";
import { sapFieldConfig } from "./match-data";
import { DRAFT_FIELD_NAMES } from "./draft-fields";
import {
  readSapCache,
  SAP_OPEN_GRPO_CACHE_TTL_MS,
  SAP_UDF_CACHE_TTL_MS,
  sharedSapRead,
  writeSapCache,
} from "./read-cache";
import { withSapSnapshot } from "./service-layer";

type Db = ReturnType<typeof createSupabaseAdminClient>;

export const OPEN_GRPO_SNAPSHOT_CACHE_KEY = "open-grpos:all:v1";
const shareSnapshot = sharedSapRead<CachedOpenGrpoSnapshot>();

export type CachedOpenGrpoSnapshot = {
  records: SapInspectorRecord[];
  pdfs: Record<string, GrpoPdfAvailability>;
  drafts: Record<string, GrpoSapDraftState>;
  automaticStatuses: Record<string, GrpoAutomaticStatus>;
  fetchedAt: string;
  company: string;
  environment: SapEnvironment;
};

/**
 * Fetches all open SAP GRPOs, linked POs, PDF availability, existing AP drafts,
 * and automatic-intake eligibility inside ONE single SAP Service Layer session,
 * then caches the SAP-only snapshot in Postgres (`sap_read_cache`).
 */
export async function refreshOpenGrpoSnapshot(
  db: Db,
  environment: SapEnvironment = readSapEnvironment(),
): Promise<CachedOpenGrpoSnapshot> {
  const { company } = readSapServiceConnection(environment);
  // A manual refresh always reads SAP. Only concurrent callers can join it.
  // User-specific upload and draft states are loaded separately by the route.
  return shareSnapshot(
    { environment, company, key: OPEN_GRPO_SNAPSHOT_CACHE_KEY },
    () => fetchSnapshot(db, environment, company),
  );
}

async function fetchSnapshot(
  db: Db,
  environment: SapEnvironment,
  company: string,
): Promise<CachedOpenGrpoSnapshot> {
  const config = sapFieldConfig();
  const automatic = productionAutomaticIntake(environment);

  const snapshot = await withSapSnapshot(async (client) => {
    const rawRows: Record<string, unknown>[] = [];
    let cursor: number | null = null;
    const pageLimit = 100;
    for (let pageIndex = 0; pageIndex < 20; pageIndex++) {
      const page = grpoPageRows(
        await client.listInspectorGrposPage(
          {
            search: "",
            supplier: "",
            status: "open",
            before: cursor,
            limit: pageLimit,
          },
          {
            invoice: config.invoiceRefField ?? "",
            eWayBill: config.eWayBillField ?? "",
            lorryReceipt: config.lorryReceiptField ?? "",
            vehicle: config.vehicleField ?? "",
          },
        ),
        pageLimit,
      );
      rawRows.push(...page.rows);
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }

    const basic = normalizeSapInspectorRecords("grpo", rawRows);
    const poEntries = [
      ...new Set(
        basic
          .flatMap((r) => r.lines)
          .filter((l) => l.baseType === 22 && l.baseEntry !== null)
          .map((l) => l.baseEntry!),
      ),
    ];
    const attachmentEntries = [
      ...new Set(
        basic.flatMap(({ raw }) => {
          const entry = raw.AttachmentEntry;
          return typeof entry === "number" &&
            Number.isSafeInteger(entry) &&
            entry > 0
            ? [entry]
            : [];
        }),
      ),
    ];

    const readPdfs = async () => {
      const attachments = attachmentEntries.length
        ? await client.listAttachmentMetadataByEntries(attachmentEntries)
        : new Map<number, Record<string, unknown>>();
      const pdfs = await grpoPdfAvailability(
        basic,
        async (entry) => attachments.get(entry) ?? {},
      );
      return { pdfs, attachments };
    };

    const pdfDetails = readPdfs();
    const readAutomation = async () => {
      const states: Record<string, GrpoAutomaticStatus> = {};
      if (!automatic)
        return { states, posted: {} as Record<string, GrpoSapDraftState> };
      const { pdfs, attachments } = await pdfDetails;
      const today = new Date(Date.now() + 330 * 60_000)
        .toISOString()
        .slice(0, 10);
      const candidates = basic.filter((row) => {
        const entry = String(row.docEntry);
        if (pdfs[entry]?.status !== "available") return false;
        if (!grpoVendorInvoiceReference(row.raw, config.invoiceRefField)) {
          states[entry] = "missing_invoice_reference";
          return false;
        }
        return Boolean(
          automaticGrpoCandidate(
            row.raw,
            attachments.get(Number(row.raw.AttachmentEntry)),
            automatic.fromDate,
            today,
            config.invoiceRefField,
          ),
        );
      });
      const entries = candidates.map((row) => Number(row.docEntry));
      let posted: Record<string, GrpoSapDraftState> = {};
      if (entries.length) {
        try {
          const [history, postedInvoices] = await Promise.all([
            readAutomaticGrpoImportHistory(
              db,
              company,
              entries,
              automatic.owner,
            ),
            grpoExistingApDocuments(
              candidates,
              config.invoiceRefField,
              (refs) =>
                client.listApDocumentsByVendorReferences(refs, "posted"),
              "posted",
            ),
          ]);
          posted = postedInvoices;
          for (const entry of entries) {
            const prior = history.get(entry);
            if (!postedInvoices[String(entry)]) {
              states[String(entry)] =
                prior?.activeCaseId && !prior.resumeCaseId
                  ? "case_exists"
                  : "waiting";
            }
          }
        } catch {
          for (const entry of entries) states[String(entry)] = "unavailable";
        }
      }
      return { states, posted };
    };

    const [purchaseOrders, { pdfs }, drafts, automation] = await Promise.all([
      poEntries.length ? client.listPurchaseOrdersByEntries(poEntries, 40) : [],
      pdfDetails,
      // A failed draft lookup must not turn into a cached "no draft" result.
      grpoExistingApDocuments(
        basic,
        config.invoiceRefField,
        client.listApDocumentsByVendorReferences,
      ),
      readAutomation(),
    ]);

    // Opportunistically warm static OPCH UDF metadata inside the same session
    // if it is missing or expired, saving ~10s on SAP Matching tab clicks.
    const udfKey = `udf:OPCH:${DRAFT_FIELD_NAMES.join(",")}`;
    const existingUdfs = await readSapCache(db, {
      key: udfKey,
      environment,
      company,
    });
    if (!existingUdfs) {
      await client
        .getUserFieldsByNames("OPCH", DRAFT_FIELD_NAMES)
        .then((metadata) =>
          writeSapCache(db, {
            key: udfKey,
            environment,
            company,
            payload: metadata,
            ttlMs: SAP_UDF_CACHE_TTL_MS,
          }),
        )
        .catch(() => {});
    }

    const fetchedAt = new Date().toISOString();
    return {
      records: normalizeSapInspectorRecords("grpo", rawRows, {
        purchaseOrders,
        poReferenceFields: config.poRefFields,
        vehicleField: config.vehicleField,
        invoiceField: config.invoiceRefField,
        eWayBillField: config.eWayBillField,
        lorryReceiptField: config.lorryReceiptField,
      }),
      pdfs,
      drafts: { ...drafts, ...automation.posted },
      automaticStatuses: automation.states,
      fetchedAt,
      company,
      environment,
    };
  }, environment);

  await writeSapCache(db, {
    key: OPEN_GRPO_SNAPSHOT_CACHE_KEY,
    environment,
    company,
    payload: snapshot,
    ttlMs: SAP_OPEN_GRPO_CACHE_TTL_MS,
    fetchedAt: snapshot.fetchedAt,
  });

  return snapshot;
}

export function overlayLiveUploadsOnGrpoSnapshot(
  snapshot: CachedOpenGrpoSnapshot,
  allStates: Record<string, GrpoUploadState>,
) {
  const uploads: Record<string, GrpoUploadState> = {};
  for (const [entry, state] of Object.entries(allStates)) {
    if (!state.deleted) uploads[entry] = state;
  }
  const automaticStatuses: Record<string, GrpoAutomaticStatus> = {
    ...snapshot.automaticStatuses,
  };
  for (const [entry, upload] of Object.entries(uploads)) {
    if (
      upload.automatic &&
      upload.status === "draft" &&
      upload.sapDraft?.status === "not_created"
    ) {
      automaticStatuses[entry] = "waiting";
    } else {
      delete automaticStatuses[entry];
    }
  }
  return {
    pdfs: snapshot.pdfs,
    drafts: snapshot.drafts,
    automaticStatuses,
    records: snapshot.records,
    uploads,
    nextCursor: null as number | null,
    fetchedAt: snapshot.fetchedAt,
    company: snapshot.company,
    environment: snapshot.environment,
  };
}
