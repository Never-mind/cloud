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
    const tableExists = async (table: string) => (await queryRowsRaw("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=:table", { table })).length > 0;
    const followupsExist = await tableExists("merge_common_prospect_followups");
    const followupColumns = new Set(followupsExist
      ? (await queryRowsRaw<{ Field: string }>("SHOW COLUMNS FROM merge_common_prospect_followups")).map((column) => String(column.Field))
      : []);
    if (followupsExist && !followupColumns.has("opportunityId")) statements.push("ALTER TABLE merge_common_prospect_followups ADD COLUMN opportunityId VARCHAR(64) NULL COMMENT '所属销售机会' AFTER prospectId");
    const eventsExist = await tableExists("merge_common_crm_stage_events");
    const eventColumns = new Set(eventsExist
      ? (await queryRowsRaw<{ Field: string }>("SHOW COLUMNS FROM merge_common_crm_stage_events")).map((column) => String(column.Field))
      : []);
    if (eventsExist && !eventColumns.has("opportunityId")) statements.push("ALTER TABLE merge_common_crm_stage_events ADD COLUMN opportunityId VARCHAR(64) NULL COMMENT '所属销售机会' AFTER prospectId");
    const opportunitiesExist = await tableExists("merge_common_crm_opportunities");
    const opportunityColumns = new Set(opportunitiesExist
      ? (await queryRowsRaw<{ Field: string }>("SHOW COLUMNS FROM merge_common_crm_opportunities")).map((column) => String(column.Field))
      : []);
    if (opportunitiesExist && !opportunityColumns.has("lostReason")) statements.push("ALTER TABLE merge_common_crm_opportunities ADD COLUMN lostReason VARCHAR(500) NULL COMMENT '机会终止原因' AFTER lostAt");
    for (const [table, after] of [
      ["merge_po_customer_pos", "quotationNo"],
      ["merge_po_quotations", "sourcePoNo"],
      ["merge_po_settlement_projects", "quotationNo"],
    ] as const) {
      const tableExists = await queryRowsRaw("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=:table", { table });
      if (!tableExists.length) continue;
      const columns = new Set((await queryRowsRaw<{ Field: string }>(`SHOW COLUMNS FROM ${table}`)).map((column) => String(column.Field)));
      if (!columns.has("opportunityId")) statements.push(`ALTER TABLE ${table} ADD COLUMN opportunityId VARCHAR(64) NULL COMMENT '关联CRM销售机会' AFTER ${after}`);
      const indexes = new Set((await queryRowsRaw<{ Key_name: string }>(`SHOW INDEX FROM ${table}`)).map((row) => String(row.Key_name)));
      if (!indexes.has("idx_opportunity")) statements.push(`ALTER TABLE ${table} ADD INDEX idx_opportunity (opportunityId)`);
    }
    for (const table of ["merge_po_customer_pos", "merge_po_quotations"]) {
      const exists = await queryRowsRaw("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=:table", { table });
      if (!exists.length) continue;
      const columns = new Set((await queryRowsRaw<{ Field: string }>(`SHOW COLUMNS FROM ${table}`)).map((column) => String(column.Field)));
      if (!columns.has("prospectId")) statements.push(`ALTER TABLE ${table} ADD COLUMN prospectId VARCHAR(64) NULL COMMENT '关联CRM潜在客户' AFTER opportunityId`);
      const indexes = new Set((await queryRowsRaw<{ Key_name: string }>(`SHOW INDEX FROM ${table}`)).map((row) => String(row.Key_name)));
      if (!indexes.has("idx_prospect")) statements.push(`ALTER TABLE ${table} ADD INDEX idx_prospect (prospectId)`);
    }
    if (await tableExists("merge_po_customer_pos")) {
      statements.push("ALTER TABLE merge_po_customer_pos MODIFY COLUMN customerId VARCHAR(64) NULL COMMENT '正式客户ID；潜在客户阶段可为空'");
    }
    const columns = await queryRowsRaw("SHOW COLUMNS FROM merge_common_customers LIKE 'paymentTermDays'");
    if (!columns.length) statements.push("ALTER TABLE merge_common_customers ADD COLUMN paymentTermDays INT NULL COMMENT '默认开票账期天数，空值按30天'");
    const indexes = new Set((await queryRowsRaw<{ Key_name: string }>("SHOW INDEX FROM merge_common_prospects")).map((row) => String(row.Key_name)));
    if (!indexes.has("idx_prospect_stage")) statements.push("ALTER TABLE merge_common_prospects ADD INDEX idx_prospect_stage (businessLine,salesStage,updatedAt)");
    if (!indexes.has("idx_prospect_owner_stage")) statements.push("ALTER TABLE merge_common_prospects ADD INDEX idx_prospect_owner_stage (ownerName,salesStage)");
    const followupIndexes = new Set(followupsExist ? (await queryRowsRaw<{ Key_name: string }>("SHOW INDEX FROM merge_common_prospect_followups")).map((row) => String(row.Key_name)) : []);
    if (followupsExist && !followupIndexes.has("idx_prospect_followups_opportunity")) statements.push("ALTER TABLE merge_common_prospect_followups ADD INDEX idx_prospect_followups_opportunity (opportunityId,followedOn)");
    const eventIndexes = new Set(eventsExist ? (await queryRowsRaw<{ Key_name: string }>("SHOW INDEX FROM merge_common_crm_stage_events")).map((row) => String(row.Key_name)) : []);
    if (eventsExist && !eventIndexes.has("idx_crm_stage_event_opportunity")) statements.push("ALTER TABLE merge_common_crm_stage_events ADD INDEX idx_crm_stage_event_opportunity (opportunityId,occurredAt)");
    statements.push(
      `INSERT INTO merge_common_crm_opportunities
         (id,opportunityNo,prospectId,customerId,businessLine,name,source,ownerName,
          salesStage,status,contactName,contactPhone,contactEmail,needSummary,expectedScale,
          expectedAmount,currency,expectedCloseDate,lastFollowUpDate,nextFollowUpDate,stageChangedAt,
          wonAt,version,createdByUserId,createdByName,updatedByUserId,updatedByName,createdAt,updatedAt)
       SELECT UUID(),CONCAT('OPP-',DATE_FORMAT(CURRENT_DATE,'%Y%m%d'),'-',UPPER(SUBSTRING(REPLACE(UUID(),'-',''),1,8))),
              p.id,p.customerId,'procurement',
              COALESCE(NULLIF(p.needSummary,''),CONCAT(p.name,' · 集采机会')),
              p.source,p.ownerName,p.salesStage,
              CASE WHEN p.status='converted' THEN 'won' WHEN p.status='closed' THEN 'lost' ELSE 'open' END,
              p.contactName,p.contactPhone,p.contactEmail,p.needSummary,p.expectedScale,
              p.expectedAmount,p.currency,p.expectedCloseDate,p.lastFollowUpDate,p.nextFollowUpDate,p.stageChangedAt,
              p.convertedAt,1,p.createdByUserId,p.createdByName,p.updatedByUserId,p.updatedByName,p.createdAt,p.updatedAt
         FROM merge_common_prospects p
        WHERE p.businessLine='procurement'
          AND p.salesStage IN ('lead','opportunity')
          AND NOT EXISTS (SELECT 1 FROM merge_common_crm_opportunities o WHERE o.prospectId=p.id)`,
      `UPDATE merge_common_prospect_followups f
         JOIN merge_common_crm_opportunities o ON o.prospectId=f.prospectId
          SET f.opportunityId=o.id
        WHERE f.opportunityId IS NULL`,
      `UPDATE merge_common_crm_stage_events e
         JOIN merge_common_crm_opportunities o ON o.prospectId=e.prospectId
          SET e.opportunityId=o.id
        WHERE e.opportunityId IS NULL`,
    );
    const [db] = await queryRowsRaw("SELECT DATABASE() AS databaseName");
    if (!process.argv.includes("--apply")) { console.log(JSON.stringify({ host: process.env.DB_HOST, ...db, statements }, null, 2)); return; }
    const before: Record<string, unknown> = {};
    for (const table of ["merge_common_customers", "merge_common_prospects", "merge_common_prospect_followups", "merge_common_prospect_conversion_lock", "merge_common_crm_stage_events", "merge_common_crm_opportunities", "merge_po_customer_pos", "merge_po_quotations"]) {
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
