"use client";

import dynamic from "next/dynamic";
import { AppShell } from "@/components/dashboard/AppShell";
import { useState } from "react";
import { OpenGrpoList } from "@/components/sap/OpenGrpoList";

const FtpInvoiceInbox = dynamic(
  () =>
    import("@/components/sap/FtpInvoiceInbox").then(
      (mod) => mod.FtpInvoiceInbox,
    ),
  { ssr: false },
);

import { Button } from "@/components/ui/button";

export default function OpenGrpoInspectorPage() {
  const [openedInbox, setOpenedInbox] = useState(false);
  const [view, setView] = useState<"receipts" | "invoices">("receipts");
  return (
    <AppShell defaultSidebarCollapsed>
      <main className="min-h-full bg-[#f7f4ef] px-4 py-6 text-[#17130f] sm:px-6 lg:px-8">
        <div className="mx-auto max-w-[1500px]">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <h1 className="text-2xl font-semibold">Unbilled Receipts</h1>
            </div>
            <div className="flex gap-2" aria-label="Unbilled receipts views">
              <Button
                variant={view === "receipts" ? "default" : "outline"}
                aria-pressed={view === "receipts"}
                onClick={() => setView("receipts")}
              >
                Material receipts
              </Button>
              <Button
                variant={view === "invoices" ? "default" : "outline"}
                aria-pressed={view === "invoices"}
                onClick={() => {
                  setOpenedInbox(true);
                  setView("invoices");
                }}
              >
                Non-material invoices
              </Button>
            </div>
          </div>
          <div hidden={view !== "receipts"}>
            <OpenGrpoList visible={view === "receipts"} />
          </div>
          {openedInbox && (
            <div hidden={view !== "invoices"}>
              <FtpInvoiceInbox visible={view === "invoices"} />
            </div>
          )}
        </div>
      </main>
    </AppShell>
  );
}
