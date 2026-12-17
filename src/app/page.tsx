import { DashboardHome } from "@/components/dashboard/DashboardHome";
import {
  getAuthenticatedServerUserId,
  loadDashboardInitialDataServer,
} from "@/server/case-queries";
import { createSupabaseAdminClient } from "@/server/supabase/admin";

export const dynamic = "force-dynamic";

export default async function DashboardPage() {
  let initialData = null;
  const userId = await getAuthenticatedServerUserId();
  if (userId) {
    try {
      initialData = await loadDashboardInitialDataServer(
        createSupabaseAdminClient(),
        userId,
      );
    } catch {
      // Client falls back to API load if server prefetch fails.
    }
  }
  return <DashboardHome initialData={initialData} />;
}
