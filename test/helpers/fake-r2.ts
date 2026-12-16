import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

export class FakeR2 {
  objects = new Map<string, { bytes: Buffer; uploaded: Date }>();
  binding = this as unknown as R2Bucket;

  async put(key: string, value: string | Uint8Array, options: { sha256: string }) {
    const bytes = typeof value === "string" ? Buffer.from(value) : Buffer.from(value);
    if (createHash("sha256").update(bytes).digest("hex") !== options.sha256) throw new Error("Bad checksum");
    const uploaded = new Date();
    this.objects.set(key, { bytes, uploaded });
    return { key, uploaded };
  }

  async get(key: string) {
    const item = this.objects.get(key);
    if (!item) return null;
    return {
      key, uploaded: item.uploaded, size: item.bytes.length,
      body: { cancel: async () => {} },
      text: async () => item.bytes.toString(),
      arrayBuffer: async () => Uint8Array.from(item.bytes).buffer,
    };
  }

  async list({ prefix }: { prefix: string }) {
    return {
      objects: [...this.objects].filter(([key]) => key.startsWith(prefix))
        .map(([key, item]) => ({ key, uploaded: item.uploaded })),
      truncated: false,
    };
  }

  async delete(keys: string[]) {
    for (const key of keys) this.objects.delete(key);
  }
}
