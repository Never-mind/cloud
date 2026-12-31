import { createCipheriv, hkdfSync, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  decryptFeishuBotBundledSecrets,
  type FeishuBotBundledSecretBundle,
} from "./feishu-bot-bundled-secrets";

function encrypt(values: Record<string, string>, appSecret: string): FeishuBotBundledSecretBundle {
  const salt = Buffer.from("test-salt");
  const info = Buffer.from("test-info");
  const key = Buffer.from(hkdfSync("sha256", Buffer.from(appSecret), salt, info, 32));
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(info);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(values), "utf8"),
    cipher.final(),
  ]);
  return {
    version: 1,
    algorithm: "aes-256-gcm",
    keyDerivation: "hkdf-sha256",
    keySource: "FEISHU_APP_SECRET",
    salt: salt.toString("base64"),
    info: info.toString("base64"),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
}

describe("bundled Feishu bot secrets", () => {
  const values = {
    FEISHU_BOT_VERIFY_TOKEN: "verify-token",
    FEISHU_BOT_LLM_API_KEY: "llm-key",
  };

  it("decrypts with the configured Feishu app secret", () => {
    expect(decryptFeishuBotBundledSecrets(encrypt(values, "app-secret"), "app-secret"))
      .toEqual(values);
  });

  it("returns null when the app secret is wrong or the bundle is malformed", () => {
    expect(decryptFeishuBotBundledSecrets(encrypt(values, "app-secret"), "wrong-secret"))
      .toBeNull();
    expect(decryptFeishuBotBundledSecrets({
      ...encrypt(values, "app-secret"),
      ciphertext: "invalid",
    }, "app-secret")).toBeNull();
  });
});
