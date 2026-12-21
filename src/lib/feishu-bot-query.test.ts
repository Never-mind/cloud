import { describe, expect, it } from "vitest";
import type { SettlementDetail } from "./settlement-project-service";
import { formatBotProjectQueryResult, parseBotProjectQueryIntent, parseBotQueryIntent } from "./feishu-bot-query";

describe("feishu bot project query", () => {
  it.each([
    ["查询极兔巡检项目", "极兔巡检"],
    ["查一下 PJ-20261110-0001 详情", "PJ-20261110-0001"],
    ["极兔巡检项目现在什么情况", "极兔巡检"],
    ["帮我看看森晞科技项目进度", "森晞科技"],
  ])("parses read-only project query: %s", (message, query) => {
    expect(parseBotProjectQueryIntent(message)).toMatchObject({ query, message });
  });

  it.each([
    "把下一张发票录到极兔巡检项目",
    "给极兔巡检开一张发票，金额101 CNY",
    "2026年10月hengshan登记为已收款，金额按发票金额",
    "今天天气如何",
  ])("does not treat write or unrelated text as a project query: %s", (message) => {
    expect(parseBotProjectQueryIntent(message)).toBeNull();
  });

  it("formats project status, finance, purchasing and invoice summary", () => {
    const detail = {
      project: {
        id: "project-1",
        projectNo: "PJ-20261201-0001",
        projectName: "极兔巡检项目",
        customerName: "极兔",
        contractingUnitName: "LUZ NEWMEDIA",
        status: "purchasing",
        quotedSalesRevenueUsd: 123456.78,
        receivedRevenueUsd: 50000,
        grossProfitUsd: 23456.78,
      },
      items: [
        { id: "i1", cancelledAt: null, ordered: true },
        { id: "i2", cancelledAt: null, ordered: false },
        { id: "i3", cancelledAt: "2026-12-16", ordered: true },
      ],
      invoices: [
        { id: "inv1", type: "income", usdAmount: 50000, isPaid: true },
        { id: "inv2", type: "income", usdAmount: 10000, isPaid: false },
        { id: "inv3", type: "cost", usdAmount: 30000, isPaid: false },
      ],
    } as unknown as SettlementDetail;

    const result = formatBotProjectQueryResult(detail, "https://cloud.example.com/");
    expect(result).toContain("项目：PJ-20261201-0001 极兔巡检项目");
    expect(result).toContain("状态：采购中");
    expect(result).toContain("报价收入（USD）：123,456.78");
    expect(result).toContain("已回款（未税 USD）：50,000.00");
    expect(result).toContain("采购进度：1/2 行已采购，另有 1 行已取消");
    expect(result).toContain("收入发票：2 张，USD 60,000.00（1 张已收款，1 张待收款）");
    expect(result).toContain("成本发票：1 张，USD 30,000.00");
    expect(result).toContain("https://cloud.example.com/po/settlement-projects/project-1");
  });

  it.each([
    ["查询发票 WZ-202610-0001", { kind: "invoice", query: "WZ-202610-0001" }],
    ["查询华为云2026年10月Hengshan的开票和收款情况", { kind: "cloud_period", period: "202610", customerQuery: "Hengshan" }],
    ["查一下华为云2026年10月", { kind: "cloud_period", period: "202610", customerQuery: "" }],
    ["查询客户Hengshan", { kind: "customer", query: "Hengshan" }],
    ["查一下Hengshan客户情况", { kind: "customer", query: "Hengshan" }],
  ])("parses expanded read-only query: %s", (message, expected) => {
    expect(parseBotQueryIntent(message)).toMatchObject(expected);
  });

  it.each([
    "把华为云2026年10月hengshan登记为已收款",
    "2026年10月llama华为云使用本地开票，开票后发我",
    "查询极兔项目并把下一张发票录进去",
  ])("keeps write commands out of read-only query parsing: %s", (message) => {
    expect(parseBotQueryIntent(message)).toBeNull();
  });
});
