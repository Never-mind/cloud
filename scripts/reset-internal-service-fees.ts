import { loadEnvConfig } from "@next/env";
import { closeDb, execute, physicalTableName, queryRows, type Row } from "../src/lib/db";
import { feeExecute, withInternalFeeTransaction } from "../src/lib/internal-service-fee-db";
import { rebuildBillingMonthlyRows } from "../src/lib/billing-service";

loadEnvConfig(process.cwd());

const MANAGEMENT_FEE_TABLES = [
  "internalserviceledgers",
  "monthlyinternalservicefees",
  "internalservicefeeadjustments",
  "internalservicefeesnapshots",
  "internalservicefeesnapshotitems",
  "merge_power_internalservicejccomponents",
  "merge_power_internalservicejcmonths",
  "merge_power_internalservicejcaudit",
  "internalservicespareaudits",
] as const;
const BILLING_ADJUSTMENT_TABLES = [
  "billingadjustments",
  "billingadjustmentitems",
  "monthlybillingwriteoffs",
] as const;

async function counts() {
  const [row] = await queryRows<Row>(`
    SELECT
      (SELECT COUNT(*) FROM billingadjustments) AS billingAdjustments,
      (SELECT COUNT(*) FROM billingadjustmentitems) AS billingAdjustmentItems,
      (SELECT COUNT(*) FROM internalserviceledgers) AS internalServiceLedgers,
      (SELECT COUNT(*) FROM monthlyinternalservicefees) AS monthlyInternalServiceFees,
      (SELECT COUNT(*) FROM internalservicefeeadjustments) AS internalServiceAdjustments,
      (SELECT COUNT(*) FROM internalservicefeesnapshots) AS snapshots,
      (SELECT COUNT(*) FROM internalservicefeesnapshotitems) AS snapshotItems,
      (SELECT COUNT(*) FROM merge_power_internalservicejccomponents) AS jcComponents,
      (SELECT COUNT(*) FROM merge_power_internalservicejcmonths) AS jcMonths,
      (SELECT COUNT(*) FROM merge_power_internalservicejcaudit) AS jcAudits,
      (SELECT COUNT(*) FROM internalservicespareaudits) AS spareAudits
  `);
  return Object.fromEntries(Object.entries(row ?? {}).map(([key, value]) => [key, Number(value ?? 0)]));
}

async function affectedLedgerIds() {
  const rows = await queryRows<Row>(`
    SELECT ledgerId FROM (
      SELECT DISTINCT billing.ledgerId
      FROM billingadjustmentitems item
      JOIN billinginstanceledgers billing
        ON billing.countryCode=item.countryCode
       AND billing.batchName=item.batchName
       AND billing.deviceCode=item.deviceCode
       AND (billing.requestNo=item.requestNo OR item.requestNo='')
      UNION
      SELECT DISTINCT ledgerId
      FROM monthlybillingwriteoffs
      WHERE adjustmentNo IS NOT NULL AND adjustmentNo<>''
    ) affected
    ORDER BY ledgerId
  `);
  return rows.map((row) => String(row.ledgerId));
}

async function createBackup(tables: readonly string[]) {
  const suffix = `bak_reset_${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}`;
  const names: string[] = [];
  for (const [index, table] of tables.entries()) {
    const backup = `bak_mf_${String(index + 1).padStart(2, "0")}_${suffix.slice(-14)}`;
    if (!/^[a-zA-Z0-9_]+$/.test(backup)) throw new Error(`不安全的备份表名：${backup}`);
    await execute(`DROP TABLE IF EXISTS \`${backup}\``);
    await execute(`CREATE TABLE \`${backup}\` LIKE \`${physicalTableName(table)}\``);
    await execute(`INSERT INTO \`${backup}\` SELECT * FROM \`${physicalTableName(table)}\``);
    names.push(backup);
  }
  return { suffix, names };
}

async function main() {
  const apply = process.argv.includes("--apply");
  const includeBillingAdjustments = process.argv.includes("--include-billing-adjustments");
  const tables = includeBillingAdjustments
    ? [...BILLING_ADJUSTMENT_TABLES, ...MANAGEMENT_FEE_TABLES]
    : [...MANAGEMENT_FEE_TABLES];
  const before = await counts();
  const ledgers = includeBillingAdjustments ? await affectedLedgerIds() : [];
  console.log(JSON.stringify({
    mode: apply ? "APPLY" : "PLAN",
    target: `${process.env.DB_HOST}/${process.env.DB_NAME}`,
    before,
    includeBillingAdjustments,
    affectedBillingLedgers: ledgers.length,
    resetTables: tables,
  }, null, 2));
  if (!apply) return;

  const backup = await createBackup(tables);
  console.log(`BACKUP ${backup.suffix}: ${backup.names.join(", ")}`);

  await withInternalFeeTransaction(async () => {
    console.log("RESET: deleting management fee and adjustment data");
    await feeExecute("DELETE FROM internalservicefeesnapshotitems");
    await feeExecute("DELETE FROM internalservicefeesnapshots");
    await feeExecute("DELETE FROM monthlyinternalservicefees");
    await feeExecute("DELETE FROM internalservicefeeadjustments");
    await feeExecute("DELETE FROM internalserviceledgers");
    await feeExecute("DELETE FROM merge_power_internalservicejcaudit");
    await feeExecute("DELETE FROM merge_power_internalservicejcmonths");
    await feeExecute("DELETE FROM merge_power_internalservicejccomponents");
    await feeExecute("DELETE FROM internalservicespareaudits");
    if (includeBillingAdjustments) {
      await feeExecute("DELETE FROM billingadjustmentitems");
      await feeExecute("DELETE FROM billingadjustments");
      console.log(`RESET: rebuilding ${ledgers.length} affected billing ledgers`);
      for (const [index, ledgerId] of ledgers.entries()) {
        await rebuildBillingMonthlyRows(ledgerId);
        console.log(`REBUILT ${index + 1}/${ledgers.length} ${ledgerId}`);
      }
    }
  });

  const after = await counts();
  console.log(JSON.stringify({ after, backup: backup.names }, null, 2));
  for (const key of [
    "internalServiceLedgers",
    "monthlyInternalServiceFees",
    "internalServiceAdjustments",
    "snapshots",
    "snapshotItems",
    "jcComponents",
    "jcMonths",
    "jcAudits",
    "spareAudits",
  ]) {
    const value = Number(after[key] ?? 0);
    if (value !== 0) {
      console.error(`RESET INCOMPLETE ${key}=${value}`);
      process.exitCode = 1;
    }
  }
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : "管理费复原失败");
    process.exitCode = 1;
  })
  .finally(closeDb);
