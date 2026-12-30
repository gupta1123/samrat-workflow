"use client";

import { usePageVisible } from "@/lib/use-page-visible";

import { memo, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type {
  GrpoAutomaticStatus,
  GrpoPdfAvailability,
  GrpoSapDraftState,
  GrpoUploadState,
} from "@/lib/grpo-import";
import {
  GrpoAnalysisStartError,
  ReceiptAccessError,
  loadOpenReceipts,
  type OpenReceiptSnapshot,
  importGrpoAndAnalyze,
  invalidateOpenReceiptCache,
  recycleImportedGrpo,
} from "@/lib/grpo-import-client";
import {
  enqueueCaseAnalysis,
  fetchCaseAnalysisStatus,
} from "@/lib/case-persistence";
import {
  Ellipsis,
  ChevronRight,
  Loader2,
  RefreshCw,
  Search,
  Trash2,
} from "lucide-react";
import { CaseConfirmDialog } from "@/components/cases/CaseConfirmDialog";

import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  CaseQuickView,
  QuickViewProvider,
} from "@/components/cases/CaseQuickView";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  filters,
  receiptStatus,
  unitOf,
  outstanding,
  type ReceiptFilter,
} from "@/lib/receipt-summary";
import type { SapInspectorLine, SapInspectorRecord } from "@/lib/sap-inspector";

const PAGE_SIZE = 25;
const sapTime = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata",
  day: "numeric",
  month: "short",
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
});
const tones = {
  all: "text-stone-700 bg-stone-100",
  ready: "text-emerald-800 bg-emerald-50",
  review: "text-amber-900 bg-amber-50",
  working: "text-blue-800 bg-blue-50",
  waiting: "text-rose-800 bg-rose-50",
  done: "text-slate-700 bg-slate-100",
};
const number = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 6 });
const money = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 2 });

const qty = (value: number | null) =>
  value === null ? "—" : number.format(value);

function itemName(line: SapInspectorLine, index: number) {
  return line.description || line.itemCode || `Item ${index + 1}`;
}

function isOpen(line: SapInspectorLine) {
  return (line.openQuantity ?? 0) > 0;
}

function uniq(values: Array<string | null | undefined>) {
  return [...new Set(values.filter((value): value is string => !!value))];
}

function dateParts(value: string | null) {
  const day = value?.slice(0, 10);
  const parsed = day ? new Date(`${day}T00:00:00`) : null;
  if (!parsed || Number.isNaN(parsed.getTime())) return null;
  const days = Math.max(
    0,
    Math.floor((Date.now() - parsed.getTime()) / 86_400_000),
  );
  return {
    label: parsed.toLocaleDateString("en-IN", {
      day: "numeric",
      month: "short",
      year: "numeric",
    }),
    age: days === 0 ? "today" : days === 1 ? "1 day ago" : `${days} days ago`,
  };
}

/** Everything a person looks for on a receipt, gathered from header and lines. */
function referencesOf(record: SapInspectorRecord) {
  const refs = record.lines.map((line) => line.matchReferences);
  const all = (key: "invoice" | "eWayBill" | "lorryReceipt" | "vehicle") =>
    uniq([record.matchReferences?.[key], ...refs.map((ref) => ref?.[key])]);
  return {
    po: uniq(record.lines.map((line) => line.linkedPoNumber)),
    invoice: all("invoice"),
    truck: all("vehicle"),
    eWayBill: all("eWayBill"),
    lorryReceipt: all("lorryReceipt"),
  };
}

// Index only receipts that are searched. Refresh returns new record objects,
// so changed SAP data never reuses terms from the previous response.
const searchIndex = new WeakMap<
  SapInspectorRecord,
  { trucks: string[]; terms: string[] }
>();
function matchesSearch(
  record: SapInspectorRecord,
  search: string,
  documentSearch: string,
  truckSearch: string,
) {
  if (
    !search ||
    record.docNumber === documentSearch ||
    record.docEntry === documentSearch
  )
    return true;
  let index = searchIndex.get(record);
  if (!index) {
    const refs = referencesOf(record);
    index = {
      trucks: refs.truck.map((value) => value.toLowerCase()),
      terms: [
        record.vendorName,
        record.vendorCode,
        record.vendorReference,
        record.comments,
        ...refs.po,
        ...(record.poReferences ?? []),
        ...record.lines.flatMap((l) => [l.itemCode, l.description]),
        ...refs.invoice,
        ...refs.eWayBill,
        ...refs.lorryReceipt,
      ].map((value) => value?.toLowerCase() ?? ""),
    };
    searchIndex.set(record, index);
  }
  return (
    (!!truckSearch &&
      index.trucks.some((truck) => truck.includes(truckSearch))) ||
    index.terms.some((value) => value.includes(search))
  );
}

const HEAD =
  "sticky top-0 z-10 bg-[#f3efe9] px-3 py-2.5 text-left text-xs font-semibold text-[#6b6157]";
const CELL = "px-3 py-2.5 align-middle";

function Quantity({
  value,
  line,
  strong = false,
}: {
  value: number | null;
  line: SapInspectorLine;
  strong?: boolean;
}) {
  if (value === null)
    return <span className="text-xs text-[#9a8f84]">Not returned</span>;
  const unit = unitOf(line);
  return (
    <span
      className={`tabular-nums ${strong ? "text-[15px] font-semibold text-[#17130f]" : ""}`}
    >
      {qty(value)}
      {unit ? (
        <span className="ml-1 text-xs font-normal text-[#81766b]">{unit}</span>
      ) : null}
    </span>
  );
}

function MoreInfo({ record }: { record: SapInspectorRecord }) {
  const refs = referencesOf(record);
  const facts: Array<[string, string]> = [
    ["E-way bill", refs.eWayBill.join(", ")],
    ["LR no.", refs.lorryReceipt.join(", ")],
    ["Warehouse", uniq(record.lines.map((line) => line.warehouse)).join(", ")],
    ["SAP entry", record.docEntry ?? ""],
    ["Note", record.comments ?? ""],
  ].filter(([, value]) => value) as Array<[string, string]>;
  return (
    <div className="space-y-4 px-3 py-4">
      <table className="w-full text-sm">
        <thead className="text-xs text-[#81766b]">
          <tr>
            <th className="pb-1.5 pr-3 text-left font-medium">Item</th>
            <th className="text-left">PO no.</th>
            <th className="text-right pr-3">Received</th>
            <th className="text-right pr-3">Left to bill</th>
            <th className="pb-1.5 pr-3 text-right font-medium">GRPO rate</th>
            <th className="pb-1.5 text-right font-medium">PO rate</th>
          </tr>
        </thead>
        <tbody>
          {record.lines.map((line, index) => {
            const currency =
              typeof line.raw.Currency === "string" ? line.raw.Currency : "";
            const rate = (value: number | null | undefined) =>
              value == null
                ? "—"
                : [currency, money.format(value)].join(" ").trim();
            return (
              <tr key={index} className="border-t border-[#ece6de]">
                <td className="py-1.5 pr-3">
                  {itemName(line, index)}{" "}
                  <span className="text-xs text-stone-500">
                    {line.itemCode}
                  </span>
                </td>
                <td>{line.linkedPoNumber ?? "—"}</td>
                <td className="text-right pr-3">
                  <Quantity value={line.quantity} line={line} />
                </td>
                <td className="text-right pr-3">
                  <Quantity value={line.openQuantity} line={line} strong />
                </td>
                <td className="py-1.5 pr-3 text-right tabular-nums">
                  {rate(line.price)}
                </td>
                <td className="py-1.5 text-right tabular-nums">
                  {line.linkedPoPrice == null
                    ? "—"
                    : money.format(line.linkedPoPrice)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {facts.length ? (
        <dl className="grid gap-x-8 gap-y-2 text-sm sm:grid-cols-2 lg:grid-cols-3">
          {facts.map(([label, value]) => (
            <div key={label} className="min-w-0">
              <dt className="text-xs text-[#81766b]">{label}</dt>
              <dd className="break-words font-mono text-[#2b231d]">{value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      <details className="text-xs text-[#81766b]">
        <summary className="cursor-pointer select-none">Show SAP data</summary>
        <pre className="mt-2 max-h-80 overflow-auto rounded-lg bg-[#201c19] p-3 font-mono text-[11px] leading-4 text-[#eee7dc]">
          {JSON.stringify(record.raw, null, 2)}
        </pre>
      </details>
    </div>
  );
}

const GrpoRows = memo(function GrpoRows({
  record,
  upload,
  pdf,
  existingDraft,
  automaticStatus,
  busy,
  progress,
  onImport,
  onRetry,
  onDelete,
}: {
  record: SapInspectorRecord;
  upload?: GrpoUploadState;
  pdf?: GrpoPdfAvailability;
  existingDraft?: GrpoSapDraftState;
  automaticStatus?: GrpoAutomaticStatus;
  busy: boolean;
  progress: string | null;
  onImport: (entry: string) => void;
  onRetry: (entry: string, caseId: string) => void;
  onDelete: (selection: {
    entry: string;
    caseId: string;
    number: string;
  }) => void;
}) {
  const [open, setOpen] = useState(false);
  const refs = referencesOf(record);
  const date = dateParts(record.date);
  const status = receiptStatus(upload, existingDraft, automaticStatus, pdf);
  const total = outstanding(record.lines);
  const invoice = refs.invoice.join(", ") || record.vendorReference || "—";
  const more = "mt-0.5 text-xs text-stone-600";
  const retry =
    upload &&
    automaticStatus !== "waiting" &&
    ["draft", "failed"].includes(upload.status);
  const canDelete =
    upload?.sapDraft?.status === "not_created" && status.group !== "done";
  const reviewable =
    upload && ["completed", "accepted", "rejected"].includes(upload.status);
  return (
    <tbody className="border-t border-[#e9e3da]">
      <tr className={open ? "bg-[#faf6ee]" : "hover:bg-[#fcfaf6]"}>
        <td className={CELL}>
          <button
            type="button"
            aria-expanded={open}
            aria-label={`${open ? "Hide" : "Show"} items for GRPO ${record.docNumber}`}
            onClick={() => setOpen(!open)}
            className="flex items-center gap-1 font-semibold text-[#6b3d20] hover:underline"
          >
            <ChevronRight className={`size-4 ${open ? "rotate-90" : ""}`} />
            {record.docNumber ?? "—"}
          </button>
          <div className={more + " pl-5 whitespace-nowrap"} title={date?.label}>
            {date?.label ?? "—"}
          </div>
        </td>
        <td className={CELL + " max-w-[240px]"}>
          <div className="font-medium break-words">
            {record.vendorName ?? "—"}
          </div>
          <div className={more}>{record.vendorCode}</div>
        </td>
        <td className={CELL + " max-w-[190px] break-words"}>
          {invoice}
          <div className={more}>{refs.truck.join(", ") || "—"}</div>
        </td>
        <td className={CELL + " max-w-[175px] break-words"}>
          {refs.po.join(", ") || record.poReferences?.join(", ") || "—"}
          <div className={more}>
            {record.lines.length === 1
              ? record.lines[0].itemCode || "1 item"
              : record.lines.length + " items"}
          </div>
        </td>
        <td className={CELL + " text-right font-semibold tabular-nums"}>
          {total ? (
            <>
              {qty(total.value)}{" "}
              <span className="text-xs font-normal">{total.unit}</span>
            </>
          ) : (
            <button
              className="text-xs underline"
              onClick={() => setOpen(!open)}
            >
              {open ? "Hide items" : "See items"}
            </button>
          )}
        </td>
        <td className={CELL + " text-right whitespace-nowrap tabular-nums"}>
          {upload?.match?.amount != null
            ? (upload.match.currency === "INR"
                ? "₹"
                : upload.match.currency
                  ? upload.match.currency + " "
                  : "") + money.format(upload.match.amount)
            : "—"}
        </td>
        <td className={CELL}>
          <span
            className={`inline-flex rounded-md px-2 py-1 text-xs font-medium ${tones[status.group]}`}
          >
            {status.label}
          </span>
          <div className={more + " pl-1"}>{date?.age}</div>
        </td>
        <td className={CELL}>
          <div className="flex items-center justify-end gap-1 whitespace-nowrap text-xs font-medium text-[#6b3d20]">
            {upload ? (
              upload.deleted ? (
                <Link href="/recycle-bin">Restore case</Link>
              ) : (
                <>
                  {reviewable ? (
                    <CaseQuickView caseId={upload.caseId} />
                  ) : retry ? (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      onClick={() =>
                        onRetry(String(record.docEntry), upload.caseId)
                      }
                    >
                      {upload.status === "failed"
                        ? "Retry analysis"
                        : "Start analysis"}
                    </Button>
                  ) : (
                    <Link prefetch={false} href={`/cases/${upload.caseId}`}>
                      Open case
                    </Link>
                  )}
                  <Popover>
                    <PopoverTrigger
                      aria-label={`More actions for GRPO ${record.docNumber}`}
                      className="p-2 rounded-md hover:bg-stone-100"
                    >
                      <Ellipsis className="size-4" />
                    </PopoverTrigger>
                    <PopoverContent align="end" className="w-44 p-1 text-sm">
                      <Link
                        className="block p-2 hover:bg-stone-50"
                        prefetch={false}
                        href={`/cases/${upload.caseId}`}
                      >
                        Open case
                      </Link>
                      {canDelete && (
                        <Button
                          variant="ghost"
                          className="justify-start text-rose-700 w-full px-2"
                          disabled={busy || upload.status === "processing"}
                          onClick={() =>
                            onDelete({
                              entry: String(record.docEntry),
                              caseId: upload.caseId,
                              number:
                                record.docNumber ?? String(record.docEntry),
                            })
                          }
                        >
                          <Trash2 className="size-4" />
                          Delete case
                        </Button>
                      )}
                    </PopoverContent>
                  </Popover>
                </>
              )
            ) : status.group !== "done" &&
              !automaticStatus &&
              pdf?.status === "available" ? (
              <Button
                disabled={busy}
                variant="outline"
                size="sm"
                onClick={() => onImport(String(record.docEntry))}
              >
                {progress ?? "Download & analyze"}
              </Button>
            ) : (
              <span className="text-stone-500">—</span>
            )}
          </div>
        </td>
      </tr>
      {open && (
        <tr className="bg-[#fbfaf8]">
          <td colSpan={8}>
            <MoreInfo record={record} />
          </td>
        </tr>
      )}
    </tbody>
  );
});

function SkeletonRows() {
  return (
    <tbody>
      {[0, 1, 2, 3, 4].map((row) => (
        <tr key={row} className="border-t border-[#f0ebe3]">
          {[0, 1, 2, 3, 4, 5, 6, 7].map((cell) => (
            <td key={cell} className={CELL}>
              <Skeleton className="h-4 w-full max-w-[120px]" />
            </td>
          ))}
        </tr>
      ))}
    </tbody>
  );
}

export function OpenGrpoList({ visible = true }: { visible?: boolean }) {
  const router = useRouter();
  const [text, setText] = useState("");
  const [page, setPage] = useState(0);
  const [request, setRequest] = useState({ force: false });
  const [data, setData] = useState<OpenReceiptSnapshot | null>(null);
  const [partial, setPartial] = useState<OpenReceiptSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadedCount, setLoadedCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<"no" | "yes" | "all">("all");
  const [group, setGroup] = useState<ReceiptFilter>("all");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [busyEntry, setBusyEntry] = useState<string | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionCase, setActionCase] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{
    entry: string;
    caseId: string;
    number: string;
  } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const refreshReceipts = useCallback(() => {
    setRequest({ force: true });
  }, []);
  const deleteReceiptCase = async () => {
    if (!pendingDelete || deleting || busyEntry) return;
    setDeleting(true);
    setBusyEntry(pendingDelete.entry);
    setActionError(null);
    try {
      await recycleImportedGrpo(pendingDelete.entry, pendingDelete.caseId);
      invalidateOpenReceiptCache();
      setData(null);
      setPendingDelete(null);
      setActionCase(null);
      changeTab("no");
      refreshReceipts();
    } catch (error) {
      setPendingDelete(null);
      setActionError(
        error instanceof Error ? error.message : "Could not delete the case.",
      );
      refreshReceipts();
    } finally {
      setDeleting(false);
      setBusyEntry(null);
    }
  };
  const changeTab = useCallback((next: typeof tab) => {
    setTab(next);
    setGroup("all");
    setPage(0);
  }, []);
  const importReceipt = useCallback(
    async (entry: string) => {
      if (busyEntry) return;
      setBusyEntry(entry);
      setActionError(null);
      setActionCase(null);
      try {
        const result = await importGrpoAndAnalyze(entry, setProgress);
        invalidateOpenReceiptCache();
        router.replace(`/cases/${result.caseId}`);
      } catch (error) {
        setActionError(
          error instanceof Error ? error.message : "SAP import failed.",
        );
        if (error instanceof GrpoAnalysisStartError) {
          invalidateOpenReceiptCache();
          setData(null);
          setActionCase(error.caseId);
          changeTab("yes");
          refreshReceipts();
        }
      } finally {
        setBusyEntry(null);
        setProgress(null);
      }
    },
    [busyEntry, router, changeTab, refreshReceipts],
  );
  const retryAnalysis = useCallback(
    async (entry: string, caseId: string) => {
      if (busyEntry) return;
      setBusyEntry(entry);
      setActionError(null);
      try {
        await enqueueCaseAnalysis(caseId, {});
        invalidateOpenReceiptCache();
        router.replace(`/cases/${caseId}`);
      } catch (error) {
        setActionError(
          error instanceof Error ? error.message : "Analysis could not start.",
        );
      } finally {
        setBusyEntry(null);
      }
    },
    [busyEntry, router],
  );
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setError(null);
    setLoading(true);
    setLoadedCount(0);
    setPartial(null);
    const accept = (snapshot: OpenReceiptSnapshot) => {
      if (signal.aborted) return;
      // Another server instance may still have an older SAP snapshot.
      setData((current) =>
        current?.fetchedAt &&
        snapshot.fetchedAt &&
        Date.parse(current.fetchedAt) > Date.parse(snapshot.fetchedAt)
          ? current
          : snapshot,
      );
    };
    void loadOpenReceipts(
      signal,
      request.force,
      accept,
      setLoadedCount,
      setPartial,
    )
      .then(accept)
      .catch((failure) => {
        if (!signal.aborted && failure instanceof ReceiptAccessError)
          setData(null);
        if (!signal.aborted)
          setError(
            "We couldn’t load your receipts right now. Please try again later.",
          );
      })
      .finally(() => {
        if (!signal.aborted) {
          setPartial(null);
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [request]);

  // Follow the server's two-minute background updates only while viewing receipts.
  useEffect(() => {
    if (!visible || loading || busyEntry || pendingDelete || !data) return;
    const update = () => {
      if (document.visibilityState === "visible") setRequest({ force: false });
    };
    const timer = window.setInterval(update, 120_000);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [visible, loading, busyEntry, pendingDelete, data]);

  const displayed = data ?? partial;
  const initialLoading = loading && !data;
  const search = text.trim().toLowerCase();
  const { stillOpen, counts } = useMemo(() => {
    const documentSearch = search.replace(/^0+(?=\d)/, "");
    const truckSearch = search.replace(/[\s-]/g, "");
    const counts = {
      all: 0,
      ready: 0,
      review: 0,
      working: 0,
      waiting: 0,
      done: 0,
    };
    const stillOpen =
      displayed?.records.filter((record) => {
        const key = String(record.docEntry);
        const upload = displayed.uploads[key];
        const day = record.date?.slice(0, 10);
        if (
          (tab !== "all" && Boolean(upload) !== (tab === "yes")) ||
          (from && (!day || day < from)) ||
          (to && (!day || day > to)) ||
          !record.lines.some(
            (line) => isOpen(line) || line.openQuantity === null,
          ) ||
          !matchesSearch(record, search, documentSearch, truckSearch)
        )
          return false;
        const status = receiptStatus(
          upload,
          displayed.drafts?.[key],
          displayed.automaticStatuses?.[key],
          displayed.pdfs?.[key],
        );
        counts.all++;
        counts[status.group]++;
        return group === "all" || status.group === group;
      }) ?? [];
    return { stillOpen, counts };
  }, [displayed, tab, from, to, search, group]);
  const pageCount = Math.ceil(stillOpen.length / PAGE_SIZE);
  const currentPage = Math.min(page, Math.max(0, pageCount - 1));
  const firstRow = currentPage * PAGE_SIZE;
  const visibleReceipts = useMemo(
    () => stillOpen.slice(firstRow, firstRow + PAGE_SIZE),
    [stillOpen, firstRow],
  );

  const pageVisible = usePageVisible();
  useEffect(() => {
    if (!pageVisible || !visible || !data || tab === "no" || loading) return;
    const caseIds = new Set(
      visibleReceipts.flatMap((receipt) => {
        const upload = data.uploads[String(receipt.docEntry)];
        return upload?.status === "processing" ? [upload.caseId] : [];
      }),
    );
    if (!caseIds.size) return;

    let active = true;
    const controller = new AbortController();
    const poll = async () => {
      // Limit simultaneous status checks even when a whole page is processing.
      const ids = [...caseIds];
      const results = [];
      for (let i = 0; active && i < ids.length; i += 4) {
        const batch = await Promise.allSettled(
          ids.slice(i, i + 4).map(async (caseId) => {
            const { caseStatus } = await fetchCaseAnalysisStatus(caseId, controller.signal);
            return [caseId, caseStatus] as const;
          }),
        );
        results.push(...batch);
      }
      if (!active) return;
      const changed = new Map(
        results.flatMap((result) =>
          result.status === "fulfilled" && result.value[1] !== "processing"
            ? [result.value]
            : [],
        ),
      );
      if (!changed.size) {
        timer = setTimeout(poll, 15000);
        return;
      }
      setData((current) => {
        if (current !== data) return current;
        const uploads = { ...data.uploads };
        for (const [entry, upload] of Object.entries(uploads)) {
          const status = changed.get(upload.caseId);
          if (status && upload.status === "processing")
            uploads[entry] = { ...upload, status };
        }
        return { ...data, uploads };
      });
    };
    let timer = setTimeout(poll, 15000);
    return () => {
      active = false;
      controller.abort();
      clearTimeout(timer);
    };
  }, [data, tab, loading, visibleReceipts, visible, pageVisible]);

  const quickItems = useMemo(
    () =>
      stillOpen.flatMap((record) => {
        const upload = displayed?.uploads[String(record.docEntry)];
        return upload &&
          !upload.deleted &&
          ["completed", "accepted", "rejected"].includes(upload.status)
          ? [
              {
                id: upload.caseId,
                title: record.vendorName || "Supplier",
                reference: "GRPO " + record.docNumber,
                status: upload.status,
                drafted:
                  !!upload.sapDraft && upload.sapDraft.status !== "not_created",
              },
            ]
          : [];
      }),
    [displayed, stillOpen],
  );

  return (
    <QuickViewProvider
      items={quickItems}
      onChanged={() => {
        invalidateOpenReceiptCache();
        setRequest({ force: false });
      }}
    >
      <section className="mt-4">
        <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-6 gap-2 mb-3">
          {(Object.keys(filters) as ReceiptFilter[]).map((key) => (
            <button
              key={key}
              type="button"
              aria-pressed={group === key}
              onClick={() => {
                setGroup(key);
                setPage(0);
              }}
              className={`flex items-center justify-between gap-1 rounded-xl border px-3 py-3 text-left text-sm font-medium ${group === key ? "bg-[#452817] border-[#452817] text-white" : "bg-white border-[#ded5c9] hover:border-[#865f44]"}`}
            >
              {filters[key]}
              <span
                className={`rounded-md px-2 py-0.5 tabular-nums font-semibold ${group === key ? "bg-white/15" : tones[key]}`}
              >
                {displayed ? counts[key] : "—"}
              </span>
            </button>
          ))}
        </div>
        {actionError ? (
          <p
            role="alert"
            className="mb-3 rounded-lg bg-rose-50 p-3 text-sm text-rose-800"
          >
            {actionError}
          </p>
        ) : null}
        {actionCase ? (
          <p role="status" className="mb-3 text-sm">
            <Link
              className="text-[#6b3d20] underline"
              href={`/cases/${actionCase}`}
            >
              Open the saved case
            </Link>
          </p>
        ) : null}
        {busyEntry ? (
          <p role="status" className="mb-3 text-sm">
            {deleting
              ? "Moving case to Recycle Bin…"
              : `${progress ?? "Starting analysis…"} Keep this page open until the case is saved.`}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex h-11 min-w-0 flex-[1_1_280px] items-center gap-2 rounded-xl border border-[#ddd4c8] bg-white px-3.5 focus-within:border-[#b9a78f] focus-within:ring-4 focus-within:ring-[#6b3d20]/10">
            <Search className="h-4 w-4 shrink-0 text-[#9a8f84]" />
            <input
              aria-label="Search unbilled receipts"
              placeholder="Supplier, invoice, truck, GRPO, PO or item"
              maxLength={100}
              value={text}
              onChange={(event) => {
                setText(event.target.value);
                setPage(0);
              }}
              className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-[#9a8f84]"
            />
          </label>
          <select
            aria-label="Upload status"
            className="border rounded-lg bg-white text-sm h-10 px-2"
            value={tab}
            onChange={(e) => changeTab(e.target.value as typeof tab)}
          >
            <option value="all">All uploads</option>
            <option value="yes">Uploaded</option>
            <option value="no">Not uploaded</option>
          </select>
          <div className="flex items-center gap-1 text-xs text-stone-600">
            <input
              type="date"
              className="rounded-lg border bg-white p-2 h-10"
              aria-label="Receipt date from"
              max={to}
              value={from}
              onChange={(e) => {
                setFrom(e.target.value);
                setPage(0);
              }}
            />
            to
            <input
              type="date"
              className="rounded-lg border bg-white p-2 h-10"
              aria-label="Receipt date to"
              min={from}
              value={to}
              onChange={(e) => {
                setTo(e.target.value);
                setPage(0);
              }}
            />
          </div>
          {(text || from || to || tab !== "all" || group !== "all") && (
            <button
              className="text-xs underline"
              onClick={() => {
                setText("");
                setFrom("");
                setTo("");
                changeTab("all");
              }}
            >
              Reset
            </button>
          )}
          <div
            role="status"
            className="flex flex-wrap items-center gap-2 text-xs text-[#71675e]"
          >
            {data?.fetchedAt && (
              <time dateTime={data.fetchedAt}>
                Last updated {sapTime.format(new Date(data.fetchedAt))} IST
              </time>
            )}
            {loading && data && (
              <span className="font-medium text-[#6b3d20]">
                Updating receipts…
              </span>
            )}
          </div>
          <Button
            variant="outline"
            className="h-11 rounded-xl border-[#ddd4c8] bg-white px-4 text-sm"
            disabled={loading || !!busyEntry}
            onClick={refreshReceipts}
          >
            {loading ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <RefreshCw className="h-4 w-4" />
            )}
            Refresh
          </Button>
        </div>

        {initialLoading && loadedCount > 0 ? (
          <p role="status" className="mt-3 text-sm text-[#81766b]">
            Loading receipts from SAP… {number.format(loadedCount)} received
          </p>
        ) : null}

        {error ? (
          <div
            role="alert"
            className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800"
          >
            <span>
              {data
                ? "We couldn’t update your receipts. You’re seeing the last saved list."
                : error}
            </span>
            <Button
              variant="outline"
              className="h-9 bg-white"
              onClick={refreshReceipts}
            >
              Try again
            </Button>
          </div>
        ) : null}

        <div className="mt-3 max-h-[65vh] overflow-auto rounded-xl border border-[#e2dacf] bg-white">
          <table
            className="w-full min-w-[1000px] border-collapse text-sm"
            aria-busy={initialLoading && !visibleReceipts.length}
          >
            <thead>
              <tr>
                <th className={HEAD}>GRPO</th>
                <th className={HEAD}>Supplier</th>
                <th className={HEAD}>Invoice / Truck</th>
                <th className={HEAD}>PO / Items</th>
                <th className={HEAD + " text-right"}>Left to bill</th>
                <th className={HEAD + " text-right"}>Invoice total</th>
                <th className={HEAD}>Status / Age</th>
                <th className={HEAD + " text-right"}>Action</th>
              </tr>
            </thead>
            {initialLoading && !visibleReceipts.length ? (
              <SkeletonRows />
            ) : (
              visibleReceipts.map((record) => (
                <GrpoRows
                  key={record.id}
                  record={record}
                  upload={displayed?.uploads[String(record.docEntry)]}
                  pdf={displayed?.pdfs?.[String(record.docEntry)]}
                  existingDraft={displayed?.drafts?.[String(record.docEntry)]}
                  automaticStatus={
                    displayed?.automaticStatuses?.[String(record.docEntry)]
                  }
                  busy={busyEntry !== null || loading || !!error}
                  progress={busyEntry === record.docEntry ? progress : null}
                  onImport={importReceipt}
                  onRetry={retryAnalysis}
                  onDelete={setPendingDelete}
                />
              ))
            )}
          </table>
        </div>

        {data && !stillOpen.length ? (
          <p className="mt-10 text-center text-sm text-[#81766b]">
            {search
              ? "Nothing found. Try another word."
              : "No receipts match these filters."}
          </p>
        ) : null}

        {displayed && stillOpen.length > 0 ? (
          <footer className="mt-5 flex flex-wrap items-center justify-between gap-3 text-sm text-[#81766b]">
            <span>
              {number.format(firstRow + 1)}–
              {number.format(firstRow + visibleReceipts.length)}
              {" of "}
              {number.format(stillOpen.length)}{" "}
              {initialLoading ? "loaded " : ""}
              {stillOpen.length === 1 ? "receipt" : "receipts"}
            </span>
            <nav
              aria-label="Receipt pagination"
              className="flex flex-wrap items-center gap-1.5"
            >
              <Button
                variant="outline"
                className="h-9 bg-white"
                disabled={currentPage === 0 || initialLoading}
                onClick={() => setPage(currentPage - 1)}
              >
                Previous
              </Button>
              {Array.from({ length: pageCount }, (_, index) => {
                const visible =
                  index === 0 ||
                  index === pageCount - 1 ||
                  Math.abs(index - currentPage) <= 2;
                if (!visible)
                  return index === 1 || index === pageCount - 2 ? (
                    <span key={index} className="px-1">
                      …
                    </span>
                  ) : null;
                return (
                  <Button
                    key={index}
                    variant="outline"
                    aria-label={`Page ${index + 1}`}
                    aria-current={index === currentPage ? "page" : undefined}
                    disabled={initialLoading}
                    onClick={() => setPage(index)}
                    className={`h-9 min-w-9 px-2 ${index === currentPage ? "border-[#6b3d20] bg-[#6b3d20] text-white hover:bg-[#6b3d20] hover:text-white" : "bg-white"}`}
                  >
                    {index + 1}
                  </Button>
                );
              })}
              <Button
                variant="outline"
                className="h-9 bg-white"
                disabled={currentPage + 1 >= pageCount || initialLoading}
                onClick={() => setPage(currentPage + 1)}
              >
                Next
              </Button>
            </nav>
          </footer>
        ) : null}
        <CaseConfirmDialog
          open={Boolean(pendingDelete)}
          onOpenChange={(open) => {
            if (!open && !deleting) setPendingDelete(null);
          }}
          title="Delete this case?"
          description={
            pendingDelete
              ? `The case for receipt ${pendingDelete.number} will be moved to Recycle Bin. You can restore it there.`
              : ""
          }
          confirmLabel="Move to Recycle Bin"
          loading={deleting}
          onConfirm={deleteReceiptCase}
        />
      </section>
    </QuickViewProvider>
  );
}
