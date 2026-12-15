import { deflateSync } from "node:zlib";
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
  const second = await h.call("get_attachment", {
    ...args,
    page: 2,
    mode: "text",
  });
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

const scan = (w: number, h: number) =>
  `q 100 0 0 100 10 10 cm BI /W ${w} /H ${h} /BPC 8 /CS /G ID ${"A".repeat(Math.min(4096, w * h))} EI Q`;
const pageTwo = { ...args, page: 2 };

it("automatically returns a native PNG for a scan after a digital page", async () => {
  attach("application/pdf", attachmentPdf(scan(20, 30)));
  const { data, raw } = await h.call("get_attachment", pageTwo);
  expect(data).toMatchObject({
    page: 2,
    pages: 2,
    image_index: 1,
    image_count: 1,
    width: 20,
    height: 30,
    next: null,
    warning: expect.stringContaining("overlays"),
  });
  expect(raw.content[1]).toMatchObject({
    type: "image",
    mimeType: "image/png",
    data: expect.stringMatching(/^iVBOR/),
  });
});

it("forces images past a digital header and returns scans before logos", async () => {
  attach(
    "application/pdf",
    attachmentPdf(
      "BT /F 14 Tf 20 100 Td (ABCD) Tj ET " + scan(4, 4) + " " + scan(24, 30),
    ),
  );
  expect((await h.call("get_attachment", pageTwo)).data).toMatchObject({
    untrusted_text: "שלום",
  });
  const forced = { ...pageTwo, mode: "images" };
  const first = await h.call("get_attachment", forced);
  expect(first.data).toMatchObject({
    width: 24,
    image_count: 2,
    next: { page: 2, image_index: 2 },
  });
  expect(
    (await h.call("get_attachment", { ...forced, image_index: 2 })).data,
  ).toMatchObject({ width: 4, next: null });
  expect(
    (await h.call("get_attachment", { ...forced, image_index: 3 })).data,
  ).toMatch(/INVALID_ARGUMENT/);
});

it("explains a blank page without implying success", async () => {
  attach("application/pdf", attachmentPdf("q Q"));
  const { data, raw } = await h.call("get_attachment", pageTwo);
  expect(data).toMatchObject({
    image_count: 0,
    warning: expect.stringContaining("unavailable"),
  });
  expect(raw.content).toHaveLength(1);
});

function compressedScan(width: number, height: number) {
  const hex = deflateSync(Buffer.alloc(width * height)).toString("hex");
  return `q 100 0 0 100 10 10 cm BI /W ${width} /H ${height} /BPC 8 /CS /G /F [/AHx /Fl] ID ${hex}> EI Q`;
}

it("rejects aggregate page pixels before PNG conversion", async () => {
  attach(
    "application/pdf",
    attachmentPdf(
      compressedScan(1400, 1000) + " " + compressedScan(1500, 1000),
    ),
  );
  const { data } = await h.call("get_attachment", pageTwo);
  expect(data).toMatch(/^IMAGE_LIMIT/);
});

it("does not substitute a logo when a scan exceeds the pixel budget", async () => {
  attach(
    "application/pdf",
    attachmentPdf(scan(4, 4) + " " + compressedScan(2000, 1500)),
  );
  const { data, raw } = await h.call("get_attachment", pageTwo);
  expect(raw.content).toHaveLength(1);
  expect(data).toMatchObject({
    image_count: 0,
    warning: expect.stringContaining("limit"),
  });
});
