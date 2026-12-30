import {
  confirmFreight,
  FREIGHT_KEY,
  freightPreview,
  separateFreight,
} from "@/server/sap/freight-review";
import { tataReceipt } from "@/lib/sap-match/draft-policy";
import {
  shipFromPreview,
  shipFromEvidence,
  confirmShipFrom,
} from "@/server/sap/ship-from";
import {
  selectedWeights,
  type ReceiptWeights,
} from "@/server/sap/kata-weights";
import { draftAttachmentEntry } from "@/server/sap/draft-attachments";
import {
  receiptInvoiceFields,
  exactFreightTotals,
  poInvoiceFields,
  poTotalApplies,
  draftReview,
} from "@/server/sap/receipt-invoice";
import { submitProductionDraft } from "@/server/sap/draft-submission";
import {
  isSapMatchForEnvironment,
  requireActiveSapCase,
} from "@/server/sap/case-environment";
import { NextResponse } from "next/server";

import {
  ApiError,
  dbCheck,
  jsonBody,
  ownedCase,
  uuid,
  withUser,
} from "@/server/api/helpers";
import {
  freightExpenseCode,
  readSapServiceConnection,
  sapCaseOrigin,
  sapEnvironmentLabel,
} from "@/server/sap/config";
import {
  readSapCache,
  SAP_UDF_CACHE_TTL_MS,
  writeSapCache,
} from "@/server/sap/read-cache";
import {
  checkSeriesRevision,
  readInvoiceSeries,
  readSeriesOptions,
} from "@/server/sap/invoice-series";
import { invoiceCurrencyMatchesSap } from "@/server/sap/currency";
import { fetchSapOpenGRPOs, fetchSapOpenPOs } from "@/server/sap/client";
import { openDocumentDraftFields } from "@/server/sap/open-document-draft-fields";
import { singleReceiptItem } from "@/lib/sap-match/single-receipt";
import { mapPoLines, mapReceiptLines } from "@/server/sap/match-mapping";
import {
  loadMatchState,
  authoritativeOutlierDocumentIds,
  sapFieldConfig,
} from "@/server/sap/match-data";
import {
  buildDraftHeaderFields,
  DRAFT_FIELD_NAMES,
} from "@/server/sap/draft-fields";
import type {
  DraftFieldChoices,
  DraftHeaderPreview,
} from "@/lib/sap-draft-fields";
import { draftSelectionsComplete } from "@/lib/sap-draft-fields";
import { UNRELATED_DOCUMENT_FIELD } from "@/lib/unrelated-document";
import { saveSapMatch } from "@/lib/sap-posted-details";
import { sapDocumentSnapshot } from "@/lib/sap-posting-preview";
import { withoutMaterialPricePrompts } from "@/lib/sap-match/engine";
import type { MatchResult } from "@/lib/sap-match/types";
import {
  enqueueSapMatch,
  readSapMatchJob,
  type SapMatchJobRow,
} from "@/server/sap/match-job";
import {
  buildMatchedDraftPayload,
  createMatchedDraft,
  MatchDraftError,
  revalidateNonStockPoItems,
} from "@/server/sap/match-draft";
import {
  withSapServiceLayer,
  type SapMatchDocument,
} from "@/server/sap/service-layer";

type Context = { params: Promise<{ id: string }> };

async function loadHeader(
  db: Parameters<Parameters<typeof withUser>[1]>[0],
  client: Parameters<Parameters<typeof withSapServiceLayer>[0]>[0],
  caseId: string,
  match: Extract<
    NonNullable<Awaited<ReturnType<typeof readSapMatchJob>>>["result"],
    { available: true }
  >,
  receiptWeights: ReceiptWeights | undefined,
  choices: DraftFieldChoices = {},
) {
  const [documents, mismatches, metadata] = await Promise.all([
    db
      .from("packet_documents")
      .select("client_document_id, document_type, extracted_fields")
      .eq("case_id", caseId)
      .order("created_at"),
    db
      .from("packet_mismatches")
      .select("field_name, values_json, resolution_status")
      .eq("case_id", caseId)
      .eq("field_name", UNRELATED_DOCUMENT_FIELD),
    client.getUserFieldsByNames("OPCH", DRAFT_FIELD_NAMES),
  ]);
  dbCheck(documents.error);
  dbCheck(mismatches.error);
  const excluded = authoritativeOutlierDocumentIds(mismatches.data ?? []);
  try {
    return buildDraftHeaderFields({
      invoice: match.invoice,
      documents: (documents.data ?? []).filter(
        (doc) => !excluded.has(doc.client_document_id),
      ),
      metadata,
      receiptWeights,
      choices,
      service: match.result.method === "2-way",
      tata: !!match.result.payload && tataReceipt(match.result.payload),
    });
  } catch (error) {
    throw new ApiError(
      error instanceof Error
        ? error.message
        : "Could not prepare draft fields.",
      409,
    );
  }
}

/** Read-only preview; available before approval so the user can review PDF gaps. */
export async function GET(request: Request, context: Context) {
  return withUser(request, async (db, user) => {
    const { id } = await context.params;
    const params = new URL(request.url).searchParams;
    const seriesPreview = params.get("seriesPreview") === "1";
    const fresh = params.get("fresh") === "1";
    const onlyOptions = params.get("seriesOptions") === "1";
    if (seriesPreview || onlyOptions || params.get("shipFrom") === "1") {
      // Series and address previews need only the base documents and plan.
      // Scope both sides to the authenticated user, including for a forced reload.
      const { data: row, error } = await db
        .from("packet_cases")
        .select(
          "created_at,deleted_at,sapOriginCreatedAt:processing_meta->sapOriginCreatedAt,sap_match_jobs(status,available:result->available,sapEnv:result->sapEnv,plan:result->result->payload,bases:result->result->baseDocuments,vendorGstin:result->invoice->vendorGstin)",
        )
        .eq("id", uuid(id))
        .eq("owner_user_id", user)
        .eq("sap_match_jobs.owner_user_id", user)
        .maybeSingle();
      dbCheck(error);
      if (!row || row.deleted_at) throw new ApiError("Case not found.", 404);
      const sapEnv = requireActiveSapCase(sapCaseOrigin(row.created_at, row));
      const job = row.sap_match_jobs as unknown as {
        status: SapMatchJobRow["status"];
        available: boolean;
        sapEnv?: typeof sapEnv;
        plan: MatchResult["payload"];
        bases: MatchResult["baseDocuments"];
        vendorGstin: string | null;
      } | null;
      if (
        job?.status !== "succeeded" ||
        !job.available ||
        !isSapMatchForEnvironment(job, sapEnv) ||
        !job.plan
      )
        throw new ApiError(
          "Refresh the SAP match before reviewing the draft.",
          409,
        );
      if (onlyOptions) {
        const base = job.bases[0];
        if (!base)
          throw new ApiError("Match a receipt or purchase order first.", 409);
        const { company } = readSapServiceConnection(sapEnv);
        const options = await readSeriesOptions(
          db,
          sapEnv,
          company,
          job.plan.docDate,
          base,
          fresh,
        );
        return { ok: true, options };
      }
      if (seriesPreview) {
        const { company } = readSapServiceConnection(sapEnv);
        try {
          return {
            ok: true,
            series: await readInvoiceSeries(
              db,
              sapEnv,
              company,
              job.plan,
              fresh,
            ),
          };
        } catch (error) {
          if (error instanceof MatchDraftError) {
            throw new ApiError(
              error.message.includes("different invoice series")
                ? "These documents use different invoice series. Review the selected documents."
                : "Check the selected documents and their series in SAP, then try again.",
              409,
            );
          }
          throw new ApiError(
            "Couldn’t load the invoice series. Please try again.",
            502,
          );
        }
      }
      // Legacy matches have no address snapshot.
      const vendor = job.plan.cardCode;
      const bases = job.bases;
      return withSapServiceLayer(async (client) => {
        const supplier = await client.getSupplier(vendor);
        if (!supplier || supplier.CardCode !== vendor)
          throw new ApiError("Check the supplier in SAP.", 409);
        const receipts: SapMatchDocument[] = [],
          orders: SapMatchDocument[] = [];
        for (const b of bases) {
          const d = (b.kind === "GRPO"
            ? await client.getGrpo(b.docEntry)
            : await client.getPurchaseOrder(
                b.docEntry,
              )) as unknown as SapMatchDocument;
          if (
            d.DocEntry !== b.docEntry ||
            d.DocNum !== b.docNum ||
            d.CardCode !== vendor ||
            d.Cancelled !== "tNO" ||
            d.DocumentStatus !== "bost_Open"
          )
            throw new ApiError(
              "The selected document changed. Refresh the SAP match.",
              409,
            );
          (b.kind === "GRPO" ? receipts : orders).push(d);
        }
        return {
          ok: true,
          shipFrom: shipFromPreview(
            shipFromEvidence(supplier, receipts, orders),
            vendor,
            job.vendorGstin,
            bases,
          ),
        };
      }, sapEnv);
    }
    const wantSeries = params.get("series") === "1";
    // Use one owned case snapshot for the header, documents and exclusions.
    // Keep this separate from the live checks on draft submission.
    const { data: row, error } = await db
      .from("packet_cases")
      .select(
        "created_at,deleted_at,sapOriginCreatedAt:processing_meta->sapOriginCreatedAt,sap_match_jobs(status,result),packet_documents(client_document_id,document_type,extracted_fields),packet_mismatches(field_name,values_json,resolution_status)",
      )
      .eq("id", uuid(id))
      .eq("owner_user_id", user)
      .eq("sap_match_jobs.owner_user_id", user)
      .eq("packet_mismatches.field_name", UNRELATED_DOCUMENT_FIELD)
      .order("created_at", { referencedTable: "packet_documents" })
      .maybeSingle();
    dbCheck(error);
    if (!row || row.deleted_at) throw new ApiError("Case not found.", 404);
    const sapEnv = requireActiveSapCase(sapCaseOrigin(row.created_at, row));
    const job = row.sap_match_jobs as unknown as Pick<
      SapMatchJobRow,
      "status" | "result"
    > | null;
    if (
      job?.status !== "succeeded" ||
      !job.result?.available ||
      !isSapMatchForEnvironment(job.result, sapEnv) ||
      !job.result.result.payload
    ) {
      throw new ApiError(
        "Wait for the SAP match to finish before reviewing draft fields.",
        409,
      );
    }
    const match = {
      ...job.result,
      result: withoutMaterialPricePrompts(job.result.result),
    };
    const { company } = readSapServiceConnection(sapEnv);
    const udfCacheKey = `udf:OPCH:${DRAFT_FIELD_NAMES.join(",")}`;
    const postingDate = match.result.payload!.docDate;
    const cachedUdfs = await readSapCache<Record<string, unknown>[]>(db, {
      key: udfCacheKey,
      environment: sapEnv,
      company,
    });
    let metadata = cachedUdfs?.payload ?? null;
    const plan = match.result.payload!;
    const selected = match.result.baseDocuments.filter(
      (b) => b.kind === "GRPO",
    );
    let receipts = match.context?.receipts ?? [];
    const expenseCode = separateFreight(match) ? freightExpenseCode() : null;
    const missing = selected.filter(
      (b) =>
        !receipts.some(
          (r) =>
            r.docEntry === b.docEntry &&
            r.kata &&
            (!expenseCode || r.receiptFreight?.code === expenseCode),
        ),
    );
    const needsSapCall = missing.length > 0 || !metadata;

    if (needsSapCall) {
      await withSapServiceLayer(async (client) => {
        // Older matches have no receipt weight or freight snapshot. Read only the selected GRPOs.
        for (const base of missing) {
          const doc = (await client.getGrpo(
            base.docEntry,
          )) as unknown as SapMatchDocument;
          if (
            doc.DocEntry !== base.docEntry ||
            doc.CardCode !== plan.cardCode ||
            doc.Cancelled !== "tNO"
          )
            throw new ApiError(
              "The selected receipt changed. Refresh the match.",
              409,
            );
          receipts = [
            ...receipts.filter((r) => r.docEntry !== base.docEntry),
            ...mapReceiptLines([doc], [], sapFieldConfig()),
          ];
        }
        if (!metadata) {
          metadata = await client.getUserFieldsByNames(
            "OPCH",
            DRAFT_FIELD_NAMES,
          );
          await writeSapCache(db, {
            key: udfCacheKey,
            environment: sapEnv,
            company,
            payload: metadata,
            ttlMs: SAP_UDF_CACHE_TTL_MS,
          });
        }
      }, sapEnv);
    }

    const excluded = authoritativeOutlierDocumentIds(row.packet_mismatches);
    let preview: DraftHeaderPreview;
    try {
      preview = buildDraftHeaderFields({
        invoice: match.invoice,
        documents: row.packet_documents.filter(
          (doc) => !excluded.has(doc.client_document_id),
        ),
        metadata: metadata ?? [],
        choices: {},
        receiptWeights: selectedWeights(plan, receipts),
        service: match.result.method === "2-way",
        tata: !!match.result.payload && tataReceipt(match.result.payload),
      }).preview;
    } catch (error) {
      throw new ApiError(
        error instanceof Error
          ? error.message
          : "Could not prepare draft fields.",
        409,
      );
    }
    preview.freight = freightPreview(match, receipts);
    if (wantSeries) {
      if (!match.result.baseDocuments[0]) {
        throw new ApiError(
          "Match a SAP base document before choosing its numbering series.",
          409,
        );
      }
      preview.numberingSeries = {
        postingDate,
        options: await readSeriesOptions(
          db,
          sapEnv,
          company,
          postingDate,
          match.result.baseDocuments[0],
          fresh,
        ),
      };
    }
    return { ok: true, preview };
  });
}

// Creates only an A/P Invoice draft in the case’s SAP company.
export async function POST(request: Request, context: Context) {
  return withUser(request, async (db, user) => {
    const { id } = await context.params;
    const row = await ownedCase(db, user, id);
    const sapEnv = requireActiveSapCase(
      sapCaseOrigin(row.created_at, row.processing_meta),
    );
    const sapName = sapEnvironmentLabel(sapEnv);
    if (sapEnv === "live" && process.env.SAP_LIVE_DRAFTS_ENABLED !== "true")
      throw new ApiError("SAP Production draft creation is paused.", 503);
    if (row.status !== "accepted") {
      throw new ApiError("Approve the case before creating an SAP draft.", 409);
    }
    const body = (await jsonBody(request)) as DraftFieldChoices;
    if (
      body?.numberingSeries !== undefined &&
      (typeof body.numberingSeries !== "number" ||
        !Number.isSafeInteger(body.numberingSeries) ||
        body.numberingSeries <= 0)
    )
      throw new ApiError("Choose a numbering series from SAP.", 400);
    const choices: DraftFieldChoices = {
      transporterAuto: body?.transporterAuto === true,
      materialFormAuto: body?.materialFormAuto === true,
      weightRevision:
        typeof body?.weightRevision === "string"
          ? body.weightRevision
          : undefined,
      weights: {
        supplier:
          typeof body?.weights?.supplier === "number"
            ? body.weights.supplier
            : undefined,
        samrat:
          typeof body?.weights?.samrat === "number"
            ? body.weights.samrat
            : undefined,
      },
      materialForm:
        typeof body?.materialForm === "string"
          ? body.materialForm.trim()
          : undefined,
      transporter:
        typeof body?.transporter === "string"
          ? body.transporter.trim()
          : undefined,
    };

    const existing = await db
      .from("sap_postings")
      .select("status, sap_docnum")
      .eq("case_id", uuid(id))
      .eq("owner_user_id", user)
      .eq("kind", "AP")
      .eq("sap_env", sapEnv)
      .maybeSingle();
    dbCheck(existing.error);
    if (
      existing.data?.sap_docnum &&
      (existing.data.status === "prepared" || existing.data.status === "posted")
    ) {
      return {
        ok: true,
        alreadyCreated: true,
        draft: existing.data.status === "prepared",
        docEntry: existing.data.sap_docnum,
        message:
          existing.data.status === "prepared"
            ? `${sapName} A/P Invoice Draft ${existing.data.sap_docnum} already exists for this case.`
            : "An AP invoice was already posted for this case; no draft was created.",
      };
    }

    let matchJob = await readSapMatchJob(db, user, id);
    if (
      !matchJob ||
      matchJob.status === "failed" ||
      matchJob.status === "cancelled" ||
      (matchJob.status === "succeeded" &&
        !isSapMatchForEnvironment(matchJob.result, sapEnv))
    ) {
      matchJob = await enqueueSapMatch(db, user, id, true);
    }
    if (
      matchJob.status !== "succeeded" ||
      !matchJob.result ||
      !isSapMatchForEnvironment(matchJob.result, sapEnv)
    ) {
      throw new ApiError(
        "The latest SAP re-check is still running. Wait for the SAP tab to finish, then create the draft.",
        409,
      );
    }
    const cachedMatch = matchJob.result;

    let outcome;
    try {
      outcome = await withSapServiceLayer(async (client) => {
        const match = cachedMatch;
        if (!match.available) throw new ApiError(match.reason, 409);
        const plan = match.result.payload;
        if (match.result.status !== "ready" || !plan) {
          throw new ApiError(
            "This invoice is not ready. Resolve every open item in the match before creating the draft.",
            409,
          );
        }
        if (
          match.result.method !== "2-way" &&
          match.invoice.lines.some((line) => line.rate === null)
        ) {
          throw new ApiError(
            "Every goods invoice line needs a unit price from the PDF before creating a draft.",
            409,
          );
        }

        // The background result may be a few seconds old. Duplicate status and
        // every selected base document are re-read immediately before the write.
        let cancelled: number[] = [];
        const posted = await client.findInvoiceByReference(
          plan.cardCode,
          plan.numAtCard,
          (numbers) => {
            cancelled = numbers;
          },
        );
        if (
          cancelled.join(",") !==
          (match.context?.cancelledInvoices ?? []).join(",")
        ) {
          throw new ApiError(
            "The cancellation history changed in SAP. Refresh the match and check the invoice again.",
            409,
          );
        }
        if (posted) {
          throw new ApiError(
            `This vendor invoice is already in SAP as A/P invoice ${posted.DocNum ?? posted.DocEntry ?? "?"}.`,
            409,
          );
        }
        const otherDraft = await client.findDraftByVendorReference(
          plan.cardCode,
          plan.numAtCard,
        );
        if (
          otherDraft &&
          !String(otherDraft.Comments ?? "").startsWith(`Samrat case ${id}`)
        ) {
          throw new ApiError(
            `This vendor invoice is already in SAP as draft ${otherDraft.DocNum ?? otherDraft.DocEntry ?? "?"}.`,
            409,
          );
        }

        // Re-read every base document right before writing, never trust the earlier read.
        const bases = new Map<string, SapMatchDocument>();
        for (const base of match.result.baseDocuments) {
          const document = (base.kind === "GRPO"
            ? await client.getGrpo(base.docEntry)
            : await client.getPurchaseOrder(
                base.docEntry,
              )) as unknown as SapMatchDocument;
          if (
            document.DocEntry !== base.docEntry ||
            document.DocNum !== base.docNum ||
            document.CardCode !== plan.cardCode ||
            document.Cancelled !== "tNO" ||
            document.DocumentStatus !== "bost_Open"
          ) {
            throw new ApiError(
              `SAP ${base.kind === "GRPO" ? "receipt" : "purchase order"} ${base.docNum} changed or is no longer open. Refresh the match.`,
              409,
            );
          }
          if (base.kind === "PO" && match.context) {
            const freshLines = mapPoLines([document]);
            for (const planned of plan.lines.filter(
              (l) => l.baseType === 22 && l.baseEntry === base.docEntry,
            )) {
              const prior = match.context.poLines.find(
                (l) =>
                  l.docEntry === base.docEntry &&
                  l.lineNum === planned.baseLine,
              );
              const fresh = freshLines.find(
                (l) => l.lineNum === planned.baseLine,
              );
              if (
                !prior ||
                !fresh ||
                (
                  [
                    "taxCode",
                    "lineRemarks",
                    "headerRemarks",
                    "description",
                    "accountCode",
                  ] as const
                ).some(
                  (k) => k in prior && (prior[k] ?? "") !== (fresh[k] ?? ""),
                )
              ) {
                throw new ApiError(
                  "The purchase order details changed in SAP. Refresh the match before creating a draft.",
                  409,
                );
              }
            }
          }
          bases.set(
            `${base.kind === "GRPO" ? 20 : 22}:${base.docEntry}`,
            document,
          );
        }

        const liveReceipts = mapReceiptLines(
          [...bases]
            .filter(([key]) => key.startsWith("20:"))
            .map(([, doc]) => doc),
          [],
          sapFieldConfig(),
        );
        if (separateFreight(match)) {
          const current = await loadMatchState(db, id);
          try {
            confirmFreight(
              match,
              liveReceipts,
              body?.freightRevision,
              current.decisions[FREIGHT_KEY],
            );
          } catch (error) {
            throw new ApiError(
              error instanceof Error ? error.message : "Review freight again.",
              409,
            );
          }
        }
        const supplier = await client.getSupplier(plan.cardCode, {
          includeWithholding:
            tataReceipt(plan) && (plan.freightExpense ?? 0) > 0,
        });
        if (!supplier || supplier.CardCode !== plan.cardCode)
          throw new ApiError("Check the supplier in SAP.", 409);
        const shipFrom = shipFromPreview(
          shipFromEvidence(
            supplier,
            [...bases]
              .filter(([key]) => key.startsWith("20:"))
              .map(([, doc]) => doc),
            [...bases]
              .filter(([key]) => key.startsWith("22:"))
              .map(([, doc]) => doc),
          ),
          plan.cardCode,
          match.invoice.vendorGstin,
          match.result.baseDocuments,
        );
        let address: string;
        try {
          address = confirmShipFrom(
            shipFrom,
            body?.shipFrom,
            body?.shipFromRevision,
          );
        } catch (error) {
          throw new ApiError(
            error instanceof Error ? error.message : "Check Ship From ID.",
            409,
          );
        }
        const header = await loadHeader(
          db,
          client,
          id,
          match,
          selectedWeights(plan, liveReceipts),
          choices,
        );
        if (
          header.preview.weightRevision &&
          choices.weightRevision !== header.preview.weightRevision
        )
          throw new ApiError(
            "The weight details have changed. Refresh the SAP match and review the weights again.",
            409,
          );
        if (
          !draftSelectionsComplete(header.preview, {
            ...choices,
            materialForm: header.preview.materialForm.selectedValue,
            transporter: header.preview.transporter.selectedValue,
          })
        )
          throw new ApiError(
            "Review the weight choices, Material Form and Transporter before creating a draft.",
            409,
          );
        // Reuse the live base read to check the evidence behind a case-only link.
        if (
          match.result.lines.some(
            (line) => line.itemIdentification?.method === "single-receipt",
          )
        ) {
          const planned = plan.lines[0];
          const original = match.context?.receipts.find(
            (r) =>
              r.docEntry === planned.baseEntry &&
              r.lineNum === planned.baseLine,
          );
          const base = bases.get(`20:${planned.baseEntry}`);
          const fresh =
            base && match.context
              ? singleReceiptItem(
                  match.invoice,
                  {
                    ...match.context,
                    receipts: mapReceiptLines([base], [], sapFieldConfig()),
                  },
                  match.state,
                )
              : null;
          if (
            !fresh ||
            fresh.itemCode !== planned.itemCode ||
            fresh.lineNum !== planned.baseLine ||
            !original ||
            fresh.branchId !== original.branchId ||
            fresh.poDocEntry !== original.poDocEntry ||
            fresh.poLineNum !== original.poLineNum
          ) {
            throw new ApiError(
              "The receipt no longer matches this invoice. Recheck the receipt before creating a draft.",
              409,
            );
          }
        }

        await revalidateNonStockPoItems(plan, bases, (code) =>
          client.getItemInventoryState(code),
        );
        const { payload, currency, sourceLineGroups } =
          buildMatchedDraftPayload({
            caseId: id,
            plan,
            bases,
            supplier,
            freightExpenseCode: freightExpenseCode(),
            invoiceRates: match.invoice.lines.map((line) => line.rate),
            invoiceLines: match.invoice.lines,
            localCurrency: [...bases.values()].some(
              (base) => base.DocType === "dDocument_Service",
            )
              ? (await client.getAdminCurrencies()).LocalCurrency
              : undefined,
          });
        Object.assign(payload, header.values);
        payload.ShipFrom = address;
        header.preview.fields.push({
          key: "ShipFrom",
          label: "Ship From ID",
          value: address,
          source:
            address === shipFrom?.selectedValue
              ? shipFrom.source
              : "Reviewer selection",
        });
        const [grpos, pos] = await Promise.all([
          plan.lines.some((line) => line.baseType === 20)
            ? fetchSapOpenGRPOs(sapEnv, true)
            : Promise.resolve([]),
          plan.lines.some((line) => line.baseType === 22)
            ? fetchSapOpenPOs(sapEnv, true)
            : Promise.resolve([]),
        ]);
        const entries = new Map<number, number>();
        const openFields = openDocumentDraftFields(
          plan,
          { grpos, pos },
          entries,
        );
        checkSeriesRevision(plan, openFields.Series, body?.seriesRevision);
        Object.assign(
          payload,
          openFields,
          receiptInvoiceFields(plan, match.invoice, currency),
        );
        Object.assign(
          payload,
          await exactFreightTotals(
            plan,
            match.invoice,
            payload,
            bases,
            client.getGoodsWithholdingRule,
          ),
        );
        Object.assign(
          payload,
          poInvoiceFields(plan, match.invoice, currency, payload),
        );
        const expectedPoTotal = poTotalApplies(plan, currency)
          ? match.invoice.total
          : null;
        for (const line of plan.lines) {
          if (line.baseType !== 20) continue;
          const entry = bases.get(`20:${line.baseEntry}`)?.AttachmentEntry;
          if (entry === undefined) continue;
          const current = entries.get(line.baseEntry);
          if (current && current !== entry)
            throw new MatchDraftError(
              "Receipt attachments changed. Refresh the match.",
            );
          if (typeof entry === "number" && entry > 0)
            entries.set(line.baseEntry, entry);
        }
        if (
          !invoiceCurrencyMatchesSap(match.invoice.currency, currency, [
            match.invoice.vendorGstin,
            match.invoice.shipToGstin,
          ])
        ) {
          throw new ApiError(
            "The vendor invoice currency differs from the selected SAP documents.",
            409,
          );
        }

        const first = [...bases.values()][0] as SapMatchDocument & {
          Series?: number;
          BPL_IDAssignedToInvoice?: number | null;
        };
        let attachment: Promise<number | undefined> | undefined;
        const draftClient = {
          ...client,
          async createDraft(draft: Record<string, unknown>) {
            if (entries.size) {
              const entry = await (attachment ??= draftAttachmentEntry(
                [...entries.values()],
                client,
              ));
              draft.AttachmentEntry = entry;
            }
            const submit = () => client.createDraft(draft);
            return sapEnv === "live"
              ? submitProductionDraft(
                  db,
                  {
                    caseId: id,
                    userId: user,
                    vendor: plan.cardCode,
                    invoice: plan.numAtCard,
                  },
                  submit,
                )
              : submit();
          },
        };
        const created = await createMatchedDraft(draftClient, {
          payload,
          currency,
          postingDate: plan.docDate,
          taxDate: plan.taxDate,
          baseDocument: first,
          numberingSeries: body?.numberingSeries,
          environment: sapEnv,
        });
        const correction =
          separateFreight(match) && match.state.decisions[FREIGHT_KEY]?.freight;
        const expenseCode = freightExpenseCode();
        const correctedFreight =
          correction && expenseCode
            ? { code: expenseCode, amount: correction.amount }
            : undefined;
        let review = draftReview(
          created.submittedPayload,
          created.created,
          expectedPoTotal,
          correctedFreight,
        );
        if (review.length && created.created.DocEntry) {
          const fresh = await client
            .getDraft(created.created.DocEntry)
            .catch(() => null);
          if (
            fresh &&
            fresh.DocEntry === created.created.DocEntry &&
            fresh.CardCode === plan.cardCode
          ) {
            created.created = fresh;
            review = draftReview(
              created.submittedPayload,
              fresh,
              expectedPoTotal,
              correctedFreight,
            );
          }
        }
        return { match, plan, created, header, sourceLineGroups, review };
      }, sapEnv);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (error instanceof MatchDraftError)
        throw new ApiError(error.message, 409, {
          numberingSeriesRequired: error.numberingSeriesRequired,
        });
      console.error("SAP matched AP draft creation failed", {
        caseId: id,
        error: error instanceof Error ? error.message : String(error),
      });
      return NextResponse.json(
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : "SAP draft creation failed.",
        },
        { status: 502 },
      );
    }

    const { match, plan, created, header, sourceLineGroups, review } = outcome;
    const docEntry = created.created.DocEntry;
    if (!Number.isInteger(docEntry) || !docEntry) {
      return NextResponse.json(
        {
          ok: false,
          error:
            "SAP may have created the draft but did not return its entry number. Check SAP before retrying.",
        },
        { status: 502 },
      );
    }

    const first = match.result.baseDocuments[0];
    const saved = await db.from("sap_postings").upsert(
      {
        case_id: uuid(id),
        owner_user_id: user,
        kind: "AP",
        status: "prepared",
        sap_env: sapEnv,
        sap_docnum: String(docEntry),
        payload: {
          documentType: "APInvoiceDraft",
          caseId: id,
          matched: true,
          serviceInvoice: match.result.method === "2-way",
          matchSnapshot: saveSapMatch(match, created.postingDate),
          method: match.result.method,
          baseKind: match.result.baseDocuments.some((doc) => doc.kind === "PO")
            ? "PO"
            : "GRPO",
          baseDocNum: first.docNum,
          baseDocEntry: first.docEntry,
          baseDocuments: match.result.baseDocuments,
          invoiceNumber: plan.numAtCard,
          postingDate: created.postingDate,
          requestedPostingDate: plan.docDate,
          invoiceDate: plan.taxDate,
          usedHistoricalTestPostingDate: created.usedHistoricalPostingDate,
          numberingSeries: created.series,
          lines: plan.lines,
          freightExpense: plan.freightExpense,
          freightCorrection: separateFreight(match)
            ? match.state.decisions[FREIGHT_KEY]
            : undefined,
          freightExcluded: plan.freightExcluded,
          draftHeaderFields: header.values,
          draftHeaderEvidence: header.preview.fields,
          weightReview: header.preview.weightReview,
          review,
          submittedPayload: created.submittedPayload,
          draftLineSources: sourceLineGroups,
        },
        response: {
          DocEntry: docEntry,
          DocNum: created.created.DocNum,
          CardCode: created.created.CardCode ?? plan.cardCode,
          SapDocumentSnapshot: sapDocumentSnapshot(created.created),
        },
        error: null,
      },
      { onConflict: "case_id,kind,sap_env" },
    );
    dbCheck(saved.error);
    const event = await db.from("case_review_events").insert({
      case_id: id,
      owner_user_id: user,
      action: "sap_ap_draft_created",
      details: {
        sapEnv,
        docEntry,
        matched: true,
        baseDocuments: match.result.baseDocuments,
        decisions: match.state.decisions,
        draftLineSources: sourceLineGroups,
        allocations: match.state.allocations,
        draftHeaderFields: header.values,
        draftHeaderEvidence: header.preview.fields,
        weightReview: header.preview.weightReview,
        requestedNumberingSeries: body?.numberingSeries ?? null,
        numberingSeries: created.series,
      },
    });
    if (event.error)
      console.error("Could not record SAP draft event:", event.error.message);

    return {
      ok: true,
      draft: true,
      docEntry,
      docNum: created.created.DocNum,
      postingDate: created.postingDate,
      invoiceDate: plan.taxDate,
      usedHistoricalTestPostingDate: created.usedHistoricalPostingDate,
      reviewRequired: review.length > 0,
      message: review.length
        ? `Draft ${docEntry} saved. Check the ${review.join(" and ")} in SAP before posting. Do not create another draft.`
        : created.usedHistoricalPostingDate
          ? `${sapName} A/P Invoice Draft ${docEntry} created with posting date ${created.postingDate}. The vendor invoice date ${plan.taxDate} was kept; SAP Test had no reporting rate for it. No invoice was posted.`
          : `${sapName} A/P Invoice Draft ${docEntry} created. No invoice was posted.`,
    };
  });
}
