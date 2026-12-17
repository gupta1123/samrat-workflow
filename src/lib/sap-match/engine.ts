import { serviceDifferences, suggestedPo } from "./service-evidence";
import { tataReceipt } from "./draft-policy";
import { invoicePart, normalizeRef } from "./references";
export { invoicePart, normalizeRef } from "./references";
import { singleReceiptItem } from "./single-receipt";
import { sapMatchPresentation } from "./terminology";
import { nonStockPoReferenceMatches } from "./non-stock-po-review";
import {
  DEFAULT_MATCH_RULES,
  EMPTY_MATCH_STATE,
  type CandidateView,
  type CheckEffect,
  type CheckOption,
  type LineResult,
  type MatchCheck,
  type MatchContext,
  type MatchInvoice,
  type MatchInvoiceLine,
  type MatchResult,
  type MatchRules,
  type MatchState,
  type MatchStatus,
  type PlannedDocumentLine,
  type PlannedPayload,
  type SapPoLine,
  type SapReceiptLine,
} from "./types";

const EPS = 0.0005;
/** SAP and vendors round differently; up to this per document is treated as rounding. */
export const DOCUMENT_ROUNDING = 10;
const MIN_FIRST_SCORE = 35;

/** Key under which a vendor's item is remembered in the item-mapping table. */
export function itemMappingKey(line: {
  vendorItemCode?: string | null;
  description?: string | null;
}): string | null {
  const code = normalizeRef(line.vendorItemCode);
  if (code) return code;
  const description = normalizeRef(line.description);
  return description ? `D:${description}` : null;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const r4 = (n: number) => Math.round(n * 10000) / 10000;
const sum = (values: number[]) =>
  values.reduce((total, value) => total + value, 0);
const inr = (n: number) =>
  `₹${new Intl.NumberFormat("en-IN", { maximumFractionDigits: 2 }).format(Math.abs(n))}`;
const qty = (n: number) => (Math.round(n * 1000) / 1000).toString();

function daysBetween(from: string, to: string) {
  return Math.round(
    (new Date(`${to}T00:00:00Z`).getTime() -
      new Date(`${from}T00:00:00Z`).getTime()) /
      86_400_000,
  );
}

function receiptKey(line: { docEntry: number; lineNum: number }) {
  return `${line.docEntry}:${line.lineNum}`;
}

function tokens(value: string) {
  return new Set(
    value
      .toUpperCase()
      .split(/[^A-Z0-9.]+/)
      .filter((token) => token.length > 1),
  );
}

/** Formatting-only comparison: preserve every word, date and punctuation mark.
 * String.trim identifies standard whitespace without parsing or guessing text.
 * Collapse whitespace to a boundary, never remove it between words.
 */
function serviceDescriptionKey(value: string) {
  let result = "";
  let space = false;
  for (const character of value.trim()) {
    if (character.trim() === "") {
      space = result.length > 0;
    } else {
      if (space) result += " ";
      result += character;
      space = false;
    }
  }
  return result.toLocaleLowerCase("en-IN");
}

type CheckDraft = Omit<MatchCheck, "open" | "decision">;

class Checks {
  private readonly all: MatchCheck[] = [];
  constructor(private readonly state: MatchState) {}

  push(draft: CheckDraft) {
    const saved = this.state.decisions[draft.id];
    const option = saved
      ? draft.options?.find((candidate) => candidate.choice === saved.choice)
      : undefined;
    // A decision that needs a reason is not accepted without one.
    const usable =
      saved && option && (!option.needsReason || (saved.reason ?? "").trim());
    if (!usable || !option) {
      this.all.push({
        ...draft,
        open: draft.sev !== "pass" && draft.sev !== "unchecked",
      });
      return;
    }
    const decision = { ...saved, effect: option.effect };
    if (option.effect === "resolve" || option.effect === "use-today") {
      this.all.push({ ...draft, decision, open: false });
    } else if (option.effect === "hold" || option.effect === "stores") {
      this.all.push({
        ...draft,
        sev: "wait",
        options: undefined,
        title:
          option.effect === "stores"
            ? `Waiting for stores to correct the receipt`
            : `On hold: ${draft.title}`,
        waitNote:
          option.effect === "stores"
            ? "Nothing to do now. Stores re-weighs and corrects the goods receipt in SAP; this re-checks automatically."
            : "On hold until more material is received or the vendor corrects the invoice.",
        decision,
        open: true,
      });
    } else {
      // return / close: terminal for this invoice
      this.all.push({ ...draft, decision, open: true });
    }
  }

  list() {
    return this.all;
  }
}

export type EvaluateInput = {
  invoice: MatchInvoice;
  context: MatchContext;
  rules?: Partial<MatchRules>;
  state?: MatchState;
};

function scoreReceipt(
  invoice: MatchInvoice,
  line: MatchInvoiceLine,
  receipt: SapReceiptLine,
  rules: MatchRules,
  open: number,
) {
  const good: string[] = [];
  const bad: string[] = [];
  let score = 0;
  let truck = false;
  const exact = (left: unknown, right: unknown) => {
    const a = normalizeRef(left);
    const b = normalizeRef(right);
    return Boolean(a && b && a === b);
  };
  const invoicePos = invoice.poReferences.map(normalizeRef).filter(Boolean);
  const receiptPos = receipt.poRefs.map(normalizeRef).filter(Boolean);
  if (invoicePos.length && receiptPos.some((ref) => invoicePos.includes(ref))) {
    score += 40;
    good.push("same PO");
  } else if (receiptPos.length) {
    bad.push(`different PO (${receipt.poRefs[0]})`);
  }
  const vendorRef = normalizeRef(receipt.vendorRef);
  if (vendorRef) {
    const part = invoicePart(receipt.vendorRef, invoice.invoiceNumber);
    if (vendorRef === normalizeRef(invoice.invoiceNumber)) {
      score += 35;
      truck = true;
      good.push("stores wrote this invoice number on it");
    } else if (part) {
      score += 35;
      truck = true;
      good.push(`stores wrote this invoice number on it (part ${part})`);
    } else {
      score -= 30;
      bad.push(`stores linked it to another invoice (${receipt.vendorRef})`);
    }
  }
  if (receipt.eWayBill) {
    if (exact(receipt.eWayBill, invoice.eWayBill)) {
      score += 40;
      truck = true;
      good.push("same e-way bill");
    } else if (invoice.eWayBill) {
      score -= 30;
      bad.push(`different e-way bill (${receipt.eWayBill})`);
    }
  }
  if (
    receipt.lorryReceipt &&
    !/^0+$/.test(normalizeRef(receipt.lorryReceipt))
  ) {
    if (exact(receipt.lorryReceipt, invoice.lorryReceipt)) {
      score += 35;
      truck = true;
      good.push("same lorry receipt");
    } else if (invoice.lorryReceipt) {
      score -= 25;
      bad.push(`different lorry receipt (${receipt.lorryReceipt})`);
    }
  }
  const vehicle = normalizeRef(receipt.vehicle);
  if (vehicle) {
    if (invoice.vehicles.map(normalizeRef).includes(vehicle)) {
      score += 25;
      good.push(`same truck (${receipt.vehicle})`);
    } else {
      bad.push(`different truck (${receipt.vehicle})`);
    }
  }
  if (line.quantity !== null) {
    const difference = Math.abs(open - line.quantity);
    if (difference < EPS) {
      score += 15;
      good.push("same quantity");
    } else if ((difference / line.quantity) * 100 <= rules.qtyTolerancePct) {
      score += 8;
    }
  }
  if (invoice.invoiceDate && receipt.date) {
    const days = daysBetween(invoice.invoiceDate, receipt.date);
    if (days >= 0 && days <= rules.receiptWindowDays) score += 10;
    else if (days < 0) bad.push("received before the invoice date");
  }
  return {
    score: Math.max(0, Math.min(100, Math.round((score / 125) * 100))),
    good,
    bad,
    truck,
    // Vehicle, date, quantity and PO similarity do not establish invoice identity.
    // A differing receipt invoice reference needs an exact shipment reference
    // before it can be used automatically (split deliveries may share an EWB).
    automaticEligible:
      !vendorRef || vendorRef === normalizeRef(invoice.invoiceNumber) || truck,
  };
}

function candidateView(
  key: string,
  kind: "GRPO" | "PO",
  source: SapReceiptLine | SapPoLine,
  open: number,
): CandidateView {
  return {
    key,
    kind,
    docNum: source.docNum,
    docEntry: source.docEntry,
    lineNum: source.lineNum,
    date: source.date,
    poRef: source.poRefs[0] ?? null,
    references: {
      po: source.poRefs,
      invoice: "vendorRef" in source ? source.vendorRef : null,
      eWayBill: "eWayBill" in source ? source.eWayBill : null,
      lorryReceipt: "lorryReceipt" in source ? source.lorryReceipt : null,
    },
    itemCode: source.itemCode,
    supplierCode: source.cardCode,
    purchaseOrder:
      "poDocEntry" in source && source.poDocEntry != null
        ? {
            docEntry: source.poDocEntry,
            docNum: source.poDocNum,
            lineNum: source.poLineNum,
          }
        : null,
    vehicle: "vehicle" in source ? source.vehicle : null,
    quantity: source.quantity,
    open,
    price: source.price,
    score: 0,
    good: [],
    bad: [],
    rejected: null,
    allocated: 0,
    note: "note" in source ? (source.note ?? null) : null,
  };
}

function suggestItems(
  line: MatchInvoiceLine,
  context: MatchContext,
  invoice: MatchInvoice,
): Array<{ itemCode: string; name: string; why: string }> {
  const exact = (left: unknown, right: unknown) => {
    const a = normalizeRef(left);
    const b = normalizeRef(right);
    return Boolean(a && b && a === b);
  };
  const fromReceipt = context.receipts.flatMap((receipt) => {
    const reasons: string[] = [];
    if (exact(receipt.vendorRef, invoice.invoiceNumber))
      reasons.push(`receipt ${receipt.docNum} has the same invoice number`);
    if (exact(receipt.eWayBill, invoice.eWayBill))
      reasons.push(`receipt ${receipt.docNum} has the same e-way bill`);
    if (exact(receipt.lorryReceipt, invoice.lorryReceipt))
      reasons.push(`receipt ${receipt.docNum} has the same lorry receipt`);
    if (!reasons.length) return [];
    if (
      line.quantity !== null &&
      Math.abs(receipt.openQty - line.quantity) < EPS
    ) {
      reasons.push("quantity also matches");
    }
    const info = context.items[receipt.itemCode];
    return [
      {
        itemCode: receipt.itemCode,
        name: info?.name ?? receipt.itemCode,
        why: reasons.join("; "),
      },
    ];
  });
  const anchored = [
    ...new Map(fromReceipt.map((entry) => [entry.itemCode, entry])).values(),
  ];
  if (anchored.length) return anchored.slice(0, 3);

  const wanted = tokens(
    `${line.description ?? ""} ${line.vendorItemCode ?? ""}`,
  );
  if (!wanted.size) return [];
  return Object.entries(context.items)
    .map(([itemCode, info]) => {
      const have = tokens(`${info.name} ${itemCode}`);
      let common = 0;
      for (const token of wanted) if (have.has(token)) common += 1;
      return { itemCode, name: info.name, common };
    })
    .filter((entry) => entry.common >= 2)
    .sort((a, b) => b.common - a.common)
    .slice(0, 3)
    .map((entry) => ({
      itemCode: entry.itemCode,
      name: entry.name,
      why: `${entry.common} matching words in the description`,
    }));
}

/** All supplier PO lines explicitly marked non-stock by SAP. No name scoring,
 * suffix stripping, amount-based ranking or inferred product links.
 */
function nonStockPoCandidates(
  invoice: MatchInvoice,
  ln: MatchInvoiceLine,
  context: MatchContext,
  remaining: Map<string, number | null>,
): Array<{ po: SapPoLine; view: CandidateView }> {
  return context.poLines
    .filter(
      (po) =>
        po.cardCode === context.vendor?.cardCode &&
        po.documentType === "dDocument_Items" &&
        context.items[po.itemCode]?.inventory === false,
    )
    .map((po) => {
      const available = remaining.get(receiptKey(po));
      const view = candidateView(receiptKey(po), "PO", po, available ?? 0);
      view.itemName = context.items[po.itemCode]?.name ?? null;
      view.documentType = po.documentType;
      view.accountCode = po.accountCode;
      view.poEvidence = {
        description: po.description ?? null,
        lineRemarks: po.lineRemarks ?? null,
        headerRemarks: po.headerRemarks ?? null,
        openQuantity: po.openQty,
      };
      view.note = po.lineRemarks ?? po.description ?? null;
      if (
        context.branch?.bplId != null &&
        po.branchId != null &&
        context.branch.bplId !== po.branchId
      )
        view.rejected = "Different branch";
      else if (available == null || available <= 0 || po.openQty <= 0)
        view.rejected = "No verified open quantity/value on this PO line";
      view.good.push(
        "SAP Item Master confirms a non-stock item; PO-line confirmation required",
      );
      if (
        nonStockPoReferenceMatches(invoice.poReferences, [
          po.docNum,
          ...po.poRefs,
        ])
      )
        view.good.push(
          "Invoice PO reference identifies this SAP PO; confirm its line",
        );
      else
        view.bad.push(
          "Printed PO reference not confirmed; explicitly confirm this PO and line",
        );
      if (ln.quantity !== null && ln.quantity === po.openQty)
        view.good.push("Invoice quantity equals open PO quantity");
      if (ln.rate !== null && ln.rate === po.price)
        view.good.push("Invoice unit price equals PO unit price");
      return { po, view };
    });
}

function stateCode(gstin: string | null) {
  const code = (gstin ?? "").trim().slice(0, 2);
  return /^\d{2}$/.test(code) ? code : null;
}

const RETURN_OPTION: CheckOption = {
  choice: "return",
  title: "Mark for supplier correction",
  lines: ["Contact the supplier separately; no notification is sent."],
  effect: "return",
};

export function evaluateMatch(input: EvaluateInput): MatchResult {
  return sapMatchPresentation(evaluateMatchRaw(input), [
    input.invoice.vendorName ?? "",
    input.context.vendor?.cardName ?? "",
    ...input.invoice.lines.map((line) => line.description ?? ""),
    ...Object.values(input.context.items).map((item) => item.name),
  ]);
}

function evaluateMatchRaw(input: EvaluateInput): MatchResult {
  const rules: MatchRules = { ...DEFAULT_MATCH_RULES, ...input.rules };
  const state = input.state ?? EMPTY_MATCH_STATE;
  const { invoice, context } = input;
  const checks = new Checks(state);
  const lineResults: LineResult[] = [];
  const planned: PlannedDocumentLine[] = [];
  const remainingServiceAmount = new Map(
    context.poLines.map((po) => [receiptKey(po), po.openAmount]),
  );
  // One GRPO line is one finite SAP balance for the whole vendor invoice. Keep
  // a shared balance so two scanned invoice lines cannot both spend it.
  const remainingReceiptQty = new Map(
    context.receipts.map((receipt) => [
      receiptKey(receipt),
      r3(receipt.openQty),
    ]),
  );

  // ---- Invoice-level checks ----
  const uncertain = context.existingInvoice?.comparison === "possible";
  if (context.existingInvoice) {
    checks.push({
      id: "dup",
      lineIndex: null,
      sev: "block",
      ask: uncertain ? "Check this reference in SAP" : "Close this invoice?",
      title: uncertain
        ? "Possible duplicate in SAP · " +
          context.existingInvoice.docNum +
          ". Check the invoice date and total."
        : context.existingInvoice.kind === "draft"
          ? `Already in SAP as an A/P invoice draft (${context.existingInvoice.docNum})`
          : `Already in SAP as A/P invoice ${context.existingInvoice.docNum}`,
      help: uncertain
        ? "The supplier and invoice number match, but the booking could not be confirmed. Check both documents before continuing."
        : "Posting it again would pay the vendor twice.",
      options: uncertain
        ? []
        : [
            {
              choice: "close",
              title: "Close, already in SAP",
              lines: ["Nothing is sent to SAP", "Documents stay on file"],
              effect: "close",
              recommended: true,
            },
          ],
    });
  } else if (context.cancelledInvoices?.length) {
    checks.push({
      id: "cancelled-" + context.cancelledInvoices.join("-"),
      lineIndex: null,
      sev: "confirm",
      title: "Cancelled in SAP · " + context.cancelledInvoices.join(", "),
      help: "No active invoice was found for this reference. Check why it was cancelled before preparing a replacement.",
      options: [
        {
          choice: "reviewed",
          title: "I checked the cancellation",
          effect: "resolve",
          lines: ["Continue with the remaining checks."],
          needsReason: true,
        },
      ],
    });
  } else {
    checks.push({
      id: "dup",
      lineIndex: null,
      sev: "pass",
      title: "Not billed before in SAP",
    });
  }

  if (!context.vendor) {
    const read = context.suppliersRead;
    const receiptCandidates = context.ambiguousVendors.some(
      (candidate) =>
        candidate.why ===
        "Exact invoice or e-way bill reference on an open SAP GRPO",
    );
    checks.push({
      id: "vendor",
      lineIndex: null,
      sev: "block",
      title: receiptCandidates
        ? "Confirm the supplier linked to these SAP receipts"
        : context.ambiguousVendors.length
          ? "More than one exact SAP vendor record matches this invoice"
          : "No SAP vendor found for this invoice",
      help: receiptCandidates
        ? "Exact invoice or e-way bill references found SAP receipts, but they do not establish one supplier consistent with the invoice GSTIN. Review the receipt evidence and explicitly choose the correct supplier; no supplier has been guessed."
        : context.ambiguousVendors.length
          ? `SAP has multiple records with the invoice's exact GSTIN or vendor name. Choose the correct SAP vendor code below; no vendor has been guessed.`
          : read === 0
            ? `SAP returned no suppliers at all for the connected user, so nothing could be compared with "${invoice.vendorName ?? "unknown"}". Check that the SAP user may read business partners.`
            : `No exact GSTIN or vendor-name match was found for "${invoice.vendorName ?? "unknown"}" among ${read ?? "the"} SAP suppliers. Search SAP and explicitly choose the correct vendor; the system will not guess.`,
      vendorSuggestions: context.ambiguousVendors.length
        ? context.ambiguousVendors
        : [],
      vendorKey: context.vendorKey ?? null,
    });
  } else {
    checks.push({
      id: "vendor",
      lineIndex: null,
      sev: "pass",
      title: `Vendor: ${context.vendor.cardName} (${context.vendor.cardCode})`,
    });
  }

  // A posted invoice is an historical review, not a new procurement match.
  // Never create product mappings, allocations or a draft plan from its
  // accounting lines, even if saved allocations would otherwise be usable.
  if (context.existingInvoice && context.existingInvoice.kind !== "draft") {
    const all = checks.list();
    const closed = all.some((check) => check.decision?.effect === "close");
    return {
      checkedAt: context.checkedAt,
      supplierIdentification: context.supplierIdentification,
      existingInvoice: { ...context.existingInvoice, kind: "invoice" },
      status: closed ? "closed" : "blocked",
      checks: all,
      open: all.filter((check) => check.open),
      lines: [],
      payload: null,
      baseDocuments: [],
      method: "unknown",
      summary: closed
        ? "Closed as duplicate"
        : uncertain
          ? "Possible duplicate in SAP"
          : `Already recorded in SAP as A/P Invoice ${context.existingInvoice.docNum}`,
      postingDate: null,
    };
  }

  checks.push({
    id: "branch",
    lineIndex: null,
    sev: context.branch ? "pass" : "unchecked",
    title: context.branch
      ? `Branch: ${context.branch.name}`
      : "Branch not checked (no branch is saved for this ship-to state)",
  });

  // GST type against vendor and ship-to state.
  const vendorState = stateCode(invoice.vendorGstin);
  const shipState =
    stateCode(invoice.shipToGstin) ?? context.branch?.stateCode ?? null;
  if (vendorState && shipState && invoice.taxCharged !== "unknown") {
    const expected = vendorState === shipState ? "split" : "igst";
    if (expected !== invoice.taxCharged) {
      checks.push({
        id: "tax",
        lineIndex: null,
        sev: "block",
        ask: "Send it back for a corrected invoice?",
        title: `Wrong GST: ${invoice.taxCharged === "igst" ? "IGST" : "CGST + SGST"} charged, ${expected === "igst" ? "IGST" : "CGST + SGST"} expected`,
        help: `Supplied from state ${vendorState} to state ${shipState}. ${expected === "split" ? "Same state, so CGST + SGST applies." : "Different states, so IGST applies."} Tax credit cannot be claimed on this invoice as it is.`,
        options: [
          {
            ...RETURN_OPTION,
            recommended: true,
            lines: ["Ask for a credit note and a corrected invoice"],
          },
        ],
      });
    } else {
      checks.push({
        id: "tax",
        lineIndex: null,
        sev: "pass",
        title: "GST type is correct",
      });
    }
  } else {
    checks.push({
      id: "tax",
      lineIndex: null,
      sev: "unchecked",
      title: "GST type could not be verified from the GSTINs",
    });
  }

  // ---- Lines ----
  const totalQty = sum(invoice.lines.map((line) => line.quantity ?? 0));
  let bookedQtyTotal = 0;

  for (const ln of invoice.lines) {
    const mappingKey = itemMappingKey(ln);
    const conflictingMapping = mappingKey
      ? context.itemMappingConflicts?.[mappingKey]
      : undefined;
    const mapped =
      mappingKey && !conflictingMapping
        ? context.itemMap[mappingKey]
        : undefined;
    const directCode = ln.vendorItemCode ? normalizeRef(ln.vendorItemCode) : "";
    const direct = Object.keys(context.items).find(
      (code) => normalizeRef(code) === directCode,
    );
    const single =
      !mapped && !direct && !conflictingMapping
        ? singleReceiptItem(invoice, context, state)
        : null;
    const itemCode = mapped ?? direct ?? single?.itemCode ?? null;
    const info = itemCode ? context.items[itemCode] : null;
    const result: LineResult = {
      index: ln.index,
      kind: "unmapped",
      itemCode,
      itemName: info?.name ?? null,
      invoiceQty: ln.quantity,
      invoiceRate: ln.rate,
      invoiceAmount: ln.amount,
      candidates: [],
      allocatedQty: 0,
      manual: false,
      ...(itemCode
        ? {
            itemIdentification: {
              method: mapped
                ? ("saved-mapping" as const)
                : single
                  ? ("single-receipt" as const)
                  : ("exact-code" as const),
              ...(mapped &&
              mappingKey &&
              context.itemMappingScopes?.[mappingKey]
                ? { scope: context.itemMappingScopes[mappingKey] }
                : {}),
            },
          }
        : {}),
      po: null,
    };
    lineResults.push(result);

    const matchingAccountPos = context.poLines.filter(
      (po) =>
        po.documentType === "dDocument_Service" &&
        po.cardCode === context.vendor?.cardCode &&
        po.poRefs.some((ref) =>
          invoice.poReferences.map(normalizeRef).includes(normalizeRef(ref)),
        ),
    );
    const accountBasedService =
      !info &&
      (invoice.supplyNature === "services" ||
        (invoice.supplyNature !== "goods" &&
          invoice.supplyNature !== "mixed" &&
          matchingAccountPos.length > 0));
    if (accountBasedService) {
      result.kind = "service";
      if (context.vendor)
        evaluateServiceLine({
          ln,
          itemCode: null,
          result,
          invoice,
          context,
          state,
          checks,
          planned,
          remainingServiceAmount,
          rules,
        });
      continue;
    }

    if (!itemCode) {
      const alternatives = context.vendor
        ? nonStockPoCandidates(invoice, ln, context, remainingServiceAmount)
        : [];
      const chosen = Object.entries(
        state.allocations[String(ln.index)] ?? {},
      ).filter(([, value]) => value > 0);
      if (
        chosen.length === 1 &&
        alternatives.some(
          ({ view }) => view.key === chosen[0][0] && !view.rejected,
        )
      ) {
        result.kind = "non-stock";
        evaluateServiceLine({
          ln,
          itemCode: null,
          result,
          invoice,
          context,
          state,
          checks,
          planned,
          remainingServiceAmount,
          rules,
        });
        continue;
      }
      const suggested = suggestedPo(
        ln,
        alternatives.filter((c) => !c.view.rejected).map((c) => c.po),
      );
      if (suggested)
        for (const c of alternatives)
          if (c.po === suggested) c.view.descriptionMatch = true;
      if (alternatives.length)
        result.nonStockPoCandidates = alternatives.map(({ view }) => view);
      checks.push({
        id: `map-${ln.index}`,
        lineIndex: ln.index,
        sev: "block",
        title: conflictingMapping
          ? `Confirm item link: ${ln.description ?? ln.vendorItemCode ?? `line ${ln.index + 1}`}`
          : `Item not linked: ${ln.description ?? ln.vendorItemCode ?? `line ${ln.index + 1}`}`,
        help: conflictingMapping
          ? `The saved link uses SAP item ${conflictingMapping}, but the open GRPOs with this invoice's exact invoice or e-way bill reference contain different item codes. Confirm the correct product below. The saved link has not been changed automatically.`
          : `${invoice.vendorName ?? "This vendor"}'s material ${ln.vendorItemCode ?? ""} is not linked to one of your SAP items yet. Link it once and future invoices use it automatically.`,
        itemSuggestions: context.receiptItemSuggestions?.length
          ? context.receiptItemSuggestions
          : suggestItems(ln, context, invoice),
        itemMasterSuggestions:
          context.itemMasterSuggestions?.[String(ln.index)],
        itemMasterSearchUnavailable: context.itemMasterSearchUnavailable,
      });
      continue;
    }
    checks.push({
      id: `map-${ln.index}`,
      lineIndex: ln.index,
      sev: "pass",
      title: `Item recognised: ${info?.name ?? itemCode}`,
    });
    if (!context.vendor) continue;

    // Non-stock goods may already have been received through SAP. Preserve
    // that GRPO-based flow instead of trying to invoice their PO a second way.
    const goods =
      invoice.supplyNature === "goods" || invoice.supplyNature === "mixed";
    const sameReference = (left: string | null, right: string | null) =>
      Boolean(
        left &&
        right &&
        left.trim().toUpperCase() === right.trim().toUpperCase(),
      );
    const existingReceipt =
      goods &&
      context.receipts.some(
        (receipt) =>
          receipt.cardCode === context.vendor?.cardCode &&
          receipt.itemCode === itemCode &&
          receipt.openQty > 0 &&
          (sameReference(receipt.vendorRef, invoice.invoiceNumber) ||
            sameReference(receipt.eWayBill, invoice.eWayBill) ||
            sameReference(receipt.lorryReceipt, invoice.lorryReceipt) ||
            (state.allocations[String(ln.index)]?.[receiptKey(receipt)] ?? 0) >
              0),
      );
    const isService = info?.inventory === false && !existingReceipt;
    if (invoice.supplyNature === "services" && info?.inventory === true) {
      checks.push({
        id: `kind-${ln.index}`,
        lineIndex: ln.index,
        sev: "block",
        title:
          "The invoice describes a service, but the selected SAP item is a stock item",
        help: "Confirm the correct service PO or non-stock item. The goods checks will not be bypassed.",
      });
      continue;
    }
    result.kind = isService
      ? invoice.supplyNature === "goods" || invoice.supplyNature === "mixed"
        ? "non-stock"
        : "service"
      : "material";
    if (isService) {
      evaluateServiceLine({
        ln,
        itemCode,
        result,
        invoice,
        context,
        state,
        checks,
        planned,
        remainingServiceAmount,
        rules,
      });
    } else {
      bookedQtyTotal += evaluateMaterialLine({
        single,
        ln,
        itemCode,
        result,
        invoice,
        context,
        rules,
        state,
        checks,
        planned,
        totalQty,
        remainingReceiptQty,
      });
    }
  }

  // Assess part bills only after all invoice rows have consumed the receipt.
  // A continued product row may bill the balance of a receipt used above.
  const partBillReceipts = new Set<string>();
  for (const line of lineResults) {
    if (
      line.kind !== "material" ||
      line.allocatedQty > (line.invoiceQty ?? 0) + EPS
    )
      continue;
    for (const candidate of line.candidates) {
      if (candidate.allocated <= EPS || partBillReceipts.has(candidate.key))
        continue;
      partBillReceipts.add(candidate.key);
      const source = context.receipts.find(
        (receipt) => receiptKey(receipt) === candidate.key,
      );
      const left = remainingReceiptQty.get(candidate.key);
      if (!source || left === undefined || left <= EPS) continue;
      const billed = r3(source.openQty - left);
      checks.push({
        id: `part-${line.index}-${candidate.key}`,
        lineIndex: line.index,
        sev: "ack",
        ask: "Is a part bill expected here?",
        title: `Billed ${qty(billed)} of the ${qty(source.openQty)} received`,
        help: `${source.note ? `${source.note}. ` : ""}The other ${qty(left)} stays open on receipt ${source.docNum} for the vendor's next invoice.`,
        options: [
          {
            choice: "ok",
            title: "Yes, a part bill is expected",
            lines: [
              `Bill ${qty(billed)} now`,
              `${qty(left)} waits for the next invoice`,
            ],
            effect: "resolve",
            recommended: true,
          },
        ],
      });
    }
  }

  // Posting date and closed period.
  const tata = tataReceipt({
    lines: planned,
    cardCode: context.vendor?.cardCode ?? "",
  });
  const usesToday =
    !tata &&
    (rules.postingDate === "today" ||
      Object.entries(state.decisions).some(
        ([id, decision]) => id === "period" && decision.choice === "use-today",
      ));
  const docDate = usesToday
    ? context.today
    : (invoice.invoiceDate ?? context.today);
  if (context.closedBefore && docDate < context.closedBefore) {
    checks.push({
      id: "period",
      lineIndex: null,
      sev: "block",
      ask: tata
        ? "Check the Tata invoice period"
        : "Book it in the current month instead?",
      title: `${docDate.slice(0, 7)} is already closed in SAP`,
      help: tata
        ? "Ask accounts to review the closed period before using the Tata invoice date."
        : `The booking date would be ${docDate}. Book it today instead; the GST date stays ${invoice.invoiceDate ?? "as printed"}.`,
      options: tata
        ? []
        : [
            {
              choice: "use-today",
              title: `Book on ${context.today}`,
              lines: ["GST date unchanged", "Only the booking date moves"],
              effect: "use-today",
              recommended: true,
            },
          ],
    });
  } else if (context.closedBefore) {
    checks.push({
      id: "period",
      lineIndex: null,
      sev: "pass",
      title: "Booking month is open",
    });
  } else {
    checks.push({
      id: "period",
      lineIndex: null,
      sev: "unchecked",
      title:
        "Posting Period not checked (SAP period information is unavailable)",
      help: "SAP validates the posting date when the draft is created or posted.",
    });
  }

  // ---- Freight and totals ----
  const freight = invoice.freightAmount;
  let freightExpense: number | null = null;
  let freightExcluded = 0;
  if (freight > 0) {
    if (rules.freightPolicy === "separate") {
      freightExcluded = freight;
      checks.push({
        id: "freight",
        lineIndex: null,
        sev: "ack",
        ask: "Pay freight separately?",
        title: `Freight ${inr(freight)} will be left out of this invoice`,
        help: "Your rule says freight is paid separately against a freight PO.",
        options: [
          {
            choice: "ok",
            title: "Yes, pay freight separately",
            lines: ["The transporter's bill is matched on its own"],
            effect: "resolve",
            recommended: true,
          },
        ],
      });
    } else if (rules.freightPolicy === "expense") {
      freightExpense = r2(
        totalQty > 0 ? (freight * bookedQtyTotal) / totalQty : freight,
      );
      checks.push({
        id: "freight",
        lineIndex: null,
        sev: "pass",
        title: "Freight booked as a freight charge",
      });
    } else {
      checks.push({
        id: "freight",
        lineIndex: null,
        sev: "pass",
        title: "Freight added into the material cost",
      });
    }
  }

  const bookedTaxable = r2(
    sum(
      planned.map((line) =>
        line.lineTotal !== null
          ? line.lineTotal
          : line.quantity * (line.unitPrice ?? baseRateOf(line, context) ?? 0),
      ),
    ) + (freightExpense ?? 0),
  );
  const invoiceTaxable =
    invoice.taxableTotal ??
    (invoice.lines.some((line) => line.amount !== null)
      ? r2(sum(invoice.lines.map((line) => line.amount ?? 0)) + freight)
      : null);
  // The total is only comparable once every invoice line has something booked against it.
  const everyLinePlanned =
    invoice.lines.length > 0 &&
    new Set(planned.map((line) => line.invoiceLineIndex)).size ===
      invoice.lines.length;
  // A quantity shortfall already has its own check; do not repeat it as a total difference.
  const shortReceipt = lineResults.some(
    (line) =>
      line.kind === "material" &&
      line.invoiceQty !== null &&
      line.allocatedQty > 0 &&
      line.allocatedQty < line.invoiceQty - EPS,
  );
  const difference =
    invoiceTaxable !== null && everyLinePlanned && !shortReceipt
      ? r2(invoiceTaxable - bookedTaxable - freightExcluded)
      : null;
  if (difference !== null && Math.abs(difference) > DOCUMENT_ROUNDING) {
    checks.push({
      id: "total",
      lineIndex: null,
      sev: "confirm",
      ask: "The SAP invoice would differ from the vendor's bill. Continue?",
      title: `The SAP invoice would be ${inr(Math.abs(difference))} ${difference > 0 ? "less" : "more"} than the vendor's bill (before tax)`,
      help: "This is more than rounding. Check the invoice lines, or confirm with a reason.",
      options: [
        {
          choice: "confirm",
          title: "Continue anyway",
          lines: ["Record the reason in the audit trail"],
          effect: "resolve",
          needsReason: true,
        },
        RETURN_OPTION,
      ],
    });
  } else if (everyLinePlanned && !shortReceipt && difference !== null) {
    checks.push({
      id: "total",
      lineIndex: null,
      sev: "pass",
      title: "SAP invoice total agrees with the vendor's bill",
    });
  } else if (everyLinePlanned && !shortReceipt) {
    checks.push({
      id: "total",
      lineIndex: null,
      sev: "unchecked",
      title: "Invoice total not checked (scanned taxable total is unavailable)",
    });
  }

  // ---- Status ----
  if (
    new Set(planned.map((line) => line.documentType ?? "dDocument_Items"))
      .size > 1
  ) {
    checks.push({
      id: "document-type",
      lineIndex: null,
      sev: "block",
      title: "SAP item and account-based service lines need separate drafts",
      help: "SAP uses a different document type for each. Split the invoice workflow before creating a draft; no lines will be silently omitted.",
    });
  }
  const all = checks.list();
  const open = all
    .filter((check) => check.open)
    .sort((a, b) => severityOrder(a.sev) - severityOrder(b.sev));
  let status: MatchStatus;
  const decisions = all.flatMap((check) =>
    check.decision ? [check.decision.effect] : [],
  );
  if (decisions.includes("close")) status = "closed";
  else if (decisions.includes("return")) status = "returned";
  else if (open.some((check) => check.sev === "block")) status = "blocked";
  else if (open.some((check) => check.sev === "wait")) status = "waiting";
  else if (open.length) status = "review";
  else status = "ready";

  const baseDocuments = [
    ...new Map(
      planned.map((line) => [
        `${line.baseType}:${line.baseEntry}`,
        {
          kind: line.baseType === 20 ? ("GRPO" as const) : ("PO" as const),
          docNum: line.baseDocNum,
          docEntry: line.baseEntry,
        },
      ]),
    ).values(),
  ];
  const kinds = new Set(
    lineResults.map((line) =>
      line.kind === "non-stock" ? "service" : line.kind,
    ),
  );
  const method: MatchResult["method"] =
    kinds.has("unmapped") || !lineResults.length
      ? "unknown"
      : kinds.size > 1
        ? "mixed"
        : kinds.has("service")
          ? "2-way"
          : "3-way";

  const payload: PlannedPayload | null =
    context.vendor && planned.length
      ? {
          cardCode: context.vendor.cardCode,
          numAtCard: invoice.invoiceNumber,
          docDate,
          taxDate: invoice.invoiceDate ?? docDate,
          branchId: context.branch?.bplId ?? null,
          comments: `Invoice ${invoice.invoiceNumber} · ${baseDocuments.map((doc) => `${doc.kind === "GRPO" ? "Receipt" : "PO"} ${doc.docNum}`).join(", ")}`,
          lines: planned,
          freightExpense,
          freightExcluded,
          bookedTaxable,
          invoiceTaxable,
          difference,
        }
      : null;

  return {
    checkedAt: context.checkedAt,
    supplierIdentification: context.supplierIdentification,
    receiptSearch: context.receiptSearch,
    status,
    checks: all,
    open,
    lines: lineResults,
    payload,
    baseDocuments,
    method,
    summary: summarize(status, open),
    postingDate: docDate,
  };
}

export function isUnresolvedPricePrompt(value: unknown) {
  if (!value || typeof value !== "object") return false;
  const check = value as Partial<MatchCheck>;
  return (
    Number.isInteger(check.lineIndex) &&
    check.id === `rate-${check.lineIndex}` &&
    !check.decision &&
    (check.sev === "ack" || check.sev === "confirm")
  );
}

/** Older saved matches may still request a material price decision.
 * Keep all other checks, recorded decisions and the original SAP plan intact.
 */
export function withoutMaterialPricePrompts(result: MatchResult): MatchResult {
  if (result.existingInvoice || !result.open?.length) return result;
  const material = new Set(
    result.lines
      .filter((line) => line.kind === "material")
      .map((line) => line.index),
  );
  const obsolete = new Set(
    result.open
      .filter(
        (check) =>
          check.lineIndex != null &&
          material.has(check.lineIndex) &&
          isUnresolvedPricePrompt(check),
      )
      .map((check) => check.id),
  );
  if (!obsolete.size) return result;
  const open = result.open.filter((check) => !obsolete.has(check.id));
  const status =
    result.status === "review" && !open.length && result.payload
      ? "ready"
      : result.status;
  return {
    ...result,
    checks: result.checks.filter((check) => !obsolete.has(check.id)),
    open,
    status,
    summary: summarize(status, open),
  };
}

function severityOrder(sev: MatchCheck["sev"]) {
  return { block: 0, wait: 1, confirm: 2, ack: 3, pass: 4, unchecked: 5 }[sev];
}

function summarize(status: MatchStatus, open: MatchCheck[]) {
  switch (status) {
    case "ready":
      return "Ready to create A/P Invoice Draft";
    case "returned":
      return "Marked for supplier correction";
    case "closed":
      return "Closed as duplicate";
    default:
      return open[0]?.title ?? "Needs review";
  }
}

function baseRateOf(
  line: PlannedDocumentLine,
  context: MatchContext,
): number | null {
  if (line.baseType === 20) {
    return (
      context.receipts.find(
        (receipt) =>
          receipt.docEntry === line.baseEntry &&
          receipt.lineNum === line.baseLine,
      )?.price ?? null
    );
  }
  return (
    context.poLines.find(
      (po) => po.docEntry === line.baseEntry && po.lineNum === line.baseLine,
    )?.price ?? null
  );
}

// ---------------------------------------------------------------------------
// Stock (3-way) lines
// ---------------------------------------------------------------------------

function poForReceipt(receipt: SapReceiptLine, context: MatchContext) {
  if (receipt.poDocEntry === null) return null;
  return (
    context.poLines.find(
      (po) =>
        po.docEntry === receipt.poDocEntry && po.lineNum === receipt.poLineNum,
    ) ?? null
  );
}

function effectiveRate(ln: MatchInvoiceLine): number | null {
  // A printed unit rate is authoritative. A conflicting line amount can be a
  // subtotal, freight-inclusive value, extraction defect, or genuine business
  // mismatch; it is never proof of an unprinted discount rate.
  return ln.rate;
}

function evaluateMaterialLine(args: {
  single: SapReceiptLine | null;
  ln: MatchInvoiceLine;
  itemCode: string;
  result: LineResult;
  invoice: MatchInvoice;
  context: MatchContext;
  rules: MatchRules;
  state: MatchState;
  checks: Checks;
  planned: PlannedDocumentLine[];
  totalQty: number;
  remainingReceiptQty: Map<string, number>;
}): number {
  const {
    ln,
    itemCode,
    result,
    invoice,
    context,
    rules,
    state,
    checks,
    planned,
    totalQty,
    remainingReceiptQty,
  } = args;
  const i = ln.index;
  const vendor = context.vendor!;
  const billed = ln.quantity ?? 0;

  const candidates = context.receipts
    .filter(
      (receipt) =>
        receipt.cardCode === vendor.cardCode && receipt.itemCode === itemCode,
    )
    .map((receipt) => {
      const key = receiptKey(receipt);
      const available = r3(remainingReceiptQty.get(key) ?? receipt.openQty);
      const view = candidateView(key, "GRPO", receipt, available);
      if (view.open <= EPS) {
        view.rejected =
          receipt.openQty > EPS
            ? "Already allocated to another invoice line"
            : `Already billed${receipt.invoicedBy ? ` (${receipt.invoicedBy})` : ""}`;
        return { view, receipt, truck: false, automaticEligible: false };
      }
      const branch = context.branch;
      if (
        branch?.bplId != null &&
        receipt.branchId != null &&
        branch.bplId !== receipt.branchId
      ) {
        view.rejected = `Received at another branch, not ${branch.name}`;
        return { view, receipt, truck: false, automaticEligible: false };
      }
      const scored = scoreReceipt(invoice, ln, receipt, rules, view.open);
      view.score = scored.score;
      view.good = scored.good;
      view.bad = scored.bad;
      return {
        view,
        receipt,
        truck: scored.truck,
        automaticEligible:
          scored.automaticEligible && (!args.single || args.single === receipt),
      };
    });

  const manual = state.allocations[String(i)];
  let remaining = billed;
  if (manual) {
    result.manual = true;
    for (const candidate of candidates) {
      const chosen = manual[candidate.view.key];
      if (!candidate.view.rejected && chosen != null) {
        candidate.view.allocated = r3(
          Math.min(Math.max(0, chosen), candidate.view.open),
        );
      }
    }
  } else {
    const hasExactReference = candidates.some(
      (candidate) => !candidate.view.rejected && candidate.truck,
    );
    const eligible = candidates
      .filter(
        (candidate) =>
          !candidate.view.rejected &&
          candidate.automaticEligible &&
          (!hasExactReference || candidate.truck),
      )
      .sort(
        (a, b) =>
          b.view.score - a.view.score ||
          (a.view.date ?? "").localeCompare(b.view.date ?? ""),
      );
    let taken = 0;
    for (const candidate of eligible) {
      if (remaining <= EPS) break;
      if (
        taken === 0 &&
        !candidate.truck &&
        candidate.view.score < MIN_FIRST_SCORE
      )
        break;
      if (taken > 0 && !candidate.truck) continue;
      candidate.view.allocated = r3(Math.min(candidate.view.open, remaining));
      remaining = r3(remaining - candidate.view.allocated);
      taken += 1;
    }
  }
  result.candidates = candidates.map((candidate) => candidate.view);
  const selected = candidates.filter(
    (candidate) => candidate.view.allocated > 0,
  );
  result.allocatedQty = r3(
    sum(selected.map((candidate) => candidate.view.allocated)),
  );
  for (const candidate of selected) {
    remainingReceiptQty.set(
      candidate.view.key,
      r3(
        Math.max(
          0,
          (remainingReceiptQty.get(candidate.view.key) ??
            candidate.receipt.openQty) - candidate.view.allocated,
        ),
      ),
    );
  }

  const vendorName = invoice.vendorName ?? "The vendor";
  const branchName = context.branch?.name ?? "this branch";

  if (result.allocatedQty <= 0) {
    const openPo = context.poLines.find(
      (po) =>
        po.cardCode === vendor.cardCode &&
        po.itemCode === itemCode &&
        po.openQty > EPS &&
        (!invoice.poReferences.length ||
          po.poRefs.some((ref) =>
            invoice.poReferences.map(normalizeRef).includes(normalizeRef(ref)),
          )),
    );
    if (openPo && !manual) {
      result.po = {
        docNum: openPo.docNum,
        ref: openPo.poRefs[0] ?? null,
        qty: openPo.quantity,
        rate: openPo.price,
        rateSource: "po",
      };
      checks.push({
        id: `rcpt-${i}`,
        lineIndex: i,
        sev: "wait",
        title: "No matching open GRPO found for this invoice",
        help: `PO ${openPo.docNum} is open, but no GRPO was selected. A physical delivery may have arrived without a matching open GRPO being available in SAP.`,
        waitNote: `Ask ${branchName} stores to check the GRPO and its open balance, then re-check.`,
      });
    } else {
      checks.push({
        id: `rcpt-${i}`,
        lineIndex: i,
        sev: "block",
        title: manual
          ? "No receipt selected"
          : "No receipt found for this invoice",
        help: manual
          ? "You removed every receipt. Pick one below, or go back to the automatic match."
          : `Stores has no open receipt for ${result.itemName ?? itemCode} that this invoice could be paid against.`,
        options: manual
          ? [
              {
                choice: "reset",
                title: "Go back to the automatic match",
                lines: ["Use the receipt we suggested"],
                effect: "resolve",
                recommended: true,
              },
            ]
          : [RETURN_OPTION],
      });
    }
    return 0;
  }

  const nos = selected.map((candidate) => candidate.view.docNum).join(" + ");
  checks.push({
    id: `rcpt-${i}`,
    lineIndex: i,
    sev: "pass",
    title:
      selected.length > 1
        ? `Split across ${selected.length} receipts (${nos})`
        : `Matched to receipt ${nos}`,
  });

  // Every allocated receipt must have invoice/shipment evidence, not merely
  // one strong receipt followed by unrelated receipts on the same vehicle.
  const anchored = selected.every((candidate) => candidate.truck);
  if (!anchored) {
    checks.push({
      id: `anchor-${i}`,
      lineIndex: i,
      sev: "ack",
      ask: "Is this the right receipt?",
      title: "Matched on PO and quantity only",
      help: "At least one selected receipt has no matching invoice, E-Way Bill or lorry receipt reference. A matching vehicle, PO or quantity alone does not confirm invoice identity. Confirm every selected receipt is correct.",
      options: [
        {
          choice: "ok",
          title: "Yes, this receipt is right",
          lines: [`Receipt ${nos}`],
          effect: "resolve",
          recommended: true,
        },
        RETURN_OPTION,
      ],
    });
  }

  const first = selected[0];
  const po = poForReceipt(first.receipt, context);
  const poQty = po?.quantity ?? null;
  const poRate = po?.price ?? first.receipt.price;
  result.po = {
    docNum: po?.docNum ?? first.receipt.poDocNum,
    ref: first.receipt.poRefs[0] ?? null,
    qty: poQty,
    rate: poRate,
    rateSource: po?.price != null ? "po" : "grpo",
  };

  // Quantity
  const diff = r3(billed - result.allocatedQty);
  if (diff < -EPS) {
    checks.push({
      id: `qty-${i}`,
      lineIndex: i,
      sev: "block",
      title: "More selected than billed",
      help: `You selected ${qty(result.allocatedQty)} but the invoice is for ${qty(billed)}.`,
      options: [
        {
          choice: "reset",
          title: "Go back to the automatic match",
          lines: ["Selects exactly what was billed"],
          effect: "resolve",
          recommended: true,
        },
      ],
    });
  } else if (Math.abs(diff) <= EPS) {
    checks.push({
      id: `qty-${i}`,
      lineIndex: i,
      sev: "pass",
      title: "Quantity billed = quantity received",
    });
  } else {
    const pct = (diff / result.allocatedQty) * 100;
    const overPo = poQty !== null && billed > poQty + EPS;
    if (pct <= rules.qtyTolerancePct) {
      checks.push({
        id: `qty-${i}`,
        lineIndex: i,
        sev: "ack",
        ask: `How should the ${qty(diff)} extra be settled?`,
        title: `${vendorName} billed ${qty(diff)} more than the available GRPO quantity`,
        help: `${pct.toFixed(2)}% is inside your ${rules.qtyTolerancePct}% limit, but the invoice exceeds the selected GRPO open balance. Check earlier billing and the receipt quantity with stores, or return the invoice.`,
        options: [
          {
            choice: "stores",
            title: "Stores re-weighs",
            lines: [
              `If ${qty(billed)} really arrived, stores corrects the receipt`,
              "The invoice waits until they do",
            ],
            effect: "stores",
            recommended: true,
          },
          RETURN_OPTION,
        ],
      });
    } else {
      checks.push({
        id: `qty-${i}`,
        lineIndex: i,
        sev: "block",
        ask: "What should happen to this invoice?",
        title: `${vendorName} billed ${qty(diff)} more than the available GRPO quantity`,
        help: `Only ${qty(result.allocatedQty)} is available for invoicing on the selected GRPOs, ${pct.toFixed(0)}% less than billed and above your ${rules.qtyTolerancePct}% limit. Check earlier billing and any other GRPOs.${overPo ? ` The PO is also only for ${qty(poQty!)}.` : ""}`,
        options: [
          {
            ...RETURN_OPTION,
            recommended: true,
            lines: [
              `Ask for a corrected invoice for ${qty(result.allocatedQty)}`,
            ],
          },
          {
            choice: "hold",
            title: "Hold for more receipts",
            lines: [
              `Wait until the other ${qty(diff)} arrives`,
              overPo
                ? "The PO must be increased first"
                : "The invoice stays open meanwhile",
            ],
            effect: "hold",
          },
        ],
      });
    }
  }

  // Material prices are informational. Keep an explicit earlier supplier
  // return in effect until the reviewer undoes it.
  const unitRate = effectiveRate(ln);
  const rateId = `rate-${i}`;
  if (state.decisions[rateId]?.choice === RETURN_OPTION.choice) {
    checks.push({
      id: rateId,
      lineIndex: i,
      sev: "confirm",
      title: "Marked for supplier correction",
      options: [RETURN_OPTION],
    });
  } else if (unitRate === null || poRate === null || poRate <= 0) {
    checks.push({
      id: `rate-${i}`,
      lineIndex: i,
      sev: "unchecked",
      title:
        "Unit Price not checked (invoice or SAP base price is unavailable)",
    });
  }

  // Planned SAP lines: one per receipt used.
  let booked = 0;
  for (const candidate of selected) {
    const base = candidate.receipt.price;
    const freightPerUnit =
      rules.freightPolicy === "item" &&
      invoice.freightAmount > 0 &&
      totalQty > 0
        ? invoice.freightAmount / totalQty
        : 0;
    const wanted = unitRate !== null ? r4(unitRate + freightPerUnit) : null;
    const differs =
      wanted !== null && (base === null || Math.abs(wanted - base) > 0.005);
    planned.push({
      invoiceLineIndex: i,
      itemCode,
      quantity: candidate.view.allocated,
      unitPrice: differs ? wanted : null,
      lineTotal: null,
      baseType: 20,
      baseEntry: candidate.receipt.docEntry,
      baseLine: candidate.receipt.lineNum,
      baseDocNum: candidate.receipt.docNum,
      warehouse: candidate.receipt.warehouse,
    });
    booked += candidate.view.allocated;
  }
  return booked;
}

// ---------------------------------------------------------------------------
// Service (2-way) lines
// ---------------------------------------------------------------------------

function evaluateServiceLine(args: {
  ln: MatchInvoiceLine;
  itemCode: string | null;
  result: LineResult;
  invoice: MatchInvoice;
  context: MatchContext;
  state: MatchState;
  checks: Checks;
  planned: PlannedDocumentLine[];
  remainingServiceAmount: Map<string, number | null>;
  rules: MatchRules;
}) {
  const {
    ln,
    itemCode: mappedItemCode,
    result,
    invoice,
    context,
    state,
    checks,
    planned,
    remainingServiceAmount,
    rules,
  } = args;
  const i = ln.index;
  const vendor = context.vendor!;
  const amount = ln.amount;
  if (amount === null || !Number.isFinite(amount) || amount <= 0) {
    checks.push({
      id: `amt-${i}`,
      lineIndex: i,
      sev: "block",
      title: "The invoice line needs its printed pre-tax amount",
      help: "Review the invoice amount. No zero amount or weight will be assumed.",
    });
    return;
  }
  const invoicePos = invoice.poReferences.map(normalizeRef).filter(Boolean);

  const nonStock = result.kind === "non-stock";
  // A saved item link can name a SAP item that none of this supplier's PO lines
  // use (the PO was raised under a generic expense item). Hiding every PO then
  // leaves the reviewer with no way forward, so review all of the supplier's
  // non-stock PO lines and take the item from the PO line that is confirmed.
  const itemOnNoPoLine =
    nonStock &&
    Boolean(mappedItemCode) &&
    !context.poLines.some(
      (po) => po.cardCode === vendor.cardCode && po.itemCode === mappedItemCode,
    );
  const itemCode = itemOnNoPoLine ? null : mappedItemCode;
  const candidates = nonStock
    ? nonStockPoCandidates(invoice, ln, context, remainingServiceAmount).filter(
        ({ po }) => !itemCode || po.itemCode === itemCode,
      )
    : context.poLines
        .filter(
          (po) =>
            po.cardCode === vendor.cardCode &&
            (itemCode
              ? po.itemCode === itemCode
              : po.documentType === "dDocument_Service" ||
                (po.documentType === "dDocument_Items" &&
                  context.items[po.itemCode]?.inventory === false)),
        )
        .map((po) => {
          const available = remainingServiceAmount.get(receiptKey(po));
          const open = available == null ? 0 : r2(available);
          const view = candidateView(receiptKey(po), "PO", po, open);
          view.itemName = context.items[po.itemCode]?.name ?? null;
          view.documentType = po.documentType;
          view.accountCode = po.accountCode ?? null;
          view.poEvidence = {
            description: po.description ?? null,
            lineRemarks: po.lineRemarks ?? null,
            headerRemarks: po.headerRemarks ?? null,
            openQuantity: po.openQty,
          };
          if (
            context.branch?.bplId != null &&
            po.branchId != null &&
            po.branchId !== context.branch.bplId
          ) {
            view.rejected = "Different branch";
            return { view, po };
          }
          if (available === null || available === undefined || open <= 0) {
            view.rejected =
              available == null
                ? "SAP did not return this service line's open amount"
                : "Fully billed already";
            return { view, po };
          }
          const score = 0; // Presentation only; never use a ranking score to choose a service PO.
          if (itemCode) view.good.push("same SAP service item");
          else if (po.documentType === "dDocument_Items")
            view.good.push(
              "SAP confirms this is a non-stock item; confirm the service link",
            );
          if (po.poRefs.some((ref) => invoicePos.includes(normalizeRef(ref)))) {
            view.good.unshift("PO number is on the bill");
          } else {
            view.bad.push("PO number not on the bill");
          }
          if (open >= amount) {
            view.good.push("enough value left");
          } else {
            view.bad.push(`only ${inr(open)} left`);
          }
          view.score = score;
          view.note =
            [
              po.lineRemarks,
              po.description,
              po.headerRemarks,
              po.accountCode ? `SAP account ${po.accountCode}` : null,
            ]
              .filter(Boolean)
              .join(" · ") || null;
          return { view, po };
        });

  const suggested = suggestedPo(
    ln,
    candidates.filter((c) => !c.view.rejected).map((c) => c.po),
  );
  if (suggested)
    for (const candidate of candidates)
      if (candidate.po === suggested) candidate.view.descriptionMatch = true;
  if (itemOnNoPoLine)
    for (const { view } of candidates)
      view.bad.push(
        `Saved item link ${mappedItemCode} is not on any PO line; confirming this line uses its SAP item ${view.itemCode ?? ""}`.trim(),
      );

  const manual = state.allocations[String(i)];
  const eligible = candidates.filter((candidate) => !candidate.view.rejected);
  let pick: (typeof candidates)[number] | undefined;
  if (manual) {
    result.manual = true;
    const selections = Object.entries(manual).filter(([, value]) => value > 0);
    if (selections.length === 1) {
      pick = eligible.find(
        (candidate) => candidate.view.key === selections[0][0],
      );
    }
  } else if (!nonStock) {
    // A non-stock PO item is only a candidate when the invoice did not identify
    // that item. Even an exact PO reference must not silently establish its
    // product identity; the reviewer confirms the PO line and item together.
    const exactPos = eligible.filter(
      ({ po }) =>
        (itemCode || po.documentType === "dDocument_Service") &&
        po.poRefs.some((ref) => invoicePos.includes(normalizeRef(ref))),
    );
    const identified = exactPos.filter(({ po }) =>
      ln.poLineReference != null
        ? ln.poLineReference === String(po.lineNum)
        : itemCode ||
          (ln.description &&
            po.description &&
            serviceDescriptionKey(ln.description) !== "" &&
            serviceDescriptionKey(ln.description) ===
              serviceDescriptionKey(po.description)),
    );
    if (identified.length === 1) pick = identified[0];
    else if (
      !identified.length &&
      ln.poLineReference == null &&
      exactPos.length === 1
    )
      pick = exactPos[0];
  }
  if (pick) pick.view.allocated = amount;
  result.candidates = candidates.map((candidate) => candidate.view);
  result.allocatedQty = pick ? amount : 0;

  checks.push({
    id: `kind-${i}`,
    lineIndex: i,
    sev: "pass",
    title: nonStock
      ? "SAP non-stock item: invoice-to-PO check, no stock GRPO required"
      : "Service: nothing to receive, so no receipt is needed",
  });
  if (!pick) {
    checks.push({
      id: `rcpt-${i}`,
      lineIndex: i,
      sev: "block",
      title: nonStock
        ? "Confirm the correct non-stock PO line"
        : eligible.length
          ? "Confirm the correct service PO line"
          : "No eligible open PO line for this service",
      help: nonStock
        ? "Compare the invoice with the SAP PO line, including its remarks, and confirm it yourself. Nothing is chosen by matching amount or name."
        : eligible.length
          ? "Compare the invoice service with the SAP item or account and explicitly select the correct PO line. No PO or item is selected by amount or description similarity."
          : "No usable service-type or SAP-confirmed non-stock item PO line was found for this supplier. Check the PO type, item status and remaining balance in SAP.",
      options: [RETURN_OPTION],
    });
    return;
  }
  const selected = pick.po;
  if (
    suggested &&
    suggested.docEntry === selected.docEntry &&
    suggested.lineNum !== selected.lineNum
  ) {
    checks.push({
      id:
        "description-" +
        i +
        "-" +
        receiptKey(selected) +
        "-" +
        receiptKey(suggested),
      lineIndex: i,
      sev: "confirm",
      title:
        "Check PO line " +
        (suggested.lineNum + 1) +
        " before using line " +
        (selected.lineNum + 1),
      help:
        "The description matches " +
        (suggested.lineRemarks || suggested.description) +
        ". Check the amount available on that line.",
      options: [
        {
          choice: "keep",
          effect: "resolve",
          title: "Confirm my selected line",
          needsReason: true,
          lines: ["Record why this PO line applies."],
        },
      ],
    });
  }
  for (const difference of serviceDifferences(invoice, ln, selected)) {
    const tax = difference.kind === "tax";
    checks.push({
      id:
        "service-" +
        difference.kind +
        "-" +
        i +
        "-" +
        receiptKey(selected) +
        "-" +
        difference.title.replace(/[^0-9]/g, ""),
      lineIndex: i,
      sev: tax ? "block" : "confirm",
      title: difference.title,
      help: tax
        ? "Verify the invoice and PO tax details before preparing the draft."
        : "Review the billing period on the original invoice and purchase order.",
      options: tax
        ? [RETURN_OPTION]
        : [
            {
              choice: "checked",
              effect: "resolve",
              title: "Confirm the billing period",
              needsReason: true,
              lines: ["Explain why the period is correct."],
            },
          ],
    });
  }
  result.po = {
    docNum: pick.po.docNum,
    ref: pick.po.poRefs[0] ?? null,
    qty: pick.po.quantity,
    rate: pick.po.price,
    rateSource: "po",
    accountCode: pick.po.accountCode,
  };
  if (!itemCode && pick.po.documentType === "dDocument_Items") {
    result.itemCode = pick.po.itemCode;
    result.itemName = context.items[pick.po.itemCode]?.name ?? null;
    result.itemIdentification = { method: "confirmed-po-line" };
    checks.push({
      id: `map-${i}`,
      lineIndex: i,
      sev: "pass",
      title: `Non-stock SAP item confirmed through PO ${pick.po.docNum}: ${pick.po.itemCode}`,
    });
  }
  checks.push({
    id: `rcpt-${i}`,
    lineIndex: i,
    sev: "pass",
    title: `Matched to PO ${pick.po.docNum}`,
  });
  const open = pick.view.open;
  if (amount <= open + 0.005) {
    checks.push({
      id: `amt-${i}`,
      lineIndex: i,
      sev: "pass",
      title: `Within the PO. ${inr(open - amount)} left for future bills`,
    });
  } else {
    const over = amount - open;
    checks.push({
      id: `amt-${i}`,
      lineIndex: i,
      sev: "block",
      title: `Bill is ${inr(over)} more than the PO allows`,
      help: `The PO has ${inr(open)} left; the invoice needs ${inr(amount)}. Amend the PO or correct the invoice, then re-check. A review decision cannot increase SAP's remaining balance.`,
      options: [RETURN_OPTION],
    });
    return;
  }
  const itemDocument = pick.po.documentType === "dDocument_Items";
  if (
    itemDocument &&
    (ln.quantity === null ||
      ln.quantity <= 0 ||
      ln.rate === null ||
      ln.rate < 0)
  ) {
    checks.push({
      id: `basis-${i}`,
      lineIndex: i,
      sev: "block",
      title:
        "This non-stock SAP item PO needs the invoice quantity and unit price",
      help: nonStock
        ? "Use the printed purchase quantity and unit price. Do not invent a weight or substitute a quantity of one."
        : "Use the printed hours, months or other billing unit. Do not substitute a weight or quantity of one.",
    });
    return;
  }
  if (itemDocument) {
    const reserved = sum(
      planned
        .filter(
          (line) =>
            line.baseType === 22 &&
            line.baseEntry === pick.po.docEntry &&
            line.baseLine === pick.po.lineNum,
        )
        .map((line) => line.quantity),
    );
    if (reserved + ln.quantity! > pick.po.openQty + 0.0005) {
      checks.push({
        id: `qty-${i}`,
        lineIndex: i,
        sev: "block",
        title: nonStock
          ? "The non-stock PO does not have enough unbilled units"
          : "The service PO does not have enough unbilled units",
        help: "Correct the invoice billing units or amend the PO, then re-check.",
      });
      return;
    }
    if (pick.po.price == null || pick.po.price <= 0) {
      checks.push({
        id: `rate-${i}`,
        lineIndex: i,
        sev: "unchecked",
        title: nonStock
          ? "Non-stock unit price not verified (SAP PO price unavailable)"
          : "Service unit price not verified (SAP PO price unavailable)",
      });
    } else if (Math.abs(ln.rate! - pick.po.price) < 0.005) {
      checks.push({
        id: `rate-${i}`,
        lineIndex: i,
        sev: "pass",
        title: nonStock
          ? "Non-stock unit price matches the PO"
          : "Service unit price matches the PO",
      });
    } else {
      const pct = Math.abs((ln.rate! - pick.po.price) / pick.po.price) * 100;
      const within = pct <= rules.rateTolerancePct;
      checks.push({
        id: `rate-${i}`,
        lineIndex: i,
        sev: within ? "ack" : "confirm",
        title: nonStock
          ? "The invoice and non-stock PO unit prices differ"
          : "The service invoice and PO unit prices differ",
        help: `Invoice ${inr(ln.rate!)}; PO ${inr(pick.po.price)} per ${ln.unit ?? "billing unit"}. Difference ${pct.toFixed(2)}%; configured tolerance ${rules.rateTolerancePct}%.`,
        options: [
          {
            choice: within ? "ok" : "confirm",
            title: "Use the invoice unit price",
            lines: ["The PO balance and billed units must still be sufficient"],
            effect: "resolve",
            needsReason: !within,
          },
          RETURN_OPTION,
        ],
      });
    }
  }
  remainingServiceAmount.set(
    receiptKey(pick.po),
    Math.max(0, r2(open - amount)),
  );
  planned.push({
    invoiceLineIndex: i,
    itemCode: result.itemCode ?? "",
    documentType: pick.po.documentType ?? "dDocument_Service",
    accountCode: pick.po.accountCode,
    quantity: itemDocument ? ln.quantity! : 1,
    unitPrice: itemDocument ? ln.rate : null,
    lineTotal: itemDocument ? null : amount,
    baseType: 22,
    baseEntry: pick.po.docEntry,
    baseLine: pick.po.lineNum,
    baseDocNum: pick.po.docNum,
    warehouse: null,
  });
}

/** Re-exported so callers can validate a decision before saving it. */
export function findOption(
  result: MatchResult,
  checkId: string,
  choice: string,
): { check: MatchCheck; option: CheckOption } | null {
  const check = result.checks.find((candidate) => candidate.id === checkId);
  if (!check) return null;
  const option = check.options?.find(
    (candidate) => candidate.choice === choice,
  );
  return option ? { check, option } : null;
}

export type { CheckEffect };
