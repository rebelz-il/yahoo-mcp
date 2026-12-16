import { Buffer } from "node:buffer";
import { z } from "zod";
import type { Env } from "../types";
import { ToolError } from "./errors";
import { chunkKey, digest, mailBucket, UPLOAD_TTL_MS } from "./mail-storage";

export const MAX_MAIL_BYTES = 15_000_000;
export const CHUNK_BYTES = 256 * 1024;
const MAX_FILES = 10;
const MAX_CHUNKS = 128;
const filename = z.string().min(3).max(180).describe("Original filename including its extension, without a path.");
export const encodedChunk = z.string().min(4).max(4 * Math.ceil(CHUNK_BYTES / 3))
  .describe("Standard padded base64 of up to 256 KiB. No data URI or whitespace.");
const inline = z.strictObject({ filename, content_base64: encodedChunk });
const uploaded = z.strictObject({
  filename,
  chunk_ids: z.array(z.uuid()).min(1).max(MAX_CHUNKS).describe("In original byte order."),
  size_bytes: z.number().int().positive().max(MAX_MAIL_BYTES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/).describe("Lowercase SHA-256 of the complete original file."),
});

export const attachmentFields = {
  pdf_attachment: inline.optional().describe("Compatibility field for one inline PDF only."),
  attachments: z.array(z.union([inline, uploaded])).min(1).max(MAX_FILES).optional()
    .describe("Up to 10 files, 15,000,000 bytes combined. For larger files use upload_attachment_chunk first."),
};

export interface OutboundFile {
  filename: string;
  contentType: string;
  bytes: Buffer;
}

function invalid(message: string): never {
  throw new ToolError("INVALID_ARGUMENT", message);
}

export function decodeChunk(encoded: string): Buffer {
  const bytes = Buffer.from(encoded, "base64");
  if (!bytes.length || bytes.length > CHUNK_BYTES || bytes.toString("base64") !== encoded) {
    invalid("Supply canonical padded base64 of 1 to 262144 bytes per chunk.");
  }
  return bytes;
}

function fileType(name: string, bytes: Buffer): string {
  if (name.trim() !== name || /[/\\\p{Cc}\p{Cs}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(name) ||
      Buffer.byteLength(name, "utf8") > 180 || name.lastIndexOf(".") < 1) {
    invalid("Use a filename without paths or control characters (up to 180 UTF-8 bytes).");
  }
  const ext = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  const starts = (hex: string) => bytes.subarray(0, hex.length / 2).toString("hex") === hex;
  // Signature checks only. Never unpack archives or parse active document content.
  const zip = starts("504b0304");
  const ole = starts("d0cf11e0a1b11ae1");
  const types: Record<string, string | false> = {
    pdf: starts("255044462d") && "application/pdf",
    png: starts("89504e470d0a1a0a") && "image/png",
    jpg: starts("ffd8ff") && "image/jpeg",
    jpeg: starts("ffd8ff") && "image/jpeg",
    gif: (starts("474946383761") || starts("474946383961")) && "image/gif",
    webp: starts("52494646") && bytes.toString("latin1", 8, 12) === "WEBP" && "image/webp",
    zip: (zip || starts("504b0506")) && "application/zip",
    docx: zip && "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xlsx: zip && "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    doc: ole && "application/msword",
    xls: ole && "application/vnd.ms-excel",
  };
  const type = Object.hasOwn(types, ext) && types[ext];
  if (!type) invalid("Unsupported extension or file signature. Use PDF, PNG, JPEG, GIF, WebP, Word, Excel or ZIP.");
  return type;
}

async function readUpload(env: Env, clientId: string, file: z.infer<typeof uploaded>): Promise<Buffer> {
  const bucket = mailBucket(env);
  const result = Buffer.alloc(file.size_bytes);
  let offset = 0;
  // Bound simultaneous reads and memory while retaining the original order.
  for (let i = 0; i < file.chunk_ids.length; i += 4) {
    const chunks = await Promise.all(file.chunk_ids.slice(i, i + 4).map(async (id) => {
      const obj = await bucket.get(chunkKey(clientId, id));
      if (!obj) invalid("Attachment chunk missing or expired. Upload the file again.");
      if (Date.now() - obj.uploaded.getTime() >= UPLOAD_TTL_MS || obj.size > CHUNK_BYTES) {
        await obj.body.cancel();
        invalid("Invalid or expired attachment chunk. Upload the file again.");
      }
      return new Uint8Array(await obj.arrayBuffer());
    }));
    for (const chunk of chunks) {
      if (offset + chunk.length > result.length) invalid("Attachment exceeds its declared size.");
      result.set(chunk, offset);
      offset += chunk.length;
    }
  }
  if (offset !== result.length || digest(result) !== file.sha256) {
    invalid("Attachment length or SHA-256 mismatch. Check the source and chunk order.");
  }
  return result;
}

export async function resolveAttachments(env: Env, clientId: string, fields: z.infer<z.ZodObject<typeof attachmentFields>>) {
  if (fields.pdf_attachment && fields.attachments) invalid("Use either pdf_attachment or attachments.");
  const inputs = fields.attachments ?? (fields.pdf_attachment ? [fields.pdf_attachment] : []);
  const keys: string[] = [];
  const files: OutboundFile[] = [];
  const names = new Set<string>();
  let total = 0;
  for (const input of inputs) {
    const name = input.filename.normalize("NFC").toLowerCase();
    if (names.has(name)) invalid("Give each attachment a distinct filename.");
    names.add(name);
    if ("chunk_ids" in input) {
      if (keys.length + input.chunk_ids.length > MAX_CHUNKS) invalid("Use at most 128 chunks per message.");
      keys.push(...input.chunk_ids.map((id) => chunkKey(clientId, id)));
      if (total + input.size_bytes > MAX_MAIL_BYTES) invalid("Attachments exceed 15 MB combined.");
    }
    const bytes = "content_base64" in input ? decodeChunk(input.content_base64) : await readUpload(env, clientId, input);
    total += bytes.length;
    if (total > MAX_MAIL_BYTES) invalid("Attachments exceed 15 MB combined.");
    const contentType = fileType(input.filename, bytes);
    if (fields.pdf_attachment && contentType !== "application/pdf") invalid("pdf_attachment requires a PDF.");
    files.push({ filename: input.filename, contentType, bytes });
  }
  const preview = files.length ? {
    attachments: files.map((f) => ({ filename: f.filename, content_type: f.contentType, size_bytes: f.bytes.length })),
  } : {};
  return { files, preview, keys: [...new Set(keys)] };
}
