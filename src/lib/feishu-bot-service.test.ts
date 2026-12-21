import { createCipheriv, createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildFeishuBotConfirmationCard,
  buildFeishuInvoicePayload,
  handleFeishuBotWebhook,
  parseFeishuBotCommand,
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
