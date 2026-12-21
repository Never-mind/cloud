import { createDecipheriv, createHash, timingSafeEqual } from "node:crypto";

export type FeishuBotRequestHeaders = {
  timestamp?: string | null;
  nonce?: string | null;
  signature?: string | null;
  contentType?: string | null;
};

function safeEqual(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function feishuBotSignature(input: {
  timestamp: string;
  nonce: string;
  encryptKey: string;
  rawBody: string;
}) {
  return createHash("sha256")
    .update(`${input.timestamp}${input.nonce}${input.encryptKey}${input.rawBody}`)
    .digest("hex");
}

export function verifyFeishuBotSignature(input: {
  rawBody: string;
  headers: FeishuBotRequestHeaders;
  encryptKey: string;
}) {
  if (!input.encryptKey) return true;
  const timestamp = String(input.headers.timestamp ?? "").trim();
  const nonce = String(input.headers.nonce ?? "").trim();
  const signature = String(input.headers.signature ?? "").trim().toLowerCase();
  if (!timestamp || !nonce || !signature) return false;
  return safeEqual(
    signature,
    feishuBotSignature({
      timestamp,
      nonce,
      encryptKey: input.encryptKey,
      rawBody: input.rawBody,
    }),
  );
}

/** 飞书 Encrypt Key 事件解密：SHA-256(key) 为 AES-256-CBC 密钥，密文前 16 字节为 IV。 */
export function decryptFeishuBotPayload(encrypted: string, encryptKey: string) {
  if (!encryptKey) throw new Error("收到加密事件，但未配置 Encrypt Key");
  const payload = Buffer.from(encrypted, "base64");
  if (payload.length <= 16) throw new Error("飞书加密事件内容无效");
  const key = createHash("sha256").update(encryptKey, "utf8").digest();
  const decipher = createDecipheriv("aes-256-cbc", key, payload.subarray(0, 16));
  const decrypted = Buffer.concat([decipher.update(payload.subarray(16)), decipher.final()]).toString("utf8");
  return JSON.parse(decrypted) as Record<string, unknown>;
}

export function verifyFeishuBotToken(actual: unknown, expected: string) {
  const token = String(actual ?? "").trim();
  return Boolean(token && expected && safeEqual(token, expected));
}

export function verifyFeishuBotTenant(body: Record<string, unknown>, expected: string) {
  if (!expected) return true;
  const header = body.header && typeof body.header === "object" ? body.header as Record<string, unknown> : {};
  const tenantKey = String(body.tenant_key ?? header.tenant_key ?? "").trim();
  return !tenantKey || safeEqual(tenantKey, expected);
}

export function parseJsonObject(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value !== "string") return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}
