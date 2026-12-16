"use client";

import { useEffect, useMemo, useState } from "react";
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
import { ChevronRight, Loader2, RefreshCw, Search, Trash2 } from "lucide-react";
import { CaseConfirmDialog } from "@/components/cases/CaseConfirmDialog";

import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { GrpoDraftBadge } from "@/components/sap/GrpoDraftBadge";
import type { SapInspectorLine, SapInspectorRecord } from "@/lib/sap-inspector";

const PAGE_SIZE = 10;
const sapTime = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata",
  day: "numeric",
  month: "short",
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
});
const AUTOMATIC_LABEL = {
  waiting: "Waiting for automatic analysis",
  case_exists: "Case already exists",
  missing_invoice_reference: "Invoice reference missing in SAP",
  unavailable: "Automatic status unavailable",
} satisfies Record<GrpoAutomaticStatus, string>;
const number = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 6 });
const money = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 2 });

const qty = (value: number | null) =>
  value === null ? "—" : number.format(value);

function unitOf(line: SapInspectorLine) {
  const unit = line.raw.UoMCode ?? line.raw.MeasureUnit;
  return typeof unit === "string" ? unit.trim() : "";
}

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

function matchesSearch(record: SapInspectorRecord, search: string) {
  if (!search) return true;
  const documentSearch = search.replace(/^0+(?=\d)/, "");
  if (record.docNumber === documentSearch || record.docEntry === documentSearch)
    return true;
  const refs = referencesOf(record);
  const truckSearch = search.replace(/[\s-]/g, "");
  if (
    truckSearch &&
    refs.truck.some((truck) => truck.toLowerCase().includes(truckSearch))
  )
    return true;
  return [
    record.vendorName,
    record.vendorCode,
    record.vendorReference,
    record.comments,
    ...refs.invoice,
    ...refs.eWayBill,
    ...refs.lorryReceipt,
  ].some((value) => value?.toLowerCase().includes(search));
}

const HEAD =
  "sticky top-0 z-10 bg-[#f3efe9] px-3 py-2.5 text-left text-xs font-semibold text-[#6b6157]";
const CELL = "px-3 py-2.5 align-top";

function Dash() {
  return <span className="text-[#b5aa9d]">—</span>;
}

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
      <table className="w-full max-w-xl text-sm">
        <thead className="text-xs text-[#81766b]">
          <tr>
            <th className="pb-1.5 pr-3 text-left font-medium">Item</th>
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
                <td className="py-1.5 pr-3">{itemName(line, index)}</td>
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

/** One GRPO: shared columns span its item rows, quantities stay per item. */
function GrpoRows({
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
  onImport: () => void;
  onRetry: () => void;
  onDelete: () => void;
}) {
  const [open, setOpen] = useState(false);
  const refs = referencesOf(record);
  const date = dateParts(record.date);
  const span = Math.max(record.lines.length, 1);
  const lines = record.lines.length ? record.lines : [null];
  return (
    <tbody className="border-t-2 border-[#e2dacf] first:border-t-0">
      {lines.map((line, index) => {
        const done = line !== null && line.openQuantity === 0;
        return (
          <tr
            key={index}
            className={`${index > 0 ? "border-t border-[#f0ebe3]" : ""} ${done ? "text-[#9a8f84]" : ""}`}
          >
            {index === 0 ? (
              <>
                <td
                  rowSpan={span}
                  className={`${CELL} border-r border-[#f0ebe3]`}
                >
                  <button
                    type="button"
                    aria-expanded={open}
                    aria-label={`${open ? "Hide" : "Show"} more about GRPO ${record.docNumber ?? ""}`}
                    onClick={() => setOpen((value) => !value)}
                    className="flex items-center gap-1 font-mono text-[15px] font-semibold text-[#6b3d20] hover:underline"
                  >
                    <ChevronRight
                      className={`h-4 w-4 transition-transform ${open ? "rotate-90" : ""}`}
                    />
                    {record.docNumber ?? "—"}
                  </button>
                  {date ? (
                    <div className="mt-0.5 pl-5 text-xs text-[#81766b]">
                      {date.label}
                      <span className="text-[#b5aa9d]"> · {date.age}</span>
                    </div>
                  ) : null}
                </td>
                <td rowSpan={span} className={`${CELL} max-w-[240px]`}>
                  <div className="break-words font-medium text-[#17130f]">
                    {record.vendorName ?? "—"}
                  </div>
                  {record.vendorCode ? (
                    <div className="font-mono text-xs text-[#81766b]">
                      {record.vendorCode}
                    </div>
                  ) : null}
                </td>
                <td rowSpan={span} className={`${CELL} font-mono`}>
                  {refs.invoice.length ? (
                    refs.invoice.join(", ")
                  ) : (
                    <span className="font-sans text-xs text-amber-700">
                      Not entered
                    </span>
                  )}
                </td>
                <td
                  rowSpan={span}
                  className={`${CELL} border-r border-[#f0ebe3] font-mono`}
                >
                  {refs.truck.length ? refs.truck.join(", ") : <Dash />}
                </td>
              </>
            ) : null}
            <td className={`${CELL} font-mono`}>
              {line?.linkedPoNumber ?? <Dash />}
            </td>
            <td className={`${CELL} max-w-[300px]`}>
              {line ? (
                <>
                  <div className="break-words">{itemName(line, index)}</div>
                  {line.itemCode && line.description ? (
                    <div className="font-mono text-xs text-[#9a8f84]">
                      {line.itemCode}
                    </div>
                  ) : null}
                </>
              ) : (
                <Dash />
              )}
            </td>
            <td className={`${CELL} text-right`}>
              {line ? <Quantity value={line.quantity} line={line} /> : <Dash />}
            </td>
            <td className={`${CELL} text-right`}>
              {line ? (
                <Quantity
                  value={line.openQuantity}
                  line={line}
                  strong={!done}
                />
              ) : (
                <Dash />
              )}
            </td>
            {index === 0 ? (
              <td rowSpan={span} className={`${CELL} min-w-[185px]`}>
                {upload ? (
                  <div className="space-y-2">
                    <GrpoDraftBadge draft={upload.sapDraft} />
                    <p className="text-xs text-[#81766b]">
                      {upload.deleted
                        ? "In Recycle Bin"
                        : upload.status === "processing"
                          ? "Analysis queued / running"
                          : automaticStatus === "waiting"
                            ? AUTOMATIC_LABEL.waiting
                            : upload.status}
                    </p>
                    <Link
                      className="font-medium text-[#6b3d20] underline"
                      href={
                        upload.deleted
                          ? "/recycle-bin"
                          : `/cases/${upload.caseId}`
                      }
                    >
                      {upload.deleted ? "Restore case" : "Open case"}
                    </Link>
                    {!upload.deleted &&
                    upload.sapDraft?.status === "not_created" ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-8 px-2 text-xs text-rose-700 hover:bg-rose-50 hover:text-rose-800"
                        disabled={busy || upload.status === "processing"}
                        title={
                          upload.status === "processing"
                            ? "Wait for analysis to finish before deleting."
                            : undefined
                        }
                        onClick={onDelete}
                      >
                        <Trash2 className="h-3.5 w-3.5" /> Delete case
                      </Button>
                    ) : null}
                    {!upload.deleted &&
                    automaticStatus !== "waiting" &&
                    ["draft", "failed"].includes(upload.status) ? (
                      <Button
                        disabled={busy}
                        onClick={onRetry}
                        variant="outline"
                        className="h-8 text-xs"
                      >
                        Start analysis
                      </Button>
                    ) : null}
                  </div>
                ) : existingDraft?.status === "created" ||
                  existingDraft?.status === "posted" ? (
                  <GrpoDraftBadge draft={existingDraft} existing />
                ) : automaticStatus || pdf?.status !== "available" ? (
                  <span className="inline-flex rounded-full bg-amber-50 px-2 py-1 text-xs font-medium text-amber-800">
                    {automaticStatus
                      ? AUTOMATIC_LABEL[automaticStatus]
                      : pdf?.status === "missing"
                        ? "No PDF attached"
                        : "PDF check unavailable"}
                  </span>
                ) : (
                  <Button
                    disabled={busy}
                    onClick={onImport}
                    variant="outline"
                    className="h-auto whitespace-normal py-2 text-xs"
                  >
                    {progress ?? "Download & analyze"}
                  </Button>
                )}
              </td>
            ) : null}
          </tr>
        );
      })}
      {open ? (
        <tr className="border-t border-[#f0ebe3] bg-[#fbfaf8]">
          <td colSpan={9} className="p-0">
            <MoreInfo record={record} />
          </td>
        </tr>
      ) : null}
    </tbody>
  );
}

function SkeletonRows() {
  return (
    <tbody>
      {[0, 1, 2, 3, 4].map((row) => (
        <tr key={row} className="border-t border-[#f0ebe3]">
          {[0, 1, 2, 3, 4, 5, 6, 7, 8].map((cell) => (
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
  const [tab, setTab] = useState<"no" | "yes">("no");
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
  const refreshReceipts = () => {
    setRequest({ force: true });
  };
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
  const changeTab = (next: "no" | "yes") => {
    setTab(next);
    setPage(0);
  };
  const importReceipt = async (entry: string) => {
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
  };
  const retryAnalysis = async (entry: string, caseId: string) => {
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
  };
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
  const stillOpen = useMemo(
    () =>
      displayed?.records.filter(
        (record) =>
          Boolean(displayed.uploads[String(record.docEntry)]) ===
            (tab === "yes") &&
          record.lines.some(
            (line) => isOpen(line) || line.openQuantity === null,
          ) &&
          matchesSearch(record, search),
      ) ?? [],
    [displayed, search, tab],
  );
  const pageCount = Math.ceil(stillOpen.length / PAGE_SIZE);
  const currentPage = Math.min(page, Math.max(0, pageCount - 1));
  const firstRow = currentPage * PAGE_SIZE;
  const visibleReceipts = useMemo(
    () => stillOpen.slice(firstRow, firstRow + PAGE_SIZE),
    [stillOpen, firstRow],
  );

  useEffect(() => {
    if (!visible || !data || tab !== "yes" || loading) return;
    const caseIds = new Set(
      visibleReceipts.flatMap((receipt) => {
        const upload = data.uploads[String(receipt.docEntry)];
        return upload?.status === "processing" ? [upload.caseId] : [];
      }),
    );
    if (!caseIds.size) return;

    let active = true;
    const poll = async () => {
      const results = await Promise.allSettled(
        [...caseIds].map(async (caseId) => {
          const { caseStatus } = await fetchCaseAnalysisStatus(caseId);
          return [caseId, caseStatus] as const;
        }),
      );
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
      clearTimeout(timer);
    };
  }, [data, tab, loading, visibleReceipts, visible]);

  return (
    <section className="mt-6">
      <div
        role="tablist"
        aria-label="GRPO upload status"
        className="mb-4 flex gap-2 border-b border-[#e2dacf] pb-3"
      >
        {(
          [
            ["yes", "Uploaded"],
            ["no", "Not uploaded"],
          ] as const
        ).map(([value, label]) => (
          <button
            type="button"
            role="tab"
            aria-selected={tab === value}
            key={value}
            onClick={() => changeTab(value)}
            className={`rounded-lg px-4 py-2 text-sm font-medium ${tab === value ? "bg-[#6b3d20] text-white" : "bg-white text-[#6b3d20]"}`}
          >
            {label}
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
            placeholder="Search supplier, invoice, truck or GRPO no."
            maxLength={100}
            value={text}
            onChange={(event) => {
              setText(event.target.value);
              setPage(0);
            }}
            className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-[#9a8f84]"
          />
        </label>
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

      <div className="mt-4 overflow-x-auto rounded-xl border border-[#e2dacf] bg-white">
        <table
          className="w-full min-w-[1000px] border-collapse text-sm"
          aria-busy={initialLoading && !visibleReceipts.length}
        >
          <thead>
            <tr>
              <th className={HEAD}>GRPO</th>
              <th className={HEAD}>Supplier</th>
              <th className={HEAD}>Invoice no.</th>
              <th className={`${HEAD} border-r border-[#e2dacf]`}>Truck</th>
              <th className={HEAD}>PO no.</th>
              <th className={HEAD}>Item</th>
              <th className={`${HEAD} text-right`}>Received</th>
              <th className={`${HEAD} text-right`}>Left to bill</th>
              <th className={HEAD}>Case / action</th>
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
                onImport={() => void importReceipt(String(record.docEntry))}
                onRetry={() => {
                  const upload = displayed?.uploads[String(record.docEntry)];
                  if (upload)
                    void retryAnalysis(String(record.docEntry), upload.caseId);
                }}
                onDelete={() => {
                  const upload = displayed?.uploads[String(record.docEntry)];
                  if (upload)
                    setPendingDelete({
                      entry: String(record.docEntry),
                      caseId: upload.caseId,
                      number: record.docNumber ?? String(record.docEntry),
                    });
                }}
              />
            ))
          )}
        </table>
      </div>

      {data && !stillOpen.length ? (
        <p className="mt-10 text-center text-sm text-[#81766b]">
          {search
            ? "Nothing found. Try another word."
            : "No unbilled receipts in this tab."}
        </p>
      ) : null}

      {displayed && stillOpen.length > 0 ? (
        <footer className="mt-5 flex flex-wrap items-center justify-between gap-3 text-sm text-[#81766b]">
          <span>
            {number.format(firstRow + 1)}–
            {number.format(firstRow + visibleReceipts.length)}
            {" of "}
            {number.format(stillOpen.length)} {initialLoading ? "loaded " : ""}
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
  );
}
