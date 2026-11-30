import { describe, expect, it } from "vitest";
import { buildCrmPipelineSnapshot } from "./crm-pipeline";

describe("集采 CRM 多机会转化沙漏", () => {
  it("按销售机会去重计算累计转化，同一客户可以贡献多条线索和商机", () => {
    const result = buildCrmPipelineSnapshot({
      from: "2026-11-01",
      to: "2026-11-30",
      accounts: [
        { id: "a1", customerId: null, status: "new", createdAt: "2026-11-02T09:00:00" },
        { id: "a2", customerId: "c2", status: "converted", createdAt: "2026-11-03T09:00:00" },
        { id: "a3", customerId: null, status: "closed", createdAt: "2026-11-04T09:00:00" },
      ],
      opportunities: [
        { id: "o1", prospectId: "a1", customerId: null, salesStage: "lead", status: "open", expectedAmount: null, createdAt: "2026-11-05T09:00:00" },
        { id: "o2", prospectId: "a1", customerId: null, salesStage: "opportunity", status: "open", expectedAmount: 300, createdAt: "2026-11-06T09:00:00" },
        { id: "o3", prospectId: "a2", customerId: "c2", salesStage: "opportunity", status: "won", expectedAmount: 100, createdAt: "2026-11-07T09:00:00" },
        { id: "old", prospectId: "a1", customerId: null, salesStage: "lead", status: "open", expectedAmount: 999, createdAt: "2026-10-20T09:00:00" },
      ],
      events: [
        { opportunityId: "o1", toStage: "lead" },
        { opportunityId: "o2", toStage: "lead" },
        { opportunityId: "o2", toStage: "opportunity" },
        { opportunityId: "o3", toStage: "lead" },
        { opportunityId: "o3", toStage: "opportunity" },
        { opportunityId: "o3", toStage: "won" },
      ],
      projects: [
        { id: "s2", customerId: "c2", receivedRevenueUsd: 80, createdAt: "2026-11-10T09:00:00" },
      ],
    });

    expect(result.funnel).toEqual({ prospects: 3, leads: 2, opportunities: 2, contracts: 1, projects: 1 });
    expect(result.conversionRates).toMatchObject({
      prospectToLead: 2 / 3,
      leadToOpportunity: 1,
      opportunityToContract: 0.5,
      contractToProject: 1,
      overall: 1 / 3,
    });
    expect(result.current).toMatchObject({ named: 0, lead: 1, opportunity: 1, contract: 1, received: 1 });
    expect(result.amounts.opportunity).toBe(300);
  });

  it("空分母返回0，不产生NaN", () => {
    const result = buildCrmPipelineSnapshot({ accounts: [], opportunities: [], events: [], projects: [] });
    expect(Object.values(result.conversionRates).every((value) => value === 0)).toBe(true);
  });
});
