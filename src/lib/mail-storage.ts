import { createHash } from "node:crypto";
import { ToolError } from "./errors";
import type { Env } from "../types";

const PREFIX = "mail-v1/";
export const UPLOAD_TTL_MS = 30 * 60_000;

export function digest(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function mailBucket(env: Env): R2Bucket {
  if (!env.MAIL_FILES) {
    throw new ToolError("STORAGE_UNAVAILABLE", "Configure the private MAIL_FILES R2 binding to send attachments.");
  }
  return env.MAIL_FILES;
}

export function chunkKey(clientId: string, id: string): string {
  return PREFIX + "upload/" + digest(clientId) + "/" + id;
}

export function messageKey(token: string): string {
  return PREFIX + "pending/" + digest(token);
}

// Cleanup failures must never turn a successful SMTP transaction into a retry.
export async function discard(env: Env, keys: string[]): Promise<void> {
  if (!keys.length) return;
  try {
    await mailBucket(env).delete(keys);
  } catch {
    console.warn("Temporary mail file cleanup deferred to scheduled sweep");
  }
}

// Also removes abandoned uploads and objects orphaned by interrupted requests.
export async function sweepMailFiles(env: Env, pendingTtl: number): Promise<void> {
  const bucket = env.MAIL_FILES;
  if (!bucket) return;
  const now = Date.now();
  let cursor: string | undefined;
  do {
    const page: R2Objects = await bucket.list({ prefix: PREFIX, cursor, limit: 500 });
    const expired = page.objects.filter(({ key, uploaded }) => {
      const age = now - uploaded.getTime();
      // Leave a margin for the initial D1 write and an in-flight confirmation.
      if (key.startsWith(PREFIX + "pending/")) return age > pendingTtl + 60_000;
      return key.startsWith(PREFIX + "upload/") && age > UPLOAD_TTL_MS;
    });
    if (expired.length) await bucket.delete(expired.map((obj) => obj.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}
