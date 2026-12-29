import { matchWithFreight } from "./freight-review";
import { shipFromEvidence } from "./ship-from";
import type { SapSupplierRow } from "./service-layer";
import { singleReceiptItem } from "@/lib/sap-match/single-receipt";
import {
  freightExpenseCode,
  readSapEnvironment,
  sapCompanyKey,
  type SapEnvironment,
} from "./config";
import { dbCheck } from "@/server/api/helpers";
import {
  evaluateMatch,
  itemMappingKey,
  normalizeRef,
} from "@/lib/sap-match/engine";
import { UNRELATED_DOCUMENT_FIELD } from "@/lib/unrelated-document";
import {
  EMPTY_MATCH_STATE,
  type MatchContext,
  type MatchInvoice,
  type MatchResult,
  type MatchRules,
  type MatchState,
  type SapItemInfo,
} from "@/lib/sap-match/types";
import type { createSupabaseAdminClient } from "@/server/supabase/admin";
import { sapPostingDate } from "./dates";
import { resolveReceiptSupplier } from "./receipt-supplier";
import {
  recordedInvoiceEvidence,
  sameInvoiceDetails,
} from "./recorded-invoice";
import { loadCatalogSuggestions } from "./catalog-suggestions";
import {
  branchForShipTo,
  buildMatchInvoice,
  mapPoLines,
  mapReceiptLines,
  resolveVendor,
  rulesFromRow,
  vendorKeys,
  type SapFieldConfig,
} from "./match-mapping";
import type { withSapServiceLayer } from "./service-layer";

type Db = ReturnType<typeof createSupabaseAdminClient>;
export type CaseMatchClient = Parameters<
  Parameters<typeof withSapServiceLayer>[0]
>[0];
type Client = CaseMatchClient;

export type CaseMatchReads = {
  clientForInvoice: (invoice: MatchInvoice, client: Client) => Client;
  checkedAt?: () => string | undefined;
};

type StoredMismatchAttribution = {
  field_name: unknown;
  values_json: unknown;
  resolution_status: unknown;
};

/**
 * Returns document IDs that the authoritative packet review identified as
 * unrelated to the transaction. Rejected review findings are deliberately
 * ignored because the reviewer has said that attribution is wrong.
 */
export function authoritativeOutlierDocumentIds(
  mismatches: StoredMismatchAttribution[],
): Set<string> {
  const outlierIds = new Set<string>();
  for (const mismatch of mismatches) {
    if (
      mismatch.field_name !== UNRELATED_DOCUMENT_FIELD ||
      mismatch.resolution_status === "rejected" ||
      !Array.isArray(mismatch.values_json)
    ) {
      continue;
    }
    for (const value of mismatch.values_json) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const attribution = value as Record<string, unknown>;
      if (
        attribution.isOutlier !== true ||
        typeof attribution.docId !== "string"
      )
        continue;
      const documentId = attribution.docId.trim();
      if (documentId) outlierIds.add(documentId);
    }
  }
  return outlierIds;
}

export type CaseMatch =
  | { available: false; reason: string; recoveryAction?: "reanalyze" }
  | {
      available: true;
      invoice: MatchInvoice;
      rules: MatchRules;
      state: MatchState;
      vendor: MatchContext["vendor"];
      branch: MatchContext["branch"];
      result: MatchResult;
      /** Where the time went for this run, in milliseconds. */
      timings?: Array<{ step: string; ms: number }>;
      /**
       * What SAP said when it was read. Kept server-side so a reviewer's choice
       * can be re-evaluated without reading SAP again; never sent to the browser.
       */
      context?: MatchContext;
    };

type Timings = Array<{ step: string; ms: number }>;

/** Records how long every SAP client call takes, without changing what it does. */
function timedClient<T extends object>(client: T, timings: Timings): T {
  return new Proxy(client, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function" || typeof property !== "string")
        return value;
      return (...args: unknown[]) => {
        const started = Date.now();
        const record = () =>
          timings.push({ step: `sap.${property}`, ms: Date.now() - started });
        const result = value.apply(target, args);
        if (result && typeof result.then === "function")
          return result.then(
            (done: unknown) => {
              record();
              return done;
            },
            (error: unknown) => {
              record();
              throw error;
            },
          );
        record();
        return result;
      };
    },
  });
}

export function sapFieldConfig(): SapFieldConfig {
  const field = (name: string, fallback: string) => {
    const value = (process.env[name] ?? fallback).trim();
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) ? value : undefined;
  };
  return {
    freightCode: freightExpenseCode(),
    vehicleField: field("SAP_GRPO_VEHICLE_FIELD", "U_VEHNO"),
    invoiceRefField: field("SAP_GRPO_INVOICE_FIELD", "U_TATAINV"),
    eWayBillField: field("SAP_GRPO_EWAY_FIELD", "U_WAYBNO"),
    lorryReceiptField: field("SAP_GRPO_LR_FIELD", "U_LRNO"),
    poRefFields: (process.env.SAP_PO_REF_FIELDS ?? "")
      .split(",")
      .map((field) => field.trim())
      .filter(Boolean),
  };
}

export async function loadMatchRules(
  db: Db,
  environment = readSapEnvironment(),
): Promise<MatchRules> {
  const { data, error } = await db
    .from("sap_match_rules")
    .select("*")
    .eq("organization_id", sapCompanyKey("default", environment))
    .maybeSingle();
  dbCheck(error);
  return rulesFromRow(data);
}

export async function saveMatchRules(db: Db, rules: MatchRules) {
  const { error } = await db.from("sap_match_rules").upsert(
    {
      organization_id: sapCompanyKey("default"),
      qty_tolerance_pct: rules.qtyTolerancePct,
      rate_tolerance_pct: rules.rateTolerancePct,
      freight_policy: rules.freightPolicy,
      posting_date: rules.postingDate,
      receipt_window_days: rules.receiptWindowDays,
      branches: rules.branches,
    },
    { onConflict: "organization_id" },
  );
  dbCheck(error);
}

export async function loadMatchState(
  db: Db,
  caseId: string,
): Promise<MatchState> {
  const { data, error } = await db
    .from("sap_match_state")
    .select("decisions, allocations")
    .eq("case_id", caseId)
    .maybeSingle();
  dbCheck(error);
  if (!data) return { ...EMPTY_MATCH_STATE, decisions: {}, allocations: {} };
  return {
    decisions:
      data.decisions &&
      typeof data.decisions === "object" &&
      !Array.isArray(data.decisions)
        ? (data.decisions as MatchState["decisions"])
        : {},
    allocations:
      data.allocations &&
      typeof data.allocations === "object" &&
      !Array.isArray(data.allocations)
        ? (data.allocations as MatchState["allocations"])
        : {},
  };
}

export async function saveMatchState(
  db: Db,
  caseId: string,
  userId: string,
  state: MatchState,
) {
  const { error } = await db.from("sap_match_state").upsert(
    {
      case_id: caseId,
      owner_user_id: userId,
      decisions: state.decisions,
      allocations: state.allocations,
    },
    { onConflict: "case_id" },
  );
  dbCheck(error);
}

async function loadVendorMapping(
  db: Db,
  keys: string[],
  environment: SapEnvironment,
) {
  if (!keys.length) return null;
  const { data, error } = await db
    .from("sap_vendor_mappings")
    .select("vendor_key, sap_card_code, sap_card_name")
    .in(
      "vendor_key",
      keys.map((key) => sapCompanyKey(key, environment)),
    );
  dbCheck(error);
  const matched = data ?? [];
  if (!matched.length) return null;
  const cardCodes = new Set(matched.map((row) => String(row.sap_card_code)));
  if (cardCodes.size !== 1) return null;
  const row = matched[0];
  return {
    cardCode: String(row.sap_card_code),
    cardName: String(row.sap_card_name ?? row.sap_card_code),
    mappingKey: String(row.vendor_key),
  };
}

export async function saveVendorMapping(
  db: Db,
  input: {
    vendorKeys: string[];
    cardCode: string;
    cardName: string | null;
    userId: string;
  },
  environment = readSapEnvironment(),
) {
  const { error } = await db.from("sap_vendor_mappings").upsert(
    input.vendorKeys.map((vendorKey) => ({
      vendor_key: sapCompanyKey(vendorKey, environment),
      sap_card_code: input.cardCode,
      sap_card_name: input.cardName,
      created_by: input.userId,
    })),
    { onConflict: "vendor_key" },
  );
  dbCheck(error);
}

async function loadItemMappings(
  db: Db,
  vendorCardCode: string,
  environment: SapEnvironment,
) {
  const shared = sapCompanyKey("*", environment);
  const { data, error } = await db
    .from("sap_item_mappings")
    .select("vendor_item_key, sap_item_code, vendor_card_code")
    .in("vendor_card_code", [
      sapCompanyKey(vendorCardCode, environment),
      shared,
    ]);
  dbCheck(error);
  const map: Record<string, string> = {};
  const scopes: NonNullable<MatchContext["itemMappingScopes"]> = {};
  for (const row of [...(data ?? [])].sort(
    (a, b) =>
      Number(a.vendor_card_code !== shared) -
      Number(b.vendor_card_code !== shared),
  )) {
    map[String(row.vendor_item_key)] = String(row.sap_item_code);
    scopes[String(row.vendor_item_key)] =
      row.vendor_card_code === shared ? "shared" : "supplier";
  }
  return { map, scopes };
}

export async function saveItemMapping(
  db: Db,
  input: {
    vendorCardCode: string;
    vendorItemKey: string;
    sapItemCode: string;
    sapItemName: string | null;
    userId: string;
  },
  environment = readSapEnvironment(),
) {
  const { error } = await db.from("sap_item_mappings").upsert(
    {
      vendor_card_code: sapCompanyKey(input.vendorCardCode, environment),
      vendor_item_key: input.vendorItemKey,
      sap_item_code: input.sapItemCode,
      sap_item_name: input.sapItemName,
      created_by: input.userId,
    },
    { onConflict: "vendor_card_code,vendor_item_key" },
  );
  dbCheck(error);
}

/**
 * Reads the packet and SAP, then evaluates the match. Nothing is written to
 * SAP or to the database here.
 */
export async function computeCaseMatch(params: {
  db: Db;
  client: Client;
  /** Provisional, source-reviewed input for read-only preparation. Never saved here. */
  packet?: {
    documents: Parameters<typeof buildMatchInvoice>[0]["documents"];
    mismatchAttributions: StoredMismatchAttribution[];
  };
  reads?: CaseMatchReads;
  environment?: SapEnvironment;
  caseRow: {
    id: string;
    invoice_number: unknown;
    po_number: unknown;
    processing_meta?: unknown;
  };
}): Promise<CaseMatch> {
  const { db, caseRow, environment = readSapEnvironment() } = params;
  const timings: Timings = [];
  const runStarted = Date.now();
  const mark = (step: string, since: number) =>
    timings.push({ step, ms: Date.now() - since });
  const packetStarted = Date.now();
  const [documents, mismatchAttributions] = params.packet
    ? [
        { data: params.packet.documents, error: null },
        { data: params.packet.mismatchAttributions, error: null },
      ]
    : await Promise.all([
        db
          .from("packet_documents")
          .select(
            "client_document_id, document_type, extracted_fields, source_file_name, source_hint",
          )
          .eq("case_id", caseRow.id)
          .order("created_at"),
        db
          .from("packet_mismatches")
          .select("field_name, values_json, resolution_status")
          .eq("case_id", caseRow.id)
          .eq("field_name", UNRELATED_DOCUMENT_FIELD),
      ]);
  dbCheck(documents.error);
  dbCheck(mismatchAttributions.error);
  const outlierIds = authoritativeOutlierDocumentIds(
    (mismatchAttributions.data ?? []) as StoredMismatchAttribution[],
  );
  const caseMeta =
    caseRow.processing_meta &&
    typeof caseRow.processing_meta === "object" &&
    !Array.isArray(caseRow.processing_meta)
      ? (caseRow.processing_meta as Record<string, unknown>)
      : {};
  const invoice = buildMatchInvoice({
    caseInvoiceNumber: caseRow.invoice_number,
    casePoNumber: caseRow.po_number,
    invoiceAssemblies: caseMeta.invoiceAssemblies,
    documents: (documents.data ?? []).filter(
      (document) =>
        typeof document.client_document_id !== "string" ||
        !outlierIds.has(document.client_document_id),
    ),
  });
  if (!invoice) {
    return {
      available: false,
      reason: "This case has no numbered vendor invoice to match against SAP.",
    };
  }
  if (invoice.extractionIssue || !invoice.lines.length) {
    return {
      available: false,
      recoveryAction: "reanalyze",
      reason:
        invoice.extractionIssue ??
        "Invoice item extraction is incomplete: no product rows were saved. Review the invoice and analyze the case again before SAP matching.",
    };
  }

  // Only read-only background matching opts into read-ahead. Draft creation
  // and all callers without this option continue to use fresh SAP requests.
  const client = timedClient(
    params.reads?.clientForInvoice(invoice, params.client) ?? params.client,
    timings,
  );

  mark("db.packet", packetStarted);
  const [rules, state] = await Promise.all([
    loadMatchRules(db, environment),
    loadMatchState(db, caseRow.id),
  ]);
  const config = sapFieldConfig();
  const branch = branchForShipTo(invoice.shipToGstin, rules);
  const keys = vendorKeys(invoice);
  let vendor: { cardCode: string; cardName: string } | null = null;
  let ambiguous: Array<{ cardCode: string; cardName: string; why: string }> =
    [];
  let supplierRows: SapSupplierRow[] = [];
  let suppliersRead: number | undefined;
  let supplierIdentification: MatchContext["supplierIdentification"] = null;
  let receiptSearch: MatchContext["receiptSearch"];
  let discoveredReceipts: Awaited<
    ReturnType<Client["findOpenReceiptDocumentsForInvoice"]>
  > | null = null;
  let itemMappingScopes: MatchContext["itemMappingScopes"] = {};
  const itemMappingConflicts: NonNullable<
    MatchContext["itemMappingConflicts"]
  > = {};
  const identify = (
    supplier: { BPAddresses?: Array<{ GSTIN?: string | null }> },
    method: "reviewer" | "saved-mapping",
    mappingKey?: string,
  ) => ({
    method,
    sapGstins: [
      ...new Set(
        (supplier.BPAddresses ?? [])
          .map((address) =>
            String(address.GSTIN ?? "")
              .trim()
              .toUpperCase(),
          )
          .filter(Boolean),
      ),
    ],
    ...(mappingKey ? { mappingKey } : {}),
  });
  // A reviewer-confirmed choice is scoped to this case and never inferred.
  const selectedCardCode = state.decisions["vendor-link"]?.choice;
  if (selectedCardCode) {
    const supplier = await client.getSupplier(selectedCardCode);
    if (supplier) {
      supplierRows = [supplier];
      vendor = { cardCode: supplier.CardCode, cardName: supplier.CardName };
      supplierIdentification = identify(supplier, "reviewer");
    }
  }
  // A prior explicit link may be reused only for the same exact GSTIN and
  // vendor material code (or the same exact name when no GSTIN was available).
  const linked = vendor ? null : await loadVendorMapping(db, keys, environment);
  if (linked) {
    const supplier = await client.getSupplier(linked.cardCode);
    if (supplier) {
      supplierRows = [supplier];
      vendor = { cardCode: supplier.CardCode, cardName: supplier.CardName };
      supplierIdentification = identify(
        supplier,
        "saved-mapping",
        linked.mappingKey,
      );
    }
  }
  if (!vendor) {
    const targeted = invoice.vendorName
      ? await client.searchSuppliers(invoice.vendorName)
      : [];
    if (targeted.length) {
      supplierRows = targeted;
      suppliersRead = targeted.length;
      ({ vendor, ambiguous } = resolveVendor(invoice, targeted, (evidence) => {
        supplierIdentification = evidence;
      }));
    }
    if (!vendor && !ambiguous.length && invoice.vendorGstin) {
      const suppliers = await client.listSuppliers();
      supplierRows = suppliers;
      suppliersRead = suppliers.length;
      ({ vendor, ambiguous } = resolveVendor(invoice, suppliers, (evidence) => {
        supplierIdentification = evidence;
      }));
    }
  }

  // A legal supplier name need not equal SAP's division-specific BP name.
  // Discover the BP through literal invoice/e-way references before giving up.
  // Do not persist a mapping or invent a missing invoice GSTIN.
  if (!vendor && !selectedCardCode && invoice.supplyNature !== "services") {
    try {
      const documents = await client.findOpenReceiptDocumentsForInvoice({
        invoiceNumber: invoice.invoiceNumber,
        eWayBill: invoice.eWayBill,
        lorryReceipt: null,
        vehicles: [],
        invoiceRefField: config.invoiceRefField,
        eWayBillField: config.eWayBillField,
      });
      const codes = [
        ...new Set(
          documents.flatMap((document) =>
            typeof document.CardCode === "string" ? [document.CardCode] : [],
          ),
        ),
      ];
      const suppliers = (
        await Promise.all(codes.map((code) => client.getSupplier(code)))
      ).filter(
        (supplier): supplier is NonNullable<typeof supplier> =>
          supplier !== null,
      );
      const resolved = resolveReceiptSupplier(
        invoice,
        documents,
        suppliers,
        config,
      );
      if (resolved.vendor) {
        supplierRows = suppliers;
        vendor = resolved.vendor;
        ambiguous = [];
        supplierIdentification = resolved.identification;
        discoveredReceipts = documents.filter(
          (document) => document.CardCode === resolved.vendor?.cardCode,
        );
      } else if (resolved.ambiguous.length) {
        ambiguous = resolved.ambiguous;
      }
    } catch (error) {
      console.warn(
        "Exact SAP receipt supplier lookup was incomplete; supplier confirmation is required.",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  // Without an invoice GSTIN, try exact delivery references before scanning
  // the entire supplier master. Only fall back to the full name lookup if needed.
  if (!vendor && !ambiguous.length && !invoice.vendorGstin) {
    const suppliers = await client.listSuppliers();
    supplierRows = suppliers;
    suppliersRead = suppliers.length;
    ({ vendor, ambiguous } = resolveVendor(invoice, suppliers, (evidence) => {
      supplierIdentification = evidence;
    }));
  }

  let receiptDocuments: Awaited<
    ReturnType<Client["listOpenReceiptDocumentsForVendor"]>
  > = [];
  let purchaseOrders: Awaited<
    ReturnType<Client["listOpenPurchaseOrdersForVendor"]>
  > = [];
  let itemMap: Record<string, string> = {};
  let cancelledInvoices: number[] = [];
  let existingInvoice: MatchContext["existingInvoice"] = null;
  if (vendor) {
    const posted = await client.findInvoiceByReference(
      vendor.cardCode,
      invoice.invoiceNumber,
      (numbers) => {
        cancelledInvoices = numbers;
      },
    );
    if (posted) {
      existingInvoice = {
        docNum: posted.DocNum ?? posted.DocEntry ?? "?",
        kind: "invoice",
        comparison: "possible",
      };
      if (typeof posted.DocEntry === "number") {
        try {
          const evidence = recordedInvoiceEvidence(
            await client.getPurchaseInvoice(posted.DocEntry),
            {
              docEntry: posted.DocEntry,
              docNum: existingInvoice.docNum,
              cardCode: vendor.cardCode,
              invoiceReference: invoice.invoiceNumber,
            },
          );
          if (evidence) {
            existingInvoice.evidence = evidence;
            if (
              !posted.multipleReferences &&
              sameInvoiceDetails(invoice, evidence)
            )
              existingInvoice.comparison = "confirmed";
            // Best effort: show the PO or receipt number, not SAP's internal entry.
            await Promise.all(
              evidence.lines.flatMap((line) => {
                const base = line.base;
                if (!base) return [];
                return [
                  (async () => {
                    try {
                      const document =
                        base.kind === "PO"
                          ? await client.getPurchaseOrder(base.docEntry)
                          : await client.getGrpo(base.docEntry);
                      const docNum = (document as { DocNum?: unknown }).DocNum;
                      if (
                        typeof docNum === "number" ||
                        typeof docNum === "string"
                      )
                        base.docNum = docNum;
                    } catch {
                      // The entry number is still shown.
                    }
                  })(),
                ];
              }),
            );
          }
        } catch {
          // Detail permissions / a transient read failure must never remove
          // the duplicate blocker or send this invoice through new matching.
          console.warn("Could not load recorded SAP invoice details", {
            caseId: caseRow.id,
            docEntry: posted.DocEntry,
          });
        }
      }
      mark("total", runStarted);
      return {
        available: true,
        invoice,
        rules,
        state,
        vendor,
        branch,
        timings,
        result: evaluateMatch({
          invoice,
          rules,
          state,
          context: {
            vendor,
            supplierIdentification,
            checkedAt: new Date().toISOString(),
            ambiguousVendors: [],
            branch,
            itemMap: {},
            items: {},
            receipts: [],
            poLines: [],
            existingInvoice,
            today: sapPostingDate(),
            closedBefore: null,
          },
        }),
      };
    }

    const [
      targetedReceipts,
      vendorReceipts,
      vendorPurchaseOrders,
      loadedItemMap,
    ] = await Promise.all([
      invoice.supplyNature === "services"
        ? Promise.resolve([])
        : discoveredReceipts !== null
          ? Promise.resolve(discoveredReceipts)
          : client.findOpenReceiptDocumentsForInvoice({
              cardCode: vendor.cardCode,
              invoiceNumber: invoice.invoiceNumber,
              eWayBill: invoice.eWayBill,
              lorryReceipt: invoice.lorryReceipt,
              vehicles: invoice.vehicles,
              invoiceRefField: config.invoiceRefField,
              eWayBillField: config.eWayBillField,
              lorryReceiptField: config.lorryReceiptField,
              vehicleField: config.vehicleField,
              onSearch: (search) => {
                receiptSearch = { method: "identifier", ...search };
              },
            }),
      invoice.supplyNature === "services"
        ? Promise.resolve([])
        : client.listOpenReceiptDocumentsForVendor(vendor.cardCode),
      client.listOpenPurchaseOrdersForVendor(vendor.cardCode),
      loadItemMappings(db, vendor.cardCode, environment),
    ]);
    itemMap = loadedItemMap.map;
    itemMappingScopes = loadedItemMap.scopes;
    // Exact packet references rank the right receipts, but they are not
    // guaranteed to have been copied onto every GRPO covered by a consolidated
    // supplier invoice. Include the supplier's complete open set and de-dupe by
    // SAP DocEntry so a second legitimate GRPO is never hidden.
    receiptDocuments = [
      ...new Map(
        [...targetedReceipts, ...vendorReceipts].flatMap((document) =>
          Number.isInteger(document.DocEntry)
            ? [[Number(document.DocEntry), document] as const]
            : [],
        ),
      ).values(),
    ];
    purchaseOrders = vendorPurchaseOrders;
    if (targetedReceipts.length) {
      receiptSearch ??= {
        method: "identifier",
        documentsRead: targetedReceipts.length,
        limit: 100,
      };
      receiptSearch = {
        ...receiptSearch,
        supplementedByVendor: true,
        documentsRead: receiptDocuments.length,
        limit: 1000,
      };
    } else {
      receiptSearch = {
        method: "vendor",
        documentsRead: receiptDocuments.length,
        limit: 1000,
      };
    }
    // A receipt can stay open after its PO is closed, so fetch any PO a receipt points to.
    const known = new Set(purchaseOrders.map((po) => po.DocEntry));
    const referenced = receiptDocuments
      .flatMap((document) => document.DocumentLines ?? [])
      .flatMap((line) =>
        line.BaseType === 22 &&
        typeof line.BaseEntry === "number" &&
        !known.has(line.BaseEntry)
          ? [line.BaseEntry]
          : [],
      );
    if (referenced.length) {
      purchaseOrders = [
        ...purchaseOrders,
        ...(await client.listPurchaseOrdersByEntries(referenced)),
      ];
    }
    const draft = await client.findDraftByVendorReference(
      vendor.cardCode,
      invoice.invoiceNumber,
    );
    // A draft this app created for this very case is expected, not a duplicate.
    if (
      draft &&
      !String(draft.Comments ?? "").startsWith(`Samrat case ${caseRow.id}`)
    ) {
      existingInvoice = {
        docNum: draft.DocNum ?? draft.DocEntry ?? "?",
        kind: "draft",
      };
    }
  }

  const receipts = mapReceiptLines(receiptDocuments, purchaseOrders, config);
  const receiptIdentity = vendor
    ? resolveReceiptSupplier(
        invoice,
        receiptDocuments,
        [
          {
            CardCode: vendor.cardCode,
            CardName: vendor.cardName,
            BPAddresses: supplierIdentification?.sapGstins.map((GSTIN) => ({
              GSTIN,
            })),
          },
        ],
        config,
      )
    : null;
  const referenceEntries = new Set(
    receiptIdentity?.identification?.receiptEvidence?.map(
      (entry) => entry.docEntry,
    ),
  );
  const deliveryItems = new Set(
    receipts
      .filter((receipt) => referenceEntries.has(receipt.docEntry))
      .map((receipt) => receipt.itemCode),
  );
  // Never replace an item link automatically. If exact shipment evidence
  // contains only other item codes, present the real receipt products for
  // reviewer confirmation and leave the saved mapping itself untouched.
  if (deliveryItems.size) {
    for (const line of invoice.lines) {
      const key = itemMappingKey(line);
      if (key && itemMap[key] && !deliveryItems.has(itemMap[key])) {
        itemMappingConflicts[key] = itemMap[key];
      }
    }
  }
  const localCurrency = purchaseOrders.some(
    (po) => po.DocType === "dDocument_Service",
  )
    ? await client
        .getAdminCurrencies()
        .then((admin) => admin.LocalCurrency)
        .catch(() => undefined)
    : undefined;
  const poLines = mapPoLines(purchaseOrders, config, localCurrency);
  const itemCodes = [
    ...receipts.map((line) => line.itemCode),
    ...poLines.map((line) => line.itemCode),
    ...Object.values(itemMap),
  ].filter(Boolean);
  const itemRows = itemCodes.length
    ? await client.listItemsByCodes(itemCodes)
    : [];
  const items: Record<string, SapItemInfo> = {};
  for (const row of itemRows) {
    items[row.ItemCode] = {
      name: row.ItemName || row.ItemCode,
      inventory:
        row.InventoryItem === "tYES"
          ? true
          : row.InventoryItem === "tNO"
            ? false
            : null,
    };
  }

  const receiptItemSuggestions = [...deliveryItems].map((itemCode) => ({
    itemCode,
    name: items[itemCode]?.name ?? itemCode,
    why: `Recorded on GRPO ${[...new Set(receipts.filter((receipt) => referenceEntries.has(receipt.docEntry) && receipt.itemCode === itemCode).map((receipt) => receipt.docNum))].join(", ")} with this invoice's exact invoice or e-way bill reference; product confirmation required`,
  }));

  const selectedSupplier = supplierRows.find(
    (s) => s.CardCode === vendor?.cardCode,
  );
  const context: MatchContext = {
    shipFrom: selectedSupplier
      ? shipFromEvidence(selectedSupplier, receiptDocuments, purchaseOrders)
      : undefined,
    vendor,
    supplierIdentification,
    receiptSearch,
    itemMappingScopes,
    itemMappingConflicts,
    receiptItemSuggestions,
    checkedAt: params.reads?.checkedAt?.() ?? new Date().toISOString(),
    ambiguousVendors: ambiguous,
    vendorKey: keys[0] ?? null,
    suppliersRead,
    branch,
    itemMap,
    items,
    receipts,
    poLines,
    cancelledInvoices,
    existingInvoice,
    today: sapPostingDate(),
    closedBefore: null,
  };
  // Keep catalog candidates separate from context.items: adding them there
  // could turn a suggestion into an automatic direct-code recognition.
  const unlinkedLines = invoice.lines.filter((line) => {
    const key = itemMappingKey(line);
    const mapped = key && itemMap[key] && !itemMappingConflicts[key];
    const direct =
      line.vendorItemCode &&
      Object.keys(items).some(
        (code) => normalizeRef(code) === normalizeRef(line.vendorItemCode),
      );
    return (
      !mapped &&
      !direct &&
      (Boolean(key && itemMappingConflicts[key]) ||
        !singleReceiptItem(invoice, context, state))
    );
  });
  const catalog =
    vendor && unlinkedLines.length
      ? await loadCatalogSuggestions(
          { ...invoice, lines: unlinkedLines },
          (query) => client.searchItems(query),
        )
      : {};

  Object.assign(context, catalog);
  const evaluateStarted = Date.now();
  const result = matchWithFreight({ invoice, context, rules, state });
  mark("evaluate", evaluateStarted);
  mark("total", runStarted);
  return {
    available: true,
    invoice,
    rules,
    state,
    vendor,
    branch,
    result,
    timings,
    context,
  };
}

export { itemMappingKey, normalizeRef };
