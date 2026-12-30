import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chooseFeishuBotLlmModel,
  getFeishuBotLlmConfig,
  parseFeishuBotLlmResponse,
  resolveFeishuBotLlmDecision,
  type FeishuBotLlmConfig,
} from "./feishu-bot-llm";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("feishu bot LLM configuration", () => {
  it("stays disabled when no API key is configured", () => {
    vi.stubEnv("FEISHU_BOT_LLM_API_KEY", "");
    vi.stubEnv("DEEPSEEK_API_KEY", "");
    expect(getFeishuBotLlmConfig()).toBeNull();
  });

  it("loads DeepSeek defaults and normalizes the base URL", () => {
    vi.stubEnv("FEISHU_BOT_LLM_ENABLED", "1");
    vi.stubEnv("FEISHU_BOT_LLM_API_KEY", "test-key");
    vi.stubEnv("FEISHU_BOT_LLM_BASE_URL", "https://api.deepseek.com///");
    vi.stubEnv("FEISHU_BOT_LLM_MODEL", "");
    vi.stubEnv("FEISHU_BOT_LLM_COMPLEX_MODEL", "");
    expect(getFeishuBotLlmConfig()).toEqual({
      baseUrl: "https://api.deepseek.com",
      apiKey: "test-key",
      model: "deepseek-flash",
      complexModel: "deepseek-v4-pro",
      timeoutMs: 20000,
      minConfidence: 0.72,
    });
  });

  it("honors the explicit off switch", () => {
    vi.stubEnv("FEISHU_BOT_LLM_ENABLED", "off");
    vi.stubEnv("FEISHU_BOT_LLM_API_KEY", "test-key");
    expect(getFeishuBotLlmConfig()).toBeNull();
  });
});

describe("feishu bot LLM response validation", () => {
  it("parses a project progress query", () => {
    expect(parseFeishuBotLlmResponse(JSON.stringify({
      action: "query_project",
      confidence: 0.96,
      projectQuery: "极兔巡检",
      projectNo: null,
    }))).toEqual({
      action: "query_project",
      confidence: 0.96,
      projectNo: "",
      projectQuery: "极兔巡检",
    });
  });

  it("parses an upload instruction without guessing a project", () => {
    expect(parseFeishuBotLlmResponse(JSON.stringify({
      action: "upload_invoice",
      confidence: 0.9,
      projectNo: null,
      projectQuery: "极兔2台交换机采购",
    }))).toEqual({
      action: "upload_invoice",
      confidence: 0.9,
      projectNo: "",
      projectQuery: "极兔2台交换机采购",
    });
  });

  it("normalizes invoice fields and allows a zero tax rate", () => {
    expect(parseFeishuBotLlmResponse(JSON.stringify({
      action: "issue_invoice",
      confidence: 0.93,
      projectNo: null,
      projectQuery: "极兔巡检",
      invoiceMode: "approval",
      amount: 101,
      amountKind: "gross",
      currency: "RMB",
      taxRate: "13%",
      exchangeRate: 6.82,
      invoiceDate: "2026-12-18",
      dueDate: "2027-01-20",
      comment: "技术服务费",
    }))).toEqual({
      action: "issue_invoice",
      confidence: 0.93,
      projectNo: "",
      projectQuery: "极兔巡检",
      mode: "approval",
      amount: 101,
      amountKind: "gross",
      currency: "CNY",
      taxRate: 13,
      exchangeRate: 6.82,
      invoiceDate: "2026-12-18",
      dueDate: "2027-01-20",
      comment: "技术服务费",
    });
    expect(parseFeishuBotLlmResponse(JSON.stringify({
      action: "issue_invoice",
      confidence: 0.9,
      projectNo: "PJ-20261218-0001",
      invoiceMode: "local",
      taxRate: 0,
    }))).toMatchObject({
      action: "issue_invoice",
      projectNo: "PJ-20261218-0001",
      taxRate: 0,
    });
  });

  it("parses multi-period cloud invoice and batch operations", () => {
    expect(parseFeishuBotLlmResponse(JSON.stringify({
      action: "issue_cloud_invoice",
      confidence: 0.95,
      period: null,
      periods: ["2026-09", "2026-10"],
      customerQuery: "Hengshan",
      sendFile: true,
    }))).toMatchObject({
      action: "issue_cloud_invoice",
      period: "202609",
      periods: ["202609", "202610"],
      customerQuery: "Hengshan",
      sendFile: true,
    });
    expect(parseFeishuBotLlmResponse(JSON.stringify({
      action: "cloud_batch",
      confidence: 0.97,
      operations: [
        {
          type: "receipt",
          period: "2026-10",
          customerQuery: "hengshan",
          markCollected: true,
        },
        {
          type: "invoice",
          period: "2026-10",
          periods: ["2026-10"],
          customerQuery: "llama",
          sendFile: true,
        },
      ],
    }))).toMatchObject({
      action: "cloud_batch",
      operations: [
        { type: "receipt", period: "202610", customerQuery: "hengshan", markCollected: true },
        { type: "invoice", period: "202610", periods: ["202610"], customerQuery: "llama", sendFile: true },
      ],
    });
  });

  it.each([
    ["low confidence", { action: "query_project", confidence: 0.4, projectQuery: "极兔" }],
    ["unsupported action", { action: "drop_database", confidence: 0.99 }],
    ["fabricated project number", { action: "query_project", confidence: 0.9, projectNo: "ABC-1" }],
    ["unsupported currency", { action: "issue_invoice", confidence: 0.9, projectQuery: "极兔", currency: "XYZ" }],
    ["due date before invoice date", {
      action: "issue_invoice",
      confidence: 0.9,
      projectQuery: "极兔",
      invoiceDate: "2026-12-18",
      dueDate: "2026-12-17",
    }],
    ["invalid period in multi-period list", {
      action: "issue_cloud_invoice",
      confidence: 0.9,
      periods: ["2026-10", "2026-13"],
      customerQuery: "Hengshan",
    }],
    ["one-operation batch", {
      action: "cloud_batch",
      confidence: 0.9,
      operations: [{ type: "receipt", period: "2026-10", customerQuery: "Hengshan", markCollected: true }],
    }],
  ])("rejects %s", (_name, payload) => {
    expect(parseFeishuBotLlmResponse(JSON.stringify(payload))).toBeNull();
  });

  it("rejects non-JSON or malformed responses", () => {
    expect(parseFeishuBotLlmResponse("```json\n{\"action\":\"help\",\"confidence\":0.9}\n```")).toEqual({
      action: "help",
      confidence: 0.9,
    });
    expect(parseFeishuBotLlmResponse("not json")).toBeNull();
    expect(parseFeishuBotLlmResponse("")).toBeNull();
  });

  it("keeps BI receipt sync and allocation out of the direct receipt-update action", () => {
    expect(parseFeishuBotLlmResponse(JSON.stringify({
      action: "unsupported_bi_receipt_sync",
      confidence: 0.98,
    }))).toEqual({
      action: "unsupported_bi_receipt_sync",
      confidence: 0.98,
    });
  });

  it("parses supported CRM receipt synchronization and allocation intent", () => {
    expect(parseFeishuBotLlmResponse(JSON.stringify({
      action: "sync_crm_receipts_and_allocate",
      confidence: 0.96,
      period: "2026-10",
      periods: ["2026-10"],
      customerQuery: "Hengshan",
    }))).toEqual({
      action: "sync_crm_receipts_and_allocate",
      confidence: 0.96,
      period: "202610",
      periods: ["202610"],
      customerQuery: "Hengshan",
    });
  });

  it("parses unified receipt registration intent with amount mode, date, and receipt number", () => {
    expect(parseFeishuBotLlmResponse(JSON.stringify({
      action: "register_receipt",
      confidence: 0.96,
      module: "power",
      snapshotNo: "FWF-CL-USD202609",
      amountMode: "invoice",
      receiptDate: "2026-12-30",
      bankSerialNo: "FBSN-CL-202609",
    }))).toEqual({
      action: "register_receipt",
      confidence: 0.96,
      module: "power",
      snapshotNo: "FWF-CL-USD202609",
      amountMode: "invoice",
      receiptDate: "2026-12-30",
      bankSerialNo: "FBSN-CL-202609",
    });
    expect(parseFeishuBotLlmResponse(JSON.stringify({
      action: "register_receipt",
      confidence: 0.94,
      module: "cloud",
      period: "2026-10",
      customerQuery: "Hengshan",
      amountMode: "explicit",
      amount: 1234.56,
      currency: "USD",
      receiptDate: "2026-12-30",
      bankSerialNo: "FBSN-202610",
    }))).toMatchObject({
      module: "cloud",
      period: "202610",
      customerQuery: "Hengshan",
      amountMode: "explicit",
      amount: 1234.56,
      currency: "USD",
    });
  });
});

describe("feishu bot LLM request", () => {
  const config: FeishuBotLlmConfig = {
    baseUrl: "https://api.deepseek.com",
    apiKey: "unit-test-key",
    model: "deepseek-flash",
    complexModel: "deepseek-v4-pro",
    timeoutMs: 5000,
    minConfidence: 0.72,
  };

  it("uses JSON mode with the fast model for a normal message", async () => {
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedInit = init;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{
            message: {
              content: JSON.stringify({
                action: "query_project",
                confidence: 0.95,
                projectQuery: "极兔巡检",
              }),
            },
          }],
        }),
      } as Response;
    });
    const result = await resolveFeishuBotLlmDecision("帮我看看极兔巡检最近推进到哪儿了", {
      config,
      today: "2026-12-18",
      fetchImpl,
    });
    expect(result).toMatchObject({
      model: "deepseek-flash",
      decision: { action: "query_project", projectQuery: "极兔巡检" },
    });
    expect(capturedUrl).toBe("https://api.deepseek.com/chat/completions");
    const body = JSON.parse(String(capturedInit?.body)) as {
      model: string;
      response_format: { type: string };
      stream: boolean;
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.model).toBe("deepseek-flash");
    expect(body.response_format).toEqual({ type: "json_object" });
    expect(body.stream).toBe(false);
    expect(body.messages).toHaveLength(2);
    expect(body.messages[1]?.content).toContain("2026-12-18");
    expect(new Headers(capturedInit?.headers).get("authorization")).toBe("Bearer unit-test-key");
  });

  it("uses the Pro model for numbered multi-operation requests", () => {
    expect(chooseFeishuBotLlmModel(
      "帮我在华为云做以下操作\n1、2026年10月hengshan登记为已收款\n2、2026年10月llama本地开票并发我",
      config,
    )).toBe("deepseek-v4-pro");
    expect(chooseFeishuBotLlmModel("查询极兔巡检项目", config)).toBe("deepseek-flash");
  });

  it("returns null for invalid model JSON and throws on HTTP errors", async () => {
    const invalidFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: "{}" } }] }),
    } as Response));
    await expect(resolveFeishuBotLlmDecision("查询极兔巡检", {
      config,
      fetchImpl: invalidFetch,
    })).resolves.toBeNull();

    const failedFetch = vi.fn(async () => ({
      ok: false,
      status: 503,
      json: async () => ({}),
    } as Response));
    await expect(resolveFeishuBotLlmDecision("查询极兔巡检", {
      config,
      fetchImpl: failedFetch,
    })).rejects.toThrow("DeepSeek 接口返回 HTTP 503");
  });

  it("reports a safe timeout error", async () => {
    const timeoutFetch = vi.fn(async () => {
      const error = new Error("aborted");
      error.name = "AbortError";
      throw error;
    });
    await expect(resolveFeishuBotLlmDecision("查询极兔巡检", {
      config,
      fetchImpl: timeoutFetch,
    })).rejects.toThrow("DeepSeek 请求超时");
  });
});
