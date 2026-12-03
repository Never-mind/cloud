import { describe, expect, it } from "vitest";
import { cumulativeCrmFunnelRates } from "./crm-funnel";

describe("CRM 沙漏累计转化率", () => {
  it("各层都相对潜在客户数计算并逐层不上升", () => {
    expect(cumulativeCrmFunnelRates({
      leads: 6,
      followed: 5,
      opportunities: 4,
      quoted: 3,
      projects: 2,
    })).toEqual([1, 5 / 6, 4 / 6, 3 / 6, 2 / 6]);
  });

  it("异常人数不会让下层转化率高于上层", () => {
    expect(cumulativeCrmFunnelRates({
      leads: 10,
      followed: 4,
      opportunities: 8,
      quoted: 9,
      projects: 10,
    })).toEqual([1, 0.4, 0.4, 0.4, 0.4]);
  });

  it("没有潜在客户时首层为 100%，其他层为 0", () => {
    expect(cumulativeCrmFunnelRates({
      leads: 0,
      followed: 0,
      opportunities: 0,
      quoted: 0,
      projects: 0,
    })).toEqual([1, 0, 0, 0, 0]);
  });
});
