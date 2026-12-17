import { CaseDetailPage } from "@/components/cases/CaseDetailPage";
import { RuntimeFieldSettingsBootstrap } from "@/components/settings/RuntimeFieldSettingsBootstrap";
import {
  getAuthenticatedServerUserId,
  loadCaseDetailServer,
} from "@/server/case-queries";
import { createSupabaseAdminClient } from "@/server/supabase/admin";

export const dynamic = "force-dynamic";

export default async function SavedCaseDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  let initialDetail = null;
  const userId = await getAuthenticatedServerUserId();
  if (userId) {
    try {
      initialDetail = await loadCaseDetailServer(
        createSupabaseAdminClient(),
        userId,
        id,
      );
    } catch {
      // Client falls back to API load and renders any error state normally.
    }
  }

  return (
    <>
      <RuntimeFieldSettingsBootstrap />
      <CaseDetailPage caseId={id} initialDetail={initialDetail} />
    </>
  );
}
