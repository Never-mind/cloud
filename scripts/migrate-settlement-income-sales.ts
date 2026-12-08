import { loadEnvConfig } from "@next/env";
import { closeDb, executeRaw, queryRowsRaw } from "../src/lib/db";

loadEnvConfig(process.cwd());

/**
 * 项目结算：收入发票确认后自动生成销售收入明细。
 *
 * `sourceInvoiceId` 把自动销售收入和来源发票一对一绑定，防止重复点击确认
 * 或重复刷新项目时生成多条收入。历史数据由应用打开项目时自动认领/补齐。
 */

async function columnExists(table: string, column: string) {
  const rows = await queryRowsRaw<{ count: number }>(
    `SELECT COUNT(*) AS count FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :table AND COLUMN_NAME = :column`,
    { table, column },
  );
  return Number(rows[0]?.count ?? 0) > 0;
}

async function indexExists(table: string, index: string) {
  const rows = await queryRowsRaw<{ count: number }>(
    `SELECT COUNT(*) AS count FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :table AND INDEX_NAME = :index`,
    { table, index },
  );
  return Number(rows[0]?.count ?? 0) > 0;
}

async function main() {
  const table = "merge_po_settlement_sales";
  const rows = await queryRowsRaw<{ count: number }>(
    `SELECT COUNT(*) AS count FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :table`,
    { table },
  );
  if (!Number(rows[0]?.count ?? 0)) throw new Error(`${table} 不存在，请先初始化集采表`);

  if (await columnExists(table, "sourceInvoiceId")) {
    console.log("sourceInvoiceId 已存在");
  } else {
    await executeRaw(
      "ALTER TABLE `merge_po_settlement_sales` ADD COLUMN `sourceInvoiceId` CHAR(36) NULL COMMENT '来源收入发票ID；用于自动生成销售收入时幂等同步' AFTER `projectId`",
    );
    console.log("已添加 merge_po_settlement_sales.sourceInvoiceId");
  }

  if (await indexExists(table, "uk_po_settlement_sales_source_invoice")) {
    console.log("来源发票唯一索引已存在");
  } else {
    await executeRaw(
      "ALTER TABLE `merge_po_settlement_sales` ADD UNIQUE KEY `uk_po_settlement_sales_source_invoice` (`sourceInvoiceId`)",
    );
    console.log("已添加来源发票唯一索引");
  }
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  })
  .finally(closeDb);
