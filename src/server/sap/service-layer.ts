import {
  readSapEnvironment,
  readSapServiceConnection,
  type SapEnvironment,
} from "./config";
import { sapFetch, withSapReadConnection } from "./http";
import type { SapGrpo } from "./ap-draft";
import {
  indianFinancialYear,
  selectConfiguredGstApInvoiceSeries,
  selectExistingGstApInvoiceSeries,
  type SapNumberedApInvoice,
  type SapNumberingSeries,
  availableGstApSeries,
  type SapSeriesPeriod,
} from "./numbering-series";
import type { SapWithholdingTaxRow } from "./draft-total";
import { sapDocumentNumber } from "@/lib/sap-exact-po-match";
import { selectOpenGrposBasedOnPurchaseOrders } from "@/lib/sap-grpo-relations";
import { readODataCollection } from "./odata-pagination";
import {
  sapApDocumentsReadPath,
  type SapVendorInvoiceReference,
} from "./grpo-drafts";
import { itemsReadPath, type ItemsQuery } from "@/lib/sap-items-inspector";
import {
  businessPartnerReadPath,
  type BusinessPartnerQuery,
} from "@/lib/sap-business-partners";
import {
  grpoInspectorReadPath,
  type GrpoInspectorQuery,
  type GrpoReferenceFields,
} from "@/lib/sap-grpo-inspector";

type SapDraftResponse = {
  DocEntry?: number;
  DocNum?: number;
  DocDate?: string;
  TaxDate?: string;
  CardCode?: string;
  CardName?: string;
  NumAtCard?: string | null;
  DocTotal?: number;
  DocCurrency?: string;
  Comments?: string;
  DocObjectCode?: string;
  Cancelled?: string;
  WithholdingTaxDataCollection?: SapWithholdingTaxRow[];
  DocumentLines?: Array<{
    LineNum?: number;
    ItemCode?: string;
    ItemDescription?: string;
    Quantity?: number;
    BaseType?: number;
    BaseEntry?: number | null;
    BaseLine?: number | null;
  }>;
};

type SapItemInventoryState = {
  ItemCode?: string;
  InventoryItem?: string;
};

export type SapSupplierRow = {
  CardCode: string;
  CardName: string;
  SubjectToWithholdingTax?: string | null;
  WTCode?: string | null;
  BPAddresses?: Array<{
    GSTIN?: string | null;
    AddressName?: string | null;
    AddressType?: string | null;
  }>;
};
export type SapItemRow = {
  ItemCode: string;
  ItemName?: string;
  InventoryItem?: string;
};
/** A purchase order or goods receipt as returned for matching, with all its lines. */
export type SapMatchDocument = Record<string, unknown> & {
  DocEntry?: number;
  DocNum?: number;
  DocDate?: string;
  CardCode?: string;
  CardName?: string;
  NumAtCard?: string | null;
  Comments?: string | null;
  BPL_IDAssignedToInvoice?: number | null;
  DocCurrency?: string;
  DocumentLines?: Array<Record<string, unknown>>;
};

type ExactReceiptMatch = {
  identifier: { field: string; value: string };
  documents: SapMatchDocument[];
};

/**
 * One vendor invoice may cover several GRPOs, and each GRPO can carry a
 * different exact packet identifier (for example, a different vehicle). Keep
 * every document returned by an exact identifier query and de-duplicate the
 * overlaps by SAP's immutable DocEntry.
 */
export function combineExactReceiptMatches(
  matches: ExactReceiptMatch[],
  limit = 100,
) {
  const documents = new Map<number, SapMatchDocument>();
  const identifiers: ExactReceiptMatch["identifier"][] = [];
  for (const match of matches) {
    if (!match.documents.length) continue;
    identifiers.push(match.identifier);
    for (const document of match.documents) {
      const docEntry = Number(document.DocEntry);
      if (!Number.isInteger(docEntry) || documents.has(docEntry)) continue;
      documents.set(docEntry, document);
      if (documents.size >= limit) break;
    }
    if (documents.size >= limit) break;
  }
  return {
    documents: [...documents.values()],
    identifiers,
  };
}

export type SapReadDocument = Omit<SapGrpo, "DocumentLines"> & {
  CancelStatus?: string;
  multipleReferences?: boolean;
  NumAtCard?: string | null;
  DocTotal?: number;
  DocumentLines?: Array<
    NonNullable<SapGrpo["DocumentLines"]>[number] & {
      Price?: number;
      BaseType?: number;
      BaseEntry?: number | null;
      BaseLine?: number | null;
    }
  >;
};

export class SapServiceLayerError extends Error {
  constructor(
    public status: number,
    public sapDetail: string | undefined,
  ) {
    super(
      `SAP Service Layer returned HTTP ${status}${sapDetail ? `: ${sapDetail.slice(0, 300)}` : ""}.`,
    );
  }
}

export type SapInspectorServiceLayerDataset = "po" | "grpo" | "ap-invoice";

export async function withSapServiceLayer<T>(
  action: (client: {
    listOpenGrpos: () => Promise<SapGrpo[]>;
    listOpenGrposForPurchaseOrders: (
      purchaseOrders: SapReadDocument[],
    ) => Promise<SapGrpo[]>;
    getGrpo: (docEntry: number) => Promise<SapGrpo>;
    listGrposByDocNum: (docNum: number) => Promise<SapReadDocument[]>;
    getPurchaseOrder: (docEntry: number) => Promise<SapReadDocument>;
    getItemInventoryState: (itemCode: string) => Promise<SapItemInventoryState>;
    listPurchaseOrdersByDocNum: (docNum: number) => Promise<SapReadDocument[]>;
    getGoodsWithholdingRule: () => Promise<Record<string, unknown>>;
    getAdminCurrencies: () => Promise<{
      LocalCurrency?: string;
      SystemCurrency?: string;
    }>;
    getCurrencyRate: (currency: string, date: string) => Promise<number>;
    listInvoicesByAmount: (
      cardCode: string,
      amount: number,
    ) => Promise<SapReadDocument[]>;
    findInvoiceByReference: (
      cardCode: string,
      vendorReference: string,
      onCancelled?: (numbers: number[]) => void,
    ) => Promise<SapReadDocument | null>;
    listRecentInvoicesForVendor: (
      cardCode: string,
    ) => Promise<Record<string, unknown>[]>;
    listSupplierInvoiceDocuments: (
      cardCode: string,
      kind: "grpo" | "ap-invoice",
    ) => Promise<{ rows: SapMatchDocument[]; complete: boolean }>;
    findDraft: (comment: string) => Promise<SapDraftResponse | null>;
    listSuppliers: () => Promise<SapSupplierRow[]>;
    searchSuppliers: (query: string) => Promise<SapSupplierRow[]>;
    getSupplier: (
      cardCode: string,
      options?: { includeWithholding: boolean },
    ) => Promise<SapSupplierRow | null>;
    listBusinessPartnersPage: (
      query: BusinessPartnerQuery,
    ) => Promise<Record<string, unknown>[]>;
    listInspectorItemsPage: (
      query: ItemsQuery,
    ) => Promise<Record<string, unknown>[]>;
    readAttachmentFile: (entry: number, name: string) => Promise<Response>;
    uploadDraftAttachments: (
      body: import("undici").FormData,
    ) => Promise<Record<string, unknown>>;
    getAttachmentMetadata: (entry: number) => Promise<Record<string, unknown>>;
    listAttachmentMetadataByEntries: (
      entries: number[],
    ) => Promise<Map<number, Record<string, unknown>>>;
    listInspectorGrposPage: (
      query: GrpoInspectorQuery,
      fields: GrpoReferenceFields,
    ) => Promise<Record<string, unknown>[]>;
    listOpenReceiptDocumentsForVendor: (
      cardCode: string,
    ) => Promise<SapMatchDocument[]>;
    findOpenReceiptDocumentsForInvoice: (input: {
      cardCode?: string;
      invoiceNumber: string;
      eWayBill: string | null;
      lorryReceipt: string | null;
      vehicles: string[];
      invoiceRefField?: string;
      eWayBillField?: string;
      lorryReceiptField?: string;
      vehicleField?: string;
      onSearch?: (search: {
        field: string;
        value: string;
        identifiers: Array<{ field: string; value: string }>;
        documentsRead: number;
        limit: number;
      }) => void;
    }) => Promise<SapMatchDocument[]>;
    listOpenPurchaseOrdersForVendor: (
      cardCode: string,
    ) => Promise<SapMatchDocument[]>;
    listPurchaseOrdersByEntries: (
      entries: number[],
      batchSize?: 15 | 40,
    ) => Promise<SapMatchDocument[]>;
    listItemsByCodes: (codes: string[]) => Promise<SapItemRow[]>;
    searchItems: (query: string) => Promise<SapItemRow[]>;
    findDraftByVendorReference: (
      cardCode: string,
      vendorReference: string,
    ) => Promise<SapDraftResponse | null>;
    listApDocumentsByVendorReferences: (
      references: SapVendorInvoiceReference[],
      kind?: "draft" | "posted",
    ) => Promise<SapDraftResponse[]>;
    listApInvoicePostingDates: (onOrBefore: string) => Promise<string[]>;
    resolveGstApInvoiceSeries: (
      postingDate: string,
      branchId: number | null | undefined,
      baseSeries: number | undefined,
    ) => Promise<number | null>;
    getGstApSeriesCatalog: () => Promise<{
      series: SapNumberingSeries[];
      periods: SapSeriesPeriod[];
    }>;
    getSeriesName: (code: number) => Promise<string | null>;
    listGstApInvoiceSeries: (
      postingDate: string,
      branchId?: number | null,
    ) => Promise<Array<{ value: string; label: string }>>;
    createDraft: (
      payload: Record<string, unknown>,
    ) => Promise<SapDraftResponse>;
    getDraft: (docEntry: number) => Promise<SapDraftResponse>;
    getPurchaseInvoice: (docEntry: number) => Promise<Record<string, unknown>>;
    updateDraft: (
      docEntry: number,
      payload: Record<string, unknown>,
    ) => Promise<void>;
    getUserField: (
      tableName: string,
      description: string,
    ) => Promise<Record<string, unknown> | null>;
    getUserFields: (
      tableName: string,
      description: string,
    ) => Promise<Record<string, unknown>[]>;
    getUserFieldsByNames: (
      tableName: string,
      names: string[],
    ) => Promise<Record<string, unknown>[]>;
    listInspectorDocuments: (
      dataset: SapInspectorServiceLayerDataset,
      max: number,
      additionalHeaderFields?: string[],
    ) => Promise<Record<string, unknown>[]>;
  }) => Promise<T>,
  environment: SapEnvironment = readSapEnvironment(),
  options: { signal?: AbortSignal; readConnection?: typeof sapFetch } = {},
): Promise<T> {
  const config = readSapServiceConnection(environment);
  let cookie = "";
  let pending = Promise.resolve();
  function request(path: string, init: RequestInit = {}, timeoutMs = 30_000) {
    const connection = options.readConnection;
    if (!connection) return sendRequest(sapFetch, path, init, timeoutMs);
    // Start the timeout at dispatch, not while earlier batches are reading.
    const task = pending.then(async () => {
      try {
        return await sendRequest(connection, path, init, timeoutMs);
      } catch (error) {
        // SAP exposes these three read-only lookups as POST. Never retry
        // logins, document writes or an explicit client/permission error.
        const lookup =
          !init.method ||
          init.method === "GET" ||
          (init.method === "POST" &&
            [
              "/SeriesService_GetDocumentSeries",
              "/CompanyService_GetPeriods",
              "/CompanyService_GetFinancePeriods",
            ].includes(path));
        if (
          options.signal?.aborted ||
          !lookup ||
          (error instanceof SapServiceLayerError && error.status < 500)
        )
          throw error;
        return sendRequest(sapFetch, path, init, timeoutMs);
      }
    });
    pending = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }
  async function sendRequest(
    send: typeof sapFetch,
    path: string,
    init: RequestInit = {},
    timeoutMs = 30_000,
  ) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await send(`${config.baseUrl}${path}`, {
        ...init,
        redirect: "error",
        headers: {
          Accept: "application/json",
          ...(path === "/Attachments2" && init.method === "POST"
            ? {}
            : { "Content-Type": "application/json" }),
          ...(cookie ? { Cookie: cookie } : {}),
          ...init.headers,
        },
        signal:
          options.signal && path !== "/Logout"
            ? AbortSignal.any([controller.signal, options.signal])
            : controller.signal,
        cache: "no-store",
      });
      const body = (await response.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      if (!response.ok) {
        const sapError = body.error as
          { message?: { value?: string } } | undefined;
        const detail = sapError?.message?.value;
        throw new SapServiceLayerError(
          response.status,
          typeof detail === "string" ? detail : undefined,
        );
      }
      if (
        options.readConnection &&
        /^\/(Drafts|PurchaseInvoices)\?/.test(path) &&
        !Array.isArray(body.value)
      )
        throw new Error("Incomplete SAP invoice lookup.");
      return { response, body };
    } finally {
      clearTimeout(timer);
    }
  }

  const login = await request("/Login", {
    method: "POST",
    body: JSON.stringify({
      CompanyDB: config.company,
      UserName: config.username,
      Password: config.password,
    }),
  });
  const sessionId = login.body.SessionId;
  if (typeof sessionId !== "string" || !sessionId) {
    throw new Error("SAP Service Layer login did not return a session.");
  }
  const routeId = login.response.headers
    .get("set-cookie")
    ?.match(/ROUTEID=[^;\s,]+/)?.[0];
  cookie = [`B1SESSION=${sessionId}`, routeId].filter(Boolean).join("; ");

  function seriesRows(body: Record<string, unknown>): SapNumberingSeries[] {
    if (Array.isArray(body.value)) return body.value as SapNumberingSeries[];
    const collection = body.SeriesCollection;
    if (Array.isArray(collection)) return collection as SapNumberingSeries[];
    if (collection && typeof collection === "object") {
      const nested = (collection as { Series?: unknown }).Series;
      if (Array.isArray(nested)) return nested as SapNumberingSeries[];
      if (nested && typeof nested === "object")
        return [nested as SapNumberingSeries];
    }
    if (body.Series && typeof body.Series === "object") {
      return [body.Series as SapNumberingSeries];
    }
    return Number.isInteger(body.Series) ? [body as SapNumberingSeries] : [];
  }

  async function pageAll<T>(
    path: string,
    max: number,
    init?: RequestInit,
  ): Promise<T[]> {
    try {
      return await readODataCollection<T>({
        initialPath: path,
        baseUrl: config.baseUrl,
        max,
        read: async (nextPath) => (await request(nextPath, init)).body,
      });
    } catch (error) {
      const entity = path.split("?", 1)[0];
      throw new Error(
        `${entity} paging failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async function collectionOnce<T>(path: string, max: number): Promise<T[]> {
    const separator = path.includes("?") ? "&" : "?";
    const { body } = await request(`${path}${separator}$top=${max}`);
    return Array.isArray(body.value) ? (body.value as T[]).slice(0, max) : [];
  }

  async function listOpenGrposByFilter(filter: string): Promise<SapGrpo[]> {
    const rows = await pageAll<SapGrpo>(
      "/PurchaseDeliveryNotes?$select=DocEntry,DocNum,CardCode,CardName,DocumentStatus,Cancelled,DocumentLines" +
        `&$filter=${encodeURIComponent(filter)}` +
        "&$orderby=DocEntry%20asc",
      5000,
    );
    const seenDocEntries = new Set<number>();
    return rows.filter((document) => {
      if (
        typeof document.DocEntry !== "number" ||
        seenDocEntries.has(document.DocEntry)
      ) {
        return false;
      }
      seenDocEntries.add(document.DocEntry);
      return true;
    });
  }

  async function getGstApSeriesCatalog() {
    const [configured, categories] = await Promise.all([
      request("/SeriesService_GetDocumentSeries", {
        method: "POST",
        body: JSON.stringify({
          DocumentTypeParams: { Document: "18", DocumentSubType: "GA" },
        }),
      }),
      request("/CompanyService_GetPeriods", { method: "POST", body: "{}" }),
    ]);
    const ids = Array.isArray(categories.body.value)
      ? (categories.body.value as Array<{ AbsoluteEntry?: number }>)
      : [];
    if (!ids.length || ids.some((row) => !Number.isInteger(row.AbsoluteEntry)))
      throw new Error(
        "SAP posting-period configuration could not be read. Contact your SAP administrator.",
      );
    const periods: SapSeriesPeriod[] = [];
    // Bound concurrent reads to avoid flooding SAP in companies with many years.
    for (let offset = 0; offset < ids.length; offset += 4) {
      periods.push(
        ...(
          await Promise.all(
            ids.slice(offset, offset + 4).map(async (row) => {
              const { body } = await request(
                "/CompanyService_GetFinancePeriods",
                {
                  method: "POST",
                  body: JSON.stringify({
                    PeriodCategoryParams: {
                      AbsoluteEntry: row.AbsoluteEntry,
                    },
                  }),
                },
              );
              if (!Array.isArray(body.value))
                throw new Error(
                  "SAP did not return posting-period dates. Contact your SAP administrator.",
                );
              return body.value as SapSeriesPeriod[];
            }),
          )
        ).flat(),
      );
    }
    return { series: seriesRows(configured.body), periods };
  }

  try {
    return await action({
      async listOpenGrpos() {
        const rows = await listOpenGrposByFilter(
          "DocumentStatus eq 'bost_Open'",
        );
        return rows.filter((row) => row.Cancelled === "tNO");
      },
      async listOpenGrposForPurchaseOrders(purchaseOrders) {
        const cardCodes = Array.from(
          new Set(
            purchaseOrders.flatMap((purchaseOrder) =>
              typeof purchaseOrder.CardCode === "string" &&
              purchaseOrder.CardCode.trim()
                ? [purchaseOrder.CardCode]
                : [],
            ),
          ),
        );
        const candidates: SapGrpo[] = [];
        for (const cardCode of cardCodes) {
          const escapedCardCode = cardCode.replaceAll("'", "''");
          candidates.push(
            ...(await listOpenGrposByFilter(
              `DocumentStatus eq 'bost_Open' and CardCode eq '${escapedCardCode}'`,
            )),
          );
        }
        return selectOpenGrposBasedOnPurchaseOrders(candidates, purchaseOrders);
      },
      async getGrpo(docEntry) {
        const { body } = await request(`/PurchaseDeliveryNotes(${docEntry})`);
        return body as SapGrpo;
      },
      async listGrposByDocNum(docNum) {
        const filter = encodeURIComponent(`DocNum eq ${docNum}`);
        const { body } = await request(
          `/PurchaseDeliveryNotes?$select=DocEntry,DocNum,CardCode,CardName,NumAtCard,DocTotal,DocumentStatus,Cancelled,DocumentLines&$filter=${filter}&$top=100`,
        );
        return Array.isArray(body.value)
          ? (body.value as SapReadDocument[])
          : [];
      },
      async getPurchaseOrder(docEntry) {
        const { body } = await request(`/PurchaseOrders(${docEntry})`);
        return body as SapReadDocument;
      },
      async getItemInventoryState(itemCode) {
        const escapedItemCode = itemCode.replaceAll("'", "''");
        const { body } = await request(
          `/Items('${escapedItemCode}')?$select=ItemCode,InventoryItem`,
        );
        return body as SapItemInventoryState;
      },
      async listPurchaseOrdersByDocNum(docNum) {
        const filter = encodeURIComponent(`DocNum eq ${docNum}`);
        const { body } = await request(
          `/PurchaseOrders?$select=DocEntry,DocNum,CardCode,CardName,DocumentStatus,Cancelled&$filter=${filter}&$top=100`,
        );
        return Array.isArray(body.value)
          ? (body.value as SapReadDocument[])
          : [];
      },
      async getGoodsWithholdingRule() {
        const { body } = await request("/WithholdingTaxCodes('194Q')");
        return body;
      },
      async getAdminCurrencies() {
        const { body } = await request("/CompanyService_GetAdminInfo", {
          method: "POST",
          body: "{}",
        });
        return {
          LocalCurrency:
            typeof body.LocalCurrency === "string"
              ? body.LocalCurrency
              : undefined,
          SystemCurrency:
            typeof body.SystemCurrency === "string"
              ? body.SystemCurrency
              : undefined,
        };
      },
      async getCurrencyRate(currency, date) {
        const { body } = await request("/SBOBobService_GetCurrencyRate", {
          method: "POST",
          body: JSON.stringify({
            Currency: currency,
            Date: date.replaceAll("-", ""),
          }),
        });
        const rate = Number(body);
        if (!Number.isFinite(rate) || rate <= 0) {
          throw new Error(
            `SAP has no valid ${currency} exchange rate for ${date}.`,
          );
        }
        return rate;
      },
      async listInvoicesByAmount(cardCode, amount) {
        // SAP rounds document totals in some branches, so allow up to two rupees.
        const tolerance = Math.max(2, amount * 0.00001);
        const filter = encodeURIComponent(
          `CardCode eq '${cardCode.replace(/'/g, "''")}' and DocTotal ge ${Math.max(0, amount - tolerance)} and DocTotal le ${amount + tolerance}`,
        );
        const { body } = await request(
          `/PurchaseInvoices?$select=DocEntry,DocNum,CardCode,CardName,NumAtCard,DocTotal,DocumentStatus,Cancelled,DocumentLines&$filter=${filter}&$top=100`,
        );
        return Array.isArray(body.value)
          ? (body.value as SapReadDocument[])
          : [];
      },
      async findInvoiceByReference(cardCode, vendorReference, onCancelled) {
        const filter = encodeURIComponent(
          `CardCode eq '${cardCode.replace(/'/g, "''")}' and NumAtCard eq '${vendorReference.replace(/'/g, "''")}'`,
        );
        const rows = await pageAll<SapReadDocument>(
          "/PurchaseInvoices?$select=DocEntry,DocNum,CardCode,NumAtCard,Cancelled,CancelStatus&$filter=" +
            filter,
          100,
        );
        const active = rows.filter(
          (r) =>
            r.Cancelled !== "tYES" &&
            r.CancelStatus !== "csCancellation" &&
            r.CancelStatus !== "csYes",
        );
        if (active.length)
          return active.length === 1
            ? active[0]
            : { ...active[0], multipleReferences: true };
        if (rows.length)
          onCancelled?.(
            rows
              .flatMap((r) => (typeof r.DocNum === "number" ? [r.DocNum] : []))
              .sort((a, b) => a - b),
          );
        return null;
      },
      async listRecentInvoicesForVendor(cardCode) {
        const filter = encodeURIComponent(
          `CardCode eq '${cardCode.replaceAll("'", "''")}' and Cancelled eq 'tNO'`,
        );
        const { body } = await request(
          `/PurchaseInvoices?$filter=${filter}&$orderby=DocEntry%20desc&$top=20`,
        );
        return Array.isArray(body.value)
          ? (body.value as Record<string, unknown>[])
          : [];
      },
      async listSupplierInvoiceDocuments(cardCode, kind) {
        const entity =
          kind === "grpo" ? "PurchaseDeliveryNotes" : "PurchaseInvoices";
        // Closed receipts/invoices still carry the historical PO relationship.
        const filter = encodeURIComponent(
          `${entity}/DocEntry eq ${entity}/DocumentLines/DocEntry and ${entity}/CardCode eq '${cardCode.replaceAll("'", "''")}' and ${entity}/Cancelled eq 'tNO'`,
        );
        const collected: Record<string, unknown>[] = [];
        const started = Date.now();
        const documents = (
          rows: Record<string, unknown>[],
        ): SapMatchDocument[] => {
          const grouped = new Map<number, SapMatchDocument>();
          for (const row of rows) {
            const header = row[entity] as SapMatchDocument | undefined;
            const line = row[`${entity}/DocumentLines`] as
              Record<string, unknown> | undefined;
            if (!header || !Number.isInteger(header.DocEntry) || !line)
              throw new Error(
                "SAP invoice reference query returned an unexpected response.",
              );
            const previous = grouped.get(header.DocEntry!);
            if (previous) previous.DocumentLines!.push(line);
            else
              grouped.set(header.DocEntry!, {
                ...header,
                DocumentLines: [line],
              });
          }
          return [...grouped.values()];
        };
        try {
          const rows = await readODataCollection<Record<string, unknown>>({
            // Read just invoice references and base links, not every document-line field.
            initialPath: `/$crossjoin(${entity},${entity}/DocumentLines)?$expand=${entity}($select=DocEntry,CardCode,NumAtCard,U_TATAINV,Cancelled),${entity}/DocumentLines($select=LineNum,BaseType,BaseEntry,BaseLine)&$filter=${filter}&$orderby=${entity}/DocEntry%20desc,${entity}/DocumentLines/LineNum%20asc`,
            baseUrl: config.baseUrl,
            max: 5000,
            read: async (nextPath) => {
              const remaining = 20_000 - (Date.now() - started);
              if (remaining <= 0)
                throw new Error("Invoice reference read time limit reached.");
              const { body } = await request(
                nextPath,
                { headers: { Prefer: "odata.maxpagesize=100" } },
                Math.min(10_000, remaining),
              );
              if (Array.isArray(body.value))
                collected.push(...(body.value as Record<string, unknown>[]));
              return body;
            },
          });
          return { rows: documents(rows), complete: rows.length < 5000 };
        } catch (error) {
          if (!collected.length) throw error;
          // Keep already retrieved exact links, but never describe this as complete history.
          return { rows: documents(collected), complete: false };
        }
      },
      async findDraft(comment) {
        const filter = encodeURIComponent(
          `Comments eq '${comment.replace(/'/g, "''")}'`,
        );
        const { body } = await request(`/Drafts?$filter=${filter}&$top=5`);
        const rows = Array.isArray(body.value)
          ? (body.value as SapDraftResponse[])
          : [];
        return (
          rows.find(
            (row) =>
              row.Comments === comment &&
              row.DocObjectCode === "oPurchaseInvoices",
          ) ?? null
        );
      },
      async listApInvoicePostingDates(onOrBefore) {
        const financialYear = indianFinancialYear(onOrBefore);
        const filter = encodeURIComponent(
          `DocDate ge '${financialYear.start}' and DocDate le '${onOrBefore}' and Cancelled eq 'tNO'`,
        );
        const rows = await pageAll<{ DocEntry?: number; DocDate?: string }>(
          `/PurchaseInvoices?$select=DocEntry,DocDate&$filter=${filter}&$orderby=DocDate%20desc,DocEntry%20desc`,
          500,
        );
        const dates = rows.map((row) => row.DocDate ?? "").filter(Boolean);
        return [...new Set(dates)];
      },
      async getSeriesName(code) {
        const { body } = await request("/SeriesService_GetSeries", {
          method: "POST",
          body: JSON.stringify({ SeriesParams: { Series: code } }),
        });
        return seriesRows(body).find((s) => s.Series === code)?.Name ?? null;
      },
      getGstApSeriesCatalog,
      async listGstApInvoiceSeries(postingDate, branchId) {
        const { series, periods } = await getGstApSeriesCatalog();
        return availableGstApSeries(series, periods, postingDate, branchId);
      },
      async resolveGstApInvoiceSeries(postingDate, branchId, baseSeries) {
        let periodIndicator: string | null = null;
        if (Number.isInteger(baseSeries) && baseSeries! > 0) {
          try {
            const { body } = await request("/SeriesService_GetSeries", {
              method: "POST",
              body: JSON.stringify({ SeriesParams: { Series: baseSeries } }),
            });
            periodIndicator = seriesRows(body)[0]?.PeriodIndicator ?? null;
          } catch (error) {
            console.warn(
              "Could not read the base SAP numbering period",
              String(error),
            );
          }
        }

        let configured: SapNumberingSeries[] = [];
        let defaultSeries: number | null = null;
        try {
          const params = { Document: "18", DocumentSubType: "GA" };
          const available = await request("/SeriesService_GetDocumentSeries", {
            method: "POST",
            body: JSON.stringify({ DocumentTypeParams: params }),
          });
          configured = seriesRows(available.body);
          try {
            const preferred = await request("/SeriesService_GetDefaultSeries", {
              method: "POST",
              body: JSON.stringify({ DocumentTypeParams: params }),
            });
            defaultSeries = seriesRows(preferred.body)[0]?.Series ?? null;
          } catch {
            // The original SAP 10000521 response commonly means this user has no default.
          }
        } catch (error) {
          console.warn(
            "Could not list SAP GST A/P Invoice numbering series",
            String(error),
          );
        }

        const financialYear = indianFinancialYear(postingDate);
        const filter = encodeURIComponent(
          `DocDate ge '${financialYear.start}' and DocDate le '${financialYear.end}'`,
        );
        const invoices = await pageAll<SapNumberedApInvoice>(
          `/PurchaseInvoices?$select=DocEntry,DocDate,Series,DocumentSubType,BPL_IDAssignedToInvoice,Cancelled&$filter=${filter}&$orderby=DocDate%20desc,DocEntry%20desc`,
          1000,
        );
        const historicalSeries = selectExistingGstApInvoiceSeries({
          postingDate,
          branchId,
          invoices,
        });
        return (
          selectConfiguredGstApInvoiceSeries({
            branchId,
            periodIndicator,
            defaultSeries,
            historicalSeries,
            series: configured,
          }) ?? historicalSeries
        );
      },
      async listSuppliers() {
        return pageAll<SapSupplierRow>(
          "/BusinessPartners?$select=CardCode,CardName,BPAddresses&$filter=" +
            encodeURIComponent("CardType eq 'cSupplier' and Valid eq 'tYES'") +
            "&$orderby=CardCode%20asc",
          5000,
          { headers: { Prefer: "odata.maxpagesize=100" } },
        );
      },
      async listBusinessPartnersPage(query) {
        return pageAll<Record<string, unknown>>(
          businessPartnerReadPath(query),
          query.limit + 1,
        );
      },
      async listInspectorItemsPage(query) {
        return pageAll<Record<string, unknown>>(
          itemsReadPath(query),
          query.limit + 1,
        );
      },
      async readAttachmentFile(entry, name) {
        if (!Number.isSafeInteger(entry) || entry <= 0)
          throw new Error("Invalid SAP attachment entry.");
        const query = new URLSearchParams({
          filename: "'" + name.replaceAll("'", "''") + "'",
        });
        return sapFetch(
          config.baseUrl + `/Attachments2(${entry})/$value?${query}`,
          {
            headers: { Cookie: cookie },
            signal: AbortSignal.timeout(35000),
            redirect: "error",
            cache: "no-store",
          },
        );
      },
      async uploadDraftAttachments(body) {
        return (
          await request(
            "/Attachments2",
            { method: "POST", body: body as unknown as BodyInit },
            45000,
          )
        ).body;
      },
      async getAttachmentMetadata(entry) {
        if (!Number.isSafeInteger(entry) || entry <= 0)
          throw new Error("Invalid SAP attachment entry.");
        return (await request(`/Attachments2(${entry})`)).body;
      },
      async listAttachmentMetadataByEntries(entries) {
        const attachments = new Map<number, Record<string, unknown>>();
        for (let start = 0; start < entries.length; start += 40) {
          const batch = entries.slice(start, start + 40);
          const params = new URLSearchParams({
            $select: "AbsoluteEntry,Attachments2_Lines",
            $filter: batch
              .map((entry) => `AbsoluteEntry eq ${entry}`)
              .join(" or "),
          });
          try {
            const rows = await pageAll<Record<string, unknown>>(
              `/Attachments2?${params}`,
              batch.length,
              { headers: { Prefer: "odata.maxpagesize=100" } },
            );
            for (const row of rows) {
              if (
                typeof row.AbsoluteEntry === "number" &&
                batch.includes(row.AbsoluteEntry)
              )
                attachments.set(row.AbsoluteEntry, row);
            }
          } catch {
            // Missing responses are shown as unavailable by the receipt list.
          }
        }
        return attachments;
      },
      async listInspectorGrposPage(query, fields) {
        return pageAll<Record<string, unknown>>(
          grpoInspectorReadPath(query, fields),
          query.limit + 1,
          { headers: { Prefer: "odata.maxpagesize=100" } },
        );
      },
      async searchSuppliers(query) {
        const term = query.trim().replaceAll("'", "''").slice(0, 60);
        if (term.length < 2) return [];
        const variants = [
          ...new Set([term, term.toUpperCase(), term.toLowerCase()]),
        ];
        const filter = variants
          .flatMap((variant) => [
            `contains(CardName,'${variant}')`,
            `contains(CardCode,'${variant}')`,
          ])
          .join(" or ");
        return collectionOnce<SapSupplierRow>(
          `/BusinessPartners?$select=CardCode,CardName,BPAddresses&$filter=${encodeURIComponent(`CardType eq 'cSupplier' and (${filter})`)}&$orderby=CardCode%20asc`,
          25,
        );
      },
      async getSupplier(cardCode, options) {
        const withholding = options?.includeWithholding
          ? ",SubjectToWithholdingTax,WTCode"
          : "";
        const rows = await collectionOnce<SapSupplierRow>(
          `/BusinessPartners?$select=CardCode,CardName,BPAddresses${withholding}&$filter=${encodeURIComponent(`CardCode eq '${cardCode.replaceAll("'", "''")}' and CardType eq 'cSupplier'`)}`,
          1,
        );
        return rows[0] ?? null;
      },
      async listOpenReceiptDocumentsForVendor(cardCode) {
        return pageAll<SapMatchDocument>(
          "/PurchaseDeliveryNotes?$filter=" +
            encodeURIComponent(
              `CardCode eq '${cardCode.replaceAll("'", "''")}' and DocumentStatus eq 'bost_Open' and Cancelled eq 'tNO'`,
            ) +
            "&$orderby=DocEntry%20asc",
          1000,
          { headers: { Prefer: "odata.maxpagesize=100" } },
        );
      },
      async findOpenReceiptDocumentsForInvoice(input) {
        const safeField = (value: string | undefined) =>
          value && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) ? value : null;
        const literal = (value: string) => value.replaceAll("'", "''");
        const identifiers: Array<{
          label: string;
          field: string;
          value: string;
          filter: string;
        }> = [];
        if (input.invoiceNumber.trim()) {
          const value = literal(input.invoiceNumber.trim());
          identifiers.push({
            label: "NumAtCard",
            field: "Invoice No.",
            value: input.invoiceNumber.trim(),
            filter: `NumAtCard eq '${value}'`,
          });
          const field = safeField(input.invoiceRefField);
          if (field)
            identifiers.push({
              label: field,
              field: "Invoice No.",
              value: input.invoiceNumber.trim(),
              filter: `${field} eq '${value}'`,
            });
        }
        const add = (
          fieldName: string | undefined,
          value: string | null,
          label: string,
        ) => {
          const field = safeField(fieldName);
          const wanted = value?.trim();
          if (field && wanted && !/^0+$/.test(wanted))
            identifiers.push({
              label: field,
              field: label,
              value: wanted,
              filter: `${field} eq '${literal(wanted)}'`,
            });
        };
        add(input.eWayBillField, input.eWayBill, "E-Way Bill No.");
        if (input.cardCode)
          add(input.lorryReceiptField, input.lorryReceipt, "Lorry Receipt No.");
        const vehicleField = input.cardCode
          ? safeField(input.vehicleField)
          : null;
        if (vehicleField) {
          for (const vehicle of input.vehicles.filter(Boolean).slice(0, 4)) {
            identifiers.push({
              label: vehicleField,
              field: "Vehicle No.",
              value: vehicle,
              filter: `${vehicleField} eq '${literal(vehicle)}'`,
            });
          }
        }
        if (!identifiers.length) return [];
        // Supplier discovery has no vendor yet. Ask for the union of the
        // same exact invoice/e-way filters in one paginated SAP read. Only
        // use it if we can reconstruct the original search order exactly.
        if (!input.cardCode && identifiers.length > 1 && !input.onSearch) {
          const limit = 1000;
          const filter = identifiers.map((id) => id.filter).join(" or ");
          const documents = await pageAll<SapMatchDocument>(
            "/PurchaseDeliveryNotes?$filter=" +
              encodeURIComponent(
                `DocumentStatus eq 'bost_Open' and Cancelled eq 'tNO' and (${filter})`,
              ) +
              "&$orderby=DocEntry%20desc",
            limit,
          ).catch(() => null);
          if (documents && documents.length >= limit)
            throw new Error(
              "Exact supplier-reference search exceeded its combined read limit.",
            );
          if (documents?.length) {
            const matches = identifiers.map(({ label, field, value }) => ({
              identifier: { field, value },
              documents: documents.filter((doc) => doc[label] === value),
            }));
            const combined = combineExactReceiptMatches(matches, limit);
            if (combined.documents.length === documents.length)
              return combined.documents;
          }
          // Empty, unsupported or ambiguous responses use the original
          // independent searches. Never infer uniqueness from a partial read.
        }
        // Query every exact identifier. Different GRPOs belonging to one
        // invoice often have different vehicle/LR/e-way references, so stopping
        // after the first successful query hides valid base documents. The
        // queries are independent and concurrent: an unavailable optional UDF
        // cannot break the standard fields or make this slower one-by-one.
        const matches = await Promise.all(
          identifiers.map(async (identifier): Promise<ExactReceiptMatch> => {
            try {
              const limit = input.cardCode ? 100 : 1000;
              const documents = await pageAll<SapMatchDocument>(
                "/PurchaseDeliveryNotes?$filter=" +
                  encodeURIComponent(
                    `${input.cardCode ? `CardCode eq '${literal(input.cardCode)}' and ` : ""}DocumentStatus eq 'bost_Open' and Cancelled eq 'tNO' and ${identifier.filter}`,
                  ) +
                  "&$orderby=DocEntry%20desc",
                limit,
              );
              if (!input.cardCode && documents.length >= limit) {
                throw new Error(
                  "Exact supplier-reference search exceeded its read limit.",
                );
              }
              return {
                identifier: {
                  field: identifier.field,
                  value: identifier.value,
                },
                documents,
              };
            } catch (error) {
              // A partial cross-supplier search cannot prove uniqueness.
              if (!input.cardCode) throw error;
              console.warn(
                `Could not query SAP receipts by ${identifier.label}; continuing with the other exact identifiers.`,
                error instanceof Error ? error.message : String(error),
              );
              return {
                identifier: {
                  field: identifier.field,
                  value: identifier.value,
                },
                documents: [],
              };
            }
          }),
        );
        const limit = input.cardCode ? 100 : 1000;
        const combined = combineExactReceiptMatches(matches, limit);
        if (!input.cardCode && combined.documents.length >= limit) {
          throw new Error(
            "Exact supplier-reference search exceeded its combined read limit.",
          );
        }
        const first = combined.identifiers[0];
        if (combined.documents.length && first) {
          input.onSearch?.({
            field: first.field,
            value: first.value,
            identifiers: combined.identifiers,
            documentsRead: combined.documents.length,
            limit,
          });
        }
        return combined.documents;
      },
      async listOpenPurchaseOrdersForVendor(cardCode) {
        return pageAll<SapMatchDocument>(
          "/PurchaseOrders?$filter=" +
            encodeURIComponent(
              `CardCode eq '${cardCode.replaceAll("'", "''")}' and DocumentStatus eq 'bost_Open' and Cancelled eq 'tNO'`,
            ) +
            "&$orderby=DocEntry%20asc",
          1000,
          { headers: { Prefer: "odata.maxpagesize=100" } },
        );
      },
      async listPurchaseOrdersByEntries(entries, batchSize = 15) {
        const unique = [...new Set(entries.filter(Number.isInteger))];
        const documents: SapMatchDocument[] = [];
        for (let start = 0; start < unique.length; start += batchSize) {
          const filter = unique
            .slice(start, start + batchSize)
            .map((entry) => `DocEntry eq ${entry}`)
            .join(" or ");
          const path = `/PurchaseOrders?$filter=${encodeURIComponent(filter)}`;
          documents.push(
            ...(batchSize === 40
              ? await pageAll<SapMatchDocument>(
                  path,
                  Math.min(batchSize, unique.length - start),
                  { headers: { Prefer: "odata.maxpagesize=100" } },
                )
              : await collectionOnce<SapMatchDocument>(path, batchSize)),
          );
        }
        return documents;
      },
      async listItemsByCodes(codes) {
        const unique = [...new Set(codes.filter(Boolean))];
        const rows: SapItemRow[] = [];
        for (let start = 0; start < unique.length; start += 15) {
          const filter = unique
            .slice(start, start + 15)
            .map((code) => `ItemCode eq '${code.replaceAll("'", "''")}'`)
            .join(" or ");
          rows.push(
            ...(await collectionOnce<SapItemRow>(
              `/Items?$select=ItemCode,ItemName,InventoryItem&$filter=${encodeURIComponent(filter)}`,
              15,
            )),
          );
        }
        return rows;
      },
      async searchItems(query) {
        const term = query.trim().replaceAll("'", "''").slice(0, 60);
        if (term.length < 2) return [];
        const variants = [
          ...new Set([term, term.toUpperCase(), term.toLowerCase()]),
        ];
        const filter = variants
          .flatMap((variant) => [
            `contains(ItemName,'${variant}')`,
            `contains(ItemCode,'${variant}')`,
          ])
          .join(" or ");
        return collectionOnce<SapItemRow>(
          `/Items?$select=ItemCode,ItemName,InventoryItem&$filter=${encodeURIComponent(`Valid eq 'tYES' and (${filter})`)}&$orderby=ItemCode%20asc`,
          25,
        );
      },
      async findDraftByVendorReference(cardCode, vendorReference) {
        const { body } = await request(
          sapApDocumentsReadPath([{ cardCode, invoice: vendorReference }], 5),
        );
        const rows = Array.isArray(body.value)
          ? (body.value as SapDraftResponse[])
          : [];
        return rows[0] ?? null;
      },
      async listApDocumentsByVendorReferences(references, kind = "draft") {
        const unique = [
          ...new Map(
            references.map((ref) => [
              JSON.stringify([ref.cardCode, ref.invoice]),
              ref,
            ]),
          ).values(),
        ];
        const reads = [];
        for (let i = 0; i < unique.length; i += 20) {
          const batch = unique.slice(i, i + 20);
          reads.push(
            readODataCollection<SapDraftResponse>({
              initialPath: sapApDocumentsReadPath(batch, undefined, kind),
              baseUrl: config.baseUrl,
              max: 100,
              read: async (path) =>
                (
                  await request(
                    path,
                    { headers: { Prefer: "odata.maxpagesize=100" } },
                    8_000,
                  )
                ).body,
            }),
          );
        }
        return (await Promise.all(reads)).flat();
      },
      async createDraft(payload) {
        const { body } = await request("/Drafts", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        return body as SapDraftResponse;
      },
      async getDraft(docEntry) {
        const { body } = await request(`/Drafts(${docEntry})`);
        return body as SapDraftResponse;
      },
      async getPurchaseInvoice(docEntry) {
        const { body } = await request(`/PurchaseInvoices(${docEntry})`);
        return body;
      },
      async updateDraft(docEntry, payload) {
        await request(`/Drafts(${docEntry})`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        });
      },
      async getUserField(tableName, description) {
        const filter = encodeURIComponent(
          `TableName eq '${tableName.replaceAll("'", "''")}' and Description eq '${description.replaceAll("'", "''")}'`,
        );
        const { body } = await request(
          `/UserFieldsMD?$filter=${filter}&$top=2`,
        );
        const fields = Array.isArray(body.value)
          ? (body.value as Record<string, unknown>[])
          : [];
        if (fields.length > 1) {
          throw new Error(
            `SAP exposes more than one ${description} field on ${tableName}; final posting is blocked until the SAP metadata is unambiguous.`,
          );
        }
        return fields[0] ?? null;
      },
      async getUserFields(tableName, description) {
        const filter = encodeURIComponent(
          `TableName eq '${tableName.replaceAll("'", "''")}' and Description eq '${description.replaceAll("'", "''")}'`,
        );
        const { body } = await request(
          `/UserFieldsMD?$filter=${filter}&$top=100`,
        );
        return Array.isArray(body.value)
          ? (body.value as Record<string, unknown>[])
          : [];
      },
      async getUserFieldsByNames(tableName, names) {
        const safeNames = names.filter((name) =>
          /^[A-Za-z_][A-Za-z0-9_]*$/.test(name),
        );
        if (!safeNames.length) return [];
        const filter = `TableName eq '${tableName.replaceAll("'", "''")}' and (${safeNames.map((name) => `Name eq '${name}'`).join(" or ")})`;
        return pageAll<Record<string, unknown>>(
          `/UserFieldsMD?$filter=${encodeURIComponent(filter)}`,
          safeNames.length * 2,
        );
      },
      async listInspectorDocuments(dataset, max, additionalHeaderFields = []) {
        const entity =
          dataset === "po"
            ? "PurchaseOrders"
            : dataset === "grpo"
              ? "PurchaseDeliveryNotes"
              : "PurchaseInvoices";
        const safeAdditionalFields = additionalHeaderFields.filter((field) =>
          /^[A-Za-z_][A-Za-z0-9_]*$/.test(field),
        );
        const selectedFields = [
          "DocEntry",
          "DocNum",
          "DocDate",
          "TaxDate",
          "CardCode",
          "CardName",
          "NumAtCard",
          "DocTotal",
          "DocCurrency",
          "DocumentStatus",
          "Cancelled",
          "Series",
          "BPL_IDAssignedToInvoice",
          "Comments",
          "DocumentLines",
          ...safeAdditionalFields,
        ];
        return pageAll<Record<string, unknown>>(
          `/${entity}?$select=${[...new Set(selectedFields)].join(",")}&$orderby=DocEntry%20desc`,
          Math.min(500, Math.max(1, Math.floor(max))),
        );
      },
    });
  } finally {
    await request("/Logout", { method: "POST" }).catch(() => undefined);
  }
}

type SnapshotClient = Pick<
  Parameters<Parameters<typeof withSapServiceLayer>[0]>[0],
  | "getGstApSeriesCatalog"
  | "listInspectorGrposPage"
  | "listAttachmentMetadataByEntries"
  | "listApDocumentsByVendorReferences"
  | "listPurchaseOrdersByEntries"
  | "getUserFieldsByNames"
>;

export function withSapSnapshot<T>(
  action: (client: SnapshotClient) => Promise<T>,
  environment: SapEnvironment,
) {
  return withSapReadConnection((readConnection) =>
    withSapServiceLayer(action, environment, { readConnection }),
  );
}

// Keep maintenance scripts explicitly on Test, even after the app cutover.
export function withTestServiceLayer<T>(
  action: Parameters<typeof withSapServiceLayer<T>>[0],
) {
  return withSapServiceLayer(action, "test");
}

export async function fetchSapOpenGrpoRows(options?: {
  basePoDocNum?: string | number | null;
  environment?: SapEnvironment;
}): Promise<Record<string, unknown>[]> {
  return withSapServiceLayer(async (client) => {
    const requestedPo = sapDocumentNumber(options?.basePoDocNum);
    const purchaseOrders =
      requestedPo === null
        ? []
        : await client.listPurchaseOrdersByDocNum(requestedPo);
    const relatedDocuments =
      purchaseOrders.length > 0
        ? await client.listOpenGrposForPurchaseOrders(purchaseOrders)
        : [];
    const directlyReferencedDocuments =
      requestedPo === null ? [] : await client.listGrposByDocNum(requestedPo);
    const documents = Array.from(
      new Map(
        [
          ...relatedDocuments,
          ...directlyReferencedDocuments.filter(
            (document) =>
              document.DocumentStatus === "bost_Open" &&
              document.Cancelled === "tNO",
          ),
          ...(requestedPo === null ? await client.listOpenGrpos() : []),
        ].flatMap((document) =>
          typeof document.DocEntry === "number"
            ? [[document.DocEntry, document] as const]
            : [],
        ),
      ).values(),
    );
    const poDocNumByEntry = new Map(
      purchaseOrders.flatMap((document) =>
        typeof document.DocEntry === "number" &&
        typeof document.DocNum === "number"
          ? [[document.DocEntry, document.DocNum] as const]
          : [],
      ),
    );
    return documents.flatMap((document) =>
      (document.DocumentLines ?? [])
        .filter(
          (line) =>
            line.LineStatus === "bost_Open" &&
            (line.RemainingOpenQuantity ?? 0) > 0,
        )
        .map((line) => ({
          DocEntry: document.DocEntry,
          DocNum: document.DocNum,
          "BP Code": document.CardCode,
          "BP Name": document.CardName,
          "Base PO DocEntry": line.BaseEntry,
          "Base PO DocNum":
            typeof line.BaseEntry === "number"
              ? poDocNumByEntry.get(line.BaseEntry)
              : undefined,
          "PO Line Num": line.BaseLine ?? line.LineNum,
          ItemCode: line.ItemCode,
          Dscription: line.ItemDescription,
          Quantity: line.Quantity,
          OpenQty: line.RemainingOpenQuantity,
          Price: line.Price,
        })),
    );
  }, options?.environment);
}
