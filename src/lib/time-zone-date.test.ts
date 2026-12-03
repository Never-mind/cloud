import { describe, expect, it } from "vitest";
import { zonedDayBoundary } from "./time-zone-date";

describe("按时区计算自然日边界", () => {
  it("把墨西哥当地日期换算为真实 UTC 范围", () => {
    expect(zonedDayBoundary("2026-12-01", "America/Mexico_City")).toBe(
      Date.parse("2026-12-01T06:00:00.000Z"),
    );
    expect(zonedDayBoundary("2026-12-01", "America/Mexico_City", true)).toBe(
      Date.parse("2026-12-02T05:59:59.999Z"),
    );
  });
});
