import { apiFetch } from "./api-client";
import { createSupabaseBrowserClient } from "./supabase/client";
import { enqueueCaseAnalysis } from "./case-persistence";
import type {
  GrpoImportResult,
  GrpoAutomaticStatus,
  GrpoPdfAvailability,
  GrpoSapDraftState,
  GrpoUploadState,
} from "./grpo-import";
import type { SapInspectorRecord } from "./sap-inspector";

export type OpenReceiptSnapshot = {
  fetchedAt: string | null;
  needsRefresh?: boolean;
  records: SapInspectorRecord[];
  uploads: Record<string, GrpoUploadState>;
  pdfs: Record<string, GrpoPdfAvailability>;
  drafts: Record<string, GrpoSapDraftState>;
  automaticStatuses: Record<string, GrpoAutomaticStatus>;
};

export class ReceiptAccessError extends Error {}

async function receiptOwner() {
  const { data } = await createSupabaseBrowserClient().auth.getSession();
  return data.session?.user.id ?? null;
}

export async function fetchOpenReceiptSnapshot(
  signal: AbortSignal,
  onProgress: (count: number) => void,
  fetcher = apiFetch,
  onBatch?: (snapshot: OpenReceiptSnapshot) => void,
  options?: {
    forceRefresh?: boolean;
    warmOnly?: boolean;
    background?: boolean;
  },
): Promise<OpenReceiptSnapshot> {
  let fetchedAt: string | null = null;
  let needsRefresh = false;
  const records = new Map<string, SapInspectorRecord>();
  const uploads: OpenReceiptSnapshot["uploads"] = {};
  const pdfs: OpenReceiptSnapshot["pdfs"] = {};
  const drafts: OpenReceiptSnapshot["drafts"] = {};
  const automaticStatuses: OpenReceiptSnapshot["automaticStatuses"] = {};
  const params = new URLSearchParams({ uploaded: "all", limit: "70" });
  if (options?.forceRefresh) params.set("refresh", "1");
  else if (options?.background) params.set("background", "1");
  if (options?.warmOnly) params.set("warm", "1");
  let cursor: number | null = null;

  do {
    signal.throwIfAborted();
    if (cursor !== null) {
      params.set("before", String(cursor));
      params.delete("refresh");
    }
    const response = await fetcher(`/api/sap-inspector/open-grpos?${params}`, {
      cache: "no-store",
      signal,
    });
    const body = (await response.json().catch(() => null)) as
      | (Omit<OpenReceiptSnapshot, "drafts" | "automaticStatuses"> & {
          drafts?: OpenReceiptSnapshot["drafts"];
          automaticStatuses?: OpenReceiptSnapshot["automaticStatuses"];
          nextCursor: number | null;
          error?: string;
        })
      | null;
    signal.throwIfAborted();
    if (response.status === 401 || response.status === 403)
      throw new ReceiptAccessError("Please sign in again.");
    if (!response.ok) {
      throw new Error(
        body?.error || "Could not load unbilled receipts from SAP.",
      );
    }
    if (
      !body ||
      !Array.isArray(body.records) ||
      !body.uploads ||
      !body.pdfs ||
      (body.nextCursor !== null &&
        (!Number.isSafeInteger(body.nextCursor) ||
          body.nextCursor <= 0 ||
          (cursor !== null && body.nextCursor >= cursor)))
    ) {
      throw new Error("SAP returned an incomplete receipt list. Try again.");
    }
    if (body.fetchedAt && Number.isFinite(Date.parse(body.fetchedAt)))
      fetchedAt = body.fetchedAt;
    needsRefresh ||= body.needsRefresh === true;
    for (const record of body.records) {
      if (!record.docEntry) {
        throw new Error("SAP returned a receipt without a document entry.");
      }
      records.set(record.docEntry, record);
      const upload = body.uploads[record.docEntry];
      const pdf = body.pdfs[record.docEntry];
      const draft = body.drafts?.[record.docEntry];
      const automatic = body.automaticStatuses?.[record.docEntry];
      if (upload) uploads[record.docEntry] = upload;
      else delete uploads[record.docEntry];
      if (pdf) pdfs[record.docEntry] = pdf;
      else delete pdfs[record.docEntry];
      if (draft) drafts[record.docEntry] = draft;
      else delete drafts[record.docEntry];
      if (automatic) automaticStatuses[record.docEntry] = automatic;
      else delete automaticStatuses[record.docEntry];
    }
    cursor = body.nextCursor;
    onProgress(records.size);
    if (cursor !== null && onBatch) {
      onBatch({
        fetchedAt: null,
        records: [...records.values()],
        uploads: { ...uploads },
        pdfs: { ...pdfs },
        drafts: { ...drafts },
        automaticStatuses: { ...automaticStatuses },
      });
    }
  } while (cursor !== null);

  return {
    records: [...records.values()],
    uploads,
    pdfs,
    drafts,
    automaticStatuses,
    fetchedAt,
    needsRefresh,
  };
}

// One private, in-memory list per signed-in session. Never persist receipt data
// to browser storage. Any mutation invalidates outstanding speculative reads.
export function createReceiptLoader(
  session = receiptOwner,
  fetcher = apiFetch,
) {
  type Saved = {
    owner: string;
    snapshot: OpenReceiptSnapshot;
    savedAt: number;
  };
  let saved: Saved | null = null;
  let warming: { owner: string; task: Promise<void> } | null = null;
  let version = 0;
  function invalidate() {
    version++;
    saved = null;
    warming = null;
  }

  async function warm() {
    const owner = await session();
    if (
      !owner ||
      (saved?.owner === owner && Date.now() - saved.savedAt < 45_000)
    )
      return;
    if (warming?.owner === owner) return warming.task;
    const current = version;
    const task = fetchOpenReceiptSnapshot(
      AbortSignal.timeout(10_000),
      () => {},
      fetcher,
      undefined,
      { warmOnly: true, background: true },
    )
      .then((snapshot) => {
        if (current === version)
          saved = { owner, snapshot, savedAt: Date.now() };
      })
      .catch(() => {
        // A miss or prefetch failure falls back to the usual page request.
      })
      .finally(() => {
        if (warming?.task === task) warming = null;
      });
    warming = { owner, task };
    return task;
  }

  async function load(
    signal: AbortSignal,
    force: boolean,
    showSaved: (snapshot: OpenReceiptSnapshot) => void,
    progress: (count: number) => void,
    partial: (snapshot: OpenReceiptSnapshot) => void,
  ) {
    const owner = await session();
    signal.throwIfAborted();
    if (saved && saved.owner !== owner) {
      invalidate();
      throw new ReceiptAccessError("Please reopen your receipts.");
    }
    if (!force && owner && warming?.owner === owner && !saved)
      await warming.task;
    signal.throwIfAborted();
    const current = ++version;
    const previous =
      saved && saved.owner === owner && Date.now() - saved.savedAt < 5 * 60_000
        ? saved.snapshot
        : null;
    if (!force && previous) {
      if (
        saved &&
        !previous.needsRefresh &&
        Date.now() - saved.savedAt < 45_000
      )
        return previous;
      showSaved(previous);
    }
    try {
      let snapshot = await fetchOpenReceiptSnapshot(
        signal,
        progress,
        fetcher,
        previous || force ? undefined : partial,
        {
          forceRefresh: force || !!previous?.needsRefresh,
          background: true,
        },
      );
      if (snapshot.needsRefresh) {
        if (owner && current === version)
          saved = { owner, snapshot, savedAt: Date.now() };
        showSaved(snapshot);
        snapshot = await fetchOpenReceiptSnapshot(
          signal,
          progress,
          fetcher,
          undefined,
          { forceRefresh: true },
        );
      }
      signal.throwIfAborted();
      if (
        owner &&
        current === version &&
        previous?.fetchedAt &&
        snapshot.fetchedAt &&
        Date.parse(previous.fetchedAt) > Date.parse(snapshot.fetchedAt)
      )
        return previous;
      if (owner && current === version)
        saved = { owner, snapshot, savedAt: Date.now() };
      return snapshot;
    } catch (error) {
      if (current === version && error instanceof ReceiptAccessError)
        invalidate();
      else if (current === version && saved)
        saved.savedAt = Math.min(saved.savedAt, Date.now() - 45_000);
      throw error;
    }
  }

  return { warm, load, invalidate };
}

const receiptLoader = createReceiptLoader();
export const invalidateOpenReceiptCache = receiptLoader.invalidate;
export const loadOpenReceipts = receiptLoader.load;
export const warmOpenReceipts = receiptLoader.warm;

type Prepared = Partial<GrpoImportResult> & {
  files?: Array<{ index: number; name: string }>;
  day?: string;
  manifest?: string;
  session?: string;
};

export async function recycleImportedGrpo(
  entry: string,
  caseId: string,
  fetcher = apiFetch,
) {
  const response = await fetcher(
    `/api/sap-inspector/grpos/${encodeURIComponent(entry)}/import`,
    {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ caseId }),
    },
  );
  const body = await response.json();
  if (!response.ok)
    throw new Error(body.error || "Could not move the case to Recycle Bin.");
  if (body.caseId !== caseId || body.deleted !== true)
    throw new Error(
      "Deletion could not be confirmed. Refresh to check the case.",
    );
}

export async function importGrpoAndAnalyze(
  entry: string,
  progress: (label: string) => void,
  deps = { fetcher: apiFetch, enqueue: enqueueCaseAnalysis },
) {
  const post = async (body: Record<string, unknown>): Promise<Prepared> => {
    const r = await deps.fetcher(
      `/api/sap-inspector/grpos/${encodeURIComponent(entry)}/import`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(75_000),
      },
    );
    const b = await r.json();
    if (!r.ok) throw new Error(b.error || "SAP import failed. Retry.");
    return b;
  };
  progress("Checking SAP PDFs…");
  const prepared = await post({ action: "prepare", completeSinglePdf: true });
  let result = prepared;
  if (!prepared.caseId) {
    if (
      !prepared.files?.length ||
      !prepared.day ||
      !prepared.manifest ||
      !prepared.session
    )
      throw new Error("SAP did not return any PDFs.");
    const session = {
      day: prepared.day,
      manifest: prepared.manifest,
      session: prepared.session,
    };
    for (const [i, file] of prepared.files.entries()) {
      progress(
        `Downloading and saving PDF ${i + 1} of ${prepared.files.length}…`,
      );
      const saved = await post({
        action: "file",
        ...session,
        index: file.index,
      });
      if (saved.caseId) {
        result = saved;
        break;
      }
    }
    if (!result.caseId) {
      progress("Creating case…");
      result = await post({ action: "finish", ...session });
    }
  }
  if (!result.caseId || !result.status)
    throw new Error("The saved case could not be confirmed. Retry.");
  if (result.deleted)
    throw new Error(
      "This GRPO's case is in Recycle Bin. Restore the case to continue.",
    );
  if (result.status === "draft" || result.status === "failed") {
    progress("Starting analysis…");
    try {
      await deps.enqueue(result.caseId, {});
      result.status = "processing";
    } catch {
      throw new GrpoAnalysisStartError(result.caseId);
    }
  }
  return result as GrpoImportResult;
}
export class GrpoAnalysisStartError extends Error {
  constructor(public caseId: string) {
    super(
      "PDFs are uploaded, but analysis did not start. Open the case or retry analysis from the Uploaded tab.",
    );
  }
}
