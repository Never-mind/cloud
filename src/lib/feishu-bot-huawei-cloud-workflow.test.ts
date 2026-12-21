import { describe, expect, it } from "vitest";
import {
  HUAWEI_CLOUD_BATCH_ACTION_TYPE,
  buildHuaweiCloudBatchConfirmationCard,
  buildHuaweiCloudBatchResultCard,
  parseCloudRowLocalInvoiceIntent,
  parseHuaweiCloudBatchCommand,
  type HuaweiCloudBatchPlan,
} from "./feishu-bot-huawei-cloud-workflow";
import type { CloudReceiptPlan } from "./feishu-bot-cloud-receipt";

const USER_MESSAGE = [
  "帮我在华为云做以下操作\\",
  "1、2026年10月hengshan的记录登记为已收款，收款金额根据发票金额来\\",
  "2、2026年10月的llama华为云使用本地开票，开票后发票这里发我",
].join("\n");

describe("Huawei Cloud multiline command parsing", () => {
  it("understands the two numbered receipt and local-invoice operations", () => {
    const parsed = parseHuaweiCloudBatchCommand(USER_MESSAGE, { today: "2026-12-14" });
    expect(parsed).not.toBeNull();
    expect(parsed?.items).toHaveLength(2);
    expect(parsed?.receiptIntents).toEqual([
      expect.objectContaining({
        period: "202610",
        customerQuery: "hengshan",
        markCollected: true,
        receiptDate: "2026-12-14",
      }),
    ]);
    expect(parsed?.invoiceIntents).toEqual([
      expect.objectContaining({
        period: "202610",
        customerQuery: "llama",
        sendFile: true,
      }),
    ]);
    expect(parsed?.unsupported).toEqual([]);
  });

  it("also parses plain newlines without literal backslashes", () => {
    const parsed = parseHuaweiCloudBatchCommand(USER_MESSAGE.replace(/\\/g, ""), {
      today: "2026-12-14",
    });
    expect(parsed?.receiptIntents[0]?.customerQuery).toBe("hengshan");
    expect(parsed?.invoiceIntents[0]?.customerQuery).toBe("llama");
  });

  it("parses a standalone Huawei Cloud local-invoice request", () => {
    expect(parseCloudRowLocalInvoiceIntent(
      "2026年10月的llama华为云使用本地开票，开票后发票这里发我",
      { today: "2026-12-14" },
    )).toMatchObject({
      period: "202610",
      customerQuery: "llama",
      sendFile: true,
    });
  });

  it("parses a multi-period Huawei Cloud local-invoice request", () => {
    expect(parseCloudRowLocalInvoiceIntent(
      "2026年9月至10月的Hengshan华为云使用本地开票，开票后发票这里发我",
      { today: "2026-12-14" },
    )).toMatchObject({
      period: "202609",
      periods: ["202609", "202610"],
      customerQuery: "Hengshan",
      sendFile: true,
    });
    expect(parseCloudRowLocalInvoiceIntent(
      "2026-09、2026-10的Hengshan华为云使用本地开票",
    )).toMatchObject({
      periods: ["202609", "202610"],
      customerQuery: "Hengshan",
    });
  });

  it("reports unsupported numbered items instead of guessing", () => {
    const parsed = parseHuaweiCloudBatchCommand([
      "帮我在华为云做以下操作",
      "1、2026年10月hengshan登记为已收款，收款金额根据发票金额来",
      "2、帮我随便处理一下",
    ].join("\n"), { today: "2026-12-14" });
    expect(parsed?.receiptIntents).toHaveLength(1);
    expect(parsed?.unsupported).toEqual([{ index: 2, text: "帮我随便处理一下" }]);
  });
});

const receiptPlan: CloudReceiptPlan = {
  version: 1,
  actionType: "cloud_update_receipt_from_invoice",
  intent: {
    period: "202610",
    customerQuery: "hengshan",
    markCollected: true,
    receiptDate: "2026-12-14",
    message: "receipt",
  },
  operations: [{
    rowId: "row-1",
    batchCode: "HC-202610-264838",
    customer: "Hengshan",
    invoiceNo: "WZ-202610-0002",
    currency: "USD",
    invoiceTotalAmount: 2727.48,
    patch: {},
    before: {
      collectionCurrency: "",
      collectionNetAmount: null,
      collectionTaxRate: null,
      collectionTaxAmount: null,
      collectionTotalAmount: null,
      collectionDate: "",
      collected: false,
    },
  }],
  totalAmount: 2727.48,
  totalCurrency: "USD",
};

const invoicePlan: HuaweiCloudBatchPlan["invoicePlans"][number] = {
  version: 1,
  planType: "cloud_row_local_invoice",
  intent: {
    period: "202610",
    customerQuery: "llama",
    sendFile: true,
    message: "invoice",
  },
  rowIds: ["row-2"],
  rows: [{
    id: "row-2",
    period: "202610",
    batchCode: "HC-202610-264838",
    account: "xcd-hwmo2-1209",
    customer: "Llama",
    currency: "USD",
    net: "1000.00",
    tax: "160.00",
    total: "1160.00",
  }],
  baseFingerprint: "{}",
  baseDraft: {
    source: "generated",
    sourceType: "cloud_row",
    sourceId: "row-2",
    period: "202610",
    customerId: "customer-llama",
    undertakingUnitId: "unit-hk",
    currency: "USD",
    amountExcludingTax: "1000.00",
    taxRate: "16",
    taxAmount: "160.00",
    amountIncludingTax: "1160.00",
    invoiceDate: "2026-12-14",
    dueDate: "2026-12-21",
    lines: [{ periodLabel: "2026-10", description: "Huawei Cloud service fee", amount: "1160.00" }],
  },
  preview: {
    customerName: "LLAMA MEXICO S.A. DE C.V.",
    sellerName: "HK WANZHONG TECHNOLOGY LIMITED",
    invoiceDate: "2026-12-14",
    dueDate: "2026-12-21",
    currency: "USD",
    exchangeRate: "1",
    amountExcludingTax: "1000.00",
    taxRate: "16",
    taxAmount: "160.00",
    amountIncludingTax: "1160.00",
    lines: [{ periodLabel: "2026-10", description: "Huawei Cloud service fee", amount: "1160.00" }],
    warnings: [],
  },
};

const plan: HuaweiCloudBatchPlan = {
  version: 1,
  actionType: HUAWEI_CLOUD_BATCH_ACTION_TYPE,
  originalMessage: USER_MESSAGE,
  receiptPlans: [receiptPlan],
  invoicePlans: [invoicePlan],
};

describe("Huawei Cloud batch cards", () => {
  it("shows all billing periods in the confirmation card", () => {
    const card = buildHuaweiCloudBatchConfirmationCard({
      ...plan,
      invoicePlans: [{
        ...invoicePlan,
        intent: { ...invoicePlan.intent, periods: ["202609", "202610"] },
      }],
    }, "token-1");
    expect(JSON.stringify(card)).toContain("2026-09、2026-10");
  });

  it("shows both numbered operations in one confirmation card", () => {
    const card = JSON.stringify(buildHuaweiCloudBatchConfirmationCard(plan, "token-1"));
    expect(card).toContain("华为云实收登记");
    expect(card).toContain("Hengshan");
    expect(card).toContain("USD 2,727.48");
    expect(card).toContain("华为云对账本地开票并发送PDF");
    expect(card).toContain("xcd-hwmo2-1209");
    expect(card).toContain("USD 1,160.00");
    expect(card).toContain("confirm_cloud_batch");
    expect(card).toContain("cancel_bot_action");
  });

  it("renders completion, failure and resend information in the result card", () => {
    const result = {
      ok: false,
      receiptResults: [{
        period: "202610",
        customerQuery: "hengshan",
        ok: true,
        updatedCount: 1,
        summary: "已更新 1 条记录，收款合计 USD 2,727.48",
      }],
      invoiceResults: [{
        period: "202610",
        customerQuery: "llama",
        ok: true,
        invoiceId: "invoice-1",
        invoiceNo: "WZ-202610-0003",
        currency: "USD",
        amountIncludingTax: "1160",
        fileName: "WZ-202610-0003.pdf",
        sent: false,
        error: "飞书上传超时",
      }],
      errors: ["飞书上传超时"],
    };
    const card = JSON.stringify(buildHuaweiCloudBatchResultCard({ token: "token-1", result }));
    expect(card).toContain("华为云操作部分完成");
    expect(card).toContain("WZ-202610-0003");
    expect(card).toContain("PDF发送失败");
    expect(card).toContain("resend_invoice_file");
  });
});
