import { beforeEach, describe, expect, it, vi } from "vitest";

const { queryRows, execute } = vi.hoisted(() => ({
  queryRows: vi.fn(),
  execute: vi.fn(),
}));

vi.mock("./db", () => ({
  queryRows,
  execute,
}));

vi.mock("./settlement-project-service", () => ({
  ensureSettlementProjectForQuotation: vi.fn().mockResolvedValue({}),
}));

// 报价单默认汇率来自「月度汇率维护」；这里模拟成"没有维护汇率"，走原来的固定默认值。
vi.mock("./exchange-rate-service", () => ({
  resolveQuotationDefaultRates: vi.fn().mockResolvedValue({ periodMonth: "", exchangeRateUsd: null, exchangeRateMxn: null }),
}));

import { confirmQuotation, createQuotationFromCustomerPo, recalculateQuotationSummary } from "./quotation-workflow";

describe("报价工作流", () => {
  beforeEach(() => {
    queryRows.mockReset();
    execute.mockReset();
  });

  it("已有报价单时直接复用，不重复生成", async () => {
    queryRows
      .mockResolvedValueOnce([
        { id: "po-1", poNo: "PO-1", customerId: "cust-1", currency: "USD", opportunityId: "opp-1", prospectId: "p-1" },
      ])
      .mockResolvedValueOnce([
      {
        id: "quo-1",
        quotationNo: "QUO-PO-1",
        customerId: "cust-1",
        contractingUnitId: null,
        sourcePoId: "po-1",
        sourcePoNo: "PO-1",
        opportunityId: "opp-1",
        prospectId: "p-1",
        currency: "USD",
        totalAmount: 10,
        totalProfit: 0,
        grossMarginRate: 0,
        status: "draft",
      },
    ]);

    await expect(createQuotationFromCustomerPo("po-1")).resolves.toEqual(
      expect.objectContaining({
        quotationId: "quo-1",
        quotationNo: "QUO-PO-1",
        existing: true,
      }),
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it("生成报价单时使用产品主档并仅保存历史参考价", async () => {
    queryRows
      .mockResolvedValueOnce([
        { id: "po-1", poNo: "PO-1", customerId: "cust-1", currency: "USD", opportunityId: "opp-1", prospectId: "p-1" },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: "item-1",
          poId: "po-1",
          lineNo: 1,
          customerProductName: "服务器A",
          customerSpec: "64G",
          quantity: 2,
          targetUnitPrice: 12,
          currency: "USD",
          matchedProductCode: "P-001",
          productMasterId: "master-1",
          productModelId: null,
          productSpecId: null,
          matchStatus: "matched",
        },
      ])
      .mockResolvedValueOnce([
        {
          productMasterId: "master-1",
          productCode: "P-001",
          productName: "主档服务器",
          brand: "主档品牌",
          specification: "主档规格",
          category: "服务器",
          unit: "台",
          suggestedPurchaseUnitPrice: 10,
          length: 0,
          width: 0,
          height: 0,
          grossWeight: 0,
          tariffRate: 16,
          needNom: 0,
        },
      ])
      .mockResolvedValueOnce([
        { productCode: "P-001", customerPrice: 18, currency: "USD" },
      ]);

    await expect(createQuotationFromCustomerPo("po-1")).resolves.toEqual(
      expect.objectContaining({
        quotationNo: "QUO-PO-1",
        itemCount: 1,
      }),
    );
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO merge_po_quotation_items"),
      expect.objectContaining({
        productCode: "P-001",
        productName: "主档服务器",
        brand: "主档品牌",
        unitPrice: 2.0727,
        amount: 4.1455,
        historicalDdpQuoteUsd: 18,
        tariffRate: 16,
        productSpecId: null,
      }),
    );
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO merge_po_quotations"),
      expect.objectContaining({
        totalAmount: 4.1455,
        totalProfit: 0.6909,
        grossMarginRate: 0.1667,
        opportunityId: "opp-1",
        prospectId: "p-1",
      }),
    );
  });

  it("确认报价单后会写入历史报价", async () => {
    queryRows
      .mockResolvedValueOnce([
        {
          id: "quo-1",
          quotationNo: "QUO-PO-1",
          customerId: "cust-1",
          contractingUnitId: null,
          sourcePoId: "po-1",
          sourcePoNo: "PO-1",
          currency: "USD",
          totalAmount: 36,
          totalProfit: 0,
          grossMarginRate: 0,
          status: "draft",
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "item-1",
          quotationId: "quo-1",
          lineNo: 1,
          productCode: "P-001",
          productName: "服务器A",
          productMasterId: "master-1",
          productModelId: "model-1",
          productSpecId: "spec-1",
          quantity: 2,
          unitPrice: 18,
          amount: 36,
          currency: "USD",
          remark: "64G",
        },
      ]);

    await expect(confirmQuotation("quo-1")).resolves.toEqual(
      expect.objectContaining({
        quotationId: "quo-1",
        quotationNo: "QUO-PO-1",
        itemCount: 1,
      }),
    );
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("UPDATE merge_po_quotations"),
      expect.objectContaining({
        id: "quo-1",
      }),
    );
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO merge_po_history_quotations"),
      expect.objectContaining({
        quotationId: "quo-1",
        productCode: "P-001",
        customerPrice: 18,
      }),
    );
  });

  it("明细变更后会重算报价单头金额和利润", async () => {
    queryRows
      .mockResolvedValueOnce([
        {
          id: "quo-1",
          quotationNo: "QUO-PO-1",
          exchangeRateUsd: 6.82,
          exchangeRateMxn: 0.06,
          capitalCostRate: 6,
          accountPeriod: 2,
          markupRate: 20,
        },
      ])
      .mockResolvedValueOnce([
        { id: "item-1", lineNo: 1, productCode: "P-001", productName: "产品", quantity: 2, purchaseCurrency: "USD", purchaseUnitPrice: 10, currency: "USD", transportType: "none", isCustomsClearance: false, enableNom: false, ddpQuoteUnitUsd: null, productMasterId: "master-1", brand: "品牌" },
      ]);

    await expect(recalculateQuotationSummary("quo-1")).resolves.toEqual(
      expect.objectContaining({
        quotationId: "quo-1",
        quotationNo: "QUO-PO-1",
        totalAmount: 24.24,
        totalProfit: 4.04,
        grossMarginRate: 0.1667,
      }),
    );
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("UPDATE merge_po_quotations"),
      expect.objectContaining({
        id: "quo-1",
        totalAmount: 24.24,
        totalProfit: 4.04,
        grossMarginRate: 0.1667,
      }),
    );
  });

  it("删空报价明细后会把表头金额重置为零", async () => {
    queryRows
      .mockResolvedValueOnce([
        {
          id: "quo-1",
          quotationNo: "QUO-PO-1",
          totalAmount: 100,
          totalProfit: 20,
        },
      ])
      .mockResolvedValueOnce([]);

    await expect(recalculateQuotationSummary("QUO-PO-1")).resolves.toEqual(
      expect.objectContaining({
        quotationId: "quo-1",
        quotationNo: "QUO-PO-1",
        totalAmount: 0,
        totalProfit: 0,
        grossMarginRate: 0,
      }),
    );
  });
});
