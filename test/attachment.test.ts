import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FakeImapFlow } from "./helpers/fake-imap";
import { attachmentPdf, MSG_MIXED } from "./helpers/fixtures";
import { startHarness, type Harness } from "./helpers/harness";

vi.mock("imapflow", async () => {
  const { FakeImapFlow } = await import("./helpers/fake-imap");
  return { ImapFlow: FakeImapFlow };
});

let h: Harness;
beforeEach(async () => {
  FakeImapFlow.reset([
    { path: "INBOX", messages: [structuredClone(MSG_MIXED)] },
  ]);
  h = await startHarness();
});
afterEach(async () => {
  await h.close();
});

const args = { uid: 102, attachment_id: "2" };
const limit = 5 * 1024 * 1024;

function attach(type: string, bytes: Buffer | string) {
  const message = FakeImapFlow.folder("INBOX").messages[0];
  message.structure.childNodes![1].type = type;
  message.parts!["2"] = bytes;
}

it("reads Hebrew from one PDF page at a time and identifies scans", async () => {
  attach("application/pdf", attachmentPdf());
  const first = await h.call("get_attachment", args);
  expect(first.data).toMatchObject({
    page: 1,
    pages: 2,
    untrusted_text: "שלום",
    next: { page: 2, offset: 0 },
  });
  const second = await h.call("get_attachment", { ...args, page: 2 });
  expect(second.data).toMatchObject({
    page: 2,
    next: null,
    warning: expect.stringContaining("No extractable text"),
  });
  expect((await h.call("get_attachment", { ...args, page: 3 })).data).toMatch(
    /INVALID_ARGUMENT/,
  );
  expect(JSON.stringify(h.db.rows)).not.toContain("שלום");
});

it.each(["text/plain", "text/csv"])(
  "paginates %s without splitting Unicode",
  async (type) => {
    const start = "a".repeat(15999);
    attach(type, start + "📦,שלום");
    expect((await h.call("get_attachment", args)).data).toMatchObject({
      untrusted_text: start,
      next: { page: 1, offset: start.length },
    });
    expect(
      (await h.call("get_attachment", { ...args, offset: start.length })).data,
    ).toMatchObject({ untrusted_text: "📦,שלום", next: null });
    expect(FakeImapFlow.folder("INBOX").messages[0].flags).toEqual([]);
    expect(FakeImapFlow.calls.filter((c) => c.startsWith("download:"))).toEqual(
      Array(2).fill(`download:102:2:true:${limit + 1}`),
    );
  },
);

it.each([
  [
    "image/png",
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mNgYGAAAAAEAAHI6uv5AAAAAElFTkSuQmCC",
  ],
  [
    "image/jpeg",
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAj/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AJ/AB//Z",
  ],
])("returns %s in an MCP image block", async (mimeType, data) => {
  attach(mimeType, Buffer.from(data, "base64"));
  const result = await h.client.callTool({
    name: "get_attachment",
    arguments: args,
  });
  expect(result.content).toEqual([{ type: "image", mimeType, data }]);
  expect(JSON.stringify(h.db.rows)).not.toContain(data);
});

it.each([
  { uid: 999 },
  { attachment_id: "9" },
  { attachment_id: "1.1" },
  { attachment_id: "1" },
  { attachment_id: "2.MIME" },
  { attachment_id: "0" },
])(
  "refuses missing messages, bodies and invalid parts %j before download",
  async (overrides) => {
    expect(
      (await h.call("get_attachment", { ...args, ...overrides })).raw.isError,
    ).toBe(true);
    expect(FakeImapFlow.calls.some((c) => c.startsWith("download:"))).toBe(
      false,
    );
  },
);

it("accepts exactly 5 MiB and rejects one more streamed byte despite small metadata", async () => {
  attach("text/plain", Buffer.alloc(limit, 65));
  expect((await h.call("get_attachment", args)).data).toMatchObject({
    next: { offset: 16000 },
  });
  attach("text/plain", Buffer.alloc(limit + 1, 65));
  expect((await h.call("get_attachment", args)).data).toMatch(
    /^ATTACHMENT_TOO_LARGE/,
  );
  expect(h.db.rows.at(-1)?.outcome).toBe("error");
});

it("rejects unsupported MIME types before download and invalid image bytes", async () => {
  attach("text/html", "<script>");
  expect((await h.call("get_attachment", args)).data).toMatch(
    /^UNSUPPORTED_ATTACHMENT/,
  );
  expect(FakeImapFlow.calls.some((c) => c.startsWith("download:"))).toBe(false);
  attach("image/png", "<script>");
  expect((await h.call("get_attachment", args)).data).toMatch(
    /^INVALID_ATTACHMENT/,
  );
});

it("selects a nested attachment by folder and part, even with a duplicate filename", async () => {
  const message = FakeImapFlow.folder("INBOX").messages[0];
  message.structure.childNodes![0].childNodes!.push({
    type: "text/plain",
    part: "1.3",
    disposition: "attachment",
    dispositionParameters: { filename: "invoice-0042.pdf" },
  });
  message.parts!["1.3"] = "nested";
  FakeImapFlow.reset([{ path: "Archive", messages: [message] }]);
  const { data } = await h.call("get_attachment", {
    uid: 102,
    folder: "Archive",
    attachment_id: "1.3",
  });
  expect(data).toMatchObject({ untrusted_text: "nested" });
  expect(FakeImapFlow.calls.filter((c) => c.startsWith("download:"))).toEqual([
    `download:102:1.3:true:${limit + 1}`,
  ]);
});

it("does not leak damaged document bytes in errors, logs or audit rows", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    attach("application/pdf", "%PDF-1.7 private_marker");
    const { data } = await h.call("get_attachment", args);
    expect(data).toMatch(/^INVALID_ATTACHMENT/);
    expect(
      JSON.stringify([data, h.db.rows, warn.mock.calls, log.mock.calls]),
    ).not.toContain("private_marker");
  } finally {
    warn.mockRestore();
    log.mockRestore();
  }
});

const digest = (data: Buffer) =>
  createHash("sha256").update(data).digest("hex");

it("delivers an exact PDF resource with a fresh opaque identifier", async () => {
  const pdf = attachmentPdf();
  attach("application/pdf", pdf);
  const uris = new Set<string>();
  for (let i = 0; i < 2; i++) {
    const result = await h.client.callTool({
      name: "get_attachment",
      arguments: { ...args, format: "pdf" },
    });
    expect(result.content).toMatchObject([
      {
        type: "resource",
        resource: {
          mimeType: "application/pdf",
          uri: expect.stringMatching(/^urn:uuid:[a-f0-9-]{36}$/),
        },
      },
    ]);
    const [{ resource }] = result.content as {
      resource: { uri: string; blob: string };
    }[];
    uris.add(resource.uri);
    const restored = Buffer.from(resource.blob, "base64");
    expect(restored.equals(pdf)).toBe(true);
    expect(digest(restored)).toBe(digest(pdf));
    expect(JSON.stringify(h.db.rows)).not.toContain(resource.blob);
  }
  expect(uris.size).toBe(2);
});

it.each([undefined, 65537, 32767])(
  "reassembles independently padded chunks across stream boundaries (size %s)",
  async (chunk_size) => {
    const pdf = Buffer.concat([
      attachmentPdf(),
      Buffer.from(Array.from({ length: 140000 }, (_, i) => i % 256)),
    ]);
    attach("application/pdf", pdf);
    const pieces: Buffer[] = [];
    let offset = 0;
    while (offset < pdf.length) {
      const { data } = await h.call("get_attachment", {
        ...args,
        format: "base64",
        offset,
        chunk_size,
      });
      const end = Math.min(offset + (chunk_size ?? 49152), pdf.length);
      expect(data).toMatchObject({
        filename: "invoice-0042.pdf",
        mime_type: "application/pdf",
        total_bytes: pdf.length,
        offset,
        next_offset: end === pdf.length ? null : end,
        complete: end === pdf.length,
        base64_data: pdf.subarray(offset, end).toString("base64"),
      });
      const chunk = data as { base64_data: string; next_offset: number | null };
      expect(JSON.stringify(h.db.rows)).not.toContain(chunk.base64_data);
      pieces.push(Buffer.from(chunk.base64_data, "base64"));
      offset = chunk.next_offset ?? pdf.length;
    }
    const restored = Buffer.concat(pieces);
    expect(restored.equals(pdf)).toBe(true);
    expect(digest(restored)).toBe(digest(pdf));
  },
);

it.each(["pdf", "base64"])(
  "bypasses parsing but checks MIME, signature and streaming limit for %s",
  async (format) => {
    const options = {
      ...args,
      format,
      ...(format === "base64" ? { chunk_size: 1 } : {}),
    };
    attach("text/plain", "%PDF-");
    expect((await h.call("get_attachment", options)).data).toMatch(
      /^INVALID_ARGUMENT/,
    );
    attach("application/pdf", "wrong");
    expect((await h.call("get_attachment", options)).data).toMatch(
      /^INVALID_ATTACHMENT/,
    );
    attach(
      "application/pdf",
      Buffer.concat([Buffer.from("%PDF-"), Buffer.alloc(limit - 4)]),
    );
    expect((await h.call("get_attachment", options)).data).toMatch(
      /^ATTACHMENT_TOO_LARGE/,
    );
    // A signature-valid, unparseable payload must still be delivered.
    attach("application/pdf", "%PDF-opaque");
    const result = await h.client.callTool({
      name: "get_attachment",
      arguments: options,
    });
    expect(result.isError).toBeFalsy();
    expect(FakeImapFlow.folder("INBOX").messages[0].flags).toEqual([]);
  },
);

it("rejects ambiguous pagination and invalid chunk sizes", async () => {
  const pdf = attachmentPdf();
  attach("application/pdf", pdf);
  for (const options of [
    { format: "pdf", offset: 1 },
    { format: "pdf", page: 2 },
    { format: "default", chunk_size: 1 },
    { format: "base64", offset: pdf.length },
    { format: "base64", chunk_size: 0 },
    { format: "base64", chunk_size: limit + 1 },
  ])
    expect(
      (await h.call("get_attachment", { ...args, ...options })).raw.isError,
    ).toBe(true);
});
