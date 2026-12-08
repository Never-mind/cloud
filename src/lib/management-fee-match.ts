export type ManagementFeeMatchMethod =
  | "批次+实例编码"
  | "实例编码+型号+数量"
  | "实例编码+数量+开始月"
  | "批次+型号+数量+开始月"
  | "实例编码+数量"
  | "实例编码";

export type ManagementFeeSystemRow = {
  ledgerId: string;
  batchName: string;
  deviceCode: string;
  modelCode: string;
  quantity: number;
  startMonth: string;
  exchangeRate: number;
  procurementCostUsd: number;
  first24MonthPrice: number;
  next36MonthPrice: number;
  contractRevenueIncludingTaxUsd: number;
  contractRevenueExcludingTaxUsd: number;
  internalServiceFeeReportingTotal: number;
};

export type ManagementFeeAttachmentRow = {
  rowNumber: number;
  type: string;
  sequence: string;
  deviceCode: string;
  modelCode: string;
  quantity: number;
  startMonth: string;
  procurementTotalUsd: number | null;
  first24UnitUsd: number | null;
  next36UnitUsd: number | null;
  contractIncludingTaxUsd: number | null;
  contractExcludingTaxUsd: number | null;
  managementFeeTotalUsd: number | null;
  monthlyFirst24Usd?: number | null;
  monthlyNext36Usd?: number | null;
};

export type ManagementFeeMatch = {
  method: ManagementFeeMatchMethod;
  rowNumbers: number[];
  selectedRow: ManagementFeeAttachmentRow;
  candidateCount: number;
  score: number;
};

type Pair<L, R> = { left: L; right: R; score: number };

function text(value: unknown) {
  return String(value ?? "").trim();
}

function number(value: unknown) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function closeness(left: unknown, right: unknown, tolerance: number, weight: number) {
  if (left === null || left === undefined || right === null || right === undefined) return 0;
  const a = number(left);
  const b = number(right);
  const difference = Math.abs(a - b);
  if (difference <= tolerance) return weight;
  return Math.max(0, weight * (1 - difference / Math.max(1, Math.abs(a), Math.abs(b))));
}

export function managementFeeMatchScore(system: ManagementFeeSystemRow, attachment: ManagementFeeAttachmentRow) {
  const rate = number(system.exchangeRate) || 1;
  let score = 0;
  if (number(system.quantity) === number(attachment.quantity)) score += 1_000_000_000;
  if (text(system.modelCode) === text(attachment.modelCode)) score += 10_000_000;
  if (text(system.startMonth).slice(0, 7) === text(attachment.startMonth).slice(0, 7)) score += 100_000;
  score += closeness(system.procurementCostUsd, attachment.procurementTotalUsd, 1, 10_000);
  score += closeness(number(system.first24MonthPrice) / rate, attachment.first24UnitUsd, 0.01, 1_000);
  score += closeness(number(system.next36MonthPrice) / rate, attachment.next36UnitUsd, 0.01, 1_000);
  score += closeness(system.contractRevenueIncludingTaxUsd, attachment.contractIncludingTaxUsd, 1, 100);
  score += closeness(system.contractRevenueExcludingTaxUsd, attachment.contractExcludingTaxUsd, 1, 100);
  score += closeness(system.internalServiceFeeReportingTotal, attachment.managementFeeTotalUsd, 1, 10);
  return score;
}

/**
 * 在一组同键候选中做一对一分配。组内最多只有少量实例，使用位掩码 DP
 * 选取全局最高总分；相同属性时也会保证每条附件最多使用一次。
 */
export function oneToOneGroupPairs<L, R>(
  leftRows: L[],
  rightRows: R[],
  scoreOf: (left: L, right: R) => number,
): Array<Pair<L, R>> {
  const rightCount = rightRows.length;
  if (rightCount > 18) {
    const candidates = leftRows
      .flatMap((left, leftIndex) => rightRows.map((right, rightIndex) => ({
        left,
        right,
        leftIndex,
        rightIndex,
        score: scoreOf(left, right),
      })))
      .sort((a, b) => b.score - a.score);
    const usedLeft = new Set<number>();
    const usedRight = new Set<number>();
    const pairs: Array<Pair<L, R>> = [];
    for (const candidate of candidates) {
      if (usedLeft.has(candidate.leftIndex) || usedRight.has(candidate.rightIndex)) continue;
      usedLeft.add(candidate.leftIndex);
      usedRight.add(candidate.rightIndex);
      pairs.push({ left: candidate.left, right: candidate.right, score: candidate.score });
      if (usedLeft.size === leftRows.length || usedRight.size === rightRows.length) break;
    }
    return pairs;
  }
  const memo = new Map<string, { score: number; pairs: Array<Pair<L, R>> }>();

  function visit(index: number, usedMask: number): { score: number; pairs: Array<Pair<L, R>> } {
    if (index >= leftRows.length) return { score: 0, pairs: [] };
    const key = `${index}|${usedMask}`;
    const cached = memo.get(key);
    if (cached) return cached;

    // 允许左边多出的实例不匹配，但匹配到候选总是得到正分，所以会优先配满。
    let best = visit(index + 1, usedMask);
    for (let rightIndex = 0; rightIndex < rightCount; rightIndex += 1) {
      const bit = 1 << rightIndex;
      if (usedMask & bit) continue;
      const score = scoreOf(leftRows[index], rightRows[rightIndex]);
      const rest = visit(index + 1, usedMask | bit);
      if (score + rest.score > best.score) {
        best = {
          score: score + rest.score,
          pairs: [{ left: leftRows[index], right: rightRows[rightIndex], score }, ...rest.pairs],
        };
      }
    }
    memo.set(key, best);
    return best;
  }

  return visit(0, 0).pairs;
}

function groupBy<T>(rows: T[], keyOf: (row: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return groups;
}

export function buildManagementFeeMatches(
  allSystemRows: ManagementFeeSystemRow[],
  allAttachmentRows: ManagementFeeAttachmentRow[],
  attachmentType = "contract",
) {
  const systemRows = [...allSystemRows];
  const attachmentRows = allAttachmentRows.filter((row) => row.type === attachmentType);
  const matched = new Map<string, ManagementFeeMatch>();
  let remainingSystem = systemRows;
  const unusedAttachment = new Map(attachmentRows.map((row) => [row.rowNumber, row]));

  const passes: Array<{
    method: ManagementFeeMatchMethod;
    keyOf: (row: ManagementFeeSystemRow | ManagementFeeAttachmentRow) => string;
  }> = [
    {
      method: "批次+实例编码",
      keyOf: (row) => `${"batchName" in row ? text(row.batchName) : text((row as ManagementFeeAttachmentRow).sequence)}|${text(row.deviceCode)}`,
    },
    {
      method: "实例编码+型号+数量",
      keyOf: (row) => `${text(row.deviceCode)}|${text(row.modelCode)}|${number(row.quantity)}`,
    },
    {
      method: "实例编码+数量+开始月",
      keyOf: (row) => `${text(row.deviceCode)}|${number(row.quantity)}|${text(row.startMonth).slice(0, 7)}`,
    },
    {
      method: "批次+型号+数量+开始月",
      keyOf: (row) => `${"batchName" in row ? text(row.batchName) : text((row as ManagementFeeAttachmentRow).sequence)}|${text(row.modelCode)}|${number(row.quantity)}|${text(row.startMonth).slice(0, 7)}`,
    },
    {
      method: "实例编码+数量",
      keyOf: (row) => `${text(row.deviceCode)}|${number(row.quantity)}`,
    },
    {
      method: "实例编码",
      keyOf: (row) => text(row.deviceCode),
    },
  ];

  for (const pass of passes) {
    const availableSystem = remainingSystem.filter((row) => !matched.has(row.ledgerId));
    const availableAttachmentRows = [...unusedAttachment.values()];
    const systemGroups = groupBy(availableSystem, (row) => pass.keyOf(row));
    const attachmentGroups = groupBy(availableAttachmentRows, (row) => pass.keyOf(row));
    const keys = new Set([...systemGroups.keys(), ...attachmentGroups.keys()]);

    for (const key of keys) {
      const left = systemGroups.get(key) ?? [];
      const right = attachmentGroups.get(key) ?? [];
      if (!left.length || !right.length) continue;
      const pairs = oneToOneGroupPairs(
        left,
        right,
        (system, attachment) => managementFeeMatchScore(system, attachment),
      );
      for (const pair of pairs) {
        if (!unusedAttachment.has(pair.right.rowNumber)) continue;
        matched.set(pair.left.ledgerId, {
          method: pass.method,
          rowNumbers: [pair.right.rowNumber],
          selectedRow: pair.right,
          candidateCount: right.length,
          score: pair.score,
        });
        unusedAttachment.delete(pair.right.rowNumber);
      }
    }
    remainingSystem = availableSystem.filter((row) => !matched.has(row.ledgerId));
  }

  return {
    matches: matched,
    unusedAttachmentRows: [...unusedAttachment.values()],
  };
}
