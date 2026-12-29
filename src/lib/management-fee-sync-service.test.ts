import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(), execute: vi.fn() }));
const billing = vi.hoisted(() => ({ updateBillingLedger: vi.fn() }));
const fee = vi.hoisted(() => ({ regenerateInternalServiceLedger: vi.fn() }));

vi.mock("./db", () => ({
  queryRows: db.query,
  execute: db.execute,
  executeInTransaction: (_connection: unknown, sql: string, params: unknown) => db.execute(sql, params),
  withTransaction: async (callback: (connection: object) => Promise<unknown>) => callback({}),
}));
vi.mock("./billing-service", () => ({
  updateBillingLedger: billing.updateBillingLedger,
}));
vi.mock("./internal-service-fee-service", () => ({
  regenerateInternalServiceLedger: fee.regenerateInternalServiceLedger,
}));

import {
  assertInstanceContractKeyMutable,
  syncManagementFeesForInstanceContracts,
  syncManagementFeesForPurchaseOrderItems,
} from "./management-fee-sync-service";

beforeEach(() => {
  vi.resetAllMocks();
  db.execute.mockResolvedValue({});
  billing.updateBillingLedger.mockResolvedValue({});
  fee.regenerateInternalServiceLedger.mockResolvedValue({});
});

describe("management fee source synchronization", () => {
  it("refreshes PO cost, derived prices and management fee without touching prepayment", async () => {
    db.query
      .mockResolvedValueOnce([{
        ledgerId: "BIL-1",
        purchaseOrderItemId: "POI-1",
        quantity: 2,
        vatRate: 0.029,
        first24MonthPrice: 4000,
        next36MonthPrice: 10,
        actualCurrency: "USD",
        actualUnitPrice: 9000,
        taxExcludedUnitPrice: 5000,
        taxSurcharge: 4000,
      }])
      .mockResolvedValueOnce([{ ledgerId: "BIL-1", total: 60, archived: 10 }]);

    const result = await syncManagementFeesForPurchaseOrderItems(["POI-1"]);

    expect(result.ledgerIds).toEqual(["BIL-1"]);
    expect(db.execute.mock.calls).toHaveLength(2);
    expect(db.execute.mock.calls[0][0]).toContain("UPDATE billinginstanceledgers");
    expect(db.execute.mock.calls[0][1]).toMatchObject({
      ledgerId: "BIL-1",
      actualCurrency: "USD",
      actualUnitPrice: 9000,
      taxExcludedUnitPrice: 5000,
      taxSurcharge: 4000,
      vatRate: 0.029,
    });
    expect(db.execute.mock.calls[1][0]).toContain("UPDATE monthlybillingwriteoffs");
    expect(fee.regenerateInternalServiceLedger).toHaveBeenCalledWith("BIL-1");
    expect(billing.updateBillingLedger).not.toHaveBeenCalled();
    expect(db.query.mock.calls.some(([sql]) => /prepayment/i.test(String(sql)))).toBe(false);
  });

  it("blocks automatic recalculation when every management fee month is archived", async () => {
    db.query
      .mockResolvedValueOnce([{
        ledgerId: "BIL-1",
        purchaseOrderItemId: "POI-1",
        quantity: 1,
        vatRate: 0,
        first24MonthPrice: 100,
        next36MonthPrice: 10,
        actualCurrency: "USD",
        actualUnitPrice: 100,
        taxExcludedUnitPrice: 90,
        taxSurcharge: 10,
      }])
      .mockResolvedValueOnce([{ ledgerId: "BIL-1", total: 60, archived: 60 }]);

    await expect(syncManagementFeesForPurchaseOrderItems(["POI-1"])).rejects.toThrow("已全部归档");
    expect(db.execute).not.toHaveBeenCalled();
    expect(fee.regenerateInternalServiceLedger).not.toHaveBeenCalled();
  });

  it("reuses billing ledger recalculation for instance contract price changes", async () => {
    db.query
      .mockResolvedValueOnce([{ present: 1 }])
      .mockResolvedValueOnce([{ count: 0 }])
      .mockResolvedValueOnce([{ ledgerId: "BIL-1" }])
      .mockResolvedValueOnce([{ ledgerId: "BIL-1", total: 60, archived: 0 }]);

    const key = { contractNo: "CON-1", countryCode: "BR", deviceCode: "DEV-1" };
    const result = await syncManagementFeesForInstanceContracts([key]);

    expect(result.ledgerIds).toEqual(["BIL-1"]);
    expect(billing.updateBillingLedger).toHaveBeenCalledWith("BIL-1", { instanceContractNo: "CON-1" });
    expect(fee.regenerateInternalServiceLedger).not.toHaveBeenCalled();
    expect(db.query.mock.calls.some(([sql]) => /prepayment/i.test(String(sql)))).toBe(false);
  });

  it("keeps instance contract business keys immutable when monthly billing already references them", async () => {
    db.query.mockResolvedValueOnce([{ count: 1 }]);
    await expect(assertInstanceContractKeyMutable(
      { contractNo: "CON-1", countryCode: "BR", deviceCode: "DEV-1" },
      { contractNo: "CON-2", countryCode: "BR", deviceCode: "DEV-1" },
    )).rejects.toThrow("不能修改合同号、国家或实例编码");
  });
});
