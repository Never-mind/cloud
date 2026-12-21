import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  queryRows: vi.fn(),
  updateCloudRow: vi.fn(),
  recordOperationLog: vi.fn(),
}));

vi.mock("./db", () => ({ queryRows: mocks.queryRows }));
vi.mock("./cloud-service", () => ({ updateCloudRow: mocks.updateCloudRow }));
vi.mock("./operation-log", () => ({ recordOperationLog: mocks.recordOperationLog }));

import {
  buildCloudReceiptConfirmationCard,
  buildCloudReceiptPlan,
  executeCloudReceiptPlan,
  formatCloudReceiptExecutionSummary,
  parseCloudReceiptIntent,
  selectCloudReceiptOperations,
} from "./feishu-bot-cloud-receipt";

const baseRows = [
  {
    id: "row-1",
    period: "202610",
    batchCode: "HC-202610-264838",
    customer: "Hengshan",
    currency: "USD",
    collectionPayer: "Hengshan",
    collectionPayee: "香港万众",
    collectionCurrency: "",
    collectionExchangeRate: null,
    collectionNetAmount: null,
    collectionTaxRate: null,
    collectionTaxAmount: null,
    collectionTotalAmount: null,
    collectionDate: null,
    collected: 0,
    invoiceNo: "WZ-202610-0002",
    invoiceCurrency: "USD",
    invoiceNetAmount: "2727.4800",
    invoiceTaxRate: "0.000000",
    invoiceTaxAmount: "0.0000",
    invoiceTotalAmount: "2727.4800",
    invoiceExchangeRate: null,
    invoicePayer: "Hengshan",
    invoicePayee: "香港万众",
    confirmed: 0,
  },
  {
    id: "row-2",
    period: "202610",
    batchCode: "HC-202610-264838",
    customer: "Hengshan",
    currency: "USD",
    collectionPayer: "Hengshan",
    collectionPayee: "香港万众",
    collectionCurrency: "",
    collectionExchangeRate: null,
    collectionNetAmount: null,
    collectionTaxRate: null,
    collectionTaxAmount: null,
    collectionTotalAmount: null,
    collectionDate: null,
    collected: 0,
    invoiceNo: "共 2 张发票",
    invoiceCurrency: "USD",
    invoiceNetAmount: "10421.9200",
    invoiceTaxRate: "0.000000",
    invoiceTaxAmount: "0.0000",
    invoiceTotalAmount: "10421.9200",
    invoiceExchangeRate: null,
    invoicePayer: "Hengshan",
    invoicePayee: "香港万众",
    confirmed: 0,
  },
];

beforeEach(() => {
  mocks.queryRows.mockReset();
  mocks.updateCloudRow.mockReset();
  mocks.recordOperationLog.mockReset();
});

describe("parseCloudReceiptIntent", () => {
  it("parses the natural-language Huawei Cloud receipt request", () => {
    expect(parseCloudReceiptIntent(
      "帮我把华为云对账202610hengshan的对账根据发票金额填写实收，然后将该记录改为已收款",
      { today: "2026-12-14" },
    )).toEqual({
      period: "202610",
      customerQuery: "hengshan",
      markCollected: true,
      receiptDate: "2026-12-14",
      message: "帮我把华为云对账202610hengshan的对账根据发票金额填写实收，然后将该记录改为已收款",
    });
  });

  it("supports customer names before the period and only-fill instructions", () => {
    expect(parseCloudReceiptIntent(
      "把Hengshan的2026年10月华为云对账按发票金额填实收，先不要标记已收款",
      { today: "2026-12-14" },
    )).toMatchObject({
      period: "202610",
      customerQuery: "Hengshan",
      markCollected: false,
    });
  });

  it("uses an explicit receipt date when provided", () => {
    expect(parseCloudReceiptIntent(
      "华为云对账 202610 Hengshan 按发票金额填写实收，2026-12-10 改为已收款",
      { today: "2026-12-14" },
    )).toMatchObject({ receiptDate: "2026-12-10", markCollected: true });
  });

  it("ignores unrelated text", () => {
    expect(parseCloudReceiptIntent("帮我查一下今天天气", { today: "2026-12-14" })).toBeNull();
  });
});

describe("buildCloudReceiptPlan", () => {
  const intent = parseCloudReceiptIntent(
    "帮我把华为云对账202610hengshan根据发票金额填写实收并改为已收款",
    { today: "2026-12-14" },
  )!;

  it("builds receipt patches for all matching rows from invoice amounts", () => {
    const plan = buildCloudReceiptPlan(intent, baseRows);
    expect(plan.totalCurrency).toBe("USD");
    expect(plan.totalAmount).toBe(13149.4);
    expect(plan.operations).toHaveLength(2);
    expect(plan.operations[0].patch).toEqual({
      collectionCurrency: "USD",
      collectionExchangeRate: 1,
      collectionNetAmount: 2727.48,
      collectionTaxRate: 0,
      collectionTaxAmount: 0,
      collectionTotalAmount: 2727.48,
      collectionDate: "2026-12-14",
      collectionPayer: "Hengshan",
      collectionPayee: "香港万众",
      collected: 1,
    });
    expect(plan.operations[1].patch.collectionTotalAmount).toBe(10421.92);
  });

  it("blocks automatic overwrite when existing receipt differs from invoice", () => {
    expect(() => buildCloudReceiptPlan(intent, [
      { ...baseRows[0], collectionTotalAmount: "2700.0000", collectionCurrency: "USD" },
    ])).toThrow("已有实收");
  });

  it("blocks incomplete invoice amounts", () => {
    expect(() => buildCloudReceiptPlan(intent, [
      { ...baseRows[0], invoiceNetAmount: null, invoiceTaxAmount: null, invoiceTotalAmount: null },
    ])).toThrow("缺少完整且一致的发票金额");
  });

  it("supports selecting all rows or one row", () => {
    const plan = buildCloudReceiptPlan(intent, baseRows);
    expect(selectCloudReceiptOperations(plan, { scope: "all" })).toHaveLength(2);
    expect(selectCloudReceiptOperations(plan, { scope: "row", rowId: "row-2" }))
      .toMatchObject([{ rowId: "row-2", invoiceTotalAmount: 10421.92 }]);
  });
});

describe("cloud receipt confirmation and execution", () => {
  const intent = parseCloudReceiptIntent(
    "帮我把华为云对账202610hengshan根据发票金额填写实收并改为已收款",
    { today: "2026-12-14" },
  )!;

  it("renders confirmation totals and selection buttons", () => {
    const card = buildCloudReceiptConfirmationCard(buildCloudReceiptPlan(intent, baseRows), "token-1");
    const body = JSON.stringify(card);
    expect(body).toContain("华为云实收待确认");
    expect(body).toContain("USD 13,149.40");
    expect(body).toContain("确认全部（2条）");
    expect(body).toContain("仅第1条");
    expect(body).toContain("仅第2条");
    expect(body).toContain("合并发票金额");
  });

  it("updates only the selected row and records an audit log", async () => {
    const plan = buildCloudReceiptPlan(intent, baseRows);
    mocks.queryRows.mockResolvedValue([baseRows[1]]);
    mocks.updateCloudRow.mockImplementation(async (id, patch) => ({
      ...baseRows[1],
      id,
      ...patch,
    }));
    const result = await executeCloudReceiptPlan(
      plan,
      { scope: "row", rowId: "row-2" },
      { userId: "u1", displayName: "Neo", email: "neo@example.com" },
      "action-1",
    );
    expect(mocks.updateCloudRow).toHaveBeenCalledTimes(1);
    expect(mocks.updateCloudRow.mock.calls[0][0]).toBe("row-2");
    expect(mocks.recordOperationLog).toHaveBeenCalledTimes(1);
    expect(formatCloudReceiptExecutionSummary(result)).toContain("USD 10,421.92");
  });

  it("aborts before writing if invoice amount changed after confirmation", async () => {
    const plan = buildCloudReceiptPlan(intent, baseRows);
    mocks.queryRows.mockResolvedValue([{ ...baseRows[0], invoiceTotalAmount: "2800.0000", invoiceNetAmount: "2800.0000" }]);
    await expect(executeCloudReceiptPlan(
      plan,
      { scope: "row", rowId: "row-1" },
      { userId: "u1", displayName: "Neo", email: "neo@example.com" },
      "action-2",
    )).rejects.toThrow("已变化");
    expect(mocks.updateCloudRow).not.toHaveBeenCalled();
  });
});
