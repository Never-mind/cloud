import { loadEnvConfig } from "@next/env";
import { closeDb, execute, queryRows, type Row } from "../src/lib/db";
import { withInternalFeeTransaction } from "../src/lib/internal-service-fee-db";
import { archiveInternalServiceFees, regenerateInternalServiceLedger } from "../src/lib/internal-service-fee-service";

loadEnvConfig(process.cwd());

const archiveMonth = "2024-01";
const targets = [
  {
    countryCode: "CL",
    batchName: "CL-1",
    ledgerId: "BIL-POI-无eSHWC230421t8x006114026-001",
    exchangeRate: 1,
    procurementCurrency: "USD",
  },
  {
    countryCode: "BR",
    batchName: "BR-1",
    ledgerId: "BIL-POI-PO20230508eSHWC2304110q7z06114026-001",
    exchangeRate: 7.1956,
    procurementCurrency: "USD",
  },
  {
    countryCode: "MX",
    batchName: "MX-1",
    ledgerId: "BIL-POI-无eSHWC230427w3x906114026-001",
    exchangeRate: 1,
    procurementCurrency: "USD",
  },
] as const;

async function verifyTargets() {
  return Promise.all(targets.map(async (target) => {
    const rows = await queryRows<Row>(`
      SELECT b.ledgerId,b.batchName,b.countryCode,DATE_FORMAT(b.startMonth,'%Y-%m-%d') AS startMonth,
        COUNT(m.id) AS janRows
      FROM billinginstanceledgers b
      LEFT JOIN monthlybillingwriteoffs m
        ON m.ledgerId=b.ledgerId AND m.writeOffMonth='2024-01-01'
      WHERE b.ledgerId=:ledgerId AND b.countryCode=:countryCode AND b.batchName=:batchName
      GROUP BY b.ledgerId,b.batchName,b.countryCode,b.startMonth
    `, target);
    return { ...target, found: rows.length === 1, janRows: Number(rows[0]?.janRows ?? 0) };
  }));
}

async function existingSnapshotCount() {
  const [row] = await queryRows<Row>(`
    SELECT COUNT(*) AS count
    FROM internalservicefeesnapshots
    WHERE archiveMonth='2024-01-01'
      AND countryCode IN ('CL','BR','MX')
  `);
  return Number(row?.count ?? 0);
}

async function main() {
  const apply = process.argv.includes("--apply");
  const verifiedTargets = await verifyTargets();
  const existingSnapshots = await existingSnapshotCount();
  console.log(JSON.stringify({
    mode: apply ? "APPLY" : "PLAN",
    target: `${process.env.DB_HOST}/${process.env.DB_NAME}`,
    archiveMonth,
    verifiedTargets,
    existingSnapshots,
  }, null, 2));
  if (verifiedTargets.some((item) => !item.found || item.janRows !== 1)) {
    throw new Error("目标实例不存在，或 2024-01 月账单不是恰好一条");
  }
  if (existingSnapshots) throw new Error("2024-01 已存在 CL/BR/MX 管理费对账单，请先核对");
  if (!apply) return;

  const result = await withInternalFeeTransaction(async () => {
    const br = targets[1];
    await execute(`
      INSERT INTO internalserviceledgers
        (ledgerId,reportingCurrency,exchangeRate,procurementCurrency,procurementToContractRate)
      VALUES (:ledgerId,'USD',:exchangeRate,:procurementCurrency,:exchangeRate)
      ON DUPLICATE KEY UPDATE
        reportingCurrency='USD',exchangeRate=VALUES(exchangeRate),
        procurementCurrency=VALUES(procurementCurrency),procurementToContractRate=VALUES(exchangeRate)
    `, br);
    await regenerateInternalServiceLedger(br.ledgerId);
    const snapshots = [];
    for (const target of targets) {
      snapshots.push({
        countryCode: target.countryCode,
        ...await archiveInternalServiceFees({ countryCode: target.countryCode, archiveMonth: "2024-01-01" }),
      });
    }
    return snapshots;
  });

  const rows = await queryRows<Row>(`
    SELECT s.snapshotNo,s.countryCode,s.itemCount,s.totalAmount,s.totalReportingAmount,
      DATE_FORMAT(s.archiveMonth,'%Y-%m-%d') AS archiveMonth,
      GROUP_CONCAT(CONCAT(i.batchName,'/',i.deviceCode) ORDER BY i.id SEPARATOR ';') AS items
    FROM internalservicefeesnapshots s
    LEFT JOIN internalservicefeesnapshotitems i ON i.snapshotNo=s.snapshotNo
    WHERE s.archiveMonth='2024-01-01' AND s.countryCode IN ('CL','BR','MX')
    GROUP BY s.snapshotNo,s.countryCode,s.itemCount,s.totalAmount,s.totalReportingAmount,s.archiveMonth
    ORDER BY FIELD(s.countryCode,'CL','BR','MX')
  `);
  console.log(JSON.stringify({ created: result, verified: rows }, null, 2));
  if (rows.length !== 3 || rows.some((row) => Number(row.itemCount) !== 1)) {
    throw new Error("生成结果不是每国家一张、每张一条");
  }
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : "生成管理费测试对账单失败");
    process.exitCode = 1;
  })
  .finally(closeDb);
