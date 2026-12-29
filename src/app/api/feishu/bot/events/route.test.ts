import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { middleware } from "../../../../../middleware";
import { GET, POST } from "./route";

const ENV_KEYS = [
  "FEISHU_APP_ID",
  "FEISHU_APP_SECRET",
  "FEISHU_BOT_ENABLED",
  "FEISHU_BOT_VERIFY_TOKEN",
  "FEISHU_BOT_LLM_ENABLED",
  "FEISHU_BOT_LLM_API_KEY",
  "FEISHU_BOT_LLM_MODEL",
  "DEEPSEEK_API_KEY",
] as const;

describe("feishu bot event route", () => {
  beforeEach(() => {
    for (const key of ENV_KEYS) vi.stubEnv(key, "");
    vi.stubEnv("FEISHU_APP_ID", "cli_test");
    vi.stubEnv("FEISHU_APP_SECRET", "secret");
    vi.stubEnv("FEISHU_BOT_ENABLED", "1");
    vi.stubEnv("FEISHU_BOT_VERIFY_TOKEN", "verification-token");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("answers URL verification without authentication", async () => {
    const request = new NextRequest("http://localhost/api/feishu/bot/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "url_verification",
        token: "verification-token",
        challenge: "challenge-value",
      }),
    });
    const response = await POST(request);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ challenge: "challenge-value" });
  });

  it("keeps the webhook public while requiring signature at the route", async () => {
    const response = await middleware(new NextRequest("http://localhost/api/feishu/bot/events", {
      method: "POST",
    }));
    expect(response.status).not.toBe(401);
    expect(response.headers.get("location")).toBeNull();
  });

  it("rejects URL verification with the wrong token", async () => {
    const request = new NextRequest("http://localhost/api/feishu/bot/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "url_verification",
        token: "wrong-token",
        challenge: "challenge-value",
      }),
    });
    const response = await POST(request);
    expect(response.status).toBe(403);
  });

  it("reports LLM configuration without exposing the API key", async () => {
    vi.stubEnv("FEISHU_BOT_LLM_ENABLED", "1");
    vi.stubEnv("FEISHU_BOT_LLM_API_KEY", "secret-value-that-must-not-leak");
    vi.stubEnv("FEISHU_BOT_LLM_MODEL", "deepseek-flash");
    const response = await GET();
    const payload = await response.json();
    expect(payload).toMatchObject({
      ok: true,
      llmConfigured: true,
      llmModel: "deepseek-flash",
    });
    expect(JSON.stringify(payload)).not.toContain("secret-value-that-must-not-leak");
  });
});
