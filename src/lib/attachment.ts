import type { ImapFlow } from "imapflow";
import { Buffer } from "node:buffer";
import { ToolError } from "./errors";
import { createHash } from "node:crypto";
import { downloadPdf } from "./pdf-download";
import { attachmentPart } from "./mime";
import { ToolContent } from "../mcp/tool";

const MAX_BYTES = 5 * 1024 * 1024;
const CHUNK = 16_000;
const supported = new Set([
  "application/pdf",
  "image/jpeg",
  "image/png",
  "text/plain",
  "text/csv",
]);

interface Request {
  uid: number;
  attachment_id: string;
  page: number;
  offset: number;
  format: "default" | "pdf" | "base64";
  chunk_size?: number;
}

function invalidPage(): never {
  throw new ToolError("INVALID_ARGUMENT", "Invalid attachment page or offset.");
}

function textResult(
  text: string,
  { page, offset }: Request,
  pages: number,
  pdf = false,
) {
  if (
    offset > text.length ||
    (offset && offset === text.length) ||
    /[\uDC00-\uDFFF]/.test(text.charAt(offset))
  )
    invalidPage();
  let end = Math.min(offset + CHUNK, text.length);
  if (/[\uDC00-\uDFFF]/.test(text.charAt(end))) end--;
  return {
    page,
    pages,
    offset,
    next:
      end < text.length
        ? { page, offset: end }
        : page < pages
          ? { page: page + 1, offset: 0 }
          : null,
    warning:
      pdf && !text.trim()
        ? "No extractable text on this page. It may be scanned or blank. OCR is unavailable."
        : undefined,
    untrusted_text: text.slice(offset, end),
  };
}

async function pdfPage(bytes: Buffer, args: Request) {
  try {
    const { getDocumentProxy } = await import("unpdf");
    const doc = await getDocumentProxy(bytes, {
      verbosity: 0,
      useWasm: false,
      useWorkerFetch: false,
      disableFontFace: true,
    });
    try {
      if (args.page > doc.numPages) invalidPage();
      const page = await doc.getPage(args.page);
      // PDF.js already applies bidi ordering. Keep its Unicode and line breaks.
      const { items } = await page.getTextContent();
      const text = items
        .map((item) =>
          "str" in item ? item.str + (item.hasEOL ? "\n" : "") : "",
        )
        .join("");
      return textResult(text, args, doc.numPages, true);
    } finally {
      await doc.loadingTask.destroy();
    }
  } catch (err) {
    if (err instanceof ToolError) throw err;
    throw new ToolError(
      "INVALID_ATTACHMENT",
      "Cannot extract this PDF. It may be encrypted or damaged.",
    );
  }
}

export async function readAttachment(client: ImapFlow, args: Request) {
  const uid = String(args.uid);
  const msg = await client.fetchOne(
    uid,
    { bodyStructure: true },
    { uid: true },
  );
  if (!msg || msg.uid !== args.uid)
    throw new ToolError("NOT_FOUND", "Message not found.");
  const part = attachmentPart(msg.bodyStructure, args.attachment_id);
  if (!part)
    throw new ToolError("NOT_FOUND", "Attachment not found on this message.");
  // Yahoo sometimes labels PDFs as generic binary data. The suffix only
  // selects the PDF path. All formats still require the decoded %PDF- signature.
  const mime =
    part.mime === "application/octet-stream" && /\.pdf$/i.test(part.filename)
      ? "application/pdf"
      : part.mime;
  if (!supported.has(mime))
    throw new ToolError(
      "UNSUPPORTED_ATTACHMENT",
      "Unsupported attachment type.",
    );
  if (args.format !== "default" && mime !== "application/pdf")
    throw new ToolError(
      "INVALID_ARGUMENT",
      "Original file formats require a PDF attachment.",
    );
  if (args.chunk_size !== undefined && args.format !== "base64")
    throw new ToolError(
      "INVALID_ARGUMENT",
      "chunk_size requires base64 format.",
    );
  if (
    (mime !== "application/pdf" || args.format !== "default") &&
    args.page !== 1
  )
    invalidPage();
  if (args.format === "pdf" && args.offset) invalidPage();
  if (mime.startsWith("image/") && args.offset) invalidPage();

  // Verify PDF transfer ranges before decoding. Other formats retain ImapFlow's
  // decoder with a one-byte sentinel for the decoded size limit.
  const pdf = mime === "application/pdf";
  const hash = pdf ? createHash("sha256") : undefined;
  const { content, meta } = pdf
    ? {
        content: downloadPdf(client, args.uid, part, MAX_BYTES),
        meta: undefined,
      }
    : await client.download(uid, part.id, {
        uid: true,
        maxBytes: MAX_BYTES + 1,
      });
  if (!content)
    throw new ToolError("NOT_FOUND", "Attachment no longer available.");
  // A small response must still enforce the limit on the entire file.
  // Retain only the requested bytes and signature for base64 pagination.
  const slice =
    args.format === "base64"
      ? Buffer.alloc(Math.min(args.chunk_size ?? 48 * 1024, MAX_BYTES))
      : undefined;
  const signature = Buffer.alloc(5);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of content) {
    const start = size;
    size += chunk.length;
    if (size > MAX_BYTES)
      throw new ToolError("ATTACHMENT_TOO_LARGE", "Attachment exceeds 5 MiB.");
    hash?.update(chunk);
    if (slice) {
      if (start < signature.length)
        signature.set(chunk.subarray(0, signature.length - start), start);
      const from = Math.max(start, args.offset);
      const to = Math.min(size, args.offset + slice.length);
      if (from < to)
        slice.set(chunk.subarray(from - start, to - start), from - args.offset);
    } else {
      chunks.push(chunk);
    }
  }
  const integrity = { sha256: hash?.digest("hex"), total_bytes: size };
  if (slice) {
    if (signature.toString() !== "%PDF-")
      throw new ToolError("INVALID_ATTACHMENT", "Invalid PDF signature.");
    if (args.offset >= size) invalidPage();
    const end = Math.min(size, args.offset + slice.length);
    return {
      filename: part.filename,
      mime_type: mime,
      ...integrity,
      base64_data: slice.toString("base64", 0, end - args.offset),
      offset: args.offset,
      next_offset: end < size ? end : null,
      complete: end === size,
    };
  }
  const bytes = Buffer.concat(chunks, size);
  if (
    mime === "application/pdf" &&
    bytes.subarray(0, 5).toString() === "%PDF-"
  ) {
    if (args.format === "pdf")
      return new ToolContent(
        [
          {
            type: "resource",
            resource: {
              uri: `urn:uuid:${crypto.randomUUID()}`,
              mimeType: mime,
              blob: bytes.toString("base64"),
            },
          },
        ],
        integrity,
      );
    return { ...(await pdfPage(bytes, args)), ...integrity };
  }
  if (
    (mime === "image/png" &&
      bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") ||
    (mime === "image/jpeg" && bytes.subarray(0, 3).toString("hex") === "ffd8ff")
  ) {
    return new ToolContent([
      { type: "image", mimeType: mime, data: bytes.toString("base64") },
    ]);
  }
  if (mime.startsWith("text/")) {
    try {
      const text = new TextDecoder(meta?.charset || "utf-8", {
        fatal: true,
        ignoreBOM: false,
      }).decode(bytes);
      if (!text.includes("\0")) return textResult(text, args, 1);
    } catch (err) {
      if (err instanceof ToolError) throw err;
    }
  }
  throw new ToolError(
    "INVALID_ATTACHMENT",
    "Invalid attachment format or text encoding.",
  );
}
