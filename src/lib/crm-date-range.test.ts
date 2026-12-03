import { describe, expect, it } from "vitest";
import { dateInTimeZone, recentCrmMonthRange, subtractCalendarMonth } from "./crm-date-range";

describe("CRM 首页最近一个月日期", () => {
  it("按北京时间计算结束日期并覆盖北京当天", () => {
    const now = new Date("2026-12-01T22:30:00-06:00");
    expect(dateInTimeZone(now)).toBe("2026-12-02");
    expect(recentCrmMonthRange(now)).toEqual({ from: "2026-11-02", to: "2026-12-02" });
  });

  it("月底回退时按目标月份最后一天处理", () => {
    expect(subtractCalendarMonth("2026-03-31")).toBe("2026-02-28");
    expect(subtractCalendarMonth("2024-03-31")).toBe("2024-02-29");
  });
});
