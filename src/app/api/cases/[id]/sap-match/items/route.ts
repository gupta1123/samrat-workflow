import { sapCaseOrigin } from "@/server/sap/config";
import { requireActiveSapCase } from "@/server/sap/case-environment";
import { ownedCaseMeta, withUser } from "@/server/api/helpers";
import { withSapServiceLayer } from "@/server/sap/service-layer";

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: Context) {
  return withUser(request, async (db, user) => {
    const query = (new URL(request.url).searchParams.get("q") ?? "").trim();
    const { id } = await context.params;
    const row = await ownedCaseMeta(db, user, id);
    const sapEnv = requireActiveSapCase(
      sapCaseOrigin(row.created_at, row.processing_meta),
    );
    if (query.length < 2) return { items: [] };
    const rows = await withSapServiceLayer(
      (client) => client.searchItems(query),
      sapEnv,
    );
    return {
      items: rows.map((row) => ({
        itemCode: row.ItemCode,
        name: row.ItemName || row.ItemCode,
        inventory:
          row.InventoryItem === "tYES"
            ? true
            : row.InventoryItem === "tNO"
              ? false
              : null,
      })),
    };
  });
}
