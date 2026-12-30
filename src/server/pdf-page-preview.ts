import { createHash } from "node:crypto";
import type { TransferDb } from "./file-transfer";
import type { InitialPdfPreview } from "@/lib/pdf-preview";
import type { SavedCaseDetail } from "@/lib/case-persistence";

type Source = { storage_path: string; content_sha256: string };
const maxPreviewBytes = 320 * 1024;
const digest = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");

export function previewPath(path: string, page: number) {
  return `_pdf_previews/v1/${digest(path)}/${page}.bin`;
}

// The case page limit is 40. Delete derived files alongside the original
// without having to list storage or keep a separate page manifest.
export function previewPaths(path: string) {
  return Array.from({ length: 40 }, (_, index) => previewPath(path, index + 1));
}

// Bind the derived image to both the verified original and its physical page.
// Replacement, corruption or a cache miss must never show a different page.
function checksum(file: Source, page: number, image: Uint8Array) {
  return createHash("sha256")
    .update(`${file.content_sha256}:${page}:`)
    .update(image)
    .digest();
}

export async function savePagePreview(
  db: TransferDb,
  file: Source,
  page: number,
  png: Uint8Array,
) {
  const { default: sharp } = await import("./processing/image-runtime");
  const image = await sharp(png)
    .resize(1200, 1500, { fit: "inside", withoutEnlargement: true })
    .webp({ quality: 78, effort: 2 })
    .toBuffer();
  if (image.length > maxPreviewBytes) return null;
  const bytes = Buffer.concat([checksum(file, page, image), image]);
  const result = await db.storage
    .from("packet-files")
    .upload(previewPath(file.storage_path, page), bytes, {
      contentType: "application/octet-stream",
      cacheControl: "0",
      upsert: true,
    });
  if (result.error) console.warn("PDF preview could not be saved");
  return image;
}

async function readPagePreview(db: TransferDb, file: Source, page: number) {
  const { data } = await db.storage
    .from("packet-files")
    .download(previewPath(file.storage_path, page));
  if (!data || data.size <= 32 || data.size > maxPreviewBytes + 32) return null;
  const bytes = Buffer.from(await data.arrayBuffer());
  const image = bytes.subarray(32);
  return checksum(file, page, image).equals(bytes.subarray(0, 32))
    ? image
    : null;
}

// Only after the case ownership check. Stream the small verified image while
// the browser loads the case UI. Never render or fetch the original here.
export function startInitialPdfPreview(
  db: TransferDb,
  files: SavedCaseDetail["files"],
  page: number,
): InitialPdfPreview | null {
  const file = files.length === 1 ? files[0] : null;
  if (
    !file ||
    file.storageBucket !== "packet-files" ||
    file.mimeType !== "application/pdf" ||
    (file.sizeBytes ?? 0) < 256 * 1024 ||
    !file.sha256 ||
    !/^[a-f0-9]{64}$/.test(file.sha256) ||
    !Number.isSafeInteger(page) ||
    page < 1 ||
    page > 40
  )
    return null;
  return {
    fileId: file.id,
    sha256: file.sha256,
    page,
    image: readPagePreview(
      db,
      {
        storage_path: file.storagePath,
        content_sha256: file.sha256,
      },
      page,
    )
      // A large typed array can exceed the HTML stream encoder's call stack.
      .then((bytes) => bytes?.toString("base64") ?? null)
      .catch(() => null),
  };
}

// Older cases may predate the preview cache. Bound native rendering to one
// concurrent page per runtime and never delay the separate original transfer.
let rendering = false;
export async function pagePreviewResponse(
  db: TransferDb,
  file: Source & { mime_type: string | null; size_bytes: number },
  page: number,
  signal: AbortSignal,
) {
  const skip = () => new Response(null, { status: 204 });
  if (
    file.mime_type !== "application/pdf" ||
    !Number.isSafeInteger(page) ||
    page < 1 ||
    page > 40 ||
    !/^[a-f0-9]{64}$/.test(file.content_sha256)
  )
    return skip();
  try {
    let image = await readPagePreview(db, file, page);
    if (
      !image &&
      !rendering &&
      !signal.aborted &&
      file.size_bytes <= 8 * 1024 * 1024
    ) {
      rendering = true;
      try {
        const { data } = await db.storage
          .from("packet-files")
          .download(file.storage_path);
        if (!data || data.size !== file.size_bytes || signal.aborted)
          return skip();
        const bytes = new Uint8Array(await data.arrayBuffer());
        if (digest(bytes) !== file.content_sha256) return skip();
        const { renderPreviewPage } = await import("./processing/pdf-renderer");
        const png = await renderPreviewPage(bytes, page);
        if (png && !signal.aborted)
          image = await savePagePreview(db, file, page, png);
      } finally {
        rendering = false;
      }
    }
    if (!image) return skip();
    return new Response(new Uint8Array(image), {
      headers: {
        "Content-Type": "image/webp",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
        "X-Source-Sha256": file.content_sha256,
        "X-Source-Page": String(page),
      },
    });
  } catch {
    // Optional preview only. The verified PDF remains authoritative.
    return skip();
  }
}
