import { loadEnvConfig } from "@next/env";
import { mkdir, writeFile } from "node:fs/promises";
import { prospectSchema } from "../src/lib/prospect-schema";
loadEnvConfig(process.cwd());
async function main() {
  const { queryRowsRaw, executeRaw, closeDb } = await import("../src/lib/db");
  try {
    const statements = [...prospectSchema];
    const existingColumns = new Set(
      (await queryRowsRaw<{ Field: string }>("SHOW COLUMNS FROM merge_common_prospects")).map((column) => String(column.Field)),
    );
    const addColumn = (name: string, definition: string, after: string) => {
      if (!existingColumns.has(name)) statements.push(`ALTER TABLE merge_common_prospects ADD COLUMN \`${name}\` ${definition} AFTER \`${after}\``);
    };
    addColumn("businessLine", "VARCHAR(24) NOT NULL DEFAULT 'procurement' COMMENT 'CRM业务线，一期固定为集采'", "ownerName");
    addColumn("salesStage", "VARCHAR(16) NOT NULL DEFAULT 'named' COMMENT '销售阶段：名单/线索/商机'", "businessLine");
    addColumn("needSummary", "TEXT NULL COMMENT '初步需求或业务场景'", "salesStage");
    addColumn("expectedScale", "VARCHAR(255) NULL COMMENT '预计规模或数量'", "needSummary");
    addColumn("expectedAmount", "DECIMAL(18,2) NULL COMMENT '预计金额'", "expectedScale");
    addColumn("currency", "VARCHAR(8) NOT NULL DEFAULT 'USD' COMMENT '预计金额币种'", "expectedAmount");
    addColumn("expectedCloseDate", "DATE NULL COMMENT '预计签约日期'", "currency");
    addColumn("stageChangedAt", "DATETIME NULL COMMENT '最近销售阶段变更时间'", "expectedCloseDate");
    const columns = await queryRowsRaw("SHOW COLUMNS FROM merge_common_customers LIKE 'paymentTermDays'");
    if (!columns.length) statements.push("ALTER TABLE merge_common_customers ADD COLUMN paymentTermDays INT NULL COMMENT '默认开票账期天数，空值按30天'");
    const indexes = new Set((await queryRowsRaw<{ Key_name: string }>("SHOW INDEX FROM merge_common_prospects")).map((row) => String(row.Key_name)));
    if (!indexes.has("idx_prospect_stage")) statements.push("ALTER TABLE merge_common_prospects ADD INDEX idx_prospect_stage (businessLine,salesStage,updatedAt)");
    if (!indexes.has("idx_prospect_owner_stage")) statements.push("ALTER TABLE merge_common_prospects ADD INDEX idx_prospect_owner_stage (ownerName,salesStage)");
    const [db] = await queryRowsRaw("SELECT DATABASE() AS databaseName");
    if (!process.argv.includes("--apply")) { console.log(JSON.stringify({ host: process.env.DB_HOST, ...db, statements }, null, 2)); return; }
    const before: Record<string, unknown> = {};
    for (const table of ["merge_common_customers", "merge_common_prospects", "merge_common_prospect_followups", "merge_common_prospect_conversion_lock", "merge_common_crm_stage_events"]) {
      const exists = await queryRowsRaw("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=:table", { table });
      before[table] = exists.length ? await queryRowsRaw(`SHOW CREATE TABLE ${table}`) : null;
    }
    await mkdir("backup/prospects", { recursive: true });
    const backup = `backup/prospects/schema-before-${Date.now()}.json`;
    await writeFile(backup, JSON.stringify(before, null, 2), { flag: "wx" });
    for (const sql of statements) await executeRaw(sql);
    console.log(JSON.stringify({ ...db, applied: statements.length, backup }));
  } finally { await closeDb(); }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
