import { createHash, randomUUID } from "node:crypto";
import { FormData } from "undici";
import { MatchDraftError } from "./match-draft";

type AttachmentSource = {
  getAttachmentMetadata: (entry: number) => Promise<Record<string, unknown>>;
  readAttachmentFile: (entry: number, name: string) => Promise<Response>;
  uploadDraftAttachments: (body: FormData) => Promise<Record<string, unknown>>;
};

async function readFile(response: Response, remaining: number) {
  const reader = response.body?.getReader();
  if (!response.ok || !reader)
    throw new MatchDraftError(
      "A receipt attachment could not be read. No draft was created.",
    );
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      remaining -= value.byteLength;
      if (remaining < 0)
        throw new MatchDraftError(
          "The attachments are too large to combine. No draft was created.",
        );
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const bytes = Buffer.concat(chunks);
  if (!bytes.length)
    throw new MatchDraftError(
      "A receipt attachment is empty. No draft was created.",
    );
  return bytes;
}

// Only the selected GRPOs supply entries. Never PATCH an existing group.
export async function draftAttachmentEntry(
  entries: number[],
  client: AttachmentSource,
) {
  const ids = [...new Set(entries)];
  if (ids.some((id) => !Number.isSafeInteger(id) || id <= 0))
    throw new MatchDraftError("Invalid receipt attachment reference.");
  if (ids.length <= 1) return ids[0];
  const hashes = new Set<string>();
  const form = new FormData();
  let remaining = 100 * 1024 * 1024;
  const prefix = randomUUID();
  for (const id of ids) {
    const meta = await client.getAttachmentMetadata(id);
    const lines = meta.Attachments2_Lines;
    if (meta.AbsoluteEntry !== id || !Array.isArray(lines) || !lines.length)
      throw new MatchDraftError(
        "Receipt attachments could not be verified. No draft was created.",
      );
    const names = new Set<string>();
    for (const line of lines) {
      const name = line?.FileName,
        ext = line?.FileExtension;
      if (
        typeof name !== "string" ||
        !name.trim() ||
        name.length > 240 ||
        /[\x00-\x1f/\\]/.test(name) ||
        typeof ext !== "string" ||
        !/^\w{1,12}$/.test(ext)
      )
        throw new MatchDraftError(
          "An attachment name could not be verified. No draft was created.",
        );
      const file = name + "." + ext;
      if (names.has(file.toLowerCase()))
        throw new MatchDraftError(
          "A receipt has repeated file names. Check its attachments before creating a draft.",
        );
      names.add(file.toLowerCase());
      const bytes = await readFile(
        await client.readAttachmentFile(id, file),
        remaining,
      );
      remaining -= bytes.length;
      if (
        ext.toLowerCase() === "pdf" &&
        bytes.subarray(0, 5).toString() !== "%PDF-"
      )
        throw new MatchDraftError(
          "A receipt PDF could not be verified. No draft was created.",
        );
      const hash = createHash("sha256").update(bytes).digest("hex");
      if (hashes.has(hash)) continue;
      hashes.add(hash);
      // SAP stores files in a shared directory. Use fresh names even for same-name, different files.
      const safeName = name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
      form.append(
        "files",
        new Blob([bytes]),
        `${prefix}-${hashes.size}-${safeName}.${ext}`,
      );
    }
  }
  const saved = await client.uploadDraftAttachments(form);
  const entry = Number(saved.AbsoluteEntry);
  if (
    !Number.isSafeInteger(entry) ||
    entry <= 0 ||
    ids.includes(entry) ||
    !Array.isArray(saved.Attachments2_Lines) ||
    saved.Attachments2_Lines.length !== hashes.size
  )
    throw new MatchDraftError(
      "SAP did not confirm all receipt attachments. No draft was created.",
    );
  return entry;
}
