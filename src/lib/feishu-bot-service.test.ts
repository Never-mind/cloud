import { createCipheriv, createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildFeishuBotConfirmationCard,
  buildFeishuBotLlmCommand,
  buildFeishuInvoicePayload,
  enrichFeishuBotCommandWithLlm,
  handleFeishuBotWebhook,
  parseFeishuBotCommand,
  scheduleFeishuBotProgressFeedback,
} from "./feishu-bot-service";
import type { InvoiceRecognition } from "./invoice-recognition-service";
import { feishuBotSignature } from "./feishu-bot-security";

function encrypt(value: object, encryptKey: string) {
  const key = createHash("sha256").update(encryptKey, "utf8").digest();
  const iv = Buffer.from("1234567890abcdef");
  const cipher = createCipheriv("aes-256-cbc", key, iv);
  return Buffer.concat([
    iv,
    cipher.update(JSON.stringify(value), "utf8"),
    cipher.final(),
  ]).toString("base64");
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("feishu bot commands", () => {
  it.each([
    ["录入成本发票 PJ-20261201-0001", "PJ-20261201-0001"],
    ["上传这张发票到 pj-20261201-0001 项目", "PJ-20261201-0001"],
  ])("extracts project number from %s", (message, projectNo) => {
    expect(parseFeishuBotCommand(message)).toMatchObject({ kind: "select_project", projectNo });
  });

  it("recognizes test, cancel and help commands", () => {
    expect(parseFeishuBotCommand("测试").kind).toBe("test");
    expect(parseFeishuBotCommand("取消").kind).toBe("cancel_context");
    expect(parseFeishuBotCommand("帮助").kind).toBe("help");
    expect(parseFeishuBotCommand("今天天气如何").kind).toBe("unknown");
  });

  it.each([
    "把这张发票录到极兔2台交换机采购项目",
    "这是滴滴3月扩容项目的发票",
    "项目名称是滴滴年框",
    "录入到极兔网络巡检",
  ])("recognizes natural project descriptions without a project number: %s", (message) => {
    expect(parseFeishuBotCommand(message).kind).toBe("project_query");
  });

  it("recognizes project progress queries before generic PJ selection", () => {
    expect(parseFeishuBotCommand("查询极兔巡检项目进度")).toMatchObject({
      kind: "bot_query",
      intent: { kind: "project", query: "极兔巡检" },
    });
    expect(parseFeishuBotCommand("查一下 PJ-20261201-0001 详情")).toMatchObject({
      kind: "bot_query",
      intent: { kind: "project", query: "PJ-20261201-0001" },
    });
  });

  it("recognizes a local invoice issue command before project-number selection", () => {
    expect(parseFeishuBotCommand(
      "给PJ-20261110-0001本地开一张发票，金额101 CNY",
    )).toMatchObject({
      kind: "local_invoice_action",
      intent: {
        mode: "local",
        projectNo: "PJ-20261110-0001",
        amount: 101,
        currency: "CNY",
      },
    });
  });

  it("recognizes a numbered Huawei Cloud receipt and local-invoice batch", () => {
    const command = parseFeishuBotCommand([
      "帮我在华为云做以下操作\\",
      "1、2026年10月hengshan的记录登记为已收款，收款金额根据发票金额来\\",
      "2、2026年10月的llama华为云使用本地开票，开票后发票这里发我",
    ].join("\n"));
    expect(command).toMatchObject({
      kind: "huawei_cloud_batch",
      parsed: {
        receiptIntents: [expect.objectContaining({ period: "202610", customerQuery: "hengshan", markCollected: true })],
        invoiceIntents: [expect.objectContaining({ period: "202610", customerQuery: "llama", sendFile: true })],
      },
    });
  });

  it("recognizes a standalone Huawei Cloud local-invoice command", () => {
    expect(parseFeishuBotCommand("2026年10月的llama华为云使用本地开票，开票后发票这里发我")).toMatchObject({
      kind: "huawei_cloud_row_invoice",
      intent: { period: "202610", customerQuery: "llama", sendFile: true },
    });
  });

  it("recognizes natural-language Huawei Cloud receipt commands", () => {
    expect(parseFeishuBotCommand(
      "帮我把华为云对账202610hengshan的对账根据发票金额填写实收，然后将该记录改为已收款",
    )).toMatchObject({
      kind: "cloud_receipt_action",
      intent: {
        period: "202610",
        customerQuery: "hengshan",
        markCollected: true,
      },
    });
  });

  it("recognizes a power snapshot receipt command embedded with a Markdown link", () => {
    expect(parseFeishuBotCommand(
      "帮我把这一条算力对账单[FWF-CL-USD202609](http://127.0.0.1:5174/finance/service-fee-snapshot-items?snapshotNo=FWF-CL-USD202609)改为已回款，回款金额按发票金额开",
      { today: "2026-12-30" },
    )).toMatchObject({
      kind: "receipt_registration_action",
      intent: {
        module: "power",
        snapshotNo: "FWF-CL-USD202609",
        amountMode: "invoice",
        receiptDate: "2026-12-30",
      },
    });
  });
});

describe("feishu bot LLM command mapping", () => {
  it("maps unified receipt registration decisions to the confirmation workflow", () => {
    expect(buildFeishuBotLlmCommand({
      action: "register_receipt",
      confidence: 0.95,
      module: "cloud",
      period: "202610",
      customerQuery: "Unlimit Leasing",
      accountQuery: "账号2",
      amountMode: "invoice",
      receiptDate: "2026-12-30",
      bankSerialNo: "FBSN-HW-202610",
    }, "把华为云202610 Unlimit Leasing 改为已回款", { today: "2026-12-30" })).toMatchObject({
      kind: "receipt_registration_action",
      intent: {
        module: "cloud",
        period: "202610",
        customerQuery: "Unlimit Leasing",
        accountQuery: "账号2",
        amountMode: "invoice",
        receiptDate: "2026-12-30",
        bankSerialNo: "FBSN-HW-202610",
      },
    });
  });

  it("maps natural-language invoice upload instructions into the safe project flow", () => {
    expect(buildFeishuBotLlmCommand(
      {
        action: "upload_invoice",
        confidence: 0.94,
        projectNo: "",
        projectQuery: "极兔2台交换机采购",
      },
      "把下一张供应商发票归档到极兔2台交换机采购",
    )).toEqual({
      kind: "project_query",
      message: "极兔2台交换机采购",
    });
    expect(buildFeishuBotLlmCommand(
      {
        action: "upload_invoice",
        confidence: 0.98,
        projectNo: "PJ-20261218-0001",
        projectQuery: "极兔2台交换机采购",
      },
      "这张发票放到 PJ-20261218-0001",
    )).toMatchObject({
      kind: "select_project",
      projectNo: "PJ-20261218-0001",
    });
  });

  it("maps structured invoice slots without bypassing the existing confirmation path", () => {
    expect(buildFeishuBotLlmCommand(
      {
        action: "issue_invoice",
        confidence: 0.93,
        projectNo: "",
        projectQuery: "极兔巡检",
        mode: "approval",
        amount: 101,
        amountKind: "gross",
        currency: "USD",
        taxRate: 16,
        dueDate: "2027-01-20",
      },
      "极兔巡检那单下个月20号收款，按101美金走审批开票",
    )).toMatchObject({
      kind: "local_invoice_action",
      intent: {
        mode: "approval",
        projectQuery: "极兔巡检",
        amount: 101,
        amountKind: "gross",
        currency: "USD",
        taxRate: 16,
        dueDate: "2027-01-20",
      },
    });
  });

  it("maps Huawei Cloud receipt and multi-operation batches", () => {
    expect(buildFeishuBotLlmCommand(
      {
        action: "update_cloud_receipt",
        confidence: 0.96,
        period: "202610",
        customerQuery: "hengshan",
        markCollected: true,
      },
      "10月hengshan那笔应该按发票金额登记实收，已经收到了",
      { today: "2026-12-18" },
    )).toMatchObject({
      kind: "cloud_receipt_action",
      intent: {
        period: "202610",
        customerQuery: "hengshan",
        markCollected: true,
        receiptDate: "2026-12-18",
      },
    });

    expect(buildFeishuBotLlmCommand(
      {
        action: "cloud_batch",
        confidence: 0.97,
        operations: [
          { type: "receipt", period: "202610", customerQuery: "hengshan", markCollected: true },
          {
            type: "invoice",
            period: "202610",
            periods: ["202610"],
            customerQuery: "llama",
            sendFile: true,
          },
        ],
      },
      "华为云两件事：hengshan收款，llama开票",
      { today: "2026-12-18" },
    )).toMatchObject({
      kind: "huawei_cloud_batch",
      parsed: {
        receiptIntents: [{ period: "202610", customerQuery: "hengshan", markCollected: true }],
        invoiceIntents: [{ period: "202610", customerQuery: "llama", sendFile: true }],
        unsupported: [],
      },
    });
  });

  it("maps all read-only natural-language queries", () => {
    expect(buildFeishuBotLlmCommand({
      action: "query_invoice",
      confidence: 0.98,
      invoiceQuery: "WZ-202612-0001",
    }, "那张 WZ-202612-0001 是什么状态")).toMatchObject({
      kind: "bot_query",
      intent: { kind: "invoice", query: "WZ-202612-0001" },
    });
    expect(buildFeishuBotLlmCommand({
      action: "query_cloud_period",
      confidence: 0.95,
      period: "202610",
      customerQuery: "Hengshan",
    }, "看看10月Hengshan在华为云的账单")).toMatchObject({
      kind: "bot_query",
      intent: { kind: "cloud_period", period: "202610", customerQuery: "Hengshan" },
    });
    expect(buildFeishuBotLlmCommand({
      action: "query_customer",
      confidence: 0.96,
      customerQuery: "Hengshan",
    }, "Hengshan这个客户最近合作怎么样")).toMatchObject({
      kind: "bot_query",
      intent: { kind: "customer", query: "Hengshan" },
    });
  });

  it("enriches a broad invoice rule with fields the rule parser missed", () => {
    const message = "给极兔巡检这单走本地开票，票面101块人民币，13个点，约定下个月20号收款";
    const ruleCommand = parseFeishuBotCommand(message);
    const enriched = enrichFeishuBotCommandWithLlm(
      ruleCommand,
      {
        action: "issue_invoice",
        confidence: 0.93,
        projectNo: "",
        projectQuery: "极兔巡检",
        mode: "local",
        amount: 101,
        amountKind: "gross",
        currency: "CNY",
        taxRate: 13,
        dueDate: "2027-01-20",
      },
      message,
      { today: "2026-12-18" },
    );
    expect(enriched).toMatchObject({
      kind: "local_invoice_action",
      intent: {
        mode: "local",
        projectQuery: "极兔巡检",
        amount: 101,
        amountKind: "gross",
        currency: "CNY",
        taxRate: 13,
        dueDate: "2027-01-20",
      },
    });
  });

  it("never replaces a deterministic command with an unrelated LLM action", () => {
    const ruleCommand = parseFeishuBotCommand("把这张发票录到极兔2台交换机采购项目");
    expect(enrichFeishuBotCommandWithLlm(
      ruleCommand,
      { action: "query_customer", confidence: 0.99, customerQuery: "极兔" },
      "把这张发票录到极兔2台交换机采购项目",
    )).toBeNull();
  });

  it("maps CRM receipt synchronization and allocation to the confirmation flow", () => {
    const message = "华为云的hengshan账号10月的货款已经打过来了，帮我从BI系统那边抓取数据过来，然后分摊到对应的账单实收里";
    expect(buildFeishuBotLlmCommand(
      {
        action: "sync_crm_receipts_and_allocate",
        confidence: 0.98,
        period: "202610",
        periods: ["202610"],
        customerQuery: "Hengshan",
      },
      message,
    )).toEqual({
      kind: "crm_receipt_allocation_action",
      intent: {
        periods: ["202610"],
        customerQuery: "Hengshan",
        message,
      },
      message,
    });
  });

  it("keeps incomplete or unsupported BI requests out of direct writes", () => {
    expect(buildFeishuBotLlmCommand(
      { action: "unsupported_bi_receipt_sync", confidence: 0.98 },
      "把 BI 系统里的所有数据改一下",
    )).toMatchObject({ kind: "unsupported_bi_receipt_sync" });
  });
});

describe("feishu bot progress feedback", () => {
  it("sends processing feedback and a repeat notice only while work is still running", async () => {
    vi.useFakeTimers();
    try {
      const sendText = vi.fn(async () => undefined);
      const progress = scheduleFeishuBotProgressFeedback({
        openId: "ou_test",
        sendText,
        firstDelayMs: 3000,
        repeatDelayMs: 20000,
      });
      await vi.advanceTimersByTimeAsync(2999);
      expect(sendText).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(sendText).toHaveBeenCalledTimes(1);
      expect(sendText).toHaveBeenLastCalledWith(
        "ou_test",
        "已收到，正在处理，请稍候。处理完成后会在这里发送结果。",
      );

      await vi.advanceTimersByTimeAsync(17000);
      expect(sendText).toHaveBeenCalledTimes(2);
      expect(sendText).toHaveBeenLastCalledWith("ou_test", "仍在处理中，请稍候…");
      progress.finish();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not send progress feedback when work finishes before the delay", async () => {
    vi.useFakeTimers();
    try {
      const sendText = vi.fn(async () => undefined);
      const progress = scheduleFeishuBotProgressFeedback({
        openId: "ou_test",
        sendText,
        firstDelayMs: 3000,
        repeatDelayMs: 20000,
      });
      await vi.advanceTimersByTimeAsync(2500);
      progress.finish();
      await vi.advanceTimersByTimeAsync(30000);
      expect(sendText).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("feishu bot confirmation card", () => {
  it("derives missing tax fields from the recognized total and net amount", () => {
    const recognition = {
      form: {
        type: "cost",
        invoiceNo: "FA26-2304923",
        invoiceDate: "2026-12-08",
        amountExcludingTax: "1587.12",
        taxAmount: "",
        taxRate: "",
        invoiceTotal: "1841.06",
        currency: "USD",
        exchangeRate: "1",
        receivableDate: "2027-01-07",
        invoiceEntity: "SYSCOM",
        invoiceEntityId: "supplier-id",
        taxUuid: "",
      },
    } as InvoiceRecognition;
    const payload = buildFeishuInvoicePayload({
      id: "project-id",
      projectNo: "PJ-20261201-0001",
      contractingUnitId: "unit-id",
      contractingUnitName: "LUZ NEWMEDIA",
    }, recognition, "supplier-id", "翁耿旭Neo");
    expect(payload).toMatchObject({
      type: "cost",
      amountExcludingTax: "1587.12",
      taxAmount: "253.94",
      taxRate: "16",
      invoiceTotal: "1841.06",
      currency: "USD",
      invoiceEntityId: "supplier-id",
    });
  });

  it("contains confirmation and cancellation callbacks with the action token", () => {
    const recognition = {
      form: {
        invoiceNo: "FA26/2304923",
        invoiceDate: "2026-12-08",
        amountExcludingTax: "1587.12",
        taxAmount: "253.94",
        invoiceTotal: "1841.06",
        currency: "USD",
        invoiceEntity: "SYSCOM",
      },
    } as InvoiceRecognition;
    const card = buildFeishuBotConfirmationCard({
      token: "action-token",
      project: { projectNo: "PJ-20261201-0001", projectName: "极兔采购" },
      recognition,
      attachmentName: "FA26_2304923.pdf",
      warnings: [],
    });
    const actions = (card.elements[1] as { actions: Array<{ value: { token: string; action: string } }> }).actions;
    expect(actions.map((item) => item.value)).toEqual([
      { action: "confirm_cost_invoice", token: "action-token" },
      { action: "cancel_cost_invoice", token: "action-token" },
    ]);
  });
});

describe("feishu bot webhook verification", () => {
  it("returns the encrypted URL verification challenge", async () => {
    vi.stubEnv("FEISHU_APP_ID", "cli_test");
    vi.stubEnv("FEISHU_APP_SECRET", "secret");
    vi.stubEnv("FEISHU_BOT_VERIFY_TOKEN", "verification-token");
    vi.stubEnv("FEISHU_BOT_ENCRYPT_KEY", "encrypt-key");
    const rawBody = JSON.stringify({
      encrypt: encrypt({ challenge: "challenge-value", token: "verification-token", type: "url_verification" }, "encrypt-key"),
    });
    const timestamp = "1700000000";
    const nonce = "nonce";
    const result = await handleFeishuBotWebhook(rawBody, {
      timestamp,
      nonce,
      signature: feishuBotSignature({ timestamp, nonce, encryptKey: "encrypt-key", rawBody }),
    });
    expect(result).toMatchObject({
      status: 200,
      body: { challenge: "challenge-value" },
    });
  });
});
