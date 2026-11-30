import { describe, expect, it } from "vitest";
import { buildPipelinePreviews } from "./crm-overview-service";

describe("CRM 首页阶段清单", () => {
  it("按阶段返回客户卡，并保留客户和正式项目入口", () => {
    const previews = buildPipelinePreviews({
      from: "2026-11-01",
      to: "2026-11-30",
      accountRows: [
        { id: "p1", name: "客户A", ownerName: "王超", customerId: null, status: "following", createdAt: "2026-11-02T09:00:00" },
        { id: "p2", name: "客户B", ownerName: "李经理", customerId: "c2", status: "converted", createdAt: "2026-11-03T09:00:00" },
      ],
      opportunityRows: [
        { id: "o1", prospectId: "p1", name: "集采一期", ownerName: "王超", salesStage: "lead", status: "open", expectedAmount: null, currency: "USD", createdAt: "2026-11-05T09:00:00" },
        { id: "o2", prospectId: "p2", customerId: "c2", name: "集采扩建", ownerName: "李经理", salesStage: "opportunity", status: "won", expectedAmount: 86000, currency: "USD", createdAt: "2026-11-06T09:00:00" },
      ],
      projectRows: [
        { id: "s1", customerId: "c2", customerName: "客户B", receivedRevenueUsd: 50000, createdAt: "2026-11-10T09:00:00" },
        { id: "s2", customerId: "c2", customerName: "客户B", receivedRevenueUsd: 20000, createdAt: "2026-11-20T09:00:00" },
      ],
    });

    expect(previews.lead[0]).toMatchObject({ title: "集采一期", href: "/prospects/p1#opportunities" });
    expect(previews.contract[0]).toMatchObject({ title: "集采扩建", meta: "USD 86,000" });
    expect(previews.received[0]).toMatchObject({ title: "客户B", href: "/customers/c2" });
    expect(previews.repeat[0]).toMatchObject({ subtitle: "2 次合作 · 复购客户" });
  });
});
