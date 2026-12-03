import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ query: vi.fn(), execute: vi.fn(), transaction: vi.fn() }));
vi.mock("./db", () => ({
  queryRowsInTransaction: (_connection: unknown, ...args: unknown[]) => mocks.query(...args),
  executeInTransaction: (_connection: unknown, ...args: unknown[]) => mocks.execute(...args),
  withTransaction: mocks.transaction,
}));

import { ensureCustomerCrmSource } from "./customer-crm-source-service";

const actor = { userId: "u1", displayName: "测试用户", email: "test@example.com" };

describe("正式客户CRM来源档案", () => {
  beforeEach(() => {
    mocks.query.mockReset();
    mocks.execute.mockReset();
    mocks.transaction.mockReset();
    mocks.transaction.mockImplementation((work: (connection: object) => unknown) => work({}));
  });

  it("已有来源档案时直接复用，不重复创建", async () => {
    mocks.query
      .mockResolvedValueOnce([{ customerId: "c1", customerCode: "custom01", name: "客户A", status: "active" }])
      .mockResolvedValueOnce([{ id: "p1", name: "客户A", status: "converted", customerId: "c1" }]);

    await expect(ensureCustomerCrmSource("c1", actor)).resolves.toEqual({
      prospect: { id: "p1", name: "客户A", status: "converted", customerId: "c1" },
      created: false,
    });
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it("直接创建的正式客户可以补建已转化的CRM来源档案", async () => {
    mocks.query
      .mockResolvedValueOnce([{ customerId: "c1", customerCode: "custom01", name: "客户A", status: "active" }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ name: "张三", phone: "123", email: "a@example.com" }]);

    const result = await ensureCustomerCrmSource("custom01", actor);

    expect(result.created).toBe(true);
    expect(mocks.execute.mock.calls[0][1]).toMatchObject({
      customerId: "c1",
      status: "converted",
      businessLine: "procurement",
      contactName: "张三",
    });
    expect(mocks.execute.mock.calls[0][1]).not.toHaveProperty("nameCn");
    expect(mocks.execute.mock.calls[1][0]).toContain("merge_common_operation_logs");
  });

  it("停用客户不能新增CRM销售机会", async () => {
    mocks.query.mockResolvedValueOnce([{ customerId: "c1", name: "客户A", status: "disabled" }]);
    await expect(ensureCustomerCrmSource("c1", actor)).rejects.toThrow("停用客户");
    expect(mocks.execute).not.toHaveBeenCalled();
  });
});
