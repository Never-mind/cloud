import { loadEnvConfig } from "@next/env";
import { closeDb, execute, queryRows, type Row } from "../src/lib/db";

loadEnvConfig(process.cwd());

const table = "merge_po_settlement_invoices";

async function candidates() {
  return queryRows<Row>(`
    SELECT i.id,i.projectId,p.projectNo,p.projectName,i.invoiceNo,i.accountPeriod,
      DATE_FORMAT(i.accountingDate,'%Y-%m-%d') AS accountingDate,
      DATE_FORMAT(i.invoiceDate,'%Y-%m-%d') AS invoiceDate,
      DATE_FORMAT(i.receivableDate,'%Y-%m-%d') AS receivableDate,
      DATE_FORMAT(
        COALESCE(i.accountingDate,DATE(i.accountPeriod),DATE(i.createdAt)),
        '%Y-%m-%d'
      ) AS proposedInvoiceDate,
      DATE_FORMAT(
        DATE_ADD(COALESCE(i.accountingDate,DATE(i.accountPeriod),DATE(i.createdAt)),INTERVAL 30 DAY),
        '%Y-%m-%d'
      ) AS proposedReceivableDate,
      i.currency,i.invoiceTotal
    FROM merge_po_settlement_invoices i
    LEFT JOIN merge_po_settlement_projects p ON p.id=i.projectId
    WHERE i.invoiceDate IS NULL AND i.receivableDate IS NULL
    ORDER BY p.projectNo,i.id
  `);
}

async function createBackup() {
  const suffix = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
  const backup = `bak_po_invoice_dates_${suffix}`;
  await execute(`DROP TABLE IF EXISTS \`${backup}\``);
  await execute(`CREATE TABLE \`${backup}\` LIKE \`${table}\``);
  await execute(`INSERT INTO \`${backup}\` SELECT * FROM \`${table}\``);
  return backup;
}

async function main() {
  const apply = process.argv.includes("--apply");
  const rows = await candidates();
  console.log(JSON.stringify({
    mode: apply ? "APPLY" : "PLAN",
    target: `${process.env.DB_HOST}/${process.env.DB_NAME}`,
    count: rows.length,
    rule: "开票日期 = 会计日期，否则账期首日，否则记录创建日期；应收日期 = 开票日期 + 30 天",
    rows,
  }, null, 2));
  if (!apply) return;

  const backup = await createBackup();
  await execute(`
    UPDATE merge_po_settlement_invoices i
    SET i.invoiceDate=COALESCE(i.accountingDate,DATE(i.accountPeriod),DATE(i.createdAt)),
        i.receivableDate=DATE_ADD(COALESCE(i.accountingDate,DATE(i.accountPeriod),DATE(i.createdAt)),INTERVAL 30 DAY)
    WHERE i.invoiceDate IS NULL AND i.receivableDate IS NULL
  `);
  const remaining = await candidates();
  console.log(JSON.stringify({ backup, remaining }, null, 2));
  if (remaining.length) throw new Error(`仍有 ${remaining.length} 条记录没有补齐日期`);
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : "补采购发票日期失败");
    process.exitCode = 1;
  })
  .finally(closeDb);
