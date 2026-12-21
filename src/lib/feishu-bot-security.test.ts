import { createCipheriv, createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  decryptFeishuBotPayload,
  feishuBotSignature,
  verifyFeishuBotSignature,
  verifyFeishuBotToken,
} from "./feishu-bot-security";

describe("feishu bot security", () => {
  it("decrypts an encrypted JSON event with the documented algorithm", () => {
    const key = createHash("sha256").update("test key", "utf8").digest();
    const iv = Buffer.from("1234567890abcdef");
    const cipher = createCipheriv("aes-256-cbc", key, iv);
    const encrypted = Buffer.concat([
      iv,
      cipher.update(JSON.stringify({ challenge: "ok", token: "token" }), "utf8"),
      cipher.final(),
    ]).toString("base64");
    expect(decryptFeishuBotPayload(encrypted, "test key")).toEqual({ challenge: "ok", token: "token" });
  });

  it("verifies the documented signature formula", () => {
    const rawBody = '{"encrypt":"cipher"}';
    const signature = feishuBotSignature({
      timestamp: "1700000000",
      nonce: "nonce",
      encryptKey: "secret",
      rawBody,
    });
    expect(verifyFeishuBotSignature({
      rawBody,
      encryptKey: "secret",
      headers: {
        timestamp: "1700000000",
        nonce: "nonce",
        signature,
      },
    })).toBe(true);
    expect(verifyFeishuBotSignature({
      rawBody,
      encryptKey: "secret",
      headers: {
        timestamp: "1700000000",
        nonce: "nonce",
        signature: "bad",
      },
    })).toBe(false);
  });

  it("requires the configured verification token", () => {
    expect(verifyFeishuBotToken("token", "token")).toBe(true);
    expect(verifyFeishuBotToken("other", "token")).toBe(false);
    expect(verifyFeishuBotToken("", "token")).toBe(false);
  });
});
