import { afterEach, describe, expect, it, vi } from "vitest";
import { isFeishuBotLongConnectionEnabled } from "./feishu-bot-long-connection";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("feishu bot long connection config", () => {
  it("is enabled by default when the bot and Feishu app credentials are configured", () => {
    vi.stubEnv("FEISHU_APP_ID", "cli_test");
    vi.stubEnv("FEISHU_APP_SECRET", "test-secret");
    vi.stubEnv("FEISHU_BOT_ENABLED", "1");
    vi.stubEnv("FEISHU_BOT_VERIFY_TOKEN", "test-token");
    vi.stubEnv("FEISHU_BOT_LONG_CONNECTION", "");
    expect(isFeishuBotLongConnectionEnabled()).toBe(true);
  });

  it("can explicitly fall back to webhook mode", () => {
    vi.stubEnv("FEISHU_APP_ID", "cli_test");
    vi.stubEnv("FEISHU_APP_SECRET", "test-secret");
    vi.stubEnv("FEISHU_BOT_ENABLED", "1");
    vi.stubEnv("FEISHU_BOT_LONG_CONNECTION", "0");
    expect(isFeishuBotLongConnectionEnabled()).toBe(false);
  });

  it("stays disabled when the bot itself is disabled", () => {
    vi.stubEnv("FEISHU_APP_ID", "cli_test");
    vi.stubEnv("FEISHU_APP_SECRET", "test-secret");
    vi.stubEnv("FEISHU_BOT_ENABLED", "0");
    expect(isFeishuBotLongConnectionEnabled()).toBe(false);
  });
});
