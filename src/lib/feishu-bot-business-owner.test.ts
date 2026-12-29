import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  replace: vi.fn(),
}));
vi.mock("./db", () => ({ queryRows: mocks.query }));
vi.mock("./business-owner-service", () => ({ replaceEntityBusinessOwners: mocks.replace }));

import {
  CLOUD_OWNER_BULK_ACTION_TYPE,
  executeCloudOwnerBulkPlan,
  parseCloudOwnerBulkCommand,
  resolveCloudOwnerBulkPlan,
} from "./feishu-bot-business-owner";
import { parseFeishuBotLlmResponse } from "./feishu-bot-llm";

const actor = { userId: "u1", displayName: "翁耿旭Neo", email: "neo@example.test" };

describe("feishu bot cloud owner bulk action", () => {
  beforeEach(() => {
    mocks.query.mockReset();
    mocks.replace.mockReset();
  });

  it("parses the requested Afore exception and Neo default", () => {
    expect(parseCloudOwnerBulkCommand(
      "现在给我把华为云的负责人的除了Afore选用武立杨外，其他的都填入neo",
    )).toMatchObject({
      defaultOwnerQuery: "neo",
      exceptions: [{ matchText: "Afore", ownerQuery: "武立杨" }],
    });
    expect(parseCloudOwnerBulkCommand("把华为云负责人全部改为neo")).toMatchObject({
      defaultOwnerQuery: "neo",
      exceptions: [],
    });
  });

  it("accepts assign_cloud_owners from the LLM response", () => {
    expect(parseFeishuBotLlmResponse(JSON.stringify({
      action: "assign_cloud_owners",
      confidence: 0.95,
      ownerQuery: "neo",
      ownerExceptions: [{ matchQuery: "Afore", ownerQuery: "武立杨" }],
    }))).toMatchObject({
      action: "assign_cloud_owners",
      ownerQuery: "neo",
      ownerExceptions: [{ matchQuery: "Afore", ownerQuery: "武立杨" }],
    });
  });

  it("builds an exception-aware plan and applies one mapping assignment per owner", async () => {
    mocks.query.mockImplementation(async (sql: string, params: Record<string, unknown>) => {
      if (sql.includes("FROM merge_common_feishu_employees")) {
        if (params.exact === "neo") return [{ openId: "ou_neo", name: "翁耿旭Neo", enName: null, email: "" }];
        if (params.exact === "武立杨") return [{ openId: "ou_wu", name: "武立杨", enName: null, email: "" }];
        return [];
      }
      if (sql.includes("FROM merge_cloud_mappings")) {
        return [
          { id: "map-afore", customerName: "Afore banorte", accounts: "hid_afore", undertakingUnitName: "LUZ", supplierName: "HUAWEI" },
          { id: "map-hengshan", customerName: "Hengshan", accounts: "hid_hengshan", undertakingUnitName: "香港万众", supplierName: "HUAWEI" },
          { id: "map-llama", customerName: "Llama", accounts: "hid_llama", undertakingUnitName: "香港万众", supplierName: "HUAWEI" },
        ];
      }
      if (sql.includes("COUNT(*) AS total FROM merge_cloud_rows")) return [{ total: 150 }];
      if (sql.includes("SELECT id FROM merge_cloud_mappings")) {
        return [{ id: "map-afore" }, { id: "map-hengshan" }, { id: "map-llama" }];
      }
      return [];
    });

    const plan = await resolveCloudOwnerBulkPlan({
      defaultOwnerQuery: "neo",
      exceptions: [{ matchText: "Afore", ownerQuery: "武立杨" }],
      message: "test",
    });
    expect(plan.actionType).toBe(CLOUD_OWNER_BULK_ACTION_TYPE);
    expect(plan.counts).toEqual({
      mappings: 3,
      exceptionMappings: 1,
      defaultMappings: 2,
      totalCloudRows: 150,
    });
    expect(plan.assignments.map((item) => [item.customerName, item.owner.name, item.matchedBy])).toEqual([
      ["Afore banorte", "武立杨", "exception"],
      ["Hengshan", "翁耿旭Neo", "default"],
      ["Llama", "翁耿旭Neo", "default"],
    ]);

    const result = await executeCloudOwnerBulkPlan(plan, actor);
    expect(result).toMatchObject({ ok: true, updatedMappings: 3, totalCloudRows: 150 });
    expect(mocks.replace).toHaveBeenCalledTimes(3);
    expect(mocks.replace).toHaveBeenNthCalledWith(1, expect.objectContaining({
      moduleKey: "cloud",
      entityType: "cloud_mapping",
      entityId: "map-afore",
      owners: [{ openId: "ou_wu" }],
    }), actor);
  });

  it("reports a missing owner instead of guessing", async () => {
    mocks.query.mockImplementation(async (sql: string, params: Record<string, unknown>) => {
      if (sql.includes("FROM merge_common_feishu_employees")) {
        return params.exact === "neo"
          ? [{ openId: "ou_neo", name: "翁耿旭Neo", enName: null, email: "" }]
          : [];
      }
      if (sql.includes("FROM merge_cloud_mappings")) {
        return [{ id: "map-afore", customerName: "Afore banorte", accounts: "hid_afore", undertakingUnitName: "", supplierName: "" }];
      }
      return [];
    });
    await expect(resolveCloudOwnerBulkPlan({
      defaultOwnerQuery: "neo",
      exceptions: [{ matchText: "Afore", ownerQuery: "武立杨" }],
      message: "test",
    })).rejects.toThrow(/未找到负责人“武立杨”/);
  });
});
