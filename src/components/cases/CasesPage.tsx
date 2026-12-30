"use client";

import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Filter,
  FolderOpen,
  Plus,
  Search,
  Trash2,
} from "lucide-react";
import Link from "next/link";
import { CaseQuickView, QuickViewProvider } from "./CaseQuickView";
import { useRouter } from "next/navigation";
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { CaseConfirmDialog } from "@/components/cases/CaseConfirmDialog";
import { AppShell } from "@/components/dashboard/AppShell";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { recycleCase, type SavedCaseRecord } from "@/lib/case-persistence";
import {
  createCaseListLoader,
  getCaseListCacheKey,
  type ApprovalFilter,
  type CachedCaseList,
  type ReconciliationFilter,
  type CaseListQuery,
} from "@/lib/case-list";

type LoadState = "loading" | "ready" | "error";

const PAGE_SIZE_OPTIONS = [10, 25, 50];

const APPROVAL_OPTIONS: { value: ApprovalFilter; label: string }[] = [
  { value: "all", label: "All Approval States" },
  { value: "in_review", label: "Pending approval" },
  { value: "completed", label: "Approved" },
  { value: "failed", label: "Rejected / failed" },
  { value: "pending", label: "Draft" },
];

const RECONCILIATION_OPTIONS: { value: ReconciliationFilter; label: string }[] =
  [
    { value: "all", label: "All Reconciliation" },
    { value: "issues", label: "Has issues" },
    { value: "clean", label: "No issues" },
  ];

const caseListLoader = createCaseListLoader();

function formatDate(value: string) {
  return new Date(value).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function getApprovalPill(item: SavedCaseRecord) {
  switch (item.status) {
    case "accepted":
      return {
        label: "Approved",
        className: "border-emerald-200 bg-emerald-50 text-emerald-800",
        dot: "bg-emerald-600",
      };
    case "completed":
      return {
        label: "Pending approval",
        className: "border-amber-200 bg-amber-50 text-amber-800",
        dot: "bg-amber-600",
      };
    case "rejected":
      return {
        label: "Rejected",
        className: "border-rose-200 bg-rose-50 text-rose-800",
        dot: "bg-rose-600",
      };
    case "failed":
      return {
        label: "Failed",
        className: "border-rose-200 bg-rose-50 text-rose-800",
        dot: "bg-rose-600",
      };
    case "processing":
      return {
        label: "Processing",
        className: "border-violet-200 bg-violet-50 text-violet-800",
        dot: "bg-violet-600",
      };
    default:
      return {
        label: "Draft",
        className: "border-slate-200 bg-slate-50 text-slate-700",
        dot: "bg-slate-500",
      };
  }
}

function ApprovalPill({ item }: { item: SavedCaseRecord }) {
  const pill = getApprovalPill(item);
  return (
    <span
      className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[13px] font-medium ${pill.className}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${pill.dot}`} />
      {pill.label}
    </span>
  );
}

function getReconciliationText(item: SavedCaseRecord) {
  if (item.status === "draft")
    return { label: "Not checked", className: "text-slate-500" };
  if (item.status === "processing")
    return { label: "Checking…", className: "text-violet-700" };
  if (item.status === "failed")
    return { label: "No result", className: "text-rose-700" };
  if (item.mismatchCount > 0)
    return {
      label: `${item.mismatchCount} issue${item.mismatchCount === 1 ? "" : "s"}`,
      className: "font-semibold text-[#8b1d1d]",
    };
  return { label: "No issues", className: "text-emerald-700" };
}

function ReconciliationText({ item }: { item: SavedCaseRecord }) {
  const text = getReconciliationText(item);
  return (
    <span className={`whitespace-nowrap text-sm ${text.className}`}>
      {text.label}
    </span>
  );
}

function getCompanyName(item: SavedCaseRecord) {
  return (
    item.receiverName || item.buyerName || item.category || "Receiver pending"
  );
}

function toReadableCaseText(value: string) {
  return value
    .split(/(\/)/)
    .map((part) => {
      if (part === "/") return part;
      return part
        .split(/(\s+)/)
        .map((word) => {
          if (!word.trim()) return word;
          if (/[0-9]/.test(word)) return word;
          if (word.length <= 3 && word === word.toUpperCase()) return word;
          return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
        })
        .join("");
    })
    .join("")
    .replace(/\s+packet$/i, " packet");
}

function getCustomerName(item: SavedCaseRecord) {
  if (item.receiverName || item.buyerName)
    return toReadableCaseText(getCompanyName(item));
  return toReadableCaseText(item.displayName);
}

function getInvoiceLabel(item: SavedCaseRecord) {
  return (
    item.invoiceNumber || item.poNumber || item.displayInvoiceNumber || "—"
  );
}

function FilterSelect<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
  label: string;
}) {
  return (
    <label className="relative flex h-10 min-w-0 flex-1 items-center">
      <span className="sr-only">{label}</span>
      <select
        value={value}
        onChange={(event) => onChange(event.target.value as T)}
        className="h-10 w-full cursor-pointer appearance-none rounded-lg border border-[#e2dbd1] bg-white pl-3 pr-9 text-sm text-[#1f2937] shadow-sm outline-none focus:border-[#b9aa99]"
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      <ChevronDown className="pointer-events-none absolute right-3 h-4 w-4 text-[#6b7280]" />
    </label>
  );
}

const HEADINGS = [
  { label: "Customer Name", className: "" },
  { label: "Invoice", className: "" },
  { label: "Approval", className: "" },
  { label: "Reconciliation", className: "" },
  { label: "Docs", className: "text-center" },
  { label: "Date", className: "" },
  { label: "Action", className: "text-right" },
];

function CasesTableHeader() {
  return (
    <TableHeader>
      <TableRow className="border-[#e7e0d6] hover:bg-transparent">
        {HEADINGS.map((heading) => (
          <TableHead
            key={heading.label}
            className={`h-11 px-0 pr-4 text-sm font-medium text-[#1f2937] last:pr-0 ${heading.className}`}
          >
            {heading.label}
          </TableHead>
        ))}
      </TableRow>
    </TableHeader>
  );
}

function CasesTableSkeleton({ rows }: { rows: number }) {
  return (
    <Table className="min-w-[900px]">
      <CasesTableHeader />
      <TableBody>
        {Array.from({ length: rows }).map((_, index) => (
          <TableRow key={index} className="h-[52px] border-[#ece6dc]">
            <TableCell className="px-0 pr-4">
              <Skeleton className="h-4 w-48 bg-[#eee7dd]" />
            </TableCell>
            <TableCell className="px-0 pr-4">
              <Skeleton className="h-3.5 w-24 bg-[#eee7dd]" />
            </TableCell>
            <TableCell className="px-0 pr-4">
              <Skeleton className="h-6 w-32 rounded-full bg-[#eee7dd]" />
            </TableCell>
            <TableCell className="px-0 pr-4">
              <Skeleton className="h-3.5 w-16 bg-[#eee7dd]" />
            </TableCell>
            <TableCell className="px-0 pr-4">
              <Skeleton className="mx-auto h-3.5 w-5 bg-[#eee7dd]" />
            </TableCell>
            <TableCell className="px-0 pr-4">
              <Skeleton className="h-3.5 w-20 bg-[#eee7dd]" />
            </TableCell>
            <TableCell className="px-0">
              <Skeleton className="ml-auto h-3.5 w-14 bg-[#eee7dd]" />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

type CaseRowsProps = {
  cases: SavedCaseRecord[];
  onDelete: (item: SavedCaseRecord) => void;
};

// Only the delete controls need to change while the current list is refreshing.
const DeleteDisabled = createContext(false);
function DeleteCaseButton({
  className,
  onClick,
}: {
  className: string;
  onClick: () => void;
}) {
  const disabled = useContext(DeleteDisabled);
  return (
    <button
      type="button"
      className={className}
      aria-label="Move to recycle bin"
      disabled={disabled}
      onClick={onClick}
    >
      <Trash2 className="h-4 w-4" />
    </button>
  );
}

const desktopMedia = "(min-width: 48rem)";
function subscribeLayout(listener: () => void) {
  const media = window.matchMedia(desktopMedia);
  media.addEventListener("change", listener);
  return () => media.removeEventListener("change", listener);
}
const isDesktop = () => window.matchMedia(desktopMedia).matches;
const serverLayout = () => null;

const CaseRows = memo(function CaseRows(props: CaseRowsProps) {
  // CSS picks the first visible layout during SSR. Once the viewport is known,
  // keep only that list mounted, including on tablet rotation.
  const desktop = useSyncExternalStore<boolean | null>(
    subscribeLayout,
    isDesktop,
    serverLayout,
  );
  return (
    <>
      {desktop !== true && (
        <div className="md:hidden">
          <CasesMobileCards {...props} />
        </div>
      )}
      {desktop !== false && <CasesDesktopTable {...props} />}
    </>
  );
});

const CasesDesktopTable = memo(function CasesDesktopTable({
  cases,
  onDelete,
}: CaseRowsProps) {
  const router = useRouter();
  function prefetchCase(caseId: string) {
    router.prefetch(`/cases/${caseId}`);
  }

  return (
    <div className="hidden overflow-x-auto md:block">
      <Table className="min-w-[900px]">
        <CasesTableHeader />
        <TableBody>
          {cases.map((item) => (
            <TableRow
              key={item.id}
              className="h-[52px] border-[#ece6dc] hover:bg-[#f1ece4]/60"
            >
              <TableCell className="max-w-[320px] px-0 py-2 pr-4">
                <Link
                  href={`/cases/${item.id}`}
                  prefetch={false}
                  className="block truncate text-sm font-medium text-[#111827] hover:underline"
                  title={getCustomerName(item)}
                  onFocus={() => prefetchCase(item.id)}
                  onMouseEnter={() => prefetchCase(item.id)}
                >
                  {getCustomerName(item)}
                </Link>
              </TableCell>
              <TableCell className="max-w-[200px] truncate px-0 py-2 pr-4 text-sm text-[#4b5563]">
                {getInvoiceLabel(item)}
              </TableCell>
              <TableCell className="px-0 py-2 pr-4">
                <ApprovalPill item={item} />
              </TableCell>
              <TableCell className="px-0 py-2 pr-4">
                <ReconciliationText item={item} />
              </TableCell>
              <TableCell className="px-0 py-2 pr-4 text-center text-sm text-[#4b5563]">
                {item.documentCount}
              </TableCell>
              <TableCell className="whitespace-nowrap px-0 py-2 pr-4 text-sm text-[#4b5563]">
                {formatDate(item.createdAt)}
              </TableCell>
              <TableCell className="px-0 py-2 text-right">
                <div className="flex items-center justify-end gap-2">
                  <CaseQuickView caseId={item.id} />
                  <Link
                    href={`/cases/${item.id}`}
                    prefetch={false}
                    className="rounded-md px-1.5 py-1 text-sm font-semibold text-[#111827] hover:bg-[#ebe4da]"
                    onFocus={() => prefetchCase(item.id)}
                    onMouseEnter={() => prefetchCase(item.id)}
                  >
                    View
                  </Link>
                  <DeleteCaseButton
                    className="rounded-md p-1.5 text-[#8a8f98] transition hover:bg-rose-50 hover:text-rose-700"
                    onClick={() => onDelete(item)}
                  />
                </div>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
});

const CasesMobileCards = memo(function CasesMobileCards({
  cases,
  onDelete,
}: CaseRowsProps) {
  const router = useRouter();

  return (
    <div className="grid grid-cols-1 gap-3 py-4 sm:grid-cols-2">
      {cases.map((item) => (
        <article
          key={item.id}
          className="flex flex-col rounded-xl border border-[#e6ded2] bg-white p-4 shadow-sm transition hover:shadow-md"
        >
          <Link
            href={`/cases/${item.id}`}
            prefetch={false}
            className="block min-w-0 flex-1"
            onFocus={() => {
              router.prefetch(`/cases/${item.id}`);
            }}
            onMouseEnter={() => {
              router.prefetch(`/cases/${item.id}`);
            }}
          >
            <div className="truncate text-sm font-medium text-[#111827]">
              {getCustomerName(item)}
            </div>
            <div className="mt-1 truncate text-xs text-[#596579]">
              {getInvoiceLabel(item)}
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 text-xs text-[#596579]">
              <ApprovalPill item={item} />
              <ReconciliationText item={item} />
              <span>{item.documentCount} docs</span>
              <span>{formatDate(item.createdAt)}</span>
            </div>
          </Link>
          <div className="mt-3 flex items-center justify-between border-t border-[#eee8df] pt-3">
            <CaseQuickView caseId={item.id} />
            <DeleteCaseButton
              className="rounded-lg p-1.5 text-slate-400 transition hover:bg-rose-50 hover:text-rose-600"
              onClick={() => onDelete(item)}
            />
          </div>
        </article>
      ))}
    </div>
  );
});

// Keep raw keystrokes local so only a settled search updates the tables.
function CaseSearch({
  onSearch,
  settled,
}: {
  onSearch: (query: string) => void;
  settled: string;
}) {
  const [searchQuery, setSearchQuery] = useState(settled);
  useEffect(() => {
    if (searchQuery.trim() === settled) return;
    const timer = window.setTimeout(() => onSearch(searchQuery.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [searchQuery, onSearch, settled]);
  return (
    <label className="flex h-10 min-w-0 flex-1 items-center gap-2 rounded-lg border border-[#e2dbd1] bg-white px-3 shadow-sm focus-within:border-[#b9aa99]">
      <Search className="h-4 w-4 shrink-0 text-[#8b94a4]" />
      <input
        value={searchQuery}
        onChange={(event) => setSearchQuery(event.target.value)}
        placeholder="Search case, buyer, invoice or PO..."
        className="min-w-0 flex-1 bg-transparent text-sm text-[#111827] outline-none placeholder:text-[#9aa1ad]"
      />
    </label>
  );
}

const DEFAULT_INITIAL_QUERY: CaseListQuery = {
  query: "",
  approval: "all",
  reconciliation: "all",
  page: 1,
  pageSize: PAGE_SIZE_OPTIONS[0],
};
const DEFAULT_INITIAL_CACHE_KEY = getCaseListCacheKey(DEFAULT_INITIAL_QUERY);

export function CasesPage({
  initialData = null,
}: {
  initialData?: CachedCaseList | null;
} = {}) {
  const [cases, setCases] = useState<SavedCaseRecord[]>(
    () => initialData?.cases ?? [],
  );
  const [status, setStatus] = useState<LoadState>(
    initialData ? "ready" : "loading",
  );
  const [error, setError] = useState<string | null>(null);
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState("");
  const [approvalFilter, setApprovalFilter] = useState<ApprovalFilter>("all");
  const [reconciliationFilter, setReconciliationFilter] =
    useState<ReconciliationFilter>("all");
  const [showFilters, setShowFilters] = useState(true);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGE_SIZE_OPTIONS[0]);
  const [totalCount, setTotalCount] = useState(initialData?.totalCount ?? 0);
  const [totalPages, setTotalPages] = useState(initialData?.totalPages ?? 1);
  const [pendingCase, setPendingCase] = useState<SavedCaseRecord | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [shownPage, setShownPage] = useState(1);
  const [shownKey, setShownKey] = useState(
    initialData ? DEFAULT_INITIAL_CACHE_KEY : "",
  );
  const [retryVersion, setRetryVersion] = useState(0);
  const visibleCases = useRef<SavedCaseRecord[] | null>(
    initialData ? initialData.cases : null,
  );
  const initialPage = useRef(initialData);
  const listRoot = useRef<HTMLDivElement>(null);
  const [restored, setRestored] = useState(false);
  const restoreScroll = useRef<{ main: number; window: number } | null>(null);

  // Restore just this history entry, without adding search terms to case URLs.
  useEffect(() => {
    const saved = window.history.state?.samratList;
    if (!saved) return;
    const { query, approval, reconciliation, page, pageSize } = saved.filters;
    setDebouncedSearchQuery(query);
    setApprovalFilter(approval);
    setReconciliationFilter(reconciliation);
    setCurrentPage(page);
    setPageSize(pageSize);
    setShowFilters(saved.showFilters);
    restoreScroll.current = saved.scroll;
    setRestored(true);
  }, []);

  const listQuery = useMemo<CaseListQuery>(
    () => ({
      query: debouncedSearchQuery,
      approval: approvalFilter,
      reconciliation: reconciliationFilter,
      page: currentPage,
      pageSize,
    }),
    [
      approvalFilter,
      currentPage,
      debouncedSearchQuery,
      pageSize,
      reconciliationFilter,
    ],
  );
  const cacheKey = useMemo(() => getCaseListCacheKey(listQuery), [listQuery]);
  const hasActiveFilters =
    Boolean(debouncedSearchQuery) ||
    approvalFilter !== "all" ||
    reconciliationFilter !== "all";

  const updateSearch = useCallback((query: string) => {
    setDebouncedSearchQuery(query);
    setCurrentPage(1);
  }, []);
  const quickItems = useMemo(
    () =>
      cases.map((item) => ({
        id: item.id,
        title: getCustomerName(item),
        reference:
          item.invoiceNumber || item.displayInvoiceNumber || item.poNumber,
        status: item.status,
      })),
    [cases],
  );

  useEffect(() => {
    // Seed only in the browser. A fresh server page takes precedence over an
    // earlier visit, and cannot be replayed after deletion or a filter change.
    const hydrated =
      cacheKey === DEFAULT_INITIAL_CACHE_KEY && retryVersion === 0
        ? initialPage.current
        : null;
    initialPage.current = null;
    if (hydrated) caseListLoader.prime(DEFAULT_INITIAL_QUERY, hydrated);
    const cached = hydrated ?? caseListLoader.peek(listQuery);
    let active = true;
    const controller = new AbortController();
    let latest = cached?.cases ?? visibleCases.current ?? [];
    let inFlight = false;
    if (cached) {
      visibleCases.current = cached.cases;
      setCases(cached.cases);
      setShownKey(cacheKey);
      setShownPage(listQuery.page);
      setTotalCount(cached.totalCount);
      setTotalPages(cached.totalPages);
      setStatus("ready");
    } else if (visibleCases.current === null) {
      setStatus("loading");
    }
    setError(null);
    const refresh = async () => {
      if (inFlight || !active) return;
      inFlight = true;
      setRefreshing(true);
      const revision = caseListLoader.revision;
      try {
        const payload = await caseListLoader.read(listQuery, controller.signal);
        if (!active || revision !== caseListLoader.revision) return;
        latest = payload.cases;
        visibleCases.current = latest;
        setCases(latest);
        setShownKey(cacheKey);
        setShownPage(listQuery.page);
        setTotalCount(payload.totalCount);
        setTotalPages(payload.totalPages);
        setStatus("ready");
        setError(null);
      } catch (loadError) {
        if (!active || revision !== caseListLoader.revision) return;
        setError(
          loadError instanceof Error
            ? loadError.message
            : "Failed to load cases.",
        );
        if (visibleCases.current === null) setStatus("error");
      } finally {
        inFlight = false;
        if (active) setRefreshing(false);
      }
    };
    // SSR already delivered fresh rows for the initial default view; skip one
    // redundant mount round-trip while keeping focus/poll/filter refreshes live.
    if (!hydrated) {
      // Cached rows provide an immediate view, but returning from a review always refreshes decisions.
      void refresh();
    }
    const onFocus = () => {
      void refresh();
    };
    window.addEventListener("focus", onFocus);
    const timer = window.setInterval(() => {
      if (
        document.visibilityState === "visible" &&
        latest.some((item) => item.status === "processing")
      )
        void refresh();
    }, 5000);
    return () => {
      active = false;
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [cacheKey, listQuery, retryVersion]);

  useEffect(() => {
    // The default server page and the restored filters can both be page 1.
    // Wait for the actual rows of the saved query before restoring position.
    if (!restored || shownKey !== cacheKey || status !== "ready") return;
    const scroll = restoreScroll.current;
    if (!scroll) return;
    const frame = requestAnimationFrame(() => {
      listRoot.current?.closest("main")?.scrollTo(0, scroll.main);
      window.scrollTo(0, scroll.window);
      restoreScroll.current = null;
    });
    return () => cancelAnimationFrame(frame);
  }, [restored, shownKey, cacheKey, status]);

  async function handleConfirmDelete() {
    if (!pendingCase || isDeleting) return;

    let removed = false;
    try {
      setIsDeleting(true);
      setError(null);
      await recycleCase(pendingCase.id);
      removed = true;
      const nextTotalCount = Math.max(0, totalCount - 1);
      const nextTotalPages = Math.max(1, Math.ceil(nextTotalCount / pageSize));

      setCases((current) =>
        current.filter((item) => item.id !== pendingCase.id),
      );
      setTotalCount(nextTotalCount);
      setTotalPages(nextTotalPages);
      // Re-read the same filtered page so the next case fills the gap. If the
      // last page disappeared, the loader returns the new last page instead.
      const payload = await caseListLoader.refillAfterRemoval(listQuery);
      visibleCases.current = payload.cases;
      setCases(payload.cases);
      setShownPage(payload.page);
      setTotalCount(payload.totalCount);
      setTotalPages(payload.totalPages);
      setCurrentPage(payload.page);
      setStatus("ready");
      setPendingCase(null);
    } catch (mutationError) {
      if (removed) setPendingCase(null);
      setError(
        removed
          ? "The case was moved to the recycle bin, but the list could not refresh. Refresh the page to load the remaining cases."
          : mutationError instanceof Error
            ? mutationError.message
            : "Failed to move case to the recycle bin.",
      );
    } finally {
      setIsDeleting(false);
    }
  }

  return (
    <AppShell>
      <div
        ref={listRoot}
        onClickCapture={(event) => {
          if (
            !(event.target instanceof Element) ||
            !event.target.closest('a[href^="/cases/"]')
          )
            return;
          window.history.replaceState(
            {
              ...window.history.state,
              samratList: {
                filters: listQuery,
                showFilters,
                scroll: {
                  main: event.currentTarget.closest("main")?.scrollTop ?? 0,
                  window: window.scrollY,
                },
              },
            },
            "",
          );
        }}
        className="min-h-full bg-[#f7f4ef] px-4 py-6 text-[#111827] sm:px-6 lg:px-8"
      >
        <QuickViewProvider
          items={quickItems}
          onChanged={() => setRetryVersion((v) => v + 1)}
        >
          <div className="mx-auto flex w-full max-w-[1540px] flex-col">
            <header className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-baseline gap-2">
                <h1 className="text-xl font-semibold tracking-[-0.01em] text-[#111827]">
                  Cases
                </h1>
                <span className="hidden text-sm text-[#8a8174] sm:inline">
                  · Track and manage all cases
                </span>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setShowFilters((value) => !value)}
                  className="h-9 rounded-lg border-[#e2dbd1] bg-white px-3 text-sm font-medium text-[#1f2937] hover:bg-[#fbfaf8]"
                >
                  <Filter className="h-4 w-4" />
                  {showFilters ? "Hide Filters" : "Show Filters"}
                </Button>
                <Button
                  asChild
                  className="h-9 rounded-lg bg-[#2b1a10] px-3 text-sm font-medium text-white hover:bg-[#3b271a]"
                >
                  <Link href="/workspace" prefetch={false}>
                    <Plus className="h-4 w-4" />
                    Add Case
                  </Link>
                </Button>
              </div>
            </header>

            <div
              className={
                showFilters
                  ? "mt-5 flex flex-col gap-3 border-b border-[#e7e0d6] pb-3 md:flex-row"
                  : "hidden"
              }
            >
              <CaseSearch
                key={restored ? "restored" : "initial"}
                settled={debouncedSearchQuery}
                onSearch={updateSearch}
              />
              <FilterSelect
                label="Approval state"
                value={approvalFilter}
                options={APPROVAL_OPTIONS}
                onChange={(value) => {
                  setApprovalFilter(value);
                  setCurrentPage(1);
                }}
              />
              <FilterSelect
                label="Reconciliation"
                value={reconciliationFilter}
                options={RECONCILIATION_OPTIONS}
                onChange={(value) => {
                  setReconciliationFilter(value);
                  setCurrentPage(1);
                }}
              />
            </div>

            {error && status !== "error" && (
              <div className="mt-4 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
                {error}
              </div>
            )}

            <section className="mt-4" aria-busy={refreshing}>
              <div
                className="min-h-6 text-xs text-[#667085]"
                role="status"
                aria-live="polite"
              >
                {refreshing && status === "ready"
                  ? "Updating results… Previous results stay visible until the new list is ready."
                  : null}
                {error && status === "ready" ? (
                  <span className="text-rose-700">
                    Could not update results. Previous results are still shown.{" "}
                    <button
                      type="button"
                      className="underline"
                      onClick={() => setRetryVersion((version) => version + 1)}
                    >
                      Retry
                    </button>
                  </span>
                ) : null}
              </div>
              {status === "loading" && (
                <div className="overflow-x-auto">
                  <CasesTableSkeleton rows={pageSize} />
                </div>
              )}

              {status === "error" && (
                <div className="rounded-xl border border-rose-200 bg-rose-50 p-5 text-sm font-medium text-rose-700">
                  {error}
                </div>
              )}

              {status === "ready" && cases.length === 0 && !refreshing && (
                <div className="flex min-h-[340px] flex-col items-center justify-center px-6 text-center">
                  <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border border-[#e6ded2] bg-white text-[#9c8f80]">
                    <FolderOpen className="h-7 w-7" />
                  </div>
                  <h2 className="text-lg font-medium text-[#111827]">
                    {hasActiveFilters ? "No matching cases" : "No cases yet"}
                  </h2>
                  <p className="mt-2 max-w-sm text-sm text-[#667085]">
                    {hasActiveFilters
                      ? "Try changing the search or filters."
                      : "Add your first packet to create a case."}
                  </p>
                  {!hasActiveFilters && (
                    <Button
                      asChild
                      className="mt-5 rounded-lg bg-[#2b1a10] font-medium text-white hover:bg-[#3b271a]"
                    >
                      <Link href="/workspace" prefetch={false}>
                        Add Case
                      </Link>
                    </Button>
                  )}
                </div>
              )}

              {status === "ready" && cases.length > 0 && (
                <DeleteDisabled.Provider value={refreshing || isDeleting}>
                  <CaseRows cases={cases} onDelete={setPendingCase} />
                </DeleteDisabled.Provider>
              )}

              {status === "ready" && totalCount > 0 && (
                <div className="flex flex-col gap-3 py-5 text-sm text-[#4b5563] sm:flex-row sm:items-center sm:justify-between">
                  <label className="flex items-center gap-2">
                    Rows per page:
                    <span className="relative inline-flex items-center">
                      <select
                        value={pageSize}
                        onChange={(event) => {
                          setPageSize(Number(event.target.value));
                          setCurrentPage(1);
                        }}
                        className="h-8 cursor-pointer appearance-none rounded-lg border border-[#e2dbd1] bg-white pl-3 pr-8 text-sm text-[#1f2937] outline-none focus:border-[#b9aa99]"
                      >
                        {PAGE_SIZE_OPTIONS.map((size) => (
                          <option key={size} value={size}>
                            {size}
                          </option>
                        ))}
                      </select>
                      <ChevronDown className="pointer-events-none absolute right-2.5 h-3.5 w-3.5 text-[#6b7280]" />
                    </span>
                  </label>
                  <div className="flex items-center gap-3">
                    <Button
                      type="button"
                      variant="outline"
                      className="h-8 rounded-lg border-[#e2dbd1] bg-white px-3 text-sm text-[#1f2937] hover:bg-[#fbfaf8]"
                      disabled={refreshing || Boolean(error) || shownPage <= 1}
                      onClick={() =>
                        setCurrentPage((page) => Math.max(1, page - 1))
                      }
                    >
                      <ChevronLeft className="h-4 w-4" />
                      Previous
                    </Button>
                    <span className="whitespace-nowrap">
                      Page {shownPage} of {totalPages}
                    </span>
                    <Button
                      type="button"
                      variant="outline"
                      className="h-8 rounded-lg border-[#e2dbd1] bg-white px-3 text-sm text-[#1f2937] hover:bg-[#fbfaf8]"
                      disabled={
                        refreshing || Boolean(error) || shownPage >= totalPages
                      }
                      onClick={() =>
                        setCurrentPage((page) => Math.min(totalPages, page + 1))
                      }
                    >
                      Next
                      <ChevronRight className="h-4 w-4" />
                    </Button>
                  </div>
                </div>
              )}
            </section>
          </div>

          <CaseConfirmDialog
            open={Boolean(pendingCase)}
            onOpenChange={(open) => {
              if (!open && !isDeleting) {
                setPendingCase(null);
              }
            }}
            title="Move case to recycle bin?"
            description={
              pendingCase
                ? `"${pendingCase.displayName}" will be removed from the active cases list and moved to the recycle bin.`
                : ""
            }
            confirmLabel="Move to recycle bin"
            loading={isDeleting}
            onConfirm={handleConfirmDelete}
          />
        </QuickViewProvider>
      </div>
    </AppShell>
  );
}
