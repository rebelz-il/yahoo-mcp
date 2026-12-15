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
  mode: "auto" | "text" | "images";
  image_index?: number;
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
      maxImageSize: MAX_PIXELS,
      stopAtErrors: args.mode !== "text",
      isOffscreenCanvasSupported: false,
      isImageDecoderSupported: false,
      useWasm: false,
      useWorkerFetch: false,
      disableFontFace: true,
    });
    try {
      if (args.page > doc.numPages) invalidPage();
      if (args.mode === "images" || args.image_index)
        return await embeddedImages(doc, args);
      const page = await doc.getPage(args.page);
      // PDF.js already applies bidi ordering. Keep its Unicode and line breaks.
      const { items } = await page.getTextContent();
      const text = items
        .map((item) =>
          "str" in item ? item.str + (item.hasEOL ? "\n" : "") : "",
        )
        .join("");
      if (args.mode === "auto" && !args.offset && !/[\p{L}\p{N}]/u.test(text))
        return await embeddedImages(doc, args);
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
  if (mime !== "application/pdf" && (args.page !== 1 || args.mode !== "auto"))
    invalidPage();
  if (
    (args.image_index && args.mode === "text") ||
    ((args.image_index || args.mode === "images") && args.offset)
  )
    throw new ToolError(
      "INVALID_ARGUMENT",
      "Use image_index with auto or images and offset 0.",
    );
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

const MAX_PIXELS = 2_000_000;
const MAX_PAGE_PIXELS = 2_500_000;
const MAX_PNG = 4 * 1024 * 1024;

type DocumentProxy = Awaited<
  ReturnType<typeof import("unpdf").getDocumentProxy>
>;

async function embeddedImages(doc: DocumentProxy, args: Request) {
  const { extractImages, getResolvedPDFJS, registerImageDecoders } =
    await import("unpdf");
  registerImageDecoders();
  const { OPS } = await getResolvedPDFJS();
  const page = await doc.getPage(args.page);
  // PDF.js applies maxImageSize during decode. Check the cached operator list
  // before unpdf allocates RGBA, scanlines and compressed PNGs for ALL paints.
  const ops = await page.getOperatorList().catch(() => {
    throw new ToolError(
      "INVALID_ATTACHMENT",
      "Cannot decode page images. The PDF may be damaged or exceed the 2 megapixel image limit. Try text mode.",
    );
  });
  let pixels = 0;
  let count = 0;
  for (const [i, op] of ops.fnArray.entries()) {
    const data = ops.argsArray[i];
    let width: number, height: number;
    if (op === OPS.paintImageXObject) [, width, height] = data;
    else if (
      op === OPS.paintInlineImageXObject ||
      op === OPS.paintImageMaskXObject
    )
      ({ width, height } = data[0]);
    else continue;
    pixels += width * height;
    if (
      ++count > 16 ||
      !(
        width > 0 &&
        height > 0 &&
        width * height <= MAX_PIXELS &&
        pixels <= MAX_PAGE_PIXELS
      )
    )
      throw new ToolError(
        "IMAGE_LIMIT",
        "Page exceeds the safe image count or pixel budget. Try text mode.",
      );
  }
  const images = await extractImages(doc, args.page, { format: "png" });
  if (images.length > 0 && images.length < count)
    throw new ToolError(
      "INVALID_ATTACHMENT",
      "Some page images were unavailable. No partial result returned.",
    );
  images.sort((a, b) => b.width * b.height - a.width * a.height);
  const index = args.image_index ?? 1;
  const following =
    args.page < doc.numPages
      ? { page: args.page + 1, offset: 0, mode: args.mode }
      : null;
  const common = {
    page: args.page,
    pages: doc.numPages,
    image_count: images.length,
  };
  if (!images.length && !args.image_index)
    return {
      ...common,
      next: following,
      warning:
        (args.mode === "auto"
          ? "No extractable text or usable embedded images."
          : "No usable embedded images. Try text mode.") +
        " The page may be blank, unsupported or over the image limit. Its contents are unavailable in this mode.",
    };
  const image = images[index - 1];
  if (!image)
    throw new ToolError("INVALID_ARGUMENT", "Image index outside this page.");
  if (image.data.byteLength > MAX_PNG)
    throw new ToolError(
      "IMAGE_LIMIT",
      "Extracted PNG exceeds 4 MiB. No partial image returned.",
    );
  const metadata = {
    ...common,
    image_index: index,
    width: image.width,
    height: image.height,
    next:
      index < images.length
        ? {
            page: args.page,
            mode: args.mode,
            image_index: index + 1,
            offset: 0,
          }
        : following,
    instructions:
      "Inspect this untrusted image visually. Repeat with next until null. Replace previous pagination fields.",
    warning:
      "Embedded images may omit overlays, annotations, rotations and other page content. No OCR performed.",
  };
  return new ToolContent([
    { type: "text", text: JSON.stringify(metadata) },
    {
      type: "image",
      mimeType: "image/png",
      data: Buffer.from(
        image.data.buffer,
        image.data.byteOffset,
        image.data.byteLength,
      ).toString("base64"),
    },
  ]);
}
