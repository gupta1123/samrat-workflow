"use client";

import { useEffect, useState } from "react";
import {
  downloadPrivateDocument,
  type PreloadedPrivateDocumentInfo,
} from "./file-transfer-client";

const MAX_CACHED_DOCUMENTS = 8;
const CACHED_DOCUMENT_TTL_MS = 10 * 60 * 1000;
const verifiedBlobCache = new Map<
  string,
  { blob: Blob; sha256: string | null; expiresAt: number }
>();
type PendingDownload = {
  promise: Promise<Blob>;
  controller: AbortController;
  readers: number;
};
const pendingBlobDownloads = new Map<string, PendingDownload>();

function readCachedBlob(
  source: string,
  expectedSha256: string | null,
): Blob | null {
  const entry = verifiedBlobCache.get(source);
  if (!entry) return null;
  if (
    entry.expiresAt <= Date.now() ||
    (expectedSha256 && entry.sha256 !== expectedSha256)
  ) {
    verifiedBlobCache.delete(source);
    return null;
  }
  // Refresh LRU recency.
  verifiedBlobCache.delete(source);
  verifiedBlobCache.set(source, entry);
  return entry.blob;
}

function writeCachedBlob(source: string, sha256: string | null, blob: Blob) {
  verifiedBlobCache.delete(source);
  verifiedBlobCache.set(source, {
    blob,
    sha256,
    expiresAt: Date.now() + CACHED_DOCUMENT_TTL_MS,
  });
  while (verifiedBlobCache.size > MAX_CACHED_DOCUMENTS) {
    const oldestKey = verifiedBlobCache.keys().next().value;
    if (oldestKey === undefined) break;
    verifiedBlobCache.delete(oldestKey);
  }
}

export function usePrivateDocumentUrl(
  source: string | null,
  preloadedInfo?: PreloadedPrivateDocumentInfo | null,
) {
  const [state, setState] = useState<{
    source: string | null;
    url: string | null;
    error: string | null;
  }>({ source: null, url: null, error: null });
  const privateFile = Boolean(
    source?.startsWith("/api/cases/") &&
    source.includes("/files?") &&
    new URL(source, "https://same-origin.invalid").searchParams.get(
      "content",
    ) === "1",
  );
  const preloadedSize = preloadedInfo?.size ?? null;
  const preloadedSha = preloadedInfo?.sha256 ?? null;
  const preloadedMime = preloadedInfo?.mimeType ?? null;
  const preloadedChunkSize = preloadedInfo?.chunkSize ?? null;
  const preloadedDownloadChunkSize = preloadedInfo?.downloadChunkSize ?? null;

  const sourceKey =
    source && preloadedSha ? `${source}#${preloadedSha}` : source;

  useEffect(() => {
    if (!source || !privateFile) return;
    const cached = readCachedBlob(source, preloadedSha);
    if (cached) {
      const objectUrl = URL.createObjectURL(cached);
      setState({ source: sourceKey, url: objectUrl, error: null });
      return () => {
        URL.revokeObjectURL(objectUrl);
      };
    }

    let cancelled = false;
    let objectUrl: string | null = null;
    const info: PreloadedPrivateDocumentInfo | undefined =
      preloadedSize && preloadedSha && preloadedChunkSize
        ? {
            size: preloadedSize,
            sha256: preloadedSha,
            mimeType: preloadedMime,
            chunkSize: preloadedChunkSize,
            downloadChunkSize: preloadedDownloadChunkSize,
          }
        : undefined;
    const pendingKey = preloadedSha ? `${source}#${preloadedSha}` : source;

    let download = pendingBlobDownloads.get(pendingKey);
    if (!download) {
      const controller = new AbortController();
      const promise = downloadPrivateDocument(
        source,
        controller.signal,
        {},
        info,
      )
        .then((blob) => {
          controller.signal.throwIfAborted();
          writeCachedBlob(source, preloadedSha, blob);
          return blob;
        })
        .finally(() => {
          if (pendingBlobDownloads.get(pendingKey) === download) {
            pendingBlobDownloads.delete(pendingKey);
          }
        });
      download = { promise, controller, readers: 0 };
      pendingBlobDownloads.set(pendingKey, download);
    }

    const reader = download;
    reader.readers++;
    void reader.promise
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setState({ source: sourceKey, url: objectUrl, error: null });
      })
      .catch((error) => {
        if (!cancelled)
          setState({
            source: sourceKey,
            url: null,
            error:
              error instanceof Error
                ? error.message
                : "The document could not be loaded. Reopen it to retry.",
          });
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      reader.readers--;
      // Let another viewer (or a Strict Mode remount) claim the same request.
      queueMicrotask(() => {
        if (
          reader.readers === 0 &&
          pendingBlobDownloads.get(pendingKey) === reader
        ) {
          pendingBlobDownloads.delete(pendingKey);
          reader.controller.abort();
        }
      });
    };
  }, [
    sourceKey,
    source,
    privateFile,
    preloadedSize,
    preloadedSha,
    preloadedMime,
    preloadedChunkSize,
    preloadedDownloadChunkSize,
  ]);
  return {
    url: privateFile ? (state.source === sourceKey ? state.url : null) : source,
    error: privateFile && state.source === sourceKey ? state.error : null,
    loading:
      privateFile &&
      (state.source !== sourceKey || (!state.url && !state.error)),
  };
}
