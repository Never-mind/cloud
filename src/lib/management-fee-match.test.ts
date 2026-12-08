import { describe, expect, it } from "vitest";
import {
  buildManagementFeeMatches,
  oneToOneGroupPairs,
  type ManagementFeeAttachmentRow,
  type ManagementFeeSystemRow,
} from "./management-fee-match";

function system(ledgerId: string, quantity: number): ManagementFeeSystemRow {
  return {
    ledgerId,
    batchName: "BR-25",
    deviceCode: "06114639",
    modelCode: "NE702",
    quantity,
    startMonth: "2025-01-01",
    exchangeRate: 1,
    procurementCostUsd: quantity * 100,
    first24MonthPrice: 20,
    next36MonthPrice: 4,
    contractRevenueIncludingTaxUsd: quantity * 500,
    contractRevenueExcludingTaxUsd: quantity * 400,
    internalServiceFeeReportingTotal: quantity * 10,
  };
}

function attachment(rowNumber: number, quantity: number): ManagementFeeAttachmentRow {
  return {
    rowNumber,
    type: "contract",
    sequence: "BR-25",
    deviceCode: "06114639",
    modelCode: "NE702",
    quantity,
    startMonth: "2025-01-01",
    procurementTotalUsd: quantity * 100,
    first24UnitUsd: 20,
    next36UnitUsd: 4,
    contractIncludingTaxUsd: quantity * 500,
    contractExcludingTaxUsd: quantity * 400,
    managementFeeTotalUsd: quantity * 10,
  };
}

describe("管理费附件实例匹配", () => {
  it("同批次同编码有两条实例时按数量一对一匹配，不重复使用附件行", () => {
    const result = buildManagementFeeMatches(
      [system("ledger-27", 27), system("ledger-17", 17)],
      [attachment(259, 27), attachment(263, 17)],
    );
    expect(result.matches.get("ledger-27")?.selectedRow.quantity).toBe(27);
    expect(result.matches.get("ledger-17")?.selectedRow.quantity).toBe(17);
    expect(new Set([...result.matches.values()].map((match) => match.selectedRow.rowNumber)).size).toBe(2);
  });

  it("属性完全相同的重复实例仍分别占用不同附件行", () => {
    const pairs = oneToOneGroupPairs(
      ["a", "b"],
      [1, 2],
      () => 1,
    );
    expect(pairs).toHaveLength(2);
    expect(new Set(pairs.map((pair) => pair.right)).size).toBe(2);
  });
});
