import { Buffer } from "node:buffer";
import { z } from "zod";
import { ToolError } from "./errors";

// Bound requests and the staged D1 row, including MIME/base64 overhead.
export const MAX_OUTBOUND_PDF_BYTES = 256 * 1024;
const MAX_ENCODED = 4 * Math.ceil(MAX_OUTBOUND_PDF_BYTES / 3);
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

const outboundPdfSchema = z.strictObject({
  filename: z.string().min(5).max(180).describe("Original PDF filename, including .pdf. No path."),
  content_base64: z.string().min(8).max(MAX_ENCODED)
    .describe("Exact PDF bytes as standard padded base64. No URLs, data URI, or whitespace."),
});

export const attachmentFields = {
  pdf_attachment: outboundPdfSchema.optional(),
  attachments: z.array(outboundPdfSchema).length(1).optional()
    .describe("Alternative to pdf_attachment. Supply exactly one PDF, using only one of the two fields."),
};

export interface OutboundPdf {
  filename: string;
  contentBase64: string;
  sizeBytes: number;
}

export function resolveOutboundPdf(
  fields: z.infer<z.ZodObject<typeof attachmentFields>>,
): OutboundPdf | undefined {
  if (fields.pdf_attachment && fields.attachments) {
    throw new ToolError("INVALID_ARGUMENT", "Use either pdf_attachment or attachments for one PDF.");
  }
  const input = fields.pdf_attachment ?? fields.attachments?.[0];
  if (!input) return undefined;
  const { filename, content_base64: encoded } = input;
  if (filename.trim() !== filename || !/\.pdf$/iu.test(filename) ||
      /[/\\\p{Cc}\p{Cs}\u2028\u2029]/u.test(filename) ||
      Buffer.byteLength(filename, "utf8") > 180) {
    throw new ToolError("INVALID_ARGUMENT", "Use a PDF filename without a path or control characters (up to 180 UTF-8 bytes).");
  }
  if (encoded.length % 4 !== 0 || !BASE64.test(encoded) || /\s/.test(encoded)) {
    throw new ToolError("INVALID_ARGUMENT", "PDF bytes must be standard padded base64.");
  }
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.toString("base64") !== encoded) {
    throw new ToolError("INVALID_ARGUMENT", "PDF bytes must be canonical base64.");
  }
  if (bytes.length > MAX_OUTBOUND_PDF_BYTES) {
    throw new ToolError("INVALID_ARGUMENT", "The PDF exceeds the 256 KiB attachment limit.");
  }
  if (!bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
    throw new ToolError("INVALID_ARGUMENT", "The attachment does not have a PDF signature.");
  }
  return { filename, contentBase64: encoded, sizeBytes: bytes.length };
}

/** Only metadata may reach the confirmation preview; never include raw bytes. */
export function pdfPreview(attachment: OutboundPdf | undefined) {
  if (!attachment) return {};
  return {
    attachments: [{
      filename: attachment.filename,
      content_type: "application/pdf" as const,
      size_bytes: attachment.sizeBytes,
    }],
  };
}
