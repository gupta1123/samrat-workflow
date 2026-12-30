import { apiFetch } from "@/lib/api-client";

export type ComparisonFieldGroup = {
  id?: string;
  groupKey: string;
  label: string;
  fields: string[];
  enabled: boolean;
  sortOrder: number;
};

export const DEFAULT_COMPARISON_FIELD_GROUPS: ComparisonFieldGroup[] = [
  {
    groupKey: "commercial_amounts",
    label: "Commercial / Amounts",
    fields: [
      "subtotal",
      "taxAmount",
      "totalAmount",
      "paidAmount",
      "statementAmount",
      "currency",
    ],
    enabled: true,
    sortOrder: 10,
  },
  {
    groupKey: "party_identity",
    label: "Party / Identity Details",
    fields: [
      "vendorName",
      "supplierGstin",
      "buyerName",
      "buyerGstin",
      "ownerName",
      "driverName",
      "holderName",
      "fatherName",
      "panNumber",
    ],
    enabled: true,
    sortOrder: 20,
  },
  {
    groupKey: "weight_quantity",
    label: "Weight / Quantity",
    fields: [
      "weightCalculation",
      "grossWeight",
      "tareWeight",
      "netWeight",
      "itemQuantity",
      "unit",
    ],
    enabled: true,
    sortOrder: 30,
  },
  {
    groupKey: "references",
    label: "Document References",
    fields: [
      "poNumber",
      "referencePoNumber",
      "invoiceNumber",
      "referenceInvoiceNumber",
      "irnNumber",
      "receiptNumber",
    ],
    enabled: true,
    sortOrder: 40,
  },
  {
    groupKey: "vehicle_logistics",
    label: "Vehicle / Logistics",
    fields: [
      "vehicleNumber",
      "registrationNumber",
      "lorryReceiptNumber",
      "fastagReference",
      "eWayBillNumber",
    ],
    enabled: true,
    sortOrder: 50,
  },
];

export function normalizeComparisonGroupKey(value: string, fallback: string) {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");

  return normalized || fallback;
}

function sanitizeFields(fields: unknown) {
  if (!Array.isArray(fields)) return [];
  return Array.from(
    new Set(
      fields
        .filter((field): field is string => typeof field === "string")
        .map((field) => field.trim())
        .filter(Boolean),
    ),
  );
}

export function sanitizeComparisonGroups(
  groups: unknown,
): ComparisonFieldGroup[] {
  if (!Array.isArray(groups)) {
    return DEFAULT_COMPARISON_FIELD_GROUPS;
  }

  return groups
    .map((group, index) => {
      const record = group as Record<string, unknown>;
      const label =
        typeof record.label === "string" && record.label.trim().length > 0
          ? record.label.trim()
          : `Group ${index + 1}`;

      return {
        id: typeof record.id === "string" ? record.id : undefined,
        groupKey: normalizeComparisonGroupKey(
          typeof record.groupKey === "string" ? record.groupKey : label,
          `group_${index + 1}`,
        ),
        label,
        fields: sanitizeFields(record.fields),
        enabled: record.enabled !== false,
        sortOrder:
          typeof record.sortOrder === "number"
            ? record.sortOrder
            : (index + 1) * 10,
      };
    })
    .filter((group) => group.fields.length > 0);
}

async function getResponseError(response: Response) {
  try {
    const payload = (await response.json()) as { error?: string };
    if (payload?.error) return payload.error;
  } catch {}
  return `Request failed with status ${response.status}`;
}

const COMPARISON_GROUPS_TTL_MS = 5 * 60 * 1000;

let cachedComparisonGroups: {
  groups: ComparisonFieldGroup[];
  expiresAt: number;
} | null = null;
let pendingComparisonGroups: Promise<ComparisonFieldGroup[]> | null = null;

export function invalidateComparisonGroupsCache() {
  cachedComparisonGroups = null;
  pendingComparisonGroups = null;
}

export async function fetchComparisonGroups(options?: { force?: boolean }) {
  const force = options?.force === true;
  if (
    !force &&
    cachedComparisonGroups &&
    cachedComparisonGroups.expiresAt > Date.now()
  ) {
    return cachedComparisonGroups.groups;
  }
  if (!force && pendingComparisonGroups) {
    return pendingComparisonGroups;
  }

  const request = apiFetch("/api/settings/comparison-groups", {
    method: "GET",
    cache: "no-store",
  })
    .then(async (response) => {
      if (!response.ok) {
        throw new Error(await getResponseError(response));
      }

      const payload = (await response.json()) as { groups?: unknown };
      const groups = sanitizeComparisonGroups(payload.groups);
      if (pendingComparisonGroups !== request) return groups;
      cachedComparisonGroups = {
        groups,
        expiresAt: Date.now() + COMPARISON_GROUPS_TTL_MS,
      };
      return groups;
    })
    .finally(() => {
      if (pendingComparisonGroups === request) {
        pendingComparisonGroups = null;
      }
    });

  pendingComparisonGroups = request;
  return request;
}

export async function saveComparisonGroups(groups: ComparisonFieldGroup[]) {
  const response = await apiFetch("/api/settings/comparison-groups", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ groups: sanitizeComparisonGroups(groups) }),
  });

  if (!response.ok) {
    throw new Error(await getResponseError(response));
  }

  invalidateComparisonGroupsCache();
  return response.json() as Promise<{
    success: boolean;
    groups: ComparisonFieldGroup[];
  }>;
}
