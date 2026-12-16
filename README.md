# yahoo-mcp

A self-hosted [MCP](https://modelcontextprotocol.io) server that lets AI assistants read, organize, draft, and (with your approval) send email from a Yahoo Mail account. One HTTPS URL works for claude.ai on web and phone, Claude Desktop, Claude Code, ChatGPT, Codex CLI, and any other client that speaks Streamable HTTP with OAuth 2.1.

Yahoo has no first-party connector in any of these tools. This fills the gap with scoped access to search and read mail, drafts, folders and flags, supported attachments, and send gated behind an explicit confirmation. No permanent delete of mail. Attachments cannot be forwarded.

Runs as a single Cloudflare Worker. Attachment processing can exceed Free CPU limits. The original mail tools were verified end to end against a live Yahoo mailbox from Claude Code, claude.ai, ChatGPT, and Codex CLI.

- **What it does and how to connect each client:** [OVERVIEW.md](OVERVIEW.md)
- **Design spec (auth, tool manifest, data, security, error codes):** [ARCHITECTURE.md](ARCHITECTURE.md)
- **Plain-language tour of the code and the lessons learned:** [FORHAYDEN.md](FORHAYDEN.md)

## What the assistant can do

| Area | Tools |
|---|---|
| Read | `list_folders` (with message and unread counts), `search_messages` (one folder or several), `top_senders`, `get_message`, `get_attachment`, `get_thread`, `list_drafts`, plus `search` / `fetch` aliases for ChatGPT connectors |
| Organize | `move_messages`, `archive_messages`, `trash_messages`, `mark_read`, `mark_unread`, `flag_messages`, `unflag_messages` |
| Draft | `create_draft`, `update_draft`, `delete_draft` |
| Send, only when `SEND_ENABLED` is true | `upload_attachment_chunk` stages file data. `send_message`, `reply_message`, `forward_message` prepare a preview and a five-minute token; `confirm_send` delivers and files a copy in Sent; `cancel_send` discards |

### Sending attachments

New messages and replies accept up to 10 distinct filenames totaling 15,000,000 bytes. Supported formats include PDF, JPEG, PNG, GIF, WebP, DOC, DOCX, XLS, XLSX and ZIP. Extension and file signature checks do not inspect archive contents. The bridge never downloads files from URLs. Use only files authorized by the user.

1. Supply small files as `attachments: [{ filename, content_base64 }]` using standard padded base64. The existing `pdf_attachment` field still works for a single inline PDF. Use one format per message.
2. For each file over 256 KiB, split the original bytes into blocks of at most 262,144 bytes. Send each block to `upload_attachment_chunk` as `{content_base64}` and collect the returned `chunk_id` values in byte order. Pass `{filename, chunk_ids, size_bytes, sha256}` in the attachments array. Compute the length and lowercase SHA-256 hex digest from the full original file. Use at most 128 chunks per message. You can mix inline and uploaded files in the same array.
3. Prepare the email within 30 minutes of the first upload. Successful preparation consumes the chunks. Compare each name and byte count in `preview.attachments` with the original. Cancel the preview if any file is missing or incorrect.
4. After explicit user approval, call `confirm_send` with the single-use token within five minutes. The receipt includes attachment metadata. Drafts and forwards do not support adding files.

**Deployment.** Enable R2 for the Cloudflare account. Wrangler can provision the private `MAIL_FILES` bucket on deployment with the included binding. To reuse a dedicated private bucket, set its `bucket_name` in that binding. No D1 migration is needed. Keep the bucket private and preserve the cleanup cron. Before rolling back to an older Worker, cancel pending previews or allow the five-minute tokens to expire.

Refresh the Yahoo Mail connection in ChatGPT Plugins and open a new conversation. Confirm that the tools include `upload_attachment_chunk` and the send and reply schemas include `attachments`. Test with a disposable file and cancel the preview before testing an approved delivery. The client must be able to read file bytes, compute hashes and pass the upload calls. A 15 MB file needs 58 calls at 256 KiB per block.

### Reading attachments in ChatGPT

Refresh the connector's tool list after updating the Worker. Ask ChatGPT to find the message and read a named file. For example, “Read the attached invoice and summarize page 2 in Hebrew.” Existing `mail.read` grants include this capability. Review those grants before rolling out the change.

1. Call `get_message` and take the file's `attachment_id` (MIME part number, such as `2.1`).
2. Call `get_attachment` with the same `uid`, `folder` (default `INBOX`) and `attachment_id`. Like the rest of the read tools, it leaves unread flags alone.
3. JPEG and PNG arrive as MCP image blocks. PDF, plain text and CSV return JSON in a text block with `untrusted_text`. PDF pages start at 1. Repeat with the returned `next` fields until `next` is null. Each call downloads the part again. A PDF page without text returns a warning. No OCR or page rendering is available.

#### Experimental original PDF delivery

Omit `format` or use `"default"` for the existing behavior. For PDF attachments only, leave `page` at 1 and choose one of these formats.

- `"pdf"` returns the entire file in an MCP embedded resource with MIME type `application/pdf` and an opaque UUID URN. The URN cannot download the file. Leave `offset` at zero.
- `"base64"` returns JSON text. Start with `offset: 0` and optionally specify `chunk_size` in original bytes (1 to 5,242,880, default 49,152). Decode each `base64_data` separately before joining the bytes, since chunks may have padding. Follow `next_offset` until `complete` is true. Check the assembled length against `total_bytes`. Each request downloads the full part again, so small chunks increase Yahoo logins.

When Yahoo reports `application/octet-stream`, `get_attachment` accepts a filename ending in `.pdf` (case-insensitive) only if the decoded file starts with `%PDF-`. This applies to all three formats. `get_message` retains the MIME type reported by Yahoo.

For every PDF, `total_bytes` and lowercase hex `sha256` describe the complete decoded file. They appear in the text JSON for default and base64 responses and in MCP `structuredContent` alongside the PDF resource. The attachment `size` in `get_message` counts MIME transfer bytes and may be larger. Never combine chunks with different lengths or digests. Verify both after reassembly. Retry `IMAP_FETCH_INCOMPLETE` at the same offset.

Both formats skip document parsing. Treat file data and filenames as untrusted. Client support for embedded PDF analysis or transferring large text results into code execution is unverified. If the file cannot be accessed or reconstructed, report that limitation.

The Worker processes up to 5 MiB of decoded data per file in memory. It creates no public links and sends content only to the authorized client. Treat everything in files as untrusted. Large images may exceed client response limits. See [Worker constraints](ARCHITECTURE.md#6-imap--smtp-layer).

Every tool carries MCP annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), so clients that prompt before non-read-only tools do so at the right moments. Every write is audited in D1 with the client that made it.

## Security model in one paragraph

Two layers. Cloudflare Access guards the consent page so only the operator's identity can approve a new client; each client then gets its own OAuth 2.1 grant and tokens, revocable individually from an operator console. The Yahoo app password lives only in Worker secrets. Email bodies and attachments are treated as untrusted input: sending is two-phase with a human in the loop, there is no permanent delete and no attachment forwarding, `SEND_ENABLED=false` removes the send tools from every client at once, and the two unauthenticated OAuth endpoints are rate limited per IP. Details in [ARCHITECTURE.md](ARCHITECTURE.md) sections 4, 5.4, and 9.

## Run it

Prerequisites: Node 22, pnpm, a Cloudflare account, a Yahoo app password (Account Security, requires two-step verification).

```bash
pnpm install
cp .dev.vars.example .dev.vars   # fill in YAHOO_USER and YAHOO_APP_PASSWORD
pnpm db:migrate:local
pnpm dev                          # http://localhost:8787
pnpm e2e                          # exercises the full OAuth + MCP path against the live mailbox
pnpm test                         # unit tests with a mocked IMAP server and scripted SMTP
```

The default `pnpm e2e` never sends mail. `E2E_SEND_SELF=1 pnpm e2e` sends one message from the account to itself and checks it arrives and is filed in Sent.

## Deploy and operate

```bash
pnpm run deploy                   # "pnpm deploy" without "run" is pnpm's own command and does nothing useful here
pnpm db:migrate:remote
```

Then set the secrets listed in `.dev.vars.example` with `wrangler secret put`, create a Cloudflare Access application on `<your-host>/authorize` allowing only your email, and connect a client. Step-by-step instructions, including enabling send, rotating the app password, read-only mode, and revoking a client from the operator console, are in [OVERVIEW.md](OVERVIEW.md#operating-it) and [docs/workflows/common-tasks.md](docs/workflows/common-tasks.md).

## Stack, and the two things worth knowing about Workers

Cloudflare Workers (`nodejs_compat`), Hono, `@cloudflare/workers-oauth-provider`, `@modelcontextprotocol/sdk` via `@hono/mcp`, `imapflow` for IMAP, a small SMTP client of our own over `node:tls`, Cloudflare KV for OAuth state, D1 for pending sends and the audit log, and Workers Rate Limiting for the public OAuth endpoints.

Two runtime facts cost real time and are documented so nobody pays twice. A stall on every large IMAP response turned out to be an imapflow 2.0.x input race that only Workers' task ordering exposes, fixed upstream in imapflow 2.1.0 and gone here since the upgrade to 2.2.8 (now 2.2.10); the full diagnosis, including a wrong first attribution to workerd's zlib, is in [FORHAYDEN.md](FORHAYDEN.md). And nodemailer cannot open an SMTP connection from Workers while raw TLS to the same port works, hence the home-grown client. Upstream notes and comment drafts live in [docs/upstream](docs/upstream).
