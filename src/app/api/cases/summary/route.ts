import { dbCheck, withUser } from "@/server/api/helpers";
import { timeSpan } from "@/server/server-timing";

function isMissingRpc(error: { code?: string; message?: string } | null) {
  return Boolean(
    error &&
      (error.code === "PGRST202" ||
        error.code === "42883" ||
        /could not find the function|does not exist|unsupported fixture rpc/i.test(
          error.message ?? "",
        )),
  );
}

export async function GET(request: Request) {
  return withUser(request, async (db, user) => {
    const search = new URL(request.url).searchParams;
    if (search.get("include") === "analytics") {
      const rawDays = Number(search.get("days") ?? 15);
      const days =
        Number.isFinite(rawDays) && rawDays >= 1
          ? Math.min(90, Math.floor(rawDays))
          : 15;
      const tz = (search.get("tz") ?? "Asia/Kolkata").trim().slice(0, 64);
      const analytics = await timeSpan("db_analytics", async () =>
        db.rpc("dashboard_analytics", {
          p_user: user,
          p_days: days,
          p_tz: tz || "Asia/Kolkata",
        }),
      );
      if (!analytics.error && analytics.data) {
        return analytics.data;
      }
      if (!isMissingRpc(analytics.error)) {
        dbCheck(analytics.error);
      }
      // Graceful fallback before the 20261217160000 migration is applied.
    }
    const { data, error } = await timeSpan("db_counts", async () =>
      db.rpc("case_counts", { p_user: user }),
    );
    dbCheck(error);
    return data;
  });
}
