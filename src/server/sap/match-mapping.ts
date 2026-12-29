// Pure translators between stored/SAP data and the matching engine's types.
// No network or database access here, so all of it is unit-tested.

import {
  DEFAULT_MATCH_RULES,
  type BranchMapping,
  type MatchInvoice,
  type MatchInvoiceLine,
  type MatchRules,
  type SapPoLine,
  type SapReceiptLine,
  type SupplierIdentification,
} from "@/lib/sap-match/types";
import { parseSapAmount } from "@/lib/sap-decision";
import { readStoredLineItems } from "@/server/line-items";
import { readStoredLogisticsRows } from "@/lib/extracted-source-rows";
import { sapInvoiceDate } from "./dates";
import type { SapMatchDocument } from "./service-layer";
import { findVehicles } from "@/lib/sap-vehicles";
import { storedSupplyNature } from "@/lib/supply-nature";
import { serviceOpenBalance } from "@/lib/sap-service-balance";
import {
  assembledInvoice,
  parseInvoiceAssemblies,
  type AssemblyDocument,
} from "@/lib/invoice-assembly";
import { FIELD_DEFINITIONS } from "@/server/document-schema";
import type { CaseDoc } from "@/types/pipeline";
export { findVehicles } from "@/lib/sap-vehicles";

type StoredDocument = {
  client_document_id?: unknown;
  document_type: unknown;
  extracted_fields: unknown;
  source_file_name?: unknown;
  source_hint?: unknown;
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string {
  return typeof value === "string" || typeof value === "number"
    ? String(value).trim()
    : "";
}

function amount(value: unknown): number | null {
  if (
    typeof value !== "number" &&
    (typeof value !== "string" || !/\d/.test(value))
  ) {
    return null;
  }
  return parseSapAmount(value);
}

const INVOICE_TYPES = new Set(["Invoice", "Tax Invoice"]);
const FREIGHT_LINE = /freight|transport|cartage|lorry/i;

/**
 * Builds the engine's invoice from the saved packet. Returns null when the
 * packet has no numbered vendor invoice (there is nothing to match).
 */
export function buildMatchInvoice(input: {
  caseInvoiceNumber: unknown;
  casePoNumber: unknown;
  documents: StoredDocument[];
  invoiceAssemblies?: unknown;
}): MatchInvoice | null {
  const invoices = input.documents.filter((document) =>
    INVOICE_TYPES.has(String(document.document_type)),
  );
  const wanted = text(input.caseInvoiceNumber);
  const primary =
    invoices.find(
      (document) =>
        text(record(document.extracted_fields).invoiceNumber) === wanted,
    ) ??
    invoices.find((document) =>
      text(record(document.extracted_fields).invoiceNumber),
    );
  if (!primary) return null;
  let fields = record(primary.extracted_fields);
  const invoiceNumber = text(fields.invoiceNumber);
  if (!invoiceNumber) return null;

  let rawLines = readStoredLineItems(primary.extracted_fields);
  let rowSources: Array<{
    docId: string | null;
    fileName: string | null;
    pageNumber: number | null;
  }> = rawLines.map((row) => ({
    docId: text(primary.client_document_id) || null,
    fileName: text(primary.source_file_name) || null,
    pageNumber: row.sourcePage ?? null,
  }));
  const coverage = record(fields.__tableCoverage);
  let extractionIssue =
    Object.keys(coverage).length > 0 &&
    (coverage.status !== "complete" ||
      !Array.isArray(coverage.rows) ||
      coverage.rows.length !== rawLines.length)
      ? "Invoice item extraction is incomplete or unverified. Review the invoice's original pages and analyze again before SAP matching."
      : undefined;
  const sameInvoiceDocuments = invoices.filter(
    (document) =>
      text(record(document.extracted_fields).invoiceNumber) === invoiceNumber,
  );
  let logicalNature = storedSupplyNature(fields);
  let headerSource = primary;
  let fieldSources: MatchInvoice["fieldSources"];
  if (
    input.invoiceAssemblies !== undefined &&
    Array.isArray(input.invoiceAssemblies) &&
    input.invoiceAssemblies.length
  ) {
    try {
      const sourceDocuments: AssemblyDocument[] = input.documents.map(
        (document) => {
          const stored = record(document.extracted_fields);
          return {
            id: text(document.client_document_id),
            type: text(document.document_type) as CaseDoc["type"],
            fields: stored as CaseDoc["fields"],
            lineItems: readStoredLineItems(stored),
            tableCoverage: stored.__tableCoverage as CaseDoc["tableCoverage"],
            supplyNature: storedSupplyNature(stored),
            sourceFileName: text(document.source_file_name),
          };
        },
      );
      const assemblies = parseInvoiceAssemblies(
        input.invoiceAssemblies,
        sourceDocuments,
        FIELD_DEFINITIONS.map((field) => field.key),
      );
      const matches = assemblies.filter(
        (assembly) => assembly.invoiceNumber === invoiceNumber,
      );
      if (matches.length !== 1)
        throw new Error(
          "Invoice needs one unambiguous source-reviewed page assembly.",
        );
      const members = new Set(
        matches[0].documents.map((member) => member.docId),
      );
      if (
        sameInvoiceDocuments.some(
          (document) => !members.has(text(document.client_document_id)),
        )
      )
        throw new Error(
          "A verified invoice page is missing from the reviewed invoice assembly.",
        );
      const logical = assembledInvoice(matches[0], sourceDocuments);
      fields = logical.fields;
      rawLines = logical.rows.map((source) => source.row);
      rowSources = logical.rows.map(({ row, doc }) => ({
        docId: doc.id,
        fileName: doc.sourceFileName ?? null,
        pageNumber: row.sourcePage ?? null,
      }));
      logicalNature = logical.nature;
      headerSource = input.documents.find(
        (document) => document.client_document_id === logical.source.id,
      )!;
      fieldSources = matches[0].fieldSources.map((source) => ({
        field: source.field,
        documentId: source.docId,
        fileName:
          sourceDocuments.find((doc) => doc.id === source.docId)
            ?.sourceFileName ?? null,
      }));
      extractionIssue = undefined;
    } catch (error) {
      extractionIssue =
        error instanceof Error
          ? error.message
          : "Invoice page assembly needs source review.";
      rawLines = [];
      rowSources = [];
    }
  } else if (sameInvoiceDocuments.length > 1) {
    extractionIssue =
      "The invoice cover and billing pages need a source-reviewed invoice assembly. Analyze the case again; no page will be selected by position.";
    rawLines = [];
    rowSources = [];
  }
  let freightFromLines = 0;
  const lines: MatchInvoiceLine[] = [];
  for (const [rowIndex, item] of rawLines.entries()) {
    const description = text(item.description);
    const code = text(item.itemCode);
    const lineAmount = amount(item.taxableAmount) ?? amount(item.lineTotal);
    // A freight line is a charge on the invoice, not a stock item to match.
    if (
      logicalNature?.kind !== "services" &&
      !code &&
      FREIGHT_LINE.test(description) &&
      lineAmount !== null
    ) {
      freightFromLines += lineAmount;
      continue;
    }
    const central = amount(item.cgstRate),
      state = amount(item.sgstRate),
      integrated = amount(item.igstRate);
    const split =
      (central ?? 0) > 0 ||
      (state ?? 0) > 0 ||
      (amount(item.cgstAmount) ?? 0) > 0 ||
      (amount(item.sgstAmount) ?? 0) > 0;
    const inter = (integrated ?? 0) > 0 || (amount(item.igstAmount) ?? 0) > 0;
    const pct =
      inter && split
        ? null
        : inter && integrated != null && integrated > 0
          ? integrated
          : central != null && state != null && split
            ? central + state
            : amount(item.taxRate);
    lines.push({
      ...(pct != null ? { gstPercent: pct } : {}),
      ...(inter || split
        ? {
            taxKind:
              inter && split
                ? ("unknown" as const)
                : inter
                  ? ("igst" as const)
                  : ("split" as const),
          }
        : {}),
      index: lines.length,
      poLineReference: text(item.referencePoLineNumber) || null,
      vendorItemCode: code || null,
      description: description || null,
      hsnSac: text(item.hsnSac) || null,
      quantity: amount(item.quantity),
      unit: text(item.unit) || null,
      rate: amount(item.rate),
      amount: lineAmount,
      ...(() => {
        const printed = text(item.taxableAmount ?? item.lineTotal).replaceAll(
          ",",
          "",
        );
        const fraction = /^-?\d+\.(\d{1,6})$/.exec(printed)?.[1];
        return fraction
          ? { amountDecimals: fraction.length }
          : /^-?\d+$/.test(printed)
            ? { amountDecimals: 0 }
            : {};
      })(),
      source: {
        documentId: rowSources[rowIndex]?.docId ?? null,
        fileName: rowSources[rowIndex]?.fileName ?? null,
        pageNumber: rowSources[rowIndex]?.pageNumber ?? null,
        pageLabel: rowSources[rowIndex]?.pageNumber
          ? `page ${rowSources[rowIndex].pageNumber}`
          : null,
      },
    });
  }

  const vehicles = new Set<string>();
  const poReferences = new Set<string>();
  const referenceSources: NonNullable<MatchInvoice["referenceSources"]> = {
    po: [],
    vehicles: [],
    eWayBill: null,
    lorryReceipt: null,
  };
  let eWayBill: string | null = null;
  let lorryReceipt: string | null = null;
  for (const document of input.documents) {
    const documentFields = record(document.extracted_fields);
    const source = [
      text(document.source_file_name) || text(document.document_type),
      text(document.source_hint).match(
        /\bpages?\s+\d+(?:\s*[-–]\s*\d+)?/i,
      )?.[0],
    ]
      .filter(Boolean)
      .join(" · ");
    for (const vehicle of findVehicles(documentFields.vehicleNumber)) {
      vehicles.add(vehicle);
      referenceSources.vehicles.push({ value: vehicle, source });
    }
    // Reviewed transport cells retain their own row/page provenance. Vehicles
    // remain supporting evidence; the engine still requires receipt identity.
    for (const row of readStoredLogisticsRows(documentFields)) {
      const vehicle = row.values.vehicleNumber;
      if (vehicle && row.evidence?.vehicleNumber) {
        vehicles.add(vehicle);
        referenceSources.vehicles.push({
          value: vehicle,
          source: `${source} · page ${row.sourcePage}`,
        });
      }
    }
    for (const key of ["poNumber", "referencePoNumber"]) {
      const value = text(documentFields[key]);
      if (value) {
        poReferences.add(value);
        referenceSources.po.push({ value, source });
      }
    }
    if (!eWayBill) {
      eWayBill = text(documentFields.eWayBillNumber) || null;
      if (eWayBill) referenceSources.eWayBill = source;
    }
    if (!lorryReceipt) {
      lorryReceipt = text(documentFields.lorryReceiptNumber) || null;
      if (lorryReceipt) referenceSources.lorryReceipt = source;
    }
  }
  const casePo = text(input.casePoNumber);
  if (casePo) {
    poReferences.add(casePo);
    if (!referenceSources.po.some((entry) => entry.value === casePo))
      referenceSources.po.push({ value: casePo, source: "Packet header" });
  }

  const cgst = amount(fields.cgstRate);
  const sgst = amount(fields.sgstRate);
  const igst = amount(fields.igstRate);
  const igstOnLines = rawLines.some(
    (item) => (amount(item.igstAmount) ?? 0) > 0,
  );
  const splitOnLines = rawLines.some(
    (item) =>
      (amount(item.cgstAmount) ?? 0) > 0 || (amount(item.sgstAmount) ?? 0) > 0,
  );
  const taxCharged: MatchInvoice["taxCharged"] =
    (igst ?? 0) > 0 || igstOnLines
      ? "igst"
      : (cgst ?? 0) > 0 || (sgst ?? 0) > 0 || splitOnLines
        ? "split"
        : "unknown";

  const freightField = amount(fields.freightAmount);
  const freightAmount =
    freightField ?? (freightFromLines > 0 ? freightFromLines : 0);

  return {
    invoiceNumber,
    supplyNature: logicalNature?.kind,
    ...(fieldSources ? { fieldSources } : {}),
    servicePeriod: text(fields.servicePeriod) || null,
    ...(extractionIssue ? { extractionIssue } : {}),
    referenceSources,
    source: {
      fileName: text(headerSource.source_file_name) || null,
      pageLabel:
        text(headerSource.source_hint).match(
          /\bpages?\s+\d+(?:\s*[-–]\s*\d+)?/i,
        )?.[0] ?? null,
    },
    invoiceDate: sapInvoiceDate(fields.documentDate),
    vendorName: text(fields.vendorName) || text(fields.supplierName) || null,
    vendorGstin: text(fields.supplierGstin) || null,
    shipToGstin: text(fields.shipToGstin) || text(fields.buyerGstin) || null,
    poReferences: [...poReferences],
    vehicles: [...vehicles],
    eWayBill,
    lorryReceipt,
    taxCharged,
    taxRatePct:
      (igst ?? 0) > 0
        ? igst
        : cgst !== null && sgst !== null
          ? cgst + sgst
          : amount(fields.taxRate),
    currency: text(fields.currency).toUpperCase() || null,
    freightAmount,
    taxableTotal: amount(fields.totalTaxableAmount) ?? amount(fields.subtotal),
    roundOffAmount: amount(fields.roundOffAmount),
    taxTotal: amount(fields.taxAmount),
    total: amount(fields.totalAmount),
    lines,
  };
}

// ---- Vendor ----

type VendorSupplier = {
  CardCode: string;
  CardName: string;
  BPAddresses?: Array<{ GSTIN?: string | null }>;
};

function exactName(value: unknown): string {
  return String(value ?? "")
    .trim()
    .toLocaleUpperCase("en-IN")
    .split(" ")
    .filter(Boolean)
    .join(" ");
}

function exactGstin(value: unknown): string {
  return String(value ?? "")
    .trim()
    .toLocaleUpperCase("en-IN");
}

export function resolveVendor(
  invoice: { vendorName: string | null; vendorGstin: string | null },
  suppliers: VendorSupplier[],
  onIdentified?: (evidence: SupplierIdentification) => void,
): {
  vendor: { cardCode: string; cardName: string } | null;
  ambiguous: Array<{ cardCode: string; cardName: string; why: string }>;
} {
  const toVendor = (row: VendorSupplier) => ({
    cardCode: row.CardCode,
    cardName: row.CardName,
  });

  const gstin = exactGstin(invoice.vendorGstin);
  if (gstin) {
    const gstinMatches = suppliers.filter((supplier) =>
      (supplier.BPAddresses ?? []).some(
        (address) => exactGstin(address.GSTIN) === gstin,
      ),
    );
    if (gstinMatches.length === 1) {
      onIdentified?.({
        method: "gstin",
        sapGstins: (gstinMatches[0].BPAddresses ?? [])
          .map((address) => exactGstin(address.GSTIN))
          .filter(Boolean),
      });
      return { vendor: toVendor(gstinMatches[0]), ambiguous: [] };
    }
    if (gstinMatches.length > 1) {
      return {
        vendor: null,
        ambiguous: gstinMatches.map((supplier) => ({
          ...toVendor(supplier),
          why: "Exact GSTIN match",
        })),
      };
    }
  }

  const name = exactName(invoice.vendorName);
  if (!name) return { vendor: null, ambiguous: [] };
  const nameMatches = suppliers.filter(
    (supplier) => exactName(supplier.CardName) === name,
  );
  if (nameMatches.length === 1) {
    onIdentified?.({
      method: "name",
      sapGstins: (nameMatches[0].BPAddresses ?? [])
        .map((address) => exactGstin(address.GSTIN))
        .filter(Boolean),
    });
    return { vendor: toVendor(nameMatches[0]), ambiguous: [] };
  }
  if (nameMatches.length > 1) {
    return {
      vendor: null,
      ambiguous: nameMatches.map((supplier) => ({
        ...toVendor(supplier),
        why: "Exact vendor-name match",
      })),
    };
  }
  return { vendor: null, ambiguous: [] };
}

/** Exact identities that are safe to reuse across cases after reviewer confirmation. */
export function vendorKeys(invoice: {
  vendorGstin: string | null;
  vendorName: string | null;
  lines?: Array<{ vendorItemCode?: string | null }>;
}): string[] {
  const gstin = exactGstin(invoice.vendorGstin);
  if (gstin.length === 15) {
    const materialCodes = [
      ...new Set(
        (invoice.lines ?? [])
          .map((line) => exactName(line.vendorItemCode))
          .filter(Boolean),
      ),
    ].sort();
    return materialCodes.map((materialCode) => `G:${gstin}|I:${materialCode}`);
  }
  const name = exactName(invoice.vendorName);
  return name ? [`N:${name}`] : [];
}

// ---- SAP documents → engine lines ----

export type SapFieldConfig = {
  freightCode?: number | null;
  /** User-defined field on the receipt that stores the truck number, e.g. U_VehicleNo. */
  vehicleField?: string;
  /** User-defined receipt fields carrying exact packet identifiers. */
  invoiceRefField?: string;
  eWayBillField?: string;
  lorryReceiptField?: string;
  /** User-defined fields on the PO that carry the PO number printed on vendor invoices. */
  poRefFields?: string[];
};

function integer(value: unknown): number | null {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isInteger(number) ? number : null;
}

function poRefsOf(
  document: SapMatchDocument | undefined,
  config: SapFieldConfig,
) {
  if (!document) return [];
  const refs = [text(document.DocNum), text(document.NumAtCard)];
  for (const field of config.poRefFields ?? [])
    refs.push(text(document[field]));
  return [...new Set(refs.filter(Boolean))];
}

// Use the SAP freight expense, not the optional yard header labelled Freight.
function receiptFreight(
  document: SapMatchDocument,
  code?: number | null,
): SapReceiptLine["receiptFreight"] {
  const charges = document.DocumentAdditionalExpenses;
  if (!code || !Array.isArray(charges)) return;
  const matching = charges.filter((row) => row?.ExpenseCode === code);
  const value = matching[0]?.LineTotal;
  const ambiguous =
    matching.length > 1 ||
    (matching.length === 1 &&
      (typeof value !== "number" || !Number.isFinite(value) || value < 0));
  return {
    amount: !ambiguous && value > 0 ? Math.round(value * 100) / 100 : null,
    currency: text(document.DocCurrency),
    ambiguous,
    code,
  };
}

export function mapReceiptLines(
  receiptDocuments: SapMatchDocument[],
  purchaseOrders: SapMatchDocument[],
  config: SapFieldConfig = {},
): SapReceiptLine[] {
  const poByEntry = new Map(
    purchaseOrders.flatMap((po) =>
      typeof po.DocEntry === "number" ? [[po.DocEntry, po] as const] : [],
    ),
  );
  const lines: SapReceiptLine[] = [];
  for (const document of receiptDocuments) {
    const freight = receiptFreight(document, config.freightCode);
    const docEntry = integer(document.DocEntry);
    const docNum = integer(document.DocNum);
    if (docEntry === null || docNum === null) continue;
    for (const raw of document.DocumentLines ?? []) {
      const line = record(raw);
      const lineNum = integer(line.LineNum);
      const itemCode = text(line.ItemCode);
      const open = amount(line.RemainingOpenQuantity);
      if (
        lineNum === null ||
        !itemCode ||
        line.LineStatus !== "bost_Open" ||
        open === null ||
        open <= 0
      ) {
        continue;
      }
      const baseType = integer(line.BaseType);
      const poDocEntry = baseType === 22 ? integer(line.BaseEntry) : null;
      const poDocument =
        poDocEntry !== null ? poByEntry.get(poDocEntry) : undefined;
      const explicitVehicle = config.vehicleField
        ? text(line[config.vehicleField]) || text(document[config.vehicleField])
        : "";
      const vehicle =
        findVehicles(explicitVehicle)[0] ??
        findVehicles(document.Comments)[0] ??
        null;
      const receiptField = (field: string | undefined) =>
        field ? text(line[field]) || text(document[field]) : "";
      lines.push({
        kind: "GRPO",
        ...(freight ? { receiptFreight: freight } : {}),
        kata: {
          supplier: text(document.U_TATKTW),
          samrat: text(document.U_SAMKTW),
          lineCount: document.DocumentLines?.length ?? 0,
        },
        singleOpenDocument:
          document.DocumentLines?.length === 1 &&
          document.DocumentStatus === "bost_Open" &&
          document.Cancelled === "tNO" &&
          amount(line.Quantity) !== null,
        unit: text(line.MeasureUnit) || text(line.UoMCode) || null,
        description: text(line.ItemDescription) || null,
        docEntry,
        docNum,
        lineNum,
        date: sapInvoiceDate(text(document.DocDate)),
        cardCode: text(document.CardCode),
        itemCode,
        branchId: integer(document.BPL_IDAssignedToInvoice),
        warehouse: text(line.WarehouseCode) || null,
        poDocEntry,
        poDocNum: poDocument ? integer(poDocument.DocNum) : null,
        poLineNum: poDocEntry !== null ? integer(line.BaseLine) : null,
        poRefs: poRefsOf(poDocument, config),
        quantity: amount(line.Quantity) ?? open,
        openQty: open,
        price: amount(line.Price),
        vehicle,
        vendorRef:
          receiptField(config.invoiceRefField) ||
          text(document.NumAtCard) ||
          null,
        eWayBill: receiptField(config.eWayBillField) || null,
        lorryReceipt: receiptField(config.lorryReceiptField) || null,
        note: text(document.Comments) || null,
      });
    }
  }
  return lines;
}

export function mapPoLines(
  purchaseOrders: SapMatchDocument[],
  config: SapFieldConfig = {},
  localCurrency?: string,
): SapPoLine[] {
  const lines: SapPoLine[] = [];
  for (const document of purchaseOrders) {
    const docEntry = integer(document.DocEntry);
    const docNum = integer(document.DocNum);
    if (docEntry === null || docNum === null) continue;
    for (const raw of document.DocumentLines ?? []) {
      const line = record(raw);
      const lineNum = integer(line.LineNum);
      const itemCode = text(line.ItemCode);
      const service = document.DocType === "dDocument_Service";
      const accountCode = text(line.AccountCode);
      if (lineNum === null || (service ? !accountCode : !itemCode)) continue;
      const quantity = amount(line.Quantity) ?? 0;
      const open = amount(line.RemainingOpenQuantity) ?? 0;
      const price = amount(line.Price) ?? amount(line.UnitPrice);
      const lineTotal = amount(line.LineTotal);
      const openAmount = service
        ? serviceOpenBalance(line, document.DocCurrency, localCurrency)
        : line.LineStatus === "bost_Open" && quantity > 0 && lineTotal !== null
          ? Math.round(((lineTotal * open) / quantity) * 100) / 100
          : line.LineStatus === "bost_Open" && lineTotal !== null
            ? lineTotal
            : 0;
      lines.push({
        kind: "PO",
        documentType: service ? "dDocument_Service" : "dDocument_Items",
        accountCode: accountCode || null,
        docEntry,
        docNum,
        lineNum,
        date: sapInvoiceDate(text(document.DocDate)),
        cardCode: text(document.CardCode),
        itemCode,
        branchId: integer(document.BPL_IDAssignedToInvoice),
        warehouse: text(line.WarehouseCode) || null,
        poRefs: poRefsOf(document, config),
        quantity,
        openQty: line.LineStatus === "bost_Open" ? open : 0,
        price,
        lineTotal,
        openAmount,
        description: text(line.ItemDescription) || null,
        taxCode: text(line.TaxCode) || null,
        lineRemarks: text(line.FreeText) || null,
        headerRemarks: text(document.Comments) || null,
      });
    }
  }
  return lines;
}

// ---- Rules ----

export type MatchRulesRow = {
  qty_tolerance_pct: unknown;
  rate_tolerance_pct: unknown;
  freight_policy: unknown;
  posting_date: unknown;
  receipt_window_days: unknown;
  branches: unknown;
};

export function parseBranches(value: unknown): BranchMapping[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const branch = record(entry);
    const stateCode = text(branch.stateCode);
    const name = text(branch.name);
    if (!/^\d{2}$/.test(stateCode) || !name) return [];
    return [
      {
        stateCode,
        name,
        bplId: integer(branch.bplId),
        warehouse: text(branch.warehouse) || null,
      },
    ];
  });
}

export function rulesFromRow(
  row: MatchRulesRow | null | undefined,
): MatchRules {
  if (!row) return { ...DEFAULT_MATCH_RULES };
  const freight = row.freight_policy;
  return {
    qtyTolerancePct: Number(row.qty_tolerance_pct),
    rateTolerancePct: Number(row.rate_tolerance_pct),
    freightPolicy:
      freight === "item" || freight === "separate" ? freight : "expense",
    postingDate: row.posting_date === "today" ? "today" : "invoice",
    receiptWindowDays: Number(row.receipt_window_days),
    branches: parseBranches(row.branches),
  };
}

/** Validates a rules update from the browser. Throws a readable Error when invalid. */
export function parseRulesInput(input: unknown): MatchRules {
  const body = record(input);
  const number = (value: unknown, name: string, min: number, max: number) => {
    const parsed = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
      throw new Error(`${name} must be a number between ${min} and ${max}.`);
    }
    return parsed;
  };
  const freight = body.freightPolicy;
  if (freight !== "expense" && freight !== "item" && freight !== "separate") {
    throw new Error("Choose how freight is booked.");
  }
  if (body.postingDate !== "invoice" && body.postingDate !== "today") {
    throw new Error("Choose the booking date rule.");
  }
  const branches = Array.isArray(body.branches) ? body.branches : [];
  const parsedBranches = parseBranches(branches);
  if (parsedBranches.length !== branches.length) {
    throw new Error("Each branch needs a two-digit GST state code and a name.");
  }
  if (
    new Set(parsedBranches.map((branch) => branch.stateCode)).size !==
    parsedBranches.length
  ) {
    throw new Error("Each GST state code can be used for only one branch.");
  }
  return {
    qtyTolerancePct: number(body.qtyTolerancePct, "Quantity limit", 0, 100),
    rateTolerancePct: number(body.rateTolerancePct, "Rate limit", 0, 100),
    freightPolicy: freight,
    postingDate: body.postingDate,
    receiptWindowDays: Math.round(
      number(body.receiptWindowDays, "Receipt window", 0, 365),
    ),
    branches: parsedBranches,
  };
}

export function branchForShipTo(
  shipToGstin: string | null,
  rules: MatchRules,
): {
  bplId: number | null;
  name: string;
  stateCode: string | null;
  warehouse: string | null;
} | null {
  const code = (shipToGstin ?? "").trim().slice(0, 2);
  const branch = rules.branches.find((entry) => entry.stateCode === code);
  return branch
    ? {
        bplId: branch.bplId,
        name: branch.name,
        stateCode: branch.stateCode,
        warehouse: branch.warehouse,
      }
    : null;
}
