import Image from "next/image";
import { PdfEvidencePreview } from "./PdfEvidencePreview";
import { useEffect, useState } from "react";
import {
  fetchCaseFileSignedUrlPreferCache,
  type SavedCaseDetail,
} from "@/lib/case-persistence";
import { usePrivateDocumentUrl } from "@/lib/use-private-document-url";

export function QuickDocuments({ detail }: { detail: SavedCaseDetail }) {
  const invoice = detail.documents.find((d) => /invoice/i.test(d.documentType));
  const [selected, setSelected] = useState("");
  const file =
    detail.files.find((f) => f.id === selected) ??
    detail.files.find((f) => f.originalName === invoice?.sourceFileName) ??
    detail.files[0];
  if (!file)
    return (
      <p className="p-4 text-sm sm:p-6">No original document available.</p>
    );
  return (
    <div className="flex h-full flex-col">
      <div className="shrink-0 bg-white px-4 py-3 sm:px-6">
        <select
          aria-label="Original document"
          className="h-9 w-full rounded-md border border-stone-200 bg-white px-3 text-sm"
          value={file.id}
          onChange={(e) => setSelected(e.target.value)}
        >
          {detail.files.map((f) => (
            <option key={f.id} value={f.id}>
              {f.originalName}
            </option>
          ))}
        </select>
      </div>
      <Original
        start={
          invoice?.sourceFileName === file.originalName
            ? Number(invoice?.sourceHint?.match(/\bpages?\s+(\d+)/i)?.[1]) || 1
            : 1
        }
        key={file.id}
        caseId={detail.case.id}
        file={file}
      />
    </div>
  );
}
function Original({
  start,
  caseId,
  file,
}: {
  start: number;
  caseId: string;
  file: SavedCaseDetail["files"][number];
}) {
  const [page, setPage] = useState(start);
  const [count, setCount] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [path, setPath] = useState(file.signedUrl);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (file.signedUrl) return;
    let active = true;
    fetchCaseFileSignedUrlPreferCache(caseId, file.id)
      .then((r) => {
        if (active) {
          setPath(r.signedUrl);
          setFailed(!r.signedUrl);
        }
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [caseId, file.id, file.signedUrl]);
  const { url, error } = usePrivateDocumentUrl(path ?? null, {
    size: file.sizeBytes,
    sha256: file.sha256,
    mimeType: file.mimeType,
    chunkSize: file.chunkSize,
    downloadChunkSize: file.downloadChunkSize,
  });
  if (error || failed)
    return (
      <p role="alert" className="p-4 text-sm sm:p-6">
        Couldn’t load this file. Reopen Documents to try again.
      </p>
    );
  if (file.mimeType?.startsWith("image/"))
    return url ? (
      <div className="relative min-h-0 flex-1">
        <Image
          unoptimized
          fill
          className="object-contain"
          alt={file.originalName}
          src={url}
        />
      </div>
    ) : (
      <p role="status" className="p-4 text-sm sm:p-6">
        Loading image…
      </p>
    );
  if (file.mimeType !== "application/pdf" && !/\.pdf$/i.test(file.originalName))
    return (
      <p className="p-4 text-sm sm:p-6">
        Preview unavailable for this file type.
      </p>
    );
  const current = count ? Math.min(page, count) : page;
  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center justify-center gap-3 border-b border-stone-200 bg-white px-4 pb-3 text-xs tabular-nums sm:px-6 [&_button]:h-8 [&_button]:min-w-8 [&_button]:rounded-md [&_button]:border [&_button]:border-stone-200 [&_button]:bg-white [&_button]:px-3 [&_button:disabled]:opacity-40">
        <button disabled={current <= 1} onClick={() => setPage(current - 1)}>
          Previous page
        </button>
        {current} / {count || "…"}
        <button
          disabled={current >= count}
          onClick={() => setPage(current + 1)}
        >
          Next page
        </button>
        <button
          aria-label="Zoom out"
          disabled={zoom <= 0.75}
          onClick={() => setZoom(zoom - 0.25)}
        >
          −
        </button>
        {zoom * 100}%
        <button
          aria-label="Zoom in"
          disabled={zoom >= 3}
          onClick={() => setZoom(zoom + 0.25)}
        >
          +
        </button>
      </div>
      <div className="min-h-0 flex-1">
        <PdfEvidencePreview
          url={url}
          quickSource={
            path?.startsWith("/api/cases/") && file.sha256
              ? { path, sha256: file.sha256 }
              : null
          }
          pageNumber={current}
          zoom={zoom}
          onPageCountChange={setCount}
        />
      </div>
    </>
  );
}
