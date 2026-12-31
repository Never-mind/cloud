import { createDecipheriv, hkdfSync } from "node:crypto";
import bundledBundle from "./feishu-bot-secrets.v1.json";

export type FeishuBotBundledSecretBundle = {
  version: number;
  algorithm: string;
  keyDerivation: string;
  keySource: string;
  salt: string;
  info: string;
  iv: string;
  tag: string;
  ciphertext: string;
};

export type FeishuBotBundledSecretValues = {
  FEISHU_BOT_VERIFY_TOKEN: string;
  FEISHU_BOT_LLM_API_KEY: string;
};

let loaded = false;

export function decryptFeishuBotBundledSecrets(
  bundle: FeishuBotBundledSecretBundle,
  appSecret: string,
): FeishuBotBundledSecretValues | null {
  if (
    bundle.version !== 1
    || bundle.algorithm !== "aes-256-gcm"
    || bundle.keyDerivation !== "hkdf-sha256"
    || bundle.keySource !== "FEISHU_APP_SECRET"
    || !appSecret.trim()
  ) return null;
  try {
    const salt = Buffer.from(bundle.salt, "base64");
    const info = Buffer.from(bundle.info, "base64");
    const key = Buffer.from(hkdfSync(
      "sha256",
      Buffer.from(appSecret, "utf8"),
      salt,
      info,
      32,
    ));
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(bundle.iv, "base64"),
    );
    decipher.setAAD(info);
    decipher.setAuthTag(Buffer.from(bundle.tag, "base64"));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(bundle.ciphertext, "base64")),
      decipher.final(),
    ]).toString("utf8");
    const parsed = JSON.parse(plain) as Partial<FeishuBotBundledSecretValues>;
    const verificationToken = String(parsed.FEISHU_BOT_VERIFY_TOKEN ?? "").trim();
    const llmApiKey = String(parsed.FEISHU_BOT_LLM_API_KEY ?? "").trim();
    if (!verificationToken || !llmApiKey) return null;
    return {
      FEISHU_BOT_VERIFY_TOKEN: verificationToken,
      FEISHU_BOT_LLM_API_KEY: llmApiKey,
    };
  } catch {
    return null;
  }
}

export function loadFeishuBotBundledSecrets() {
  if (loaded) return;
  loaded = true;
  if (/^(0|false|off)$/i.test((process.env.FEISHU_BOT_BUNDLED_SECRETS ?? "").trim())) return;
  const appSecret = String(process.env.FEISHU_APP_SECRET ?? "").trim();
  if (!appSecret) return;
  const values = decryptFeishuBotBundledSecrets(
    bundledBundle as FeishuBotBundledSecretBundle,
    appSecret,
  );
  if (!values) {
    console.warn("[feishu-bot] 内置加密配置解密失败，将继续使用环境变量");
    return;
  }
  for (const key of ["FEISHU_BOT_VERIFY_TOKEN", "FEISHU_BOT_LLM_API_KEY"] as const) {
    if (!String(process.env[key] ?? "").trim()) process.env[key] = values[key];
  }
}
