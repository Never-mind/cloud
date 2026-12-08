import { loadEnvConfig } from "@next/env";
import { closeDb, execute, queryRows, type Row } from "../src/lib/db";

loadEnvConfig(process.cwd());

const BACKUP_TABLES = [
  "merge_common_invoices",
  "merge_cloud_crm_invoices",
  "merge_po_settlement_invoices",
] as const;

async function counts() {
  const [common] = await queryRows<Row>(`
    SELECT
      COUNT(*) AS validCount,
      COALESCE(SUM(dueDate IS NULL), 0) AS missingDueDate,
      COALESCE(SUM(dueDate IS NULL AND invoiceDate IS NOT NULL), 0) AS backfillable,
      COALESCE(SUM(dueDate IS NULL AND invoiceDate IS NULL), 0) AS missingInvoiceDate
    FROM merge_common_invoices
    WHERE status='issued'
  `);
  const [crm] = await queryRows<Row>(`
    SELECT
      COUNT(*) AS validCount,
      COALESCE(SUM(dueDate IS NULL), 0) AS missingDueDate,
      COALESCE(SUM(dueDate IS NULL AND invoiceDate IS NOT NULL), 0) AS backfillable,
      COALESCE(SUM(dueDate IS NULL AND invoiceDate IS NULL), 0) AS missingInvoiceDate
    FROM merge_cloud_crm_invoices
    WHERE invoiceStatus=1
  `);
  const [purchase] = await queryRows<Row>(`
    SELECT
      COUNT(*) AS validCount,
      COALESCE(SUM(receivableDate IS NULL), 0) AS missingReceivableDate,
      COALESCE(SUM(receivableDate IS NULL AND invoiceDate IS NOT NULL), 0) AS backfillable,
      COALESCE(SUM(receivableDate IS NULL AND invoiceDate IS NULL), 0) AS missingInvoiceDate
    FROM merge_po_settlement_invoices
  `);
  const normalize = (row: Row | undefined) => Object.fromEntries(
    Object.entries(row ?? {}).map(([key, value]) => [key, Number(value ?? 0)]),
  );
  return { common: normalize(common), crm: normalize(crm), purchase: normalize(purchase) };
}

async function createBackup() {
  const suffix = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
  const names: string[] = [];
  for (const [index, table] of BACKUP_TABLES.entries()) {
    const backup = `bak_due_${String(index + 1).padStart(2, "0")}_${suffix}`;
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
  const before = await counts();
  console.log(JSON.stringify({
    mode: apply ? "APPLY" : "PLAN",
    target: `${process.env.DB_HOST}/${process.env.DB_NAME}`,
    before,
    rule: "应收日期 = 开票日期 + 30 天，仅更新应收日期为空且开票日期存在的记录",
  }, null, 2));
  if (!apply) return;

  const backup = await createBackup();
  console.log(`BACKUP ${backup.join(", ")}`);
  await execute(`
    UPDATE merge_common_invoices
    SET dueDate=DATE_ADD(invoiceDate, INTERVAL 30 DAY)
    WHERE status='issued' AND dueDate IS NULL AND invoiceDate IS NOT NULL
  `);
  await execute(`
    UPDATE merge_cloud_crm_invoices
    SET dueDate=DATE_ADD(invoiceDate, INTERVAL 30 DAY)
    WHERE invoiceStatus=1 AND dueDate IS NULL AND invoiceDate IS NOT NULL
  `);
  await execute(`
    UPDATE merge_po_settlement_invoices
    SET receivableDate=DATE_ADD(invoiceDate, INTERVAL 30 DAY)
    WHERE receivableDate IS NULL AND invoiceDate IS NOT NULL
  `);
  const after = await counts();
  console.log(JSON.stringify({ after, backup }, null, 2));
  const remainingBackfillable =
    Number(after.common.backfillable ?? 0)
    + Number(after.crm.backfillable ?? 0)
    + Number(after.purchase.backfillable ?? 0);
  if (remainingBackfillable !== 0) throw new Error(`仍有 ${remainingBackfillable} 条可计算记录未补日期`);
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : "补开发票应收日期失败");
    process.exitCode = 1;
  })
  .finally(closeDb);
