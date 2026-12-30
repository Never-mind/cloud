import { afterEach, describe, expect, it, vi } from "vitest";
import {
  extractReceiptImageFacts,
  parseReceiptImageFacts,
} from "./feishu-bot-receipt-image";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("receipt image facts", () => {
  it("normalizes amount, currency, date, and receipt number", () => {
    expect(parseReceiptImageFacts(JSON.stringify({
      module: "cloud",
      period: "2026-10",
      customerQuery: "Hengshan",
      amount: "1,234.56",
      currency: "RMB",
      receiptDate: "2026/12/30",
      bankSerialNo: "FBSN-202610",
    }))).toEqual({
      module: "cloud",
      period: "202610",
      customerQuery: "Hengshan",
      amount: 1234.56,
      currency: "CNY",
      receiptDate: "2026-12-30",
      bankSerialNo: "FBSN-202610",
    });
  });

  it("sends the image to the configured multimodal model and parses the result", async () => {
    vi.stubEnv("FEISHU_BOT_LLM_ENABLED", "1");
    vi.stubEnv("FEISHU_BOT_LLM_API_KEY", "unit-test-key");
    vi.stubEnv("FEISHU_BOT_LLM_BASE_URL", "https://api.deepseek.com");
    vi.stubEnv("FEISHU_BOT_LLM_MODEL", "deepseek-flash");
    let capturedBody = "";
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBody = String(init?.body ?? "");
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{
            message: {
              content: JSON.stringify({
                amount: 904105.43,
                currency: "CNY",
                receiptDate: "2026-11-10",
                bankSerialNo: "FK202610290009",
              }),
            },
          }],
        }),
      } as Response;
    });
    const facts = await extractReceiptImageFacts({
      bytes: Buffer.from("fake-image"),
      contentType: "image/png",
      today: "2026-12-30",
      fetchImpl,
    });
    expect(facts).toMatchObject({
      amount: 904105.43,
      currency: "CNY",
      receiptDate: "2026-11-10",
      bankSerialNo: "FK202610290009",
    });
    expect(capturedBody).toContain("data:image/png;base64,");
    expect(capturedBody).toContain('"model":"deepseek-flash"');
  });
});
