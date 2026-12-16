"use client";
import { Eye, X, ArrowUpRight } from "lucide-react";
import Link from "next/link";
import dynamic from "next/dynamic";
import * as Dialog from "@radix-ui/react-dialog";
import { Skeleton } from "@/components/ui/skeleton";
const SapQuickView = dynamic(() => import("./SapQuickView"), {
  loading: () => <Skeleton className="h-32 rounded-xl" />,
});

export function CaseQuickView({
  caseId,
  reviewable,
  children,
}: {
  caseId: string;
  reviewable: boolean;
  children: React.ReactElement;
}) {
  return (
    <Dialog.Root>
      <Dialog.Trigger className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-[#dfd6ca] bg-white px-2.5 py-1.5 text-xs font-medium text-[#623b22] transition-colors hover:border-[#bba694] hover:bg-[#fcf8f3] focus-visible:outline-2 focus-visible:outline-[#774623]">
        <Eye className="size-4" aria-hidden /> Quick view
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-[#241a11]/35 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0" />
        <Dialog.Content className="fixed inset-y-0 right-0 z-50 flex w-full max-w-[800px] flex-col bg-[#f8f6f2] text-[#111827] shadow-2xl outline-none duration-200 data-[state=open]:animate-in data-[state=open]:slide-in-from-right data-[state=closed]:animate-out data-[state=closed]:slide-out-to-right motion-reduce:animate-none">
          <header className="flex items-start justify-between gap-3 border-b border-[#e6ded2] bg-white px-4 py-4 sm:px-6">
            <div className="min-w-0">
              <Dialog.Title className="text-xs font-medium text-[#755239]">
                Quick view · SAP Draft
              </Dialog.Title>
              <Dialog.Description asChild>{children}</Dialog.Description>
            </div>
            <Dialog.Close
              aria-label="Close quick view"
              className="rounded-lg p-2 text-[#64564c] hover:bg-[#f5f1eb]"
            >
              <X className="size-5" />
            </Dialog.Close>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 [overflow-wrap:anywhere] sm:p-6">
            <SapQuickView caseId={caseId} />
          </div>
          <footer className="flex items-center justify-between gap-2 border-t border-[#e6ded2] bg-white px-4 py-3 sm:px-6">
            <Link
              href={`/cases/${caseId}`}
              prefetch={false}
              className="rounded-md px-2 py-2 text-sm font-medium hover:bg-[#f5f1eb]"
            >
              View case
            </Link>
            {reviewable && (
              <Link
                href={`/cases/${caseId}/mismatches?tab=sap`}
                prefetch={false}
                className="inline-flex items-center gap-2 rounded-lg bg-[#2b1a10] px-3 py-2.5 text-sm font-medium text-white hover:bg-[#49301f]"
              >
                Open SAP Draft <ArrowUpRight className="size-4" />
              </Link>
            )}
          </footer>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
