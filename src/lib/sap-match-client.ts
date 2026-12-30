"use client";

import { rememberRead } from "./recent-reads";
import { apiFetch } from "@/lib/api-client";
import type { PostedSapDetails } from "./sap-posted-details";
import type { DraftFieldChoices, DraftHeaderPreview } from "./sap-draft-fields";
import type {
  MatchInvoice,
  MatchResult,
  MatchRules,
  MatchState,
} from "@/lib/sap-match/types";

export type SapMatchPosting = {
  kind: string;
  status: string;
  sap_env: string;
  sap_docnum: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
};

type Shared = {
  sapEnv: string;
  caseStatus: string;
  postable: boolean;
  postings: SapMatchPosting[];
  postedDetails?: PostedSapDetails;
  draftDetails?: PostedSapDetails;
  matchJob?: {
    status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
    stage: string;
    error: string | null;
    attempt: number;
    requestedAt: string;
    finishedAt: string | null;
  };
};

export type SapMatchUnavailable = Shared & {
  available: false;
  recoveryAction?: "reanalyze";
  reason?: string;
  sapError?: string;
};

export type SapMatchAvailable = Shared & {
  shipFrom?: import("./sap-draft-fields").ShipFromPreview;
  available: true;
  invoice: MatchInvoice;
  rules: MatchRules;
  state: MatchState;
  vendor: { cardCode: string; cardName: string } | null;
  branch: {
    bplId: number | null;
    name: string;
    stateCode: string | null;
    warehouse: string | null;
  } | null;
  result: MatchResult;
};

export type SapMatchResponse = SapMatchUnavailable | SapMatchAvailable;

async function readJson(response: Response) {
  return (await response.json().catch(() => ({}))) as Record<string, unknown>;
}

function errorText(body: Record<string, unknown>, fallback: string) {
  return typeof body.error === "string" && body.error ? body.error : fallback;
}

const SAP_MATCH_CACHE_TTL_MS = 30_000;
const DRAFT_PREVIEW_CACHE_TTL_MS = 60_000;
const sapMatchCache = new Map<
  string,
  { value: SapMatchResponse; expiresAt: number }
>();
const pendingSapMatchRequests = new Map<string, Promise<SapMatchResponse>>();
const draftPreviewCache = new Map<
  string,
  { value: DraftHeaderPreview; expiresAt: number }
>();
const pendingDraftPreviewRequests = new Map<
  string,
  Promise<DraftHeaderPreview>
>();

function isCacheableSapMatch(response: SapMatchResponse) {
  const status = response.matchJob?.status;
  if (status === "queued" || status === "running") return false;
  return Boolean(
    response.available || response.draftDetails || response.postedDetails,
  );
}

export function invalidateSapMatchCache(caseId: string) {
  sapMatchCache.delete(caseId);
  pendingSapMatchRequests.delete(caseId);
  draftPreviewCache.delete(`${caseId}:0`);
  draftPreviewCache.delete(`${caseId}:1`);
  pendingDraftPreviewRequests.delete(`${caseId}:0`);
  pendingDraftPreviewRequests.delete(`${caseId}:1`);
}

export async function fetchSavedSapMatch(
  caseId: string,
  signal?: AbortSignal,
): Promise<SapMatchResponse> {
  const response = await apiFetch(
    `/api/cases/${encodeURIComponent(caseId)}/sap-match?preview=1`,
    { cache: "no-store", signal },
  );
  const body = await readJson(response);
  if (!response.ok)
    throw new Error(errorText(body, "Could not load the SAP match."));
  return body as unknown as SapMatchResponse;
}

export async function fetchSapMatch(
  caseId: string,
  refresh = false,
): Promise<SapMatchResponse> {
  if (refresh) {
    invalidateSapMatchCache(caseId);
  } else {
    const cached = sapMatchCache.get(caseId);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }
    if (cached) sapMatchCache.delete(caseId);
    const pending = pendingSapMatchRequests.get(caseId);
    if (pending) return pending;
  }

  const request = (async () => {
    const response = await apiFetch(
      `/api/cases/${encodeURIComponent(caseId)}/sap-match${refresh ? "?refresh=1" : ""}`,
      {
        cache: "no-store",
      },
    );
    const body = await readJson(response);
    if (!response.ok)
      throw new Error(errorText(body, "Could not load the SAP match."));
    return body as unknown as SapMatchResponse;
  })()
    .then((parsed) => {
      if (pendingSapMatchRequests.get(caseId) !== request) return parsed;
      if (isCacheableSapMatch(parsed)) {
        rememberRead(sapMatchCache, caseId, {
          value: parsed,
          expiresAt: Date.now() + SAP_MATCH_CACHE_TTL_MS,
        });
      } else {
        sapMatchCache.delete(caseId);
      }
      return parsed;
    })
    .finally(() => {
      if (pendingSapMatchRequests.get(caseId) === request) {
        pendingSapMatchRequests.delete(caseId);
      }
    });

  pendingSapMatchRequests.set(caseId, request);
  return request;
}

export function warmSapMatch(caseId: string) {
  void fetchSapMatch(caseId).catch(() => {});
}

export type SapMatchAction =
  | import("./sap-match/freight").FreightChange
  | { action: "decide"; checkId: string; choice: string; reason?: string }
  | { action: "undo"; checkId: string }
  | {
      action: "allocate";
      lineIndex: number;
      allocations: Record<string, number>;
    }
  | { action: "reset-allocation"; lineIndex: number }
  | {
      action: "map-item";
      vendorCardCode: string;
      mappingKey: string;
      sapItemCode: string;
    }
  | { action: "map-vendor"; cardCode: string };

export async function postSapMatchAction(
  caseId: string,
  action: SapMatchAction,
) {
  const response = await apiFetch(
    `/api/cases/${encodeURIComponent(caseId)}/sap-match`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(action),
    },
  );
  const body = await readJson(response);
  if (response.ok) invalidateSapMatchCache(caseId);
  return {
    ok: response.ok,
    error: response.ok ? null : errorText(body, "That did not work."),
  };
}

export async function fetchDraftHeaderPreview(
  caseId: string,
  includeSeries = false,
): Promise<DraftHeaderPreview> {
  const key = `${caseId}:${includeSeries ? "1" : "0"}`;
  const cached = draftPreviewCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }
  if (cached) draftPreviewCache.delete(key);
  const pending = pendingDraftPreviewRequests.get(key);
  if (pending) return pending;

  const request = (async () => {
    const response = await apiFetch(
      `/api/cases/${encodeURIComponent(caseId)}/sap-match/draft${includeSeries ? "?series=1" : ""}`,
    );
    const body = await readJson(response);
    if (!response.ok || !body.preview)
      throw new Error(errorText(body, "Could not load the draft fields."));
    return body.preview as DraftHeaderPreview;
  })()
    .then((preview) => {
      if (pendingDraftPreviewRequests.get(key) !== request) return preview;
      rememberRead(draftPreviewCache, key, {
        value: preview,
        expiresAt: Date.now() + DRAFT_PREVIEW_CACHE_TTL_MS,
      });
      return preview;
    })
    .finally(() => {
      if (pendingDraftPreviewRequests.get(key) === request) {
        pendingDraftPreviewRequests.delete(key);
      }
    });

  pendingDraftPreviewRequests.set(key, request);
  return request;
}

export async function createMatchedSapDraft(
  caseId: string,
  choices: DraftFieldChoices = {},
) {
  const response = await apiFetch(
    `/api/cases/${encodeURIComponent(caseId)}/sap-match/draft`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(choices),
    },
  );
  const body = await readJson(response);
  if (response.ok) invalidateSapMatchCache(caseId);
  return {
    ok: response.ok,
    reviewRequired: body.reviewRequired === true,
    numberingSeriesRequired: body.numberingSeriesRequired === true,
    message:
      typeof body.message === "string" && body.message
        ? body.message
        : response.ok
          ? "SAP A/P Invoice Draft created. No invoice was posted."
          : errorText(body, "Draft creation failed."),
  };
}

export type SapItemChoice = {
  itemCode: string;
  name: string;
  inventory: boolean | null;
};

export async function searchSapItems(
  caseId: string,
  query: string,
  signal?: AbortSignal,
): Promise<SapItemChoice[]> {
  const response = await apiFetch(
    `/api/cases/${encodeURIComponent(caseId)}/sap-match/items?q=${encodeURIComponent(query)}`,
    { cache: "no-store", signal },
  );
  const body = await readJson(response);
  if (!response.ok)
    throw new Error(errorText(body, "Could not search SAP items."));
  return Array.isArray(body.items) ? (body.items as SapItemChoice[]) : [];
}

export async function fetchSapMatchRules(): Promise<MatchRules> {
  const response = await apiFetch("/api/settings/sap-match", {
    cache: "no-store",
  });
  const body = await readJson(response);
  if (!response.ok)
    throw new Error(errorText(body, "Could not load SAP matching rules."));
  if (!body.rules || typeof body.rules !== "object")
    throw new Error("Could not load SAP matching rules.");
  return body.rules as MatchRules;
}

export async function saveSapMatchRules(rules: MatchRules) {
  const response = await apiFetch("/api/settings/sap-match", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(rules),
  });
  const body = await readJson(response);
  return {
    ok: response.ok,
    error: response.ok ? null : errorText(body, "Could not save the rules."),
  };
}

export type SapVendorChoice = { cardCode: string; cardName: string };

export async function searchSapVendors(
  caseId: string,
  query: string,
  signal?: AbortSignal,
): Promise<SapVendorChoice[]> {
  const response = await apiFetch(
    `/api/cases/${encodeURIComponent(caseId)}/sap-match/vendors?q=${encodeURIComponent(query)}`,
    { cache: "no-store", signal },
  );
  const body = await readJson(response);
  if (!response.ok)
    throw new Error(errorText(body, "Could not search SAP vendors."));
  return Array.isArray(body.vendors) ? (body.vendors as SapVendorChoice[]) : [];
}
