import {
  dbCheck,
  mapCase,
  ownedCase,
  uuid,
  withUser,
} from "@/server/api/helpers";
import { refreshEWayBillValidityIssues } from "@/server/eway-bill-validity";
import { loadCaseDetailServer } from "@/server/case-queries";
type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: Context) {
  return withUser(request, async (db, user) => {
    const { id } = await context.params;
    return loadCaseDetailServer(db, user, id);
  });
}
async function mutate(request: Request, context: Context, action: string) {
  return withUser(request, async (db, user) => {
    const { id } = await context.params;
    if (action === "accept") {
      const row = await ownedCase(db, user, id);
      await refreshEWayBillValidityIssues(db, row);
    }
    const { data, error } = await db.rpc("decide_case", {
      p_user: user,
      p_case: uuid(id),
      p_action: action,
    });
    dbCheck(error);
    return { case: mapCase(data) };
  });
}
export async function PATCH(request: Request, context: Context) {
  const body = await request
    .clone()
    .json()
    .catch(() => ({}));
  const action = body.action;
  return mutate(
    request,
    context,
    ["accept", "reject", "restore"].includes(action) ? action : "invalid",
  );
}
export async function DELETE(request: Request, context: Context) {
  return mutate(
    request,
    context,
    new URL(request.url).searchParams.get("mode") === "hard"
      ? "delete"
      : "recycle",
  );
}
