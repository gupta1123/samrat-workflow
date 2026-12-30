import { CaseDetailPage } from "@/components/cases/CaseDetailPage";
import { RuntimeFieldSettingsBootstrap } from "@/components/settings/RuntimeFieldSettingsBootstrap";
import {
  getAuthenticatedServerUserId,
  loadCaseDetailServer,
} from "@/server/case-queries";
import { createSupabaseAdminClient } from "@/server/supabase/admin";
import { getDocumentSourcePage } from "@/lib/pdf-preview";
import { startInitialPdfPreview } from "@/server/pdf-page-preview";

export const dynamic = "force-dynamic";

export default async function SavedCaseDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  let initialDetail = null;
  let initialPreview = null;
  const userId = await getAuthenticatedServerUserId();
  if (userId) {
    try {
      const db = createSupabaseAdminClient();
      initialDetail = await loadCaseDetailServer(db, userId, id);
      const firstDocument = initialDetail.documents[0];
      if (firstDocument) {
        initialPreview = startInitialPdfPreview(
          db,
          initialDetail.files,
          getDocumentSourcePage(firstDocument),
        );
      }
    } catch {
      // Client falls back to API load and renders any error state normally.
    }
  }

  return (
    <>
      <RuntimeFieldSettingsBootstrap />
      <CaseDetailPage
        caseId={id}
        initialDetail={initialDetail}
        initialPreview={initialPreview}
      />
    </>
  );
}
