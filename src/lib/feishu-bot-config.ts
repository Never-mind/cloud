import { getFeishuCredentials } from "./feishu-auth-config";
import { loadFeishuBotBundledSecrets } from "./feishu-bot-bundled-secrets";

export const DEFAULT_FEISHU_BOT_APP_BASE_URL = "https://cloud-purchase.wanzhongtech.com";

export function feishuBotEnv(name: string) {
  loadFeishuBotBundledSecrets();
  return String(process.env[name] ?? "").trim();
}

export type FeishuBotConfig = {
  appId: string;
  appSecret: string;
  verificationToken: string;
  encryptKey: string;
  baseUrl: string;
  actionTtlMinutes: number;
  maxFileBytes: number;
};

export function isFeishuBotEnabled() {
  return !/^(0|false|off)$/i.test(feishuBotEnv("FEISHU_BOT_ENABLED"));
}

export function getFeishuBotConfig(): FeishuBotConfig {
  if (!isFeishuBotEnabled()) {
    throw new Error("飞书业务机器人未启用（FEISHU_BOT_ENABLED=0）");
  }
  const { appId, appSecret } = getFeishuCredentials();
  const verificationToken = feishuBotEnv("FEISHU_BOT_VERIFY_TOKEN");
  if (!verificationToken) {
    throw new Error("未配置飞书事件 Verification Token（FEISHU_BOT_VERIFY_TOKEN）");
  }
  const encryptKey = feishuBotEnv("FEISHU_BOT_ENCRYPT_KEY");
  const ttl = Number(feishuBotEnv("FEISHU_BOT_ACTION_TTL_MINUTES") || 30);
  const maxFileMb = Number(feishuBotEnv("FEISHU_BOT_MAX_FILE_MB") || 20);
  return {
    appId,
    appSecret,
    verificationToken,
    encryptKey,
    baseUrl: (feishuBotEnv("FEISHU_BOT_APP_BASE_URL") || DEFAULT_FEISHU_BOT_APP_BASE_URL).replace(/\/+$/, ""),
    actionTtlMinutes: Number.isFinite(ttl) && ttl > 0 ? Math.min(Math.max(Math.floor(ttl), 5), 120) : 30,
    maxFileBytes: (Number.isFinite(maxFileMb) && maxFileMb > 0 ? Math.min(Math.max(maxFileMb, 1), 20) : 20) * 1024 * 1024,
  };
}
