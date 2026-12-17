"use client";

import { apiFetch } from "@/lib/api-client";
import { useEffect } from "react";

import {
  buildPacketFieldConfiguration,
  resetEnabledFields,
  setPacketFieldConfiguration,
} from "@/lib/document-schema";

type SettingsResponse = {
  fieldSettings?: Array<{
    doc_type: string;
    field_key: string;
    enabled: boolean;
  }>;
  docTypeSettings?: Array<{ doc_type: string; enabled: boolean }>;
};

const RUNTIME_FIELD_SETTINGS_TTL_MS = 5 * 60 * 1000;

let cachedRuntimeFieldSettings: {
  payload: SettingsResponse;
  expiresAt: number;
} | null = null;
let pendingRuntimeFieldSettings: Promise<SettingsResponse> | null = null;

export function invalidateRuntimeFieldSettingsCache() {
  cachedRuntimeFieldSettings = null;
  pendingRuntimeFieldSettings = null;
}

function fetchRuntimeFieldSettings() {
  if (
    cachedRuntimeFieldSettings &&
    cachedRuntimeFieldSettings.expiresAt > Date.now()
  ) {
    return Promise.resolve(cachedRuntimeFieldSettings.payload);
  }
  if (pendingRuntimeFieldSettings) return pendingRuntimeFieldSettings;

  const request = apiFetch("/api/settings/field", {
    method: "GET",
    cache: "no-store",
  })
    .then(async (response) => {
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const payload = (await response.json()) as SettingsResponse;
      cachedRuntimeFieldSettings = {
        payload,
        expiresAt: Date.now() + RUNTIME_FIELD_SETTINGS_TTL_MS,
      };
      return payload;
    })
    .finally(() => {
      if (pendingRuntimeFieldSettings === request) {
        pendingRuntimeFieldSettings = null;
      }
    });

  pendingRuntimeFieldSettings = request;
  return request;
}

export function RuntimeFieldSettingsBootstrap() {
  useEffect(() => {
    let active = true;

    const loadRuntimeFieldSettings = async () => {
      try {
        const payload = await fetchRuntimeFieldSettings();
        if (!active) {
          return;
        }

        setPacketFieldConfiguration(
          buildPacketFieldConfiguration({
            fieldSettings: payload.fieldSettings,
            docTypeSettings: payload.docTypeSettings,
          }),
        );
      } catch {
        if (!active) {
          return;
        }
        resetEnabledFields();
      }
    };

    void loadRuntimeFieldSettings();

    return () => {
      active = false;
    };
  }, []);

  return null;
}
