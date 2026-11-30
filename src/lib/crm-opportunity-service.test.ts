import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ query: vi.fn(), execute: vi.fn(), transaction: vi.fn() }));
vi.mock("./db", () => ({
  queryRowsRaw: mocks.query,
  queryRowsInTransaction: (_connection: unknown, ...args: unknown[]) => mocks.query(...args),
  executeInTransaction: (_connection: unknown, ...args: unknown[]) => mocks.execute(...args),
  withTransaction: mocks.transaction,
}));

import { deleteCrmOpportunity, listCrmOpportunities, saveCrmOpportunity } from "./crm-opportunity-service";

const actor = { userId: "u1", displayName: "王超", email: "wang@example.com" };
const account = { id: "p1", name: "客户A", ownerName: "王超", customerId: null, status: "following", businessLine: "procurement" };

describe("多销售机会", () => {
  beforeEach(() => {
    mocks.query.mockReset();
    mocks.execute.mockReset();
    mocks.transaction.mockReset();
    mocks.transaction.mockImplementation((work: (connection: object) => unknown) => work({}));
  });

  it("同一客户可以连续创建多条独立线索", async () => {
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM merge_common_prospects") && sql.includes("FOR UPDATE")) return [account];
      if (sql.includes("FROM merge_common_crm_opportunities o")) return [{ id: "created", prospectId: "p1", name: "机会", salesStage: "lead", status: "open" }];
      if (sql.includes("merge_common_prospect_followups")) return [];
      return [];
    });
    await saveCrmOpportunity(null, {
      prospectId: "p1",
      name: "集采一期",
      salesStage: "lead",
      contactName: "张三",
      contactPhone: "123",
      needSummary: "采购服务器",
      nextFollowUpDate: "2026-12-10",
    }, actor);
    await saveCrmOpportunity(null, {
      prospectId: "p1",
      name: "集采二期",
      salesStage: "lead",
      contactName: "李四",
      contactPhone: "456",
      needSummary: "扩容网络",
      nextFollowUpDate: "2026-12-15",
    }, actor);
    const inserts = mocks.execute.mock.calls.filter(([sql]) => String(sql).includes("INSERT INTO merge_common_crm_opportunities"));
    expect(inserts).toHaveLength(2);
    expect(inserts.map(([, values]) => values)).toEqual([
      expect.objectContaining({ prospectId: "p1", name: "集采一期" }),
      expect.objectContaining({ prospectId: "p1", name: "集采二期" }),
    ]);
  });

  it("线索推进商机会记录该机会的阶段事件", async () => {
    const existing = { id: "o1", prospectId: "p1", name: "集采一期", salesStage: "lead", status: "open", version: 2 };
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM merge_common_crm_opportunities WHERE id=:id FOR UPDATE")) return [existing];
      if (sql.includes("FROM merge_common_prospects") && sql.includes("FOR UPDATE")) return [account];
      if (sql.includes("FROM merge_common_crm_opportunities o")) return [{ ...existing, salesStage: "opportunity", version: 3 }];
      if (sql.includes("merge_common_prospect_followups")) return [];
      return [];
    });
    await saveCrmOpportunity("o1", {
      ...existing,
      prospectId: "p1",
      version: 2,
      name: "集采一期",
      salesStage: "opportunity",
      contactName: "张三",
      contactPhone: "123",
      needSummary: "采购服务器",
      expectedScale: "20台",
      expectedAmount: 50000,
      expectedCloseDate: "2026-12-30",
      nextFollowUpDate: "2026-12-10",
      currency: "USD",
    }, actor);
    expect(mocks.execute.mock.calls.some(([sql, values]) =>
      String(sql).includes("INSERT INTO merge_common_crm_stage_events") && values.opportunityId === "o1" && values.toStage === "opportunity",
    )).toBe(true);
  });

  it("已成交机会不能删除，防止正式项目来源被误删", async () => {
    mocks.query.mockResolvedValueOnce([{ id: "o1", prospectId: "p1", status: "won" }]);
    await expect(deleteCrmOpportunity("o1", actor)).rejects.toThrow("已成交");
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it("潜客机会不能绕过客户转化直接标记成交", async () => {
    const existing = { id: "o1", prospectId: "p1", name: "集采一期", salesStage: "opportunity", status: "open", version: 2 };
    mocks.query
      .mockResolvedValueOnce([existing])
      .mockResolvedValueOnce([account]);
    await expect(saveCrmOpportunity("o1", {
      prospectId: "p1",
      version: 2,
      name: "集采一期",
      salesStage: "opportunity",
      status: "won",
      contactName: "张三",
      contactPhone: "123",
      needSummary: "采购服务器",
      expectedScale: "20台",
      expectedAmount: 50000,
      expectedCloseDate: "2026-12-30",
      nextFollowUpDate: "2026-12-10",
      currency: "USD",
    }, actor)).rejects.toThrow("签约并转客户");
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it("终止销售机会必须填写原因", async () => {
    const existing = { id: "o1", prospectId: "p1", name: "集采一期", salesStage: "lead", status: "open", version: 2 };
    mocks.query
      .mockResolvedValueOnce([existing])
      .mockResolvedValueOnce([account]);
    await expect(saveCrmOpportunity("o1", {
      prospectId: "p1",
      version: 2,
      name: "集采一期",
      salesStage: "lead",
      status: "lost",
      contactName: "张三",
      contactPhone: "123",
      needSummary: "采购服务器",
      nextFollowUpDate: "2026-12-10",
      currency: "USD",
    }, actor)).rejects.toThrow("终止原因");
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it("列表返回线索、商机、逾期和分币种金额汇总", async () => {
    mocks.query
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ total: 0 }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ openLeads: 2, openOpportunities: 1, overdue: 1, dueToday: 0 }])
      .mockResolvedValueOnce([{ currency: "USD", total: 120000 }]);
    const result = await listCrmOpportunities(new URLSearchParams());
    expect(result.summary).toEqual({
      openLeads: 2,
      openOpportunities: 1,
      overdue: 1,
      dueToday: 0,
      amounts: [{ currency: "USD", total: 120000 }],
    });
  });
});
