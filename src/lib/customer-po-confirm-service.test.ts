import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ query: vi.fn(), execute: vi.fn(), transaction: vi.fn() }));
vi.mock("./db", () => ({
  queryRowsInTransaction: (_connection: unknown, ...args: unknown[]) => mocks.query(...args),
  executeInTransaction: (_connection: unknown, ...args: unknown[]) => mocks.execute(...args),
  withTransaction: mocks.transaction,
}));

import { confirmCustomerPo } from "./customer-po-confirm-service";

describe("客户PO确认联动CRM", () => {
  beforeEach(() => {
    mocks.query.mockReset();
    mocks.execute.mockReset();
    mocks.transaction.mockReset();
    mocks.transaction.mockImplementation((work: (connection: object) => unknown) => work({}));
  });

  it("确认关联商机的客户PO后，商机成交并同步客户主档", async () => {
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM merge_po_customer_pos")) return [{ id: "po1", poNo: "PO-001", status: "draft", customerId: "c1", opportunityId: "o1" }];
      if (sql.includes("FROM merge_common_crm_opportunities")) return [{ id: "o1", prospectId: "p1", salesStage: "lead", status: "open", customerId: null }];
      if (sql.includes("FROM merge_common_prospects")) return [{ id: "p1", customerId: null }];
      return [];
    });
    const result = await confirmCustomerPo("po1", { userId: "u1", displayName: "王超", email: "w@example.com" });

    expect(result).toMatchObject({ ok: true, poNo: "PO-001" });
    const statements = mocks.execute.mock.calls.map(([sql]) => String(sql));
    expect(statements.some(sql => sql.includes("UPDATE merge_po_customer_pos") && sql.includes("status='confirmed'"))).toBe(true);
    expect(statements.some(sql => sql.includes("UPDATE merge_common_crm_opportunities") && sql.includes("status='won'"))).toBe(true);
    expect(statements.some(sql => sql.includes("UPDATE merge_common_prospects") && sql.includes("status='converted'"))).toBe(true);
  });

  it("客户PO与商机所属客户不一致时整笔事务报错", async () => {
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM merge_po_customer_pos")) return [{ id: "po1", poNo: "PO-001", status: "draft", customerId: "c2", opportunityId: "o1" }];
      if (sql.includes("FROM merge_common_crm_opportunities")) return [{ id: "o1", prospectId: "p1", salesStage: "opportunity", status: "open", customerId: "c1" }];
      return [];
    });
    await expect(confirmCustomerPo("po1", { userId: "u1", displayName: "王超", email: "w@example.com" })).rejects.toThrow("不一致");
  });

  it("潜在客户PO必须先转正式客户再确认", async () => {
    mocks.query.mockResolvedValueOnce([{ id: "po1", poNo: "PO-001", status: "draft", customerId: null, prospectId: "p1", opportunityId: "o1" }]);
    await expect(confirmCustomerPo("po1", { userId: "u1", displayName: "王超", email: "w@example.com" })).rejects.toThrow("签约并转客户");
    expect(mocks.execute).not.toHaveBeenCalled();
  });
});
