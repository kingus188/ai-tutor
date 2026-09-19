import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface Sealer {
  seal(data: unknown): string;
  // 密文被篡改或密钥不对时抛错
  unseal<T>(token: string): T;
}

// AES-256-GCM：既加密（客户端看不到内容），又防篡改（改了就解不开）
export function createSealer(secret: string): Sealer {
  const key = createHash("sha256").update(secret).digest();

  return {
    seal(data) {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const encrypted = Buffer.concat([cipher.update(JSON.stringify(data), "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64url");
    },

    unseal<T>(token: string): T {
      const buf = Buffer.from(token, "base64url");
      const decipher = createDecipheriv("aes-256-gcm", key, buf.subarray(0, IV_BYTES));
      decipher.setAuthTag(buf.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
      const plain = Buffer.concat([decipher.update(buf.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]);
      return JSON.parse(plain.toString("utf8")) as T;
    },
  };
}
