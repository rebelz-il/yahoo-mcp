import { Buffer } from "node:buffer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToolError } from "../src/lib/errors";
import { FakeR2 } from "./helpers/fake-r2";
import { digest, messageKey, UPLOAD_TTL_MS } from "../src/lib/mail-storage";
import { CHUNK_BYTES, MAX_MAIL_BYTES } from "../src/lib/outbound-attachment";
import { purgeExpiredPending, PENDING_TTL_MS } from "../src/lib/pending";
import { FakeImapFlow } from "./helpers/fake-imap";
import { FakeSmtp } from "./helpers/fake-smtp";
import { yahooFolders } from "./helpers/fixtures";
import { PROPS, startHarness, type Harness } from "./helpers/harness";

vi.mock("imapflow", async () => {
  const { FakeImapFlow } = await import("./helpers/fake-imap");
  return { ImapFlow: FakeImapFlow };
});

vi.mock("../src/lib/smtp", async () => {
  const { FakeSmtp } = await import("./helpers/fake-smtp");
  return { sendRaw: (...a: Parameters<typeof FakeSmtp.sendRaw>) => FakeSmtp.sendRaw(...a) };
});

let h: Harness;
let bucket: FakeR2;

beforeEach(async () => {
  FakeImapFlow.reset(yahooFolders());
  FakeSmtp.reset();
  bucket = new FakeR2();
  h = await startHarness({ MAIL_FILES: bucket.binding, SEND_ENABLED: "true", YAHOO_USER: "me@yahoo.com" });
});

afterEach(async () => {
  await h.close();
});

type Staged = {
  confirm_token: string;
  expires_at: string;
  preview: Record<string, unknown>;
  next_step: string;
};
const SEND_TOOLS = [
  "upload_attachment_chunk",
  "send_message",
  "reply_message",
  "forward_message",
  "confirm_send",
  "cancel_send",
];

describe("SEND_ENABLED gate and annotations", () => {
  it("registers the send tools only when SEND_ENABLED is true", async () => {
    const names = (await h.client.listTools()).tools.map((t) => t.name);
    for (const n of SEND_TOOLS) expect(names).toContain(n);

    await h.close();
    h = await startHarness({ SEND_ENABLED: "false" });
    const without = (await h.client.listTools()).tools.map((t) => t.name);
    for (const n of SEND_TOOLS) expect(without).not.toContain(n);
  });

  it("marks only confirm_send destructive and open-world, and cancel_send idempotent", async () => {
    const by = Object.fromEntries(
      (await h.client.listTools()).tools.map((t) => [t.name, t.annotations]),
    );
    for (const n of ["send_message", "reply_message", "forward_message"]) {
      expect(by[n]).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      });
    }
    expect(by.confirm_send).toMatchObject({
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
    expect(by.cancel_send).toMatchObject({
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(
      (await h.client.listTools()).tools.find((t) => t.name === "confirm_send")!
        .description,
    ).toContain("ONLY call this after the user has explicitly confirmed");
  });
});

describe("send_message (phase one)", () => {
  it("stores the rendered message and returns a preview and token without touching SMTP", async () => {
    const { data } = await h.call("send_message", {
      to: ["Sam <sam@example.com>"],
      cc: ["cc@example.com"],
      bcc: ["hidden@example.com"],
      subject: "Thursday",
      body_text: "I'm available Thursday.",
    });
    const d = data as Staged;
    expect(d.confirm_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const ttl = new Date(d.expires_at).getTime() - Date.now();
    expect(ttl).toBeGreaterThan(PENDING_TTL_MS - 5_000);
    expect(ttl).toBeLessThanOrEqual(PENDING_TTL_MS);
    expect(d.preview).toEqual({
      kind: "send",
      to: ["Sam <sam@example.com>"],
      cc: ["cc@example.com"],
      bcc: ["hidden@example.com"],
      subject: "Thursday",
      body_text: "I'm available Thursday.",
    });
    expect(d.next_step).toContain("confirm_send");
    expect(FakeSmtp.sent).toHaveLength(0);
    expect(FakeImapFlow.calls).not.toContain("connect");

    const row = h.db.pending.get(d.confirm_token)!;
    expect(row.client_id).toBe(PROPS.clientId);
    const mime = new TextDecoder().decode(row.mime);
    expect(mime).toContain("From: me@yahoo.com\r\n");
    expect(mime).toContain("Bcc: hidden@example.com\r\n");
    expect(h.db.rows.at(-1)).toMatchObject({
      tool: "send_message",
      outcome: "ok",
    });
  });

  it("rejects bad addresses before storing anything", async () => {
    const { raw, data } = await h.call("send_message", {
      to: ["nope"],
      subject: "x",
      body_text: "y",
    });
    expect(raw.isError).toBe(true);
    expect(String(data).startsWith("INVALID_ARGUMENT:")).toBe(true);
    expect(h.db.pending.size).toBe(0);
  });
});

describe("outbound PDF attachment", () => {
  const filename = "אישור זכאות עם שם ארוך.pdf";
  const bytes = Buffer.from("%PDF-1.7\n" + "sample test bytes\n".repeat(12) + "%%EOF\n");
  const content_base64 = bytes.toString("base64");
  const message = {
    to: ["sam@example.com"],
    bcc: ["hidden@example.com"],
    subject: "Attachment test",
    body_text: "Plain version",
    body_html: "<p>HTML version</p>",
  };

  const file = { filename, content_base64 };
  it.each([
    { pdf_attachment: file },
    { attachments: [file] },
  ])("preserves the approved PDF through SMTP and excludes it from audit digests (case %#)", async (fields) => {
    const staged = await h.call("send_message", {
      ...message, ...fields,
    });
    const d = staged.data as Staged;
    expect(staged.raw.isError).not.toBe(true);
    expect(d.preview.attachments).toEqual([
      { filename, content_type: "application/pdf", size_bytes: bytes.length },
    ]);
    expect(JSON.stringify(d)).not.toContain(content_base64);
    expect(FakeSmtp.sent).toHaveLength(0);

    const sent = await h.call("confirm_send", { confirm_token: d.confirm_token });
    expect(sent.data).toMatchObject({ sent: true, attachments: d.preview.attachments });
    const raw = FakeSmtp.sent[0].raw;
    expect(raw).toContain("Content-Type: multipart/mixed;");
    expect(raw).toContain("Content-Type: multipart/alternative;");
    expect(raw).toContain("Plain version");
    expect(raw).toContain("<p>HTML version</p>");
    expect(raw).not.toContain("Bcc:");
    const disposition = raw.match(/filename\*\d+\*=([^;\r\n]+)/g)!;
    const encodedName = disposition.map((part) => part.split("=")[1]).join("").slice("UTF-8''".length);
    expect(decodeURIComponent(encodedName)).toBe(filename);
    const encoded = raw.split("Content-Type: application/pdf\r\n")[1]
      .split("\r\n\r\n")[1].split("\r\n--")[0];
    expect(encoded.split("\r\n").every((line) => line.length <= 76)).toBe(true);
    expect(Buffer.from(encoded.replace(/\r\n/g, ""), "base64")).toEqual(bytes);
    expect(h.db.pending.has(d.confirm_token)).toBe(false);

    // No private filename or raw bytes enter the audit digest.
    const pdfDigest = h.db.rows.find((row) => row.tool === "send_message")!.args_digest;
    await h.call("send_message", { ...message, body_html: undefined });
    expect(h.db.rows.at(-1)!.args_digest).toBe(pdfDigest);
  });

  it("advertises both PDF inputs on new messages and replies", async () => {
    const { tools } = await h.client.listTools();
    for (const name of ["send_message", "reply_message"]) {
      const schema = tools.find((tool) => tool.name === name)!.inputSchema;
      expect(schema.properties).toMatchObject({
        pdf_attachment: { type: "object" },
        attachments: { type: "array", minItems: 1, maxItems: 10 },
      });
    }
  });

  it.each([
    { attachment: file },
    { pdf_attachement: file },
    { attachments: [] },
    { attachments: [file, file] },
    { attachments: [{ filename, content_base64: "ZmFrZWZpbGU=" }] },
    { attachments: [file], pdf_attachment: file },
  ])("rejects invalid attachment fields before issuing a token (case %#)", async (fields) => {
    for (const [name, args] of [
      ["send_message", message],
      ["reply_message", { uid: 102, body_text: "See attached" }],
    ] as const) {
      const { raw } = await h.call(name, { ...args, ...fields });
      expect(raw.isError).toBe(true);
      expect(h.db.pending.size).toBe(0);
    }
    expect(FakeSmtp.sent).toHaveLength(0);
  });

  it("rejects explicit attachments on a text-only forward", async () => {
    const { raw } = await h.call("forward_message", {
      uid: 102, to: message.to, attachments: [file],
    });
    expect(raw.isError).toBe(true);
    expect(h.db.pending.size).toBe(0);
  });

  it.each([
    ["../../private.pdf", content_base64],
    ["bad\r\nBcc: a@example.com.pdf", content_base64],
    ["wrong.pdf", Buffer.from("ordinary non-PDF bytes").toString("base64")],
    ["invalid.pdf", "%%%%===="],
    ["big.pdf", Buffer.concat([Buffer.from("%PDF-"), Buffer.alloc(256 * 1024 - 4)]).toString("base64")],
  ])("rejects unsafe or unsupported input before staging: %s", async (filename, content_base64) => {
    const { raw } = await h.call("send_message", { ...message, pdf_attachment: { filename, content_base64 } });
    expect(raw.isError).toBe(true);
    expect(h.db.pending.size).toBe(0);
    expect(FakeSmtp.sent).toHaveLength(0);
  });
});

describe("confirm_send and cancel_send (phase two)", () => {
  async function staged(): Promise<Staged> {
    const { data } = await h.call("send_message", {
      to: ["sam@example.com"],
      bcc: ["hidden@example.com"],
      subject: "Hello",
      body_text: "Body",
    });
    return data as Staged;
  }

  it("sends over SMTP with the full recipient envelope, files a copy in Sent, and burns the token", async () => {
    const s = await staged();
    const { data } = await h.call("confirm_send", {
      confirm_token: s.confirm_token,
    });
    expect(data).toMatchObject({
      sent: true,
      kind: "send",
      to: ["sam@example.com"],
      bcc_count: 1,
      subject: "Hello",
      message_id: expect.stringMatching(/^<[0-9a-f-]{36}@yahoo\.com>$/),
      accepted: 2,
      rejected: [],
      saved_to_sent: true,
    });
    expect(FakeSmtp.sent).toHaveLength(1);
    expect(FakeSmtp.sent[0].envelope).toEqual({
      from: "me@yahoo.com",
      to: ["sam@example.com", "hidden@example.com"],
    });
    expect(FakeSmtp.sent[0].raw).toContain("Subject: Hello\r\n");

    // The Bcc recipient is in RCPT TO (asserted above) but the header never crosses the wire;
    // the Sent copy keeps it so the sender can see who was blind-copied.
    expect(FakeSmtp.sent[0].raw).not.toMatch(/^bcc:/im);
    const sent = FakeImapFlow.folder("Sent").messages;
    expect(sent).toHaveLength(1);
    expect(sent[0].flags).toEqual(["\\Seen"]);
    expect(sent[0].raw).toContain("Bcc: hidden@example.com\r\n");
    expect((sent[0].raw ?? "").replace(/^Bcc:[^\r]*\r\n/im, "")).toBe(
      FakeSmtp.sent[0].raw,
    );

    expect(h.db.pending.size).toBe(0);
    const again = await h.call("confirm_send", {
      confirm_token: s.confirm_token,
    });
    expect(String(again.data).startsWith("CONFIRM_TOKEN_INVALID:")).toBe(true);
    expect(FakeSmtp.sent).toHaveLength(1);
    expect(
      h.db.rows.filter((r) => r.tool === "confirm_send").map((r) => r.outcome),
    ).toEqual(["ok", "error"]);
  });

  it("cancel_send discards the message and the token cannot be confirmed afterwards", async () => {
    const s = await staged();
    const { data } = await h.call("cancel_send", {
      confirm_token: s.confirm_token,
    });
    expect(data).toEqual({ cancelled: true });
    expect(h.db.pending.size).toBe(0);
    const again = await h.call("cancel_send", {
      confirm_token: s.confirm_token,
    });
    expect(again.data).toEqual({ cancelled: false });
    const confirm = await h.call("confirm_send", {
      confirm_token: s.confirm_token,
    });
    expect(String(confirm.data).startsWith("CONFIRM_TOKEN_INVALID:")).toBe(
      true,
    );
    expect(FakeSmtp.sent).toHaveLength(0);
  });

  it("refuses an expired token and removes it", async () => {
    const s = await staged();
    h.db.pending.get(s.confirm_token)!.expires_at = Date.now() - 1;
    const { data } = await h.call("confirm_send", {
      confirm_token: s.confirm_token,
    });
    expect(String(data).startsWith("CONFIRM_TOKEN_EXPIRED:")).toBe(true);
    expect(h.db.pending.size).toBe(0);
    expect(FakeSmtp.sent).toHaveLength(0);
  });

  it("refuses a token that belongs to another client and leaves it in place", async () => {
    const s = await staged();
    h.db.pending.get(s.confirm_token)!.client_id = "someone-else";
    const confirm = await h.call("confirm_send", {
      confirm_token: s.confirm_token,
    });
    expect(String(confirm.data).startsWith("CONFIRM_TOKEN_INVALID:")).toBe(
      true,
    );
    expect(h.db.pending.size).toBe(1);
    const cancel = await h.call("cancel_send", {
      confirm_token: s.confirm_token,
    });
    expect(cancel.data).toEqual({ cancelled: false });
  });

  it("maps SMTP failures to stable codes and does not file a copy in Sent", async () => {
    const s = await staged();
    FakeSmtp.failNext = new ToolError("SMTP_RECIPIENT_REJECTED", "Yahoo rejected a recipient. Server said: 554 5.7.9 recipient refused");
    const { raw, data } = await h.call("confirm_send", {
      confirm_token: s.confirm_token,
    });
    expect(raw.isError).toBe(true);
    expect(String(data)).toContain("SMTP_RECIPIENT_REJECTED");
    expect(String(data)).toContain("recipient refused");
    expect(FakeImapFlow.folder("Sent").messages).toHaveLength(0);
    expect(h.db.pending.size).toBe(0);
  });

  it("still reports the send when filing the Sent copy fails", async () => {
    const s = await staged();
    FakeImapFlow.failConnect = new Error("imap down");
    const { data } = await h.call("confirm_send", {
      confirm_token: s.confirm_token,
    });
    expect(data).toMatchObject({ sent: true, saved_to_sent: false });
    expect(FakeSmtp.sent).toHaveLength(1);
  });
});

describe("reply_message", () => {
  it.each(["pdf_attachment", "attachments"])("stages a threaded reply with %s", async (key) => {
    const bytes = Buffer.from("%PDF-1.7\n%%EOF\n");
    const file = { filename: "invoice.pdf", content_base64: bytes.toString("base64") };
    const { data } = await h.call("reply_message", {
      uid: 102,
      body_text: "See attached.",
      [key]: key === "attachments" ? [file] : file,
    });
    const { confirm_token, preview } = data as Staged;
    expect(preview.attachments).toEqual([
      { filename: "invoice.pdf", content_type: "application/pdf", size_bytes: bytes.length },
    ]);
    const mime = bucket.objects.get(messageKey(confirm_token))!.bytes.toString();
    expect(mime).toContain("In-Reply-To: <b1@vendor.example>\r\n");
    expect(mime).toContain("Content-Type: text/plain; charset=utf-8\r\n");
    expect(mime).toContain("See attached.");
    expect(mime).toContain("Content-Type: application/pdf\r\n");
    expect(FakeSmtp.sent).toHaveLength(0);
  });

  it("replies to the sender with Re: subject and threading headers", async () => {
    const { data } = await h.call("reply_message", {
      uid: 102,
      body_text: "Paid, thanks.",
    });
    const d = data as Staged;
    expect(d.preview).toMatchObject({
      kind: "reply",
      to: ["Vendor Billing <billing@vendor.example>"],
      cc: [],
      subject: "Re: Invoice attached",
      in_reply_to_uid: 102,
    });
    const mime = new TextDecoder().decode(
      h.db.pending.get(d.confirm_token)!.mime,
    );
    expect(mime).toContain("In-Reply-To: <b1@vendor.example>\r\n");
    expect(mime).toContain("References: <b1@vendor.example>\r\n");
    expect(mime).toContain("Subject: Re: Invoice attached\r\n");
  });

  it("reply_all adds the original To and Cc minus this account, and keeps an existing Re:", async () => {
    const { data } = await h.call("reply_message", {
      uid: 103,
      body_text: "ok",
      reply_all: true,
    });
    const d = data as Staged;
    // uid 103 is from me@yahoo.com to billing@vendor.example: replying to self is excluded
    expect(d.preview).toMatchObject({
      to: ["billing@vendor.example"],
      subject: "Re: Invoice attached",
    });
    const mime = new TextDecoder().decode(
      h.db.pending.get(d.confirm_token)!.mime,
    );
    expect(mime).toContain(
      "References: <b1@vendor.example> <x0@vendor.example> <c1@yahoo.com>\r\n",
    );

    const r2 = await h.call("reply_message", {
      uid: 102,
      body_text: "all",
      reply_all: true,
    });
    expect((r2.data as Staged).preview).toMatchObject({
      to: ["Vendor Billing <billing@vendor.example>"],
      cc: ["cc@vendor.example"],
    });
  });

  it("answers a note-to-self to ourselves instead of failing", async () => {
    FakeImapFlow.folder("INBOX").messages.push({
      uid: 110,
      flags: [],
      envelope: { date: new Date("2026-10-07T12:00:00Z"), subject: "note", messageId: "<n1@yahoo.com>", from: [{ address: "me@yahoo.com" }], to: [{ address: "me@yahoo.com" }] },
      structure: { type: "text/plain", encoding: "7bit" },
      headers: "Message-ID: <n1@yahoo.com>\r\n",
      parts: { "1": "remember" },
    });
    const { data } = await h.call("reply_message", { uid: 110, body_text: "done" });
    expect((data as Staged).preview).toMatchObject({ to: ["me@yahoo.com"], cc: [], subject: "Re: note" });
  });

  it("reports NOT_FOUND for an unknown uid and stores nothing", async () => {
    const { data } = await h.call("reply_message", {
      uid: 999,
      body_text: "x",
    });
    expect(String(data).startsWith("NOT_FOUND:")).toBe(true);
    expect(h.db.pending.size).toBe(0);
  });
});

describe("forward_message", () => {
  it("forwards the text with a header block, lists omitted attachments, and prefixes Fwd:", async () => {
    const { data } = await h.call("forward_message", {
      uid: 102,
      to: ["x@example.com"],
      note: "FYI",
    });
    const d = data as Staged;
    expect(d.preview).toMatchObject({
      kind: "forward",
      to: ["x@example.com"],
      subject: "Fwd: Invoice attached",
      forwarded_uid: 102,
      attachments_omitted: ["invoice-0042.pdf", "logo.png"],
    });
    const body = d.preview.body_text as string;
    expect(
      body.startsWith(
        "FYI\n\n---------- Forwarded message ----------\nFrom: Vendor Billing <billing@vendor.example>",
      ),
    ).toBe(true);
    expect(body).toContain("Subject: Invoice attached");
    expect(body.trimEnd().endsWith("Please find invoice 0042 attached.")).toBe(
      true,
    );
    expect(
      FakeImapFlow.calls.some((c) => c.startsWith("bodyPart:102:1.1:")),
    ).toBe(true);
    expect(
      FakeImapFlow.calls.some((c) => c.startsWith("bodyPart:102:2:")),
    ).toBe(false);
  });

  it("does not double the Fwd: prefix", async () => {
    FakeImapFlow.folder("INBOX").messages[0].envelope.subject = "Fwd: already";
    const { data } = await h.call("forward_message", {
      uid: 101,
      to: ["x@example.com"],
    });
    expect((data as Staged).preview.subject).toBe("Fwd: already");
  });
});

describe("confirm_send envelope and atomicity", () => {
  it("sends one RCPT TO per mailbox even when To and Cc both name it", async () => {
    const { data } = await h.call("send_message", {
      to: ["sam@example.com"],
      cc: ["Sam <SAM@example.com>"],
      subject: "Dup",
      body_text: "Body",
    });
    const s = data as Staged;
    const confirmed = await h.call("confirm_send", {
      confirm_token: s.confirm_token,
    });
    expect(confirmed.data).toMatchObject({ sent: true, accepted: 1 });
    expect(FakeSmtp.sent[0].envelope.to).toEqual(["sam@example.com"]);
  });

  it("consumes a token atomically: two overlapping confirms send exactly once", async () => {
    const { data } = await h.call("send_message", {
      to: ["sam@example.com"],
      subject: "Once",
      body_text: "Body",
    });
    const s = data as Staged;
    const [a, b] = await Promise.all([
      h.call("confirm_send", { confirm_token: s.confirm_token }),
      h.call("confirm_send", { confirm_token: s.confirm_token }),
    ]);
    expect([a, b].filter((r) => !r.raw.isError)).toHaveLength(1);
    const failed = [a, b].find((r) => r.raw.isError)!;
    expect(String(failed.data).startsWith("CONFIRM_TOKEN_INVALID:")).toBe(true);
    expect(FakeSmtp.sent).toHaveLength(1);
  });
});

describe("the preview shows what recipients will see", () => {
  it("carries body_html when the message has an HTML alternative", async () => {
    const { data } = await h.call("send_message", {
      to: ["sam@example.com"],
      subject: "Rich",
      body_text: "plain",
      body_html: "<p>rich</p>",
    });
    const s = data as Staged;
    expect(s.preview.body_html).toBe("<p>rich</p>");
    const row = h.db.pending.get(s.confirm_token)!;
    expect(JSON.parse(row.preview).body_html).toBe("<p>rich</p>");
  });
});

describe("audit detail on confirm_send", () => {
  it("keeps counts, recipient domains, and the message id, but no address or body", async () => {
    const { data } = await h.call("send_message", {
      to: ["sam@example.com", "Pat <pat@other.example>"],
      bcc: ["hidden@example.com"],
      subject: "Hello",
      body_text: "Body",
    });
    const token = (data as { confirm_token: string }).confirm_token;
    await h.call("confirm_send", { confirm_token: token });
    const row = h.db.rows.at(-1)!;
    expect(row.tool).toBe("confirm_send");
    const detail = JSON.parse(row.detail ?? "{}") as Record<string, unknown>;
    expect(detail).toMatchObject({
      to: 2,
      cc: 0,
      bcc: 1,
      domains: ["example.com", "other.example"],
      accepted: 3,
      rejected: 0,
      message_id: expect.stringMatching(/^<.+@yahoo\.com>$/),
    });
    expect(row.detail).not.toContain("sam@");
    expect(row.detail).not.toContain("hidden@");
    expect(row.detail).not.toContain("Body");
  });

  it("refuses an address longer than the RFC maximum before any IMAP or SMTP work", async () => {
    const { raw, data } = await h.call("send_message", {
      to: [`${"a".repeat(330)}@example.com`],
      subject: "x",
      body_text: "y",
    });
    expect(raw.isError).toBe(true);
    expect(String(data)).toMatch(/-32602|invalid/i);
    expect(FakeImapFlow.calls).not.toContain("connect");
  });
});

describe("private attachment staging", () => {
  const message = { to: ["test@example.com"], subject: "Files", body_text: "Attached" };
  const pdf = { filename: "file.pdf", content_base64: Buffer.from("%PDF-1.7\n%%EOF").toString("base64") };
  async function upload(bytes: Buffer, filename = "large.pdf") {
    const chunk_ids: string[] = [];
    for (let pos = 0; pos < bytes.length; pos += CHUNK_BYTES) {
      const chunk = bytes.subarray(pos, pos + CHUNK_BYTES);
      const { data } = await h.call("upload_attachment_chunk", { content_base64: chunk.toString("base64") });
      expect(data).toMatchObject({ size_bytes: chunk.length, sha256: digest(chunk) });
      chunk_ids.push((data as { chunk_id: string }).chunk_id);
    }
    return { filename, chunk_ids, sha256: digest(bytes), size_bytes: bytes.length };
  }

  it("sends 15 MB exactly, rejects one byte over, and removes temporary copies", async () => {
    const bytes = Buffer.alloc(MAX_MAIL_BYTES, 0xa3);
    bytes.write("%PDF-1.7");
    const file = await upload(bytes);
    const extra = { filename: "x.zip", content_base64: "AA==" };
    const rejected = await h.call("send_message", { ...message, attachments: [file, extra] });
    expect(rejected.data).toMatch(/exceed 15 MB/);
    expect(h.db.pending.size).toBe(0);
    const { data } = await h.call("send_message", { ...message, attachments: [file] });
    const { confirm_token, preview } = data as Staged;
    expect(preview.attachments).toMatchObject([{ size_bytes: bytes.length, filename: file.filename }]);
    expect(h.db.pending.get(confirm_token)!.mime.byteLength).toBeLessThan(100);
    expect(bucket.objects.size).toBe(1);
    expect(FakeSmtp.sent).toHaveLength(0);
    const result = await h.call("confirm_send", { confirm_token });
    expect(result.data).toMatchObject({ sent: true, saved_to_sent: true });
    expect(bucket.objects.size).toBe(0);
    const encoded = FakeSmtp.sent[0].raw.split("Content-Type: application/pdf\r\n")[1]
      .split("\r\n\r\n")[1].split("\r\n--")[0];
    expect(digest(Buffer.from(encoded, "base64"))).toBe(file.sha256);
  }, 20000);

  it("preserves mixed inline and uploaded attachments in order", async () => {
    const bytes = Buffer.alloc(280000, 42);
    bytes.write("504b0304", "hex");
    const doc = await upload(bytes, "מסמך.docx");
    const files = [pdf, doc, ...[
      ["photo.jpeg", "ffd8ff"], ["pic.png", "89504e470d0a1a0a"], ["sheet.xlsx", "504b0304"],
      ["archive.zip", "504b0304"], ["book.xls", "d0cf11e0a1b11ae1"], ["letter.doc", "d0cf11e0a1b11ae1"],
      ["image.webp", "524946460000000057454250"], ["example.gif", "474946383961"],
    ].map(([filename, hex]) => ({ filename, content_base64: Buffer.from(hex, "hex").toString("base64") }))];
    const { data } = await h.call("reply_message", { uid: 102, body_text: "Reply", attachments: files });
    const { confirm_token, preview } = data as Staged;
    expect(preview.attachments).toMatchObject(files.map(({ filename }) => ({ filename })));
    const sent = await h.call("confirm_send", { confirm_token });
    expect(sent.data).toMatchObject({ sent: true, attachments: preview.attachments });
    const mime = FakeSmtp.sent[0].raw;
    expect(mime.match(/Content-Disposition: attachment;/g)).toHaveLength(10);
    expect(mime).toContain("In-Reply-To: <b1@vendor.example>");
    expect(mime).toContain("Content-Type: application/zip");
    expect(mime).toContain("Content-Type: image/jpeg");
    expect(bucket.objects.size).toBe(0);
  });

  it("blocks missing, reordered, damaged, expired or foreign chunks", async () => {
    const bytes = Buffer.alloc(300000, 42);
    bytes.write("%PDF-1.7");
    const file = await upload(bytes);
    for (const wrong of [
      { chunk_ids: [crypto.randomUUID()] }, { chunk_ids: [...file.chunk_ids].reverse() },
      { sha256: "0".repeat(64) }, { size_bytes: bytes.length - 1 },
    ]) {
      const { raw } = await h.call("send_message", { ...message, attachments: [{ ...file, ...wrong }] });
      expect(raw.isError).toBe(true);
    }
    const foreign = await startHarness({ MAIL_FILES: bucket.binding, SEND_ENABLED: "true" }, { ...PROPS, clientId: "other" });
    try {
      const response = await foreign.call("send_message", { ...message, attachments: [file] });
      expect(response.data).toMatch(/missing or expired/);
    } finally {
      await foreign.close();
    }
    for (const item of bucket.objects.values()) item.uploaded = new Date(Date.now() - UPLOAD_TTL_MS);
    expect((await h.call("send_message", { ...message, attachments: [file] })).raw.isError).toBe(true);
    expect(h.db.pending.size).toBe(0);
    expect(FakeSmtp.sent).toHaveLength(0);
  });

  it.each(["missing", "damaged", "cancelled", "expired", "foreign"])("protects a %s staged email", async (state) => {
    const { data } = await h.call("send_message", { ...message, attachments: [pdf] });
    const { confirm_token } = data as Staged;
    const row = h.db.pending.get(confirm_token)!;
    if (state === "missing") bucket.objects.clear();
    if (state === "damaged") bucket.objects.get(messageKey(confirm_token))!.bytes[0] ^= 1;
    if (state === "expired") row.expires_at = Date.now() - 1;
    if (state === "foreign") row.client_id = "other";
    if (state === "cancelled" || state === "foreign") await h.call("cancel_send", { confirm_token });
    expect((await h.call("confirm_send", { confirm_token })).raw.isError).toBe(true);
    expect(bucket.objects.size).toBe(state === "foreign" ? 1 : 0);
    expect(FakeSmtp.sent).toHaveLength(0);
  });

  it("sweeps only expired mail objects and rolls back on a failed D1 write", async () => {
    h.db.failNext = true;
    expect((await h.call("send_message", { ...message, attachments: [pdf] })).raw.isError).toBe(true);
    expect(bucket.objects.size).toBe(0);
    await upload(Buffer.from("abandoned"));
    await h.call("send_message", { ...message, attachments: [pdf] });
    bucket.objects.set("other", { bytes: Buffer.alloc(1), uploaded: new Date(0) });
    for (const item of bucket.objects.values()) item.uploaded = new Date(0);
    await upload(Buffer.from("fresh"));
    await purgeExpiredPending(h.env);
    expect(bucket.objects.size).toBe(2);
    expect(bucket.objects.has("other")).toBe(true);
  });
});
