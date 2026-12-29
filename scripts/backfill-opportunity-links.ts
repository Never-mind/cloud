import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadEnvConfig } from "@next/env";

loadEnvConfig(process.cwd());

type BackupRow = Record<string, unknown>;
const text = (value: unknown) => String(value ?? "").trim();

async function main() {
  const apply = process.argv.includes("--apply");
  const { closeDb, executeInTransaction, queryRows, withTransaction } = await import("../src/lib/db");
  try {
    const [identity] = await queryRows<{ databaseName: string; hostName: string }>(
      "SELECT DATABASE() AS databaseName, @@hostname AS hostName",
    );
    const customers = await queryRows<{
      customerId: string;
      opportunityCount: number;
      opportunityId: string;
      prospectId: string | null;
      opportunityName: string;
    }>(
      `SELECT o.customerId,
              COUNT(*) AS opportunityCount,
              MIN(o.id) AS opportunityId,
              MIN(o.prospectId) AS prospectId,
              MIN(o.name) AS opportunityName
         FROM merge_common_crm_opportunities o
        WHERE COALESCE(NULLIF(o.customerId, ''), '') <> ''
        GROUP BY o.customerId
       HAVING COUNT(*) = 1
        ORDER BY o.customerId`,
    );

    const plans: Array<{
      customerId: string;
      opportunityId: string;
      opportunityName: string;
      prospectId: string | null;
      customerPos: BackupRow[];
      quotations: BackupRow[];
      settlementProjects: BackupRow[];
    }> = [];
    for (const customer of customers) {
      const [customerPos, quotations, settlementProjects] = await Promise.all([
        queryRows<BackupRow>(
          `SELECT id,poNo,customerId,opportunityId,prospectId
             FROM merge_po_customer_pos
            WHERE customerId=:customerId AND COALESCE(NULLIF(opportunityId, ''), '')=''
            ORDER BY id`,
          { customerId: customer.customerId },
        ),
        queryRows<BackupRow>(
          `SELECT id,quotationNo,customerId,opportunityId,prospectId
             FROM merge_po_quotations
            WHERE customerId=:customerId AND COALESCE(NULLIF(opportunityId, ''), '')=''
            ORDER BY id`,
          { customerId: customer.customerId },
        ),
        queryRows<BackupRow>(
          `SELECT id,projectNo,customerId,opportunityId
             FROM merge_po_settlement_projects
            WHERE customerId=:customerId AND COALESCE(NULLIF(opportunityId, ''), '')=''
            ORDER BY id`,
          { customerId: customer.customerId },
        ),
      ]);
      plans.push({
        customerId: text(customer.customerId),
        opportunityId: text(customer.opportunityId),
        opportunityName: text(customer.opportunityName),
        prospectId: text(customer.prospectId) || null,
        customerPos,
        quotations,
        settlementProjects,
      });
    }

    const total = {
      customers: plans.length,
      customerPos: plans.reduce((sum, plan) => sum + plan.customerPos.length, 0),
      quotations: plans.reduce((sum, plan) => sum + plan.quotations.length, 0),
      settlementProjects: plans.reduce((sum, plan) => sum + plan.settlementProjects.length, 0),
    };
    console.log(JSON.stringify({
      mode: apply ? "apply" : "dry-run",
      database: { host: process.env.DB_HOST ?? "", databaseName: identity.databaseName },
      total,
      plans: plans.map((plan) => ({
        customerId: plan.customerId,
        opportunityId: plan.opportunityId,
        opportunityName: plan.opportunityName,
        customerPos: plan.customerPos.length,
        quotations: plan.quotations.length,
        settlementProjects: plan.settlementProjects.length,
      })),
    }, null, 2));

    if (!apply || total.customerPos + total.quotations + total.settlementProjects === 0) return;
    const backupDir = path.join(process.cwd(), "backup");
    await mkdir(backupDir, { recursive: true });
    const backupPath = path.join(backupDir, `opportunity-link-backfill-${Date.now()}.json`);
    await writeFile(
      backupPath,
      JSON.stringify({
        createdAt: new Date().toISOString(),
        database: { host: process.env.DB_HOST ?? "", databaseName: identity.databaseName },
        plans,
      }, null, 2),
      "utf8",
    );

    await withTransaction(async (connection) => {
      for (const plan of plans) {
        for (const row of plan.customerPos) {
          await executeInTransaction(
            connection,
            `UPDATE merge_po_customer_pos
                SET opportunityId=:opportunityId,
                    prospectId=COALESCE(NULLIF(prospectId, ''), :prospectId),
                    updatedAt=CURRENT_TIMESTAMP
              WHERE id=:id AND customerId=:customerId
                AND COALESCE(NULLIF(opportunityId, ''), '')=''`,
            {
              id: row.id,
              customerId: plan.customerId,
              opportunityId: plan.opportunityId,
              prospectId: plan.prospectId,
            },
          );
        }
        for (const row of plan.quotations) {
          await executeInTransaction(
            connection,
            `UPDATE merge_po_quotations
                SET opportunityId=:opportunityId,
                    prospectId=COALESCE(NULLIF(prospectId, ''), :prospectId),
                    updatedAt=CURRENT_TIMESTAMP
              WHERE id=:id AND customerId=:customerId
                AND COALESCE(NULLIF(opportunityId, ''), '')=''`,
            {
              id: row.id,
              customerId: plan.customerId,
              opportunityId: plan.opportunityId,
              prospectId: plan.prospectId,
            },
          );
        }
        for (const row of plan.settlementProjects) {
          await executeInTransaction(
            connection,
            `UPDATE merge_po_settlement_projects
                SET opportunityId=:opportunityId, updatedAt=CURRENT_TIMESTAMP
              WHERE id=:id AND customerId=:customerId
                AND COALESCE(NULLIF(opportunityId, ''), '')=''`,
            {
              id: row.id,
              customerId: plan.customerId,
              opportunityId: plan.opportunityId,
            },
          );
        }
      }
    });
    console.log(JSON.stringify({ applied: true, backupPath }));
  } finally {
    await closeDb();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "商机关联回填失败");
  process.exitCode = 1;
});
