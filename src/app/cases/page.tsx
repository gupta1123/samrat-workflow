import { CasesPage } from "@/components/cases/CasesPage";
import {
  getAuthenticatedServerUserId,
  loadCasesPageData,
} from "@/server/case-queries";
import { createSupabaseAdminClient } from "@/server/supabase/admin";

export const dynamic = "force-dynamic";

export default async function SavedCasesPage() {
  let initialData = null;
  const userId = await getAuthenticatedServerUserId();
  if (userId) {
    try {
      const page = await loadCasesPageData(
        createSupabaseAdminClient(),
        userId,
        {
          scope: "active",
          summaryOnly: true,
          limit: 10,
          page: 1,
        },
      );
      initialData = {
        cases: page.cases,
        totalCount: page.totalCount ?? page.cases.length,
        totalPages: Math.max(1, page.totalPages ?? 1),
      };
    } catch {
      // Client falls back to API load if server prefetch fails.
    }
  }
  return <CasesPage initialData={initialData} />;
}
