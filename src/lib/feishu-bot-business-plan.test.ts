import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  execute: vi.fn(),
  replace: vi.fn(),
}));
vi.mock("./db", () => ({ queryRows: mocks.query, execute: mocks.execute }));
vi.mock("./business-owner-service", () => ({ replaceEntityBusinessOwners: mocks.replace }));

import {
  BUSINESS_PLAN_ACTION_TYPE,
  executeBusinessPlan,
  resolveBusinessPlan,
} from "./feishu-bot-business-plan";
import { parseFeishuBotLlmResponse } from "./feishu-bot-llm";

const actor = { userId: "u1", displayName: "翁耿旭Neo", email: "neo@example.test" };

describe("feishu bot generic business plan", () => {
  beforeEach(() => {
    mocks.query.mockReset();
    mocks.execute.mockReset();
    mocks.replace.mockReset();
    mocks.replace.mockResolvedValue([]);
    mocks.execute.mockResolvedValue({});
  });

  it("parses a business_plan decision from DeepSeek", () => {
    expect(parseFeishuBotLlmResponse(JSON.stringify({
      action: "business_plan",
      confidence: 0.96,
      module: "power",
      operation: "assign_owner",
      ownerQuery: "neo",
      ownerExceptions: [{ matchQuery: "Afore", ownerQuery: "武立杨" }],
      countryCode: "BR",
      period: "2026-10",
    }))).toMatchObject({
      action: "business_plan",
      module: "power",
      operation: "assign_owner",
      ownerQuery: "neo",
      ownerExceptions: [{ matchQuery: "Afore", ownerQuery: "武立杨" }],
      countryCode: "BR",
      period: "202610",
    });
  });

  it("resolves and executes owner assignments for filtered service fee snapshots", async () => {
    mocks.query.mockImplementation(async (sql: string, params: Record<string, unknown>) => {
      if (sql.includes("FROM merge_common_feishu_employees")) {
        return params.exact === "neo"
          ? [{ openId: "ou_neo", name: "翁耿旭Neo", enName: null, email: "" }]
          : [{ openId: "ou_wu", name: "武立杨", enName: null, email: "" }];
      }
      if (sql.includes("FROM merge_power_servicefeesnapshots s")) {
        return [
          { snapshotNo: "SF-BR-1", countryCode: "BR", month: "2026-10-01", customerName: "Afore" },
          { snapshotNo: "SF-BR-2", countryCode: "BR", month: "2026-10-01", customerName: "Hengshan" },
          { snapshotNo: "SF-CL-1", countryCode: "CL", month: "2026-10-01", customerName: "Afore" },
        ];
      }
      if (sql.includes("FROM merge_power_servicefeesnapshots WHERE snapshotNo IN")) {
        return [{ id: "SF-BR-1" }, { id: "SF-BR-2" }];
      }
      return [];
    });

    const plan = await resolveBusinessPlan({
      module: "power",
      operation: "assign_owner",
      ownerQuery: "neo",
      ownerExceptions: [{ matchText: "Afore", ownerQuery: "武立杨" }],
      period: "202610",
      countryCode: "BR",
      message: "test",
    });
    expect(plan.actionType).toBe(BUSINESS_PLAN_ACTION_TYPE);
    expect(plan.counts).toMatchObject({ total: 2, exception: 1, default: 1 });
    expect(plan.assignments.map((item) => [item.entityId, item.owner?.name])).toEqual([
      ["SF-BR-1", "武立杨"],
      ["SF-BR-2", "翁耿旭Neo"],
    ]);

    const result = await executeBusinessPlan(plan, actor);
    expect(result).toMatchObject({ ok: true, module: "power", updated: 2 });
    expect(mocks.replace).toHaveBeenCalledTimes(2);
    expect(mocks.replace).toHaveBeenNthCalledWith(1, expect.objectContaining({
      moduleKey: "power",
      entityType: "power_snapshot",
      entityId: "SF-BR-1",
      owners: [{ openId: "ou_wu" }],
    }), actor);
  });

  it("resolves and executes cloud remark updates with exclusions", async () => {
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM merge_cloud_rows") && sql.includes("ORDER BY period DESC")) {
        return [
          { id: "row-1", period: "202610", customer: "Afore banorte", account: "hid_a", batchCode: "B1", supplierName: "", remark: "" },
          { id: "row-2", period: "202610", customer: "Afore banorte", account: "hid_b", batchCode: "B1", supplierName: "", remark: "" },
          { id: "row-3", period: "202609", customer: "Afore banorte", account: "hid_c", batchCode: "B2", supplierName: "", remark: "" },
        ];
      }
      if (sql.includes("SELECT id AS id FROM merge_cloud_rows")) {
        return [{ id: "row-1" }];
      }
      return [];
    });

    const plan = await resolveBusinessPlan({
      module: "cloud",
      operation: "set_remark",
      remark: "已复核",
      period: "202610",
      customerQuery: "Afore",
      excludeQueries: ["hid_b"],
      message: "test",
    });
    expect(plan.entityType).toBe("cloud_row");
    expect(plan.assignments.map((item) => item.entityId)).toEqual(["row-1"]);

    const result = await executeBusinessPlan(plan, actor);
    expect(result).toMatchObject({ ok: true, module: "cloud", updated: 1, remark: "已复核" });
    expect(mocks.execute).toHaveBeenCalledWith(
      expect.stringContaining("UPDATE merge_cloud_rows"),
      expect.objectContaining({ remark: "已复核", ids: ["row-1"] }),
    );
  });
});
