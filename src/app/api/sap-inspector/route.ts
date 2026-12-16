import {
  normalizeSapInspectorRecords,
  type SapInspectorDataset,
  type SapInspectorResponse,
} from "@/lib/sap-inspector";
import { ApiError, withUser } from "@/server/api/helpers";
import { clearSapCache, fetchSapOpenPOs } from "@/server/sap/client";
import {
  readSapEnvironment,
  readSapServiceConnection,
} from "@/server/sap/config";
import {
  readSapCache,
  SAP_INSPECTOR_CACHE_TTL_MS,
  writeSapCache,
} from "@/server/sap/read-cache";
import { withSapServiceLayer } from "@/server/sap/service-layer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DATASETS = new Set<SapInspectorDataset>([
  "open-po",
  "po",
  "grpo",
  "ap-invoice",
]);

function datasetFrom(value: string | null): SapInspectorDataset {
  if (value && DATASETS.has(value as SapInspectorDataset)) {
    return value as SapInspectorDataset;
  }
  throw new ApiError("Choose Open PO, PO, GRPO, or AP Invoice.", 400);
}

function readLimit(value: string | null) {
  const parsed = Number(value ?? 250);
  if (!Number.isFinite(parsed)) return 250;
  return Math.max(25, Math.min(500, Math.floor(parsed)));
}

function configuredPoReferenceFields() {
  return (process.env.SAP_PO_REF_FIELDS ?? "")
    .split(",")
    .map((field) => field.trim())
    .filter((field) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(field));
}

export async function GET(request: Request) {
  return withUser(request, async (db) => {
    const search = new URL(request.url).searchParams;
    const dataset = datasetFrom(search.get("dataset"));
    const limit = readLimit(search.get("limit"));
    const forceRefresh = search.get("refresh") === "1";
    const poReferenceFields = configuredPoReferenceFields();
    const vehicleField = (
      process.env.SAP_GRPO_VEHICLE_FIELD ?? "U_VEHNO"
    ).trim();
    const environment = readSapEnvironment();
    const company = (() => {
      try {
        return readSapServiceConnection(environment).company;
      } catch {
        return environment;
      }
    })();
    const cacheKey = `inspector:${dataset}:${limit}`;

    if (!forceRefresh) {
      const cached = await readSapCache<SapInspectorResponse>(db, {
        key: cacheKey,
        environment,
        company,
      });
      if (cached) return cached.payload;
    }

    try {
      if (dataset === "open-po") {
        if (forceRefresh) clearSapCache();
        const rows = await fetchSapOpenPOs(environment);
        const selected = rows.slice(0, limit);
        const response: SapInspectorResponse = {
          dataset,
          source: "SPAPI",
          environment,
          fetchedAt: new Date().toISOString(),
          limit,
          truncated: rows.length > selected.length,
          records: normalizeSapInspectorRecords(dataset, selected, {
            feed: "spapi",
            poReferenceFields,
            vehicleField,
          }),
        };
        await writeSapCache(db, {
          key: cacheKey,
          environment,
          company,
          payload: response,
          ttlMs: SAP_INSPECTOR_CACHE_TTL_MS,
          fetchedAt: response.fetchedAt,
        });
        return response;
      }

      const additionalFields =
        dataset === "po"
          ? poReferenceFields
          : dataset === "grpo"
            ? [
                vehicleField,
                process.env.SAP_GRPO_INVOICE_FIELD ?? "U_TATAINV",
                process.env.SAP_GRPO_EWAY_FIELD ?? "U_WAYBNO",
                process.env.SAP_GRPO_LR_FIELD ?? "U_LRNO",
                "U_PONO",
              ].filter(Boolean)
            : [];
      const rows = await withSapServiceLayer((client) =>
        client.listInspectorDocuments(dataset, limit, additionalFields),
      );
      const response: SapInspectorResponse = {
        dataset,
        source: "SAP Business One Service Layer",
        environment,
        fetchedAt: new Date().toISOString(),
        limit,
        truncated: rows.length >= limit,
        records: normalizeSapInspectorRecords(dataset, rows, {
          poReferenceFields,
          vehicleField,
        }),
      };
      await writeSapCache(db, {
        key: cacheKey,
        environment,
        company,
        payload: response,
        ttlMs: SAP_INSPECTOR_CACHE_TTL_MS,
        fetchedAt: response.fetchedAt,
      });
      return response;
    } catch (error) {
      console.error("SAP inspector read failed", {
        dataset,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new ApiError(
        `Could not read ${dataset === "ap-invoice" ? "AP Invoices" : dataset.toUpperCase()} from SAP. Check the configured SAP connection and try again.`,
        502,
      );
    }
  });
}
