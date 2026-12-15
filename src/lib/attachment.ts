import type { ImapFlow } from "imapflow";
import { Buffer } from "node:buffer";
import { ToolError } from "./errors";
import { listAttachments } from "./mime";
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
  const part = listAttachments(msg.bodyStructure).find(
    (p) => p.attachment_id === args.attachment_id,
  );
  if (!part)
    throw new ToolError("NOT_FOUND", "Attachment not found on this message.");
  const { mime } = part;
  if (!supported.has(mime))
    throw new ToolError(
      "UNSUPPORTED_ATTACHMENT",
      "Unsupported attachment type.",
    );
  if (mime !== "application/pdf" && args.page !== 1) invalidPage();
  if (mime.startsWith("image/") && args.offset) invalidPage();

  // BODYSTRUCTURE reports transfer-encoded size. Limit decoded bytes, with one
  // extra byte so ImapFlow's truncation cannot look like a successful read.
  const { content, meta } = await client.download(uid, part.attachment_id, {
    uid: true,
    maxBytes: MAX_BYTES + 1,
  });
  if (!content)
    throw new ToolError("NOT_FOUND", "Attachment no longer available.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of content) {
    size += chunk.length;
    if (size > MAX_BYTES)
      throw new ToolError("ATTACHMENT_TOO_LARGE", "Attachment exceeds 5 MiB.");
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, size);
  if (mime === "application/pdf" && bytes.subarray(0, 5).toString() === "%PDF-")
    return pdfPage(bytes, args);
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
