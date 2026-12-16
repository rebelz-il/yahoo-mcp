import { ToolError } from "./errors";
import { digest, discard, mailBucket, messageKey, sweepMailFiles } from "./mail-storage";
import type { Env } from "../types";

/**
 * Phase one of a send writes a row here; phase two consumes it. The token is the only thing
 * the model gets back, the fully rendered message stays server-side, and nothing touches SMTP
 * until confirm_send. Rows expire after PENDING_TTL_MS and a cron sweep removes stragglers.
 */
export const PENDING_TTL_MS = 5 * 60_000;

export type PendingKind = "send" | "reply" | "forward";

export interface PendingPreview {
  kind: PendingKind;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body_text: string;
  /** Present when the message carries an HTML alternative; that is what most recipients see. */
  body_html?: string;
  in_reply_to_uid?: number;
  forwarded_uid?: number;
  attachments_omitted?: string[];
  attachments?: { filename: string; content_type: string; size_bytes: number }[];
}

export interface PendingRow {
  token: string;
  clientId: string;
  kind: PendingKind;
  preview: PendingPreview;
  mime: string;
  createdAt: number;
  expiresAt: number;
}

export async function createPending(
  env: Env,
  clientId: string,
  preview: PendingPreview,
  mime: string,
): Promise<{ token: string; expiresAt: number }> {
  const token = randomToken();
  // Keep ordinary mail and pre-upgrade rows readable. For attachments the BLOB
  // holds only an integrity marker. The key is derived from the single-use token.
  const external = !!preview.attachments?.length;
  const key = messageKey(token);
  const marker = external ? "R2v1:" + digest(mime) : mime;
  if (external) {
    const written = await mailBucket(env).put(key, mime, { sha256: marker.slice(5) });
    if (!written) throw new ToolError("STORAGE_UNAVAILABLE", "Could not stage this email.");
  }
  const now = Date.now();
  const expiresAt = now + PENDING_TTL_MS;
  try {
    await env.DB.prepare(
      "INSERT INTO pending_sends (token, client_id, kind, preview, mime, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
    )
      .bind(
        token,
        clientId,
        preview.kind,
        JSON.stringify(preview),
        new TextEncoder().encode(marker),
        now,
        expiresAt,
      )
      .run();
  } catch (err) {
    if (external) await discard(env, [key]);
    throw err;
  }
  return { token, expiresAt };
}

export type TakeResult =
  | { status: "ok"; row: PendingRow }
  | { status: "missing" | "expired" };

/**
 * Consume a token. Single use: the row is removed and read in one statement, so two
 * overlapping confirm_send calls can never both see it and send twice. A row that belongs to
 * another client does not match the WHERE clause and is left untouched; the caller sees the
 * same "missing" as for an unknown token.
 */
export async function takePending(
  env: Env,
  token: string,
  clientId: string,
): Promise<TakeResult> {
  const raw = await env.DB.prepare(
    "DELETE FROM pending_sends WHERE token = ?1 AND client_id = ?2 RETURNING token, client_id, kind, preview, mime, created_at, expires_at",
  )
    .bind(token, clientId)
    .first<RawRow>();
  if (!raw) return { status: "missing" };
  const row = toRow(raw);
  const external = row.mime.startsWith("R2v1:");
  const key = messageKey(token);
  try {
    if (raw.expires_at < Date.now()) return { status: "expired" };
    if (external) {
      const object = await mailBucket(env).get(key);
      const mime = await object?.text();
      if (!mime || "R2v1:" + digest(mime) !== row.mime) {
        throw new ToolError("STORAGE_UNAVAILABLE", "Missing or damaged email. Prepare a new preview.");
      }
      row.mime = mime;
    }
    return { status: "ok", row };
  } finally {
    // The token has already been atomically consumed, even on validation failure.
    if (external) await discard(env, [key]);
  }
}

export async function deletePending(
  env: Env,
  token: string,
  clientId: string,
): Promise<boolean> {
  const res = await env.DB.prepare(
    "DELETE FROM pending_sends WHERE token = ?1 AND client_id = ?2",
  )
    .bind(token, clientId)
    .run();
  const cancelled = (res.meta?.changes ?? 0) > 0;
  if (cancelled && env.MAIL_FILES) await discard(env, [messageKey(token)]);
  return cancelled;
}

/** Cron sweep (ARCHITECTURE.md section 7). */
export async function purgeExpiredPending(env: Env): Promise<number> {
  const res = await env.DB.prepare(
    "DELETE FROM pending_sends WHERE expires_at < ?1",
  )
    .bind(Date.now())
    .run();
  await sweepMailFiles(env, PENDING_TTL_MS);
  return res.meta?.changes ?? 0;
}

interface RawRow {
  token: string;
  client_id: string;
  kind: PendingKind;
  preview: string;
  mime: ArrayBuffer | Uint8Array | string;
  created_at: number;
  expires_at: number;
}

function toRow(r: RawRow): PendingRow {
  const mime =
    typeof r.mime === "string"
      ? r.mime
      : new TextDecoder("utf-8").decode(
          r.mime instanceof Uint8Array ? r.mime : new Uint8Array(r.mime),
        );
  return {
    token: r.token,
    clientId: r.client_id,
    kind: r.kind,
    preview: JSON.parse(r.preview) as PendingPreview,
    mime,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
  };
}

/** 32 random bytes, base64url: unguessable, URL-safe, 43 characters. */
function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
