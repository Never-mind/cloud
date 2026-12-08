import { describe, expect, it } from "vitest";
import { buildCrmPipelineSnapshot, exclusiveCrmStageScope } from "./crm-pipeline";

describe("集采 CRM 线索转化沙漏", () => {
  it("当前阶段清单只保留最靠后的阶段，报价后不再停留在商机", () => {
    const active = exclusiveCrmStageScope({
      leads: ["lead-only", "followed", "opportunity", "quoted", "project"],
      followed: ["followed", "opportunity", "quoted", "project"],
      opportunities: ["opportunity", "quoted", "project"],
      quoted: ["quoted", "project"],
      projects: ["project"],
    });
    expect([...active.leadIds]).toEqual(["lead-only"]);
    expect([...active.followedIds]).toEqual(["followed"]);
    expect([...active.opportunityIds]).toEqual(["opportunity"]);
    expect([...active.quotedIds]).toEqual(["quoted"]);
  });

  it("同一批线索按销售机会去重，并按累计到达阶段逐层递减", () => {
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
      followups: [
        { opportunityId: "o1" },
        { opportunityId: "o2" },
        { opportunityId: "o3" },
      ],
      quotes: [
        { opportunityId: "o2" },
        { opportunityId: "o3" },
      ],
      projects: [
        { id: "s2", customerId: "c2", opportunityId: "o3", receivedRevenueUsd: 80, createdAt: "2026-11-10T09:00:00" },
      ],
    });

    expect(result.funnel).toEqual({ leads: 3, followed: 3, opportunities: 2, quoted: 2, projects: 1 });
    expect(result.conversionRates).toMatchObject({
      leadToFollowed: 1,
      followedToOpportunity: 2 / 3,
      opportunityToQuoted: 1,
      quotedToProject: 0.5,
      overall: 1 / 3,
    });
    expect(result.current).toMatchObject({ named: 0, lead: 1, opportunity: 1, contract: 1, received: 1 });
    expect(result.amounts.opportunity).toBe(300);
  });

  it("空分母返回0，不产生NaN", () => {
    const result = buildCrmPipelineSnapshot({ accounts: [], opportunities: [], events: [], followups: [], quotes: [], projects: [] });
    expect(Object.values(result.conversionRates).every((value) => value === 0)).toBe(true);
  });

  it("数据库 UTC+8 当天创建的数据按北京时间日期统计", () => {
    const result = buildCrmPipelineSnapshot({
      from: "2026-12-02",
      to: "2026-12-02",
      accounts: [
        { id: "a1", customerId: null, status: "new", createdAt: "2026-12-02T04:35:42.000Z" },
      ],
      opportunities: [
        { id: "o1", prospectId: "a1", customerId: null, salesStage: "lead", status: "open", expectedAmount: 100, createdAt: "2026-12-02T04:37:12.000Z" },
      ],
      events: [{ opportunityId: "o1", toStage: "lead" }],
      followups: [{ opportunityId: "o1" }],
      quotes: [],
      projects: [],
    });

    expect(result.funnel).toMatchObject({ leads: 1, followed: 1 });
    expect(result.current.lead).toBe(1);
  });

  it("结束日期覆盖北京时间当天", () => {
    const result = buildCrmPipelineSnapshot({
      from: "2026-11-02",
      to: "2026-12-02",
      accounts: [
        { id: "a1", customerId: null, status: "new", createdAt: "2026-12-02T15:59:59.000Z" },
      ],
      opportunities: [],
      events: [],
      followups: [],
      quotes: [],
      projects: [],
    });

    expect(result.funnel.leads).toBe(0);
    expect(result.current.named).toBe(1);
  });

  it("正式客户来源早于统计期，本期新建的完整商机仍能进入线索和商机层", () => {
    const result = buildCrmPipelineSnapshot({
      from: "2026-12-01",
      to: "2026-12-31",
      accounts: [
        { id: "p1", customerId: "c1", status: "converted", createdAt: "2026-01-01T09:00:00" },
      ],
      opportunities: [
        {
          id: "o1",
          prospectId: "p1",
          customerId: "c1",
          salesStage: "opportunity",
          status: "open",
          expectedAmount: 100,
          contactName: "客户联系人",
          needSummary: "新增集采需求",
          expectedCloseDate: "2026-12-30",
          createdAt: "2026-12-02T09:00:00",
        },
      ],
      events: [{ opportunityId: "o1", toStage: "lead" }],
      followups: [],
      quotes: [],
      projects: [],
    });

    expect(result.funnel).toMatchObject({ leads: 1, followed: 1, opportunities: 1 });
  });

  it("未有效跟进、未到商机或未报价的机会不会越层进入后续阶段", () => {
    const result = buildCrmPipelineSnapshot({
      accounts: [{ id: "p1", customerId: "c1", status: "converted", createdAt: "2026-01-01T09:00:00" }],
      opportunities: [
        { id: "o1", prospectId: "p1", customerId: "c1", salesStage: "opportunity", status: "won", expectedAmount: 100, createdAt: "2026-12-02T09:00:00" },
        { id: "o2", prospectId: "p1", customerId: "c1", salesStage: "lead", status: "open", expectedAmount: 100, createdAt: "2026-12-03T09:00:00" },
      ],
      events: [
        { opportunityId: "o1", toStage: "opportunity" },
        { opportunityId: "o1", toStage: "won" },
      ],
      followups: [{ opportunityId: "o2" }],
      quotes: [{ opportunityId: "o1" }],
      projects: [{ id: "s1", customerId: "c1", opportunityId: "o1", receivedRevenueUsd: 0, createdAt: "2026-12-04T09:00:00" }],
    });

    expect(result.funnel).toEqual({ leads: 2, followed: 1, opportunities: 0, quoted: 0, projects: 0 });
  });
});
