import { Buffer } from "node:buffer";
import type { ImapFlow } from "imapflow";
import { ToolError } from "./errors";
import { IMAP_CHUNK_BYTES } from "./imap";
import { decodeTransfer, type BodyPart } from "./mime";

function incomplete(): never {
  throw new ToolError(
    "IMAP_FETCH_INCOMPLETE",
    "Could not verify the entire PDF part. Retry the request.",
  );
}

// ImapFlow.download accepts a short BODY window as EOF, even in the middle
// of a part. Check every transfer-encoded range before feeding it to the decoder.
async function windowBytes(
  client: ImapFlow,
  uid: number,
  key: string,
  start: number,
  expected: number,
  last: boolean,
) {
  // Probe one extra byte at the declared end to detect understated sizes.
  const maxLength = last ? expected + 1 : expected;
  for (let attempt = 0; attempt < 2; attempt++) {
    const row = await client.fetchOne(
      String(uid),
      {
        uid: true,
        bodyParts: [{ key, start, maxLength }],
      },
      { uid: true },
    );
    if (!row || row.uid !== uid) continue;
    // ImapFlow exposes the echoed IMAP origin as a non-enumerable field.
    const origin = (
      row as { partialOrigins?: Map<string, number> }
    ).partialOrigins?.get(key);
    if (origin !== undefined && origin !== start) continue;
    const chunk = row.bodyParts?.get(key);
    if (chunk?.length === expected) return chunk;
  }
  return incomplete();
}

export async function* downloadPdf(
  client: ImapFlow,
  uid: number,
  part: BodyPart,
  limit: number,
) {
  const { size, encoding, id } = part;
  if (size === undefined || !Number.isSafeInteger(size) || size <= 0)
    incomplete();
  // Bound pathological whitespace / soft breaks as well as decoded bytes.
  if (size > 4 * limit)
    throw new ToolError(
      "ATTACHMENT_TOO_LARGE",
      "Encoded PDF exceeds the transfer budget.",
    );
  let carry = "";
  for (let start = 0; start < size; start += IMAP_CHUNK_BYTES) {
    const length = Math.min(IMAP_CHUNK_BYTES, size - start);
    const last = start + length === size;
    const raw = await windowBytes(client, uid, id, start, length, last);
    if (encoding === "base64") {
      const text = carry + raw.toString("latin1").replace(/[ \t\r\n]/g, "");
      // Hold a final quartet until EOF so padding followed by CRLF is valid.
      const end = last
        ? text.length
        : Math.max(0, text.length - 4 - (text.length % 4));
      const block = text.slice(0, end);
      carry = text.slice(end);
      if (
        block.length % 4 ||
        /[^A-Za-z0-9+/]/.test(block.replace(/={1,2}$/, "")) ||
        (!last && block.includes("="))
      )
        incomplete();
      yield Buffer.from(block, "base64");
    } else if (encoding === "quoted-printable") {
      const text = carry + raw.toString("latin1");
      const pending = /=(?:\r|[0-9a-fA-F])?$/.exec(text);
      if (last && pending) incomplete();
      carry = pending?.[0] ?? "";
      yield Buffer.from(
        decodeTransfer(
          Buffer.from(text.slice(0, text.length - carry.length), "latin1"),
          encoding,
        ),
      );
    } else if (!encoding || ["7bit", "8bit", "binary"].includes(encoding)) {
      yield raw;
    } else {
      throw new ToolError(
        "INVALID_ATTACHMENT",
        "Unsupported PDF transfer encoding.",
      );
    }
  }
}
