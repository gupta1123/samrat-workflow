import {
  readSapEnvironment,
  sapCaseEnvironment,
  sapCaseOrigin,
} from "@/server/sap/config";
import {
  ApiError,
  dbCheck,
  jsonBody,
  mapCase,
  withUser,
} from "@/server/api/helpers";
import { verifyUploads } from "@/server/uploads";
import { listDraftCaseFiles } from "@/server/case-files";
import { loadCasesPageData } from "@/server/case-queries";
export const runtime = "nodejs";

export async function GET(request: Request) {
  return withUser(request, async (db, user) => {
    const search = new URL(request.url).searchParams;
    const positive = (value: string | null, fallback: number, max: number) => {
      const number = Number(value);
      return Number.isFinite(number) && number > 0
        ? Math.min(max, Math.floor(number))
        : fallback;
    };
    return loadCasesPageData(db, user, {
      summaryOnly: search.get("view") === "summary",
      limit: positive(search.get("limit"), 25, 500),
      page: positive(search.get("page"), 1, 100000),
      scope: search.get("scope"),
      status: search.get("status"),
      q: search.get("q"),
      sort: search.get("sort"),
    });
  });
}
export async function POST(request: Request) {
  return withUser(request, async (db, user) => {
    const body = await jsonBody(request);
    const ids = await verifyUploads(db, user, body.uploadIds);
    const attach = (allowDuplicate: boolean) =>
      db.rpc("attach_case_uploads", {
        p_user: user,
        p_upload_ids: ids,
        p_case_id: null,
        p_mode: "append",
        p_allow_duplicate: allowDuplicate,
      });
    let result = await attach(body.allowDuplicate === true);
    dbCheck(result.error);
    let duplicate = result.data.duplicateCase;
    if (duplicate && readSapEnvironment() === "live") {
      const historic = await db
        .from("packet_cases")
        .select("created_at,processing_meta,upload_fingerprint")
        .eq("id", duplicate.id)
        .eq("owner_user_id", user)
        .single();
      dbCheck(historic.error);
      if (!historic.data)
        throw new ApiError("The existing case changed. Retry the upload.", 409);
      if (
        sapCaseEnvironment(
          sapCaseOrigin(
            historic.data.created_at,
            historic.data.processing_meta,
          ),
        ) === "test"
      ) {
        const sameFiles = await db
          .from("packet_cases")
          .select("id,display_name,status,created_at,processing_meta")
          .eq("owner_user_id", user)
          .eq("upload_fingerprint", historic.data.upload_fingerprint)
          .is("deleted_at", null)
          .gte("created_at", process.env.SAP_LIVE_CASES_FROM!)
          .order("created_at");
        dbCheck(sameFiles.error);
        const current = sameFiles.data?.find(
          (row) =>
            sapCaseEnvironment(
              sapCaseOrigin(row.created_at, row.processing_meta),
            ) === "live",
        );
        if (current) {
          duplicate = {
            id: current.id,
            displayName: current.display_name,
            status: current.status,
            createdAt: current.created_at,
          };
        } else {
          result = await attach(true);
          dbCheck(result.error);
          duplicate = result.data.duplicateCase;
        }
      }
    }
    if (duplicate)
      throw new ApiError(
        "These documents already belong to a saved case.",
        409,
        { duplicateCase: duplicate },
      );
    const { data } = result;
    return {
      case: mapCase(data.case),
      files: await listDraftCaseFiles(db, data.case.id),
    };
  });
}
