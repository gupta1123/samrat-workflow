import { shipFromPreview } from "@/server/sap/ship-from";
import {
  isSapMatchForEnvironment,
  requireActiveSapCase,
} from "@/server/sap/case-environment";
import {
  ApiError,
  dbCheck,
  jsonBody,
  ownedCase,
  uuid,
  withUser,
} from "@/server/api/helpers";
import {
  sapCaseOrigin,
  readSapEnvironment,
  sapCaseEnvironment,
  sapEnvironmentLabel,
} from "@/server/sap/config";
import {
  loadMatchState,
  saveItemMapping,
  saveMatchState,
  saveVendorMapping,
} from "@/server/sap/match-data";
import {
  enqueueSapMatch,
  readSapMatchJob,
  staleMatch,
  refreshOldMatch,
  recomputeFromSnapshot,
} from "@/server/sap/match-job";
import { buildMatchInvoice, vendorKeys } from "@/server/sap/match-mapping";
import { withSapServiceLayer } from "@/server/sap/service-layer";
import { findPostedApInvoice } from "@/lib/sap-match-progress";
import { readPostedSapDetails } from "@/server/sap/posted-details";
import { postedSapDetails } from "@/lib/sap-posted-details";

type Context = { params: Promise<{ id: string }> };

const REVIEWABLE = ["completed", "accepted", "rejected"];
const CHECK_ID = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,79}$/;
const ALLOCATION_KEY = /^\d{1,12}:\d{1,6}$/;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

async function postings(
  db: Parameters<Parameters<typeof withUser>[1]>[0],
  user: string,
  caseId: string,
) {
  const result = await db
    .from("sap_postings")
    .select(
      "kind, status, sap_env, sap_docnum, error, created_at, updated_at, payload, response",
    )
    .eq("case_id", uuid(caseId))
    .eq("owner_user_id", user)
    .order("created_at");
  dbCheck(result.error);
  return result.data ?? [];
}

export async function GET(request: Request, context: Context) {
  return withUser(request, async (db, user) => {
    const { id } = await context.params;
    const row = await ownedCase(db, user, id);
    const sapEnv = sapCaseEnvironment(
      sapCaseOrigin(row.created_at, row.processing_meta),
    );
    const savedPostings = await postings(db, user, id);
    const base = {
      sapEnv,
      caseStatus: row.status,
      postable: row.status === "accepted" && sapEnv === readSapEnvironment(),
      postings: savedPostings
        .filter((posting) => posting.sap_env === sapEnv)
        .map(({ payload, response, ...posting }) => {
          void payload;
          void response;
          return posting;
        }),
    };
    const posted = findPostedApInvoice(savedPostings, sapEnv);
    if (posted) {
      return {
        ...base,
        postable: false,
        available: false,
        reason: `Posted as A/P invoice ${posted.sap_docnum}`,
        postedDetails: await readPostedSapDetails(db, user, id, sapEnv, posted),
      };
    }
    const draft = savedPostings.find(
      (posting) =>
        posting.kind === "AP" &&
        posting.sap_env === sapEnv &&
        posting.status === "prepared" &&
        posting.sap_docnum,
    );
    if (draft) {
      // The draft's immutable creation snapshot is the authority for its bases
      // and quantities. A later match job may see depleted/closed GRPO balances.
      return {
        ...base,
        postable: false,
        available: false,
        reason: "A/P Invoice Draft saved in SAP",
        draftDetails: postedSapDetails({
          ...draft,
          updated_at: draft.created_at,
        }),
      };
    }
    if (!REVIEWABLE.includes(row.status)) {
      return {
        ...base,
        available: false,
        reason: "Analyze the case before matching it to SAP.",
      };
    }
    if (sapEnv !== readSapEnvironment()) {
      return {
        ...base,
        available: false,
        reason: `This case belongs to ${sapEnvironmentLabel(sapEnv)}. Its SAP history is read-only.`,
      };
    }
    try {
      const params = new URL(request.url).searchParams;
      const preview = params.get("preview") === "1";
      const force = !preview && params.get("refresh") === "1";
      let job = await readSapMatchJob(db, user, id);
      if (
        !preview &&
        !force &&
        job &&
        staleMatch(job) &&
        isSapMatchForEnvironment(job.result, sapEnv)
      ) {
        job = await refreshOldMatch(db, user, id, job);
      }
      if (
        !job ||
        force ||
        (job.status === "succeeded" &&
          !isSapMatchForEnvironment(job.result, sapEnv))
      ) {
        // A list preview must never create a job or show a different company's match.
        if (preview) {
          return {
            ...base,
            available: false,
            reason: "No saved match yet. Open SAP Draft to check this case.",
          };
        }
        job = await enqueueSapMatch(db, user, id, Boolean(job));
      }
      const matchJob = {
        status: job.status,
        stage: job.stage,
        error: job.error,
        attempt: job.attempt_count,
        requestedAt: job.requested_at,
        finishedAt: job.finished_at,
      };
      if (job.status === "succeeded" && job.result) {
        // The saved SAP read stays on the server.
        const { context, ...visible } = job.result as typeof job.result & {
          context?: unknown;
        };
        void context;
        const match = job.result;
        const shipFrom =
          match.available && match.result.payload
            ? shipFromPreview(
                match.context?.shipFrom,
                match.result.payload.cardCode,
                match.invoice.vendorGstin,
                match.result.baseDocuments,
              )
            : undefined;
        return { ...base, ...visible, matchJob, shipFrom };
      }
      if (job.status === "failed") {
        return {
          ...base,
          available: false,
          matchJob,
          sapError: job.error ?? "SAP matching failed.",
          reason: "SAP matching could not finish. Re-check to try again.",
        };
      }
      return {
        ...base,
        available: false,
        matchJob,
        reason: "SAP matching is running in the background.",
      };
    } catch (error) {
      console.error("SAP match failed", {
        caseId: id,
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        ...base,
        available: false,
        sapError:
          error instanceof Error
            ? error.message
            : "Could not read SAP for matching.",
        reason: "Could not read SAP. Nothing was changed.",
      };
    }
  });
}

export async function POST(request: Request, context: Context) {
  return withUser(request, async (db, user) => {
    const { id } = await context.params;
    const row = await ownedCase(db, user, id);
    const sapEnv = requireActiveSapCase(
      sapCaseOrigin(row.created_at, row.processing_meta),
    );
    if (!REVIEWABLE.includes(row.status)) {
      throw new ApiError("Analyze the case before matching it to SAP.", 409);
    }
    const body = record(await jsonBody(request));
    const action = body.action;

    const existing = (await postings(db, user, id)).find(
      (posting) =>
        posting.kind === "AP" &&
        posting.sap_env === sapEnv &&
        (posting.status === "prepared" || posting.status === "posted"),
    );
    if (existing && action !== "map-item" && action !== "map-vendor") {
      throw new ApiError(
        "A SAP draft already exists for this case, so the match is locked. Discard the draft in SAP first.",
        409,
      );
    }

    const audit = async (name: string, details: Record<string, unknown>) => {
      const event = await db.from("case_review_events").insert({
        case_id: id,
        owner_user_id: user,
        action: name,
        details,
      });
      if (event.error)
        console.error("Could not record SAP match event:", event.error.message);
    };
    const requeue = () => enqueueSapMatch(db, user, id, true);
    // A reviewer's choice changes no SAP data, so re-evaluate the saved SAP read
    // instead of reading SAP again. Falls back to a full re-read when it is old.
    const recheck = async () => {
      if (!(await recomputeFromSnapshot(db, user, id))) await requeue();
    };

    if (action === "decide" || action === "undo") {
      const checkId = typeof body.checkId === "string" ? body.checkId : "";
      if (!CHECK_ID.test(checkId)) throw new ApiError("Invalid check.");
      const state = await loadMatchState(db, id);
      if (action === "undo") {
        delete state.decisions[checkId];
        await saveMatchState(db, id, user, state);
        await audit("sap_match_decision_undone", { checkId });
        // Linking a supplier changes which SAP documents are read.
        await (checkId === "vendor-link" ? requeue() : recheck());
        return { ok: true };
      }
      const choice = typeof body.choice === "string" ? body.choice.trim() : "";
      const reason =
        typeof body.reason === "string" ? body.reason.trim().slice(0, 500) : "";
      if (!choice || choice.length > 40) throw new ApiError("Invalid choice.");
      state.decisions[checkId] = {
        choice,
        ...(reason ? { reason } : {}),
        at: new Date().toISOString(),
      };
      await saveMatchState(db, id, user, state);
      await audit("sap_match_decision", {
        checkId,
        choice,
        reason: reason || null,
      });
      await (checkId === "vendor-link" ? requeue() : recheck());
      return { ok: true };
    }

    if (action === "allocate" || action === "reset-allocation") {
      const lineIndex = Number(body.lineIndex);
      if (!Number.isInteger(lineIndex) || lineIndex < 0 || lineIndex > 200) {
        throw new ApiError("Invalid invoice line.");
      }
      const state = await loadMatchState(db, id);
      if (action === "reset-allocation") {
        delete state.allocations[String(lineIndex)];
        await saveMatchState(db, id, user, state);
        await audit("sap_match_allocation_reset", { lineIndex });
        await recheck();
        return { ok: true };
      }
      const raw = record(body.allocations);
      const entries = Object.entries(raw);
      if (entries.length > 50)
        throw new ApiError("Too many receipts selected.");
      const allocations: Record<string, number> = {};
      for (const [key, value] of entries) {
        const quantity = Number(value);
        if (
          !ALLOCATION_KEY.test(key) ||
          !Number.isFinite(quantity) ||
          quantity < 0
        ) {
          throw new ApiError("Invalid receipt selection.");
        }
        if (quantity > 0) allocations[key] = Math.round(quantity * 1000) / 1000;
      }
      state.allocations[String(lineIndex)] = allocations;
      await saveMatchState(db, id, user, state);
      await audit("sap_match_allocation_set", { lineIndex, allocations });
      await recheck();
      return { ok: true };
    }

    if (action === "map-item") {
      const vendorCardCode =
        typeof body.vendorCardCode === "string"
          ? body.vendorCardCode.trim()
          : "";
      const mappingKey =
        typeof body.mappingKey === "string" ? body.mappingKey.trim() : "";
      const sapItemCode =
        typeof body.sapItemCode === "string" ? body.sapItemCode.trim() : "";
      if (
        !vendorCardCode ||
        vendorCardCode.length > 50 ||
        !mappingKey ||
        mappingKey.length > 200 ||
        !sapItemCode ||
        sapItemCode.length > 50
      ) {
        throw new ApiError(
          "Choose the vendor material and the SAP item to link.",
        );
      }
      const found = await withSapServiceLayer(
        (client) => client.listItemsByCodes([sapItemCode]),
        sapEnv,
      );
      const item = found.find((entry) => entry.ItemCode === sapItemCode);
      if (!item) throw new ApiError("That item does not exist in SAP.", 409);
      await saveItemMapping(
        db,
        {
          vendorCardCode,
          vendorItemKey: mappingKey,
          sapItemCode,
          sapItemName: item.ItemName ?? null,
          userId: user,
        },
        sapEnv,
      );
      await audit("sap_item_linked", {
        vendorCardCode,
        mappingKey,
        sapItemCode,
      });
      await requeue();
      return { ok: true };
    }

    if (action === "map-vendor") {
      const cardCode =
        typeof body.cardCode === "string" ? body.cardCode.trim() : "";
      if (!cardCode || cardCode.length > 50)
        throw new ApiError("Choose the SAP vendor to link.");
      const documents = await db
        .from("packet_documents")
        .select("document_type, extracted_fields")
        .eq("case_id", id);
      dbCheck(documents.error);
      const invoice = buildMatchInvoice({
        caseInvoiceNumber: row.invoice_number,
        casePoNumber: row.po_number,
        documents: documents.data ?? [],
      });
      const keys = invoice ? vendorKeys(invoice) : [];
      if (!invoice)
        throw new ApiError(
          "This case has no numbered vendor invoice to link.",
          409,
        );
      const supplier = await withSapServiceLayer(
        (client) => client.getSupplier(cardCode),
        sapEnv,
      );
      if (!supplier)
        throw new ApiError(
          "That vendor does not exist in SAP as a supplier.",
          409,
        );
      const state = await loadMatchState(db, id);
      state.decisions["vendor-link"] = {
        choice: supplier.CardCode,
        reason: `Reviewer selected ${supplier.CardName}`,
        at: new Date().toISOString(),
      };
      await saveMatchState(db, id, user, state);
      if (keys.length) {
        await saveVendorMapping(
          db,
          {
            vendorKeys: keys,
            cardCode: supplier.CardCode,
            cardName: supplier.CardName,
            userId: user,
          },
          sapEnv,
        );
      }
      await audit("sap_vendor_linked", { cardCode: supplier.CardCode, keys });
      await requeue();
      return { ok: true };
    }

    throw new ApiError("Unknown action.");
  });
}
