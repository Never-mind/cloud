import { loadEnvConfig } from "@next/env";
import { closeDb, execute, queryRows, type Row } from "../src/lib/db";
import { withInternalFeeTransaction } from "../src/lib/internal-service-fee-db";

loadEnvConfig(process.cwd());

const DEFAULT_SOURCE_SUFFIX = "20261130232319";
const TABLE_MAP = [
  ["merge_power_billingadjustments", "bak_mf_01_"],
  ["merge_power_billingadjustmentitems", "bak_mf_02_"],
  ["merge_power_monthlybillingwriteoffs", "bak_mf_03_"],
] as const;

function argValue(name: string) {
  const prefix = `--${name}=`;
  return process.argv.find((argument) => argument.startsWith(prefix))?.slice(prefix.length) ?? "";
}

async function tableCount(table: string) {
  const [row] = await queryRows<Row>(`SELECT COUNT(*) AS count FROM \`${table}\``);
  return Number(row?.count ?? 0);
}

async function serviceSnapshotFingerprint() {
  const [row] = await queryRows<Row>(`
    SELECT COUNT(*) AS count,
      ROUND(COALESCE(SUM(serviceFeeTotal),0),2) AS total,
      DATE_FORMAT(MAX(updatedAt),'%Y-%m-%d %H:%i:%s') AS latestUpdatedAt
    FROM servicefeesnapshots
  `);
  return Object.fromEntries(Object.entries(row ?? {}).map(([key, value]) => [key, value instanceof Date ? value.toISOString() : value]));
}

async function managementFeeCounts() {
  const [row] = await queryRows<Row>(`
    SELECT
      (SELECT COUNT(*) FROM internalserviceledgers) AS ledgers,
      (SELECT COUNT(*) FROM monthlyinternalservicefees) AS monthlyFees,
      (SELECT COUNT(*) FROM billingadjustments) AS adjustmentCount,
      (SELECT COUNT(*) FROM billingadjustmentitems) AS adjustmentLineCount,
      (SELECT COUNT(*) FROM monthlybillingwriteoffs) AS billingScheduleRows
  `);
  return Object.fromEntries(Object.entries(row ?? {}).map(([key, value]) => [key, Number(value ?? 0)]));
}

async function createSafetyBackup() {
  const suffix = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
  const names: string[] = [];
  for (const [index, [table]] of TABLE_MAP.entries()) {
    const backup = `bak_pre_restore_${String(index + 1).padStart(2, "0")}_${suffix}`;
    if (!/^[a-zA-Z0-9_]+$/.test(backup)) throw new Error(`不安全的备份表名：${backup}`);
    await execute(`DROP TABLE IF EXISTS \`${backup}\``);
    await execute(`CREATE TABLE \`${backup}\` LIKE \`${table}\``);
    await execute(`INSERT INTO \`${backup}\` SELECT * FROM \`${table}\``);
    names.push(backup);
  }
  return names;
}

async function main() {
  const apply = process.argv.includes("--apply");
  const suffix = argValue("source-suffix") || DEFAULT_SOURCE_SUFFIX;
  const before = await managementFeeCounts();
  const serviceBefore = await serviceSnapshotFingerprint();
  if (before.ledgers !== 0 || before.monthlyFees !== 0) {
    throw new Error("管理费当前不是未初始化状态，拒绝恢复月账单调整数据");
  }
  const sources = TABLE_MAP.map(([table, prefix]) => `${prefix}${suffix}`);
  const sourceCounts = Object.fromEntries(await Promise.all(sources.map(async (table) => [table, await tableCount(table)])));
  console.log(JSON.stringify({
    mode: apply ? "APPLY" : "PLAN",
    target: `${process.env.DB_HOST}/${process.env.DB_NAME}`,
    sourceSuffix: suffix,
    before,
    sourceCounts,
    serviceSnapshots: serviceBefore,
  }, null, 2));
  if (!apply) return;

  const safetyBackup = await createSafetyBackup();
  console.log(`SAFETY_BACKUP ${safetyBackup.join(", ")}`);
  await withInternalFeeTransaction(async () => {
    await execute("DELETE FROM billingadjustmentitems");
    await execute("DELETE FROM billingadjustments");
    await execute(`INSERT INTO billingadjustments SELECT * FROM \`${sources[0]}\``);
    await execute(`INSERT INTO billingadjustmentitems SELECT * FROM \`${sources[1]}\``);
    await execute("DELETE FROM monthlybillingwriteoffs");
    await execute(`INSERT INTO monthlybillingwriteoffs SELECT * FROM \`${sources[2]}\``);
  });

  const after = await managementFeeCounts();
  const serviceAfter = await serviceSnapshotFingerprint();
  console.log(JSON.stringify({ after, serviceSnapshots: serviceAfter, safetyBackup }, null, 2));
  if (JSON.stringify(serviceBefore) !== JSON.stringify(serviceAfter)) {
    throw new Error("服务费快照在恢复过程中发生变化，请立即核对");
  }
  if (after.adjustmentCount !== sourceCounts[sources[0]] || after.adjustmentLineCount !== sourceCounts[sources[1]]) {
    throw new Error("调整单恢复数量不一致");
  }
  if (after.billingScheduleRows !== sourceCounts[sources[2]]) throw new Error("月账单计划恢复数量不一致");
  if (after.ledgers !== 0 || after.monthlyFees !== 0) throw new Error("管理费未保持未初始化状态");
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : "恢复月账单调整数据失败");
    process.exitCode = 1;
  })
  .finally(closeDb);
