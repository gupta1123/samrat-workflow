"use client";
import { Eye, X, ArrowUpRight, ChevronLeft, ChevronRight } from "lucide-react";
import Link from "next/link";
import dynamic from "next/dynamic";
import * as Dialog from "@radix-ui/react-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import {
  createContext,
  useContext,
  useState,
  useRef,
  type ReactNode,
} from "react";

const SapQuickView = dynamic(() => import("./SapQuickView"), {
  loading: () => <Skeleton className="h-32 rounded-xl" />,
});

const Review = dynamic(
  () => import("./CaseMismatchPage").then((m) => m.CaseMismatchPage),
  { loading: () => <Skeleton className="h-32" /> },
);
type Entry = {
  id: string;
  title: string;
  reference?: string | null;
  status: string;
  drafted?: boolean;
};
const OpenReview = createContext<(id: string) => void>(() => {});
export function CaseQuickView({ caseId }: { caseId: string }) {
  const open = useContext(OpenReview);
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      onClick={() => open(caseId)}
      className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-[#dfd6ca] bg-white px-2.5 py-1.5 text-xs font-medium text-[#623b22] transition-colors hover:border-[#bba694] hover:bg-[#fcf8f3] focus-visible:outline-2 focus-visible:outline-[#774623]"
    >
      <Eye className="size-4" aria-hidden /> Quick view
    </button>
  );
}
export type QuickReviewControls = {
  busy: boolean;
  setBusy: (busy: boolean) => void;
  changed: () => void;
  completed: (message: string) => void;
};
export function QuickViewProvider({
  items,
  children,
  onChanged,
}: {
  items: Entry[];
  children: ReactNode;
  onChanged: () => void;
}) {
  const [queue, setQueue] = useState<Entry[]>([]);
  const [index, setIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const [auto, setAuto] = useState(false);
  const [notice, setNotice] = useState("");
  const dirty = useRef(false);
  const done = useRef(new Set<string>());
  const item = queue[index];
  function open(id: string) {
    const snapshot = Array.from(
      new Map(items.map((row) => [row.id, row])).values(),
    );
    setIndex(snapshot.findIndex((row) => row.id === id));
    setQueue(snapshot);
    setNotice("");
    done.current.clear();
  }
  function move(i: number) {
    if (!busy && queue[i]) {
      setNotice("");
      setIndex(i);
    }
  }
  function completed(message: string) {
    dirty.current = true;
    done.current.add(item.id);
    const next = queue.findIndex(
      (row, i) =>
        i > index &&
        row.status === "completed" &&
        !row.drafted &&
        !done.current.has(row.id),
    );
    setNotice(
      (item.reference || item.title) +
        " · " +
        message +
        (auto && next < 0
          ? " · No later pending cases in this selection."
          : ""),
    );
    if (auto && next >= 0) {
      setBusy(false);
      setIndex(next);
    }
  }
  return (
    <OpenReview.Provider value={open}>
      {children}
      <Dialog.Root
        open={!!item}
        onOpenChange={(value) => {
          if (!value && !busy) {
            setQueue([]);
            if (dirty.current) onChanged();
            dirty.current = false;
          }
        }}
      >
        {item && (
          <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-50 bg-[#241a11]/35" />
            <Dialog.Content className="fixed inset-y-0 right-0 z-50 flex w-full max-w-[1040px] flex-col bg-[#f8f6f2] text-[#111827] shadow-2xl outline-none">
              <header className="flex flex-wrap items-center gap-3 border-b border-stone-200 bg-white px-4 py-3">
                <div className="min-w-0 flex-1 basis-52">
                  <Dialog.Title className="truncate font-semibold">
                    {item.title}
                  </Dialog.Title>
                  <Dialog.Description className="text-xs text-stone-600">
                    {item.reference} · Quick view
                  </Dialog.Description>
                </div>
                {!busy && (
                  <Link
                    href={`/cases/${item.id}`}
                    prefetch={false}
                    className="inline-flex items-center gap-1 text-xs underline"
                  >
                    View case <ArrowUpRight size={14} />
                  </Link>
                )}
                <label className="flex items-center gap-1 text-xs">
                  <input
                    type="checkbox"
                    checked={auto}
                    disabled={busy}
                    onChange={(e) => setAuto(e.target.checked)}
                  />
                  Auto-next after decision
                </label>
                <div className="flex items-center text-xs gap-1">
                  <button
                    disabled={busy || !index}
                    aria-label="Previous case"
                    className="rounded border p-1.5 disabled:opacity-30"
                    onClick={() => move(index - 1)}
                  >
                    <ChevronLeft size={16} />
                  </button>
                  {index + 1} / {queue.length}
                  <button
                    disabled={busy || index === queue.length - 1}
                    aria-label="Next case"
                    className="rounded border p-1.5 disabled:opacity-30"
                    onClick={() => move(index + 1)}
                  >
                    <ChevronRight size={16} />
                  </button>
                  <Dialog.Close
                    disabled={busy}
                    aria-label="Close quick view"
                    className="p-2"
                  >
                    <X size={18} />
                  </Dialog.Close>
                </div>
              </header>
              {notice && (
                <div
                  role="status"
                  className="bg-green-50 px-4 py-2 text-xs text-green-900"
                >
                  {notice}
                </div>
              )}
              {["completed", "accepted", "rejected"].includes(item.status) ? (
                <Review
                  key={item.id}
                  caseId={item.id}
                  quick={{
                    busy,
                    setBusy,
                    changed: () => {
                      dirty.current = true;
                    },
                    completed,
                  }}
                />
              ) : (
                <div className="overflow-auto p-4">
                  <SapQuickView key={item.id} caseId={item.id} />
                </div>
              )}
            </Dialog.Content>
          </Dialog.Portal>
        )}
      </Dialog.Root>
    </OpenReview.Provider>
  );
}
