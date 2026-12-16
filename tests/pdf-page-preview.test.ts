import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import sharp from "sharp";
import { samplePdf } from "./pdf-fixture";
import {
  pagePreviewResponse,
  previewPath,
  previewPaths,
} from "../src/server/pdf-page-preview";
import type { TransferDb } from "../src/server/file-transfer";

function fixture() {
  const bytes = samplePdf(2);
  const file = {
    storage_path: "private/a.pdf",
    content_sha256: createHash("sha256").update(bytes).digest("hex"),
    size_bytes: bytes.length,
    mime_type: "application/pdf",
  };
  const files = new Map([[file.storage_path, Buffer.from(bytes)]]);
  const reads: string[] = [];
  const db = {
    storage: {
      from: (bucket: string) => {
        assert.equal(bucket, "packet-files");
        return {
          download: async (path: string) => {
            reads.push(path);
            const content = files.get(path);
            return {
              data: content ? new Blob([new Uint8Array(content)]) : null,
            };
          },
          upload: async (path: string, data: Buffer) => {
            files.set(path, Buffer.from(data));
            return { error: null };
          },
        };
      },
    },
  } as unknown as TransferDb;
  const get = (page: number) =>
    pagePreviewResponse(db, file, page, new AbortController().signal);
  return { get, files, reads, file };
}

test("an old file renders the requested physical page once and reuses only its private preview", async () => {
  const { get, reads, file } = fixture();
  const response = await get(2);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("X-Source-Sha256"), file.content_sha256);
  assert.equal(response.headers.get("X-Source-Page"), "2");
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  const image = Buffer.from(await response.arrayBuffer());
  assert.equal((await sharp(image).metadata()).format, "webp");
  assert.ok((await sharp(image).stats()).channels[0].stdev > 1);
  reads.length = 0;
  assert.deepEqual(Buffer.from(await (await get(2)).arrayBuffer()), image);
  assert.deepEqual(reads, [previewPath(file.storage_path, 2)]);
  assert.ok(previewPaths(file.storage_path).includes(reads[0]));
});

test("wrong page, corrupted preview and replaced source never display stale pixels", async () => {
  const { get, files, file } = fixture();
  assert.equal((await get(1)).status, 200);
  const key = previewPath(file.storage_path, 1);
  const saved = files.get(key)!;
  files.delete(file.storage_path);
  files.set(previewPath(file.storage_path, 2), saved);
  assert.equal((await get(2)).status, 204);
  files.set(key, Buffer.from(saved).fill(0, 33));
  assert.equal((await get(1)).status, 204);
  files.set(key, saved);
  file.content_sha256 = "0".repeat(64);
  assert.equal((await get(1)).status, 204);
});

test("invalid requests skip storage and bad original checksums never populate a preview", async () => {
  const { get, files, file, reads } = fixture();
  for (const page of [NaN, 0, 1.5, 41])
    assert.equal((await get(page)).status, 204);
  file.mime_type = "image/png";
  assert.equal((await get(1)).status, 204);
  assert.deepEqual(reads, []);
  file.mime_type = "application/pdf";
  files.get(file.storage_path)!.fill(0);
  assert.equal((await get(1)).status, 204);
  assert.equal(files.size, 1);
});
