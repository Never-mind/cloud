import { describe, expect, it } from "vitest";
import { buildCrmPipelineSnapshot } from "./crm-pipeline";

describe("集采 CRM 转化沙漏", () => {
  it("按机会去重计算累计转化，并只使用创建日期在范围内且已关联客户的项目", () => {
    const result = buildCrmPipelineSnapshot({
      from: "2026-11-01",
      to: "2026-11-30",
      prospects: [
        { id: "p1", customerId: null, salesStage: "named", status: "new", expectedAmount: null, createdAt: "2026-11-02T09:00:00" },
        { id: "p2", customerId: "c2", salesStage: "opportunity", status: "converted", expectedAmount: 100, createdAt: "2026-11-03T09:00:00" },
        { id: "p3", customerId: "c3", salesStage: "opportunity", status: "converted", expectedAmount: 200, createdAt: "2026-10-20T09:00:00" },
      ],
      events: [
        { prospectId: "p1", toStage: "lead" },
        { prospectId: "p2", toStage: "lead" },
        { prospectId: "p2", toStage: "opportunity" },
        { prospectId: "p2", toStage: "converted" },
      ],
      projects: [
        { id: "s2", customerId: "c2", receivedRevenueUsd: 80, createdAt: "2026-11-10T09:00:00" },
      ],
    });

    expect(result.funnel).toEqual({ prospects: 2, leads: 2, opportunities: 1, contracts: 1, projects: 1 });
    expect(result.conversionRates).toMatchObject({
      prospectToLead: 1,
      leadToOpportunity: 0.5,
      opportunityToContract: 1,
      contractToProject: 1,
      overall: 0.5,
    });
    expect(result.current).toMatchObject({ named: 1, lead: 0, opportunity: 0, received: 1 });
  });

  it("空分母返回0，不产生NaN", () => {
    const result = buildCrmPipelineSnapshot({ prospects: [], events: [], projects: [] });
    expect(Object.values(result.conversionRates).every((value) => value === 0)).toBe(true);
  });
});
