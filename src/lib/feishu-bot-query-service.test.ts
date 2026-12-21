import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  queryRows: vi.fn(),
  listInvoices: vi.fn(),
  getSettlementProjectDetail: vi.fn(),
}));

vi.mock("./db", () => ({ queryRows: mocks.queryRows }));
vi.mock("./invoice-service", () => ({ listInvoices: mocks.listInvoices }));
vi.mock("./settlement-project-service", () => ({ getSettlementProjectDetail: mocks.getSettlementProjectDetail }));

import {
  answerBotCloudPeriodQuery,
  answerBotCustomerQuery,
  answerBotInvoiceQuery,
} from "./feishu-bot-query-service";

beforeEach(() => {
  mocks.queryRows.mockReset();
  mocks.listInvoices.mockReset();
  mocks.getSettlementProjectDetail.mockReset();
});

describe("feishu bot expanded query service", () => {
  it("queries a common invoice and formats its date and amount", async () => {
    mocks.listInvoices.mockResolvedValue({
      rows: [{
        invoiceNo: "WZ-202610-0003",
        status: "issued",
        customerDisplayName: "枭龙云",
        sellerDisplayName: "欣喜连连",
        period: "202610",
        invoiceDate: new Date("2026-12-15T06:00:00.000Z"),
        currency: "USD",
        amountIncludingTax: "124668.38",
        sourceType: "cloud_row",
      }],
      total: 1,
      page: 1,
      pageSize: 20,
      pageCount: 1,
    });

    const reply = await answerBotInvoiceQuery("WZ-202610-0003", "https://cloud.example.com");
    expect(reply).toContain("发票号：WZ-202610-0003");
    expect(reply).toContain("状态：已开具");
    expect(reply).toContain("金额：USD 124,668.38");
    expect(reply).toContain("开票日期：2026-12-15");
    expect(reply).toContain("来源：华为云对账");
  });

  it("summarizes a matching Huawei Cloud customer for the requested period", async () => {
    mocks.queryRows.mockResolvedValue([
      {
        id: "r1",
        period: "202610",
        customer: "Hengshan",
        collectionInvoice: "issued",
        invoiceNo: "WZ-202610-0001",
        collected: 1,
        customerReceivableTotalAmount: "1000.50",
      },
      {
        id: "r2",
        period: "202610",
        customer: "Hengshan",
        collectionInvoice: "not_issued",
        invoiceNo: "",
        collected: 0,
        customerReceivableTotalAmount: "500.25",
      },
    ]);

    const reply = await answerBotCloudPeriodQuery("202610", "Hengshan", "https://cloud.example.com");
    expect(reply).toContain("账期：2026-10");
    expect(reply).toContain("记录：2 条，已开票 1 条，已收款 1 条");
    expect(reply).toContain("客户应收合计（USD）：1,500.75");
    expect(reply).toContain("- Hengshan：2 条，已开票 1，已收款 1");
    expect(reply).toContain("/cloud/reconciliation?period=202610&keyword=Hengshan");
  });

  it("queries a customer and combines project, invoice and cloud summaries", async () => {
    mocks.queryRows
      .mockResolvedValueOnce([{
        customerId: "c1",
        customerCode: "custom01",
        shortName: "滴滴",
        name: "滴滴出行",
        status: "active",
        cooperationStatus: "normal",
      }])
      .mockResolvedValueOnce([{
        total: 3,
        activeCount: 2,
        quotedRevenueUsd: "3000",
        receivedRevenueUsd: "2000",
        grossProfitUsd: "800",
      }])
      .mockResolvedValueOnce([{
        currency: "USD",
        status: "issued",
        count: 2,
        total: "1500",
      }])
      .mockResolvedValueOnce([{
        total: 4,
        collectedCount: 3,
        receivableUsd: "900",
      }]);

    const reply = await answerBotCustomerQuery("滴滴", "https://cloud.example.com");
    expect(reply).toContain("客户：滴滴（custom01）");
    expect(reply).toContain("合作状态：正常合作");
    expect(reply).toContain("集采项目：共 3 个，进行中 2 个");
    expect(reply).toContain("本地发票：issued USD 1,500.00（2 张）");
    expect(reply).toContain("华为云对账：4 条，已收款 3 条，应收合计（USD）：900.00");
    expect(reply).toContain("/customers/c1");
  });
});
