import { createHash } from "node:crypto";
import { seriesScope, type InvoiceSeriesPreview } from "@/lib/invoice-series";
import type { PlannedPayload } from "@/lib/sap-match/types";
import { readSapServiceConnection, type SapEnvironment } from "./config";
import { fetchSapOpenGRPOs, fetchSapOpenPOs } from "./client";
import { openDocumentDraftFields } from "./open-document-draft-fields";
import {
  availableGstApSeries,
  type SapNumberingSeries,
  type SapSeriesPeriod,
} from "./numbering-series";
import { withSapServiceLayer, withSapSnapshot } from "./service-layer";
import {
  readSapCache,
  sapReadCacheEnabled,
  sharedSapRead,
  writeSapCache,
  SAP_SERIES_CACHE_TTL_MS,
} from "./read-cache";
import { MatchDraftError } from "./match-draft";

type Rows = Parameters<typeof openDocumentDraftFields>[1];
type Db = Parameters<typeof readSapCache>[0];
type Catalog = { series: SapNumberingSeries[]; periods: SapSeriesPeriod[] };
const loadCatalog = sharedSapRead<Catalog>();
const loadSource = sharedSapRead<Rows["grpos"]>();
const RENEW_BEFORE_MS = 15 * 60_000;

// Only these fields are needed for the preview. Final submission always uses fresh SAP rows.
async function previewRows(
  db: Db,
  environment: SapEnvironment,
  company: string,
  kind: "GRPO" | "PO",
  fresh: boolean,
) {
  const scope = { environment, company, key: "series:open:v1:" + kind };
  const cached = fresh
    ? null
    : await readSapCache<Record<string, unknown>[]>(db, scope);
  if (cached) return cached.payload;
  return loadSource(scope, async () => {
    const rows = await (kind === "GRPO" ? fetchSapOpenGRPOs : fetchSapOpenPOs)(
      environment,
      true,
    );
    const key = kind === "GRPO" ? "Line Num" : "PO Line Num";
    const payload = rows.map((r) => ({
      DocEntry: r.DocEntry,
      [key]: r[key],
      "BP Code": r["BP Code"],
      InvoiceSeriesCode: r.InvoiceSeriesCode,
      InvoiceSeries: r.InvoiceSeries,
    }));
    await writeSapCache(db, { ...scope, payload, ttlMs: 60_000 });
    return payload;
  });
}

export function seriesRevision(plan: PlannedPayload, code: number) {
  return createHash("sha256")
    .update(JSON.stringify([seriesScope(plan), code]))
    .digest("hex");
}

export function checkSeriesRevision(
  plan: PlannedPayload,
  code: number,
  revision: unknown,
) {
  // Older tabs already rely on the live selection and normal override validation.
  if (revision !== undefined && revision !== seriesRevision(plan, code))
    throw new MatchDraftError(
      "The invoice series or matched documents changed. Reload the series and check it again.",
      true,
    );
}

export function previewInvoiceSeries(
  plan: PlannedPayload,
  rows: Rows,
): InvoiceSeriesPreview {
  const { Series: code } = openDocumentDraftFields(plan, rows);
  const names = new Set(
    [...rows.grpos, ...rows.pos].flatMap((r) =>
      Number(r.InvoiceSeriesCode) === code &&
      typeof r.InvoiceSeries === "string" &&
      r.InvoiceSeries.trim()
        ? [r.InvoiceSeries.trim()]
        : [],
    ),
  );
  return {
    code,
    name: names.size === 1 ? [...names][0] : "",
    revision: seriesRevision(plan, code),
    source: [
      ...new Set(
        plan.lines.map(
          (l) => (l.baseType === 20 ? "GRPO " : "PO ") + l.baseDocNum,
        ),
      ),
    ].join(", "),
  };
}

export async function readInvoiceSeries(
  db: Db,
  environment: SapEnvironment,
  company: string,
  plan: PlannedPayload,
  fresh: boolean,
) {
  const [grpos, pos] = await Promise.all([
    plan.lines.some((l) => l.baseType === 20)
      ? previewRows(db, environment, company, "GRPO", fresh)
      : [],
    plan.lines.some((l) => l.baseType === 22)
      ? previewRows(db, environment, company, "PO", fresh)
      : [],
  ]);
  return previewInvoiceSeries(plan, { grpos, pos });
}

async function seriesCatalog(
  db: Db,
  environment: SapEnvironment,
  company: string,
  mode: "preview" | "fresh" | "warm",
) {
  const scope = { environment, company, key: "series:ap-config:v1" };
  if (mode !== "fresh") {
    const cached = await readSapCache<Catalog>(db, {
      ...scope,
      minRemainingMs: mode === "warm" ? RENEW_BEFORE_MS : 0,
    });
    if (cached) return cached.payload;
  }
  return loadCatalog(scope, async () => {
    const catalog = await withSapSnapshot(
      (client) => client.getGstApSeriesCatalog(),
      environment,
    );
    // A failed or empty background read must not displace valid choices.
    if (catalog.series.length && catalog.periods.length)
      await writeSapCache(db, {
        ...scope,
        payload: catalog,
        publishOnly: mode === "warm",
        ttlMs: SAP_SERIES_CACHE_TTL_MS,
      });
    return catalog;
  });
}

export async function warmInvoiceSeries(db: Db, environment: SapEnvironment) {
  if (!sapReadCacheEnabled()) return;
  const { company } = readSapServiceConnection(environment);
  await seriesCatalog(db, environment, company, "warm");
}

// Only the company catalog is shared. Each preview applies its own date and
// branch. Manual submission still validates live in match-draft.
export async function readSeriesOptions(
  db: Db,
  environment: SapEnvironment,
  company: string,
  postingDate: string,
  base: { kind: "GRPO" | "PO"; docEntry: number },
  fresh: boolean,
) {
  const catalog = await seriesCatalog(
    db,
    environment,
    company,
    fresh ? "fresh" : "preview",
  );
  let branch: number | null = null;
  if (catalog.series.some((row) => row.BPLID != null && row.BPLID !== -1)) {
    const doc = await withSapServiceLayer(
      async (client) =>
        base.kind === "GRPO"
          ? client.getGrpo(base.docEntry)
          : client.getPurchaseOrder(base.docEntry),
      environment,
    );
    branch = doc.BPL_IDAssignedToInvoice ?? null;
  }
  return availableGstApSeries(
    catalog.series,
    catalog.periods,
    postingDate,
    branch,
  );
}
